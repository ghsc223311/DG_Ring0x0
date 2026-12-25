import { evaluateWindow, matches, planFor, stableTargets, type Pressure, type Profile } from "./pressure.js";
import { setTimeout as wait } from "node:timers/promises";
import { metricFor, summarize, type Score, type Task } from "./workload.js";
import { spawn, execFileSync } from "node:child_process";
import { existsSync, readFileSync, accessSync, constants, statSync } from "node:fs";
import { cpus, homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { acquireCpuOperationLock } from "../../scripts/cpu-operation-lock.js";
import { runSchedExtTrial } from "../../src/core/schedExtLifecycle.js";
import { diagnose } from "./team.js";
import type { createSampler } from "./metrics.js";

type Sample = Awaited<ReturnType<ReturnType<typeof createSampler>>>;
type Log = (event: string, details?: Record<string, unknown>) => void;

function discover() {
    const dirs = [join(homedir(), ".cargo/bin"), "/usr/local/bin", "/usr/bin", ...(process.env.PATH ?? "").split(":")];
    const binary = process.env.SCX_BINARY || dirs.filter(isAbsolute).map(dir => join(dir, "scx_rusty")).find(existsSync);
    if (!binary || !isAbsolute(binary) || !statSync(binary).isFile()) throw Error("Missing SCX binary");
    accessSync(binary, constants.X_OK);
    accessSync("/usr/bin/timeout", constants.X_OK);
    const version = execFileSync(binary, ["--version"], { encoding: "utf8", timeout: 3000 }).trim();
    const match = /^scx_rusty: (\d+\.\d+\.\d+) ([\w-]+)$/.exec(version);
    if (!match) throw Error("Unsupported scx_rusty version");
    const help = execFileSync(binary, ["--help"], { encoding: "utf8", timeout: 3000 });
    return { binary, allowTuning: help.includes("--slice-us-overutil"), ops: "rusty_" + match[1] + "_" + match[2].replaceAll("-", "_") };
}

function status() {
    const read = (key: string) => readFileSync("/sys/kernel/sched_ext/" + key, "utf8").trim();
    const enableSeq = read("enable_seq");
    const state = read("state");
    const scheduler = state === "enabled" ? read("root/ops") : null;
    const switchAll = state === "enabled" && read("switch_all") === "1";
    if (read("enable_seq") !== enableSeq) throw Error("Scheduler changed");
    return { state, scheduler, enableSeq, switchAll };
}

function launch(binary: string, profile: Profile) {
    const args = profile === "throughput" ? ["--slice-us-overutil", "5000"] : [];
    // Bound scheduler lifetime even if the runtime itself is killed.
    const child = spawn("/usr/bin/timeout", ["--signal=INT", "--kill-after=2", "72", binary, ...args],
        { stdio: ["ignore", "ignore", "inherit"], env: { PATH: "/usr/bin:/bin" } });
    let error: Error | undefined;
    child.on("error", err => { error = err; });
    return {
        get exited() { return child.exitCode !== null || child.signalCode !== null || !child.pid; },
        get error() { return error; },
        stop(sig: "SIGINT" | "SIGKILL") { child.kill(sig); }
    };
}

export function createAuto(log: Log) {
    let config: ReturnType<typeof discover>;
    try {
        status();
        config = discover();
    } catch (e) {
        log("auto_unavailable", { reason: String(e) });
        return;
    }
    const delay = monitorEventLoopDelay({ resolution: 10 });
    delay.enable();
    return createController(log, config, {
        status, launch, diagnose, lock: acquireCpuOperationLock, delay, cores: cpus().length
    });
}

type ControllerServices = {
    status: typeof status;
    launch: typeof launch;
    diagnose: typeof diagnose;
    lock: () => Promise<{ close(): void }>;
    delay: Pick<ReturnType<typeof monitorEventLoopDelay>, "count" | "percentile" | "reset" | "disable">;
    cores: number;
};

// Keep the kernel and model at the boundary so the trial loop can run without privileges in tests.
export function createController(log: Log, config: ReturnType<typeof discover>, services: ControllerServices) {
    const { status, launch, diagnose, delay, cores } = services;
    let phase = "watching";
    let stopped = false;
    let cooldown = 0;
    let generation = 0;
    let nextHot = 0;
    let scope: Pressure = { kind: "normal", ids: [] };
    let targets: Pressure = { kind: "normal", ids: [] };
    let lastOutcome: string | undefined;
    let lastDiagnosis: string | undefined;
    let activeProfile: Profile | undefined;
    let votes: boolean[] = [];
    const window: { busy: number; runnable: number; ioWait: number }[] = [];
    let low = 0;
    let last = 0;
    let seq = "";
    let trial: AbortController | undefined;
    let pending: { model: AbortController; selected: Pressure } | undefined;

    let baseline = 0;
    let latency: number[] = [];
    let fault = false;
    let rows: Task[][] = [];

    let workBase: Score | null = null;
    let lastResult: Record<string, unknown> | undefined;
    let skipTransition = false;
    const average = () => latency.reduce((a,b) => a+b, 0) / latency.length;
    log("auto_ready", { ...config, cores });

    function cancel(reason: string) {
        if (trial && !trial.signal.aborted) {
            log("auto_release", { reason });
            trial.abort(new Error(reason));
        }
    }

    function resetPressure() {
        pending?.model.abort(new Error("workload_changed"));
        generation++;
        window.length = 0;
    }

    function clearSamples() {
        rows = [];
        latency = [];
        skipTransition = true;
    }

    async function runProfile(profile: Profile, expectedSeq: string, metric: ReturnType<typeof metricFor>): Promise<string> {
        const before = status();
        if (stopped || before.state !== "disabled" || before.enableSeq !== expectedSeq ||
            performance.now() - last > 2000 || stableTargets(targets, rows).length !== targets.ids.length) return "stale";
        workBase = summarize(rows, targets.ids);
        if (!workBase || metricFor(workBase) !== metric || latency.length < 5) return "stale";
        baseline = average();
        votes = [];
        phase = "starting";
        activeProfile = profile;
        trial = new AbortController();
        try {
            const result = await runSchedExtTrial({
                expectedScheduler: config.ops, signal: trial.signal, durationMs: 60000,
                requireSwitchAll: true,
                start: () => {
                    const current = status();
                    if (current.state !== "disabled" || current.enableSeq !== expectedSeq)
                        throw Error("Scheduler changed before activation");
                    return launch(config.binary, profile);
                },
                readStatus: async () => {
                    const current = status();
                    // A stalled sampler never calls observe(). Keep the independent kernel poll live.
                    if (phase !== "starting" && performance.now() - last > 2500) cancel("sampling_gap");
                    if (phase === "starting" && current.scheduler === config.ops && current.switchAll &&
                        current.enableSeq === String(BigInt(expectedSeq) + 1n)) {
                        phase = "verifying";
                        clearSamples();
                        low = 0;
                        log("auto_active", { ...current, profile, baseline, targets, workBase });
                    }
                    return current;
                }
            });
            fault = !result.restored;
            const reason = trial.signal.aborted ? trial.signal.reason.message : undefined;
            const released = reason && result.restored && result.active &&
                (result.executionError === "The operation was aborted" || result.executionError === reason);
            const outcome = fault ? "recovery_failed" : released ? reason :
                result.success ? "time_limit" : "trial_failed";
            log("auto_finished", {
                profile, outcome, restored: result.restored, before: result.before,
                active: result.active, after: result.after,
                executionError: released ? undefined : result.executionError,
                recoveryError: result.recoveryError
            });
            return outcome;
        } finally {
            trial = undefined;
            activeProfile = undefined;
        }
    }

    function verify(sample: Sample) {
        if (phase === "starting" || trial?.signal.aborted) return;
        if (!matches(targets, sample.processes)) return cancel("workload_changed");
        const subsided = targets.kind === "pinned" ? sample.workload.kind !== "pinned" ||
            sample.workload.pinnedCpu !== targets.pinnedCpu :
            (sample.cpu?.busyPct ?? 0) < 70 || sample.runnable <= cores;
        low = subsided ? low + 1 : 0;
        if (low >= 3) return cancel("load_subsided");
        if (rows.length < 5 || !workBase) return;
        const work = summarize(rows, targets.ids);
        if (!work) return cancel("workload_changed");
        const current = average();
        const score = evaluateWindow(workBase, work, current / baseline, votes, phase === "holding");
        lastResult = { profile: activeProfile, targets: targets.ids, workBase, work, ...score, baseline, current };
        if (score.verdict === "performance_regression" || score.verdict === "measurement_unavailable") {
            log("auto_verified", lastResult);
            return cancel(score.verdict);
        }
        if (phase === "holding") return;
        log("auto_verified", { ...lastResult, windowNumber: votes.length + 1 });
        if (score.verdict === "no_workload_gain") return cancel(score.verdict);
        if (score.verdict === "holding") {
            phase = "holding";
            log("auto_retained", lastResult);
            return;
        }
        votes.push(score.ratio >= 1.05);
        // Each vote uses five fresh samples; retained trials use a rolling safety check.
        rows = [];
        latency = [];
    }

    async function decide(epoch: number, observations: string, selected: Pressure,
        metric: ReturnType<typeof metricFor>, model: AbortController) {
        const readOnly = selected.kind === "hot";
        phase = readOnly ? "diagnosing" : "deciding";
        log("auto_trigger", { scope: selected.kind, observations });
        const options = config.allowTuning
            ? "可選 default、rusty、throughput、rusty,throughput 或 throughput,rusty。throughput 是 rusty 的過載時間片 5000 微秒，適合持續計算。可列出兩項，只有首選無明顯收益並已回復時才試第二項。"
            : "可選 default 或 rusty。";
        const instructions = readOnly ? "本次僅做進程級診斷。請在 200 字內說明熱點證據及是否存在爭用，不執行資源變更。" :
            "這是即時負載，window 為逐秒採樣，busy、ioWait 為百分比。四個專家完成後依證據選擇短時試驗，在 200 字內說明理由，證據不足則保留 default。" +
            "只有 kind=pinned 才表示已證實多個進程綁同一核心。切換影響全機，不能改變 CPU 親和性。" +
            "metric 是驗證目標，wchar_per_second 評估寫入速率，min_process_cpu_share 評估最少獲得 CPU 的進程份額。需有兩輪改善至少 5%，請考慮 previous 中上次實測。" +
            options + "最後一行嚴格寫 CHOICE=選項，勿使用 Markdown。";
        const task = readOnly ? "診斷單進程持續高 CPU。" : "判斷持續 CPU 爭用的調度策略。";
        const { signal } = model;
        pending = { model, selected };
        const expired = new Promise<never>((_, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
        const timeout = setTimeout(() => model.abort(new Error("decision_timeout")), 180000);
        let result;
        try {
            result = await Promise.race([
                diagnose(task + observations, log, undefined, { observations, instructions, signal }),
                expired
            ]);
            signal.throwIfAborted();
        } finally {
            clearTimeout(timeout);
            pending = undefined;
        }
        if (stopped) return;
        if (readOnly) {
            lastDiagnosis = result.summary;
            log("process_diagnosed", { targets: selected.ids, summary: result.summary, partial: result.partial });
            return;
        }
        const plan = planFor(result.summary, result.partial, config.allowTuning);
        log("auto_choice", { plan, partial: result.partial, summary: result.summary });
        if (!plan.length) {
            lastOutcome = result.partial ? "partial" :
                result.summary.trim().endsWith("CHOICE=default") ? "default" : "invalid_choice";
            return;
        }
        if (epoch !== generation || !selected.ids.every(id => scope.ids.includes(id))) {
            log("auto_stale", { reason: "workload_changed" });
            lastOutcome = "stale";
            return;
        }
        const lock = await services.lock();
        try {
            if (epoch !== generation || stopped) {
                lastOutcome = "stale";
                return;
            }
            targets = selected;
            let expected = seq;
            for (const profile of plan) {
                lastOutcome = await runProfile(profile, expected, metric);
                if (lastOutcome === "stale") log("auto_stale", { reason: "baseline_changed" });
                if (lastOutcome !== "no_workload_gain" || profile === plan.at(-1) || stopped) break;

                // The first SCX instance has exited. Measure the default scheduler again.
                expected = String(BigInt(expected) + 1n);
                phase = "rebaseline";
                clearSamples();
                log("auto_rebaseline", { expected, next: plan[1] });
                const deadline = performance.now() + 9000;
                while (!stopped && rows.length < 5 && performance.now() < deadline) await wait(100);
                if (stopped || rows.length < 5 || epoch !== generation) {
                    lastOutcome = "stale";
                    log("auto_stale", { reason: "fallback_baseline_unavailable" });
                    break;
                }
            }
        } finally {
            lock.close();
        }
    }

    function observe(sample: Sample) {
        const now = performance.now();
        if (stopped || fault) return;
        const p99 = delay.percentile(99) / 1e6;
        const valid = delay.count > 0 && now - last < 2500;
        delay.reset();
        last = now;
        if (!valid) {
            resetPressure();
            latency = [];
            rows = [];
            return cancel("sampling_gap");
        }
        if (skipTransition) {
            skipTransition = false;
            return;
        }
        rows.push(sample.processes);
        latency.push(p99);
        if (rows.length > 5) {
            rows.shift();
            latency.shift();
        }
        for (const task of sample.processes) {
            if (task.hot === 20) log("process_hot", { process: task });
        }
        if (trial) return verify(sample);

        const current = sample.workload;
        const ready = sample.schedExt.state === "disabled" &&
            sample.trialPlan.status === "operator_required" && sample.enableSeq !== null;
        if (phase === "rebaseline") {
            if (!ready || current.kind !== targets.kind || current.pinnedCpu !== targets.pinnedCpu ||
                !matches(targets, sample.processes)) resetPressure();
            return;
        }
        if (scope.kind !== current.kind || scope.pinnedCpu !== current.pinnedCpu || seq !== sample.enableSeq ||
            (pending && !matches(pending.selected, sample.processes))) resetPressure();
        scope = current;
        seq = sample.enableSeq ?? "";
        if (!ready || current.kind === "normal") {
            resetPressure();
            return;
        }
        const busy = sample.cpu?.busyPct ?? 0;
        window.push({ busy, runnable: sample.runnable, ioWait: sample.cpu?.ioWaitPct ?? 0 });
        if (window.length > 20) window.shift();
        const readOnly = current.kind === "hot";
        if (phase !== "watching") return;
        if (readOnly) {
            if (now < nextHot || !sample.processes.some(t => t.hot === 20)) return;
        } else if (now < cooldown || window.length < 20) return;
        const ids = stableTargets(current, rows);
        if (!ids.length || (current.kind === "pinned" && ids.length < 2)) return;
        const selected = { ...current, ids };
        const processes = sample.processes.filter(t => ids.includes(t.id)).map(t => ({
            pid: t.pid, threads: t.threads, cpuPct: t.cpuPct, writeBps: t.writeBps,
            pinnedCpu: t.pinnedCpu, hotSeconds: t.hot
        }));
        const previous = JSON.stringify(lastResult?.targets) === JSON.stringify(ids) ? lastResult : undefined;
        const base = summarize(rows, ids);
        if (!base) return;
        const metric = metricFor(base);
        const evidence = JSON.stringify({ kind: current.kind, processes, metric: readOnly ? undefined : metric, previous, window, cores,
            eventLoopP99Ms: average(), cpuUnit: "100% = 1 logical core", writeUnit: "wchar/s including /dev/null" });
        if (!readOnly) { lastResult = undefined; lastOutcome = undefined; }
        const model = new AbortController();
        void decide(generation, evidence, selected, metric, model).catch(e => {
            if (model.signal.aborted) {
                const reason = model.signal.reason.message;
                lastOutcome = reason === "workload_changed" ? "stale" : reason;
                log(lastOutcome === "stale" ? "auto_stale" : "auto_skipped", { reason });
                return;
            }
            lastOutcome = "skipped";
            log("auto_skipped", { reason: (e as Error).message?.slice(0, 160) });
        }).finally(() => {
            phase = fault ? "recovery_failed" : "watching";
            if (model.signal.aborted && lastOutcome === "stale") return;
            if (readOnly) nextHot = performance.now() + 300000;
            else {
                cooldown = performance.now() + 300000;
                resetPressure();
            }
        });
    }

    return {
        observe,
        state: () => ({
            phase, activeProfile, lastOutcome, lastDiagnosis, lastResult, scheduler: config.ops,
            high: window.length, cooldownSeconds: Math.max(0, Math.ceil((cooldown - performance.now()) / 1000))
        }),
        failed() { resetPressure(); rows = []; latency = []; cancel("sampling_failed"); },
        stop() {
            stopped = true;
            delay.disable();
            pending?.model.abort(new Error("shutdown"));
            cancel("shutdown");
        }
    };
}
