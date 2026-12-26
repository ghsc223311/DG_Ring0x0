import { readFileSync, readdirSync } from "node:fs";

function read(path: string) {
    try { return readFileSync(path, "utf8"); } catch { return undefined; }
}

export function parseProcess(stat: string, io?: string) {
    const left = stat.indexOf("("), right = stat.lastIndexOf(")");
    const fields = stat.slice(right + 2).split(" ");
    if (left < 1 || right <= left || fields.length < 37) return undefined;
    const counter = (name: string) => {
        const value = io?.match(new RegExp("^" + name + ": (\\d+)", "m"))?.[1];
        return value === undefined ? null : Number(value);
    };
    return {
        name: stat.slice(left + 1, right), start: fields[19], cpu: Number(fields[36]),
        ticks: Number(fields[11]) + Number(fields[12]),
        faults: Number(fields[7]) + Number(fields[9]),
        readBytes: counter("read_bytes"), writeBytes: counter("write_bytes"),
        reads: counter("syscr"), writes: counter("syscw")
    };
}

export function summarizeAffinity(lists: (string | null)[], totalThreads: number) {
    const leader = lists[0] ?? null;
    const observed = lists.filter((s): s is string => s !== null);
    const distinct = new Set(observed);
    const complete = totalThreads > 0 && observed.length === totalThreads;
    const allowedCpuCount = leader?.split(",").reduce((n, range) => {
        const [first, last = first] = range.split("-").map(Number);
        return n + last - first + 1;
    }, 0) ?? null;
    return { leaderAllowedCpuList: leader, leaderAllowedCpuCount: allowedCpuCount,
        totalThreads, observedThreads: observed.length, complete,
        uniform: distinct.size > 1 ? false : complete ? true : null };
}

function affinity(pid: number) {
    try {
        const dir = "/proc/" + pid + "/task";
        const tids = readdirSync(dir).filter(t => /^\d+$/.test(t) && t !== String(pid));
        const lists = [String(pid), ...tids.slice(0, 63)].map(t =>
            read(dir + "/" + t + "/status")?.match(/^Cpus_allowed_list:[ \t]+([\d,-]+)$/m)?.[1] ?? null);
        return summarizeAffinity(lists, tids.length + 1);
    } catch { return null; }
}

// Omit onlyPid for the CLI rankings. Zero requests system counters only.
export function snapshot(io: boolean, onlyPid?: number, targetPid = onlyPid) {
    const time = performance.now();
    const stat = read("/proc/stat") ?? "";
    const cores = new Map<number, { total: number; busy: number }>();
    for (const match of stat.matchAll(/^cpu(\d+)\s+([\d ]+)$/gm)) {
        const ticks = match[2].trim().split(/\s+/).slice(0, 8).map(Number);
        const total = ticks.reduce((a, b) => a + b, 0);
        // Match the runtime dashboard on VMs. Steal time is unavailable to the guest.
        cores.set(Number(match[1]), { total, busy: total - ticks[3] - ticks[4] - (ticks[7] ?? 0) });
    }
    const running = stat.match(/^procs_running (\d+)/m);
    const processes = new Map<number, NonNullable<ReturnType<typeof parseProcess>>>();
    let missed = 0;
    const names = onlyPid === undefined ? readdirSync("/proc") : onlyPid ? [String(onlyPid)] : [];
    for (const name of names) {
        if (!/^\d+$/.test(name)) continue;
        const path = "/proc/" + name;
        const entry = parseProcess(read(path + "/stat") ?? "", io ? read(path + "/io") : undefined);
        if (entry) processes.set(Number(name), entry);
        else missed++;
    }
    let targetAffinity = null;
    if (targetPid && processes.has(targetPid)) {
        targetAffinity = affinity(targetPid);
        const check = parseProcess(read("/proc/" + targetPid + "/stat") ?? "");
        if (check?.start !== processes.get(targetPid)?.start) {
            processes.delete(targetPid);
            targetAffinity = null;
            missed++;
        }
    }
    return { cores, processes, missed, runnableIncludingRunning: running ? Number(running[1]) : null,
        time, targetAffinity };
}

type Snapshot = Omit<ReturnType<typeof snapshot>, "targetAffinity"> & {
    targetAffinity?: ReturnType<typeof affinity>
};
function change(a: number | null, b: number | null) {
    return a === null || b === null || b < a ? null : b - a;
}

export function compare(before: Snapshot, after: Snapshot, pid: number, hz: number) {
    const elapsed = after.time - before.time;
    const cores = Array.from(after.cores, ([cpu, cur]) => {
        const prev = before.cores.get(cpu);
        const busyPct = prev && cur.total > prev.total && cur.busy >= prev.busy
            ? Math.round(1000 * (cur.busy - prev.busy) / (cur.total - prev.total)) / 10 : null;
        return { cpu, busyPct };
    });
    const rows = [];
    for (const [id, cur] of after.processes) {
        const prev = before.processes.get(id);
        if (!prev || prev.start !== cur.start || cur.ticks < prev.ticks || elapsed <= 0) continue;
        rows.push({
            pid: id, name: cur.name, lastCpu: cur.cpu,
            cpuPct: Math.round((cur.ticks - prev.ticks) * 1000000 / (hz * elapsed)) / 10,
            faults: change(prev.faults, cur.faults),
            readBytes: change(prev.readBytes, cur.readBytes), writeBytes: change(prev.writeBytes, cur.writeBytes),
            reads: change(prev.reads, cur.reads), writes: change(prev.writes, cur.writes)
        });
    }
    const bytes = (row: { readBytes: number | null; writeBytes: number | null }) =>
        (row.readBytes ?? 0) + (row.writeBytes ?? 0);
    const target = rows.find(row => row.pid === pid) ?? null;
    return {
        intervalMs: Math.round(elapsed), cores, runnableIncludingRunning: after.runnableIncludingRunning,
        scanned: after.processes.size, missed: after.missed, comparable: rows.length,
        ioReadable: rows.filter(row => row.readBytes !== null).length,
        target, affinity: target ? after.targetAffinity ?? null : null,
        topCpu: rows.filter(row => row.cpuPct > 0).sort((a, b) => b.cpuPct - a.cpuPct).slice(0, 10),
        topIo: rows.filter(row => bytes(row) > 0).sort((a, b) => bytes(b) - bytes(a)).slice(0, 10)
    };
}
