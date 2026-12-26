import type { compare } from "./ebpfProc.js";
import { analyzeSyscalls, type SyscallSample } from "./syscall.js";
import { fileURLToPath } from "node:url";

export const collectorBinary = fileURLToPath(new URL("../../core/ebpf-collector", import.meta.url));
export const moduleNames = ["cpu", "memory", "io", "network", "syscall"] as const;
export type ModuleName = typeof moduleNames[number];
type Cpu = {
    targetWakeups?: number; targetSwitches?: number; targetPreemptions?: number;
    targetMigrations?: number; targetRunUs?: number;
    cores?: { cpu: number; switches: number; targetRunUs?: number }[];
};
type Memory = { userFaults?: number; reclaims?: number; reclaimUs?: number; oomVictims?: number;
    targetFaults?: number; targetReclaimUs?: number };
type Network = { sendBytes?: number; receiveBytes?: number; retransmits?: number; connectFailures?: number;
    targetSendBytes?: number; targetReceiveBytes?: number };
type Proc = ReturnType<typeof compare> & { aligned?: boolean };
export type Sample = {
    event: "sample"; monoMs: number; intervalMs: number; omitted: number;
    cpu: (Cpu & { wait: number[]; targetWait?: number[] }) | null;
    io: { disk: number[]; requests?: number; queueUs: number; queueSamples: number } | null;
    memory: Memory | null;
    syscall?: SyscallSample | null;
    network: (Network & { rttUs: number; rttSamples: number; connectUs: number; connects: number }) | null;
};

export function distribution(bins: number[]) {
    if (bins.length !== 24 || bins.some(n => !Number.isSafeInteger(n) || n < 0))
        throw new Error("Invalid eBPF histogram");
    const count = bins.reduce((a, b) => a + b, 0);
    function percentile(p: number) {
        if (!count) return null;
        let rank = Math.ceil(count * p / 100);
        const i = bins.findIndex(n => (rank -= n) <= 0);
        return { minUs: i ? 2 ** i : 0, maxExclusiveUs: i === bins.length - 1 ? null : 2 ** (i + 1) };
    }
    // Only bucket boundaries support exact exceedance counts.
    const thresholds = [10, 12, 13, 14, 15].map(i => {
        const n = bins.slice(i).reduce((sum, value) => sum + value, 0);
        return { atLeastUs: 2 ** i, count: n, ratio: count ? n / count : null };
    });
    return { count, p50: percentile(50), p95: percentile(95), p99: percentile(99), thresholds };
}

export function combinedWait(windows: number[][]) {
    if (!windows.length) return null;
    const sum = Array<number>(24).fill(0);
    for (const bins of windows) {
        if (bins.length !== sum.length) throw new Error("Invalid eBPF histogram");
        bins.forEach((n, i) => { sum[i] += n; });
    }
    return { windows: windows.length, ...distribution(sum) };
}

// Hints describe one interval. They never authorize a scheduling or quota change.
export function classify(proc: Proc["target"], seconds: number, cpu: Cpu | null,
    memory: Memory | null, network: Network | null) {
    if (!proc || seconds <= 0) return null;
    const traits: string[] = [];
    if (proc.cpuPct >= 75) traits.push("cpu");
    if (((proc.readBytes ?? 0) + (proc.writeBytes ?? 0)) / seconds >= 1048576) traits.push("io");
    if (memory && (memory.targetReclaimUs ?? 0) / seconds >= 1000) traits.push("memory-pressure");
    if (network && ((network.targetSendBytes ?? 0) + (network.targetReceiveBytes ?? 0)) / seconds >= 1048576)
        traits.push("network");
    if (cpu && (cpu.targetWakeups ?? 0) / seconds >= 20 && proc.cpuPct < 25) traits.push("interactive-like");
    return { hint: traits.length > 1 ? "mixed" : traits[0] ?? "unknown", traits };
}

export function summarize(sample: Sample, proc: Proc) {
    const { cpu, memory, network, io } = sample;
    const targetWait = cpu?.targetWait ? distribution(cpu.targetWait) : null;
    return {
        ...sample, at: new Date().toISOString(), proc,
        wait: cpu ? distribution(cpu.wait) : null,
        targetWait,
        syscallAnalysis: sample.syscall ? analyzeSyscalls(sample.syscall, targetWait?.p95?.minUs) : null,
        disk: io ? distribution(io.disk) : null,
        meanQueueUs: io?.queueSamples ? io.queueUs / io.queueSamples : null,
        meanRttUs: network?.rttSamples ? network.rttUs / network.rttSamples : null,
        meanConnectUs: network?.connects ? network.connectUs / network.connects : null,
        workload: proc.aligned === false ? null : classify(proc.target, sample.intervalMs / 1000, cpu, memory, network)
    };
}

export class History<T extends { monoMs: number }> {
    private readonly samples: T[] = [];

    add(sample: T) {
        this.samples.push(sample);
        while (this.samples[0].monoMs <= sample.monoMs - 300000 || this.samples.length > 300)
            this.samples.shift();
    }

    recent(seconds = 300, now = this.samples.at(-1)?.monoMs ?? 0) {
        if (!Number.isInteger(seconds) || seconds < 1 || seconds > 300)
            throw new RangeError("Expected 1 to 300 seconds");
        return this.samples.filter(s => s.monoMs > now - seconds * 1000);
    }
}
