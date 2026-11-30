
const permissions: Record<string, string[]> = {
    supervisor: [
        "delegate_cpu",
        "delegate_memory"
    ],

    cpu: [
        "get_cpu_info",
        "get_cpu_usage",
        "get_load_average"
    ],

    memory: [
        "get_memory_info"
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
