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
    return { binary, ops: "rusty_" + match[1] + "_" + match[2].replaceAll("-", "_") };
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

function launch(binary: string) {
    // Bound scheduler lifetime even if the runtime itself is killed.
    const child = spawn("/usr/bin/timeout", ["--signal=INT", "--kill-after=2", "72", binary],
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
    const cores = cpus().length;
    const delay = monitorEventLoopDelay({ resolution: 10 });
    delay.enable();
    let phase = "watching";
    let stopped = false;
    let cooldown = 0;
    let generation = 0;
    let high = 0;
    const window: { busy: number; runnable: number; ioWait: number }[] = [];
    let low = 0;
    let last = 0;
    let seq = "";
    let trial: AbortController | undefined;
    let activeSince = 0;
    let baseline = 0;
    let latency: number[] = [];
    let fault = false;
    const average = () => latency.reduce((a,b) => a+b, 0) / latency.length;
    log("auto_ready", { ...config, cores });

    function cancel(reason: string) {
        if (trial && !trial.signal.aborted) {
            log("auto_release", { reason });
            trial.abort(new Error(reason));
        }
    }

    async function decide(epoch: number, observations: string) {
        phase = "deciding";
        log("auto_trigger", { observations });
        const instructions = "這是即時工作負載，window 是同一主機最近 20 秒逐秒同步採樣，busy 和 ioWait 以百分比表示。1 分鐘平均負載有滯後，依連續採樣判斷當前飽和。試驗由有權限的控制器執行，核對全量切換並於 60 秒內卸載。根據四組報告決定是否試用 scx_rusty。持續 CPU 飽和且可執行數超過核心數、記憶體與 I/O 無明顯壓力時可選短時試驗，否則維持預設。最後一行嚴格寫 CHOICE=sched_ext 或 CHOICE=default。";
        const result = await diagnose("判斷持續 CPU 爭用是否適合短時 SCX 試驗。"+observations,
            log, undefined, { observations, instructions });
        const choice = result.summary.trim().match(/(?:^|\n)CHOICE=(sched_ext|default)$/)?.[1];
        log("auto_choice", { choice, partial: result.partial, summary: result.summary });
        if (stopped || result.partial || choice !== "sched_ext") return;
        const lock = await acquireCpuOperationLock();
        try {
            if (stopped || epoch !== generation || high < 5 || performance.now()-last > 2000 ||
                status().enableSeq !== seq || status().state !== "disabled") {
                log("auto_stale");
                return;
            }
            baseline = average();
            phase = "starting";
            trial = new AbortController();
            const result = await runSchedExtTrial({
                expectedScheduler: config.ops, signal: trial.signal, durationMs: 60000,
                requireSwitchAll: true, start: () => launch(config.binary), readStatus: async () => {
                    const current = status();
                    if (phase === "starting" && current.scheduler === config.ops && current.switchAll) {
                        phase = "verifying";
                        activeSince = performance.now();
                        latency = [];
                        low = 0;
                        log("auto_active", { ...current, baseline });
                    }
                    return current;
                }
            });
            fault = !result.restored;
            const reason = trial.signal.aborted ? trial.signal.reason.message : undefined;
            const released = reason && result.restored && result.active &&
                result.executionError === "The operation was aborted";
            const outcome = fault ? "recovery_failed" : released ? reason :
                result.success ? "time_limit" : "trial_failed";
            log("auto_finished", {
                outcome, restored: result.restored, before: result.before,
                active: result.active, after: result.after,
                executionError: released ? undefined : result.executionError,
                recoveryError: result.recoveryError
            });
        } finally {
            trial = undefined;
            lock.close();
        }
    }
    function observe(sample: Sample) {
        const now = performance.now();
        if (stopped || fault) return;
        const p99 = delay.percentile(99) / 1e6;
        const valid = delay.count > 0 && now-last < 2500;
        delay.reset();
        last = now;
        const busy = sample.cpu?.busyPct ?? 0;
        const pressure = busy >= 85 && sample.runnable > cores && (sample.cpu?.ioWaitPct ?? 100) < 10;
        latency.push(p99);
        if (latency.length > 5) latency.shift();
        if (trial) {
            if (!valid) return cancel("sampling_gap");
            if (phase === "starting") return;
            low = busy < 70 || sample.runnable <= cores ? low + 1 : 0;
            if (low >= 3) return cancel("load_subsided");
            if (latency.length === 5 && now-activeSince >= 5000) {
                const current = average();
                if (current > baseline * 1.2) return cancel("latency_regression");
                if (phase === "verifying") {
                    log("auto_verified", { baseline, current });
                    if (current > baseline * 0.95) return cancel("no_latency_gain");
                    phase = "holding";
                }
            }
            return;
        }
        if (!valid || !pressure || sample.schedExt.state !== "disabled" ||
            sample.trialPlan.status !== "operator_required" || !sample.enableSeq) {
            high = 0;
            generation++;
            return;
        }
        if (seq !== sample.enableSeq) {
            seq = sample.enableSeq;
            generation++;
            high = 0;
        }
        window.push({ busy, runnable: sample.runnable, ioWait: sample.cpu!.ioWaitPct });
        if (window.length > 20) window.shift();
        high++;
        if (phase !== "watching" || now < cooldown || high < 20) return;
        const evidence = JSON.stringify({ window, cores, busyPct: busy, runnable: sample.runnable,
            sustainedSeconds: high, ioWaitPct: sample.cpu?.ioWaitPct, eventLoopP99Ms: average() });
        void decide(generation, evidence).catch(e => {
            log("auto_skipped", { reason: (e as Error).message?.slice(0, 160) });
        }).finally(() => {
            phase = fault ? "recovery_failed" : "watching";
            cooldown = performance.now() + 300000;
            high = 0;
        });
    }
    return {
        observe,
        state: () => ({ phase, scheduler: config.ops, high, cooldownSeconds: Math.max(0, Math.ceil((cooldown-performance.now())/1000)) }),
        failed() { generation++; high = 0; cancel("sampling_failed"); },
        stop() { stopped = true; delay.disable(); cancel("shutdown"); }
    };
}
