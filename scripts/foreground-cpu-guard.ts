import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";

import { foregroundCpuPolicy, guardForegroundCpu } from "../src/core/foregroundCpuGuard.js";
import { getCgroupCpuUsage, getCpuQuota, restoreCgroupPolicy, setCpuQuota, snapshotCgroupPolicy } from "../src/tools/cgroup.js";
import { readSchedExtStatus } from "../src/tools/schedExt.js";
import { acquireCpuOperationLock } from "./cpu-operation-lock.js";

type GuardTool = typeof getCgroupCpuUsage | typeof getCpuQuota | typeof restoreCgroupPolicy |
    typeof setCpuQuota | typeof snapshotCgroupPolicy;

async function callTool<T extends GuardTool>(
    tool: T, params: Parameters<T["execute"]>[1], signal?: AbortSignal
): Promise<Record<string, unknown>> {
    const { details } = await Reflect.apply(tool.execute, tool, ["foreground-guard", params, signal]);
    if (details.success !== true) throw new Error(`${tool.name}: ${details.code ?? "ERROR"} ${details.message ?? ""}`);
    return details;
}

async function cpuStallTime() {
    const pressure = await readFile("/proc/pressure/cpu", "utf8");
    const total = /^some\s+.*\btotal=(\d+)$/m.exec(pressure)?.[1];
    if (total === undefined) throw new Error("Cannot read CPU pressure from /proc/pressure/cpu");
    return { total: BigInt(total), atMs: performance.now() };
}

async function assertCompatibleScheduler() {
    const status = await readSchedExtStatus();
    if (status.state === "enabled" || (status.state !== "disabled" && status.support !== "unsupported")) {
        throw new Error("Confirm sched_ext is disabled or unsupported before applying cgroup CPU limits");
    }
}

async function readGroupQuota(group: string, signal?: AbortSignal) {
    const { quotaUs, periodUs, groupIdentity } = await callTool(getCpuQuota, { group }, signal);
    if (typeof quotaUs !== "number" || typeof periodUs !== "number" || !groupIdentity ||
        typeof groupIdentity !== "object" || !("dev" in groupIdentity) || !("ino" in groupIdentity) ||
        typeof groupIdentity.dev !== "string" || typeof groupIdentity.ino !== "string") {
        throw new Error("Invalid CPU quota or group identity");
    }
    return { quotaUs, periodUs, groupIdentity: { dev: groupIdentity.dev, ino: groupIdentity.ino } };
}

async function main() {
    const [command, groupOrId, percent, extra] = process.argv.slice(2);
    const limitPercent = Number(percent);
    const watching = command === "watch" && groupOrId && Number.isFinite(limitPercent) && limitPercent > 0 && extra === undefined;
    const restoring = command === "restore" && groupOrId && percent === undefined;
    if (!watching && !restoring) {
        throw new Error("Usage: npm run cpu:guard -- watch <existing-background-cgroup> <percent-of-one-core> | restore <snapshot-id>");
    }
    if (process.platform !== "linux") throw new Error("The foreground CPU guard requires Linux");

    const lock = await acquireCpuOperationLock();
    try {
        if (restoring) {
            console.log(JSON.stringify(await callTool(restoreCgroupPolicy, { snapshotId: groupOrId })));
            return;
        }
        await assertCompatibleScheduler();
        const group = groupOrId!;
        const original = await readGroupQuota(group);
        const shutdown = new AbortController();
        const stop = () => shutdown.abort();
        const input = createInterface({ input: process.stdin, terminal: Boolean(process.stdin.isTTY) });
        const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
        for (const signal of signals) process.on(signal, stop);
        input.on("SIGINT", stop);
        input.on("close", stop);
        process.stdout.on("error", stop);
        let recoveryWatchdog: ReturnType<typeof setTimeout> | undefined;

        const pending: { elapsedMs: number; atMs: number }[] = [];
        input.on("line", line => {
            const text = line.trim();
            const elapsedMs = Number(text);
            if (!text || !Number.isFinite(elapsedMs) || elapsedMs < 0) {
                console.error("Expected one non-negative foreground latency in milliseconds per line");
                return;
            }
            pending.push({ elapsedMs, atMs: performance.now() });
            if (pending.length > 5) pending.shift();
        });

        async function* observe() {
            while (!shutdown.signal.aborted) {
                try {
                    await assertCompatibleScheduler();
                    const before = await cpuStallTime();
                    const usage = await callTool(getCgroupCpuUsage, { group, sampleMs: 1000, samples: 1 }, shutdown.signal);
                    const after = await cpuStallTime();
                    if (shutdown.signal.aborted) return;
                    const backgroundCpu = Array.isArray(usage.observations) ? usage.observations[0]?.percentOfOneCore : undefined;
                    if (usage.available !== true || typeof backgroundCpu !== "number" || !Number.isFinite(backgroundCpu)) {
                        throw new Error(`Cannot measure the background group: ${String(usage.reason ?? "CPU accounting unavailable")}`);
                    }
                    const elapsedMs = after.atMs - before.atMs;
                    if (elapsedMs <= 0 || after.total < before.total) throw new Error("CPU pressure sampling interval is invalid");
                    const observation = {
                        nowMs: after.atMs, samples: pending.splice(0), backgroundCpu,
                        cpuPressure: Number(after.total - before.total) / (elapsedMs * 10)
                    };
                    if (observation.samples.length) {
                        console.log(JSON.stringify({ event: "measurement", backgroundCpu, cpuPressure: observation.cpuPressure,
                            latencyMs: observation.samples.map(sample => sample.elapsedMs) }));
                    }
                    yield observation;
                } catch (error) {
                    if (shutdown.signal.aborted) return;
                    throw error;
                }
            }
        }

        try {
            console.log(JSON.stringify({ event: "watching", group, limitPercent, ...foregroundCpuPolicy }));
            await guardForegroundCpu({
                observations: observe(), limitPercent, nowMs: () => performance.now(),
                async readQuota() {
                    const current = await readGroupQuota(group, shutdown.signal);
                    if (current.groupIdentity.dev !== original.groupIdentity.dev || current.groupIdentity.ino !== original.groupIdentity.ino) {
                        throw new Error("The authorized background cgroup was replaced");
                    }
                    return current;
                },
                async saveSnapshot() {
                    const { snapshotId } = await callTool(snapshotCgroupPolicy, { group }, shutdown.signal);
                    if (typeof snapshotId !== "string") throw new Error("No recovery snapshot ID returned");
                    return snapshotId;
                },
                async setQuota(quotaUs, expectedQuota, snapshotId, expiresAtMs) {
                    await assertCompatibleScheduler();
                    if (performance.now() >= expiresAtMs) throw new Error("Latency evidence expired before the quota write");
                    const result = await callTool(setCpuQuota, { group, quotaUs, expectedQuota, snapshotId }, shutdown.signal);
                    if (result.readBack !== quotaUs) throw new Error("CPU quota readback did not match the requested value");
                },
                async restore(snapshotId) {
                    await callTool(restoreCgroupPolicy, { snapshotId });
                },
                log(event) {
                    if (event.event === "limited") {
                        recoveryWatchdog = setTimeout(stop, foregroundCpuPolicy.maxLimitMs + 1500);
                    }
                    if (event.event === "restored") clearTimeout(recoveryWatchdog);
                    console.log(JSON.stringify(event));
                }
            });
        } finally {
            input.close();
            process.stdin.pause();
            clearTimeout(recoveryWatchdog);
            for (const signal of signals) process.off(signal, stop);
        }
    } finally {
        lock.close();
    }
}

main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
});
