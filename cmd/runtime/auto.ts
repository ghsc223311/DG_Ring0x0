import { detectGroups, type Groups } from "./cgroup.js";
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

export async function createAuto(log: Log) {
    let config: ReturnType<typeof discover>;
    try {
        if (process.env.DG_AUTO_SCX === "0") throw Error("DG_AUTO_SCX=0");
        status();
        if (process.getuid?.() !== 0) throw Error("SCX requires privileged runtime");
        config = discover();
    } catch (e) {
        log("backend_unavailable", { backend: "sched_ext", reason: String(e) });
        config = { binary: "", ops: "", allowTuning: false };
    }
    const groups = await detectGroups().catch(error => {
        log("backend_unavailable", { backend: "cgroup", reason: String(error) });
        return undefined;
    });
    const delay = monitorEventLoopDelay({ resolution: 10 });
    delay.enable();
    return createController(log, config, {
        groups, status, launch, diagnose, lock: acquireCpuOperationLock, delay, cores: cpus().length
    });
}

type ControllerServices = {
    groups?: Groups;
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
    const backends = [...(config.binary ? ["sched_ext"] : []), ...(services.groups ? [services.groups.backend] : [])];
    let lastBackend: string | undefined;
    let externalScheduler = false;
    let groupTrial: AbortController | undefined;
    log("auto_ready", { ...config, cores, backends, bound: services.groups?.bound, managed: services.groups?.managed });

    function cancel(reason: string) {
        groupTrial?.abort(new Error(reason));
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
                backend: "sched_ext", profile, outcome, restored: result.restored, before: result.before,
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
        metric: ReturnType<typeof metricFor>, model: AbortController, scx: boolean, schedulerBusy: boolean) {
        pending = { model, selected };
        phase = "deciding";
        let candidate;
        try {
            if (services.groups && !schedulerBusy) candidate = await services.groups.select(selected.ids);
            model.signal.throwIfAborted();
        } catch (error) { pending = undefined; throw error; }
        const readOnly = !candidate && !scx;
        const choices = [...(scx ? ["sched_ext"] : []), ...(candidate ? [candidate.backend] : [])];
        lastBackend = undefined;
        log("auto_candidates", { choices, target: candidate, scope: selected.kind });
        phase = readOnly ? "diagnosing" : "deciding";
        log("auto_trigger", { scope: selected.kind, observations });
        const options = config.allowTuning
            ? "可選 default、rusty、throughput、rusty,throughput 或 throughput,rusty。throughput 是 rusty 的過載時間片 5000 微秒，適合持續計算。可列出兩項，只有首選無明顯收益並已回復時才試第二項。"
            : "可選 default 或 rusty。";
        let instructions = readOnly ? "本次僅做進程級診斷。請在 200 字內說明熱點證據及是否存在爭用，不執行資源變更。" :
            "這是即時負載，window 為逐秒採樣，busy、ioWait 為百分比。四個專家完成後依證據選擇短時試驗，在 200 字內說明理由，證據不足則保留 default。" +
            "只有 kind=pinned 才表示已證實多個進程綁同一核心。切換影響全機，不能改變 CPU 親和性。" +
            "metric 是驗證目標，wchar_per_second 評估寫入速率，min_process_cpu_share 評估最少獲得 CPU 的進程份額。需有兩輪改善至少 5%，請考慮 previous 中上次實測。" +
            options + "最後一行嚴格寫 CHOICE=選項，勿使用 Markdown。";
        if (candidate) {
            const quota = "目前授權對 PID " + candidate.pid + " 在高負載時試行單核 " + candidate.percent +
                "% 上限五秒後自動還原。此目標是限制用量，不以吞吐提升為目標。若持續超標且無其他瓶頸，優先建議 CHOICE=" + candidate.backend +
                "，否則可選 CHOICE=default。全文限 120 字。最後一行必須完整包含大寫 CHOICE 和等號，禁止只寫後端名稱。範例最後一行如下\nCHOICE=" + candidate.backend;
            instructions = (scx ? instructions : "先委派四名專家調查，簡述證據。") + quota;
        }
        const task = readOnly ? "僅診斷 CPU 負載，無可用寫入後端。" : "根據授權與負載選擇 CPU 後端。";
        const { signal } = model;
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
        const lines = result.summary.trim().split(/\r?\n/).filter(line => line.startsWith("CHOICE="));
        if (candidate && services.groups && !result.partial && lines.length === 1 &&
            lines[0] === "CHOICE=" + candidate.backend && result.summary.trim().endsWith(lines[0])) {
            if (epoch !== generation || stopped || externalScheduler || !scope.ids.includes(candidate.id) ||
                performance.now() - last > 2500 || !stableTargets(selected, rows).includes(candidate.id)) {
                lastOutcome = "stale";
                log("auto_stale", { reason: "target_changed" });
                return;
            }
            const backend = lastBackend = candidate.backend;
            log("auto_choice", { backend, summary: result.summary, target: candidate });
            groupTrial = new AbortController();
            phase = "cgroup_trial";
            try {
                const result = await services.groups.run(candidate, groupTrial.signal, log);
                fault = !result.restored;
                lastOutcome = fault ? "recovery_failed" : result.verified ? "quota_verified" : "unverified";
                lastResult = { backend, ...result, targets: [candidate.id] };
                log("auto_finished", { ...lastResult, outcome: lastOutcome });
            } catch (error) {
                fault = String(error).includes("recovery_failed");
                if (fault) {
                    lastOutcome = "recovery_failed";
                    log("auto_finished", { backend, outcome: lastOutcome, restored: false, reason: String(error) });
                } else throw error;
            } finally { groupTrial = undefined; }
            return;
        }
        const plan = scx ? planFor(result.summary, result.partial, config.allowTuning) : [];
        if (plan.length) lastBackend = "sched_ext";
        log("auto_choice", { backend: plan.length ? "sched_ext" : "default", plan, partial: result.partial, summary: result.summary });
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
        if (groupTrial) {
            if (sample.schedExt.state === "enabled") cancel("scheduler_changed");
            return;
        }

        const current = sample.workload;
        externalScheduler = sample.schedExt.state === "enabled";
        const ready = !!config.binary && sample.schedExt.state === "disabled" &&
            sample.trialPlan.status === "operator_required" && sample.enableSeq !== null;
        if (phase === "rebaseline") {
            if (!ready || current.kind !== targets.kind || current.pinnedCpu !== targets.pinnedCpu ||
                !matches(targets, sample.processes)) resetPressure();
            return;
        }
        if (scope.kind !== current.kind || scope.pinnedCpu !== current.pinnedCpu || seq !== (sample.enableSeq ?? "") ||
            (pending && !matches(pending.selected, sample.processes))) resetPressure();
        scope = current;
        seq = sample.enableSeq ?? "";
        if (current.kind === "normal") {
            resetPressure();
            return;
        }
        const busy = sample.cpu?.busyPct ?? 0;
        window.push({ busy, runnable: sample.runnable, ioWait: sample.cpu?.ioWaitPct ?? 0 });
        if (window.length > 20) window.shift();
        const singleHot = current.kind === "hot";
        if (phase !== "watching") return;
        if (singleHot) {
            if (now < nextHot || !sample.processes.some(t => t.hot >= 20)) return;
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
        const evidence = JSON.stringify({ kind: current.kind, processes, metric: singleHot ? undefined : metric, previous, window, cores,
            eventLoopP99Ms: average(), cpuUnit: "100% = 1 logical core", writeUnit: "wchar/s including /dev/null" });
        lastResult = undefined; lastOutcome = undefined;
        const model = new AbortController();
        void decide(generation, evidence, selected, metric, model, ready && !singleHot, sample.schedExt.state === "enabled").catch(e => {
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
            if (singleHot) nextHot = performance.now() + 300000;
            else {
                cooldown = performance.now() + 300000;
                resetPressure();
            }
        });
    }

    return {
        observe,
        state: () => ({
            phase, activeProfile, lastOutcome, lastDiagnosis, lastResult, scheduler: config.ops || null, backends, lastBackend,
            cgroup: services.groups && { backend: services.groups.backend, bound: services.groups.bound, managed: services.groups.managed, percent: services.groups.percent },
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
