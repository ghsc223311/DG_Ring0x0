import "../../src/core/requireRoot.js";
import { createAuto } from "./auto.js";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { diagnose } from "./team.js";
import { createForegroundLatencyMonitor } from "../../src/core/foregroundLatencyMonitor.js";
import { createSampler } from "./metrics.js";

const { values } = parseArgs({ options: {
    auto: { type: "boolean" }, task: { type: "string" }, ebpf: { type: "boolean" },
    port: { type: "string", default: "8788" },
    stdin: { type: "boolean" }, diagnose: { type: "boolean" }
} });
const port = Number(values.port);
if (!Number.isInteger(port) || port < 0 || port > 65535 || !values.port?.trim()) {
    throw new Error("Expected --port 0..65535");
}
if (values.diagnose && !values.stdin) throw new Error("--diagnose requires --stdin");
if (values.ebpf && (!values.task?.trim() || values.auto)) throw new Error("--ebpf requires a one-shot --task");

if (values.task !== undefined) {
    if (!values.task.trim() || values.stdin || values.diagnose) throw new Error("Use --task with a non-empty task only");
    const result = await diagnose(values.task, (event, data) => console.log(JSON.stringify({ event, ...data })),
        undefined, values.ebpf ? { ebpf: true } : undefined);
    console.log(JSON.stringify({ event: "diagnosis_completed", result }));
    if (result.partial) process.exitCode = 2;
} else {
    startServer().catch(error => { console.error(error); process.exitCode = 1; });
}

async function startServer() {
    const sample = createSampler();
    let latest = await sample();
    let healthy = true;
    let sampling = false;
    let pending: Promise<void> | undefined;
    let lastLatencyMs: number | null = null;
    const events: Record<string, unknown>[] = [];
    function record(event: string, details: Record<string, unknown> = {}) {
        const entry = { at: new Date().toISOString(), event, ...details };
        events.push(entry);
        if (events.length > 32) events.shift();
        console.log(JSON.stringify(entry));
    }

    const observe = createForegroundLatencyMonitor(latencyMs => {
        record("foreground_degraded", { latencyMs, metrics: latest });
        if (!values.diagnose) return;
        if (pending) return record("diagnosis_skipped", { reason: "busy" });
        record("supervisor_started");
        pending = diagnose("分析遠端 clangd 補全延遲，最近三筆毫秒值為 " + latencyMs.join(", "), record)
            .then(result => record("diagnosis_completed", { result, metrics: latest }))
            .catch(() => record("diagnosis_failed"))
            .finally(() => { pending = undefined; });
    });

    // Preserve the original monitoring-only switch unless automatic routing is explicitly enabled.
    const automatic = process.env.DG_AUTO ?? process.env.DG_AUTO_SCX;
    const auto = values.auto && automatic !== "0" ? await createAuto(record) : undefined;
    const server = createServer((req, res) => {
        const send = (code: number, body: unknown) => {
            res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
            res.end(JSON.stringify(body));
        };
        if (req.method !== "GET") return send(405, { error: "GET only" });
        if (req.url === "/api/health") return send(healthy ? 200 : 503, { healthy, lastSample: latest.at });
        if (req.url === "/api/status") {
            const state = auto?.state() ?? null;
            const diagnosing = Boolean(pending) || state?.phase === "diagnosing" || state?.phase === "deciding";
            return send(200, { healthy, latest, lastLatencyMs, auto: state, diagnosing, events });
        }
        send(404, { error: "unknown endpoint" });
    });

    server.listen(port, "127.0.0.1", () => {
        const addr = server.address();
        if (!addr || typeof addr === "string") throw new Error("No TCP listener");
        record("listening", { port: addr.port });
        const timer = setInterval(async () => {
            if (sampling) return;
            sampling = true;
            try {
                latest = await sample();
                auto?.observe(latest);
                if (!healthy) record("sampling_recovered");
                healthy = true;
            } catch {
                auto?.failed();
                if (healthy) record("sampling_failed");
                healthy = false;
            } finally {
                sampling = false;
            }
        }, 1000);

        const input = values.stdin ? createInterface({ input: process.stdin, terminal: false }) : undefined;
        input?.on("line", line => {
            const elapsedMs = Number(line);
            if (!line.trim() || !Number.isFinite(elapsedMs) || elapsedMs < 0) {
                return record("invalid_latency");
            }
            lastLatencyMs = elapsedMs;
            observe({ elapsedMs, atMs: performance.now() });
        });

        function stop() {
            auto?.stop();
            clearInterval(timer);
            input?.close();
            process.stdin.pause();
            server.close();
            setTimeout(() => process.exit(1), 10000).unref();
        }
        process.once("SIGINT", stop);
        process.once("SIGTERM", stop);
    });
}
