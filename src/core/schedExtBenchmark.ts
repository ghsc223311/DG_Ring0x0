type Mode = "default" | "sched_ext";

interface Measurement {
    round: number;
    mode: Mode;
    elapsedMs: number;
}

export async function compareScheduling(rounds: number, run: (mode: Mode) => Promise<number>) {
    if (!Number.isSafeInteger(rounds) || rounds < 1) throw new RangeError("Rounds must be a positive integer");
    const measurements: Measurement[] = [];
    for (let round = 1; round <= rounds; round++) {
        const order: Mode[] = round % 2 === 1 ? ["default", "sched_ext"] : ["sched_ext", "default"];
        for (const mode of order) {
            try {
                measurements.push({ round, mode, elapsedMs: await run(mode) });
            } catch (error) {
                return {
                    measurements, rounds,
                    failure: { round, mode, message: error instanceof Error ? error.message : String(error) }
                };
            }
        }
    }
    return { measurements, rounds, failure: undefined };
}

function median(values: number[]) {
    const sorted = [...values].sort((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

interface BenchmarkEnvironment {
    kernel: string;
    architecture: string;
    logicalCpus: number;
    node: string;
    scheduler: string;
    binary: string;
    workload: string[];
    timeoutSeconds: number;
}

export function formatBenchmarkReport(
    result: Awaited<ReturnType<typeof compareScheduling>>, environment: BenchmarkEnvironment
) {
    const lines = [
        "# sched_ext 性能对照报告", "",
        `状态：${result.failure ? "未完成" : "完成"}`, "",
        "## 试验条件", "",
        ...JSON.stringify({ ...environment, rounds: result.rounds }, null, 2).split("\n").map(line => `    ${line}`),
        "",
        "每轮对两种调度方式运行相同任务，奇偶轮交换先后顺序。默认调度样本前后核对停用状态和加载序号；sched_ext 样本核对调度器身份及全量切换状态。耗时包含任务进程的启动开销。",
        "",
        "## 逐次测量", "",
        "| 轮次 | 顺序 | 调度方式 | 耗时（毫秒） |",
        "| ---: | ---: | --- | ---: |",
        ...result.measurements.map(({ round, mode, elapsedMs }, index) =>
            `| ${round} | ${index + 1} | ${mode} | ${elapsedMs.toFixed(2)} |`)
    ];

    if (result.failure) {
        lines.push("", `第 ${result.failure.round} 轮 ${result.failure.mode} 失败：`, "",
            ...result.failure.message.split("\n").map(line => `    ${line}`));
    } else {
        const baseline = median(result.measurements.filter(item => item.mode === "default").map(item => item.elapsedMs));
        const schedExt = median(result.measurements.filter(item => item.mode === "sched_ext").map(item => item.elapsedMs));
        lines.push("", "## 汇总", "",
            `- 默认调度中位数：${baseline.toFixed(2)} ms`,
            `- sched_ext 中位数：${schedExt.toFixed(2)} ms`);
        if (baseline > 0) lines.push(`- 相对耗时变化：${((schedExt / baseline - 1) * 100).toFixed(2)}%（负值代表耗时缩短）`);
    }
    return lines.join("\n");
}
