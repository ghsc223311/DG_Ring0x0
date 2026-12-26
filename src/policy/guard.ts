
const permissions: Record<string, string[]> = {
    supervisor: [
        "delegate_network", "delegate_security", "read_knowledge",
        "delegate_cpu",
        "delegate_memory"
    ],

    cpu: [
        "get_cpu_info",
        "get_cpu_usage",
        "get_load_average",
        "get_sched_ext_status",
        "get_ebpf_metrics",
        "plan_cpu_backend",
        // Cgroup 查詢
        "detect_cgroup_v2",
        "get_cgroup_v2_cpu",
        "get_process_cgroup_v2",
        "inspect_process_cpu_v2",
        "limit_process_cpu_v2", "list_process_limits_v2",
        "trial_cgroup_v2_cpu",
        "detect_cgroup",
        "list_cgroups",
        "list_processes",
        "get_process_info",
        "get_process_cgroup",
        "list_cgroup_processes",

        // 控制組與進程管理
        "create_cgroup",
        "attach_process",
        "detach_process",
        "remove_cgroup",

        // CPU 配置與監控
        "get_cpu_period",
        "get_cpu_quota",
        "set_cpu_quota",
        "get_cpu_shares",
        "set_cpu_shares",
        "get_cgroup_cpu_usage",
        "get_cgroup_cpu_stats",

        // 快照與恢復
        "snapshot_cgroup_policy",
        "restore_cgroup_policy"
    ],

    network: ["get_network_delta", "get_socket_summary", "get_tcp_stats"],
    security: ["get_security_status", "get_kernel_restrictions", "get_runtime_controls"],
    memory: [
        "get_memory_info", "get_swap_info", "get_paging_delta"
    ]
};

export function policyCheck(
    agent: string,
    tool: string
): void {

    const allowed = permissions[agent]?.includes(tool)
        ?? false;

    if (!allowed) {
        console.log(
            `[Policy] DENY ${agent} -> ${tool}`
        );

        throw new Error(
            `Agent ${agent} cannot access ${tool}`
        );
    }

    console.log(
        `[Policy] ALLOW ${agent} -> ${tool}`
    );
}
