import assert from "node:assert/strict";
import { test } from "node:test";
import { distribution, combinedWait } from "../src/core/ebpf.js";
import { parseProcess, summarizeAffinity } from "../src/core/ebpfProc.js";
import { createSampler } from "../src/core/ebpfSampler.js";
import { reportCollector } from "../src/core/ebpfQuery.js";
import { explainSlowCall } from "../src/core/syscallErrors.js";

function histogram(low: number, middle: number, high: number) {
    const bins = Array<number>(24).fill(0);
    bins[12] = low;
    bins[13] = middle;
    bins[14] = high;
    return bins;
}

test("identical percentile buckets do not imply identical threshold ratios", () => {
    const a = distribution(histogram(49, 46, 5)), b = distribution(histogram(0, 95, 5));
    assert.deepEqual(a.p50, b.p50);
    assert.deepEqual(a.p95, b.p95);
    assert.deepEqual(a.thresholds[2], { atLeastUs: 8192, count: 51, ratio: 0.51 });
    assert.equal(b.thresholds[2].ratio, 1);
    assert.ok(!a.thresholds.some(t => t.atLeastUs === 10000));
    assert.equal(distribution(histogram(0, 0, 0)).thresholds[2].ratio, null);
});

test("merge histogram counts before deriving percentiles", () => {
    const result = combinedWait([histogram(99, 0, 0), histogram(0, 0, 1)])!;
    assert.equal(result.count, 100);
    assert.equal(result.p95?.minUs, 4096);
    assert.equal(result.thresholds[3].ratio, 0.01);
    assert.equal(combinedWait([]), null);
});

test("a kernel return cannot establish business progress or poll readiness", () => {
    const explain = (name: string, kernelError: number) =>
        explainSlowCall({ name, kernelError }).interpretation ?? "";
    assert.match(explain("futex", 110), /无法.*排除死锁/);
    assert.match(explain("futex", 11), /不是死锁特征/);
    assert.match(explain("poll", 0), /无法区分/);
    assert.match(explain("connect", 115), /SO_ERROR/);
    assert.match(explain("connect", 11), /UNIX/);
    assert.equal(explain("read", 0), "");
});

test("leader mask alone never establishes whole-process affinity", () => {
    const same = summarizeAffinity(["0-2,5", "0-2,5"], 2);
    assert.equal(same.leaderAllowedCpuCount, 4);
    assert.equal(same.uniform, true);
    assert.equal(summarizeAffinity(["0", "1"], 2).uniform, false);
    assert.equal(summarizeAffinity(["0", null], 2).uniform, null);
    assert.equal(summarizeAffinity(["0"], 110).uniform, null);
    assert.equal(summarizeAffinity([null], 1).leaderAllowedCpuCount, null);
});

function snap(time: number, start = "11") {
    const fields = Array(37).fill("0");
    fields[19] = start;
    fields[11] = String(time / 40);
    const entry = parseProcess("42 (yes) " + fields.join(" "))!;
    return { time, missed: 0, runnableIncludingRunning: 4, processes: new Map([[42, entry]]),
        cores: new Map([[0, { total: time, busy: time }], [1, { total: time, busy: 0 }]]),
        targetAffinity: summarizeAffinity(["0"], 1) };
}

test("Agent joins each live proc delta to its own native interval and exposes target counters", () => {
    const captures = [snap(1000), snap(2000), snap(3400, "22")];
    const sample = createSampler(42, true, false, 100, (_, onlyPid) => {
        assert.equal(onlyPid, 42);
        return captures.shift()!;
    });
    const baseline = { event: "baseline", monoMs: 100, intervalMs: 0 };
    const wait = histogram(0, 80, 0);
    const row = { event: "sample", monoMs: 1100, intervalMs: 1000,
        cpu: { wait, targetWait: wait, targetPreemptions: 70, targetMigrations: 0, targetSwitches: 80,
            cores: [{ cpu: 0, switches: 320, targetRunUs: 250000 }] } };
    sample(baseline);
    const data = sample(row)!;
    assert.equal(data.aligned, true);
    const output = [{ event: "status", pid: 42, cpu: "active" }, baseline, row]
        .map(frame => JSON.stringify(frame)).join("\n");
    const r = reportCollector(output, 42, 1, new Map([[1100, data]])).samples[0];
    assert.equal(r.scheduling?.targetPreemptions, 70);
    assert.equal(r.scheduling?.targetMigrations, 0);
    assert.deepEqual(r.scheduling?.cores, row.cpu.cores);
    assert.deepEqual(r.proc?.target, { pid: 42, cpuPct: 25, lastCpu: 0 });
    assert.deepEqual(r.proc?.cores.map(c => c.busyPct), [100, 0]);
    assert.equal(r.proc?.affinity?.leaderAllowedCpuList, "0");
    assert.equal(r.proc?.topCpu, undefined);
    const next = sample({ ...row, monoMs: 2100 })!;
    assert.equal(next.aligned, false);
    assert.equal(next.target, null);
    assert.equal(next.affinity, null);
    assert.throws(() => sample({ ...row, monoMs: 4100 }), /interval/);
});
