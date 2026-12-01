
import { runAgent } from "../core/runtime.js";
import { cpuTools } from "../tools/registry.js";

export async function cpuAgent(
    task: string
): Promise<string> {

    console.log(`[CPU Agent] Task: ${task}`);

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
- 请勿修改系统配置。
- 提供基于证据且简明扼要的结果。
        `,

        tools: cpuTools

    }, task);
}
