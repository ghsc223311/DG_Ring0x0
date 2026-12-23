import assert from "node:assert/strict";
import test from "node:test";

import { guardForegroundCpu } from "../src/core/foregroundCpuGuard.js";

const groupIdentity = { dev: "1", ino: "2" };

function observation(nowMs: number, readings: number[], cpuPressure = 8, backgroundCpu = 180, spacingMs = 500) {
    const samples = readings.map((elapsedMs, index) => ({ atMs: nowMs - (readings.length - 1 - index) * spacingMs, elapsedMs }));
    return { nowMs, samples, cpuPressure, backgroundCpu };
}

function fixture(...steps: ReturnType<typeof observation>[]) {
    const changes: string[] = [];
    const events: object[] = [];
    let nowMs = 0;
    const options: Parameters<typeof guardForegroundCpu>[0] = {
        observations: (async function* () {
            for (const step of steps) {
                nowMs = step.nowMs;
                yield step;
            }
        })(),
        nowMs: () => nowMs,
        limitPercent: 100,
        async readQuota() { return { quotaUs: -1, periodUs: 100000, groupIdentity }; },
        async saveSnapshot() { changes.push("snapshot"); return "test-snapshot"; },
        async setQuota(quotaUs, expected, snapshotId) {
            assert.deepEqual(expected, { quotaUs: -1, periodUs: 100000, groupIdentity });
            assert.equal(snapshotId, "test-snapshot");
            changes.push(`set:${quotaUs}`);
        },
        async restore(snapshotId) { changes.push(`restore:${snapshotId}`); },
        log(event) { events.push(event); }
    };
    return { options, changes, events };
}

test("healthy foreground, low CPU pressure and a non-busy group all leave the quota unchanged", async () => {
    for (const step of [
        observation(0, [80, 90, 99]),
        observation(0, [220, 230, 240, 80, 90]),
        observation(0, [220, 230, 240], 8, 180, 0),
        observation(0, [220, 230, 240], 2),
        observation(0, [220, 230, 240], 8, 99)
    ]) {
        const trial = fixture(step);
        await guardForegroundCpu(trial.options);
        assert.deepEqual(trial.changes, []);
    }
});

test("a slow foreground with CPU contention limits the group and restores after recovery", async () => {
    const trial = fixture(observation(0, [220, 230, 240]), observation(1000, []), observation(2000, [90, 100, 110]));
    await guardForegroundCpu(trial.options);
    assert.deepEqual(trial.changes, ["snapshot", "set:100000", "restore:test-snapshot"]);
    assert.deepEqual(trial.events.at(-1), { event: "restored", snapshotId: "test-snapshot", reason: "foreground_recovered" });
});

test("stale telemetry expires the quota, and cooldown prevents immediate reapplication", async () => {
    const trial = fixture(observation(0, [220, 230, 240]), observation(5000, []), observation(6000, [250, 250, 250]));
    await guardForegroundCpu(trial.options);
    assert.deepEqual(trial.changes, ["snapshot", "set:100000", "restore:test-snapshot"]);
    assert.deepEqual(trial.events.at(-1), { event: "restored", snapshotId: "test-snapshot", reason: "latency_signal_expired" });
});

test("the temporary quota expires even if the foreground does not recover", async () => {
    const trial = fixture(observation(0, [220, 230, 240]), observation(15000, [240]));
    await guardForegroundCpu(trial.options);
    assert.deepEqual(trial.events.at(-1), { event: "restored", snapshotId: "test-snapshot", reason: "limit_window_ended" });
});

test("a quota with no clear foreground improvement is removed early", async () => {
    const trial = fixture(observation(0, [220, 230, 240]), observation(1000, [215, 221, 225]));
    await guardForegroundCpu(trial.options);
    assert.deepEqual(trial.events.at(-1), { event: "restored", snapshotId: "test-snapshot", reason: "no_clear_improvement" });
});

test("pre-application readings cannot give false evidence of recovery", async () => {
    const trial = fixture(observation(0, [220, 230, 240]), observation(1000, [80, 85, 90]));
    trial.options.nowMs = () => 200;
    await guardForegroundCpu(trial.options);
    assert.deepEqual(trial.events.at(-1), { event: "restored", snapshotId: "test-snapshot", reason: "guard_stopped" });
});

test("an existing stricter quota is never increased", async () => {
    const trial = fixture(observation(0, [220, 230, 240]));
    trial.options.readQuota = async () => ({ quotaUs: 30000, periodUs: 100000, groupIdentity });
    await guardForegroundCpu(trial.options);
    assert.deepEqual(trial.changes, []);
});

test("ending the observer restores the original quota", async () => {
    const trial = fixture(observation(0, [220, 230, 240]));
    await guardForegroundCpu(trial.options);
    assert.deepEqual(trial.events.at(-1), { event: "restored", snapshotId: "test-snapshot", reason: "guard_stopped" });
});

test("a failed quota write attempts recovery and reports a recovery failure with the snapshot ID", async () => {
    const trial = fixture(observation(0, [220, 230, 240]));
    trial.options.setQuota = async () => { throw new Error("write failed"); };
    trial.options.restore = async () => { throw new Error("restore blocked"); };
    await assert.rejects(guardForegroundCpu(trial.options), /write failed.*test-snapshot.*restore blocked/);
});
