
import { Type } from "typebox";
import { defineTool } from "@earendil-works/pi-coding-agent";

import { createRuntime } from "../core/runtime.js";
import { policyCheck } from "../policy/guard.js";

import { cpuAgent } from "./cpu.js";
import { memoryAgent } from "./memory.js";

const delegateCpu = defineTool({
    name: "delegate_cpu",
    label: "CPU Agent",

    description: `
Delegate CPU workload analysis and
CPU resource management tasks to CPU Agent.
    `,

    parameters: Type.Object({
        task: Type.String()
    }),

    execute: async (_id, params) => {

        policyCheck("supervisor", "delegate_cpu");

        console.log("[Supervisor] Delegating to CPU Agent");

        const result = await cpuAgent(params.task);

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
Delegate memory analysis tasks
to Memory Agent.
    `,

    parameters: Type.Object({
        task: Type.String()
    }),

    execute: async (_id, params) => {

        policyCheck("supervisor", "delegate_memory");

        console.log("[Supervisor] Delegating to Memory Agent");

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

export async function createSupervisor() {

    return createRuntime({
        name: "Supervisor Agent",

        systemPrompt: `
You are the Supervisor Agent of DG_Ring0x0,
an adaptive Linux resource management framework.

Your responsibilities:
- Understand the user's objectives.
- Decompose tasks when necessary.
- Delegate tasks to appropriate specialist agents.
- Analyze and combine their results.
- Provide evidence-based recommendations.

Available specialist agents:
- CPU Agent
- Memory Agent

Rules:
- Delegate resource analysis to specialist agents.
- Never fabricate performance metrics.
- Do not modify system configuration.
- Respond in the user's language.
        `,

        tools: [
            delegateCpu,
            delegateMemory
        ]
    });
}
