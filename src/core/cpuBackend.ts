export type CpuGoal = "inspect_cpu" | "limit_group_cpu" | "weight_group_cpu" | "test_scheduler";

interface BackendCapabilities {
    schedExt: {
        support: "supported" | "unsupported" | "unknown";
        state: "enabled" | "disabled" | "unknown";
        enableSeqReadable: boolean;
    };
    cgroupV1: "writable" | "read_only" | "unavailable" | "unknown";
}

interface BackendRequest {
    goal: CpuGoal;
    preferSchedExt?: boolean;
    allowCgroupFallback?: boolean;
}

export function selectCpuBackend(request: BackendRequest, capabilities: BackendCapabilities) {
    const { goal, preferSchedExt = false, allowCgroupFallback = false } = request;
    const { schedExt, cgroupV1 } = capabilities;

    if (goal === "inspect_cpu") {
        return { backend: "system_metrics", status: "read_only", fallback: false, tool: "get_cpu_usage" } as const;
    }

    if (goal === "test_scheduler") {
        if (schedExt.support === "supported" && schedExt.state === "disabled" && schedExt.enableSeqReadable) {
            return { backend: "sched_ext", status: "operator_required", fallback: false, command: "sched-ext:trial" } as const;
        }
        return {
            backend: null, status: "blocked", fallback: false,
            reason: schedExt.state === "enabled" ? "scheduler_already_active" : "sched_ext_baseline_unavailable"
        } as const;
    }

    if (schedExt.state === "enabled") {
        return { backend: null, status: "blocked", fallback: false, reason: "active_sched_ext_requires_workload_review" } as const;
    }

    if (cgroupV1 !== "writable") {
        return { backend: null, status: "blocked", fallback: false, reason: "writable_cgroup_v1_not_verified" } as const;
    }

    if (schedExt.state !== "disabled" && schedExt.support !== "unsupported") {
        return { backend: null, status: "blocked", fallback: false, reason: "sched_ext_state_not_verified" } as const;
    }

    const tool = goal === "limit_group_cpu" ? "set_cpu_quota" : "set_cpu_shares";
    if (preferSchedExt && !allowCgroupFallback) {
        return {
            backend: "cgroup_v1", status: "confirmation_required", fallback: false, tool,
            reason: "sched_ext_trial_cannot_apply_this_group_policy"
        } as const;
    }
    return {
        backend: "cgroup_v1", status: "candidate", fallback: preferSchedExt, tool,
        reason: "verify_target_authorization_and_snapshot_before_writing"
    } as const;
}
