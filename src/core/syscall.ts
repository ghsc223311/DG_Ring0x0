export interface CallStat {
    nr: number;
    name: string;
    calls: number;
    errors: number;
    restarts: number;
    slow: number;
    totalUs: number;
    innerCalls: number;
    innerUs: number;
}

export interface SyscallSample {
    scope: "target" | "system";
    kernelPaths: boolean;
    entries: CallStat[];
    omitted: number;
    dropped: number;
    unmatched: number;
    mapErrors: number;
}

const paths = new Map([["read", "vfs_read"], ["write", "vfs_write"], ["futex", "futex_wait"]]);

export function analyzeSyscalls(sample: SyscallSample, waitP95MinUs?: number) {
    const { entries, kernelPaths, scope } = sample;
    const calls = entries.reduce((n, e) => n + e.calls, 0);
    const errors = entries.reduce((n, e) => n + e.errors, 0);
    const slow = entries.reduce((n, e) => n + e.slow, 0);
    const rows = entries.map(e => ({
        nr: e.nr, name: e.name, calls: e.calls, totalUs: e.totalUs, slow: e.slow,
        restarts: e.restarts, errors: e.errors,
        errorRate: e.calls ? e.errors / e.calls : null,
        meanUs: e.calls ? e.totalUs / e.calls : null
    }));
    const nested = entries.filter(e => kernelPaths && e.innerCalls > 0 && paths.has(e.name))
        .map(e => ({ syscall: e.name, function: paths.get(e.name), calls: e.innerCalls, totalUs: e.innerUs }));
    const suggestions: string[] = [];
    if (scope === "target" && calls && !sample.mapErrors) {
        if (entries.some(e => e.name === "futex" && e.slow > 0))
            suggestions.push("检查线程同步、条件变量和正常超时，不能仅凭 futex 慢调用认定锁竞争。");
        if (entries.some(e => ["read", "write", "pread64", "pwrite64", "fsync", "fdatasync"].includes(e.name) && e.slow))
            suggestions.push("核对文件描述符类型和同期块设备延迟，管道或套接字等待也可能造成读写缓慢。");
        if (entries.some(e => ["epoll_wait", "epoll_pwait", "poll", "ppoll"].includes(e.name) && e.slow))
            suggestions.push("核对事件循环是否正常空闲，等待事件本身不足以支持增加 CPU 配额。");
        if (slow && waitP95MinUs !== undefined && waitP95MinUs >= 8192)
            suggestions.push("同窗口存在较长的调度等待，建议对照每核负载与后台任务，再评估是否调整调度权重。");
    }
    return {
        scope, calls, errors, slow, errorRate: calls ? errors / calls : null,
        topByTime: [...rows].sort((a, b) => b.totalUs - a.totalUs).slice(0, 5),
        topByCount: [...rows].sort((a, b) => b.calls - a.calls).slice(0, 5),
        topByErrors: rows.filter(e => e.errors).sort((a, b) => b.errors - a.errors).slice(0, 5),
        nested: kernelPaths ? nested : null, suggestions
    };
}
