import assert from "node:assert/strict";
import test from "node:test";

import { selectCpuBackend } from "../src/core/cpuBackend.js";
import { cpuTools } from "../src/tools/registry.js";

const cgroupHost = {
    schedExt: { support: "unsupported", state: "unknown", enableSeqReadable: false },
    cgroupV1: "writable"
} as const;
const schedExtHost = {
    schedExt: { support: "supported", state: "disabled", enableSeqReadable: true },
    cgroupV1: "writable"
} as const;

test("a verified disabled sched_ext backend can be referred to the operator", () => {
    const plan = selectCpuBackend({ goal: "test_scheduler" }, schedExtHost);
    assert.deepEqual(plan, { backend: "sched_ext", status: "operator_required", fallback: false, command: "sched-ext:trial" });
});

test("cgroup cannot substitute for a scheduler trial even when fallback is requested", () => {
    const plan = selectCpuBackend({ goal: "test_scheduler", allowCgroupFallback: true }, cgroupHost);
    assert.equal(plan.status, "blocked");
    assert.equal(plan.backend, null);
});

test("quota and weight use their corresponding tools only after fallback is accepted", () => {
    const request = { goal: "limit_group_cpu", preferSchedExt: true } as const;
    assert.equal(selectCpuBackend(request, cgroupHost).status, "confirmation_required");
    assert.deepEqual(selectCpuBackend({ ...request, allowCgroupFallback: true }, cgroupHost), {
        backend: "cgroup_v1", status: "candidate", fallback: true, tool: "set_cpu_quota",
        reason: "verify_target_authorization_and_snapshot_before_writing"
    });
    const weight = selectCpuBackend({ goal: "weight_group_cpu" }, cgroupHost);
    assert.ok("tool" in weight);
    assert.equal(weight.tool, "set_cpu_shares");
});

test("active sched_ext and read-only cgroup are gated before selecting a write path", () => {
    const request = { goal: "limit_group_cpu" } as const;
    assert.equal(selectCpuBackend(request, { ...cgroupHost, cgroupV1: "read_only" }).status, "blocked");
    assert.equal(selectCpuBackend(request, {
        ...schedExtHost, schedExt: { ...schedExtHost.schedExt, state: "enabled" }
    }).status, "blocked");
});

test("unknown sched_ext activity is not treated as disabled for cgroup writes", () => {
    const plan = selectCpuBackend({ goal: "weight_group_cpu", allowCgroupFallback: true }, {
        ...schedExtHost, schedExt: { ...schedExtHost.schedExt, state: "unknown", enableSeqReadable: false }
    });
    assert.equal(plan.status, "blocked");
    assert.ok("reason" in plan);
    assert.equal(plan.reason, "sched_ext_state_not_verified");
});

test("the registered CPU tool can plan a read-only query on the running host", async () => {
    const tool = cpuTools.find(item => item.name === "plan_cpu_backend");
    assert.ok(tool);
    const reply = await Reflect.apply(tool.execute, tool, ["backend-test", { goal: "inspect_cpu" }]);
    assert.equal(reply.details.plan.status, "read_only");
    assert.equal(reply.details.plan.backend, "system_metrics");
});
