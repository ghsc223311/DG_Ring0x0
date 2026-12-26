import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import test, { type TestContext } from "node:test";
import { parseEnv } from "node:util";
import { editRootEnv, parseCpuMounts, createManagedRoot, listManagedRoot, removeManagedRoot } from "../src/policy/cgroup-root.js";
import { updateBlockedPids, readCgroupConfiguration, registerCurrentAgent, unregisterAgent } from "../src/policy/cgroup-policy.js";

const native = { readFile: fs.readFile.bind(fs), mkdir: fs.mkdir.bind(fs), rmdir: fs.rmdir.bind(fs), statfs: fs.statfs.bind(fs) };
const KEY = "DG_CGROUP_ROOT";
const controls = { "cpu.cfs_quota_us": "-1\n", "cpu.cfs_period_us": "100000\n", "cpu.shares": "1024\n", "cgroup.procs": "", tasks: "" };
async function fixture(t: TestContext) {
    const project = await fs.mkdtemp(path.join(os.tmpdir(), "dg-root-test-"));
    const mount = path.join(project, "cpu mount"), root = path.join(mount, "dg-ring0x0");
    const oldEnv = process.env[KEY]; delete process.env[KEY];
    await fs.mkdir(mount);
    await fs.writeFile(path.join(project, ".env"), "# keep\nAPI_KEY=example-secret\nMODEL=example\n", { mode: 0o600 });
    await fs.mkdir(path.join(project, "config"));
    const stateDir = path.join(project, "state");
    await fs.mkdir(stateDir, { mode: 0o700 });
    await fs.writeFile(path.join(project, "config", "cgroup-policy.json"), JSON.stringify({ blockedPids: [43210], stateDir }));
    const encoded = mount.replace(/ /g, "\\040");
    t.mock.method(fs, "readFile", (async (p: any, opts?: any) => String(p) === "/proc/self/mountinfo" ? `55 21 0:42 / ${encoded} rw - cgroup cgroup rw,cpu,cpuacct\n` : native.readFile(p, opts)) as typeof fs.readFile);
    t.mock.method(fs, "statfs", (async (p: any, opts?: any) => {
        const result = await native.statfs(p, opts);
        if (String(p) === mount || String(p).startsWith(mount + "/")) return { ...result, type: 0x27e0eb };
        return result;
    }) as typeof fs.statfs);
    t.mock.method(fs, "mkdir", (async (p: any, opts?: any) => {
        const result = await native.mkdir(p, opts);
        if (path.dirname(String(p)) === mount) for (const [name, value] of Object.entries(controls)) await fs.writeFile(path.join(String(p), name), value);
        return result;
    }) as typeof fs.mkdir);
    t.mock.method(fs, "rmdir", (async (p: any, opts?: any) => {
        if (path.dirname(String(p)) === mount) for (const name of Object.keys(controls)) await fs.unlink(path.join(String(p), name));
        return native.rmdir(p);
    }) as typeof fs.rmdir);
    t.after(async () => {
        if (oldEnv === undefined) delete process.env[KEY]; else process.env[KEY] = oldEnv;
        t.mock.restoreAll(); await fs.rm(project, { recursive: true, force: true });
    });
    return { project, mount, root, stateDir, env: path.join(project, ".env"), policy: path.join(project, "config/policy.json") };
}

test("dotenv edits preserve unrelated keys, CRLF, comments and replace duplicates", () => {
    const text = "# comment\r\nAPI_KEY=secret\r\nDG_CGROUP_ROOT=/old\r\nexport DG_CGROUP_ROOT=/old2\r\nMODEL=x\r\n";
    const edited = editRootEnv(text, "/sys/fs/cgroup/cpu,new/my-group");
    assert.equal(parseEnv(edited).API_KEY, "secret");
    assert.equal(parseEnv(edited).MODEL, "x");
    assert.equal(parseEnv(edited)[KEY], "/sys/fs/cgroup/cpu,new/my-group");
    assert.equal(edited.match(/DG_CGROUP_ROOT/g)?.length, 1);
    assert.ok(edited.includes("# comment\r\n"));
    assert.equal(parseEnv(editRootEnv(edited))[KEY], undefined);
    assert.throws(() => editRootEnv('OTHER="start\nDG_CGROUP_ROOT=inside\nend"\n', "/new"), { code: "ENV_FORMAT_CONFLICT" });
});

test("mount parser recognizes exact cpu controller and unescapes names", () => {
    const result = parseCpuMounts("1 0 0:1 / /tmp/cpu\\040mount rw - cgroup cgroup rw,cpu,cpuacct\n2 0 0:2 / /acct rw - cgroup cgroup rw,cpuacct\n3 0 0:3 / /v2 rw - cgroup2 cgroup rw\n");
    assert.equal(result.length, 1);
    assert.equal(result[0].target, "/tmp/cpu mount");
});

test("initialize migrates legacy policy, creates root, records identity and synchronizes env", async t => {
    const f = await fixture(t);
    const created = await createManagedRoot(undefined, f.project);
    assert.equal(created.root, f.root); assert.equal(created.created, true);
    assert.equal(process.env[KEY], f.root);
    assert.equal(parseEnv(await fs.readFile(f.env, "utf8"))[KEY], f.root);
    assert.equal(parseEnv(await fs.readFile(f.env, "utf8")).API_KEY, "example-secret");
    assert.equal((await fs.stat(f.env)).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(await fs.readFile(f.policy, "utf8")), { blockedPids: [43210], root: f.root, stateDir: f.stateDir });
    await assert.rejects(fs.stat(path.join(f.project, "config/cgroup-policy.json")), { code: "ENOENT" });
    assert.equal((await listManagedRoot(f.project)).identityMatches, true);
    assert.equal((await createManagedRoot(undefined, f.project)).created, false);
    await updateBlockedPids("add", [43211], f.project);
    assert.deepEqual((await readCgroupConfiguration(f.project)).blockedPids, [43210, 43211]);
    assert.equal((await readCgroupConfiguration(f.project)).root, f.root);
});

test("root remove rejects nonempty groups and preserves config and env", async t => {
    const f = await fixture(t); await createManagedRoot(undefined, f.project);
    await fs.writeFile(path.join(f.root, "tasks"), "43210\n");
    await assert.rejects(removeManagedRoot(undefined, f.project), { code: "EBUSY" });
    await fs.writeFile(path.join(f.root, "tasks"), "");
    await fs.mkdir(path.join(f.root, "child"));
    await assert.rejects(removeManagedRoot(undefined, f.project), { code: "EBUSY" });
    assert.equal((await listManagedRoot(f.project)).exists, true);
    assert.equal((await readCgroupConfiguration(f.project)).root, f.root);
});

test("root lifecycle refuses while an Agent is registered", async t => {
    const f = await fixture(t); await createManagedRoot(undefined, f.project);
    // The mock v1 mount is for root operations. Register against the actual host's /proc.
    const host = t.mock.method(fs, "readFile", native.readFile);
    const agent = await registerCurrentAgent(f.project).finally(() => host.mock.restore());
    try {
        await assert.rejects(removeManagedRoot(undefined, f.project), { code: "AGENT_RUNNING" });
        await assert.rejects(createManagedRoot(undefined, f.project), { code: "AGENT_RUNNING" });
    } finally { await unregisterAgent(agent.registrationId, f.project); }
});

test("root removal and custom creation preserve blocked PID list, API keys and snapshot directory", async t => {
    const f = await fixture(t); await createManagedRoot(undefined, f.project);
    await assert.rejects(createManagedRoot("custom", f.project), { code: "ROOT_ALREADY_CONFIGURED" });
    await assert.rejects(removeManagedRoot("other", f.project), { code: "ROOT_MISMATCH" });
    const snapshot = path.join(f.stateDir, "saved.txt"); await fs.writeFile(snapshot, "keep");
    await removeManagedRoot(undefined, f.project);
    assert.equal((await listManagedRoot(f.project)).record, null);
    assert.equal(parseEnv(await fs.readFile(f.env, "utf8"))[KEY], undefined);
    assert.equal(parseEnv(await fs.readFile(f.env, "utf8")).API_KEY, "example-secret");
    assert.deepEqual(JSON.parse(await fs.readFile(f.policy, "utf8")), { blockedPids: [43210], stateDir: f.stateDir });
    assert.equal(await fs.readFile(snapshot, "utf8"), "keep");
    assert.equal((await createManagedRoot("custom", f.project)).root, path.join(f.mount, "custom"));
});

test("controller root and symlink targets are refused; same-name replacement is not removed", async t => {
    const f = await fixture(t);
    await assert.rejects(createManagedRoot(f.mount, f.project), { code: "INVALID_ROOT" });
    await fs.symlink(f.mount, f.root);
    await assert.rejects(createManagedRoot(undefined, f.project), { code: "INVALID_ROOT" });
    await fs.unlink(f.root); await createManagedRoot(undefined, f.project);
    await fs.rename(f.root, f.root + "-old"); await fs.mkdir(f.root);
    await assert.rejects(removeManagedRoot(undefined, f.project), { code: "ROOT_REPLACED" });
});

test("pending journal prevents root removal", async t => {
    const f = await fixture(t); await createManagedRoot(undefined, f.project);
    const rec = (await listManagedRoot(f.project)).record!;
    const journal = { ...rec, closed: false, actions: [{ state: "pending" }] };
    await fs.writeFile(path.join(f.stateDir, "11111111-1111-4111-8111-111111111111.json"), JSON.stringify(journal));
    await assert.rejects(removeManagedRoot(undefined, f.project), { code: "PENDING_SNAPSHOTS" });
});

test("two policy files are not silently merged or overwritten", async t => {
    const f = await fixture(t); await fs.writeFile(f.policy, '{"blockedPids":[123]}');
    await assert.rejects(createManagedRoot(undefined, f.project), { code: "CONFIG_CONFLICT" });
    assert.equal(await fs.readFile(f.policy, "utf8"), '{"blockedPids":[123]}');
});
