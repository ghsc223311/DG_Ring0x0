import assert from "node:assert/strict";
import { test } from "node:test";
import { createForegroundLatencyMonitor } from "../src/core/foregroundLatencyMonitor.js";

test("dispatches once for sustained latency and re-arms after sustained recovery", () => {
    const events: number[][] = [];
    const observe = createForegroundLatencyMonitor(samples => events.push(samples));
    [80, 350, 100, 200, 230, 250, 260, 270].forEach((elapsedMs, i) => observe({ elapsedMs, atMs: i * 1000 }));
    assert.deepEqual(events, [[200, 230, 250]]);

    [120, 100, 90, 280, 290, 300].forEach((elapsedMs, i) => observe({ elapsedMs, atMs: (i + 8) * 1000 }));
    assert.deepEqual(events, [[200, 230, 250], [280, 290, 300]]);
});

test("ignores bursts and expired samples, and starts a new episode after a telemetry gap", () => {
    const events: number[][] = [];
    const observe = createForegroundLatencyMonitor(samples => events.push(samples));
    for (const atMs of [0, 100, 200, 5200, 6200]) observe({ elapsedMs: 230, atMs });
    assert.deepEqual(events, []);
    observe({ elapsedMs: 240, atMs: 7200 });
    assert.deepEqual(events, [[230, 230, 240]]);
    for (const atMs of [12200, 13200, 14200]) observe({ elapsedMs: 260, atMs });
    assert.deepEqual(events, [[230, 230, 240], [260, 260, 260]]);
});
