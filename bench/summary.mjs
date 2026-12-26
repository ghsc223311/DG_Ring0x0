import { readFileSync } from "node:fs";
import { join } from "node:path";
const dir = process.argv[2];
function median(numbers) {
    const sorted = numbers.slice().sort((a,b) => a-b);
    const mid = Math.floor(sorted.length / 2);
    return (sorted[mid] + sorted[sorted.length - mid - 1]) / 2;
}
console.log("### 排程對照摘要\n\n各欄取每輪中位數。耗時包含啟動開銷，CPU% 為工作階段單核用量，P99 為 2 ms 計時器實際等待時間。負變化表示耗時縮短。\n");
console.log("| 負載 | 輪數 | 預設 ms | SCX ms | 耗時變化 | 預設 P99 ms | SCX P99 ms | 預設 CPU% | SCX CPU% |");
console.log("|---|---:|---:|---:|---:|---:|---:|---:|---:|");
for (const name of ["cpu", "wakeup", "mixed"]) {
    const read = ext => readFileSync(join(dir, name + ext), "utf8");
    const md = read(".md");
    if (!md.includes("状态：完成")) throw new Error(name + " incomplete");
    const rows = [...md.matchAll(/^\| (\d+) \| \d+ \| (default|sched_ext) \| ([\d.]+) \|$/gm)];
    const samples = [];
    let mode;
    for (const line of read(".log").split("\n")) {
        if (line.startsWith("[sched_ext benchmark] ")) mode = line.split(" ").at(-1);
        if (line.startsWith('{"scenario":')) {
            const data = JSON.parse(line);
            if (data.scenario !== name || rows[samples.length]?.[2] !== mode) throw new Error("Mode mismatch");
            const cpuPct = 100 * data.cpuMs / data.workMs;
            if (!Number.isFinite(cpuPct) || data.workMs <= 0) throw Error("Invalid CPU sample");
            samples.push({ ...data, mode, cpuPct });
        }
    }
    if (!samples.length || samples.length !== rows.length || new Set(samples.map(s => s.checksum)).size !== 1)
        throw new Error("Missing results or inconsistent workload");
    const values = (m, key) => median(samples.filter(s => s.mode === m).map(s => s[key]));
    // Use the original full-precision aggregation, not rounded table cells.
    const [, base, scx, change] = md.match(/默认调度中位数：([\d.]+) ms\s+- sched_ext 中位数：([\d.]+) ms\s+- 相对耗时变化：([-\d.]+)%/);
    const p99 = m => name === "cpu" ? "—" : values(m, "timerP99Ms").toFixed(2);
    console.log(["", name, rows.length / 2, base, scx,
        change + "%", p99("default"), p99("sched_ext"), values("default", "cpuPct").toFixed(2), values("sched_ext", "cpuPct").toFixed(2), ""].join(" | ").trim());
}
