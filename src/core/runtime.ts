import { selectModel } from "./model.js";
import { withContinuation } from "./continuation.js";
import { recoverDiagnosis, type DiagnosisMessage } from "./diagnosisRecovery.js";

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
    onContinuation?: () => void;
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
        ...await selectModel(),
        resourceLoader: loader,
        sessionManager: SessionManager.inMemory(),
        tools: config.tools.map(tool => tool.name),
        customTools: config.tools
    });

    session.agent.streamFunction = withContinuation(session.agent.streamFunction, session.sessionId, config.onContinuation);
    console.log(`[Runtime] ${config.name} initialized`);

    return session;
}

export async function runAgent(
    config: AgentConfig,
    task: string,
    signal?: AbortSignal,
    recoveryTools?: ReadonlySet<string>
): Promise<string> {
    signal?.throwIfAborted();

    const session = await createRuntime(config);
    const abort = () => { void session.abort().catch(() => {}); };
    // Pi can remove a length-limited assistant turn from session.messages after message_end.
    const completed: DiagnosisMessage[] = [];
    const unsubscribe = recoveryTools && session.subscribe(event => {
        if (event.type !== "message_end") return;
        const message = event.message;
        if (message.role === "toolResult" || message.role === "assistant") completed.push(message);
    });

    try {
        signal?.throwIfAborted();
        signal?.addEventListener("abort", abort, { once: true });
        try {
            await session.prompt(task);
        } catch (error) {
            if (!recoveryTools) throw error;
            throw recoverDiagnosis(completed, recoveryTools, signal?.aborted ? "诊断已中止" : "模型请求中断");
        }
        if (signal?.aborted && recoveryTools) throw recoverDiagnosis(completed, recoveryTools, "诊断已中止");
        signal?.throwIfAborted();

        const response = session.getLastAssistantText();
        if (recoveryTools) {
            const last = completed.at(-1);
            if (last?.role !== "assistant" || last.stopReason !== "stop" || !response)
                throw recoverDiagnosis(completed, recoveryTools);
        } else {
            const last = session.messages.at(-1);
            if (last?.role !== "assistant" || last.stopReason !== "stop" || !response) {
                throw new Error(last?.role === "assistant" ? last.errorMessage ?? config.name + " returned no complete diagnosis" : config.name + " returned no diagnosis");
            }
        }
        return response ?? "No response from agent";

    } finally {
        unsubscribe?.();
        signal?.removeEventListener("abort", abort);
        session.dispose();
    }
}
