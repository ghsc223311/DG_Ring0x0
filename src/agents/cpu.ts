
import { runAgent } from "../core/runtime.js";
import { cpuTools } from "../tools/registry.js";

export async function cpuAgent(
    task: string
): Promise<string> {

    console.log(`[CPU Agent] Task: ${task}`);

    return runAgent({
        name: "CPU Agent",

        systemPrompt: `
You are the CPU Resource Agent of DG_Ring0x0.

Responsibilities:
- Analyze CPU workload.
- Inspect CPU utilization.
- Analyze system load.
- Identify potential CPU bottlenecks.
- Provide resource optimization recommendations.

Rules:
- Use available tools to collect real metrics.
- Never fabricate system data.
- Distinguish CPU utilization from load average.
- Do not modify system configuration.
- Return concise evidence-based results.
        `,

        tools: cpuTools

    }, task);
}
