export const foregroundCpuPolicy = {
    slowMs: 200, recoveredMs: 120, sampleAgeMs: 5000, minSampleSpanMs: 1000,
    minCpuPressure: 5, maxLimitMs: 15000, cooldownMs: 10000, minImprovement: 0.1
};

export interface LatencySample {
    atMs: number;
    elapsedMs: number;
}

export function recentLatencySamples(recent: LatencySample[], samples: LatencySample[], nowMs: number) {
    return [...recent, ...samples].filter(sample => nowMs - sample.atMs < foregroundCpuPolicy.sampleAgeMs).slice(-3);
}

export function hasSustainedLatency(samples: LatencySample[], matches: (ms: number) => boolean) {
    return samples.length === 3 && samples[2].atMs - samples[0].atMs >= foregroundCpuPolicy.minSampleSpanMs &&
        samples.every(sample => matches(sample.elapsedMs));
}

interface Observation {
    nowMs: number;
    samples: LatencySample[];
    cpuPressure: number;
    backgroundCpu: number;
}

interface Quota {
    quotaUs: number;
    periodUs: number;
    groupIdentity: { dev: string; ino: string };
}

interface GuardOptions {
    observations: AsyncIterable<Observation>;
    limitPercent: number;
    nowMs(): number;
    readQuota(): Promise<Quota>;
    saveSnapshot(): Promise<string>;
    setQuota(quotaUs: number, expected: Quota, snapshotId: string, expiresAtMs: number): Promise<void>;
    restore(snapshotId: string): Promise<void>;
    log(event: Record<string, unknown>): void;
}

function middleLatency(samples: LatencySample[]) {
    return samples.map(sample => sample.elapsedMs).sort((a, b) => a - b)[1];
}

export async function guardForegroundCpu(options: GuardOptions) {
    const policy = foregroundCpuPolicy;
    let recent: LatencySample[] = [];
    let newestSampleAt = -Infinity;
    let active: { snapshotId: string; atMs: number; baselineMs: number } | undefined;
    let nextEligibleAt = 0;

    async function restore(reason: string) {
        if (!active) return;
        const { snapshotId } = active;
        active = undefined;
        try {
            await options.restore(snapshotId);
            options.log({ event: "restored", snapshotId, reason });
        } catch (error) {
            throw new Error(`Recovery failed for snapshot ${snapshotId}: ${String(error)}`, { cause: error });
        }
    }

    try {
        for await (const observation of options.observations) {
            const { nowMs, samples, cpuPressure, backgroundCpu } = observation;
            const limitedSince = active?.atMs;
            const currentSamples = limitedSince === undefined ? samples : samples.filter(sample => sample.atMs >= limitedSince);
            newestSampleAt = currentSamples.at(-1)?.atMs ?? newestSampleAt;
            recent = recentLatencySamples(recent, currentSamples, nowMs);
            const latest = recent;
            const enoughSamples = latest.length === 3 && latest[2].atMs - latest[0].atMs >= policy.minSampleSpanMs;

            if (active) {
                const reason = nowMs - newestSampleAt >= policy.sampleAgeMs ? "latency_signal_expired"
                    : enoughSamples && latest.every(sample => sample.elapsedMs <= policy.recoveredMs) ? "foreground_recovered"
                        : enoughSamples && middleLatency(latest) > active.baselineMs * (1 - policy.minImprovement) ? "no_clear_improvement"
                            : nowMs - active.atMs >= policy.maxLimitMs ? "limit_window_ended" : undefined;
                if (reason) {
                    await restore(reason);
                    recent = [];
                    nextEligibleAt = nowMs + policy.cooldownMs;
                }
                continue;
            }

            if (nowMs < nextEligibleAt || !hasSustainedLatency(latest, ms => ms >= policy.slowMs) ||
                cpuPressure < policy.minCpuPressure || backgroundCpu <= options.limitPercent) continue;

            const before = await options.readQuota();
            const quotaUs = Math.floor(before.periodUs * options.limitPercent / 100);
            if (!Number.isSafeInteger(quotaUs) || quotaUs < 1000) {
                throw new Error("Requested limit does not reach the kernel minimum at the current CPU period");
            }
            if (before.quotaUs > 0 && before.quotaUs <= quotaUs) continue;

            const snapshotId = await options.saveSnapshot();
            active = { snapshotId, atMs: nowMs, baselineMs: middleLatency(latest) };
            options.log({ event: "applying", snapshotId, previousQuotaUs: before.quotaUs, quotaUs, cpuPressure, backgroundCpu });
            await options.setQuota(quotaUs, before, snapshotId, latest[0].atMs + policy.sampleAgeMs);
            active.atMs = options.nowMs();
            options.log({ event: "limited", snapshotId, quotaUs, periodUs: before.periodUs });
            recent = [];
        }
    } catch (error) {
        try {
            await restore("guard_failed");
        } catch (recoveryError) {
            throw new Error(`${String(error)}; ${String(recoveryError)}`, { cause: error });
        }
        throw error;
    }
    await restore("guard_stopped");
}
