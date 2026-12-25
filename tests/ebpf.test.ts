import { test } from "node:test";
import assert from "node:assert/strict";
import { classify, distribution, History } from "../src/core/ebpf.js";
import { compare, parseProcess } from "../src/core/ebpfProc.js";
import { analyzeSyscalls, type SyscallSample } from "../src/core/syscall.js";
import { queryEbpf, reportCollector } from "../src/core/ebpfQuery.js";
import { policyCheck } from "../src/policy/guard.js";

const syscall: SyscallSample = {
    scope: "target", kernelPaths: true, omitted: 0, dropped: 0, unmatched: 0, mapErrors: 0,
    entries: [
        { nr: 202, name: "futex", calls: 2, errors: 1, restarts: 1, slow: 1, totalUs: 12000, innerCalls: 1, innerUs: 11990 },
        { nr: 0, name: "read", calls: 8, errors: 0, restarts: 0, slow: 0, totalUs: 200, innerCalls: 8, innerUs: 150 }
    ]
};

test("syscall rankings distinguish nested time, slow waits, errors and restarts", () => {
    const result = analyzeSyscalls(syscall, 16384);
    assert.equal(result.errorRate, 0.1);
    assert.equal(result.topByTime[0].name, "futex");
    assert.equal(result.topByCount[0].name, "read");
    assert.equal(result.topByErrors[0].meanUs, 6000);
    assert.equal(result.nested?.[0].function, "futex_wait");
    assert.equal(result.suggestions.length, 2);
    const global = analyzeSyscalls({ ...syscall, scope: "system", kernelPaths: false });
    assert.equal(global.nested, null);
    assert.deepEqual(global.suggestions, []);
    assert.equal(analyzeSyscalls({ ...syscall, entries: [] }).errorRate, null);
});

test("Agent preserves partial availability, rejects scope confusion and invalid arguments", async () => {
    const output = [{ event: "status", pid: 42, syscall: "active", io: "unavailable" },
        { event: "sample", syscall }].map(row => JSON.stringify(row)).join("\n");
    const report = reportCollector(output, 42, 1);
    assert.equal(report.code, "PARTIAL");
    assert.equal(report.samples[0].disk, null);
    assert.equal(report.samples[0].syscall?.calls, 10);
    assert.throws(() => reportCollector(output.replace("target", "system"), 42, 1));
    await assert.rejects(queryEbpf(-1), /PID/);
    await assert.rejects(queryEbpf(1, 6), /seconds/);
    await assert.rejects(queryEbpf(1, 1, AbortSignal.abort()), /abort/i);
});

test("only the CPU registry permits the eBPF tool", async () => {
    const { cpuTools, memoryTools } = await import("../src/tools/registry.js");
    const tool = cpuTools.find(t => t.name === "get_ebpf_metrics");
    assert.ok(tool);
    assert.ok(!memoryTools.some(t => t.name === tool.name));
    assert.throws(() => policyCheck("memory", tool.name));
    assert.throws(() => policyCheck("supervisor", tool.name));
    assert.doesNotThrow(() => policyCheck("cpu", tool.name));
    if (process.platform !== "linux") {
        const result = await Reflect.apply(tool.execute, tool, ["test", {}]);
        assert.equal(result.details.code, "UNSUPPORTED_OS");
    }
});

test("quantiles report bucket bounds, empty and overflow separately", () => {
    const bins = Array(24).fill(0);
    assert.equal(distribution(bins).p50, null);
    bins[0] = 50;
    bins[10] = 45;
    bins[23] = 5;
    const result = distribution(bins);
    assert.deepEqual(result.p50, { minUs: 0, maxExclusiveUs: 2 });
    assert.deepEqual(result.p95, { minUs: 1024, maxExclusiveUs: 2048 });
    assert.deepEqual(result.p99, { minUs: 8388608, maxExclusiveUs: null });
    assert.throws(() => distribution([1]));
    bins[0] = -1;
    assert.throws(() => distribution(bins));
});

test("history enforces time and count limits even after gaps", () => {
    const history = new History<{ monoMs: number }>();
    for (let i = 0; i <= 310; i++) history.add({ monoMs: i * 1000 });
    assert.equal(history.recent().length, 300);
    assert.deepEqual(history.recent(1), [{ monoMs: 310000 }]);
    assert.deepEqual(history.recent(300, 610000), []);
    history.add({ monoMs: 700000 });
    assert.equal(history.recent().length, 1);
    assert.throws(() => history.recent(301));
});

function sample(time: number, start = "5") {
    const fields = Array(37).fill("0");
    fields[11] = String(time / 10);
    fields[19] = start;
    fields[36] = "4";
    const proc = parseProcess("22 (a ) b) " + fields.join(" "), "read_bytes: 0\nwrite_bytes: " + time)!;
    return { time, processes: new Map([[22, proc]]), missed: 0, runnableIncludingRunning: 1,
        cores: new Map([[4, { total: time, busy: time * 0.6 }]]) };
}

test("proc handles spaces, closing parentheses, PID reuse and missing counters", () => {
    const row = compare(sample(1000), sample(2000), 22, 100);
    assert.equal(row.target?.name, "a ) b");
    assert.equal(row.target?.cpuPct, 100);
    assert.equal(row.target?.readBytes, 0);
    assert.equal(row.target?.writes, null);
    assert.equal(row.target?.writeBytes, 1000);
    assert.equal(row.cores[0].busyPct, 60);
    assert.equal(compare(sample(1000), sample(2000, "6"), 22, 100).target, null);
    assert.equal(parseProcess(""), undefined);
});

test("workload hints require observations and use elapsed time", () => {
    const row = compare(sample(1000), sample(2000), 22, 100).target!;
    assert.equal(classify(null, 1, {}, {}, {}), null);
    assert.equal(classify(row, 1, null, null, null)?.hint, "cpu");
    const light = { ...row, cpuPct: 5 };
    assert.equal(classify(light, 1, null, null, null)?.hint, "unknown");
    assert.equal(classify(light, 1, { targetWakeups: 25 }, null, null)?.hint, "interactive-like");
    assert.equal(classify(light, 2, { targetWakeups: 25 }, null, null)?.hint, "unknown");
    const mixed = classify({ ...row, readBytes: 2000000 }, 1, null,
        { targetReclaimUs: 1200 }, { targetReceiveBytes: 2000000 });
    assert.deepEqual(mixed, { hint: "mixed", traits: ["cpu", "io", "memory-pressure", "network"] });
});
