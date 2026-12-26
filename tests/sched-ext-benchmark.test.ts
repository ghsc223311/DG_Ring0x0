import assert from "node:assert/strict";
import test from "node:test";

import { compareScheduling, formatBenchmarkReport } from "../src/core/schedExtBenchmark.js";
import { runDefaultTrial } from "../src/core/schedExtLifecycle.js";

const environment = {
    kernel: "test-kernel", architecture: "x64", logicalCpus: 2, node: "test",
    scheduler: "test_ops", binary: "/test/scheduler", workload: ["workload"], timeoutSeconds: 10
};

test("alternates the order and reports the median of each mode", async () => {
    const defaultTimes = [10, 20, 30];
    const schedulerTimes = [30, 25, 20];
    const report = await compareScheduling(3, async mode => {
        return (mode === "default" ? defaultTimes : schedulerTimes).shift()!;
    });

    assert.deepEqual(report.measurements.map(sample => sample.mode),
        ["default", "sched_ext", "sched_ext", "default", "default", "sched_ext"]);
    const markdown = formatBenchmarkReport(report, environment);
    assert.match(markdown, /默认调度中位数：20\.00 ms/);
    assert.match(markdown, /sched_ext 中位数：25\.00 ms/);
    assert.match(markdown, /相对耗时变化：25\.00%/);
});

test("an interrupted comparison retains completed samples without reporting a speed difference", async () => {
    const report = await compareScheduling(3, async mode => {
        if (mode === "sched_ext") throw new Error("restoration failed");
        return 12;
    });
    assert.equal(report.measurements.length, 1);
    assert.match(formatBenchmarkReport(report, environment), /restoration failed/);
    assert.doesNotMatch(formatBenchmarkReport(report, environment), /相对耗时变化/);
});

const disabled = { state: "disabled", scheduler: null, enableSeq: "2" };
const finishedWorkload = () => ({
    exited: true, error: undefined, exitCode: 0, signalCode: null, elapsedMs: 42.6,
    stop() { assert.fail("completed workload must not be signalled"); }
});

test("baseline measures a workload only with sched_ext disabled", async () => {
    assert.equal(await runDefaultTrial({
        durationMs: 1000, readStatus: async () => disabled, startWorkload: finishedWorkload
    }), 42.6);
});

test("baseline rejects a scheduler change even when ending in disabled state", async () => {
    let reads = 0;
    await assert.rejects(runDefaultTrial({
        durationMs: 1000,
        readStatus: async () => reads++ === 0 ? disabled : { ...disabled, enableSeq: "3" },
        startWorkload: finishedWorkload
    }), /state changed during the baseline/);
});

test("a baseline timeout stops the owned workload", async () => {
    let exited = false;
    await assert.rejects(runDefaultTrial({
        durationMs: 1,
        readStatus: async () => disabled,
        startWorkload: () => ({
            ...finishedWorkload(),
            get exited() { return exited; },
            stop(signal) {
                assert.equal(signal, "SIGKILL");
                exited = true;
            }
        })
    }), /timed out/);
    assert.equal(exited, true);
});

test("benchmark.sh advertises the new modes and rejects invalid rounds before running", async () => {
    const { spawnSync } = await import("node:child_process");
    const run = (...args: string[]) => spawnSync("bash", ["benchmark.sh", ...args], { encoding: "utf8" });
    const help = run("--help");
    assert.equal(help.status, 0);
    for (const mode of ["--all", "--cgroup-v1", "--cgroup-v2", "--scx"]) {
        assert.ok(help.stdout.includes(mode));
        assert.equal(run(mode, "0").status, 2);
        assert.equal(run(mode, "31").status, 2);
    }
    assert.equal(run("--unknown").status, 2);
});

test("benchmark reports distinguish v1 ns, v2 us and missing counters", async () => {
    const { parseStats, median, report } = await import("../bench/group-trials.mjs");
    const expected = { throttles: 7, throttledMs: 1.5 };
    assert.deepEqual(parseStats("nr_throttled 7\nthrottled_time 1500000\n", true), expected);
    assert.deepEqual(parseStats("nr_throttled 7\nthrottled_usec 1500\n", false), expected);
    assert.throws(() => parseStats("usage_usec 5", false), /Missing/);
    assert.equal(median([2, 4, 1, 3]), 2.5);
    assert.throws(() => report([], "v1", 1), /Incomplete/);
    const rows = ["cpu", "wakeup", "mixed"].flatMap(scenario => ["base", "quota"].map(mode => ({
        scenario, mode, elapsedMs: 1200, cpuPct: 99, workMs: 1000, timerP99Ms: scenario === "cpu" ? null : 3,
        ...expected
    })));
    assert.throws(() => report(rows, "v2", 1), /weight/);
    const shares = [1, 2].map(ratio => ({ scenario: "share", ratio, cpu: "0", secondPct: 100 * ratio / (ratio + 1) }));
    assert.match(report([...rows, ...shares], "v2", 1), /66.67%/);
});
