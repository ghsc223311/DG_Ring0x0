import { readFile } from "node:fs/promises";

import { runAgent } from "../core/runtime.js";
import { memoryTools } from "../tools/registry.js";


export async function memoryDiagnostics() {
    const skill = await readFile(new URL("../../skills/memory-diagnostics/SKILL.md", import.meta.url), "utf8");
    return {
        name: "Memory Agent", tools: memoryTools, isolated: true,
        systemPrompt: "你是 Memory Agent，依據下列 Skill 用唯讀工具取得實測證據。用使用者語言簡明回答。\n" + skill
    };
}

export async function memoryAgent(task: string, signal?: AbortSignal) {
    return runAgent(await memoryDiagnostics(), task, signal, new Set(memoryTools.map(t => t.name)));
}
