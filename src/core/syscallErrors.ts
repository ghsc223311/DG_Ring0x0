// The collector emits positive Linux x86_64 errno numbers, even on a non-Linux reader.
const errors = new Map<number, [string, string]>([
    [1, ["EPERM", "操作不允许"]],
    [2, ["ENOENT", "文件或路径不存在"]],
    [4, ["EINTR", "调用被信号中断"]],
    [5, ["EIO", "输入输出错误"]],
    [9, ["EBADF", "文件描述符无效"]],
    [11, ["EAGAIN", "资源暂不可用或等待条件已变化"]],
    [12, ["ENOMEM", "无法分配内存"]],
    [13, ["EACCES", "访问权限不足"]],
    [22, ["EINVAL", "参数无效"]],
    [28, ["ENOSPC", "设备空间不足"]],
    [32, ["EPIPE", "管道或连接的写端失效"]],
    [104, ["ECONNRESET", "连接被对端重置"]],
    [110, ["ETIMEDOUT", "操作超时"]],
    [111, ["ECONNREFUSED", "连接被拒绝"]],
    [115, ["EINPROGRESS", "操作正在进行"]]
]);

// Keep in sync with the restart branch in ebpf/syscall.bpf.c.
const restarts = new Map([
    [512, "ERESTARTSYS"], [513, "ERESTARTNOINTR"],
    [514, "ERESTARTNOHAND"], [516, "ERESTART_RESTARTBLOCK"]
]);

export function explainSlowCall<T extends { name: string; kernelError: number }>(frame: T) {
    const code = frame.kernelError;
    const restart = restarts.get(code);
    if (restart) return { ...frame, returnKind: "restart", errorName: restart,
        errorMeaning: "内核内部重启标记，单独计入 restarts，不能据此判断最终返回结果。" };
    if (code === 0) return { ...frame, returnKind: "success", errorName: "SUCCESS",
        errorMeaning: "未观察到错误返回。" };

    const mapped = errors.get(code);
    let interpretation: string | undefined;
    if (frame.name === "futex" && code === 110)
        interpretation = "定时等待到期可能符合预期，不能单凭超时认定死锁或锁竞争。";
    else if (frame.name === "futex" && code === 11)
        interpretation = "等待条件可能已变化，不代表资源耗尽。";
    else if (code === 11 || code === 115)
        interpretation = "非阻塞操作可能正常返回此码，需结合调用方式判断。";

    return { ...frame, returnKind: mapped ? "errno" : "unknown",
        errorName: mapped?.[0] ?? "UNKNOWN", errorMeaning: mapped?.[1] ?? "未映射的内核返回码，保留原值。", interpretation };
}
