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

const pathMeanings = {
    disabled: "本次未选用 Syscall 模块。",
    syscall_unavailable: "Syscall 模块未能启用，无法判断嵌套函数能力。",
    not_requested: "全系统模式按设计不追踪内部函数，基础系统调用统计正常启用。",
    unavailable: "指定 PID 的嵌套函数追踪未能启用，已回退到基础系统调用统计。",
    active: "已启用 vfs_read、vfs_write 和 futex_wait 追踪，命中情况见 nested。",
    unknown: "缺少状态或字段不一致，无法确认内部函数追踪状态。"
};

function pathStatus(scope: SyscallSample["scope"], enabled: boolean, module: string) {
    if (module === "disabled") return "disabled";
    if (module === "unavailable") return "syscall_unavailable";
    if (module !== "active" || typeof enabled !== "boolean") return "unknown";
    if (scope === "system") return enabled ? "unknown" : "not_requested";
    return enabled ? "active" : "unavailable";
}

export function describeCollector(status: { pid: number; syscall: string; kernelPaths: boolean; cpu?: string }) {
    const scope = status.pid === 0 ? "system" : "target";
    const kernelPathStatus = pathStatus(scope, status.kernelPaths, status.syscall);
    return { ...status, scope, kernelPathStatus, kernelPathMeaning: pathMeanings[kernelPathStatus] };
}

export function analyzeSyscalls(sample: SyscallSample, waitP95MinUs?: number) {
    const { entries, kernelPaths, scope } = sample;
    const kernelPathStatus = pathStatus(scope, kernelPaths, "active");
    const calls = entries.reduce((n, e) => n + e.calls, 0);
    const errors = entries.reduce((n, e) => n + e.errors, 0);
    const restarts = entries.reduce((n, e) => n + e.restarts, 0);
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
            suggestions.push("检查线程同步、条件变量和业务进展。仅统计已配对的退出事件，无法确认或排除死锁、活锁及其他线程长期阻塞。");
        if (entries.some(e => ["read", "write", "pread64", "pwrite64", "fsync", "fdatasync"].includes(e.name) && e.slow))
            suggestions.push("核对文件描述符类型和同期块设备延迟，管道或套接字等待也可能造成读写缓慢。");
        if (entries.some(e => ["epoll_wait", "epoll_pwait", "epoll_pwait2", "poll", "ppoll"].includes(e.name) && e.slow))
            suggestions.push("核对事件循环是否正常空闲，等待事件本身不足以支持增加 CPU 配额。");
        const sleep = ["clock_nanosleep", "nanosleep"];
        if (entries.some(e => e.slow && sleep.includes(e.name)))
            suggestions.push("休眠调用通常是主动等待，需对照请求的休眠时长，无法仅凭耗时判断调度异常。");
        if (waitP95MinUs !== undefined && waitP95MinUs >= 8192)
            suggestions.push("目标线程调度等待 P95 区间下界达到 8.192 ms，建议核对每核负载和亲和性。无法确认与慢调用存在因果关系。");
    }
    return {
        scope, kernelPathStatus, calls, errors, restarts, slow, errorRate: calls ? errors / calls : null,
        topByTime: [...rows].sort((a, b) => b.totalUs - a.totalUs).slice(0, 5),
        topByCount: [...rows].sort((a, b) => b.calls - a.calls).slice(0, 5),
        topByErrors: rows.filter(e => e.errors).sort((a, b) => b.errors - a.errors).slice(0, 5),
        nested: kernelPathStatus === "active" ? nested : null, suggestions
    };
}
