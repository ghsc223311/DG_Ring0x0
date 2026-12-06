import { setTimeout as delay } from "node:timers/promises";

interface KernelStatus {
    state: string | null;
    scheduler: string | null;
    enableSeq: string | null;
}

interface SchedulerProcess {
    exited: boolean;
    error: Error | undefined;
    stop(signal: "SIGINT" | "SIGKILL"): void;
}

interface LifecycleOptions {
    expectedScheduler: string;
    durationMs: number;
    readStatus(): Promise<KernelStatus>;
    start(): SchedulerProcess;
    signal?: AbortSignal;
    startupTimeoutMs?: number;
    shutdownTimeoutMs?: number;
    pollMs?: number;
}

export async function runSchedExtTrial({
    expectedScheduler, durationMs, readStatus, start, signal,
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
    let executionError: unknown;
    let recoveryError: unknown;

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
        const activeUntil = performance.now() + durationMs;
        do {
            await delay(Math.max(0, Math.min(pollMs, activeUntil - performance.now())), undefined, { signal });
            const current = await readStatus();
            signal?.throwIfAborted();
            if (child.exited || current.state !== "enabled" ||
                current.scheduler !== active.scheduler || current.enableSeq !== active.enableSeq) {
                throw child.error ?? new Error(`Scheduler changed during the trial: ${JSON.stringify(current)}`);
            }
        } while (performance.now() < activeUntil);
    } catch (error) {
        executionError = error;
    } finally {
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
    }

    if (signal?.aborted && executionError === undefined) executionError = signal.reason;

    return {
        success: executionError === undefined && recoveryError === undefined,
        restored: recoveryError === undefined,
        before, active, after,
        executionError: executionError instanceof Error ? executionError.message : executionError,
        recoveryError: recoveryError instanceof Error ? recoveryError.message : recoveryError
    };
}
