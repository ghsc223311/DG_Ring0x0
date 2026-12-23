import { foregroundCpuPolicy, hasSustainedLatency, recentLatencySamples, type LatencySample } from "./foregroundCpuGuard.js";

export function createForegroundLatencyMonitor(onDegraded: (latencyMs: number[]) => void) {
    const { slowMs, recoveredMs, sampleAgeMs } = foregroundCpuPolicy;
    let recent: LatencySample[] = [];
    let degraded = false;

    return (sample: LatencySample) => {
        const previous = recent.at(-1);
        if (previous && sample.atMs - previous.atMs >= sampleAgeMs) degraded = false;
        recent = recentLatencySamples(recent, [sample], sample.atMs);

        if (degraded) {
            if (hasSustainedLatency(recent, ms => ms <= recoveredMs)) degraded = false;
        } else if (hasSustainedLatency(recent, ms => ms >= slowMs)) {
            degraded = true;
            onDegraded(recent.map(({ elapsedMs }) => elapsedMs));
        }
    };
}
