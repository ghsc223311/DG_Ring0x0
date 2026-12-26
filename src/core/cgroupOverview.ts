// Summarize the full tool response before applying any display length limit.
type Data = Record<string, unknown>;
function object(value: unknown): value is Data {
    return !!value && typeof value === "object" && !Array.isArray(value);
}
const yesNo = (value: unknown) => value === true ? "是" : value === false ? "否" : "未知";
const items = (value: unknown) => Array.isArray(value) ? value.filter(object) : [];

export function cgroupSummary(name: string, data: Data): string | undefined {
    if (name === "detect_cgroup") {
        const mounts = items(data.mounts);
        const controllers = (key: string) => mounts.find(m => Array.isArray(m.controllers) && m.controllers.includes(key));
        const cpu = controllers("cpu");
        const management = object(data.management) ? data.management : {};
        const lines = [`/proc/self/mountinfo 检测模式 ${data.mode ?? "未知"}`];
        if (cpu) {
            lines.push(`v1 cpu 挂载 ${cpu.target}，只读挂载 ${yesNo(cpu.readOnly)}，cpuacct 挂载 ${controllers("cpuacct")?.target ?? "未见"}`);
            lines.push("项目提供 v1 子组 CFS 配额、周期查询与 shares 权重管理。具体值需指定受管子组，未验证写入和 RT 带宽接口。");
            lines.push(`管理根 ${management.configuredRoot ?? "未知"}，已初始化 ${yesNo(management.initialized)}，目录访问检查可写 ${yesNo(management.writable)}`);
            if (management.code) lines.push(`管理根检测状态 ${management.code}`);
        } else if (data.mode === "v1" || data.mode === "hybrid") {
            lines.push("未在 v1 挂载表中检测到 cpu 控制器。");
        }
        return lines.join("。");
    }
    if (name === "list_cgroups") {
        const count = Array.isArray(data.groups) ? data.groups.length : undefined;
        return `管理根 ${data.root ?? "未知"}，已初始化 ${yesNo(data.initialized)}，直接子组数 ${count ?? "未知"}` +
            (count === 0 ? "。没有可查询配额或权重的受管子组，不能据此判断整机无限制。" : "");
    }
    if (name === "get_cgroup_v2_cpu" || name === "detect_cgroup_v2") {
        if (data.mounted !== true) return "未确认 cgroup v2 统一挂载，CPU 管理能力未知。";
        const cpu = object(data.cpu) ? data.cpu : {};
        const hasCpu = (list: unknown) => Array.isArray(list) ? yesNo(list.includes("cpu")) : "未知";
        const lines = [
            `cgroup v2 管理根 ${data.root ?? "未知"}${data.temporary ? "（临时委派）" : ""}`,
            `cgroup.controllers 包含 cpu ${hasCpu(data.controllers)}，subtree_control 已启用 cpu ${hasCpu(data.enabled)}`,
            `目录访问检查可写 ${yesNo(data.writable)}，未验证实际写入权限`
        ];
        if (data.cpu) lines.push(`管理根 cpu.max（配额与周期）${cpu.max ?? "未读取到"}，cpu.weight（相对权重）${cpu.weight ?? "未读取到"}。不能外推到子组。`);
        if (typeof data.canTrial === "boolean") lines.push(`当前探测允许隔离试验 ${yesNo(data.canTrial)}`);
        return lines.join("。");
    }
    if (name === "get_process_cgroup") {
        const pid = object(data.identity) ? data.identity.pid : undefined;
        const cpu = items(data.memberships).find(m => Array.isArray(m.controllers) && m.controllers.includes("cpu"));
        return `PID ${pid ?? "未知"}，CPU 组 ${cpu?.path ?? "未知"}，线程归属一致 ${yesNo(data.cpuMembershipUniform)}`;
    }
    return undefined;
}
