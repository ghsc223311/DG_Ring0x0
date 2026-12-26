import { classify } from "./pressure.js";
import { createWorkloadSampler } from "./workload.js";
import { readFile } from "node:fs/promises";
import { cpus, loadavg } from "node:os";
import { readSchedExtField, readSchedExtStatus } from "../../src/tools/schedExt.js";
import { selectCpuBackend } from "../../src/core/cpuBackend.js";

export function cpuDelta(before: number[], after: number[]) {
    // guest and guest_nice are already included in user and nice.
    const delta = after.slice(0, 8).map((value, i) => value - before[i]);
    const total = delta.reduce((sum, value) => sum + value, 0);
    if (delta.length !== 8 || !Number.isFinite(total) || total <= 0 || delta.some(n => n < 0)) return null;
    const percent = (ticks: number) => Math.round(ticks * 10000 / total) / 100;
    return { busyPct: percent(total - delta[3] - delta[4] - delta[7]), ioWaitPct: percent(delta[4]), stealPct: percent(delta[7]) };
}

async function pressure(resource: string) {
    const data = await readFile("/proc/pressure/" + resource, "utf8").catch(() => "");
    const match = /^some avg10=([\d.]+)/m.exec(data);
    return match ? Number(match[1]) : null;
}

export function createSampler() {
    const cores = cpus().length;
    const sampleTasks = createWorkloadSampler();
    let previous: number[] = [];
    return async () => {
        const [stat, memory, sched, seq, cpu, io, mem, processes] = await Promise.all([
            readFile("/proc/stat", "utf8"), readFile("/proc/meminfo", "utf8"),
            readSchedExtStatus(), readSchedExtField("enable_seq"),
            pressure("cpu"), pressure("io"), pressure("memory"), sampleTasks()
        ]);
        const ticks = stat.split("\n", 1)[0].trim().split(/\s+/).slice(1).map(Number);
        const usage = cpuDelta(previous, ticks);
        previous = ticks;
        const kib = (field: string) => {
            const value = memory.match(new RegExp("^" + field + ":\\s+(\\d+)", "m"));
            return value ? Number(value[1]) : null;
        };
        const runnable = Number(stat.match(/^procs_running\s+(\d+)/m)?.[1] ?? 0);
        const workload = classify(processes, cores, runnable, usage);
        return {
            workload, processes, enableSeq: seq, runnable,
            at: new Date().toISOString(), cpu: usage, loadAvg: loadavg(),
            memoryKiB: { total: kib("MemTotal"), available: kib("MemAvailable") },
            pressureSomeAvg10Pct: { cpu, io, memory: mem },
            schedExt: sched,
            trialPlan: selectCpuBackend({ goal: "test_scheduler" }, {
                schedExt: { ...sched, enableSeqReadable: seq !== null }, cgroupV1: "unknown"
            })
        };
    };
}
