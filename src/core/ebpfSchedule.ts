import type { reportCollector } from "./ebpfQuery.js";
import type { distribution } from "./ebpf.js";

type Report = ReturnType<typeof reportCollector>;
type Window = Report["samples"][number];
type Wait = ReturnType<typeof distribution> & { windows: number };

function bucket(value: Wait["p50"]) {
    if (!value) return "未知";
    return value.maxExclusiveUs === null ? `≥${value.minUs}` : `[${value.minUs},${value.maxExclusiveUs})`;
}

export function waitReading(wait?: Wait | null) {
    if (!wait) return "未知";
    const quantiles = `P50 ${bucket(wait.p50)}，P95 ${bucket(wait.p95)}，P99 ${bucket(wait.p99)} µs`;
    const counts = (wait.thresholds ?? []).map(t => `≥${t.atLeastUs} µs ${t.count}`).join("，");
    return `${wait.windows} 窗，${wait.count} 个样本，${quantiles}` + (counts ? "。阈值计数 " + counts : "");
}

function percent(value: number | null) {
    return value === null ? "未知" : value.toFixed(1) + "%";
}

// Weight the rounded procfs readings by their own intervals, never by BPF run time.
function mean(samples: Window[], read: (s: Window) => number | null | undefined) {
    let sum = 0, duration = 0;
    for (const sample of samples) {
        const ms = sample.proc?.intervalMs;
        const value = read(sample);
        if (!ms || ms < 0 || value == null || !Number.isFinite(value)) return null;
        sum += value * ms;
        duration += ms;
    }
    return duration ? sum / duration : null;
}

function series(values: (string | number | null | undefined)[]) {
    const labels = values.map(v => v ?? "未知");
    return labels.length === 0 ? "未知" : new Set(labels).size === 1 ? labels[0] : labels.join(" → ");
}

export function coreAverages(samples: Window[]) {
    const perCore = new Map(samples.map(s => [s, new Map(s.proc?.cores?.map(c => [c.cpu, c.busyPct]))]));
    const ids = new Set(samples.flatMap(s => s.proc?.cores?.map(c => c.cpu) ?? []));
    return Array.from(ids, id => ({ id, pct: mean(samples, s => perCore.get(s)?.get(id)) }));
}

export function coreReading(cores: ReturnType<typeof coreAverages>) {
    return "每核平均 " + (cores.map(c => `CPU${c.id}=${percent(c.pct)}`).join("，") || "未知");
}

function scheduling(data: Report) {
    const { samples, status } = data;
    const n = samples.length;
    const wait = data.combinedWait?.target;
    const ms = samples.reduce((sum, s) => sum + s.intervalMs, 0);
    const aligned = samples.every(s => s.proc?.aligned);
    const cpu = mean(samples, s => s.proc?.target?.cpuPct);
    const cores = coreAverages(samples);
    const masks = samples.map(s => s.proc?.affinity);
    const uniform = n > 0 && masks.every(a => a?.complete && a.uniform);
    const allowed = masks.map(a => a?.leaderAllowedCpuList);
    const last = samples.map(s => s.proc?.target?.lastCpu);
    const total = (key: "targetPreemptions" | "targetMigrations") => {
        let sum = 0;
        for (const s of samples) {
            const value = s.scheduling?.[key];
            if (value == null || !Number.isSafeInteger(value) || value < 0) return null;
            sum += value;
        }
        return n ? sum : null;
    };
    const preemptions = total("targetPreemptions"), migrations = total("targetMigrations");
    const count = (value: number | null) => value === null ? "未知" :
        `${value} 次` + (ms > 0 ? `（${(value * 1000 / ms).toFixed(1)} 次/秒）` : "");
    const complete = n > 0 && aligned && cpu !== null && status.cpu === "active" &&
        wait?.windows === n && preemptions !== null && migrations !== null &&
        cores.length > 0 && cores.every(c => c.pct !== null) && uniform &&
        (data.cpuComplete ?? data.code === "OK");
    const readings = [
        `PID ${status.pid}，${n} 窗共 ${ms} ms，目标 CPU 约 ${percent(cpu)}（单核为 100%）`,
        `亲和性（${uniform ? "各线程一致" : "仅主线程，其他线程不同或未完整覆盖"}）${series(allowed)}，主线程最近运行核 ${series(last)}`,
        `调度等待 ${waitReading(wait)}`,
        `抢占 ${count(preemptions)}，迁移 ${count(migrations)}`,
        coreReading(cores)
    ];
    if (!aligned) readings.push("procfs 与 eBPF 窗口未对齐或缺失，不可直接关联。");
    return { readings, complete, cores, allowed, last, wait, cpu, preemptions, migrations, ms, start: data.targetStart };
}

type Reading = ReturnType<typeof scheduling>;

function interpret(current: Reading, previous?: Reading) {
    const { complete, cores, allowed, last, wait, cpu, preemptions } = current;
    const lines: string[] = [];
    if (previous && complete && cpu !== null && previous.cpu !== null) {
        const delta = cpu - previous.cpu;
        lines.push(`目标 CPU 较基线变化 ${delta.toFixed(1)} 个百分点。`);
        if (wait?.p95 && previous.wait?.p95?.maxExclusiveUs != null &&
            wait.p95.minUs >= previous.wait.p95.maxExclusiveUs) lines.push("调度等待 P95 升至更高区间。");
        if (current.ms > 0 && previous.ms > 0 && preemptions !== null && previous.preemptions !== null) {
            const change = 1000 * (preemptions / current.ms - previous.preemptions / previous.ms);
            lines.push(`每秒抢占次数变化 ${change.toFixed(1)}。`);
        }
        if (previous.migrations === 0 && current.migrations === 0) lines.push("两次均未观察到迁移。");
    }
    // Require a consistent single-CPU mask, spare capacity elsewhere and substantial queueing.
    const hot = cores.find(c => allowed.every(mask => mask === String(c.id)) && last.every(id => id === c.id));
    if (complete && hot?.pct != null && hot.pct >= 95 && cores.some(c => c.pct != null && c.pct < 50) &&
        cpu !== null && cpu < 90 && wait && wait.count >= 20 && wait.p50 && wait.p50.minUs >= 1024 &&
        preemptions !== null && preemptions > 0) {
        lines.push(`主要瓶颈很可能在 CPU${hot.id} 的运行队列。该核接近满载，目标可运行时仍需排队。整机均值被空闲核拉低，亲和性限制使目标无法利用这些余量。`,
            "建议先核查同核竞争进程和 cgroup 限流。经授权后可放宽亲和性或分散竞争负载，再按相同窗口复测吞吐和等待分位数。");
    } else {
        lines.push("现有证据不足以判定单核争用。建议对照业务吞吐、同核任务、配额限流和阻塞时间复核。");
    }
    return lines.join("");
}

// One CLI session. Store only summaries and compare only the same process incarnation.
export class ScheduleHistory {
    private readonly previous = new Map<number, Reading>();

    report(data: Report, compare: boolean) {
        const pid = data.status.pid;
        const now = scheduling(data);
        const saved = this.previous.get(pid);
        const baseline = compare && now.start && saved?.start === now.start ? saved : undefined;
        if (data.code === "TARGET_EXIT" || (saved && now.start && saved.start !== now.start))
            this.previous.delete(pid);
        if (now.complete && now.start) {
            this.previous.delete(pid);
            this.previous.set(pid, now);
            if (this.previous.size > 64) this.previous.delete(this.previous.keys().next().value!);
        }
        const lines = [
            `get_ebpf_metrics（${data.code}）。procfs 提供 CPU 使用率、亲和性和最近运行核，eBPF 提供调度等待、抢占和迁移。该工具仅采样，未执行调整。`,
            "本次 " + now.readings.join("\n"),
            ...(data.limitations ?? [])
        ];
        if (baseline) lines.push("上次有效基线 " + baseline.readings.join("\n"));
        else if (compare) lines.push("本会话没有可核实为同一进程的有效基线，无法逐项比较。");
        lines.push(interpret(now, baseline));
        return lines.join("\n");
    }
}
