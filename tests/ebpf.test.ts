import { test } from "node:test";
import assert from "node:assert/strict";
import { classify, distribution, History } from "../src/core/ebpf.js";
import { compare, parseProcess } from "../src/core/ebpfProc.js";
import { analyzeSyscalls, describeCollector, type SyscallSample } from "../src/core/syscall.js";
import { explainSlowCall } from "../src/core/syscallErrors.js";
import { queryEbpf, reportCollector } from "../src/core/ebpfQuery.js";
import { ebpfReport } from "../src/core/ebpfReport.js";
import { policyCheck } from "../src/policy/guard.js";

const syscall: SyscallSample = {
    scope: "target", kernelPaths: true, omitted: 0, dropped: 0, unmatched: 0, mapErrors: 0,
    entries: [
        { nr: 202, name: "futex", calls: 2, errors: 1, restarts: 1, slow: 1, totalUs: 12000, innerCalls: 1, innerUs: 11990 },
        { nr: 0, name: "read", calls: 8, errors: 0, restarts: 0, slow: 0, totalUs: 200, innerCalls: 8, innerUs: 150 }
    ]
};

test("system report merges histograms, rates and counters before rendering, and labels absent data", () => {
    const header = { event: "status", pid: 0, kernelPaths: false, cpu: "active", io: "active",
        network: "active", memory: "active", syscall: "active" };
    const frames = [0, 1].map(i => {
        const bins = Array(24).fill(0);
        bins[i ? 14 : 5] = i ? 1 : 99;
        return { event: "sample", monoMs: 1000 * (i + 1), intervalMs: 1000, cpu: { wait: bins },
            io: { disk: bins, queueUs: 100, queueSamples: i ? 1 : 3 },
            memory: { userFaults: 20, reclaims: 0, reclaimUs: 0, oomVictims: 0 },
            network: { sendBytes: 10, receiveBytes: 11, retransmits: 0, rttUs: 5, rttSamples: 1 },
            syscall: { ...syscall, scope: "system", kernelPaths: false,
                entries: i ? [{ ...syscall.entries[1], calls: 90 }] : syscall.entries } };
    });
    const report = reportCollector([header, ...frames].map(row => JSON.stringify(row)).join("\n"), 0, 2);
    const text = ebpfReport(report);
    assert.match(text, /用户缺页 40，回收 0 次/);
    assert.match(text, /请求 100，平均排队 50.0 µs.*P95 \[32,64\)/);
    assert.match(text, /TCP 发送 20 B，接收 22 B，重传 0/);
    assert.match(text, /完成 100，错误 1（1.00%）/);
    assert.match(text, /read 98 次/);
    report.samples[1].memory = null;
    assert.match(ebpfReport(report), /用户缺页 未知/);
    assert.doesNotMatch(text, /undefined|NaN/);
});

test("system sampling skips kernel paths by design; PID fallback retains syscall evidence", () => {
    function run(pid: number, kernelPaths: boolean, dropped = 0) {
        const header = { event: "status", pid, kernelPaths, cpu: "active", memory: "active",
            io: "active", network: "active", syscall: "active" };
        const bins = Array(24).fill(0);
        bins[13] = 60;
        const frame = { event: "sample", intervalMs: 1000, cpu: { wait: bins, targetWait: pid ? bins : null },
            io: { disk: bins }, memory: {}, network: {},
            syscall: { ...syscall, scope: pid ? "target" : "system", kernelPaths, dropped } };
        return reportCollector([header, frame].map(f => JSON.stringify(f)).join("\n"), pid, 1);
    }
    const global = run(0, false);
    assert.equal(global.code, "OK");
    assert.equal(global.status.kernelPathStatus, "not_requested");
    assert.deepEqual(global.limitations, []);
    assert.equal(global.samples[0].syscall?.kernelPathStatus, "not_requested");
    const degraded = run(42, false);
    assert.equal(degraded.code, "PARTIAL");
    assert.equal(degraded.status.kernelPathStatus, "unavailable");
    assert.equal(degraded.samples[0].syscall?.calls, 10);
    assert.equal(degraded.samples[0].syscall?.nested, null);
    const active = run(42, true);
    assert.equal(active.status.kernelPathStatus, "active");
    assert.deepEqual(active.samples[0].targetWait?.p95, { minUs: 8192, maxExclusiveUs: 16384 });
    assert.equal(run(42, true, 1).code, "PARTIAL");
    for (const [module, expected] of [["disabled", "disabled"], ["unavailable", "syscall_unavailable"]]) {
        assert.equal(describeCollector({ pid: 0, syscall: module, kernelPaths: false }).kernelPathStatus, expected);
    }
});

test("only slow details identify errno; futex timeout and internal restarts remain distinct", () => {
    const slow = { event: "slow_syscall", name: "futex", elapsedUs: 200150, innerUs: 200130, kernelError: 110 };
    const output = [{ event: "status", pid: 42, syscall: "active", kernelPaths: true },
        slow, { event: "sample", syscall }].map(f => JSON.stringify(f)).join("\n");
    const result = reportCollector(output, 42, 1);
    assert.equal(result.slowest[0].errorName, "ETIMEDOUT");
    assert.equal(result.slowest[0].kernelError, 110);
    assert.match(result.slowest[0].interpretation, /定时等待/);
    assert.equal(result.samples[0].syscall?.restarts, 1);
    assert.equal(result.samples[0].syscall?.errors, 1);
    assert.ok(!("errorName" in result.samples[0].syscall!.topByErrors[0]));
    for (const kernelError of [512, 513, 514, 516])
        assert.equal(explainSlowCall({ ...slow, kernelError }).returnKind, "restart");
    assert.equal(explainSlowCall({ ...slow, kernelError: 11 }).errorName, "EAGAIN");
    assert.equal(explainSlowCall({ ...slow, kernelError: 0 }).returnKind, "success");
    const unknown = explainSlowCall({ ...slow, kernelError: 4094 });
    assert.equal(unknown.errorName, "UNKNOWN");
    assert.equal(unknown.kernelError, 4094);
});

test("active sleep is not evidence of CPU contention", () => {
    const sleep = { ...syscall.entries[0], name: "clock_nanosleep", nr: 230, calls: 1,
        errors: 0, restarts: 0, totalUs: 100000, innerCalls: 0, innerUs: 0 };
    const report = analyzeSyscalls({ ...syscall, entries: [sleep] });
    assert.deepEqual(report.nested, []);
    assert.equal(report.suggestions.length, 1);
    assert.match(report.suggestions[0], /主动等待/);
});

test("CPU Agent loads eBPF guidance alongside the existing cgroup skill", async () => {
    const { cpuAgentConfig } = await import("../src/agents/cpu.js");
    const config = await cpuAgentConfig();
    assert.match(config.systemPrompt, /name: ebpf-diagnostics/);
    assert.match(config.systemPrompt, /name: cgroup-v1-cpu/);
    assert.match(config.systemPrompt, /not_requested/);
    assert.match(config.systemPrompt, /反复 EAGAIN 也不是死锁特征码/);
    assert.match(config.systemPrompt, /不能推出 95%/);
    assert.match(config.systemPrompt, /不可中断睡眠/);
    assert.match(config.systemPrompt, /get_cgroup_cpu_stats/);
    assert.match(config.systemPrompt, /只读诊断不得调用写入工具/);
    assert.ok(config.tools.some(tool => tool.name === "get_ebpf_metrics"));
});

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
