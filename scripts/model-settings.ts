import "../src/core/requireRoot.js";
import { ModelRegistry, ModelRuntime, createAgentSession, SessionManager } from "@earendil-works/pi-coding-agent";
import { readFileSync, renameSync, writeFileSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { file, readSelection, selectModel } from "../src/core/model.js";

async function main() {
    const [action, name, url] = process.argv.slice(2);
    if (action === "--list" || action === "--providers") {
        const registry = new ModelRegistry(await ModelRuntime.create());
        if (action === "--providers") {
            console.log([...new Set(registry.getAll().map(m => m.provider))].sort().join("  "));
            return;
        }
        for (const m of registry.getAll()) {
            if (!name || m.provider === name) console.log(m.provider + "/" + m.id);
        }
        return;
    }
    if (action === "--reset") {
        rmSync(file, { force: true });
        console.log("已恢復跟隨 PI");
        return;
    }
    if (action === "--show") {
        const { session } = await createAgentSession({
            ...await selectModel(), sessionManager: SessionManager.inMemory(), tools: []
        });
        try {
            const m = session.model;
            console.log(readSelection().DG_MODEL ? "DG 專案設定" : "跟隨 PI", m && m.provider !== "unknown" ? m.provider + "/" + m.id : "尚未配置模型");
        } finally { session.dispose(); }
        return;
    }
    if (action !== "--save" || !name) throw Error("缺少模型名稱");
    const key = readFileSync(0, "utf8").replace(/\r?\n$/, "");
    if (/[\s"'\\`]/.test(key)) throw Error("金鑰格式無效");
    const options = { DG_MODEL: name, DG_MODEL_URL: url ?? "", DG_MODEL_KEY: key };
    await selectModel(options);
    const tmp = file + "." + randomUUID() + ".env";
    try {
        writeFileSync(tmp, Object.entries(options).map(([k,v]) => k + "=" + JSON.stringify(v)).join("\n") + "\n",
            { mode: 0o600, flag: "wx" });
        renameSync(tmp, file);
    } finally { rmSync(tmp, { force: true }); }
    console.log("已選擇", name, "（本機設定檢查通過，未向模型發送請求）");
}
main().catch(e => {
    console.error(e instanceof Error && /^(請|PI 找不到|自訂接口|找不到|金鑰格式)/.test(e.message)
        ? e.message : "無法讀取或儲存模型設定，請檢查模型、URL 和權限");
    process.exitCode = 1;
});
