import assert from "node:assert/strict";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { before, after, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

// Offline integration tests: all resource files live in a temporary directory.
// Independent allow/deny guards make these tests insensitive to the real policy allowlist.
const project = fileURLToPath(new URL("..", import.meta.url));
const fixture = path.join(project, "tests", ".fixture");
const denyFixture = path.join(project, "tests", ".fixture-deny");
const source = path.join(project, "src", "tools", "cgroup.ts");
const sharedPolicy = path.join(project, "src", "policy", "cgroup-policy.ts");
let tools: any;
let deniedTools: any;

before(async () => {
    await fs.mkdir(path.join(fixture, "src", "tools"), { recursive: true });
    await fs.mkdir(path.join(fixture, "src", "policy"), { recursive: true });
    await fs.copyFile(source, path.join(fixture, "src", "tools", "cgroup.ts"));
    await fs.copyFile(sharedPolicy, path.join(fixture, "src", "policy", "cgroup-policy.ts"));
    await fs.writeFile(
        path.join(fixture, "src", "policy", "guard.ts"),
        'export function policyCheck(_agent: string, _tool: string): void {}\n'
    );
    await fs.mkdir(path.join(denyFixture, "src", "tools"), { recursive: true });
    await fs.mkdir(path.join(denyFixture, "src", "policy"), { recursive: true });
    await fs.copyFile(source, path.join(denyFixture, "src", "tools", "cgroup.ts"));
    await fs.copyFile(sharedPolicy, path.join(denyFixture, "src", "policy", "cgroup-policy.ts"));
    await fs.writeFile(
        path.join(denyFixture, "src", "policy", "guard.ts"),
        'export function policyCheck(agent: string, tool: string): never { throw Object.assign(new Error("Fixture policy denied: " + agent + " -> " + tool), { code: "FIXTURE_POLICY_DENIED" }); }\n'
    );
    deniedTools = await import("./.fixture-deny/src/tools/cgroup.js");
    tools = await import("./.fixture/src/tools/cgroup.js");
});

after(async () => {
    await fs.rm(fixture, { recursive: true, force: true });
    await fs.rm(denyFixture, { recursive: true, force: true });
});

const real = {
    readFile: fs.readFile.bind(fs),
    writeFile: fs.writeFile.bind(fs),
    open: fs.open.bind(fs),
    statfs: fs.statfs.bind(fs),
    readlink: fs.readlink.bind(fs),
    readdir: fs.readdir.bind(fs),
    rmdir: fs.rmdir.bind(fs),
    rename: fs.rename.bind(fs),
    mkdir: fs.mkdir.bind(fs)
};

function enoent(file: string): NodeJS.ErrnoException {
    return Object.assign(new Error(`ENOENT: ${file}`), { code: "ENOENT" });
}

function escapeMount(value: string): string {
    return value.replace(/\\/g, "\\134").replace(/ /g, "\\040").replace(/\t/g, "\\011");
}

type ProcessFixture = {
    pid: number;
    name: string;
    start: string;
    group: string;
    tids: number[];
    policy: number;
    parentPid: number;
    flags: number;
};

class FakeHost {
    base = "";
    mount = "";
    root = "";
    state = "";
    processes = new Map<number, ProcessFixture>();
    groups = new Set<string>();
    blockedPids: number[] | undefined;
    policyText: string | undefined;
    runtimeRegistry: object | undefined;
    configReads = 0;
    controlWrites: Array<{ file: string; flags: number | string; value: string }> = [];
    rmdirCalls: string[] = [];
    mkdirCalls: string[] = [];
    failNextWrite: NodeJS.ErrnoException | undefined;
    readonly bootId = "9343101f-9fdc-4fa0-9b04-2c8d6780c9c4";

    async setup(t: TestContext) {
        this.base = await fs.mkdtemp(path.join(os.tmpdir(), "dg-cgroup-tools-"));
        // A space in the mount point catches mountinfo parsing without unescaping.
        this.mount = path.join(this.base, "cpu mount");
        this.root = path.join(this.mount, "dg-managed");
        this.state = path.join(this.base, "state");
        await this.addGroup("");
        await this.addGroup("dg-managed");
        await this.addGroup("origin");
        await this.addGroup("dg-managed/job1");
        await fs.mkdir(this.state, { mode: 0o700 });

        const oldRoot = process.env.DG_CGROUP_ROOT;
        const oldState = process.env.DG_CGROUP_STATE_DIR;
        const oldAllowedPids = process.env.DG_CGROUP_ALLOWED_PIDS;
        process.env.DG_CGROUP_ROOT = this.root;
        process.env.DG_CGROUP_STATE_DIR = this.state;
        delete process.env.DG_CGROUP_ALLOWED_PIDS;
        t.after(async () => {
            t.mock.restoreAll();
            if (oldRoot === undefined) delete process.env.DG_CGROUP_ROOT;
            else process.env.DG_CGROUP_ROOT = oldRoot;
            if (oldState === undefined) delete process.env.DG_CGROUP_STATE_DIR;
            else process.env.DG_CGROUP_STATE_DIR = oldState;
            if (oldAllowedPids === undefined) delete process.env.DG_CGROUP_ALLOWED_PIDS;
            else process.env.DG_CGROUP_ALLOWED_PIDS = oldAllowedPids;
            await fs.rm(this.base, { recursive: true, force: true });
        });

        this.processes.set(process.pid, {
            pid: process.pid, name: "node test", start: "10", group: "/", tids: [process.pid], policy: 0,
            parentPid: 1, flags: 0
        });
        this.processes.set(1, { pid: 1, name: "systemd", start: "1", group: "/", tids: [1], policy: 0, parentPid: 0, flags: 0 });
        await this.refreshMembership();

        t.mock.method(fs, "readFile", async (file: any, options?: any) => {
            const p = String(file);
            if (p === path.resolve(process.cwd(), "config", "policy.json")) {
                this.configReads++;
                if (this.policyText === undefined && this.blockedPids === undefined) throw enoent(p);
                const value = this.policyText ?? JSON.stringify({ blockedPids: this.blockedPids });
                return typeof options === "string" || options?.encoding ? value : Buffer.from(value);
            }
            if (p === path.resolve(process.cwd(), "run", "cgroup-agents.json")) {
                if (this.runtimeRegistry === undefined) throw enoent(p);
                const value = JSON.stringify(this.runtimeRegistry);
                return typeof options === "string" || options?.encoding ? value : Buffer.from(value);
            }
            if (p.startsWith("/proc/") || p === "/sys/kernel/sched_ext/state") {
                const value = this.procFile(p);
                return typeof options === "string" || options?.encoding ? value : Buffer.from(value);
            }
            return real.readFile(file, options);
        });

        t.mock.method(fs, "readlink", async (file: any, options?: any) => {
            const p = String(file);
            if (/^\/proc\/(?:self|1|\d+)\/ns\/pid$/.test(p)) return "pid:[4026531836]";
            if (/^\/proc\/(?:self|1|\d+)\/ns\/mnt$/.test(p)) return "mnt:[4026531841]";
            if (/^\/proc\/(?:self|1|\d+)\/ns\/cgroup$/.test(p)) return "cgroup:[4026531835]";
            if (/^\/proc\/\d+\/exe$/.test(p)) return "/usr/bin/yes";
            return real.readlink(file, options);
        });

        t.mock.method(fs, "statfs", async (file: any, options?: any) => {
            const stat = await real.statfs(file, options);
            if (String(file) === this.mount || String(file).startsWith(this.mount + path.sep)) {
                return { ...stat, type: options?.bigint ? 0x27e0ebn : 0x27e0eb };
            }
            return stat;
        });

        t.mock.method(fs, "readdir", async (file: any, options?: any) => {
            const p = String(file);
            if (p === "/proc" || p === "/proc/") {
                const names = [...this.processes.keys()].map(String).concat("self", "sys");
                return options?.withFileTypes
                    ? names.map(name => ({ name, isDirectory: () => true, isSymbolicLink: () => name === "self" }))
                    : names;
            }
            const match = /^\/proc\/(\d+)\/task$/.exec(p);
            if (match) {
                const process = this.processes.get(Number(match[1]));
                if (!process) throw enoent(p);
                return options?.withFileTypes
                    ? process.tids.map(pid => ({ name: String(pid), isDirectory: () => true, isSymbolicLink: () => false }))
                    : process.tids.map(String);
            }
            return real.readdir(file, options);
        });

        t.mock.method(fs, "open", async (file: any, flags: any, mode?: any) => {
            const p = String(file);
            if (p.startsWith("/proc/") || p === "/sys/kernel/sched_ext/state") {
                this.procFile(p);
                return {
                    readFile: async (options?: any) => typeof options === "string" || options?.encoding
                        ? this.procFile(p) : Buffer.from(this.procFile(p)),
                    close: async () => {},
                    stat: async () => ({ isFile: () => true, uid: process.getuid?.() ?? 0, mode: 0o100444 })
                };
            }
            const handle = await real.open(file, flags, mode);
            if (!p.startsWith(this.mount + path.sep)) return handle;
            return new Proxy(handle, {
                get: (target, property) => {
                    if (property === "writeFile") {
                        return async (data: any) => this.writeControl(p, flags, String(data));
                    }
                    if (property === "write") {
                        return async (data: any) => {
                            await this.writeControl(p, flags, String(data));
                            return { bytesWritten: Buffer.byteLength(String(data)), buffer: data };
                        };
                    }
                    const value = Reflect.get(target, property, target);
                    return typeof value === "function" ? value.bind(target) : value;
                }
            });
        });

        t.mock.method(fs, "rmdir", async (file: any, options?: any) => {
            this.rmdirCalls.push(String(file));
            return real.rmdir(file, options);
        });

        t.mock.method(fs, "mkdir", async (file: any, options?: any) => {
            const p = String(file);
            this.mkdirCalls.push(p);
            let existed = false;
            try { await fs.lstat(file); existed = true; }
            catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
            const result = await real.mkdir(file, options);
            // cgroupfs generates interface files only when a new group is created.
            if (!existed && p.startsWith(this.mount + path.sep)) {
                await this.addGroup(path.relative(this.mount, p));
            }
            return result;
        });

        return this;
    }

    procFile(file: string): string {
        if (file === "/proc/self/mountinfo") {
            return `31 20 0:31 / ${escapeMount(this.mount)} rw,nosuid,nodev,noexec - cgroup cgroup rw,cpu,cpuacct\n`;
        }
        if (file === "/proc/cgroups") return "#subsys_name hierarchy num_cgroups enabled\ncpu 9 4 1\ncpuacct 9 4 1\n";
        if (file === "/proc/sys/kernel/random/boot_id") return this.bootId + "\n";
        if (file === "/sys/kernel/sched_ext/state") return "disabled\n";
        if (file === "/proc/self/cgroup" || file === "/proc/1/cgroup") return "9:cpu,cpuacct:/\n";
        file = file.replace(/^\/proc\/self\//, `/proc/${globalThis.process.pid}/`);
        const match = /^\/proc\/(\d+)(?:\/task\/(\d+))?\/(stat|status|cgroup|comm)$/.exec(file);
        if (!match) throw enoent(file);
        const requestedPid = Number(match[2] ?? match[1]);
        const process = this.processes.get(Number(match[1]))
            ?? [...this.processes.values()].find(task => task.tids.includes(Number(match[1])));
        if (!process) throw enoent(file);
        if (match[3] === "cgroup") return `9:cpu,cpuacct:${process.group}\n`;
        if (match[3] === "comm") return process.name + "\n";
        if (match[3] === "status") {
            const uid = globalThis.process.getuid?.() ?? 0;
            return `Name:\t${process.name}\nTgid:\t${process.pid}\nPid:\t${requestedPid}\nPPid:\t${process.parentPid}\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\nThreads:\t${process.tids.length}\nCpus_allowed_list:\t0-3\n`;
        }
        const fields = Array(50).fill("0");
        fields[0] = "R";
        fields[1] = String(process.parentPid);
        fields[6] = String(process.flags);
        fields[19] = process.start;
        fields[38] = String(process.policy);
        return `${requestedPid} (${process.name}) ${fields.join(" ")}\n`;
    }

    async addGroup(relative: string) {
        const dir = path.join(this.mount, relative);
        await real.mkdir(dir, { recursive: true });
        this.groups.add(dir);
        const files: Record<string, string> = {
            "cgroup.procs": "",
            tasks: "",
            "cpu.cfs_period_us": "100000\n",
            "cpu.cfs_quota_us": "-1\n",
            "cpu.cfs_burst_us": "0\n",
            "cpu.shares": "1024\n",
            "cpu.stat": "nr_periods 10\nnr_throttled 0\nthrottled_time 0\n",
            "cpuacct.usage": "1000000000\n",
            "cpuacct.stat": "user 10\nsystem 2\n"
        };
        for (const [name, value] of Object.entries(files)) await real.writeFile(path.join(dir, name), value);
    }

    async addProcess(pid: number, group = "/origin", name = "yes", start = "123456789") {
        const process = { pid, group, name, start, tids: [pid], policy: 0, parentPid: 1, flags: 0 };
        this.processes.set(pid, process);
        await this.refreshMembership();
        return process;
    }

    async refreshMembership() {
        for (const dir of this.groups) {
            const group = "/" + path.relative(this.mount, dir).split(path.sep).join("/");
            const members = [...this.processes.values()].filter(item => item.group === group);
            await real.writeFile(path.join(dir, "cgroup.procs"), members.map(item => item.pid).join("\n") + (members.length ? "\n" : ""));
            await real.writeFile(path.join(dir, "tasks"), members.flatMap(item => item.tids).join("\n") + (members.length ? "\n" : ""));
        }
    }

    async writeControl(file: string, flags: number | string, data: string) {
        assert.equal(typeof flags, "number", "control files must use explicit non-creating open flags");
        assert.equal((Number(flags) & constants.O_CREAT), 0, "control files must never be opened with O_CREAT");
        this.controlWrites.push({ file, flags, value: data.trim() });
        if (this.failNextWrite) {
            const error = this.failNextWrite;
            this.failNextWrite = undefined;
            throw error;
        }
        if (path.basename(file) === "cgroup.procs") {
            const process = this.processes.get(Number(data.trim()));
            if (!process) throw Object.assign(new Error("no such process"), { code: "ESRCH" });
            process.group = "/" + path.relative(this.mount, path.dirname(file)).split(path.sep).join("/");
            await this.refreshMembership();
            return;
        }
        // cgroupfs interprets the written value; ordinary files would retain suffix bytes.
        await real.writeFile(file, data.trim() + "\n");
    }

    async value(file: string) {
        return (await real.readFile(path.join(this.root, "job1", file), "utf8")).trim();
    }
}

async function call(name: string, params: Record<string, unknown> = {}, target = tools) {
    return target[name].execute("offline-test", params, undefined, undefined, {});
}

function succeeded(result: any) {
    assert.equal(result.isError, undefined, JSON.stringify(result.details));
    assert.equal(result.details.success, true, JSON.stringify(result.details));
    return result.details;
}

function rejected(result: any) {
    assert.equal(result.isError, true, JSON.stringify(result.details));
    assert.equal(result.details.success, false, JSON.stringify(result.details));
    return result.details;
}

test("the tool calls the Policy Guard and a denial prevents control writes", async t => {
    const host = await new FakeHost().setup(t);
    const failure = rejected(await call("setCpuQuota", { group: "job1", quotaUs: 30000 }, deniedTools));
    assert.equal(failure.code, "FIXTURE_POLICY_DENIED");
    assert.equal(failure.message, "Fixture policy denied: cpu -> set_cpu_quota");
    assert.equal(host.controlWrites.length, 0);
    assert.equal(await host.value("cpu.cfs_quota_us"), "-1");
});

test("quota writes are read back and a persisted snapshot restores the old value", async t => {
    const host = await new FakeHost().setup(t);
    const changed = succeeded(await call("setCpuQuota", { group: "job1", quotaUs: 30000 }));
    assert.equal(await host.value("cpu.cfs_quota_us"), "30000");
    assert.match(changed.snapshotId, /^[a-f0-9-]{36}$/i);
    assert.ok((await fs.readdir(host.state)).some(name => name.includes(changed.snapshotId)));
    succeeded(await call("restoreCgroupPolicy", { snapshotId: changed.snapshotId }));
    assert.equal(await host.value("cpu.cfs_quota_us"), "-1");
    assert.ok(host.controlWrites.length >= 2);
});

test("a kernel write failure preserves a pending journal that can be safely recovered", async t => {
    const host = await new FakeHost().setup(t);
    host.failNextWrite = Object.assign(new Error("kernel refused quota"), { code: "EINVAL" });
    const failure = rejected(await call("setCpuQuota", { group: "job1", quotaUs: 30000 }));
    assert.equal(failure.code, "EINVAL");
    assert.equal(failure.operationState, "pending");
    assert.match(failure.snapshotId, /^[a-f0-9-]{36}$/i);
    assert.equal(await host.value("cpu.cfs_quota_us"), "-1");

    const journalFile = path.join(host.state, `${failure.snapshotId}.json`);
    const pending = JSON.parse(await real.readFile(journalFile, "utf8"));
    assert.equal(pending.actions[0].state, "pending");
    succeeded(await call("restoreCgroupPolicy", { snapshotId: failure.snapshotId }));
    assert.equal(await host.value("cpu.cfs_quota_us"), "-1");
    const recovered = JSON.parse(await real.readFile(journalFile, "utf8"));
    assert.equal(recovered.actions[0].state, "reverted");
    assert.equal(recovered.closed, true);
});

test("a missing control file is reported and is never created as an ordinary file", async t => {
    const host = await new FakeHost().setup(t);
    const file = path.join(host.root, "job1", "cpu.cfs_quota_us");
    await fs.unlink(file);
    rejected(await call("setCpuQuota", { group: "job1", quotaUs: 30000 }));
    await assert.rejects(fs.stat(file), { code: "ENOENT" });
    assert.equal(host.controlWrites.length, 0);
});

test("path traversal, absolute group names, and group symlinks are refused", async t => {
    const host = await new FakeHost().setup(t);
    rejected(await call("setCpuQuota", { group: "../origin", quotaUs: 30000 }));
    rejected(await call("setCpuQuota", { group: "/origin", quotaUs: 30000 }));
    await fs.symlink(path.join(host.root, "job1"), path.join(host.root, "alias"));
    rejected(await call("setCpuQuota", { group: "alias", quotaUs: 30000 }));
    assert.equal(host.controlWrites.length, 0);
    assert.equal(await host.value("cpu.cfs_quota_us"), "-1");
});

test("the controller mount root cannot become the configured management root", async t => {
    const host = await new FakeHost().setup(t);
    process.env.DG_CGROUP_ROOT = host.mount;
    rejected(await call("setCpuQuota", { group: "origin", quotaUs: 30000 }));
    assert.equal(host.controlWrites.length, 0);
});

test("rollback detects an external quota edit instead of overwriting it", async t => {
    const host = await new FakeHost().setup(t);
    const changed = succeeded(await call("setCpuQuota", { group: "job1", quotaUs: 30000 }));
    await real.writeFile(path.join(host.root, "job1", "cpu.cfs_quota_us"), "40000\n");
    const writes = host.controlWrites.length;
    rejected(await call("restoreCgroupPolicy", { snapshotId: changed.snapshotId }));
    assert.equal(await host.value("cpu.cfs_quota_us"), "40000");
    assert.equal(host.controlWrites.length, writes);
});

test("an external value matching the requested quota is not reverted after a pre-write conflict", async t => {
    const host = await new FakeHost().setup(t);
    let externalEdit = false;
    t.mock.method(fs, "rename", async (source: any, destination: any) => {
        await real.rename(source, destination);
        if (!externalEdit && String(destination).startsWith(host.state + path.sep)) {
            const journal = JSON.parse(await real.readFile(destination, "utf8"));
            if (journal.actions.some((action: any) => action.kind === "policy" && action.state === "pending")) {
                externalEdit = true;
                await real.writeFile(path.join(host.root, "job1", "cpu.cfs_quota_us"), "30000\n");
            }
        }
    });

    const conflict = rejected(await call("setCpuQuota", { group: "job1", quotaUs: 30000 }));
    assert.equal(conflict.code, "CONFIG_CONFLICT");
    assert.equal(externalEdit, true);
    assert.equal(host.controlWrites.length, 0);
    succeeded(await call("restoreCgroupPolicy", { snapshotId: conflict.snapshotId }));
    assert.equal(await host.value("cpu.cfs_quota_us"), "30000");
    assert.equal(host.controlWrites.length, 0);
});

test("a saved snapshot cannot be reused for a replacement directory with the same group name", async t => {
    const host = await new FakeHost().setup(t);
    const snapshot = succeeded(await call("snapshotCgroupPolicy", { group: "job1" }));
    await real.rename(path.join(host.root, "job1"), path.join(host.root, "job1-retired"));
    await host.addGroup("dg-managed/job1");
    rejected(await call("setCpuQuota", { group: "job1", quotaUs: 30000, snapshotId: snapshot.snapshotId }));
    assert.equal(await host.value("cpu.cfs_quota_us"), "-1");
    assert.equal(host.controlWrites.length, 0);
});

test("rolling back creation does not delete a group changed by another active snapshot", async t => {
    const host = await new FakeHost().setup(t);
    const createdPath = path.join(host.root, "created");

    const created = succeeded(await call("createCgroup", { group: "created" }));
    const changed = succeeded(await call("setCpuQuota", { group: "created", quotaUs: 30000 }));
    assert.notEqual(created.snapshotId, changed.snapshotId);
    rejected(await call("restoreCgroupPolicy", { snapshotId: created.snapshotId }));
    assert.equal((await real.readFile(path.join(createdPath, "cpu.cfs_quota_us"), "utf8")).trim(), "30000");
    assert.equal(host.rmdirCalls.length, 0);
    assert.equal((await fs.stat(createdPath)).isDirectory(), true);
});

test("nonempty cgroups are not removed and no process is moved to make them empty", async t => {
    const host = await new FakeHost().setup(t);
    await host.addProcess(46001, "/dg-managed/job1");
    rejected(await call("removeCgroup", { group: "job1" }));
    assert.equal(host.rmdirCalls.length, 0);
    assert.equal(host.controlWrites.length, 0);
    assert.equal(await host.value("cgroup.procs"), "46001");
});

test("process identity parsing tolerates spaces and parentheses in comm", async t => {
    const host = await new FakeHost().setup(t);
    await host.addProcess(46001, "/origin", "test ) worker (x)", "9876543210");
    const details = succeeded(await call("getProcessInfo", { pid: 46001 }));
    const text = JSON.stringify(details);
    assert.ok(text.includes("test ) worker (x)"), text);
    assert.ok(text.includes("9876543210"), text);
});

test("detaching refuses a reused PID even when it still has the expected command name", async t => {
    const host = await new FakeHost().setup(t);
    const process = await host.addProcess(46001);
    const attached = succeeded(await call("attachProcess", { group: "job1", pid: 46001, expectedStartTicks: process.start }));
    assert.equal(process.group, "/dg-managed/job1");
    process.start = "2222222222";
    const writes = host.controlWrites.length;
    rejected(await call("detachProcess", { snapshotId: attached.snapshotId, pid: 46001 }));
    assert.equal(host.controlWrites.length, writes);
    assert.equal(process.group, "/dg-managed/job1");
});

test("detaching restores the recorded original group and does not assume the root group", async t => {
    const host = await new FakeHost().setup(t);
    const process = await host.addProcess(46001, "/origin");
    const attached = succeeded(await call("attachProcess", { group: "job1", pid: 46001, expectedStartTicks: process.start }));
    assert.equal(process.group, "/dg-managed/job1");
    succeeded(await call("detachProcess", { snapshotId: attached.snapshotId, pid: 46001 }));
    assert.equal(process.group, "/origin");
    assert.equal(await host.value("cgroup.procs"), "");
    assert.equal((await real.readFile(path.join(host.mount, "origin", "cgroup.procs"), "utf8")).trim(), "46001");
});

test("the PID blocklist is reloaded and removing an entry permits a later attach", async t => {
    const host = await new FakeHost().setup(t);
    const process = await host.addProcess(46001, "/origin");
    host.blockedPids = [46001];
    rejected(await call("attachProcess", { group: "job1", pid: 46001, expectedStartTicks: process.start }));
    assert.equal(process.group, "/origin");
    assert.equal(host.controlWrites.length, 0);
    const reads = host.configReads;
    host.blockedPids = [];
    succeeded(await call("attachProcess", { group: "job1", pid: 46001, expectedStartTicks: process.start }));
    assert.equal(process.group, "/dg-managed/job1");
    assert.ok(host.configReads > reads);
});

test("attaching refuses a PID reused after inspection even when the PID is not blocked", async t => {
    const host = await new FakeHost().setup(t);
    const process = await host.addProcess(46001, "/origin");
    const inspected = succeeded(await call("getProcessInfo", { pid: 46001 }));
    process.start = "2222222222";
    rejected(await call("attachProcess", { group: "job1", pid: 46001, expectedStartTicks: inspected.startTicks }));
    assert.equal(process.group, "/origin");
    assert.equal(host.controlWrites.length, 0);
});

test("an ordinary external process can be attached without a PID allowlist or policy file", async t => {
    const host = await new FakeHost().setup(t);
    const process = await host.addProcess(46001, "/origin");
    assert.equal(globalThis.process.env.DG_CGROUP_ALLOWED_PIDS, undefined);
    assert.equal(host.blockedPids, undefined);
    succeeded(await call("attachProcess", { group: "job1", pid: 46001, expectedStartTicks: process.start }));
    assert.equal(process.group, "/dg-managed/job1");
    assert.ok(host.configReads > 0);
});

test("only create initializes the default management root; detect and list are read-only", async t => {
    const host = await new FakeHost().setup(t);
    delete process.env.DG_CGROUP_ROOT;
    const defaultRoot = path.join(host.mount, "dg-ring0x0");
    succeeded(await call("detectCgroup"));
    await call("listCgroups");
    assert.deepEqual(host.mkdirCalls, []);
    await assert.rejects(fs.stat(defaultRoot), { code: "ENOENT" });

    const created = succeeded(await call("createCgroup", { group: "job-default" }));
    assert.equal(created.path, path.join(defaultRoot, "job-default"));
    assert.equal((await fs.stat(defaultRoot)).isDirectory(), true);
    assert.ok(host.mkdirCalls.includes(defaultRoot));
    const callsAfterCreate = host.mkdirCalls.length;
    succeeded(await call("detectCgroup"));
    const listed = succeeded(await call("listCgroups"));
    assert.ok(listed.groups.some((entry: any) => entry.group === "job-default"));
    assert.equal(host.mkdirCalls.length, callsAfterCreate);

    const task = await host.addProcess(46001, "/origin");
    succeeded(await call("attachProcess", { group: "job-default", pid: task.pid, expectedStartTicks: task.start }));
    assert.equal(task.group, "/dg-ring0x0/job-default");
});

test("PID 1, the agent, its ancestors, and kernel threads cannot be attached", async t => {
    const host = await new FakeHost().setup(t);
    const ancestor = await host.addProcess(46011, "/origin", "agent-shell");
    const agent = host.processes.get(process.pid)!;
    agent.parentPid = ancestor.pid;
    const kernelThread = await host.addProcess(46012, "/origin", "kworker/test");
    kernelThread.flags = 0x00200000; // PF_KTHREAD in /proc/PID/stat flags.

    for (const task of [host.processes.get(1)!, agent, ancestor, kernelThread]) {
        const before = task.group;
        rejected(await call("attachProcess", { group: "job1", pid: task.pid, expectedStartTicks: task.start }));
        assert.equal(task.group, before);
    }
    assert.equal(host.controlWrites.length, 0);
});

test("a blocked member prevents changing the group's CPU quota", async t => {
    const host = await new FakeHost().setup(t);
    await host.addProcess(46001, "/dg-managed/job1");
    host.blockedPids = [46001];
    rejected(await call("setCpuQuota", { group: "job1", quotaUs: 30000 }));
    assert.equal(await host.value("cpu.cfs_quota_us"), "-1");
    assert.equal(host.controlWrites.length, 0);
});

test("another live registered agent is protected by its runtime identity", async t => {
    const host = await new FakeHost().setup(t);
    const agent = await host.addProcess(46010, "/origin", "other-agent");
    host.runtimeRegistry = {
        version: 1,
        registrations: [{
            token: "e5f39c89-5fbf-4b6a-a66a-12b941e06f04",
            bootId: host.bootId,
            agent: { pid: agent.pid, startTicks: agent.start, pidNamespace: "pid:[4026531836]", uid: process.getuid?.() ?? 0 },
            ancestors: [],
            registeredAt: new Date().toISOString()
        }]
    };
    const listed = succeeded(await call("listProcesses", { command: "other-agent" }));
    assert.equal(listed.processes.length, 1);
    assert.equal(listed.processes[0].policyAllowed, false);
    assert.equal(listed.processes[0].blockedReason, "AGENT_REGISTERED_PROTECTED");
    const failure = rejected(await call("attachProcess", { group: "job1", pid: agent.pid, expectedStartTicks: agent.start }));
    assert.equal(failure.code, "AGENT_REGISTERED_PROTECTED");
    assert.equal(agent.group, "/origin");
    assert.equal(host.controlWrites.length, 0);

    // A task already in the managed group must also be protected from indirect writes.
    agent.group = "/dg-managed/job1";
    await host.refreshMembership();
    for (const [tool, params] of [
        ["setCpuQuota", { group: "job1", quotaUs: 30000 }],
        ["setCpuShares", { group: "job1", shares: 2048 }]
    ] as const) {
        const blocked = rejected(await call(tool, params));
        assert.equal(blocked.code, "BLOCKED_GROUP_MEMBER");
    }
    assert.equal(await host.value("cpu.cfs_quota_us"), "-1");
    assert.equal(await host.value("cpu.shares"), "1024");
    assert.equal(host.controlWrites.length, 0);
});

test("a blocked process cannot bypass policy by attaching a non-leader thread ID", async t => {
    const host = await new FakeHost().setup(t);
    const task = await host.addProcess(46001, "/origin");
    task.tids.push(46002);
    await host.refreshMembership();
    host.blockedPids = [task.pid];
    const thread = succeeded(await call("getProcessInfo", { pid: 46002 }));
    assert.equal(thread.pid, 46002);
    assert.equal(thread.tgid, 46001);
    const failure = rejected(await call("attachProcess", { group: "job1", pid: 46002, expectedStartTicks: thread.startTicks }));
    assert.equal(failure.code, "NOT_PROCESS_LEADER");
    assert.equal(task.group, "/origin");
    assert.equal(host.controlWrites.length, 0);
});

test("a blocked process in a descendant group prevents ancestor quota and shares changes", async t => {
    const host = await new FakeHost().setup(t);
    await host.addGroup("dg-managed/job1/child");
    await host.addProcess(46001, "/dg-managed/job1/child");
    host.blockedPids = [46001];
    for (const [tool, params] of [
        ["setCpuQuota", { group: "job1", quotaUs: 30000 }],
        ["setCpuShares", { group: "job1", shares: 2048 }]
    ] as const) {
        const failure = rejected(await call(tool, params));
        assert.equal(failure.code, "BLOCKED_GROUP_MEMBER");
    }
    assert.equal(await host.value("cpu.cfs_quota_us"), "-1");
    assert.equal(await host.value("cpu.shares"), "1024");
    assert.equal(host.controlWrites.length, 0);
});

test("after a PID is blocked, detach can restore membership before policy rollback is retried", async t => {
    const host = await new FakeHost().setup(t);
    const task = await host.addProcess(46001, "/origin");
    const attached = succeeded(await call("attachProcess", { group: "job1", pid: task.pid, expectedStartTicks: task.start }));
    succeeded(await call("setCpuQuota", { group: "job1", quotaUs: 30000, snapshotId: attached.snapshotId }));
    host.blockedPids = [task.pid];
    const writes = host.controlWrites.length;
    const failure = rejected(await call("restoreCgroupPolicy", { snapshotId: attached.snapshotId }));
    assert.equal(failure.code, "BLOCKED_GROUP_MEMBER");
    assert.equal(await host.value("cpu.cfs_quota_us"), "30000");
    assert.equal(host.controlWrites.length, writes);
    assert.equal(task.group, "/dg-managed/job1");

    succeeded(await call("detachProcess", { snapshotId: attached.snapshotId, pid: task.pid }));
    assert.equal(task.group, "/origin");
    succeeded(await call("restoreCgroupPolicy", { snapshotId: attached.snapshotId }));
    assert.equal(await host.value("cpu.cfs_quota_us"), "-1");
});

test("invalid policy JSON rejects mutations instead of silently treating the blocklist as empty", async t => {
    const host = await new FakeHost().setup(t);
    const task = await host.addProcess(46001, "/origin");
    host.policyText = '{"blockedPids":[';
    rejected(await call("attachProcess", { group: "job1", pid: task.pid, expectedStartTicks: task.start }));
    rejected(await call("setCpuQuota", { group: "job1", quotaUs: 30000 }));
    assert.equal(task.group, "/origin");
    assert.equal(await host.value("cpu.cfs_quota_us"), "-1");
    assert.equal(host.controlWrites.length, 0);
});

test("process listing classifies protected tasks and filters by an exact command name", async t => {
    const host = await new FakeHost().setup(t);
    const ordinary = await host.addProcess(46001, "/origin", "yes");
    const blocked = await host.addProcess(46002, "/origin", "yes");
    await host.addProcess(46003, "/origin", "yes-helper");
    const kernelThread = await host.addProcess(46004, "/origin", "kworker/test");
    kernelThread.flags = 0x00200000;
    const realtime = await host.addProcess(46005, "/origin", "realtime");
    realtime.policy = 1;
    host.blockedPids = [blocked.pid];

    const listed = succeeded(await call("listProcesses", { limit: 200 }));
    const byPid = new Map<number, any>(listed.processes.map((entry: any) => [entry.pid, entry]));
    assert.equal(byPid.get(ordinary.pid)?.policyAllowed, true);
    assert.equal(byPid.get(ordinary.pid)?.startTicks, ordinary.start);
    for (const pid of [1, process.pid, blocked.pid, kernelThread.pid, realtime.pid]) {
        const entry = byPid.get(pid);
        assert.ok(entry, `missing classified PID ${pid}`);
        assert.equal(entry.policyAllowed, false, `PID ${pid} must not be attachable`);
        assert.ok(entry.blockedReason, `PID ${pid} needs an explanation`);
    }

    const exact = succeeded(await call("listProcesses", { command: "yes", limit: 200 }));
    assert.deepEqual(exact.processes.map((entry: any) => entry.pid).sort((a: number, b: number) => a - b), [46001, 46002]);
    const limited = succeeded(await call("listProcesses", { command: "yes", limit: 1 }));
    assert.equal(limited.processes.length, 1);
    assert.equal(limited.processes[0].command, "yes");
    assert.equal(host.controlWrites.length, 0);
    assert.deepEqual(host.mkdirCalls, []);
});

test("quota and shares can share a transaction and restore in reverse order", async t => {
    const host = await new FakeHost().setup(t);
    const snapshot = succeeded(await call("snapshotCgroupPolicy", { group: "job1" }));
    succeeded(await call("setCpuQuota", { group: "job1", quotaUs: 30000, snapshotId: snapshot.snapshotId }));
    succeeded(await call("setCpuShares", { group: "job1", shares: 2048, snapshotId: snapshot.snapshotId }));
    assert.equal(await host.value("cpu.cfs_quota_us"), "30000");
    assert.equal(await host.value("cpu.shares"), "2048");
    succeeded(await call("restoreCgroupPolicy", { snapshotId: snapshot.snapshotId }));
    assert.equal(await host.value("cpu.cfs_quota_us"), "-1");
    assert.equal(await host.value("cpu.shares"), "1024");
});

test("invalid quota and shares are rejected without writing controls", async t => {
    const host = await new FakeHost().setup(t);
    for (const quotaUs of [0, -2, 999, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
        rejected(await call("setCpuQuota", { group: "job1", quotaUs }));
    }
    for (const shares of [0, 1, 262145, 10.5]) {
        rejected(await call("setCpuShares", { group: "job1", shares }));
    }
    assert.equal(host.controlWrites.length, 0);
});
