import { readFile } from "node:fs/promises";
import { unifiedMount } from "../src/core/cgroupV2Trial.js";
import test from "node:test";
import assert from "node:assert/strict";
import type { AgentConfig } from "../src/core/runtime.js";
import { policyCheck } from "../src/policy/guard.js";
import { diagnose } from "../cmd/runtime/team.js";
import { cpuAgentConfig, cpuDiagnostics, cpuManagementOverview, interactiveCpuTools, usesV2Cpu, v2CpuConfig } from "../src/agents/cpu.js";
import { cgroupSummary } from "../src/core/cgroupOverview.js";
import { InteractiveRequest, type Role } from "../src/core/interactiveRequest.js";
import { recoverDiagnosis } from "../src/core/diagnosisRecovery.js";
import { getEbpfMetrics } from "../src/tools/ebpf.js";
import { processControls, totals } from "../src/tools/diagnostics.js";
import { createAssistantMessageEventStream, getCurrentTools, normalizeContext, type AssistantMessage,
    type Model, type Api } from "@earendil-works/pi-ai";
import { withContinuation } from "../src/core/continuation.js";

test("stream recovery preserves system rules and current evidence, removes old turns and withholds private blocks", async () => {
    const context = normalizeContext({ systemPrompt: "policy", tools: [{ name: "measure", description: "test", parameters: {} }],
        messages: [
            { role: "user", content: "old".repeat(5000), timestamp: 1 },
            { role: "user", content: "current", timestamp: 2 },
            { role: "toolResult", toolCallId: "1", toolName: "measure", timestamp: 3, isError: false,
                content: [{ type: "text", text: "observed=42" }], details: { secret: "private" } }
        ] });
    const seen: { text: string; tools: number; limit?: number }[] = [];
    const run = withContinuation((_model, input, options) => {
        seen.push({ text: JSON.stringify(input.messages), tools: getCurrentTools(input.messages).length, limit: options?.maxTokens });
        const stream = createAssistantMessageEventStream();
        stream.end({ role: "assistant", timestamp: 4, stopReason: seen.length === 1 ? "length" : "stop",
            content: seen.length === 1 ? [{ type: "thinking", thinking: "private" }] :
                [{ type: "text", text: "observed=42" }] } as AssistantMessage);
        return stream;
    }, "request");
    const response = await run({ contextWindow: 4096, maxTokens: 512 } as Model<Api>, context, { sessionId: "request" });
    assert.equal((await response.result()).stopReason, "stop");
    assert.deepEqual(seen.map(s => s.tools), [1, 0]);
    for (const call of seen) {
        assert.match(call.text, /policy.*current.*observed=42/);
        assert.doesNotMatch(call.text, /oldold/);
        assert.equal(call.limit, 512);
    }
    assert.doesNotMatch(seen[1].text, /private/);
});

test("cancelled generation never starts a continuation", async () => {
    const controller = new AbortController();
    let calls = 0;
    const run = withContinuation(() => {
        calls++;
        const stream = createAssistantMessageEventStream();
        controller.abort();
        stream.end({ role: "assistant", timestamp: 1, stopReason: "length", content: [] } as AssistantMessage);
        return stream;
    }, "cancel");
    const result = await run({ contextWindow: 4096, maxTokens: 512 } as Model<Api>, normalizeContext({ messages: [] }),
        { sessionId: "cancel", signal: controller.signal });
    assert.equal((await result.result()).stopReason, "aborted");
    assert.equal(calls, 1);
});

test("cgroup v1 recovery reads the end of a long mount table and preserves the management root", async t => {
    const request = new InteractiveRequest();
    t.after(() => request.close());
    const mounts = Array.from({ length: 60 }, () => ({ controllers: ["misc"], target: "/unrelated" }));
    mounts.push({ controllers: ["cpu", "cpuacct"], target: "/sys/fs/cgroup/cpu,cpuacct" });
    const result = await request.delegate("cpu", { task: "cgroup" }, undefined, async () => {
        throw recoverDiagnosis([
            { role: "toolResult", toolName: "detect_cgroup", details: {
                mode: "v1", mounts, management: { configuredRoot: "/managed", initialized: true, writable: false }
            } },
            { role: "toolResult", toolName: "list_cgroups", details: {
                root: "/managed", initialized: true, groups: []
            } }
        ], new Set(["detect_cgroup", "list_cgroups"]), "诊断超时");
    });
    assert.equal(result.details.status, "partial");
    const report = result.content[0].text;
    assert.match(report, /v1 cpu 挂载 .*cpu,cpuacct/);
    assert.match(report, /管理根 \/managed.*可写 否/);
    assert.match(report, /直接子组数 0/);
    assert.doesNotMatch(report, /unrelated|摘要已截短|\{"|RT 带宽可用/);
    const answer = request.summary("detect_cgroup 确认 v1，list_cgroups 返回空子组。", true);
    assert.match(answer, /部分结果/);
    assert.doesNotMatch(answer, /管理根 \/managed/);
    assert.match(request.summary("未收到汇总。"), /管理根 \/managed/);
});

test("cgroup capability summaries distinguish unavailable controllers, access and missing values", () => {
    const v2 = cgroupSummary("get_cgroup_v2_cpu", { mounted: true, root: "/test", controllers: ["cpu"],
        enabled: [], writable: true, cpu: { max: null, weight: "100" } })!;
    assert.match(v2, /包含 cpu 是.*已启用 cpu 否/);
    assert.match(v2, /未验证实际写入权限/);
    assert.match(v2, /cpu.max.*未读取到.*cpu.weight.*100/);
    assert.match(cgroupSummary("detect_cgroup", { mode: "hybrid", mounts: [] })!, /未在 v1/);
    assert.match(cgroupSummary("get_cgroup_v2_cpu", { mounted: false })!, /未知/);
});

test("version-only CPU delegation reads local cgroup state without a nested model or performance sampling",
    { skip: process.platform !== "linux" }, async t => {
    const request = new InteractiveRequest();
    t.after(() => request.close());
    const result = await request.delegate("cpu", { task: "cgroup version" }, undefined,
        (_, execution) => cpuManagementOverview("test", {} as never, execution));
    assert.equal(result.details.status, "completed");
    const text = result.content[0].text;
    assert.match(text, await usesV2Cpu() ? /get_cgroup_v2_cpu/ : /detect_cgroup/);
    assert.doesNotMatch(text, /get_cpu_usage|get_process_cgroup|get_load_average|trial_cgroup|limit_process|\{"|undefined/);
});

test("empty specialist answer preserves the eBPF scope, probe status and window evidence once", async t => {
    const request = new InteractiveRequest();
    t.after(() => request.close());
    let calls = 0;
    const run = async () => {
        calls++;
        throw recoverDiagnosis([
            { role: "toolResult", toolName: "get_ebpf_metrics", details: {
                code: "PARTIAL", limitations: ["network unavailable"],
                status: { pid: 0, scope: "system", kernelPaths: false, kernelPathStatus: "not_requested",
                    cpu: "active", memory: "active", io: "active", network: "unavailable", syscall: "active" },
                samples: [{ intervalMs: 1001 }, { intervalMs: 999 }, { intervalMs: 1000 }]
            } },
            { role: "assistant", stopReason: "stop", content: [] }
        ], new Set(["get_ebpf_metrics"]));
    };
    const result = await request.delegate("cpu", { task: "3 seconds" }, undefined, run);
    assert.equal(result.details.status, "partial");
    const text = result.content[0].text;
    assert.match(text, /cpu=active.*memory=active.*io=active.*network=unavailable.*syscall=active/);
    assert.match(text, /实际窗口 3/);
    assert.match(text, /kernelPaths=false.*not_requested/);
    assert.match(text, /scheduling=null/);
    assert.match(request.summary("summary", true), /network unavailable/);
    const repeated = await request.delegate("cpu", { task: "again", missingEvidence: "network" }, undefined, run);
    assert.equal(repeated.details.status, "partial");
    assert.equal(calls, 1);
});

test("failed cgroup analysis retains readings without exposing thinking or unverified fragments", () => {
    const recovery = recoverDiagnosis([
        { role: "toolResult", toolName: "detect_cgroup", details: { success: true, mode: "hybrid" } },
        { role: "toolResult", toolName: "plan_cpu_backend", details: { capabilities: { cgroupV1: "read_only" } } },
        { role: "assistant", stopReason: "length", content: [
            { type: "thinking", thinking: "private" }, { type: "text", text: "fragment" }
        ] }
    ], new Set(["detect_cgroup", "plan_cpu_backend"]));
    assert.equal(recovery.partial, true);
    assert.match(recovery.message, /hybrid/);
    assert.match(recovery.message, /read_only/);
    assert.doesNotMatch(recovery.message, /private|fragment|达到长度上限/);
});

test("tool failures and excluded writes cannot become successful readings", () => {
    const recovery = recoverDiagnosis([
        { role: "toolResult", toolName: "get_ebpf_metrics", details: { code: "PERMISSION_DENIED" } },
        { role: "toolResult", toolName: "detect_cgroup", isError: true, details: { code: "EIO" } },
        { role: "toolResult", toolName: "set_cpu_quota", details: { success: true, snapshotId: "private" } },
        { role: "assistant", stopReason: "error" }
    ], new Set(["get_ebpf_metrics", "detect_cgroup"]));
    assert.equal(recovery.partial, false);
    assert.match(recovery.message, /PERMISSION_DENIED.*EIO/);
    assert.doesNotMatch(recovery.message, /private|success/);
    assert.equal(recoverDiagnosis([], new Set(), "模型请求中断").partial, false);
});

test("interactive requests share parallel and reworded delegations, never a later sample", async t => {
    const first = new InteractiveRequest(), next = new InteractiveRequest();
    t.after(() => { first.close(); next.close(); });
    let calls = 0;
    const sample = async () => "window " + ++calls;
    for (const [task, count] of [["eBPF 全系统 3 秒", 3], ["检测 cgroup 和 CPU 管理能力", 5]] as const) {
        const request = count === 3 ? first : next;
        const results = await Promise.all(Array.from({ length: count }, (_, i) =>
            request.delegate("cpu", { task: task + " " + i }, undefined, sample)));
        assert.equal(results.filter(r => r.details.status === "completed").length, 1);
        assert.equal(results.filter(r => r.details.status === "reused").length, count - 1);
        assert.equal((await request.delegate("cpu", { task }, undefined, sample)).details.status, "reused");
    }
    assert.equal(calls, 2);
});

test("supplementary evidence must be explicit, distinct, once and read-only", async t => {
    const request = new InteractiveRequest();
    t.after(() => request.close());
    await request.delegate("cpu", { task: "PID 42" }, undefined, async () => "first");
    const same = await request.delegate("cpu", { task: " PID   42 ", missingEvidence: "确认" },
        undefined, async () => "extra");
    assert.equal(same.details.status, "reused");
    const result = await request.delegate("cpu", { task: "亲和性", missingEvidence: "PID 42 的允许核心" },
        undefined, async (_, execution) => {
            assert.ok(execution.followUp);
            for (const config of [await cpuAgentConfig(), await v2CpuConfig()]) {
                const names = interactiveCpuTools(config.tools, execution).map(tool => tool.name);
                assert.ok(names.includes("get_ebpf_metrics"));
                assert.ok(!names.some(name => /^(set_|create_|attach_|detach_|remove_|limit_|trial_|snapshot_|restore_)/.test(name)));
            }
            return "second";
        });
    assert.equal(result.details.status, "completed");
    assert.equal((await request.delegate("cpu", { task: "other", missingEvidence: "more" },
        undefined, async () => "third")).details.status, "reused");
});

test("interactive limits bound both specialist executions and cached model loops", async t => {
    const request = new InteractiveRequest();
    t.after(() => request.close());
    let calls = 0;
    const run = (role: Role, task: string) => request.delegate(role, { task, missingEvidence: "missing" },
        undefined, async () => String(++calls));
    for (const role of ["cpu", "network", "security", "memory"] as const) await run(role, "first");
    for (const role of ["cpu", "network", "security", "memory"] as const) await run(role, "second");
    assert.equal(calls, 6);
    assert.equal((await run("cpu", "again")).terminate, true);
});

test("confirmation and cleanup do not consume diagnostic time", async t => {
    const request = new InteractiveRequest(40, 40);
    t.after(() => request.close());
    const result = await request.delegate("cpu", { task: "test" }, undefined, async (_, ctx) => {
        await ctx.outsideDiagnosis(() => new Promise(resolve => setTimeout(resolve, 70)));
        ctx.signal.throwIfAborted();
        return "done";
    });
    assert.equal(result.details.status, "completed");
    assert.equal(request.signal.aborted, false);
});

test("timeouts cancel pending work, failed diagnoses are not retried", async t => {
    for (const total of [true, false]) {
        const request = new InteractiveRequest(total ? 1000 : 20, total ? 20 : 1000);
        t.after(() => request.close());
        const result = await request.delegate("cpu", { task: "slow" }, undefined, (_, ctx) =>
            new Promise<string>((_, reject) => ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason))));
        assert.equal(result.details.status, "failed");
        assert.equal(request.signal.aborted, total);
        if (!total) assert.equal((await request.delegate("cpu", { task: "retry", missingEvidence: "slow" },
            undefined, async () => "unexpected")).details.status, "failed");
    }
});

test("one-shot eBPF adds only the read-only CPU tool and its Skill", async () => {
    const normal = await cpuDiagnostics();
    const extended = await cpuDiagnostics(true);
    const names = normal.tools.map(t => t.name);
    assert.ok(!names.includes("get_ebpf_metrics"));
    assert.doesNotMatch(normal.systemPrompt, /name: ebpf-diagnostics/);
    assert.match(extended.systemPrompt, /name: ebpf-diagnostics/);
    assert.ok(!names.some(name => ["trial_cgroup_v2_cpu", "limit_process_cpu_v2", "attach_process"].includes(name)));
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
    const v2 = unifiedMount(await readFile("/proc/self/mountinfo", "utf8"));
    assert.equal(events.filter(e => e === "tool_result").length, v2 ? 8 : 7);
});

test("Supervisor cannot claim success without delegating", async () => {
    await assert.rejects(diagnose("check", () => {}, async () => "done"), /No specialist/);
});

test("one-shot diagnostics keep readings on double failure and never act on a continued decision",
    { skip: process.platform !== "linux" }, async () => {
    let fail = true;
    const model = async (config: AgentConfig) => {
        if (config.name === "Supervisor Agent") {
            await config.tools[0].execute("team", { cpu: "cpu", memory: "memory", network: "network", security: "security" },
                undefined, undefined, {} as never);
            if (fail) throw new Error("provider unavailable");
            config.onContinuation?.();
            return "CHOICE=default";
        }
        for (const tool of config.tools) {
            await tool.execute("test", {}, undefined, undefined, {} as never);
            if (fail) throw new Error("provider unavailable");
        }
        return "ok";
    };
    const result = await diagnose("test", () => {}, model);
    assert.equal(result.partial, true);
    assert.equal(result.failed.length, 4);
    assert.match(result.summary, /get_cpu_info/);
    assert.match(result.summary, /get_memory_info/);
    fail = false;
    const decision = await diagnose("test", () => {}, model, { observations: "obs", instructions: "choose" });
    assert.deepEqual(decision.failed, []);
    assert.equal(decision.partial, true);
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
    assert.match(config.systemPrompt, /name: ebpf-diagnostics/);
    assert.doesNotMatch(config.systemPrompt, /name: cgroup-v1-cpu/);
    assert.deepEqual(config.tools.filter(t => t.name === "get_ebpf_metrics"), [getEbpfMetrics]);
    const names = config.tools.map(t => t.name);
    for (const name of ["detect_cgroup_v2", "get_cgroup_v2_cpu", "get_process_cgroup_v2", "trial_cgroup_v2_cpu",
        "inspect_process_cpu_v2", "limit_process_cpu_v2", "list_process_limits_v2"]) {
        assert.ok(names.includes(name));
        policyCheck("cpu", name);
        assert.throws(() => policyCheck("network", name));
    }
    assert.ok(!names.includes("attach_process"));
    assert.ok(!(await cpuDiagnostics()).tools.some(t => ["trial_cgroup_v2_cpu", "limit_process_cpu_v2"].includes(t.name)));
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
    assert.equal(probe.mode, process.geteuid?.() === 0 ? "root" : "systemd-user");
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

test("v2 PID writes need interactive confirmation and bounded inputs", async () => {
    const { limitPidV2 } = await import("../src/tools/cgroupV2Pid.js");
    const params = { pid: process.pid, expectedStartTicks: "123", percent: 50, seconds: 2 };
    const invoke = (tool: ReturnType<typeof limitPidV2>, overrides = {}) =>
        tool.execute("test", { ...params, ...overrides }, undefined, undefined, {} as never);
    await assert.rejects(invoke(limitPidV2()), /互動終端確認/);
    const tool = limitPidV2(async () => assert.fail("unexpected approval prompt"));
    for (const invalid of [{ percent: 0 }, { percent: 101 }, { seconds: 1 }, { seconds: 61 },
        { seconds: 3.5 }, { expectedStartTicks: "../123" }]) {
        await assert.rejects(invoke(tool, invalid), /Invalid PID limit/);
    }
});

test("v2 PID quota affects only the existing worker after approval, then restores it",
    { skip: process.env.DG_TEST_V2_PID !== "1", timeout: 30000 }, async t => {
    const { spawn } = await import("node:child_process");
    const { once } = await import("node:events");
    const { stat } = await import("node:fs/promises");
    const { v2CpuConfig } = await import("../src/agents/cpu.js");
    assert.ok(process.env.DG_CGROUP_V2_ROOT, "run inside a private delegated service");
    const child = spawn("/usr/bin/yes", [], { stdio: "ignore" });
    const ended = once(child, "exit");
    t.after(async () => { child.kill(); await ended; });
    const pid = child.pid!;
    let approve = false, prompts = 0;
    const agent = await v2CpuConfig(async offer => {
        assert.equal(offer.pid, pid);
        prompts++;
        return approve;
    });
    async function invoke(name: string, args: object) {
        const tool = agent.tools.find(x => x.name === name)!;
        return (await tool.execute("test", args as never, undefined, undefined, {} as never)).details as any;
    }
    const location = () => readFile("/proc/" + pid + "/cgroup", "utf8");
    const before = await location();
    const inspect = (pid: number) => invoke("inspect_process_cpu_v2", { pid });
    const sample = await inspect(pid);
    assert.equal(sample.name, "yes");
    assert.ok(sample.cpuPct > 0 && sample.elapsedMs >= 990);
    assert.equal(sample.limit.mode, "delegated");
    assert.equal((await inspect(process.pid)).limit.mode, "blocked");
    const limit = (expectedStartTicks = sample.startTicks) =>
        invoke("limit_process_cpu_v2", { pid, expectedStartTicks, percent: 30, seconds: 3 });
    await assert.rejects(limit("0"), /PID changed/);
    assert.equal(prompts, 0);
    assert.equal((await limit()).applied, false);
    assert.equal(await location(), before);
    approve = true;
    const r = await limit();
    assert.equal(prompts, 2);
    assert.ok(r.ok && r.memberVerified && r.restored && r.removed, JSON.stringify(r));
    assert.equal(r.cpuMax, "30000 100000");
    assert.ok(r.cpuPct > 0 && r.cpuPct < 40 && r.throttled > 0);
    assert.equal(await location(), before);
    assert.equal(await readFile("/proc/self/cgroup", "utf8"), before);
    const identity = { pid, expectedStartTicks: sample.startTicks };
    const held = await invoke("limit_process_cpu_v2", { ...identity, mode: "hold", percent: 30, weight: 125 });
    assert.ok(held.ok && held.active && !held.restored);
    assert.equal(held.weight, 125);
    assert.equal((await inspect(pid)).managedLimit, true);
    const groups = (await invoke("list_process_limits_v2", {})).groups;
    assert.ok(groups.some((g: any) => g.members.includes(pid) && g.max === "30000 100000"));
    const released = await invoke("limit_process_cpu_v2", { ...identity, mode: "release" });
    assert.ok(released.ok && released.restored && released.removed);
    assert.equal(await location(), before);
    await assert.rejects(stat(held.group), { code: "ENOENT" });
    await assert.rejects(stat(r.group), { code: "ENOENT" });
});
