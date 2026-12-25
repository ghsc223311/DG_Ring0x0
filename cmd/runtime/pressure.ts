import { compareWork, type Task, type Score } from "./workload.js";

export type Pressure = {
    kind: "host" | "pinned" | "hot" | "normal";
    pinnedCpu?: number;
    ids: string[];
};

export function classify(tasks: Task[], cores: number, runnable: number,
    cpu: { busyPct: number; ioWaitPct: number } | null): Pressure {
    const ids = (group: Task[]) => group.map(t => t.id).sort();
    if (cpu && cpu.ioWaitPct < 10) {
        if (cpu.busyPct >= 85 && runnable > cores) {
            return { kind: "host", ids: ids(tasks.filter(t => t.cpuPct >= 5)) };
        }
        const pinned = new Map<number, Task[]>();
        for (const task of tasks) {
            if (task.pinnedCpu === undefined || !task.runnable || task.threads !== 1) continue;
            const group = pinned.get(task.pinnedCpu) ?? [];
            group.push(task);
            pinned.set(task.pinnedCpu, group);
        }
        // Use a stable order even if the top CPU consumer changes each second.
        for (const core of [...pinned.keys()].sort((a, b) => a - b)) {
            const group = pinned.get(core)!;
            if (group.length >= 2 && group.reduce((sum, t) => sum + t.cpuPct, 0) >= 85)
                return { kind: "pinned", pinnedCpu: core, ids: ids(group) };
        }
    }
    const hot = tasks.filter(t => t.hot >= 20);
    return hot.length ? { kind: "hot", ids: ids(hot) } : { kind: "normal", ids: [] };
}

export function matches(scope: Pressure, tasks: Task[]) {
    return scope.ids.length > 0 && scope.ids.every(id => tasks.some(t => t.id === id &&
        (scope.kind !== "pinned" || t.threads === 1 && t.runnable && t.pinnedCpu === scope.pinnedCpu)));
}

export function stableTargets(scope: Pressure, rows: Task[][]) {
    if (rows.length < 5) return [];
    return scope.ids.filter(id => rows.every(row => row.some(t => t.id === id &&
        t.cpuPct >= (scope.kind === "pinned" ? 1 : 5) &&
        (scope.kind !== "pinned" || t.threads === 1 && t.runnable && t.pinnedCpu === scope.pinnedCpu))));
}

export type Profile = "rusty" | "throughput";
export function planFor(summary: string, partial: boolean, allowTuning: boolean): Profile[] {
    if (partial) return [];
    const choices = summary.trim().split(/\r?\n/).filter(line => line.startsWith("CHOICE="));
    if (choices.length !== 1 || !summary.trim().endsWith(choices[0])) return [];
    switch (choices[0]) {
        case "CHOICE=rusty": return ["rusty"];
        case "CHOICE=throughput": return allowTuning ? ["throughput"] : [];
        case "CHOICE=rusty,throughput": return allowTuning ? ["rusty", "throughput"] : [];
        case "CHOICE=throughput,rusty": return allowTuning ? ["throughput", "rusty"] : [];
        default: return [];
    }
}

// Short trials are noisy. Require a majority of independent five-sample windows.
export function evaluateWindow(base: Score, current: Score, delayRatio: number, votes: boolean[], holding = false) {
    const score = compareWork(base, current);
    if (!score || !Number.isFinite(score.ratio) || !Number.isFinite(delayRatio)) return { verdict: "measurement_unavailable" } as const;
    if (delayRatio > 1.2 || score.ratio < 0.95 || current.cpuPct < base.cpuPct * 0.95)
        return { ...score, verdict: "performance_regression" } as const;
    if (holding) return { ...score, verdict: "holding" } as const;
    const approved = [...votes, score.ratio >= 1.05];
    const wins = approved.filter(Boolean).length;
    const verdict = wins >= 2 ? "holding" : approved.length - wins >= 2 ? "no_workload_gain" : "verifying";
    return { ...score, verdict } as const;
}
