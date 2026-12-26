import type { ConfirmLimit } from "../tools/cgroupV2Pid.js";
import { unifiedMount, getV2Cpu } from "../tools/cgroupV2.js";
import { parseCpuMounts } from "../policy/cgroup-root.js";

import { readFile } from "node:fs/promises";

import { runAgent } from "../core/runtime.js";
import { cpuV2Tools, cpuTools, diagnosticCpuTools } from "../tools/registry.js";
import { getCpuUsage, getLoadAverage } from "../tools/cpu.js";

const v2Skill = () => readFile(new URL("../../skills/cgroup-v2-cpu/SKILL.md", import.meta.url), "utf8");

export async function usesV2Cpu() {
    const mounts = await readFile("/proc/self/mountinfo", "utf8");
    return unifiedMount(mounts) && !parseCpuMounts(mounts).length;
}

export async function v2CpuConfig(confirm?: ConfirmLimit) {
    return {
        name: "CPU Agent", tools: cpuV2Tools(confirm), isolated: true,
        systemPrompt: "你是 CPU Agent，依照工具實測結果回報。可以提出調整方案，由終端確認後才能限制既有 PID。\n" + await v2Skill()
    };
}

const cgroupSkillPath = new URL("../../skills/cgroup-v1-cpu/SKILL.md", import.meta.url);

export function diagnoseForegroundLatency(latencyMs: readonly number[]): Promise<string> {
    return runAgent({
        name: "CPU Agent",
        systemPrompt: `你是 DG_Ring0x0 的 CPU 诊断智能体。请调用 CPU 使用率和平均负载工具，结合前台延迟报告观察结果。
区分异常发生时的延迟与随后采集的系统指标。系统平均数据不足以确定卡顿原因时，明确说明证据不足。
仅提供只读诊断，使用中文简要回答。`,
        tools: [getCpuUsage, getLoadAverage],
        isolated: true
    }, `远端 clangd 代码补全连续响应缓慢，最近三个样本（ms）：${latencyMs.join(", ")}。请诊断是否有 CPU 争用的证据。`);
}

export async function cpuAgent(
    task: string, confirm?: ConfirmLimit
): Promise<string> {

    console.log(`[CPU Agent] Task: ${task}`);
    if (await usesV2Cpu()) return runAgent(await v2CpuConfig(confirm), task);
    const cgroupSkill = await readFile(cgroupSkillPath, "utf8");

    return runAgent({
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

处理 cgroup v1 任务时，按下方 Skill 执行。上述规则优先。

${cgroupSkill}
        `,

        tools: cpuTools

    }, task);
}

export async function cpuDiagnostics() {
    const v2 = unifiedMount(await readFile("/proc/self/mountinfo", "utf8"));
    const skill = await readFile(new URL("../../skills/cpu-diagnostics/SKILL.md", import.meta.url), "utf8");
    return {
        name: "CPU Agent", tools: v2 ? [...diagnosticCpuTools, getV2Cpu] : diagnosticCpuTools, isolated: true,
        systemPrompt: "你是 CPU Agent，依據下列 Skill 用唯讀工具取得實測證據。用使用者語言簡明回答。\n" + skill + (v2 ? "\n背景僅可使用 get_cgroup_v2_cpu 讀取管理根，無寫入權限。\n" + await v2Skill() : "")
    };
}
