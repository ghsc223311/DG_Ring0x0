import { setTimeout as delay } from "node:timers/promises";

interface KernelStatus {
    state: string | null;
    scheduler: string | null;
    enableSeq: string | null;
    switchAll?: boolean;
}

interface SchedulerProcess {
    exited: boolean;
    error: Error | undefined;
    stop(signal: "SIGINT" | "SIGKILL"): void;
}

interface WorkloadProcess extends SchedulerProcess {
    exitCode: number | null;
    signalCode: string | null;
    elapsedMs: number;
}

interface LifecycleOptions {
    expectedScheduler: string;
    durationMs: number;
    readStatus(): Promise<KernelStatus>;
    start(): SchedulerProcess;
    startWorkload?(): WorkloadProcess;
    requireSwitchAll?: boolean;
    signal?: AbortSignal;
    startupTimeoutMs?: number;
    shutdownTimeoutMs?: number;
    pollMs?: number;
}

async function stopWorkload(workload: WorkloadProcess, timeoutMs: number, pollMs: number) {
    workload.stop("SIGKILL");
    const deadline = performance.now() + timeoutMs;
    while (!workload.exited && performance.now() < deadline) await delay(pollMs);
    if (!workload.exited) throw new Error("Could not confirm workload exit");
}

export async function runDefaultTrial({
    durationMs, readStatus, startWorkload, signal
}: Pick<LifecycleOptions, "durationMs" | "readStatus" | "signal"> & {
    startWorkload: () => WorkloadProcess;
}) {
    const before = await readStatus();
    if (before.state !== "disabled" || before.enableSeq === null || !/^\d+$/.test(before.enableSeq)) {
        throw new Error(`Cannot establish the default-scheduling baseline: ${JSON.stringify(before)}`);
    }

    signal?.throwIfAborted();
    const deadline = performance.now() + durationMs;
    const workload = startWorkload();
    try {
        while (!workload.exited && performance.now() < deadline) {
            await delay(Math.max(0, Math.min(20, deadline - performance.now())), undefined, { signal });
        }
        signal?.throwIfAborted();
        if (!workload.exited || workload.elapsedMs > durationMs) throw new Error("Baseline workload timed out");
        if (workload.error) throw workload.error;
        if (workload.exitCode !== 0) throw new Error(`Baseline workload failed (exit: ${workload.exitCode}, signal: ${workload.signalCode})`);

        const after = await readStatus();
        signal?.throwIfAborted();
        if (after.state !== "disabled" || after.enableSeq !== before.enableSeq) {
            throw new Error(`sched_ext state changed during the baseline: ${JSON.stringify(after)}`);
        }
        return workload.elapsedMs;
    } catch (error) {
        if (!workload.exited) {
            try {
                await stopWorkload(workload, 5000, 100);
            } catch (cleanupError) {
                throw new Error(`${String(error)}; baseline workload cleanup failed: ${String(cleanupError)}`, { cause: error });
            }
        }
        throw error;
    }
}

export async function runSchedExtTrial({
    expectedScheduler, durationMs, readStatus, start, startWorkload, requireSwitchAll, signal,
    startupTimeoutMs = 5000, shutdownTimeoutMs = 5000, pollMs = 100
}: LifecycleOptions) {
    const before = await readStatus();
    if (before.state !== "disabled" || before.enableSeq === null || !/^\d+$/.test(before.enableSeq)) {
        throw new Error(`Cannot establish a disabled sched_ext baseline: ${JSON.stringify(before)}`);
    }

    signal?.throwIfAborted();
    const child = start();
    let active: KernelStatus | undefined;
    let after: KernelStatus | undefined;
    let workload: WorkloadProcess | undefined;
    let executionError: unknown;
    let recoveryError: unknown;
    let workloadCleanupError: string | undefined;

    try {
        const startupDeadline = performance.now() + startupTimeoutMs;
        const expectedSeq = BigInt(before.enableSeq) + 1n;
        do {
            signal?.throwIfAborted();
            const current = await readStatus();
            signal?.throwIfAborted();
            if (child.exited) throw child.error ?? new Error("Scheduler exited before activation");
            if (current.state === "enabled" && current.scheduler !== null) {
                if (current.scheduler !== expectedScheduler || current.enableSeq !== String(expectedSeq)) {
                    throw new Error(`Unexpected scheduler after launch: ${JSON.stringify(current)}`);
                }
                active = current;
                break;
            }
            await delay(pollMs, undefined, { signal });
        } while (performance.now() < startupDeadline);

        if (!active) throw new Error("Timed out verifying scheduler activation");
        if (requireSwitchAll && !active.switchAll) {
            throw new Error("Benchmark requires sched_ext switch_all=1 for the foreground workload");
        }
        signal?.throwIfAborted();
        const activeUntil = performance.now() + durationMs;
        workload = startWorkload?.();
        do {
            await delay(Math.max(0, Math.min(pollMs, activeUntil - performance.now())), undefined, { signal });
            const current = await readStatus();
            signal?.throwIfAborted();
            if (child.exited || current.state !== "enabled" ||
                current.scheduler !== active.scheduler || current.enableSeq !== active.enableSeq ||
                (requireSwitchAll && !current.switchAll)) {
                throw child.error ?? new Error(`Scheduler changed during the trial: ${JSON.stringify(current)}`);
            }
            if (workload?.exited) {
                if (workload.elapsedMs > durationMs) throw new Error("Workload exceeded the trial timeout");
                if (workload.error) throw workload.error;
                if (workload.exitCode !== 0) {
                    throw new Error(`Workload failed (exit: ${workload.exitCode}, signal: ${workload.signalCode})`);
                }
                break;
            }
        } while (performance.now() < activeUntil);
        if (workload && !workload.exited) throw new Error("Workload exceeded the trial timeout");
    } catch (error) {
        executionError = error;
    } finally {
        const workloadCleanup = workload && !workload.exited
            ? stopWorkload(workload, shutdownTimeoutMs, pollMs).catch(error => {
                workloadCleanupError = error instanceof Error ? error.message : String(error);
            })
            : undefined;

        try {
            // Once cleanup starts, an operator interrupt must not cancel it.
            if (!child.exited) child.stop("SIGINT");
            const graceDeadline = performance.now() + shutdownTimeoutMs;
            while (!child.exited && performance.now() < graceDeadline) await delay(pollMs);
            if (!child.exited) child.stop("SIGKILL");

            const recoveryDeadline = performance.now() + shutdownTimeoutMs;
            do {
                after = await readStatus();
                if (child.exited && after.state === "disabled") break;
                await delay(pollMs);
            } while (performance.now() < recoveryDeadline);
            if (!child.exited || after.state !== "disabled") {
                throw new Error(`Could not verify restoration: ${JSON.stringify(after)}; child exited: ${child.exited}`);
            }
        } catch (error) {
            recoveryError = error;
        }
        await workloadCleanup;
    }

    if (signal?.aborted && executionError === undefined) executionError = signal.reason;

    return {
        success: executionError === undefined && recoveryError === undefined && workloadCleanupError === undefined,
        restored: recoveryError === undefined,
        before, active, after,
        workload: workload && {
            elapsedMs: workload.elapsedMs,
            exitCode: workload.exitCode,
            signal: workload.signalCode
        },
        workloadCleanupError,
        executionError: executionError instanceof Error ? executionError.message : executionError,
        recoveryError: recoveryError instanceof Error ? recoveryError.message : recoveryError
    };
}
