import { runAgent } from "../core/runtime.js";
import { networkTools } from "../tools/registry.js";
import { readFile } from "node:fs/promises";

export async function networkDiagnostics() {
    const skill = await readFile(new URL("../../skills/network-diagnostics/SKILL.md", import.meta.url), "utf8");
    return {
        name: "Network Agent", tools: networkTools, isolated: true,
        systemPrompt: "你是 Network Agent，依據下列 Skill 用唯讀工具取得實測證據。用使用者語言簡明回答。\n" + skill
    };
}

export async function networkAgent(task: string, signal?: AbortSignal) {
    return runAgent(await networkDiagnostics(), task, signal, new Set(networkTools.map(t => t.name)));
}
