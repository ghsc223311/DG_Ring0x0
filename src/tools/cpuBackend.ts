import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { selectCpuBackend } from "../core/cpuBackend.js";
import { policyCheck } from "../policy/guard.js";
import { detectCgroup } from "./cgroup.js";
import { readSchedExtField, readSchedExtStatus } from "./schedExt.js";

export const planCpuBackend = defineTool({
    name: "plan_cpu_backend",
    label: "CPU 后端选择",
    description: "按 CPU 目标和只读环境探测选择后端。优先后端和 cgroup 降级许可应来自用户；结果为计划，不授权也不执行修改。",
    parameters: Type.Object({
        goal: Type.Union([
            Type.Literal("inspect_cpu"),
            Type.Literal("limit_group_cpu"),
            Type.Literal("weight_group_cpu"),
            Type.Literal("test_scheduler")
        ]),
        preferSchedExt: Type.Optional(Type.Boolean()),
        allowCgroupFallback: Type.Optional(Type.Boolean())
    }, { additionalProperties: false }),

    execute: async (id, params, signal, _onUpdate, context) => {
        policyCheck("cpu", "plan_cpu_backend");
        const [schedExtProbe, cgroupProbe] = await Promise.allSettled([
            readSchedExtStatus(),
            detectCgroup.execute(id, {}, signal, undefined, context)
        ]);
        signal?.throwIfAborted();

        const schedExtStatus = schedExtProbe.status === "fulfilled" ? schedExtProbe.value : undefined;
        const enableSeq = params.goal === "test_scheduler" && schedExtStatus?.state === "disabled"
            ? await readSchedExtField("enable_seq").catch(() => null)
            : null;
        const schedExt = {
            support: schedExtStatus?.support ?? "unknown",
            state: schedExtStatus?.state ?? "unknown",
            enableSeqReadable: enableSeq !== null && /^\d+$/.test(enableSeq)
        } as const;
        const cgroup = cgroupProbe.status === "fulfilled" ? cgroupProbe.value.details : undefined;
        const management = cgroup && "management" in cgroup ? cgroup.management : undefined;
        const cgroupManagement = typeof management === "object" && management !== null ? management : undefined;
        const cgroupCode = cgroupManagement && "code" in cgroupManagement ? cgroupManagement.code
            : cgroup && "code" in cgroup ? cgroup.code : undefined;
        const cgroupV1 = cgroupManagement && "writable" in cgroupManagement
            ? cgroupManagement.writable === true ? "writable" : "read_only"
            : cgroupCode === "READ_ONLY_MOUNT" ? "read_only"
                : cgroupCode === "CPU_V1_UNAVAILABLE" || cgroupCode === "UNSUPPORTED_OS" ? "unavailable" : "unknown";
        signal?.throwIfAborted();

        const capabilities = { schedExt, cgroupV1 } as const;
        const data = { goal: params.goal, capabilities, cgroupCode, plan: selectCpuBackend(params, capabilities) };
        return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }], details: data };
    }
});
