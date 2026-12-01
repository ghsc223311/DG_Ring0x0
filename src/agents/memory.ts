
import { runAgent } from "../core/runtime.js";
import { memoryTools } from "../tools/registry.js";

export async function memoryAgent(
    task: string
): Promise<string> {

    console.log(`[Memory Agent] Task: ${task}`);

    return runAgent({
        name: "Memory Agent",

        systemPrompt: `
你是 DG_Ring0x0 的内存资源管理智能体（Memory Agent）。

你的職責：
- 分析内存使用情况。
- 识别潜在的内存压力。
- 提供内存优化建议。

Rules:
- 使用现有工具收集真实指标。
- 请勿伪造系统信息。
- 请勿修改系统配置。
- 提供基于证据且简明扼要的结果。
        `,

        tools: memoryTools

    }, task);
}
