
import {
    createAgentSession,
    DefaultResourceLoader,
    SessionManager,
    getAgentDir,
    type ToolDefinition
} from "@earendil-works/pi-coding-agent";

export interface AgentConfig {
    name: string;
    systemPrompt: string;
    tools: ToolDefinition[];
    isolated?: boolean;
}

export async function createRuntime(config: AgentConfig) {
    
    const loader = new DefaultResourceLoader({
        cwd: process.cwd(),
        agentDir: getAgentDir(),
        ...(config.isolated && { noExtensions: true, noSkills: true, noPromptTemplates: true, noContextFiles: true }),
        systemPromptOverride: () => config.systemPrompt
    })

    await loader.reload();

    const { session } = await createAgentSession({
        resourceLoader: loader,
        sessionManager: SessionManager.inMemory(),
        tools: config.tools.map(tool => tool.name),
        customTools: config.tools
    });

    console.log(`[Runtime] ${config.name} initialized`);

    return session;
}

export async function runAgent(
    config: AgentConfig,
    task: string
): Promise<string> {

    const session = await createRuntime(config);

    try {
        await session.prompt(task);

        const response = session.getLastAssistantText();
        if (config.isolated) {
            const last = session.messages.at(-1);
            if (last?.role !== "assistant" || last.stopReason !== "stop" || !response) {
                throw new Error(last?.role === "assistant" ? last.errorMessage ?? config.name + " returned no complete diagnosis" : config.name + " returned no diagnosis");
            }
        }
        return response ?? "No response from agent";

    } finally {
        session.dispose();
    }
}
