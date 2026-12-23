import assert from "node:assert/strict";
import test from "node:test";

import { runSchedExtTrial } from "../src/core/schedExtLifecycle.js";

const disabled = { state: "disabled", scheduler: null, enableSeq: "0" };
const running = { state: "enabled", scheduler: "test_ops", enableSeq: "1" };

function fixture() {
    let status: { state: string; scheduler: string | null; enableSeq: string } = disabled;
    const signals: string[] = [];
    let starts = 0;
    let exited = false;
    const options: Parameters<typeof runSchedExtTrial>[0] = {
        expectedScheduler: running.scheduler,
        durationMs: 1,
        startupTimeoutMs: 25,
        shutdownTimeoutMs: 10,
        pollMs: 1,
        async readStatus() { return status; },
        start() {
            starts++;
            status = running;
            return {
                get exited() { return exited; },
                error: undefined,
                stop(signal) {
                    signals.push(signal);
                    exited = true;
                    status = { ...disabled, enableSeq: "1" };
                }
            };
        }
    };
    return {
        options, signals,
        get starts() { return starts; },
        setStatus(next: typeof status) { status = next; }
    };
}

test("verifies activation and returns to disabled", async () => {
    const trial = fixture();
    const result = await runSchedExtTrial(trial.options);
    assert.equal(result.success, true);
    assert.deepEqual(result.active, running);
    assert.equal(result.after?.state, "disabled");
    assert.deepEqual(trial.signals, ["SIGINT"]);
});

test("does not start or signal anything when a scheduler is already active", async () => {
    const trial = fixture();
    trial.setStatus(running);
    await assert.rejects(runSchedExtTrial(trial.options), /disabled sched_ext baseline/);
    assert.equal(trial.starts, 0);
    assert.deepEqual(trial.signals, []);
});

test("wrong scheduler identity fails the trial and stops the owned process", async () => {
    const trial = fixture();
    const result = await runSchedExtTrial({
        ...trial.options,
        expectedScheduler: "other_ops",
        startWorkload() { assert.fail("workload must not start before scheduler verification"); }
    });
    assert.equal(result.success, false);
    assert.equal(result.restored, true);
    assert.match(String(result.executionError), /Unexpected scheduler/);
    assert.deepEqual(trial.signals, ["SIGINT"]);
});

test("interruption still stops the owned process and verifies recovery", async () => {
    const trial = fixture();
    const controller = new AbortController();
    const result = await runSchedExtTrial({
        ...trial.options,
        signal: controller.signal,
        start() {
            const child = trial.options.start();
            controller.abort(new Error("interrupted"));
            return child;
        }
    });
    assert.equal(result.success, false);
    assert.equal(result.restored, true);
    assert.deepEqual(trial.signals, ["SIGINT"]);
});

test("activation timeout cleans up and an unconfirmed recovery is reported", async () => {
    const trial = fixture();
    const result = await runSchedExtTrial({
        ...trial.options,
        startupTimeoutMs: 2,
        shutdownTimeoutMs: 2,
        start() {
            let exited = false;
            trial.setStatus({ ...disabled, state: "enabling" });
            return {
                get exited() { return exited; },
                error: undefined,
                stop(signal) {
                    trial.signals.push(signal);
                    exited = signal === "SIGKILL";
                }
            };
        }
    });
    assert.equal(result.success, false);
    assert.equal(result.restored, false);
    assert.match(String(result.executionError), /Timed out/);
    assert.match(String(result.recoveryError), /Could not verify restoration/);
    assert.deepEqual(trial.signals, ["SIGINT", "SIGKILL"]);
});

test("interruption during the final active status read does not report success", async () => {
    const trial = fixture();
    const controller = new AbortController();
    let reads = 0;
    const result = await runSchedExtTrial({
        ...trial.options,
        signal: controller.signal,
        async readStatus() {
            if (++reads === 3) controller.abort(new Error("interrupted during status read"));
            return trial.options.readStatus();
        }
    });
    assert.equal(result.success, false);
    assert.equal(result.restored, true);
    assert.match(String(result.executionError), /interrupted during status read/);
});

test("workload starts only under the verified scheduler and reports its exit and time", async () => {
    const trial = fixture();
    const result = await runSchedExtTrial({
        ...trial.options,
        durationMs: 100,
        startWorkload() {
            assert.equal(trial.starts, 1);
            return {
                exited: true, error: undefined, exitCode: 0, signalCode: null, elapsedMs: 4.2,
                stop() { assert.fail("completed workload must not be signalled"); }
            };
        }
    });
    assert.equal(result.success, true);
    assert.equal(result.restored, true);
    assert.deepEqual(result.workload, { elapsedMs: 4.2, exitCode: 0, signal: null });
});

test("a failed workload preserves the exit code and still restores sched_ext", async () => {
    const trial = fixture();
    const result = await runSchedExtTrial({
        ...trial.options,
        durationMs: 100,
        startWorkload: () => ({
            exited: true, error: undefined, exitCode: 7, signalCode: null, elapsedMs: 4,
            stop() { assert.fail("completed workload must not be signalled"); }
        })
    });
    assert.equal(result.success, false);
    assert.equal(result.restored, true);
    assert.equal(result.workload?.exitCode, 7);
    assert.match(String(result.executionError), /Workload failed/);
});

test("full-switch benchmark rejects partial scheduling without starting the workload", async () => {
    const trial = fixture();
    const result = await runSchedExtTrial({
        ...trial.options,
        requireSwitchAll: true,
        startWorkload() { assert.fail("partial mode cannot produce a full-switch sample"); }
    });
    assert.equal(result.success, false);
    assert.equal(result.restored, true);
    assert.match(String(result.executionError), /switch_all=1/);
});

test("workload timeout stops the workload before restoring the scheduler", async () => {
    const trial = fixture();
    let exited = false;
    const result = await runSchedExtTrial({
        ...trial.options,
        startWorkload: () => ({
            get exited() { return exited; },
            error: undefined, exitCode: null, signalCode: null, elapsedMs: 1,
            stop(signal) {
                assert.equal(signal, "SIGKILL");
                assert.deepEqual(trial.signals, []);
                exited = true;
            }
        })
    });
    assert.equal(result.success, false);
    assert.equal(result.restored, true);
    assert.match(String(result.executionError), /Workload exceeded/);
    assert.deepEqual(trial.signals, ["SIGINT"]);
});
