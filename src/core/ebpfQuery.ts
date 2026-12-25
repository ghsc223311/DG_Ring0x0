import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { collectorBinary, distribution, moduleNames, type Sample } from "./ebpf.js";
import { analyzeSyscalls, describeCollector } from "./syscall.js";
import { explainSlowCall } from "./syscallErrors.js";

const run = promisify(execFile);

export function reportCollector(output: string, pid: number, seconds: number) {
    const frames = output.trim().split("\n").map(line => JSON.parse(line));
    const header = frames[0];
    if (header.event !== "status" || header.pid !== pid) throw new Error("Invalid eBPF collector status");
    const status = describeCollector(header);
    const exited = frames.some(f => f.event === "target_exit");
    const samples = frames.filter(f => f.event === "sample").map((row: Sample) => {
        const wait = row.cpu?.targetWait ? distribution(row.cpu.targetWait) : null;
        const syscall = row.syscall;
        if (syscall && syscall.scope !== (pid ? "target" : "system")) throw new Error("Invalid syscall scope");
        return {
            monoMs: row.monoMs, intervalMs: row.intervalMs, targetWait: wait,
            systemWait: row.cpu ? distribution(row.cpu.wait) : null,
            disk: row.io ? distribution(row.io.disk) : null, memory: row.memory, network: row.network,
            syscall: syscall ? {
                ...analyzeSyscalls(syscall, wait?.p95?.minUs), mapErrors: syscall.mapErrors,
                unmatched: syscall.unmatched, omitted: syscall.omitted, dropped: syscall.dropped
            } : null
        };
    });
    const slowest = frames.filter(f => f.event === "slow_syscall")
        .sort((a, b) => b.elapsedUs - a.elapsedUs).slice(0, 5).map(explainSlowCall);
    const limitations = new Set<string>();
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
        status, samples, slowest, limitations: [...limitations],
        interpretation: "耗时单位为微秒。P95 为左闭右开区间。系统调用包含等待和嵌套耗时，多线程累计可超过窗口时长。errorRate 为 errors/calls，含超时，重启另计。仅慢调用明细提供具体返回码，不能外推至全部调用。"
    };
}

export async function queryEbpf(pid?: number, seconds = 2, signal?: AbortSignal) {
    if (pid !== undefined && (!Number.isSafeInteger(pid) || pid < 1 || pid > 2147483647))
        throw new Error("Invalid PID");
    if (!Number.isInteger(seconds) || seconds < 1 || seconds > 5) throw new Error("Expected 1-5 seconds");
    signal?.throwIfAborted();
    if (process.platform !== "linux" || process.arch !== "x64") return { code: "UNSUPPORTED_OS" };
    try {
        const { stdout } = await run(collectorBinary, [String(pid ?? 0), String(seconds)], {
            encoding: "utf8", timeout: seconds * 1000 + 5000, maxBuffer: 4 * 1024 * 1024,
            signal, shell: false, killSignal: "SIGKILL"
        });
        return reportCollector(stdout, pid ?? 0, seconds);
    } catch (error) {
        signal?.throwIfAborted();
        const failure = error as { code?: string | number; stderr?: string; killed?: boolean };
        if (failure.code === "ENOENT") return { code: "NOT_BUILT", hint: "make -C ebpf" };
        if (failure.killed) return { code: "TIMEOUT" };
        if (failure.code === "EACCES" || /Operation not permitted|Permission denied/.test(failure.stderr ?? ""))
            return { code: "PERMISSION_DENIED", hint: "检查采集器执行及 BPF 挂载权限。" };
        if (failure.stderr?.includes("pidfd_open")) return { code: "TARGET_UNAVAILABLE" };
        return { code: "COLLECTOR_ERROR", hint: "检查内核 BTF、libbpf 和探针挂载状态。" };
    }
}
