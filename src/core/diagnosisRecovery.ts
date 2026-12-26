import { ebpfReport } from "./ebpfReport.js";
import type { reportCollector } from "./ebpfQuery.js";
import { cgroupSummary } from "./cgroupOverview.js";

export type DiagnosisMessage = {
    role: string;
    toolName?: string;
    details?: unknown;
    isError?: boolean;
    stopReason?: string;
    content?: unknown;
};

function record(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

export class IncompleteDiagnosis extends Error {
    constructor(message: string, readonly partial: boolean, readonly sources: string[] = []) { super(message); }
}

function cpuReading(name: string, data: Record<string, unknown>) {
    switch (name) {
        case "get_cpu_info": return `${data.model}，${data.logicalCores} 个逻辑核`;
        case "get_cpu_usage": return `整机 ${data.usage}%（os.cpus()，${data.sampleMs} ms）`;
        case "get_load_average": return `1、5、15 分钟负载 ${data.load1} / ${data.load5} / ${data.load15}`;
        case "get_sched_ext_status": return `内核 ${data.kernelRelease}，支持状态 ${data.support}，运行状态 ${data.state}，调度器 ${data.scheduler ?? "未报告"}`;
        default: return Object.entries(data).map(([key, value]) =>
            key + "=" + (value == null ? "未知" : typeof value === "object" ? JSON.stringify(value) : value)).join("，");
    }
}

// Specialist sessions are new for each delegation. Never recover from the persistent Supervisor history.
export function recoverDiagnosis(messages: readonly DiagnosisMessage[], allowed: ReadonlySet<string>, reason?: string) {
    const cause = reason ?? "未获得完整的模型解读。";
    const results: string[] = [];
    const sources = new Set<string>();
    const failures: string[] = [];
    let excluded = false;
    for (const m of messages) {
        if (m.role !== "toolResult" || !m.toolName) continue;
        const name = m.toolName;
        if (!allowed.has(name)) { excluded = true; continue; }
        const data = m.details;
        const ebpf = name === "get_ebpf_metrics";
        if (m.isError || !record(data) || !Object.keys(data).length || data.success === false || data.ok === false ||
            (ebpf && (!["OK", "PARTIAL", "TARGET_EXIT"].includes(String(data.code)) || !record(data.status) ||
                !Array.isArray(data.samples) || !data.samples.every(record)))) {
            const code = record(data) && typeof data.code === "string" ? data.code : "无有效数据";
            failures.push(`${name}：${code}`);
            continue;
        }
        const group = cgroupSummary(name, data);
        sources.add(name);
        const line = ebpf ? ebpfReport(data as ReturnType<typeof reportCollector>) :
            `${name}：${group ?? cpuReading(name, data)}`;
        if (ebpf || group) results.unshift(line);
        else results.push(line);
    }
    const lines = [cause, results.length ? "以下为本次只读工具的实测结果。" : "未取得可恢复的只读数据。", ...results];
    if (failures.length) lines.push("工具失败或缺失：" + failures.join("，"));
    if (excluded) lines.push("其他工具的执行结果未纳入摘要，不得推断调整成功或重试操作。");
    return new IncompleteDiagnosis(lines.join("\n"), sources.size > 0, [...sources]);
}
