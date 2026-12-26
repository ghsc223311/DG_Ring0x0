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

test("automatic CPU backend selection survives missing sched_ext and rejects partial or unavailable choices", async () => {
    const { createController } = await import("../cmd/runtime/auto.js");
    for (const backend of ["cgroup_v1", "cgroup_v2"] as const) {
        for (const choice of [backend, "rusty", "partial", "default", "unmanaged"]) {
            const target = { id: "42/500", pid: 42, start: "500", origin: "/dg-auto", backend, percent: 50 };
            let diagnoses = 0, writes = 0;
            const controller = createController(() => {}, { binary: "", ops: "", allowTuning: false }, {
                groups: {
                    backend, percent: 50, bound: undefined, managed: "/dg-auto",
                    async select(ids) { return choice !== "unmanaged" && ids.includes(target.id) ? target : undefined; },
                    async run(t) {
                        assert.equal(t, target);
                        writes++;
                        return { verified: true, restored: true };
                    }
                },
                status() { throw Error("No SCX status"); }, launch() { throw Error("No SCX launch"); },
                async lock() { throw Error("No SCX lock"); },
                cores: 8, delay: { count: 1, percentile: () => 5e6, reset() {}, disable: () => true },
                async diagnose() {
                    diagnoses++;
                    const selected = choice === "partial" || choice === "unmanaged" ? backend : choice;
                    return { summary: "CHOICE=" + selected, reports: {}, partial: choice === "partial", failed: [] };
                }
            });
            try {
                for (let i = 0; i < 22; i++) {
                    controller.observe({
                        processes: [{ pid: 42, id: target.id, hot: i, name: "worker", threads: 1, runnable: true,
                            cpuPct: 99, writeBps: 0 }],
                        workload: i >= 20 ? { kind: "hot", ids: [target.id] } : { kind: "normal", ids: [] },
                        schedExt: { state: "unknown" }, enableSeq: null, runnable: 1
                    } as Parameters<typeof controller.observe>[0]);
                }
                await sleep(5);
                assert.equal(diagnoses, 1);
                assert.equal(writes, Number(choice === backend));
                if (choice === backend) assert.equal(controller.state().lastOutcome, "quota_verified");
            } finally { controller.stop(); }
        }
    }
});

test("runtime shell and Node entry points reject a non-root UID before startup",
    { skip: process.platform !== "linux" || process.geteuid?.() !== 0 }, async t => {
    const fs = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { spawnSync } = await import("node:child_process");
    const dir = await fs.mkdtemp(join(tmpdir(), "dg-uid-"));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    await fs.chmod(dir, 0o755);
    await fs.mkdir(join(dir, "scripts"));
    for (const file of ["agent.sh", "start.sh", "scripts/service.sh", "scripts/require-root.sh"]) {
        await fs.copyFile(file, join(dir, file));
        await fs.chmod(join(dir, file), 0o755);
    }
    for (const name of ["agent", "start"]) {
        const result = spawnSync("/bin/bash", ["./" + name + ".sh"], {
            uid: 65534, gid: 65534, cwd: dir, encoding: "utf8", timeout: 5000
        });
        assert.equal(result.status, 1);
        assert.ok(result.stderr.includes("sudo ./" + name + ".sh"), result.stderr);
    }
    await assert.rejects(fs.stat(join(dir, ".dg-runtime")), { code: "ENOENT" });
    const source = await fs.readFile("src/core/requireRoot.ts", "utf8");
    const result = spawnSync(process.execPath, ["--input-type=module", "-e",
        "process.geteuid = () => 1000;\n" + source], { encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /root/);
});
