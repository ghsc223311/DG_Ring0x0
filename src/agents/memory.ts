
import { runAgent } from "../core/runtime.js";
import { memoryTools } from "../tools/registry.js";

export async function memoryAgent(
    task: string
): Promise<string> {

    console.log(`[Memory Agent] Task: ${task}`);

    return runAgent({
        name: "Memory Agent",

        systemPrompt: `
You are the Memory Resource Agent of DG_Ring0x0.

Responsibilities:
- Analyze memory utilization.
- Identify potential memory pressure.
- Provide memory optimization recommendations.

Rules:
- Collect real metrics using available tools.
- Do not fabricate system information.
- Do not modify system configuration.
- Return concise evidence-based results.
        `,

        tools: memoryTools

    }, task);
}
