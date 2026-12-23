import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, appendFileSync, readFileSync, accessSync, constants } from "node:fs";
import { isAbsolute } from "node:path";
import { release, cpus } from "node:os";
import { createHash } from "node:crypto";
import { audit } from "./audit-decision.mjs";
import { acquireCpuOperationLock } from "../scripts/cpu-operation-lock.ts";
import { runDefaultTrial, runSchedExtTrial } from "../src/core/schedExtLifecycle.ts";
import { diagnose } from "../cmd/runtime/team.ts";
import { sequence, verify, parseChoice } from "./decision-policy.mjs";
import { summarize } from "./decision-report.mjs";

const [binary, expectedScheduler, count = "6", extra] = process.argv.slice(2);
const rounds = Number(count);
if (!binary || !isAbsolute(binary) || !expectedScheduler || extra !== undefined ||
    !Number.isInteger(rounds) || rounds < 3 || rounds > 30 || rounds % 3)
    throw Error("Usage: ./decision.sh ABSOLUTE_SCX_BINARY OPS_NAME [rounds: 3,6,...30]");
accessSync(binary, constants.X_OK);
const lock = await acquireCpuOperationLock();
mkdirSync(".dg-runtime", { recursive: true });
const dir = mkdtempSync(".dg-runtime/decision-");
console.log("Reports:", dir);
function record(event, data) {
    appendFileSync(dir + "/events.jsonl", JSON.stringify({ time: new Date(), event, ...data }) + "\n");
}
const controller = new AbortController();
const { signal } = controller;
for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(name, () => controller.abort());
function readStatus() {
    const read = key => readFileSync("/sys/kernel/sched_ext/" + key, "utf8").trim();
    const enableSeq = read("enable_seq");
    const state = read("state");
    const scheduler = state === "enabled" ? read("root/ops") : null;
    const switchAll = state === "enabled" && read("switch_all") === "1";
    if (enableSeq !== read("enable_seq")) throw Error("Concurrent scheduler change");
    return { state, scheduler, switchAll, enableSeq };
}

function launch(file, args, output) {
    const start = performance.now();
    const child = spawn(file, args, { stdio: ["ignore", output ? "pipe" : "ignore", "inherit"] });
    let error, end;
    const drained = output ? new Promise(resolve => {
        child.stdout.setEncoding("utf8").on("data", output).once("end", resolve);
    }) : undefined;
    child.on("error", err => { error = err; if (!child.pid) end = performance.now(); });
    child.on("exit", () => { end = performance.now(); });
    return {
        drained, get error() { return error; }, get exited() { return end !== undefined; },
        get elapsedMs() { return (end ?? performance.now()) - start; },
        get exitCode() { return child.exitCode; }, get signalCode() { return child.signalCode; },
        stop(sig) { child.kill(sig); }
    };
}

async function measure(scenario, phase, round, arm, mode) {
    signal.throwIfAborted();
    const before = readStatus();
    if (before.state !== "disabled") throw Error("Baseline unavailable");
    const start = performance.now();
    let text = "", child, active = null, elapsedMs;
    const options = {
        signal, durationMs: 30000, readStatus,
        startWorkload: () => child = launch(process.execPath, ["bench/workload.mjs", scenario], s => text += s)
    };
    if (mode === "sched_ext") {
        const result = await runSchedExtTrial({ ...options, expectedScheduler,
            start: () => launch(binary, []), requireSwitchAll: true });
        if (!result.success || !result.restored) throw Error(JSON.stringify(result));
        elapsedMs = result.workload.elapsedMs;
        active = result.active;
    } else if (mode === "default") elapsedMs = await runDefaultTrial(options);
    else throw Error("Unapproved scheduler");
    await child.drained;
    const after = readStatus();
    if (after.state !== "disabled" || BigInt(after.enableSeq) !== BigInt(before.enableSeq) + BigInt(!!active))
        throw Error("Unverified restoration");
    const data = JSON.parse(text);
    if (data.scenario !== scenario) throw Error("Incorrect scenario");
    const row = { ...data, phase, round, arm, mode, elapsedMs, cycleMs: performance.now() - start,
        before, active, after };
    verify(row, row);
    record("sample", row);
    return row;
}

async function evaluate(scenario, index) {
    const start = performance.now();
    const probes = [];
    for (const mode of ["default", "sched_ext", "sched_ext", "default"]) {
        const row = await measure(scenario, "probe", probes.length + 1, mode, mode);
        if (probes.length) verify(probes[0], row);
        probes.push(row);
    }
    const probeMs = performance.now() - start;
    const observations = JSON.stringify(probes.map(({ mode, elapsedMs, workMs, cpuMs, samples, timerP99Ms }) =>
        ({ mode, elapsedMs, workMs, meanBusyCores: cpuMs / workMs, timerSamples: samples, timerP99Ms })));
    const instructions = " 本次最後僅推薦一個調度器供受控試驗。根據匿名試跑判斷負載類型。有計時器時優先降低 P99，否則降低 elapsedMs。比較兩組重複樣本，中位數接近時考慮不確定性。不要以事後主機讀數取代試跑。簡述依據，最後單獨一行嚴格輸出 CHOICE=default 或 CHOICE=sched_ext，不用 Markdown。";
    console.log(scenario, "diagnosing", observations);
    const modelStart = performance.now();
    const reply = await diagnose("請四個專家評估匿名工作負載，根據試跑數據推薦調度器。時間單位 ms，timer 為 2 ms 等待。"+observations,
        (event, data) => record(event, { scenario, ...data }), undefined, { observations, instructions });
    const modelMs = performance.now() - modelStart;
    signal.throwIfAborted();
    let mode = parseChoice(reply);
    record("choice", { scenario, mode, probeMs, modelMs, summary: reply.summary });
    console.log(scenario, "choice", mode, "modelMs", modelMs);
    for (let round = 1; round <= rounds; round++) {
        const trials = {};
        for (const arm of sequence(round-1, index)) {
            const selected = arm === "agent" ? mode : arm === "fixed" ? "sched_ext" : "default";
            trials[arm] = await measure(scenario, "score", round, arm, selected);
            verify(probes[0], trials[arm]);
        }
        const comparison = verify(trials.default, trials.agent);
        record("verification", { scenario, round, mode, ...comparison });
        console.log(scenario, round, mode, comparison);
        if (mode === "sched_ext" && comparison.regression) {
            record("fallback", { scenario, round, ...comparison });
            mode = "default";
        }
    }
}

try {
    const hash = file => createHash("sha256").update(readFileSync(file)).digest("hex");
    record("environment", { kernel: release(), cores: cpus().length, node: process.version, scheduler: expectedScheduler,
        binary, binaryHash: hash(binary), workloadHash: hash("bench/workload.mjs"), rounds, initial: readStatus() });
    for (const [i, scenario] of ["cpu", "wakeup", "mixed"].entries()) await evaluate(scenario, i);
    record("completed", { final: readStatus() });
    summarize(dir);
    audit(dir);
} catch (error) {
    record("failure", { error: String(error), final: readStatus() });
    throw error;
} finally { lock.close(); }
