import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, rmdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export function parseStats(raw, v1) {
    const fields = Object.fromEntries(raw.trim().split("\n").map(s => s.split(/\s+/)));
    const throttles = Number(fields.nr_throttled);
    const throttledMs = v1 ? Number(fields.throttled_time) / 1e6 : Number(fields.throttled_usec) / 1e3;
    if (![throttles, throttledMs].every(Number.isFinite)) throw Error("Missing throttle counters");
    return { throttles, throttledMs };
}

export function median(values) {
    const sorted = [...values].sort((a, b) => a - b);
    if (!sorted.length || !sorted.every(Number.isFinite)) throw Error("Missing or invalid data");
    const mid = Math.floor(sorted.length / 2);
    return (sorted[mid] + sorted[sorted.length - 1 - mid]) / 2;
}

const read = async path => (await readFile(path, "utf8")).trim();
const scx = () => read("/sys/kernel/sched_ext/enable_seq").catch(e => {
    if (e.code !== "ENOENT") throw e;
    return null;
});

async function configure(dir, name, value) {
    const file = join(dir, name);
    await writeFile(file, String(value), { flag: "r+" });
    if (await read(file) !== String(value)) throw Error("Readback mismatch: " + file);
}

// Each child must exit before removing its group, including after an error or signal.
async function measure(groups, scenario, cpu, signal) {
    const jobs = [];
    const started = performance.now();
    try {
        for (const dir of groups) {
            signal.throwIfAborted();
            const child = fork(new URL("./cgroup-worker.mjs", import.meta.url),
                [scenario, dir, cpu], { execArgv: [], env: { PATH: "/usr/bin:/bin" },
                    stdio: ["ignore", "pipe", "inherit", "ipc"], timeout: 60000, killSignal: "SIGKILL" });
            let output = "", error;
            child.stdout.setEncoding("utf8").on("data", s => { output += s; });
            child.on("error", e => { error = e; });
            const closed = new Promise(resolve => child.once("close", code => resolve(code)));
            const ready = new Promise(resolve => child.once("message", resolve));
            jobs.push({ child, closed, ready, result: async () => {
                if (await closed !== 0) throw error || Error("Worker failed: " + scenario);
                return JSON.parse(output);
            } });
        }
        if (scenario === "share") {
            const messages = await Promise.all(jobs.map(j => Promise.race([j.ready, j.closed])));
            if (messages.some(m => m !== "ready")) throw Error("Weight worker did not start");
            const start = Number(process.hrtime.bigint() / 1000000n) + 150;
            for (const j of jobs) j.child.send(start);
        }
        const values = await Promise.all(jobs.map(j => j.result()));
        signal.throwIfAborted();
        return { values, elapsedMs: performance.now() - started };
    } finally {
        for (const j of jobs) if (j.child.exitCode === null && !j.child.signalCode) j.child.kill("SIGKILL");
        await Promise.all(jobs.map(j => j.closed));
    }
}

async function inGroups(root, count, action) {
    const groups = [];
    try {
        while (groups.length < count) {
            const dir = join(root, "dg-bench-" + randomUUID());
            await mkdir(dir, { mode: 0o700 });
            groups.push(dir);
        }
        return await action(groups);
    } finally {
        const cleanup = await Promise.allSettled(groups.map(async dir => {
            for (let i = 0; ; i++) {
                try { await rmdir(dir); break; }
                catch (e) { if (e.code !== "EBUSY" || i >= 10) throw e; await sleep(50); }
            }
            await stat(dir).then(() => { throw Error("Cleanup failed: " + dir); }, e => {
                if (e.code !== "ENOENT") throw e;
            });
        }));
        for (const result of cleanup) if (result.status === "rejected") throw result.reason;
    }
}

export async function runSuite(root, version, rounds, out, signal) {
    const v1 = version === "v1";
    const seq = await scx();
    const rows = [];
    const save = async row => {
        if (seq !== await scx()) throw Error("Scheduler changed during cgroup measurement");
        rows.push(row);
        await appendFile(join(out, version + ".jsonl"), JSON.stringify({ ...row, removed: true }) + "\n");
    };
    const status = await read("/proc/self/status");
    const cpu = status.match(/^Cpus_allowed_list:\s*(\d+)/m)?.[1];
    if (!cpu) throw Error("No available CPU for weight trial");

    for (const scenario of ["cpu", "wakeup", "mixed"]) {
        let checksum;
        for (let round = 1; round <= rounds; round++) {
            for (const mode of round % 2 ? ["base", "quota"] : ["quota", "base"]) {
                signal.throwIfAborted();
                console.error(version, scenario, round, mode);
                const row = await inGroups(root, 1, async ([dir]) => {
                    if (v1) await configure(dir, "cpu.cfs_period_us", 100000);
                    const limit = v1 ? (mode === "base" ? "-1" : "100000") :
                        (mode === "base" ? "max 100000" : "100000 100000");
                    await configure(dir, v1 ? "cpu.cfs_quota_us" : "cpu.max", limit);
                    const { values: [sample], elapsedMs } = await measure([dir], scenario, cpu, signal);
                    if (sample.scenario !== scenario || !Number.isFinite(sample.checksum) ||
                        (checksum !== undefined && checksum !== sample.checksum)) throw Error("Workload mismatch");
                    checksum = sample.checksum;
                    return { round, mode, ...sample, elapsedMs, cpuPct: 100 * sample.cpuMs / sample.workMs,
                        ...parseStats(await read(join(dir, "cpu.stat")), v1) };
                });
                await save(row);
            }
        }
    }

    for (let round = 1; round <= rounds; round++) {
        for (const ratio of round % 2 ? [1, 2] : [2, 1]) {
            signal.throwIfAborted();
            const row = await inGroups(root, 2, async dirs => {
                const weights = [v1 ? 1024 : 100, (v1 ? 1024 : 100) * ratio];
                if (round % 2 === 0) dirs = [...dirs].reverse();
                for (let i = 0; i < 2; i++) await configure(dirs[i], v1 ? "cpu.shares" : "cpu.weight", weights[i]);
                const { values } = await measure(dirs, "share", cpu, signal);
                const [a, b] = values.map(v => v.cpuMs);
                if (!(a > 0 && b > 0) || Math.abs(values[0].began - values[1].began) > 100)
                    throw Error("Invalid CPU share measurement");
                return { round, scenario: "share", cpu, weights, ratio, values, secondPct: 100 * b / (a + b) };
            });
            await save(row);
        }
    }
    return rows;
}

export function report(rows, version, rounds) {
    const lines = ["## cgroup " + version + " · " + rounds + " 輪", "",
        "每欄為中位數。base 不額外限制，quota 限一核。總耗時與限流含啟動，CPU% 以工作階段單核為 100%。", "",
        "| 負載 | 模式 | 總耗時 ms | 工作 ms | CPU% | P99 ms | 限流次數 | 限流 ms |",
        "|---|---|---:|---:|---:|---:|---:|---:|"];
    for (const scene of ["cpu", "wakeup", "mixed"]) for (const mode of ["base", "quota"]) {
        const set = rows.filter(r => r.scenario === scene && r.mode === mode);
        if (set.length !== rounds) throw Error("Incomplete quota benchmark");
        const val = key => median(set.map(r => r[key])).toFixed(2);
        lines.push(["", scene, mode, val("elapsedMs"), val("workMs"), val("cpuPct"),
            scene === "cpu" ? "—" : val("timerP99Ms"), val("throttles"), val("throttledMs"), ""].join(" | ").trim());
    }
    lines.push("", "同核競爭，第二組佔兩組 CPU 時間的比例", "");
    for (const ratio of [1, 2]) {
        const set = rows.filter(r => r.scenario === "share" && r.ratio === ratio);
        if (set.length !== rounds) throw Error("Incomplete weight benchmark");
        lines.push("- CPU " + set[0].cpu + "，權重 1:" + ratio + "，預期 " +
            (ratio * 100 / (1 + ratio)).toFixed(2) + "%，實測 " + median(set.map(r => r.secondPct)).toFixed(2) + "%");
    }
    return [...lines, "", "已核對測試子組移除。", ""].join("\n");
}
