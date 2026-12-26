import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createInterface } from "node:readline";
import { classify, collectorBinary, combinedWait, distribution, moduleNames, type Sample } from "./ebpf.js";
import { createSampler, type ProcWindow } from "./ebpfSampler.js";
import { analyzeSyscalls, describeCollector, type CallStat } from "./syscall.js";
import { explainSlowCall } from "./syscallErrors.js";

const run = promisify(execFile);

// Merge before ranking. Combining per-window top fives would lose less frequent calls.
function mergeCalls(samples: Sample[]) {
    const stats = new Map<number, CallStat>();
    const windows = samples.flatMap(s => s.syscall ? [s.syscall] : []);
    if (!windows.length) return null;
    for (const window of windows) for (const entry of window.entries) {
        const row = stats.get(entry.nr);
        if (!row) stats.set(entry.nr, { ...entry });
        else for (const key of ["calls", "errors", "slow", "restarts", "totalUs", "innerCalls", "innerUs"] as const)
            row[key] += entry[key];
    }
    return { windows: windows.length, ...analyzeSyscalls({ ...windows[0], entries: [...stats.values()],
        mapErrors: windows.reduce((n, w) => n + w.mapErrors, 0) }) };
}

export function reportCollector(output: string, pid: number, seconds: number, windows?: Map<number, ProcWindow>) {
    const frames = output.trim().split("\n").map(line => JSON.parse(line));
    const header = frames[0];
    if (header.event !== "status" || header.pid !== pid) throw new Error("Invalid eBPF collector status");
    const status = describeCollector(header);
    const exited = frames.some(f => f.event === "target_exit");
    const limitations = new Set<string>();
    const native: Sample[] = frames.filter(f => f.event === "sample");
    const samples = native.map(row => {
        const proc = windows?.get(row.monoMs);
        if (windows && !proc?.aligned) limitations.add("/proc 与内核窗口缺失或间隔偏差超过 20%，不可直接关联。");
        if (proc && (!proc.cores.length || proc.cores.some(c => c.busyPct === null)))
            limitations.add("部分 CPU 利用率不可用。");
        if (proc?.rankings && proc.ioReadable < proc.comparable)
            limitations.add("部分进程 I/O 计数不可读，排行仅覆盖可用数据。");
        if (proc && pid && !proc.target) limitations.add("目标进程数据缺失或身份发生变化。");
        if (proc && pid && !proc.affinity?.complete) limitations.add("线程亲和性未完整覆盖，不可外推到整个进程。");
        const cpu = row.cpu;
        const wait = row.cpu?.targetWait ? distribution(row.cpu.targetWait) : null;
        const syscall = row.syscall;
        if (syscall && syscall.scope !== (pid ? "target" : "system")) throw new Error("Invalid syscall scope");
        return {
            monoMs: row.monoMs, intervalMs: row.intervalMs, targetWait: wait,
            proc: proc ? {
                intervalMs: proc.intervalMs, aligned: proc.aligned, skewMs: proc.skewMs,
                cores: proc.cores, runnableIncludingRunning: proc.runnableIncludingRunning,
                target: proc.target && { pid, cpuPct: proc.target.cpuPct, lastCpu: proc.target.lastCpu },
                affinity: proc.affinity,
                ...(proc.rankings && {
                    scanned: proc.scanned, comparable: proc.comparable, missed: proc.missed, ioReadable: proc.ioReadable,
                    topCpu: proc.topCpu.map(({ pid, cpuPct, lastCpu }) => ({ pid, cpuPct, lastCpu })),
                    topIo: proc.ioReadable ? proc.topIo.map(({ pid, readBytes, writeBytes }) => ({ pid, readBytes, writeBytes })) : null
                })
            } : null,
            scheduling: cpu && pid ? {
                targetRunUs: cpu.targetRunUs, targetSwitches: cpu.targetSwitches,
                targetWakeups: cpu.targetWakeups, targetPreemptions: cpu.targetPreemptions,
                targetMigrations: cpu.targetMigrations, cores: cpu.cores
            } : null,
            workload: proc?.aligned ? classify(proc.target, row.intervalMs / 1000, cpu, row.memory, row.network) : null,
            systemWait: row.cpu ? distribution(row.cpu.wait) : null,
            disk: row.io ? { ...distribution(row.io.disk), requests: row.io.requests,
                queueUs: row.io.queueUs, queueSamples: row.io.queueSamples } : null,
            memory: row.memory, network: row.network,
            syscall: syscall ? {
                ...analyzeSyscalls(syscall, wait?.p95?.minUs), mapErrors: syscall.mapErrors,
                unmatched: syscall.unmatched, omitted: syscall.omitted, dropped: syscall.dropped
            } : null
        };
    });
    const slowest = frames.filter(f => f.event === "slow_syscall")
        .sort((a, b) => b.elapsedUs - a.elapsedUs).slice(0, 5).map(explainSlowCall);
    if (status.kernelPathStatus === "unavailable" || status.kernelPathStatus === "unknown")
        limitations.add(status.kernelPathMeaning);
    if (samples.length !== seconds) limitations.add(`预计 ${seconds} 个采样窗口，实际收到 ${samples.length} 个。`);
    for (const name of moduleNames) {
        if (header[name] !== "active") {
            limitations.add(`${name} 模块状态为 ${header[name] ?? "unknown"}。`);
            continue;
        }
        for (const frame of frames) {
            if (frame.event !== "sample") continue;
            const metrics = frame[name];
            if (!metrics) limitations.add(`${name} 存在缺失窗口。`);
            if (metrics?.mapErrors) limitations.add(`${name} 映射写入失败，统计可能不完整。`);
            if (metrics?.dropped || metrics?.omitted) limitations.add(`${name} 事件明细有丢失或截断。`);
        }
    }
    if (frames.some(f => f.event === "sample" && f.omitted)) limitations.add("线程明细已限流。");
    return {
        code: exited ? "TARGET_EXIT" : limitations.size ? "PARTIAL" : "OK",
        targetStart: pid && native.length ? windows?.get(native[0].monoMs)?.targetStart : undefined,
        cpuComplete: !exited && samples.length === seconds && status.cpu === "active" &&
            frames.every(f => f.event !== "sample" || (f.cpu && !f.cpu.mapErrors && !f.cpu.dropped && !f.cpu.omitted)),
        status, samples, slowest, limitations: [...limitations],
        combinedDisk: combinedWait(native.flatMap(r => r.io ? [r.io.disk] : [])),
        combinedSyscall: mergeCalls(native),
        combinedWait: {
            system: combinedWait(native.flatMap(r => r.cpu ? [r.cpu.wait] : [])),
            target: combinedWait(native.flatMap(r => r.cpu?.targetWait ? [r.cpu.targetWait] : []))
        },
        interpretation: "分位数仅表示排序位置所在微秒区间。达到阈值的比例看 thresholds.ratio。内层函数也可能等待调度，各耗时不可相加。errorRate=errors/calls，含超时，重启另计。仅慢调用明细有具体返回码，无法据此确认或排除死锁、活锁或业务停滞。"
    };
}

export async function queryEbpf(pid?: number, seconds = 2, signal?: AbortSignal, includeTop = false) {
    if (pid !== undefined && (!Number.isSafeInteger(pid) || pid < 1 || pid > 2147483647))
        throw new Error("Invalid PID");
    if (!Number.isInteger(seconds) || seconds < 1 || seconds > 5) throw new Error("Expected 1-5 seconds");
    signal?.throwIfAborted();
    if (process.platform !== "linux" || process.arch !== "x64") return { code: "UNSUPPORTED_OS" };
    let invalid = false;
    try {
        const windows = new Map<number, ProcWindow>();
        const task = run(collectorBinary, [String(pid ?? 0), String(seconds)], {
            encoding: "utf8", timeout: seconds * 1000 + 5000, maxBuffer: 4 * 1024 * 1024,
            signal, shell: false, killSignal: "SIGKILL"
        });
        // Keep execFile's timeout, abort and output cap while observing live boundaries.
        let sampler: ReturnType<typeof createSampler> | undefined;
        const lines = createInterface({ input: task.child.stdout!, terminal: false });
        lines.on("line", line => {
            if (invalid) return;
            try {
                const frame = JSON.parse(line);
                if (frame.event === "status") {
                    if (sampler || frame.pid !== (pid ?? 0)) throw new Error("Invalid collector status");
                    sampler = createSampler(frame.pid, frame.io === "active", includeTop);
                } else if (frame.event === "baseline" || frame.event === "sample") {
                    if (!sampler) throw new Error("Missing collector status");
                    const data = sampler(frame);
                    if (data) windows.set(frame.monoMs, data);
                }
            } catch {
                invalid = true;
                task.child.kill("SIGKILL");
            }
        });
        try {
            const { stdout } = await task;
            if (invalid) return { code: "COLLECTOR_ERROR" };
            return reportCollector(stdout, pid ?? 0, seconds, windows);
        } finally {
            lines.close();
        }
    } catch (error) {
        signal?.throwIfAborted();
        if (invalid) return { code: "COLLECTOR_ERROR" };
        const failure = error as { code?: string | number; stderr?: string; killed?: boolean };
        if (failure.code === "ENOENT") return { code: "NOT_BUILT", hint: "make -C ebpf" };
        if (failure.killed) return { code: "TIMEOUT" };
        if (failure.code === "EACCES" || /Operation not permitted|Permission denied/.test(failure.stderr ?? ""))
            return { code: "PERMISSION_DENIED", hint: "检查采集器执行及 BPF 挂载权限。" };
        if (failure.stderr?.includes("pidfd_open")) return { code: "TARGET_UNAVAILABLE" };
        return { code: "COLLECTOR_ERROR", hint: "检查内核 BTF、libbpf 和探针挂载状态。" };
    }
}
