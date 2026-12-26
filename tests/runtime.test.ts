import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { cpuDelta } from "../cmd/runtime/metrics.js";

test("CPU deltas exclude guest double counting and separate io wait and steal", () => {
    const zero = Array(10).fill(0);
    assert.equal(cpuDelta([], zero), null);
    assert.equal(cpuDelta(zero, zero), null);
    assert.deepEqual(cpuDelta(zero, [10, 5, 10, 50, 10, 4, 6, 5, 8, 2]),
        { busyPct: 35, ioWaitPct: 10, stealPct: 5 });
});

test("loopback runtime samples Linux and detects slow requests without model calls",
    { skip: process.platform !== "linux", timeout: 30000 }, async t => {
    const child = spawn(process.execPath, ["--import", "tsx", "cmd/runtime/main.ts", "--port", "0", "--stdin"],
        { stdio: ["pipe", "pipe", "inherit"] });
    t.after(() => { if (child.exitCode === null) child.kill("SIGKILL"); });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const first = JSON.parse((await lines.next()).value);
    assert.equal(first.event, "listening");
    const url = "http://127.0.0.1:" + first.port + "/api/";
    assert.equal((await fetch(url + "health")).status, 200);
    assert.equal((await fetch(url + "status", { method: "POST" })).status, 405);
    assert.equal((await fetch(url + "unknown")).status, 404);
    child.stdin.write("-2\n230\n");
    await sleep(600);
    child.stdin.write("240\n");
    await sleep(600);
    child.stdin.write("250\n260\n");
    assert.equal(JSON.parse((await lines.next()).value).event, "invalid_latency");
    assert.equal(JSON.parse((await lines.next()).value).event, "foreground_degraded");
    const status = await (await fetch(url + "status")).json();
    assert.ok(status.latest.memoryKiB.total > 0);
    assert.ok(status.latest.cpu.busyPct >= 0);
    assert.deepEqual(status.events.map((e: { event: string }) => e.event),
        ["listening", "invalid_latency", "foreground_degraded"]);
    const exit = once(child, "exit");
    child.kill("SIGTERM");
    assert.deepEqual(await exit, [0, null]);
});
