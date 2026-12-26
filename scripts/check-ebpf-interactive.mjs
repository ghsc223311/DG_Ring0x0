// Opt-in Linux integration test: node --import tsx scripts/check-ebpf-interactive.mjs
// Requires BPF privileges. Uses the real Pi runtime with a local scripted provider.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, mkdir, copyFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { createSupervisor } from "../src/agents/supervisor.js";

const pid = process.pid;
const task = `只读 eBPF 采样 PID ${pid} 的 CPU 亲和性、调度等待、抢占和迁移 5 秒，与上次基线对比`;
let requests = 0;
const server = createServer(async (req, res) => {
    const body = [];
    for await (const chunk of req) body.push(chunk);
    const input = JSON.parse(Buffer.concat(body));
    const index = ++requests;
    const name = index === 4 || index === 10 ? "get_ebpf_metrics" : "delegate_cpu";
    const args = index <= 2 ? { task, ebpfSchedule: { pid, seconds: 5, comparePrevious: index === 2 } } :
        index === 9 ? { task: "全系统五模块采样 5 秒" } : index === 10 ? { seconds: 5 } :
        index === 3 ? { task } : { pid, seconds: 5 };
    if (index === 5) {
        const reading = input.messages.at(-1).content;
        assert.match(reading, /上次有效基线/);
        assert.doesNotMatch(reading, /"samples"/);
    }
    if ([6, 8, 12].includes(index)) assert.ok(!input.tools?.length);
    const tool = index <= 4 || index === 9 || index === 10;
    const delta = tool ? { role: "assistant", tool_calls: [{ index: 0, id: "id" + index,
        type: "function", function: { name, arguments: JSON.stringify(args) } }] } :
        { role: "assistant", content: index === 13 ? "get_ebpf_metrics 已返回。" : "unfinished fragment" };
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const choice of [{ delta, finish_reason: null },
        { delta: {}, finish_reason: tool ? "tool_calls" : index === 13 ? "stop" : "length" }]) {
        res.write("data: " + JSON.stringify({ id: "response" + index, object: "chat.completion.chunk",
            model: input.model, created: 1, choices: [{ index: 0, ...choice }] }) + "\n\n");
    }
    res.end("data: [DONE]\n\n");
});

const cwd = process.cwd();
const dir = await mkdtemp(join(tmpdir(), "dg-pi-schedule-"));
server.listen(0, "127.0.0.1");
await once(server, "listening");
try {
    await mkdir(join(dir, "config"));
    await copyFile("config/openai-compatible.json", join(dir, "config/openai-compatible.json"));
    await writeFile(join(dir, ".dg-model.env"), "DG_MODEL=dg-openai/local-test\nDG_MODEL_KEY=placeholder\n" +
        `DG_MODEL_URL=http://127.0.0.1:${server.address().port}/v1\n`);
    process.chdir(dir);
    const supervisor = await createSupervisor();
    try {
        const first = await supervisor.prompt(`只读 eBPF 采样 PID ${pid} 的 CPU 调度 5 秒，建立基线`);
        assert.match(first, /5 窗共/, first);
        assert.equal(requests, 1);
        const second = await supervisor.prompt(task);
        assert.match(second, /上次有效基线/, second);
        assert.equal(requests, 2);
        const fallback = await supervisor.prompt(task);
        assert.equal(requests, 8);
        for (const report of [second, fallback]) {
            assert.match(report, /上次有效基线/);
            assert.match(report, /P50 .*P95 .*P99/);
            assert.match(report, /抢占 .*迁移 /);
            assert.doesNotMatch(report, /摘要已截短|达到长度上限|分析未完成|unfinished fragment/);
        }
        const system = await supervisor.prompt("全系统五模块采样 5 秒");
        assert.equal(requests, 13);
        assert.match(system, /CPU0=[\d.]+%/);
        assert.match(system, /逐窗可运行数（含运行中）\d+/);
        assert.match(system, /用户缺页 \d+，回收 \d+ 次/);
        assert.match(system, /块 I\/O 请求 \d+，平均排队 .*延迟 5 窗/);
        assert.match(system, /TCP 发送 \d+ B，接收 \d+ B，重传 \d+/);
        assert.match(system, /系统调用（system，5\/5 窗）完成 \d+，错误 \d+/);
        assert.doesNotMatch(system, /摘要已截短|达到长度上限|unfinished fragment|上次有效基线/);
        console.log("Passed direct scheduling, double length recovery and system-wide live eBPF.");
    } finally { supervisor.dispose(); }
} finally {
    process.chdir(cwd);
    server.close();
    await rm(dir, { recursive: true, force: true });
}
