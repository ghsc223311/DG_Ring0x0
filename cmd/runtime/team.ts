import { readFile } from "node:fs/promises";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { runAgent } from "../../src/core/runtime.js";
import { recoverDiagnosis, type DiagnosisMessage } from "../../src/core/diagnosisRecovery.js";
import { policyCheck } from "../../src/policy/guard.js";
import { cpuDiagnostics } from "../../src/agents/cpu.js";
import { memoryDiagnostics } from "../../src/agents/memory.js";
import { networkDiagnostics } from "../../src/agents/network.js";
import { securityDiagnostics } from "../../src/agents/security.js";

const roles = ["cpu", "memory", "network", "security"] as const;
type Role = typeof roles[number];
type Log = (event: string, data: Record<string, unknown>) => void;
const agents = { cpu: cpuDiagnostics, memory: memoryDiagnostics,
    network: networkDiagnostics, security: securityDiagnostics };

export async function diagnose(task: string, log: Log, run = runAgent, experiment?: {
    observations: string; instructions: string; signal?: AbortSignal; ebpf?: never
} | {
    ebpf: true; observations?: never; instructions?: never; signal?: AbortSignal
}) {
    const signal = experiment?.signal;
    signal?.throwIfAborted();
    policyCheck("supervisor", "read_knowledge");
    const knowledge = JSON.parse(await readFile(new URL("./knowledge.json", import.meta.url), "utf8"));
    if (experiment?.ebpf) {
        knowledge.supervisor += "\n本次另開放 CPU Agent 的唯讀 eBPF 診斷，請完整傳遞使用者指定的 PID、秒數和問題。遇到 ebpfIssues 時須說明採樣限制及狀態碼。保留區間與限制，不從分位數推算佔比，勿憑 errno 排除或確認死鎖。";
    }
    const reports: Partial<Record<Role, string>> = {};
    const failed: Role[] = [];
    const ebpfIssues = new Set<string>();
    const measurements: string[] = [];
    // Automatic decisions require a single complete generation from every participant.
    // A joined textual continuation may be displayed, but must not supply a control choice.
    let continuedDecision = false;
    const onContinuation = () => { if (experiment?.observations !== undefined) continuedDecision = true; };

    async function worker(role: Role, objective: string) {
        const readings: DiagnosisMessage[] = [];
        try {
            signal?.throwIfAborted();
            policyCheck("supervisor", "delegate_" + role);
            log("agent_dispatch", { role, objective });
            const evidence = new Set<string>();
            const config = role === "cpu" && experiment?.ebpf ? await cpuDiagnostics(true) : await agents[role]();
            log("skill_loaded", { role, skill: role + "-diagnostics", tools: config.tools.map(t => t.name) });
            const scoped = config.tools.map((tool: ToolDefinition): ToolDefinition => ({
                ...tool,
                async execute(...args) {
                    signal?.throwIfAborted();
                    const result = await tool.execute(...args);
                    readings.push({ role: "toolResult", toolName: tool.name, details: result.details, isError: result.isError });
                    signal?.throwIfAborted();
                    evidence.add(tool.name);
                    if (tool.name === "get_ebpf_metrics") {
                        const code = (result.details as { code?: string })?.code;
                        if (code !== "OK") ebpfIssues.add(code ?? "UNKNOWN");
                        for (const part of result.content) if (part.type === "text") measurements.push(part.text);
                    }
                    log("tool_result", { role, tool: tool.name, data: result.details });
                    return result;
                }
            }));
            const report = await run({
                ...config, tools: scoped, onContinuation,
                systemPrompt: config.systemPrompt + "\n必須逐一呼叫提供的唯讀工具，引用數據，用繁體中文在 150 字內回報。資料不足請明示。" + knowledge[role]
            }, experiment?.observations !== undefined ? objective + "\n先前採集的工作負載數據（與現在工具採樣時間不同）：" + experiment.observations : objective, signal);
            signal?.throwIfAborted();
            if (evidence.size !== scoped.length) throw new Error("Incomplete evidence");
            reports[role] = report;
            log("agent_completed", { role, report });
        } catch {
            if (signal?.aborted) return;
            // Only the explicitly scoped read-only diagnostics above can populate this list.
            if (readings.length) {
                const local = recoverDiagnosis(readings, new Set(readings.map(m => m.toolName!)));
                reports[role] = local.message;
            }
            failed.push(role);
            log("agent_failed", { role });
        }
    }

    const issues = () => ebpfIssues.size ? { ebpfIssues: [...ebpfIssues] } : {};
    let batch: Promise<void> | undefined;
    const objective = Type.String({ minLength: 1, maxLength: 800 });
    const delegate = defineTool({
        name: "delegate_team", label: "Delegate to specialists",
        description: "一次為四名專家分別指定具體任務，並行執行並返回各自的實測報告。",
        parameters: Type.Object({ cpu: objective, memory: objective, network: objective, security: objective }),
        execute: async (_id, tasks) => {
            batch ??= Promise.all(roles.map(role => worker(role, tasks[role]))).then(() => {});
            await batch;
            const details = { reports, failed, ...issues() };
            return { details, content: [{ type: "text", text: JSON.stringify(details) }] };
        }
    });

    let fallback = false;
    const summary = await run({
        name: "Supervisor Agent", isolated: true, tools: [delegate], onContinuation,
        systemPrompt: "你是資源管控 Supervisor。先依據需求拆解四個角色的調查目標，必須呼叫一次 delegate_team。收到結果後用繁體中文整合報告，註明失敗角色，勿替其推測結果。" + knowledge.supervisor + (experiment?.instructions ?? "")
    }, task, signal).catch(async error => {
        signal?.throwIfAborted();
        if (!batch) throw error;
        await batch;
        fallback = true;
        return Object.entries(reports).map(([role, report]) => `[${role}] ${report}`).join("\n");
    });
    signal?.throwIfAborted();
    if (!batch || !Object.keys(reports).length) throw new Error("No specialist results");
    return { summary, reports, failed, ...issues(), ...(measurements.length && { measurements }),
        partial: fallback || continuedDecision || failed.length > 0 || ebpfIssues.size > 0 };
}
