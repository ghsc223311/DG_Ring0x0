import { readdir, readFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";

export function parseStat(raw: string) {
    const end = raw.lastIndexOf(")");
    const fields = raw.slice(end + 2).split(/\s+/);
    const pid = Number(raw.split(" ", 1)[0]);
    return {
        pid, name: raw.slice(raw.indexOf("(") + 1, end),
        id: pid + "/" + fields[19], threads: Number(fields[17]),
        state: fields[0], ticks: Number(fields[11]) + Number(fields[12])
    };
}

type Snapshot = ReturnType<typeof parseStat> & { at: number; bytes: number | null; hot: number };
export type Task = Pick<Snapshot, "pid" | "id" | "name" | "threads" | "hot"> &
    { cpuPct: number; writeBps: number | null; pinnedCpu?: number; runnable?: boolean };

export function createWorkloadSampler() {
    const hz = Number(execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8" }));
    let previous = new Map<string, Snapshot>();
    return async () => {
        const next = new Map<string, Snapshot>();
        const tasks: Task[] = [];
        const ids = (await readdir("/proc")).filter(id => /^\d+$/.test(id) && Number(id) !== process.pid);
        async function inspect(pid: string) {
            const path = "/proc/" + pid;
            try {
                const stat = parseStat(await readFile(path + "/stat", "utf8"));
                const at = performance.now();
                const old = previous.get(stat.id);
                const snap: Snapshot = { ...stat, at, bytes: null, hot: 0 };
                next.set(stat.id, snap);
                if (!old) return;
                const seconds = (at - old.at) / 1000;
                if (seconds <= 0 || seconds > 2.5 || stat.ticks <= old.ticks) return;
                const cpuPct = Math.round(1000 * (stat.ticks - old.ticks) / hz / seconds) / 10;
                if (cpuPct < 1) return;
                if (cpuPct >= 80) snap.hot = old.hot + 1;
                const [io, status] = await Promise.all([
                    readFile(path + "/io", "utf8").catch(() => ""),
                    stat.threads === 1 ? readFile(path + "/status", "utf8").catch(() => "") : ""
                ]);
                const check = parseStat(await readFile(path + "/stat", "utf8"));
                if (check.id !== stat.id || check.name !== stat.name || old.name !== stat.name) {
                    snap.hot = 0;
                    return;
                }
                const bytes = io.match(/^wchar:\s+(\d+)/m);
                if (bytes) snap.bytes = Number(bytes[1]);
                // A leader's affinity need not be shared by other threads.
                const pin = status.match(/^Cpus_allowed_list:\s+(\d+)$/m);
                const pinnedCpu = pin ? Number(pin[1]) : undefined;
                const writeBps = snap.bytes !== null && old.bytes !== null && snap.bytes >= old.bytes
                    ? Math.round((snap.bytes - old.bytes) / seconds) : null;
                const { id, name, threads } = stat;
                tasks.push({ pid: stat.pid, id, name, threads, cpuPct, writeBps, hot: snap.hot, pinnedCpu, runnable: stat.state === "R" });
            } catch (error) {
                if (!["ENOENT","ESRCH","EACCES","EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
            }
        }
        for (let i = 0; i < ids.length; i += 32) await Promise.all(ids.slice(i, i + 32).map(inspect));
        previous = next;
        return tasks.sort((a,b) => b.cpuPct - a.cpuPct).slice(0, 32);
    };
}

// Use the same processes in every interval. A PID reused after exit has a different id.
export function summarize(rows: Task[][], ids: string[]) {
    if (!ids.length || rows.length < 5) return null;
    const groups = ids.map(id => rows.map(row => row.find(t => t.id === id)));
    const rates: number[] = [];
    const cpu: number[] = [];
    let writes = true;
    for (const group of groups) {
        let totalCpu = 0, totalBytes = 0;
        for (const task of group) {
            if (!task) return null;
            totalCpu += task.cpuPct;
            if (task.writeBps === null) writes = false;
            else totalBytes += task.writeBps;
        }
        cpu.push(totalCpu / rows.length);
        rates.push(totalBytes / rows.length);
    }
    return {
        cpuPct: cpu.reduce((a,b) => a+b, 0), minCpuPct: Math.min(...cpu),
        writeBps: writes ? rates.reduce((a,b) => a+b, 0) : null
    };
}

export type Score = NonNullable<ReturnType<typeof summarize>>;
export function metricFor(base: Score) {
    return base.writeBps !== null && base.writeBps >= 1048576 ? "wchar_per_second" : "min_process_cpu_share";
}

export function compareWork(base: Score, current: Score) {
    const metric = metricFor(base);
    if (metric === "wchar_per_second" && base.writeBps !== null) {
        if (current.writeBps === null) return null;
        return { metric, ratio: current.writeBps / base.writeBps };
    }
    return { metric, ratio: current.minCpuPct / base.minCpuPct };
}
