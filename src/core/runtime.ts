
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
}

export async function createRuntime(config: AgentConfig) {
    
    const loader = new DefaultResourceLoader({
        cwd: process.cwd(),
        agentDir: getAgentDir(),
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

        return session.getLastAssistantText()
            ?? "No response from agent";

    } finally {
        session.dispose();
    }
}
