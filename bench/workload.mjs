import { Worker, workerData, isMainThread, parentPort } from "node:worker_threads";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";

const scenario = process.argv[2];
if (isMainThread) {
    const count = { cpu: 12, wakeup: 8, mixed: 12 }[scenario];
    if (!Number.isInteger(count)) throw new Error("Expected cpu, wakeup or mixed");
    const gate = new Int32Array(new SharedArrayBuffer(4));
    const workers = Array.from({ length: count }, (_, i) => new Worker(new URL(import.meta.url), {
        workerData: { gate, interactive: scenario === "wakeup" || (scenario === "mixed" && i < 2) }
    }));
    const completed = workers.map(async worker => {
        const [code] = await once(worker, "exit");
        if (code !== 0) throw new Error("worker failed");
    });
    await Promise.all(workers.map(worker => once(worker, "message")));
    const results = workers.map(worker => once(worker, "message").then(([value]) => value));
    const start = performance.now();
    const initial = process.cpuUsage();
    Atomics.store(gate, 0, 1);
    Atomics.notify(gate, 0);
    const reports = await Promise.all(results);
    await Promise.all(completed);
    const cpu = process.cpuUsage(initial);
    const delays = reports.flatMap(r => r.delays).sort((a, b) => a - b);
    const percentile = p => delays.length ? delays[Math.ceil(p * delays.length) - 1] : null;
    console.log(JSON.stringify({
        scenario, workers: count, cpuMs: (cpu.user + cpu.system) / 1000, workMs: performance.now() - start,
        samples: delays.length, timerP50Ms: percentile(.5), timerP99Ms: percentile(.99),
        checksum: reports.reduce((sum, report) => sum + report.value, 0)
    }));
} else {
    const { gate, interactive } = workerData;
    parentPort.postMessage("ready");
    Atomics.wait(gate, 0, 0);
    let value = 1;
    const delays = [];
    for (let batch = 0; batch < 300; batch++) {
        if (interactive) {
            const start = performance.now();
            await sleep(2);
            delays.push(performance.now() - start);
        }
        const iterations = interactive ? 20000 : 700000;
        for (let i = 0; i < iterations; i++) value = Math.imul(value, 1664525) + 1013904223 | 0;
    }
    parentPort.postMessage({ value, delays });
}
