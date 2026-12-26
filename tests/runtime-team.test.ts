import test from "node:test";
import assert from "node:assert/strict";
import type { AgentConfig } from "../src/core/runtime.js";
import { policyCheck } from "../src/policy/guard.js";
import { diagnose } from "../cmd/runtime/team.js";
import { cpuDiagnostics } from "../src/agents/cpu.js";
import { getEbpfMetrics } from "../src/tools/ebpf.js";
import { processControls, totals } from "../src/tools/diagnostics.js";

test("one-shot eBPF adds only the read-only CPU tool and its Skill", async () => {
    const normal = await cpuDiagnostics();
    const extended = await cpuDiagnostics(true);
    const names = normal.tools.map(t => t.name);
    assert.ok(!names.includes("get_ebpf_metrics"));
    assert.deepEqual(extended.tools.map(t => t.name), [...names, "get_ebpf_metrics"]);
    assert.match(extended.systemPrompt, /ETIMEDOUT/);
    for (const role of ["memory", "network", "security", "supervisor"] as const)
        assert.throws(() => policyCheck(role, "get_ebpf_metrics"));
});

test("team restricts eBPF to explicit CPU requests and reports missing evidence",
    { skip: process.platform !== "linux" }, async t => {
    let code = "OK";
    const probe = t.mock.method(getEbpfMetrics, "execute", async () => ({
        content: [{ type: "text", text: code }], details: { code }
    }));
    const callers: string[] = [];
    async function model(config: AgentConfig) {
        if (config.name === "Supervisor Agent") {
            const { details } = await config.tools[0].execute("batch",
                { cpu: "PID 42", memory: "mem", network: "net", security: "sec" },
                undefined, undefined, {} as never);
            if (code !== "OK") assert.deepEqual((details as { ebpfIssues: string[] }).ebpfIssues, [code]);
        } else {
            for (const tool of config.tools) {
                const probeTool = tool.name === "get_ebpf_metrics";
                if (probeTool) callers.push(config.name);
                await tool.execute("test", probeTool ? { pid: 42 } : {}, undefined, undefined, {} as never);
            }
        }
        return "report";
    }
    const auto = await diagnose("check", () => {}, model, { observations: "sample", instructions: "check" });
    assert.equal(auto.partial, false);
    assert.equal(probe.mock.callCount(), 0);
    const run = () => diagnose("PID 42", () => {}, model, { ebpf: true });
    assert.equal((await run()).partial, false);
    code = "PERMISSION_DENIED";
    const limited = await run();
    assert.deepEqual(limited.failed, []);
    assert.equal(limited.partial, true);
    assert.deepEqual(limited.ebpfIssues, [code]);
    assert.deepEqual(callers, ["CPU Agent", "CPU Agent"]);
    assert.equal(probe.mock.callCount(), 2);
});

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
    assert.equal(events.filter(e => e === "tool_result").length, 7);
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
    assert.equal(tools.size, 13);
    assert.equal(skills.size, 4);
});

test("runtime controls identify the observing Agent, independent of workload PIDs",
    { skip: process.platform !== "linux" }, async () => {
    const result = await processControls.execute("self", {}, undefined, undefined, {} as never);
    assert.equal((result.details as { pid: number }).pid, process.pid);
    assert.equal((result.details as { scope: string }).scope, "agent_self");
});
