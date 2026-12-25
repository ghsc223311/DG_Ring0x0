import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { collectorBinary, distribution, moduleNames, type Sample } from "./ebpf.js";
import { analyzeSyscalls } from "./syscall.js";

const run = promisify(execFile);

export function reportCollector(output: string, pid: number, seconds: number) {
    const frames = output.trim().split("\n").map(line => JSON.parse(line));
    const status = frames[0];
    if (status.event !== "status" || status.pid !== pid) throw new Error("Invalid eBPF collector status");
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
        .sort((a, b) => b.elapsedUs - a.elapsedUs).slice(0, 5);
    const partial = moduleNames.some(name => status[name] !== "active") ||
        samples.length !== seconds || frames.some(f => f.event === "sample" &&
            (moduleNames.some(name => !f[name] || f[name].mapErrors || f[name].dropped) || f.syscall?.omitted));
    return {
        code: exited ? "TARGET_EXIT" : partial ? "PARTIAL" : "OK",
        status, samples, slowest,
        interpretation: "系统调用耗时含等待，嵌套时间与多线程耗时可能重叠。错误返回含正常超时。建议仅供诊断。"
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
