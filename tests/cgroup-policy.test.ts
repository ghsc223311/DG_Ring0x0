import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { before, type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

// These tests write only inside temporary project directories. /proc is read-only.
const project = fileURLToPath(new URL("..", import.meta.url));
const policyUrl = pathToFileURL(path.join(project, "src", "policy", "cgroup-policy.ts")).href;
const tsxLoader = import.meta.resolve("tsx");
let policy: any;

before(async () => {
    policy = await import("../src/policy/cgroup-policy.js");
});

async function temporaryProject(t: TestContext): Promise<string> {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "dg-cgroup-policy-"));
    t.after(async () => { await fs.rm(directory, { recursive: true, force: true }); });
    return directory;
}

async function writeConfiguration(directory: string, value: object | string): Promise<string> {
    const filename = path.join(directory, "config", "policy.json");
    await fs.mkdir(path.dirname(filename), { recursive: true, mode: 0o700 });
    await fs.writeFile(filename, typeof value === "string" ? value : JSON.stringify(value), { mode: 0o600 });
    return filename;
}

function timeout<T>(operation: Promise<T>, label: string, milliseconds = 15000): Promise<T> {
    let timer: ReturnType<typeof setTimeout>;
    return Promise.race([
        operation,
        new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`${label} timed out`)), milliseconds);
        })
    ]).finally(() => clearTimeout(timer));
}

function exitOf(child: ChildProcess): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
    return new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("exit", (code, signal) => resolve({ code, signal }));
    });
}

// IPC keeps children alive while their real PID/starttime can be verified.
// Every operation calls the same exported module API; no fake process identities.
const workerSource = `
const policy = await import(process.argv[1]);
const registrations = new Map();
let queue = Promise.resolve();
process.on("message", message => {
    queue = queue.then(async () => {
        try {
            if (message.method === "shutdown") {
                if (message.clean) {
                    for (const [token, directory] of registrations) await policy.unregisterAgent(token, directory);
                }
                process.send({ id: message.id, result: { stopped: true } }, () => process.disconnect());
                return;
            }
            const result = await policy[message.method](...message.args);
            if (message.method === "registerCurrentAgent") registrations.set(result.registrationId, message.args[0]);
            if (message.method === "unregisterAgent") registrations.delete(message.args[0]);
            process.send({ id: message.id, result });
        } catch (error) {
            process.send({ id: message.id, error: { message: error.message, code: error.code } });
        }
    });
});
process.send({ ready: true });
`;

async function startWorker(t: TestContext, options: { projectDir?: string; preload?: boolean } = {}) {
    const imports = ["--import", tsxLoader];
    if (options.preload) imports.push("--import", pathToFileURL(path.join(project, "scripts", "protect-agent.ts")).href);
    const child = spawn(process.execPath, [...imports, "--input-type=module", "--eval", workerSource, policyUrl], {
        cwd: options.projectDir ?? project,
        stdio: ["ignore", "pipe", "pipe", "ipc"]
    });
    const exited = exitOf(child);
    let stderr = "", stdout = "";
    child.stdout!.on("data", chunk => { stdout += String(chunk); });
    child.stderr!.on("data", chunk => { stderr += String(chunk); });
    const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
    let readyResolve!: () => void;
    let readyReject!: (error: Error) => void;
    const ready = new Promise<void>((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
    child.on("message", (message: any) => {
        if (message.ready) { readyResolve(); return; }
        const operation = pending.get(message.id);
        if (!operation) return;
        pending.delete(message.id);
        if (message.error) operation.reject(Object.assign(new Error(message.error.message), { code: message.error.code }));
        else operation.resolve(message.result);
    });
    child.on("exit", (code, signal) => {
        const error = new Error(`policy worker exited (${code ?? signal}): ${stderr}`);
        readyReject(error);
        for (const operation of pending.values()) operation.reject(error);
        pending.clear();
    });
    t.after(async () => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        await timeout(exited, "worker cleanup");
    });
    await timeout(ready, "worker startup");
    let nextId = 0;
    const request = (method: string, args: any[] = [], extra: object = {}) => {
        const id = ++nextId;
        const result = new Promise<any>((resolve, reject) => {
            pending.set(id, { resolve, reject });
            child.send({ id, method, args, ...extra }, error => {
                if (error) { pending.delete(id); reject(error); }
            });
        });
        return timeout(result, `worker ${method}`);
    };
    return {
        child, request,
        output: () => ({ stdout, stderr }),
        async stop(clean = true) {
            await request("shutdown", [], { clean });
            const result = await timeout(exited, "worker shutdown");
            assert.equal(result.code, 0, stderr);
        },
        async kill() {
            child.kill("SIGKILL");
            await timeout(exited, "worker kill");
        }
    };
}

async function runCli(t: TestContext, directory: string, args: string[]) {
    const child = spawn(process.execPath, ["--import", tsxLoader, path.join(project, "scripts", "cgroup-policy.ts"), ...args], {
        cwd: directory, stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => { stdout += String(chunk); });
    child.stderr.on("data", chunk => { stderr += String(chunk); });
    const closed = new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", code => resolve(code));
    });
    t.after(async () => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        await timeout(closed, "CLI cleanup");
    });
    const code = await timeout(closed, "policy CLI");
    return { code, stdout, stderr };
}

test("missing manual configuration defaults to an empty blocklist without creating files", async t => {
    const directory = await temporaryProject(t);
    const configuration = await policy.readCgroupConfiguration(directory);
    assert.deepEqual(configuration.blockedPids, []);
    assert.equal(configuration.configExists, false);
    assert.equal(configuration.configPath, path.join(directory, "config", "policy.json"));
    assert.deepEqual(await fs.readdir(directory), []);
});

test("manual add/remove is idempotent and preserves configured root and stateDir", async t => {
    const directory = await temporaryProject(t);
    const root = path.join(directory, "managed"), stateDir = path.join(directory, "state");
    const configPath = await writeConfiguration(directory, { blockedPids: [46001], root, stateDir });
    const added = await policy.updateBlockedPids("add", [46001, 46002, 46002], directory);
    assert.equal(added.changed, true);
    assert.deepEqual(added.blockedPids, [46001, 46002]);
    assert.equal(added.configPath, configPath);
    assert.equal((await policy.updateBlockedPids("add", [46002], directory)).changed, false);
    assert.equal((await policy.updateBlockedPids("remove", [46003], directory)).changed, false);
    const removed = await policy.updateBlockedPids("remove", [46001, 46002], directory);
    assert.equal(removed.changed, true);
    assert.deepEqual(removed.blockedPids, []);
    const saved = JSON.parse(await fs.readFile(configPath, "utf8"));
    assert.equal(saved.root, root);
    assert.equal(saved.stateDir, stateDir);
    assert.deepEqual(saved.blockedPids, []);
});

test("invalid JSON and invalid PIDs are rejected without replacing manual configuration", async t => {
    const directory = await temporaryProject(t);
    const broken = '{"blockedPids":[';
    const configPath = await writeConfiguration(directory, broken);
    await assert.rejects(policy.readCgroupConfiguration(directory));
    await assert.rejects(policy.updateBlockedPids("add", [46001], directory));
    assert.equal(await fs.readFile(configPath, "utf8"), broken);

    await writeConfiguration(directory, { blockedPids: [46002] });
    const before = await fs.readFile(configPath, "utf8");
    for (const pid of [0, -1, 1.5, 2147483648, NaN, Infinity, "46001"]) {
        await assert.rejects(policy.updateBlockedPids("add", [46001, pid], directory));
        assert.equal(await fs.readFile(configPath, "utf8"), before);
    }
});

test("concurrent updates from separate processes preserve every added PID", async t => {
    const directory = await temporaryProject(t);
    const workers = await Promise.all(Array.from({ length: 6 }, () => startWorker(t)));
    const pids = workers.map((_, index) => 46001 + index);
    await Promise.all(workers.map((worker, index) => worker.request("updateBlockedPids", ["add", [pids[index]], directory])));
    const configuration = await policy.readCgroupConfiguration(directory);
    assert.deepEqual(configuration.blockedPids, pids);
    await Promise.all(workers.map(worker => worker.stop()));
});

test("agent registration protects its real identity and parent chain independently of manual entries", async t => {
    const directory = await temporaryProject(t);
    await policy.updateBlockedPids("add", [process.pid], directory);
    const registered = await policy.registerCurrentAgent(directory);
    assert.equal(registered.pid, process.pid);
    assert.ok(registered.protectedPids.includes(process.pid));
    assert.ok(registered.protectedPids.includes(process.ppid));
    await policy.updateBlockedPids("remove", [process.pid], directory);
    assert.deepEqual((await policy.readCgroupConfiguration(directory)).blockedPids, []);
    const protection = await policy.readAgentProtection(directory);
    assert.equal(protection.activeRegistrations.length, 1);
    assert.ok(protection.protectedIdentities.some((identity: any) => identity.pid === process.pid));
    assert.ok(protection.protectedIdentities.some((identity: any) => identity.pid === process.ppid));
    const removed = await policy.unregisterAgent(registered.registrationId, directory);
    assert.equal(removed.changed, true);
    assert.equal((await policy.unregisterAgent(registered.registrationId, directory)).changed, false);
    assert.equal((await policy.readAgentProtection(directory)).activeRegistrations.length, 0);
});

test("two agents keep separate registrations and cannot unregister each other's token", async t => {
    const directory = await temporaryProject(t);
    const a = await startWorker(t), b = await startWorker(t);
    const registeredA = await a.request("registerCurrentAgent", [directory]);
    const registeredB = await b.request("registerCurrentAgent", [directory]);
    assert.notEqual(registeredA.registrationId, registeredB.registrationId);
    await assert.rejects(a.request("unregisterAgent", [registeredB.registrationId, directory]));
    assert.equal((await policy.readAgentProtection(directory)).activeRegistrations.length, 2);
    await a.request("unregisterAgent", [registeredA.registrationId, directory]);
    const remaining = await policy.readAgentProtection(directory);
    assert.equal(remaining.activeRegistrations.length, 1);
    assert.ok(remaining.protectedIdentities.some((identity: any) => identity.pid === registeredB.pid));
    assert.ok(!remaining.protectedIdentities.some((identity: any) => identity.pid === registeredA.pid));
    await a.stop();
    await b.stop();
    assert.equal((await policy.readAgentProtection(directory)).activeRegistrations.length, 0);
});

test("mismatched starttime, boot, namespace, or owner UID cannot protect a live reused PID", async t => {
    const directory = await temporaryProject(t);
    const registered = await policy.registerCurrentAgent(directory);
    const original = JSON.parse(await fs.readFile(registered.runtimePath, "utf8"));
    const mutations = [
        (record: any) => { record.agent.startTicks = (BigInt(record.agent.startTicks) + 1n).toString(); },
        (record: any) => { record.bootId = "00000000-0000-4000-8000-000000000000"; },
        (record: any) => { record.agent.pidNamespace = "pid:[0]"; },
        (record: any) => { record.agent.uid += 1; }
    ];
    for (const mutate of mutations) {
        const forged = structuredClone(original);
        mutate(forged.registrations[0]);
        await fs.writeFile(registered.runtimePath, JSON.stringify(forged));
        const protection = await policy.readAgentProtection(directory);
        assert.equal(protection.activeRegistrations.length, 0);
        assert.equal(protection.staleRegistrations.length, 1);
        assert.deepEqual(protection.protectedIdentities, []);
    }
    await fs.writeFile(registered.runtimePath, JSON.stringify(original));
    await policy.unregisterAgent(registered.registrationId, directory);
});

test("normal cleanup removes its own registration; a crashed agent never protects a new process", async t => {
    const directory = await temporaryProject(t);
    const clean = await startWorker(t);
    await clean.request("registerCurrentAgent", [directory]);
    await clean.stop();
    assert.equal((await policy.readAgentProtection(directory)).activeRegistrations.length, 0);

    const crashed = await startWorker(t);
    const oldRegistration = await crashed.request("registerCurrentAgent", [directory]);
    await crashed.kill();
    const stale = await policy.readAgentProtection(directory);
    assert.equal(stale.activeRegistrations.length, 0);
    assert.equal(stale.staleRegistrations.length, 1);
    assert.deepEqual(stale.protectedIdentities, []);

    const replacement = await startWorker(t);
    const newRegistration = await replacement.request("registerCurrentAgent", [directory]);
    const current = await policy.readAgentProtection(directory);
    assert.equal(current.activeRegistrations.length, 1);
    assert.ok(current.protectedIdentities.some((identity: any) => identity.pid === newRegistration.pid));
    assert.ok(!current.protectedIdentities.some((identity: any) => identity.pid === oldRegistration.pid));
    await policy.pruneAgentRegistrations(directory);
    const pruned = await policy.readAgentProtection(directory);
    assert.equal(pruned.activeRegistrations.length, 1);
    assert.equal(pruned.staleRegistrations.length, 0);
    await replacement.stop();
});

test("the management CLI updates the temporary project and returns JSON errors for invalid input", async t => {
    const directory = await temporaryProject(t);
    const added = await runCli(t, directory, ["add", "46001", "46002", "--json"]);
    assert.equal(added.code, 0, added.stderr);
    assert.deepEqual(JSON.parse(added.stdout).blockedPids, [46001, 46002]);
    const again = await runCli(t, directory, ["--json", "add", "46001"]);
    assert.equal(again.code, 0, again.stderr);
    assert.equal(JSON.parse(again.stdout).changed, false);
    const listed = await runCli(t, directory, ["list", "--json"]);
    assert.equal(listed.code, 0, listed.stderr);
    assert.deepEqual(JSON.parse(listed.stdout).manualBlockedPids, [46001, 46002]);
    const removed = await runCli(t, directory, ["remove", "46001", "--json"]);
    assert.equal(removed.code, 0, removed.stderr);
    assert.deepEqual(JSON.parse(removed.stdout).blockedPids, [46002]);

    const invalid = await runCli(t, directory, ["add", "0", "--json"]);
    assert.equal(invalid.code, 1);
    assert.equal(invalid.stdout, "");
    const error = JSON.parse(invalid.stderr);
    assert.equal(error.success, false);
    assert.equal(error.code, "INVALID_PID");
    assert.deepEqual((await policy.readCgroupConfiguration(directory)).blockedPids, [46002]);
});

test("the real preload registers before the harmless entrypoint and cleans up on natural exit", async t => {
    const directory = await temporaryProject(t);
    const worker = await startWorker(t, { projectDir: directory, preload: true });
    const protection = await policy.readAgentProtection(directory);
    assert.equal(protection.activeRegistrations.length, 1);
    assert.ok(protection.protectedIdentities.some((identity: any) => identity.pid === worker.child.pid));
    assert.match(worker.output().stdout, /Agent Protection/);
    await worker.stop();
    assert.equal((await policy.readAgentProtection(directory)).activeRegistrations.length, 0);
});

test("an abruptly stopped preloaded agent is stale and CLI prune preserves manual entries", async t => {
    const directory = await temporaryProject(t);
    await policy.updateBlockedPids("add", [46001], directory);
    const worker = await startWorker(t, { projectDir: directory, preload: true });
    const active = await policy.readAgentProtection(directory);
    assert.equal(active.activeRegistrations.length, 1);
    await worker.kill();
    const stale = await policy.readAgentProtection(directory);
    assert.equal(stale.activeRegistrations.length, 0);
    assert.equal(stale.staleRegistrations.length, 1);
    assert.deepEqual(stale.protectedIdentities, []);
    const pruned = await runCli(t, directory, ["prune", "--json"]);
    assert.equal(pruned.code, 0, pruned.stderr);
    assert.equal(JSON.parse(pruned.stdout).removedRegistrationIds.length, 1);
    assert.equal((await policy.readAgentProtection(directory)).staleRegistrations.length, 0);
    assert.deepEqual((await policy.readCgroupConfiguration(directory)).blockedPids, [46001]);
});
