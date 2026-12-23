#!/usr/bin/env node
import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// The observer never changes the bytes passed between the client and server.
export function createLspObserver(onMessage) {
    let header = Buffer.alloc(0);
    let remaining = 0;
    let parts = [];
    let observing = true;

    return chunk => {
        if (!observing) return;
        while (chunk.length) {
            if (remaining === 0) {
                chunk = header.length ? Buffer.concat([header, chunk]) : chunk;
                const end = chunk.indexOf("\r\n\r\n");
                if (end < 0 && chunk.length <= 8192) {
                    header = chunk;
                    return;
                }
                const length = /^Content-Length: *([0-9]+) *\r?$/im
                    .exec(chunk.toString("ascii", 0, Math.min(8192, Math.max(0, end))))?.[1];
                remaining = Number(length);
                header = Buffer.alloc(0);
                if (end < 0 || end > 8192 || !Number.isSafeInteger(remaining) ||
                    remaining < 1 || remaining > 8 * 1024 * 1024) {
                    observing = false;
                    return;
                }
                chunk = chunk.subarray(end + 4);
            }
            if (chunk.length) {
                const size = Math.min(chunk.length, remaining);
                parts.push(chunk.subarray(0, size));
                chunk = chunk.subarray(size);
                remaining -= size;
                if (remaining === 0) {
                    const body = parts.length === 1 ? parts[0] : Buffer.concat(parts);
                    parts = [];
                    try {
                        onMessage(JSON.parse(body.toString("utf8")));
                    } catch {
                        // An unusable telemetry frame must not affect the language server.
                    }
                }
            }
        }
    };
}

export function createCompletionTimer(send, now = () => performance.now()) {
    const pending = new Map();
    const maxAgeMs = 30000;
    return {
        request(message) {
            if (!message || typeof message !== "object") return;
            if (message.method === "$/cancelRequest") {
                pending.delete(message.params?.id);
                return;
            }
            if (message.method !== "textDocument/completion" ||
                (typeof message.id !== "string" && typeof message.id !== "number")) return;
            const startedAt = now();
            for (const [id, time] of pending) {
                if (startedAt - time >= maxAgeMs) pending.delete(id);
            }
            if (pending.size >= 512) pending.delete(pending.keys().next().value);
            pending.set(message.id, startedAt);
        },
        response(message) {
            if (!message || typeof message !== "object" || "method" in message) return;
            const startedAt = pending.get(message.id);
            if (startedAt === undefined) return;
            pending.delete(message.id);
            if (!("result" in message) || "error" in message) return;
            const elapsedMs = now() - startedAt;
            if (elapsedMs >= 0 && elapsedMs < maxAgeMs) send(elapsedMs);
        }
    };
}

function runProxy() {
    const fifo = process.env.DG_COMPLETION_LATENCY_FIFO ||
        join(homedir(), ".local/state/dg-ring0x0/completion/samples");
    let writing = false;
    const timer = createCompletionTimer(async elapsedMs => {
        if (writing) return;
        writing = true;
        let file;
        try {
            file = await open(fifo, constants.O_WRONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
            if ((await file.stat()).isFIFO()) await file.write(`${elapsedMs.toFixed(2)}\n`);
        } catch {
            // A stopped guard, a full pipe, or an unavailable sink never blocks completion.
        } finally {
            await file?.close().catch(() => {});
            writing = false;
        }
    });

    const child = spawn(process.env.CLANGD_BINARY || "clangd", process.argv.slice(2),
        { shell: false, stdio: ["pipe", "pipe", "inherit"] });
    let killTimeout;
    const stop = () => {
        if (killTimeout || child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
        child.kill("SIGTERM");
        killTimeout = setTimeout(() => child.kill("SIGKILL"), 2000);
        killTimeout.unref();
    };
    process.stdin.pipe(child.stdin);
    process.stdin.on("data", createLspObserver(timer.request));
    child.stdout.pipe(process.stdout);
    child.stdout.on("data", createLspObserver(timer.response));
    child.stdin.on("error", stop);
    process.stdout.on("error", stop);
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, stop);
    child.once("error", error => {
        console.error(`[clangd latency] ${error.message}`);
        process.exitCode = 1;
        process.stdin.destroy();
    });
    child.once("exit", (code, signal) => {
        clearTimeout(killTimeout);
        process.stdin.destroy();
        process.exitCode = code ?? (signal ? 1 : 0);
    });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) runProxy();
