import { createInterface } from "node:readline";
import { dispatchForegroundLatency } from "../src/agents/supervisor.js";
import { createForegroundLatencyMonitor } from "../src/core/foregroundLatencyMonitor.js";
import { foregroundCpuPolicy } from "../src/core/foregroundCpuGuard.js";

async function main() {
    const log = (event: string, details: Record<string, unknown> = {}) => console.log(JSON.stringify({ event, ...details }));
    let diagnosis: Promise<void> | undefined;
    const observe = createForegroundLatencyMonitor(latencyMs => {
        log("foreground_degraded", { latencyMs });
        if (diagnosis) {
            log("diagnosis_skipped", { reason: "diagnosis_in_progress" });
            return;
        }
        diagnosis = Promise.resolve().then(async () => {
            log("agent_dispatch", { supervisor: "Supervisor", agent: "CPU Agent" });
            const result = await dispatchForegroundLatency(latencyMs);
            log("diagnosis_completed", { result });
        }).catch((error: unknown) => {
            log("diagnosis_failed", { error: error instanceof Error ? error.message : String(error) });
        }).finally(() => { diagnosis = undefined; });
    });

    const { slowMs, recoveredMs, sampleAgeMs, minSampleSpanMs } = foregroundCpuPolicy;
    log("watching", { slowMs, recoveredMs, sampleAgeMs, minSampleSpanMs });
    const input = createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false });
    input.on("line", line => {
        const text = line.trim();
        const elapsedMs = Number(text);
        if (!text || !Number.isFinite(elapsedMs) || elapsedMs < 0) {
            console.error("Expected one non-negative foreground latency in milliseconds per line");
            return;
        }
        observe({ elapsedMs, atMs: performance.now() });
    });
    await new Promise<void>((resolve, reject) => {
        input.once("close", resolve);
        input.once("error", reject);
    });
    await diagnosis;
}

main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
});
