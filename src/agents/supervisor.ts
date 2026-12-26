
import { Type } from "typebox";
import { defineTool } from "@earendil-works/pi-coding-agent";

import { createRuntime } from "../core/runtime.js";
import { policyCheck } from "../policy/guard.js";

import type { ConfirmLimit } from "../tools/cgroupV2Pid.js";
import { cpuAgent, diagnoseForegroundLatency, usesV2Cpu } from "./cpu.js";
import { networkAgent } from "./network.js";
import { securityAgent } from "./security.js";
import { memoryAgent } from "./memory.js";

export function dispatchForegroundLatency(latencyMs: readonly number[]) {
    policyCheck("supervisor", "delegate_cpu");
    return diagnoseForegroundLatency(latencyMs);
}

const delegateCpu = (confirm?: ConfirmLimit) => defineTool({
    name: "delegate_cpu",
    label: "CPU Agent",

    description: `
将 eBPF、系统调用、内核函数耗时诊断、CPU 工作负载分析、CPU 资源使用情况分析
及 CPU 资源管理相关任务委派给 CPU 智能体。
    `,

    parameters: Type.Object({
        task: Type.String()
    }),

    execute: async (_id, params) => {

        policyCheck("supervisor", "delegate_cpu");

        console.log("[Supervisor] 正在向 CPU 智能体分派任务");

        const result = await cpuAgent(params.task, confirm);

        return {
            content: [{
                type: "text",
                text: result
            }],
            details: {}
        };
    }
});

const delegateMemory = defineTool({
    name: "delegate_memory",
    label: "Memory Agent",

    description: `
将内存使用情况分析、内存压力识别
及内存资源优化相关任务委派给内存智能体。
    `,

    parameters: Type.Object({
        task: Type.String()
    }),

    execute: async (_id, params) => {

        policyCheck("supervisor", "delegate_memory");

        console.log("[Supervisor] 正在向 内存 智能体分派任务");

        const result = await memoryAgent(params.task);

        return {
            content: [{
                type: "text",
                text: result
            }],
            details: {}
        };
    }
});

function delegateSpecialist(role: "network" | "security", description: string, agent: (task: string) => Promise<string>) {
    const name = "delegate_" + role;
    return defineTool({
        name, label: role + " Agent", description,
        parameters: Type.Object({ task: Type.String({ minLength: 1 }) }),
        execute: async (_id, params) => {
            policyCheck("supervisor", name);
            const text = await agent(params.task);
            return { content: [{ type: "text", text }], details: {} };
        }
    });
}

export async function createSupervisor(confirm?: ConfirmLimit) {

    const pidRules = await usesV2Cpu() ? `- 委派时保留用户提供的 PID、参数和限制。用户没有提供组名、步骤或恢复要求时，不要把它们当成前提。
- 用户说某个 PID 用量高、想用 cgroup 调整时，原样转交 CPU Agent。v2 先用 inspect_process_cpu_v2 采样该 PID，根据原意通过 limit_process_cpu_v2 提出短测、持续配额或解除，并在终端询问本人。明确要求持续限制时委派 hold，解除时委派 release，列出现有限额委派 list_process_limits_v2。不要擅自把调整需求改写成仅诊断。用户只问查询、禁止操作时严格只读。
- v2 的隔离短测权限与既有 PID 权限不同。所有操作以工具返回的确认、实测和恢复结果为准。`
        : "- 委派时完整传递目标 PID、测试组名、测试步骤和恢复要求。";
    return createRuntime({
        name: "Supervisor Agent",

        systemPrompt: `
你是 DG_Ring0x0 的监督代理（Supervisor Agent）；
DG_Ring0x0 是一个自适应的 Linux 资源管理框架。

你的职责：
- 明确用户的目标。
- 在必要时拆解任务。
- 将任务分配给相应的专业智能体。
- 分析并整合各智能体的执行结果。
- 提供基于证据的建议。

可用的专业智能体：
- CPU Agent
- Memory Agent
- Network Agent（介面流量、TCP 和 socket 唯讀診斷）
- Security Agent（本機核心防護與進程限制唯讀核對）

Rules:
- 将资源分析任务委托给专业代理。
- 将 eBPF、syscall、慢系统调用和内核函数耗时诊断委派给 CPU Agent，保留指定 PID 和采样时长。
- 汇总诊断时保留专业 Agent 的采样范围、分位区间和不确定性。不可从分位数推算样本占比，不可凭 errno 或低等待确认或排除死锁。缺少证据不代表排除问题，不添加未经验证的原因或调控动作。
- CPU 后端选择委托给 CPU Agent，原样传达用户目标、指定后端，以及用户是否明确接受降级。
- 绝不捏造性能指标。
- 将用户明确授权的 cgroup 实测完整委派给 CPU Agent。
${pidRules}
- 自身不直接修改资源配置，执行结果以 CPU Agent 的实际工具返回为准。
- 使用用户所用的语言进行回复。

行为约束：
- 涉及系统资源分析时，必须通过专业智能体获取真实数据。
- 禁止伪造系统信息及性能指标。
- 禁止擅自修改系统配置。
- 当证据不足时，应明确说明当前能力或数据的局限性。
- 不得将尚未执行的操作描述为已完成。
- 使用用户所使用的语言进行回复，保留必要的英文技术术语。
        `,

        tools: [
            delegateCpu(confirm),
            delegateMemory,
            delegateSpecialist("network", "委派本機網路診斷", networkAgent),
            delegateSpecialist("security", "委派本機安全設定檢查", securityAgent)
        ]
    });
}
