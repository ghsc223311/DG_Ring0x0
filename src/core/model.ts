import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";

export const file = ".dg-model.env";
export function readSelection() {
    try { return parseEnv(readFileSync(file, "utf8")); }
    catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
        return {};
    }
}

export async function selectModel(settings = readSelection()) {
    const { DG_MODEL: name, DG_MODEL_KEY: key, DG_MODEL_URL: url } = settings;
    if (!name) return {};
    const split = name.indexOf("/");
    if (split < 1 || !/^[\w.:-]+\/[\w.:/+-]+$/.test(name)) throw Error("請使用 provider/model-id");
    const provider = name.slice(0, split), id = name.slice(split + 1);
    const modelRuntime = await ModelRuntime.create();
    if (provider === "dg-openai") {
        if (!url || !key) throw Error("自訂接口需要 Base URL 和獨立金鑰");
        const u = new URL(url);
        if (u.username || u.password || u.search || u.hash || (u.protocol !== "https:" &&
            !(u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname))))
            throw Error("請使用 HTTPS 或本機 HTTP，網址不可含憑證或查詢參數");
        const template = JSON.parse(readFileSync("config/openai-compatible.json", "utf8"));
        const [chat] = template.models;
        modelRuntime.registerProvider(provider, {
            ...template, baseUrl: url.replace(/\/+$/, ""), models: [{ ...chat, id, name: id }]
        });
    }
    const model = modelRuntime.getModel(provider, id);
    if (!model) throw Error("PI 找不到這個模型，請先用 ./setting.sh --list 查詢");
    if (key) await modelRuntime.setRuntimeApiKey(provider, key);
    if (!modelRuntime.hasConfiguredAuth(provider)) throw Error("找不到此供應商的憑證，請設定 API Key");
    return { modelRuntime, model };
}
