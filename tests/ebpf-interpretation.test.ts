import assert from "node:assert/strict";
import { test } from "node:test";
import { distribution, combinedWait } from "../src/core/ebpf.js";
import { parseProcess, summarizeAffinity } from "../src/core/ebpfProc.js";
import { createSampler } from "../src/core/ebpfSampler.js";
import { reportCollector } from "../src/core/ebpfQuery.js";
import { explainSlowCall } from "../src/core/syscallErrors.js";
import { ScheduleHistory } from "../src/core/ebpfSchedule.js";
import { recoverDiagnosis } from "../src/core/diagnosisRecovery.js";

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
    assert.equal(data.targetStart, "11");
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
    assert.equal(next.targetStart, undefined);
    assert.equal(next.affinity, null);
    assert.throws(() => sample({ ...row, monoMs: 4100 }), /interval/);
});

function scheduleSample(baseline = false, start = "11") {
    const captures = Array.from({ length: 6 }, (_, i) => snap(i * 1000, start));
    const sample = createSampler(42, false, false, 100, () => captures.shift()!);
    sample({ event: "baseline", monoMs: 0, intervalMs: 0 });
    const windows = new Map();
    const frames = Array.from({ length: 5 }, (_, i) => {
        const wait = histogram(0, 0, 0);
        wait[baseline ? 4 : 13] = 79;
        wait[baseline ? 9 : 13] += 5;
        if (!baseline && i === 0) wait[14] = 1;
        const row = { event: "sample", monoMs: (i + 1) * 1000, intervalMs: 1000,
            cpu: { wait, targetWait: wait, targetPreemptions: baseline ? 5 + i % 2 : 70 + i,
                targetMigrations: 0, cores: Array(256).fill({ cpu: 0, switches: 1000 }) } };
        const proc = sample(row)!;
        if (baseline) proc.target!.cpuPct = 96.7;
        windows.set(row.monoMs, proc);
        return row;
    });
    const status = { event: "status", pid: 42, cpu: "active", kernelPaths: true };
    return reportCollector([status, ...frames].map(f => JSON.stringify(f)).join("\n"), 42, 5, windows);
}

test("five-window scheduling compares the last verified baseline and preserves all metrics on length", () => {
    const session = new ScheduleHistory();
    session.report(scheduleSample(true), false);
    const data = scheduleSample();
    const scheduleReport = session.report(data, true);
    const recovered = recoverDiagnosis([
        { role: "toolResult", toolName: "get_ebpf_metrics", details: { ...data, scheduleReport } },
        { role: "assistant", stopReason: "length", content: [{ type: "text", text: "unsafe fragment" }] }
    ], new Set(["get_ebpf_metrics"]));
    assert.match(recovered.message, /5 窗共 5000 ms，目标 CPU 约 25.0%/);
    assert.match(recovered.message, /CPU0=100.0%，CPU1=0.0%/);
    assert.match(recovered.message, /亲和性（各线程一致）0，主线程最近运行核 0/);
    assert.match(recovered.message, /421 个样本，P50 \[8192,16384\)，P95 \[8192,16384\)，P99 \[8192,16384\)/);
    assert.match(recovered.message, /抢占 360 次.*迁移 0 次/);
    assert.match(recovered.message, /上次有效基线.*96.7%/);
    assert.match(recovered.message, /抢占 27 次/);
    assert.match(recovered.message, /-71.7 个百分点.*P95 升至更高区间.*CPU0 的运行队列.*放宽亲和性/);
    assert.doesNotMatch(recovered.message, /摘要已截短|unsafe fragment|达到长度上限|分析未完成|targetRunUs/);
    assert.match(session.report(scheduleSample(false, "12"), true), /没有可核实/);
    assert.match(new ScheduleHistory().report(data, true), /没有可核实/);
});

test("scheduling weighs proc durations, keeps missing counters unknown and withholds unsupported attribution", () => {
    const data = scheduleSample();
    data.samples[0].proc!.intervalMs = 800;
    data.samples[0].proc!.target!.cpuPct = 100;
    data.samples[1].proc!.aligned = false;
    data.samples[2].scheduling!.targetMigrations = undefined;
    data.samples[3].proc!.affinity = summarizeAffinity(["0", null], 2);
    const history = new ScheduleHistory();
    const report = history.report(data, false);
    assert.match(report, /37.5%/);
    assert.match(report, /迁移 未知/);
    assert.match(report, /仅主线程/);
    assert.match(report, /不可直接关联/);
    assert.doesNotMatch(report, /主要瓶颈/);
    assert.match(history.report(scheduleSample(), true), /没有可核实/);
});

test("the recovery text budget cannot cut off large core sets or the final diagnosis", () => {
    const data = scheduleSample();
    for (const sample of data.samples) {
        sample.proc!.cores = Array.from({ length: 512 }, (_, cpu) => ({ cpu, busyPct: cpu ? 0 : 100 }));
    }
    const recovery = recoverDiagnosis([
        { role: "toolResult", toolName: "get_ebpf_metrics", details: data },
        { role: "assistant", stopReason: "length" }
    ], new Set(["get_ebpf_metrics"]));
    assert.equal(recovery.partial, true);
    assert.match(recovery.message, /CPU511=0.0%/);
    assert.match(recovery.message, /CPU0 的运行队列/);
    assert.doesNotMatch(recovery.message, /摘要已截短/);
});
