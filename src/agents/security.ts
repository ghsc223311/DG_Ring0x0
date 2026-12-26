import { runAgent } from "../core/runtime.js";
import { securityTools } from "../tools/registry.js";
import { readFile } from "node:fs/promises";

export async function securityDiagnostics() {
    const skill = await readFile(new URL("../../skills/security-diagnostics/SKILL.md", import.meta.url), "utf8");
    return {
        name: "Security Agent", tools: securityTools, isolated: true,
        systemPrompt: "你是 Security Agent，依據下列 Skill 用唯讀工具取得實測證據。用使用者語言簡明回答。\n" + skill
    };
}

export async function securityAgent(task: string, signal?: AbortSignal) {
    return runAgent(await securityDiagnostics(), task, signal, new Set(securityTools.map(t => t.name)));
}
