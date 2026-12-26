import { moduleNames } from "./ebpf.js";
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

function brief(value: unknown, limit: number) {
    const text = typeof value === "string" ? value : JSON.stringify(value);
    return text.length <= limit ? text : text.slice(0, limit) + "…（摘要已截短）";
}

// Keep the status and actual windows ahead of potentially large per-core and syscall lists.
function ebpfSummary(data: Record<string, unknown>) {
    const samples = Array.isArray(data.samples) ? data.samples.filter(record) : [];
    const status = record(data.status) ? data.status : {};
    const probes = moduleNames.map(name => `${name}=${status[name] ?? "unknown"}`).join("，");
    const lines = [
        `${data.code}，scope=${status.scope}，pid=${status.pid}，${probes}`,
        `实际窗口 ${samples.length}，intervalMs=${JSON.stringify(samples.map(s => s.intervalMs))}`,
        `kernelPaths=${status.kernelPaths}，kernelPathStatus=${status.kernelPathStatus}。${status.kernelPathMeaning ?? ""}`
    ];
    if (status.scope === "system") lines.push("全系统模式下 scheduling=null 属于预期，系统调度等待看 systemWait。");
    if (Array.isArray(data.limitations) && data.limitations.length) lines.push(brief(data.limitations, 500));
    if (data.combinedWait) lines.push("combinedWait=" + brief(data.combinedWait, 700));
    if (status.scope === "target") {
        const target = samples.map(s => ({
            target: record(s.proc) ? s.proc.target : undefined,
            targetWait: s.targetWait, scheduling: s.scheduling
        }));
        lines.push("目标窗口=" + brief(target, 900));
    }
    if (Array.isArray(data.slowest) && data.slowest.length) lines.push("慢调用=" + brief(data.slowest, 750));
    return lines.join("\n");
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
        default: return brief(data, 1200);
    }
}

// Specialist sessions are new for each delegation. Never recover from the persistent Supervisor history.
export function recoverDiagnosis(messages: readonly DiagnosisMessage[], allowed: ReadonlySet<string>, reason?: string) {
    const last = messages.at(-1);
    const assistant = last?.role === "assistant" ? last : undefined;
    const stop = assistant?.stopReason;
    const cause = reason ?? (stop === "stop" ? "模型未返回正文" :
        stop === "length" ? "模型输出达到长度上限" : `模型未完成报告（${stop ?? "无最终回复"}）`);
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
            (ebpf && (!["OK", "PARTIAL", "TARGET_EXIT"].includes(String(data.code)) || !record(data.status)))) {
            const code = record(data) && typeof data.code === "string" ? data.code : "无有效数据";
            failures.push(`${name}：${code}`);
            continue;
        }
        const group = cgroupSummary(name, data);
        sources.add(name);
        const line = `${name}：${ebpf ? ebpfSummary(data) : group ?? cpuReading(name, data)}`;
        if (ebpf || group) results.unshift(line);
        else results.push(line);
    }
    const lines = [cause, results.length ? "部分结果，仅保留本次只读工具实测，分析未完成。" : "未取得可恢复的只读数据。"];
    if (results.length) lines.push(brief(results.join("\n"), 6000));
    if (failures.length) lines.push("工具失败或缺失：" + brief(failures.join("，"), 500));
    if (excluded) lines.push("其他工具的执行结果未纳入摘要，不得推断调整成功或重试操作。");
    if (results.length && !excluded && stop === "length" && Array.isArray(assistant?.content)) {
        const fragment = assistant.content.filter(c => c.type === "text").map(c => c.text).join("").trim();
        if (fragment) lines.push("模型片段（已截断，未经核实）：" + brief(fragment, 800));
    }
    return new IncompleteDiagnosis(lines.join("\n"), results.length > 0, [...sources]);
}
