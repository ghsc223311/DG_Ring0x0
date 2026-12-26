import { moduleNames } from "./ebpf.js";
import type { reportCollector } from "./ebpfQuery.js";
import { coreAverages, coreReading, ScheduleHistory, waitReading } from "./ebpfSchedule.js";

type Report = ReturnType<typeof reportCollector> & { scheduleReport?: string };
type Window = Report["samples"][number];

// A missing field anywhere makes the full-interval total unknown, never zero.
function total(samples: Window[], read: (s: Window) => number | undefined) {
    let sum = 0;
    for (const s of samples) {
        const value = read(s);
        if (value == null || !Number.isFinite(value)) return null;
        sum += value;
    }
    return samples.length ? sum : null;
}

function average(sum: number | null, count: number | null) {
    return sum !== null && count ? (sum / count).toFixed(1) + " µs" : "未知";
}

export function ebpfReport(data: Report) {
    const { samples, combinedSyscall: calls } = data;
    const status: Record<string, unknown> = data.status;
    const probes = moduleNames.map(name => `${name}=${status[name] ?? "unknown"}`).join("，");
    const lines = [
        `get_ebpf_metrics（${data.code}），scope=${status.scope}，pid=${status.pid}，${probes}`,
        `实际窗口 ${samples.length}，intervalMs=[${samples.map(s => s.intervalMs).join(",")}]。内存、块 I/O、TCP 和系统等待均为全系统指标。`,
        `kernelPaths=${status.kernelPaths}，kernelPathStatus=${status.kernelPathStatus}。${status.kernelPathMeaning ?? ""}`
    ];
    if (!samples.length) return [...lines, ...(data.limitations ?? []), "未收到采样窗口。"].join("\n");
    const cores = coreAverages(samples);
    const mean = cores.length && cores.every(c => c.pct !== null)
        ? (cores.reduce((sum, c) => sum + c.pct!, 0) / cores.length).toFixed(1) + "%" : "未知";
    const runnable = samples.map(s => s.proc?.runnableIncludingRunning ?? "未知");
    lines.push(`CPU（/proc/stat）各核均值 ${mean}，逐窗可运行数（含运行中）${runnable.join("、")}`);
    if (status.scope === "target") lines.push(data.scheduleReport ?? new ScheduleHistory().report(data, false));
    else lines.push(coreReading(cores), "全系统模式下 scheduling=null 属于预期，系统等待看 systemWait。",
        ...(data.limitations ?? []));
    lines.push("系统调度等待 " + waitReading(data.combinedWait?.system));

    const sum = (read: (s: Window) => number | undefined) => total(samples, read) ?? "未知";
    const mem = (key: keyof NonNullable<Window["memory"]>) => sum(s => s.memory?.[key]);
    const net = (key: keyof NonNullable<Window["network"]>) => sum(s => s.network?.[key]);
    lines.push(`内存（eBPF）用户缺页 ${mem("userFaults")}，回收 ${mem("reclaims")} 次，回收耗时 ${mem("reclaimUs")} µs，OOM 受害进程 ${mem("oomVictims")}`);
    const queue = average(total(samples, s => s.disk?.queueUs), total(samples, s => s.disk?.queueSamples));
    lines.push(`块 I/O 请求 ${sum(s => s.disk?.requests ?? s.disk?.count)}，平均排队 ${queue}，延迟 ${waitReading(data.combinedDisk)}`);
    const rtt = average(total(samples, s => s.network?.rttUs), total(samples, s => s.network?.rttSamples));
    lines.push(`TCP 发送 ${net("sendBytes")} B，接收 ${net("receiveBytes")} B，重传 ${net("retransmits")}，连接 ${net("connects")}，连接失败 ${net("connectFailures")}，平均 RTT ${rtt}`);
    if (status.scope === "target") {
        lines.push(`目标缺页 ${mem("targetFaults")}，回收耗时 ${mem("targetReclaimUs")} µs，TCP 收/发 ${net("targetReceiveBytes")}/${net("targetSendBytes")} B`);
    }

    if (calls) {
        const rate = calls.errorRate === null ? "未知" : (calls.errorRate * 100).toFixed(2) + "%";
        lines.push(`系统调用（${calls.scope}，${calls.windows}/${samples.length} 窗）完成 ${calls.calls}，错误 ${calls.errors}（${rate}），重启 ${calls.restarts}，慢调用 ${calls.slow}，未配对 ${sum(s => s.syscall?.unmatched)}。负返回含超时。`);
        for (const [name, rows] of [["累计耗时", calls.topByTime], ["次数", calls.topByCount],
            ["错误次数", calls.topByErrors]] as const) {
            if (rows.length) lines.push(name + "排行 " + rows.map(r =>
                `${r.name} ${r.calls} 次/${r.totalUs} µs/错误 ${r.errors}`).join("，"));
        }
        for (const path of calls.nested ?? []) lines.push(`${path.function} ${path.calls} 次，累计 ${path.totalUs} µs（嵌套时间不可相加）`);
    } else lines.push("系统调用统计未知。");
    for (const call of data.slowest ?? []) {
        lines.push(`慢调用 ${call.name}，TID ${call.tid}，耗时 ${call.elapsedUs} µs，内层 ${call.innerUs ?? "未知"} µs，${call.kernelError} ${call.errorName}。${call.errorMeaning}${call.interpretation ?? ""}`);
    }
    samples.forEach(({ proc }, i) => {
        if (!proc?.topCpu) return;
        lines.push(`窗口 ${i + 1} 进程 CPU 排行（PID/单核占用）` +
            proc.topCpu.map(p => `${p.pid}/${p.cpuPct}%`).join("，"),
            "I/O 排行（PID/读/写字节）" + (proc.topIo?.map(p => `${p.pid}/${p.readBytes}/${p.writeBytes}`).join("，") ?? "未知"));
    });
    return lines.join("\n");
}
