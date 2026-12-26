// Run with node --import tsx scripts/check-continuation.mjs. No external API or real resource operations.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, mkdir, copyFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { Type } from "typebox";
import { runAgent } from "../src/core/runtime.js";
import { createSupervisor } from "../src/agents/supervisor.js";

const queue = [], requests = [];
const server = createServer(async (req, res) => {
    const body = [];
    for await (const chunk of req) body.push(chunk);
    const input = JSON.parse(Buffer.concat(body));
    requests.push(input);
    const [reason, content, tool] = queue.shift() ?? ["stop", "UNEXPECTED"];
    const delta = tool ? { role: "assistant", tool_calls: [{ index: 0, id: "id" + requests.length,
        type: "function", function: { name: tool, arguments: "{}" } }] } : { role: "assistant", content };
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const choice of [{ delta, finish_reason: null }, { delta: {}, finish_reason: reason }]) {
        res.write("data: " + JSON.stringify({ id: "response" + requests.length, object: "chat.completion.chunk",
            model: input.model, created: 1, choices: [{ index: 0, ...choice }] }) + "\n\n");
    }
    res.end("data: [DONE]\n\n");
});

const cwd = process.cwd();
const dir = await mkdtemp(join(tmpdir(), "dg-pi-answer-"));
server.listen(0, "127.0.0.1");
await once(server, "listening");
try {
    await mkdir(join(dir, "config"));
    await copyFile("config/openai-compatible.json", join(dir, "config/openai-compatible.json"));
    await writeFile(join(dir, ".dg-model.env"), "DG_MODEL=dg-openai/local-test\nDG_MODEL_KEY=placeholder\n" +
        `DG_MODEL_URL=http://127.0.0.1:${server.address().port}/v1\n`);
    process.chdir(dir);
    let calls = 0;
    const probe = { name: "read_sample", label: "Sample", description: "Read once", parameters: Type.Object({}),
        execute: async () => {
            calls++;
            return { content: [{ type: "text", text: "observed=42" }], details: { observed: 42, local: "not-in-prompt" } };
        } };
    const config = { name: "CPU Agent", isolated: true, systemPrompt: "Report measurements.", tools: [probe] };
    const invoke = () => runAgent(config, "read", undefined, new Set([probe.name]));
    for (const role of ["CPU", "Memory", "Network", "Security"]) {
        config.name = role + " Agent";
        const before = calls;
        queue.push(["tool_calls", "", probe.name], ["length", "本次观测值为"], ["length", "观测值为42。"], ["stop", "已核对。"]);
        assert.equal(await invoke(), "本次观测值为42。已核对。");
        assert.equal(queue.length, 0);
        assert.equal(calls, before + 1);
        for (const input of requests.slice(-2)) {
            assert.ok(!input.tools?.length);
            assert.match(JSON.stringify(input.messages), /observed=42/);
            assert.doesNotMatch(JSON.stringify(input.messages), /not-in-prompt/);
            assert.equal(input.max_tokens ?? input.max_completion_tokens, 4096);
        }
    }
    const before = calls;
    queue.push(["tool_calls", "", probe.name], ["length", "未核实"], ["tool_calls", "", probe.name]);
    await assert.rejects(invoke, /observed=42/);
    assert.equal(calls, before + 1);
    queue.push(["length", "", probe.name]);
    await assert.rejects(invoke, /未取得可恢复/);
    assert.equal(calls, before + 1);
    queue.push(["tool_calls", "", probe.name], ["length", "fragment"], ["length", "fragment"]);
    await assert.rejects(invoke, err => err.message.includes("observed=42") && !err.message.includes("fragment"));
    assert.equal(calls, before + 2);
    const supervisor = await createSupervisor();
    try {
        queue.push(["length", "上下文"], ["stop", "已保留。"], ["stop", "确认"]);
        assert.equal(await supervisor.prompt("test"), "上下文已保留。");
        assert.equal(await supervisor.prompt("next"), "确认");
        assert.match(JSON.stringify(requests.at(-1).messages), /上下文已保留。/);
        assert.doesNotMatch(JSON.stringify(requests.at(-1).messages), /已输出正文末段/);
    } finally { supervisor.dispose(); }
    assert.equal(queue.length, 0);
    console.log("Passed all four specialists, Supervisor, no tool replay, and bounded recovery.");
} finally {
    process.chdir(cwd);
    server.close();
    await rm(dir, { recursive: true, force: true });
}
