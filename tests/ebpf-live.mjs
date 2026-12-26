// Linux opt-in integration test. Only the fixed, time-limited collector needs privileges.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, connect } from "node:net";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const collector = fileURLToPath(new URL("../core/ebpf-collector", import.meta.url));
const node = process.execPath;
const entry = fileURLToPath(new URL("../src/ebpf.ts", import.meta.url));
const modules = ["cpu", "memory", "io", "network", "syscall"];
const size = 65536;

async function loopback() {
    const server = createServer(socket => socket.pipe(socket));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const client = connect(server.address().port, "127.0.0.1");
    try {
        client.end(Buffer.alloc(size, 1));
        let count = 0;
        for await (const data of client) count += data.length;
        assert.equal(count, size);
    } finally {
        client.destroy();
        server.close();
    }
}

async function exercise() {
    const command = [collector, String(process.pid), "5"];
    if (process.argv.includes("--sudo")) command.unshift("sudo", "-n", "--");
    const reader = spawn(node, ["--import", "tsx", entry, "pipe"], { stdio: ["pipe", "pipe", "inherit"] });
    const child = spawn(command[0], command.slice(1), { stdio: ["ignore", "pipe", "inherit"] });
    const closed = Promise.all([once(child, "close"), once(reader, "close")]);
    child.stdout.pipe(reader.stdin);
    const rows = [];
    const slow = [];
    let history;
    try {
        for await (const line of createInterface({ input: reader.stdout })) {
            const row = JSON.parse(line);
            if (row.event === "status") {
                for (const name of modules) assert.equal(row[name], "active", name);
                assert.equal(row.pid, process.pid);
                await loopback();
                Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 80);
            }
            if (row.event === "slow_syscall") slow.push(row);
            if (row.event === "history") history = row;
            if (row.event !== "sample") continue;
            rows.push(row);
            if (rows.length === 2) reader.kill("SIGUSR2");
            for (const name of modules) {
                assert.equal(row[name].mapErrors, 0, name);
                assert.equal(row[name].dropped, 0, name);
            }
            assert.equal(row.disk.count, row.io.requests);
            assert.ok(row.proc.cores.length > 0);
            assert.equal(row.proc.target.pid, process.pid);
            assert.ok(row.proc.affinity.leaderAllowedCpuCount > 0);
            assert.equal(typeof row.proc.aligned, "boolean");
            assert.equal(row.targetWait.thresholds[2].atLeastUs, 8192);
            assert.equal(row.syscallAnalysis.scope, "target");
        }
        for (const [code] of await closed) assert.equal(code, 0);
        assert.equal(rows.length, 5);
        assert.ok(history?.count >= 2);
        assert.ok(rows.some(row => row.targetWait.count > 0));
        assert.ok(slow.some(call => call.name === "futex" && call.elapsedUs >= 50000));
        assert.ok(rows.some(row => row.syscallAnalysis.slow > 0));
        if (rows[0].syscall.kernelPaths) {
            assert.ok(rows.some(row => row.syscallAnalysis.nested.some(p => p.function === "futex_wait")));
        }
        for (const name of ["targetSendBytes", "targetReceiveBytes"]) {
            assert.ok(rows.reduce((sum, row) => sum + row.network[name], 0) >= 2 * size, name);
        }
        console.log("PASS: all probes, target PID, loopback TCP, five intervals, history and exit");
    } finally {
        if (child.exitCode === null) child.kill();
        if (reader.exitCode === null) reader.kill();
    }
}

await exercise();
