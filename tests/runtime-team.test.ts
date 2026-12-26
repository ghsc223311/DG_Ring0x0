import { readFile } from "node:fs/promises";
import { unifiedMount } from "../src/core/cgroupV2Trial.js";
import test from "node:test";
import assert from "node:assert/strict";
import type { AgentConfig } from "../src/core/runtime.js";
import { policyCheck } from "../src/policy/guard.js";
import { diagnose } from "../cmd/runtime/team.js";
import { processControls, totals } from "../src/tools/diagnostics.js";

test("no cross-role delegation or writes for new specialists", () => {
    assert.throws(() => policyCheck("network", "get_security_status"));
    assert.throws(() => policyCheck("security", "set_cpu_quota"));
    assert.throws(() => policyCheck("memory", "delegate_network"));
});

test("network excludes loopback and separates receive and transmit", () => {
    const raw = "header\nheader\n lo: 999\n eth0: 100 1 2 3 0 0 0 0 200 5 6 7 0 0 0 0";
    assert.deepEqual(totals(raw), { interfaces: 1, counts: [100, 2, 3, 200, 6, 7] });
});

test("four parallel isolated roles, deduplicated delegation and partial failure",
    { skip: process.platform !== "linux", timeout: 15000 }, async () => {
    const events: string[] = [];
    const names: string[] = [];
    let active = 0, peak = 0;
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    async function model(config: AgentConfig) {
        assert.equal(config.isolated, true);
        names.push(config.name);
        const invoke = (tool: AgentConfig["tools"][number], params = {}) =>
            tool.execute("test", params, undefined, undefined, {} as never);
        if (config.name === "Supervisor Agent") {
            const tasks = { cpu: "usage", memory: "capacity", network: "drops", security: "controls" };
            const [a, b] = await Promise.all([invoke(config.tools[0], tasks), invoke(config.tools[0], tasks)]);
            assert.deepEqual(a.details, b.details);
            assert.match(JSON.stringify(a.details), /memory report/);
            return "integrated";
        }
        peak = Math.max(++active, peak);
        if (peak === 4) release();
        await barrier;
        try {
            if (config.name === "Security Agent") throw new Error("model unavailable");
            if (config.name === "Network Agent") return "unsupported claim";
            for (const tool of config.tools) await invoke(tool);
            return config.name.split(" ")[0].toLowerCase() + " report";
        } finally { active--; }
    }
    const result = await diagnose("check", event => events.push(event), model);
    assert.equal(peak, 4);
    assert.equal(names.length, 5);
    assert.equal(result.partial, true);
    assert.deepEqual(result.failed.sort(), ["network", "security"]);
    assert.deepEqual(result.reports, { cpu: "cpu report", memory: "memory report" });
    const v2 = unifiedMount(await readFile("/proc/self/mountinfo", "utf8"));
    assert.equal(events.filter(e => e === "tool_result").length, v2 ? 8 : 7);
});

test("Supervisor cannot claim success without delegating", async () => {
    await assert.rejects(diagnose("check", () => {}, async () => "done"), /No specialist/);
});

test("interactive Supervisor exposes all four delegation tools", async () => {
    const { createSupervisor } = await import("../src/agents/supervisor.js");
    const session = await createSupervisor();
    try {
        assert.deepEqual(session.getActiveToolNames().filter(n => n.startsWith("delegate_")).sort(),
            ["delegate_cpu", "delegate_memory", "delegate_network", "delegate_security"]);
    } finally {
        session.dispose();
    }
});

test("each diagnostic Skill loads and every scoped probe passes policy on Linux",
    { skip: process.platform !== "linux" }, async () => {
    const tools = new Set<string>();
    const skills = new Set<string>();
    const result = await diagnose("check", (event, data) => {
        if (event === "skill_loaded") skills.add(String(data.skill));
        if (event === "tool_result") {
            assert.ok(data.data);
            tools.add(String(data.tool));
        }
    }, async config => {
        if (config.name === "Supervisor Agent") {
            await config.tools[0].execute("batch", { cpu: "cpu", memory: "mem", network: "net", security: "sec" },
                undefined, undefined, {} as never);
        } else {
            for (const tool of config.tools) await tool.execute("test", {}, undefined, undefined, {} as never);
        }
        return "ok";
    });
    assert.deepEqual(result.failed, []);
    assert.equal(tools.size, tools.has("get_cgroup_v2_cpu") ? 14 : 13);
    assert.equal(skills.size, 4);
});

test("runtime controls identify the observing Agent, independent of workload PIDs",
    { skip: process.platform !== "linux" }, async () => {
    const result = await processControls.execute("self", {}, undefined, undefined, {} as never);
    assert.equal((result.details as { pid: number }).pid, process.pid);
    assert.equal((result.details as { scope: string }).scope, "agent_self");
});

test("cgroup v2 Skill and tools are scoped to the CPU agent", async () => {
    const { v2CpuConfig, cpuDiagnostics } = await import("../src/agents/cpu.js");
    assert.equal(unifiedMount("1 0 0:1 / /sys/fs/cgroup rw - cgroup2 cgroup rw"), true);
    assert.equal(unifiedMount("1 0 0:1 / /sys/fs/cgroup rw - cgroup cgroup rw,cpu"), false);
    const config = await v2CpuConfig();
    assert.match(config.systemPrompt, /name: cgroup-v2-cpu/);
    const names = config.tools.map(t => t.name);
    for (const name of ["detect_cgroup_v2", "get_cgroup_v2_cpu", "get_process_cgroup_v2", "trial_cgroup_v2_cpu"]) {
        assert.ok(names.includes(name));
        policyCheck("cpu", name);
        assert.throws(() => policyCheck("network", name));
    }
    assert.ok(!names.includes("attach_process"));
    assert.ok(!(await cpuDiagnostics()).tools.some(t => t.name === "trial_cgroup_v2_cpu"));
});

test("cgroup v2 reads CPU counters, distinguishes missing limits and rejects unsafe parameters", async t => {
    const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { cpuState, trialV2, getV2Process, inspectV2 } = await import("../src/tools/cgroupV2.js");
    const dir = await mkdtemp(tmpdir() + "/dg-v2-");
    t.after(() => rm(dir, { recursive: true, force: true }));
    await writeFile(dir + "/cpu.stat", "usage_usec 200\nnr_throttled 3\n");
    assert.equal((await cpuState(dir)).max, null);
    await writeFile(dir + "/cpu.max", "50000 100000\n");
    await writeFile(dir + "/cpu.weight", "100\n");
    const data = await cpuState(dir);
    assert.equal(data.max, "50000 100000");
    assert.equal(data.weight, "100");
    assert.equal(data.stat?.nr_throttled, 3);
    assert.equal(data.pressure, null);
    const trial = (percent: number, weight: number) =>
        trialV2.execute("test", { percent, weight }, undefined, undefined, {} as never);
    await assert.rejects(trial(0, 100), /Invalid CPU limits/);
    await assert.rejects(trial(50, 10001), /Invalid CPU limits/);
    await assert.rejects(getV2Process.execute("test", { pid: -1 }, undefined, undefined, {} as never), /Invalid PID/);
    if (!(await inspectV2(false)).mounted) await assert.rejects(trial(50, 100), /delegated/);
});

test("v2 observation never writes, readonly mode rejects even valid limits", async t => {
    const { inspectV2, trialCpu } = await import("../src/tools/cgroupV2.js");
    const { inspectRoot } = await import("../src/core/cgroupV2Trial.js");
    const old = process.env.DG_CGROUP_V2_MODE;
    process.env.DG_CGROUP_V2_MODE = "readonly";
    t.after(() => {
        if (old === undefined) delete process.env.DG_CGROUP_V2_MODE;
        else process.env.DG_CGROUP_V2_MODE = old;
    });
    assert.equal((await inspectV2()).canTrial, false);
    await assert.rejects(trialCpu(50, 100), /delegated/);
    await assert.rejects(inspectRoot("/sys/fs/cgroup/../"), /Invalid DG_CGROUP_V2_ROOT/);
});

test("delegated v2 trial verifies the real worker and restores the private subtree",
    { skip: process.env.DG_TEST_V2 !== "1", timeout: 40000 }, async () => {
    const { readFile, stat } = await import("node:fs/promises");
    const { v2CpuConfig } = await import("../src/agents/cpu.js");
    const agent = await v2CpuConfig();
    const invoke = async (name: string, params = {}) => {
        const tool = agent.tools.find(item => item.name === name)!;
        return (await tool.execute("test", params as never, undefined, undefined, {} as never)).details as any;
    };
    const location = await readFile("/proc/self/cgroup", "utf8");
    const control = await readFile("/sys/fs/cgroup/cgroup.subtree_control", "utf8");
    const probe = await invoke("detect_cgroup_v2");
    assert.equal(probe.mode, "systemd-user");
    assert.equal(probe.canTrial, true, probe.reason);
    assert.equal(probe.writable, true);
    const r = await invoke("trial_cgroup_v2_cpu", { percent: 50, weight: 123 });
    assert.equal(r.before.max, "50000 100000");
    assert.equal(r.after.weight, "123");
    assert.ok(r.after.stat.usage_usec > r.before.stat.usage_usec);
    assert.deepEqual(r.membership.members, [r.membership.pid]);
    assert.notEqual(r.membership.pid, process.pid);
    assert.notEqual(r.membership.original, r.membership.current);
    assert.equal(r.membership.current, "0::" + r.dir.slice("/sys/fs/cgroup".length));
    assert.deepEqual(r.subtreeBefore, r.subtreeAfter);
    assert.ok(r.empty && r.removed);
    await assert.rejects(stat(r.dir), { code: "ENOENT" });
    assert.equal(await readFile("/proc/self/cgroup", "utf8"), location);
    assert.equal(await readFile("/sys/fs/cgroup/cgroup.subtree_control", "utf8"), control);
});
