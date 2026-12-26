import type { ConfirmLimit } from "../tools/cgroupV2Pid.js";
import type { Execution } from "../core/interactiveRequest.js";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { unifiedMount, getV2Cpu } from "../tools/cgroupV2.js";
import { parseCpuMounts } from "../policy/cgroup-root.js";

import { readFile } from "node:fs/promises";

import { runAgent } from "../core/runtime.js";
import { cpuV2Tools, cpuTools, diagnosticCpuTools } from "../tools/registry.js";
import { getCpuUsage, getLoadAverage } from "../tools/cpu.js";
import { getEbpfMetrics } from "../tools/ebpf.js";
import { detectCgroup, listCgroups } from "../tools/cgroup.js";
import { cgroupSummary } from "../core/cgroupOverview.js";
import { IncompleteDiagnosis } from "../core/diagnosisRecovery.js";
import { ScheduleHistory } from "../core/ebpfSchedule.js";
import type { queryEbpf } from "../core/ebpfQuery.js";
import { ebpfReport } from "../core/ebpfReport.js";

const v2Skill = () => readFile(new URL("../../skills/cgroup-v2-cpu/SKILL.md", import.meta.url), "utf8");

export async function usesV2Cpu() {
    if (process.platform !== "linux") return false;
    const mounts = await readFile("/proc/self/mountinfo", "utf8");
    return unifiedMount(mounts) && !parseCpuMounts(mounts).length;
}

// A version/capability query needs no child model, PID scan or trial delegation.
export async function cpuManagementOverview(id: string, context: Parameters<ToolDefinition["execute"]>[4],
    execution: Execution) {
    const signal = execution.signal;
    const lines: string[] = [];
    async function read(tool: ToolDefinition) {
        signal.throwIfAborted();
        const result = await tool.execute(id, {}, signal, undefined, context);
        const data = result.details as Record<string, unknown>;
        if (result.isError || data.success === false) throw new Error(`${tool.name} 查询失败（${data.code ?? "未知"}）`);
        lines.push(`${tool.name}：${cgroupSummary(tool.name, data)}`);
        return data;
    }
    if (await usesV2Cpu()) {
        await read(getV2Cpu);
    } else {
        const data = await read(detectCgroup);
        const management = data.management as { available?: boolean; initialized?: boolean } | undefined;
        if (management?.available && management.initialized) {
            try { await read(listCgroups); }
            catch (error) {
                signal.throwIfAborted();
                throw new IncompleteDiagnosis(lines.join("\n") + "\n部分结果，" +
                    (error instanceof Error ? error.message : "子组查询失败"), true, [detectCgroup.name]);
            }
        }
    }
    return lines.join("\n");
}

export async function v2CpuConfig(confirm?: ConfirmLimit) {
    const [cgroupSkill, ebpfSkill] = await Promise.all([v2Skill(), readFile(ebpfSkillPath, "utf8")]);
    return {
        name: "CPU Agent", tools: cpuV2Tools(confirm), isolated: true,
        systemPrompt: "你是 CPU Agent，依照工具實測結果回報。可以提出調整方案，由終端確認後才能限制既有 PID。\n" +
            "詢問 eBPF、系統呼叫或核心函式耗時時，使用 get_ebpf_metrics 並保留指定的 PID 和採樣秒數。只讀診斷不得執行限額或試驗。\n" +
            cgroupSkill + "\n" + ebpfSkill
    };
}

const cgroupSkillPath = new URL("../../skills/cgroup-v1-cpu/SKILL.md", import.meta.url);
const ebpfSkillPath = new URL("../../skills/ebpf-diagnostics/SKILL.md", import.meta.url);

export function diagnoseForegroundLatency(latencyMs: readonly number[]): Promise<string> {
    return runAgent({
        name: "CPU Agent",
        systemPrompt: `你是 DG_Ring0x0 的 CPU 诊断智能体。请调用 CPU 使用率和平均负载工具，结合前台延迟报告观察结果。
区分异常发生时的延迟与随后采集的系统指标。系统平均数据不足以确定卡顿原因时，明确说明证据不足。
仅提供只读诊断，使用中文简要回答。`,
        tools: [getCpuUsage, getLoadAverage],
        isolated: true
    }, `远端 clangd 代码补全连续响应缓慢，最近三个样本（ms）：${latencyMs.join(", ")}。请诊断是否有 CPU 争用的证据。`,
    undefined, new Set([getCpuUsage.name, getLoadAverage.name])).catch(error => {
        if (error instanceof IncompleteDiagnosis && error.partial) return error.message;
        throw error;
    });
}

export async function cpuAgentConfig() {
    const [cgroupSkill, ebpfSkill] = await Promise.all([
        readFile(cgroupSkillPath, "utf8"), readFile(ebpfSkillPath, "utf8")
    ]);
    return {
        name: "CPU Agent",

        systemPrompt: `
你是 DG_Ring0x0 的 CPU 资源管理智能体（CPU Agent）。

你的職責：
- 分析 CPU 工作负载。
- 检查 CPU 利用率。
- 分析系统负载（Workload）。
- 识别潜在的 CPU 瓶颈。
- 提供资源优化建议。
- 向 Supervisor 提供基于真实数据的分析结果

Rules:
- 使用现有工具收集真实的指标数据。
- 严禁伪造系统数据。
- 区分 CPU 利用率与平均负载。
- 死锁和业务进展需要独立证据，不能从 errno 或低等待推断。阈值占比只引用 thresholds。优先对照同一窗口的每核、目标、亲和性及调度数据。只读诊断不得调用写入工具。
- 用户询问 eBPF、系统调用、阻塞或内核函数耗时时调用 get_ebpf_metrics。有明确目标时传入对应 PID。只解释已采集的窗口，说明未挂载模块和数据缺口。系统调用耗时含调度等待，不能与嵌套耗时相加。不要将 futex 等待直接判定为锁竞争，不可据此自动调控或提权。
- 用户询问后端选择或要求变更 CPU 策略时，先调用 plan_cpu_backend。只有用户明确接受 cgroup 作为替代路径，才将 allowCgroupFallback 设为 true。
- 后端计划只描述候选路径。收到 blocked 或 confirmation_required 时，说明原因并停止写操作。使用 cgroup 工具前仍须确认用户授权、目标与范围。
- sched_ext 试验由操作者运行；内核不支持或已有调度器时，解释阻塞原因。不要把 cgroup 配额或权重描述成已完成调度器试验。
- 用户明确要求进行 cgroup 实测时，使用已注册的 cgroup Tools 执行测试。
- 操作范围限于 DG_CGROUP_ROOT 下本次新建的测试组，以及用户指定并授权的测试 PID。
- 操作前查询进程身份和原始 cgroup 归属。
- 保存工具返回的 snapshotId，同一次测试的修改使用同一个 snapshotId。
- 测试完成或中途失败时，使用快照尝试恢复，并核对实际恢复结果。
- 必须实际调用工具；只能报告工具返回的数据，不能把操作计划描述为已执行。
- 提供基于证据且简明扼要的结果。

按任务使用对应 Skill，上述规则优先。解释 eBPF 数据时优先使用工具提供的状态含义和返回码解释。

${ebpfSkill}

${cgroupSkill}
        `,

        tools: cpuTools

    };
}

const readOnly = new Set([
    ...diagnosticCpuTools.map(tool => tool.name), getEbpfMetrics.name, "plan_cpu_backend",
    "detect_cgroup", "list_cgroups", "list_processes", "get_process_info", "get_process_cgroup",
    "list_cgroup_processes", "get_cpu_period", "get_cpu_quota", "get_cpu_shares",
    "get_cgroup_cpu_usage", "get_cgroup_cpu_stats", "detect_cgroup_v2", "get_cgroup_v2_cpu",
    "get_process_cgroup_v2", "inspect_process_cpu_v2", "list_process_limits_v2"
]);

export function interactiveCpuTools(tools: ToolDefinition[], execution: Execution): ToolDefinition[] {
    if (execution.followUp) return tools.filter(tool => readOnly.has(tool.name));
    return tools.map(tool => readOnly.has(tool.name) ? tool : {
        ...tool,
        execute: (...args) => execution.outsideDiagnosis(() => tool.execute(...args))
    });
}

// The scheduling-only delegation uses the same guarded tool, with no generation after sampling.
export async function cpuSchedule(id: string, context: Parameters<ToolDefinition["execute"]>[4],
    execution: Execution, history: ScheduleHistory, params: { pid: number; seconds: number; comparePrevious?: boolean }) {
    execution.signal.throwIfAborted();
    const result = await getEbpfMetrics.execute(id, { pid: params.pid, seconds: params.seconds },
        execution.signal, undefined, context);
    const data: Awaited<ReturnType<typeof queryEbpf>> = result.details;
    if (result.isError || !("samples" in data))
        throw new Error(`get_ebpf_metrics 采样失败（${data.code}）`);
    const report = history.report(data, params.comparePrevious === true);
    if (data.code !== "OK") throw new IncompleteDiagnosis(report, true, [getEbpfMetrics.name]);
    return report;
}

export async function cpuAgent(task: string, confirm?: ConfirmLimit, execution?: Execution,
    history?: ScheduleHistory): Promise<string> {
    console.log(`[CPU Agent] Task: ${task}`);
    const config = await usesV2Cpu() ? await v2CpuConfig(confirm) : await cpuAgentConfig();
    if (!execution) return runAgent(config, task);
    const tools = interactiveCpuTools(config.tools, execution);
    // Ordinary delegations can also establish a baseline. Keep the full result in details.
    const probe = tools.indexOf(getEbpfMetrics);
    if (probe >= 0) tools[probe] = {
        ...getEbpfMetrics,
        execute: async (...args) => {
            const result = await getEbpfMetrics.execute(...args);
            const data: Awaited<ReturnType<typeof queryEbpf>> = result.details;
            if (result.isError || !("samples" in data)) return result;
            const scheduleReport = data.status.scope === "target" ?
                history?.report(data, /对比|比较|上次|上一|基线|比較|對比|baseline|compare/i.test(task)) : undefined;
            const details = { ...data, scheduleReport };
            const text = ebpfReport(details);
            execution.retainReport?.(text);
            return { ...result, content: [{ type: "text" as const, text }], details };
        }
    };
    return runAgent({
        ...config,
        tools,
        isolated: execution.followUp || ("isolated" in config && config.isolated),
        systemPrompt: config.systemPrompt + (execution.followUp ? "\n本次仅限只读补采，禁止调整资源或执行试验。" : "")
    }, task, execution.signal, readOnly);
}

export async function cpuDiagnostics(withEbpf = false) {
    const v2 = await usesV2Cpu();
    const skill = await readFile(new URL("../../skills/cpu-diagnostics/SKILL.md", import.meta.url), "utf8");
    const tools = [
        ...diagnosticCpuTools,
        ...(v2 ? [getV2Cpu] : []),
        ...(withEbpf ? [getEbpfMetrics] : [])
    ];
    const extra = withEbpf ? "\n" + await readFile(ebpfSkillPath, "utf8") +
        "\n使用 get_ebpf_metrics 依任務指定的 PID 與秒數採樣，未指定 PID 時用全系統模式。不可推測無法取得的數據。" : "";
    return {
        name: "CPU Agent", tools, isolated: true,
        systemPrompt: "你是 CPU Agent，依據下列 Skill 用唯讀工具取得實測證據。用使用者語言簡明回答。\n" +
            skill + (v2 ? "\n背景僅可使用 get_cgroup_v2_cpu 讀取管理根，無寫入權限。\n" + await v2Skill() : "") + extra
    };
}
