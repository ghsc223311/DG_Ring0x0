import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { constants } from "node:fs";
import { mkdtemp, open, rmdir, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createCompletionTimer, createLspObserver } from "../scripts/clangd-with-latency.mjs";

function frame(message) {
    const body = Buffer.from(JSON.stringify(message));
    return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]);
}

test("observes split frames and multiple UTF-8 messages without losing bytes", () => {
    const messages = [{ id: 1, result: "补全" }, { id: 2, result: null }];
    const bytes = Buffer.concat(messages.map(frame));
    const seen = [];
    const observe = createLspObserver(message => seen.push(message));
    for (const byte of bytes) observe(Buffer.from([byte]));
    assert.deepEqual(seen, messages);
});

test("measures matching completion replies and ignores unrelated, cancelled or failed requests", () => {
    const elapsed = [];
    let now = 100;
    const timer = createCompletionTimer(value => elapsed.push(value), () => now);
    timer.request({ id: 1, method: "textDocument/completion" });
    timer.request({ id: 2, method: "textDocument/completion" });
    timer.request({ id: 3, method: "textDocument/hover" });
    timer.request({ id: 4, method: "textDocument/completion" });
    timer.request({ method: "$/cancelRequest", params: { id: 2 } });
    now = 328;
    timer.response({ id: 3, result: {} });
    timer.response({ id: 2, result: [] });
    timer.response({ id: 4, error: {} });
    timer.response({ id: 1, method: "workspace/configuration" });
    timer.response({ id: 1, result: [] });
    assert.deepEqual(elapsed, [228]);
});

async function runMockServer(fifo) {
    const proxy = fileURLToPath(new URL("../scripts/clangd-with-latency.mjs", import.meta.url));
    const response = frame({ id: 1, result: [{ label: "建议" }] });
    const workload = "process.stdin.resume(); process.stdin.on('end', () => process.stdout.write(Buffer.from(process.argv[1], 'base64')));";
    const child = spawn(process.execPath, [proxy, "-e", workload, response.toString("base64")], {
        env: { ...process.env, CLANGD_BINARY: process.execPath, DG_COMPLETION_LATENCY_FIFO: fifo }
    });
    const chunks = [];
    child.stdout.on("data", chunk => chunks.push(chunk));
    const closed = once(child, "close");
    const bytes = frame({ id: 1, method: "textDocument/completion", params: { comment: "示例" } });
    child.stdin.end(bytes);
    assert.deepEqual(await closed, [0, null]);
    assert.deepEqual(Buffer.concat(chunks), response);
}

test("the proxy forwards exact bytes even when the sample pipe is unavailable", { timeout: 5000 }, async () => {
    await runMockServer(join(tmpdir(), randomUUID(), "missing"));
});

test("a matched reply writes only a numeric latency to the Linux sample pipe",
    { skip: process.platform !== "linux", timeout: 5000 }, async () => {
        const directory = await mkdtemp(join(tmpdir(), "dg-completion-test-"));
        const fifo = join(directory, "samples");
        let reader;
        try {
            execFileSync("mkfifo", ["-m", "600", fifo]);
            reader = await open(fifo, constants.O_RDWR | constants.O_NONBLOCK);
            await runMockServer(fifo);
            const sample = Buffer.alloc(100);
            const { bytesRead } = await reader.read(sample, 0, sample.length, null);
            assert.match(sample.toString("utf8", 0, bytesRead), /^\d+\.\d{2}\n$/);
        } finally {
            await reader?.close();
            await unlink(fifo).catch(error => { if (error.code !== "ENOENT") throw error; });
            await rmdir(directory);
        }
});
