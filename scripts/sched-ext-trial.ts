import { spawn } from "node:child_process";
import { access, constants, stat } from "node:fs/promises";
import { createServer } from "node:net";
import { arch, cpus, release } from "node:os";
import { isAbsolute } from "node:path";

import { compareScheduling, formatBenchmarkReport } from "../src/core/schedExtBenchmark.js";
import { runDefaultTrial, runSchedExtTrial } from "../src/core/schedExtLifecycle.js";
import { readSchedExtField } from "../src/tools/schedExt.js";

async function readStatus(checkSwitchAll: boolean) {
    const enableSeq = await readSchedExtField("enable_seq");
    const state = await readSchedExtField("state");
    const scheduler = state === "enabled" ? await readSchedExtField("root/ops") : null;
    const switchAll = checkSwitchAll && state === "enabled"
        ? (await readSchedExtField("switch_all")) === "1"
        : undefined;
    if (enableSeq !== await readSchedExtField("enable_seq")) {
        return { state: null, scheduler: null, enableSeq: null };
    }
    return { state, scheduler, enableSeq, switchAll };
}

async function main() {
    const args = process.argv.slice(2);
    const benchmark = args[0] === "--benchmark";
    if (benchmark) args.shift();
    const separator = args.indexOf("--");
    const [binary, expectedScheduler, duration = "5", roundCount, extra] = separator < 0 ? args : args.slice(0, separator);
    const [workloadCommand, ...workloadArgs] = separator < 0 ? [] : args.slice(separator + 1);
    const seconds = Number(duration);
    const rounds = Number(roundCount ?? 4);
    if (!binary || !isAbsolute(binary) || !expectedScheduler || extra !== undefined ||
        !Number.isSafeInteger(seconds * 1000) || seconds <= 0 ||
        (benchmark && (!workloadCommand || !Number.isSafeInteger(rounds) || rounds < 1)) ||
        (!benchmark && (roundCount !== undefined || (separator >= 0 && !workloadCommand)))) {
        const usage = benchmark
            ? "npm run sched-ext:benchmark -- <absolute-foreground-binary-path> <expected-ops-name> [seconds] [rounds] -- <single-process-workload> [arguments...]"
            : "npm run sched-ext:trial -- <absolute-foreground-binary-path> <expected-ops-name> [seconds] [-- <single-process-workload> [arguments...]]";
        throw new Error(`Usage: ${usage}`);
    }
    if (process.platform !== "linux") throw new Error("sched_ext trials require Linux");
    if (!(await stat(binary)).isFile()) throw new Error("The scheduler binary must be a regular file");
    await access(binary, constants.X_OK);

    // An abstract socket releases the lock when the command exits and leaves no stale file.
    const lock = createServer(socket => socket.destroy());
    await new Promise<void>((resolve, reject) => {
        lock.once("error", reject);
        lock.listen("\0dg-ring0x0-sched-ext-trial", resolve);
    });

    const controller = new AbortController();
    const interrupt = () => controller.abort(new Error("Trial interrupted by operator"));
    process.on("SIGINT", interrupt);
    process.on("SIGTERM", interrupt);
    process.on("SIGHUP", interrupt);
    const children = new Set<ReturnType<typeof spawn>>();

    function startChild(command: string, commandArgs: string[]) {
        const startedAt = performance.now();
        const child = spawn(command, commandArgs, { shell: false, stdio: ["ignore", benchmark ? 2 : "inherit", "inherit"] });
        children.add(child);
        let processError: Error | undefined;
        let endedAt: number | undefined;
        child.once("exit", () => {
            endedAt = performance.now();
            children.delete(child);
        });
        child.on("error", error => {
            processError = error;
            if (child.pid === undefined) {
                endedAt = performance.now();
                children.delete(child);
            }
        });
        return {
            get exited() {
                return child.exitCode !== null || child.signalCode !== null ||
                    (child.pid === undefined && processError !== undefined);
            },
            get error() { return processError; },
            get exitCode() { return child.exitCode; },
            get signalCode() { return child.signalCode; },
            get elapsedMs() { return (endedAt ?? performance.now()) - startedAt; },
            stop(signal: "SIGINT" | "SIGKILL") { child.kill(signal); }
        };
    }

    try {
        const options = { durationMs: seconds * 1000, readStatus: () => readStatus(benchmark), signal: controller.signal };
        const runTrial = () => runSchedExtTrial({
            ...options, expectedScheduler,
            requireSwitchAll: benchmark,
            start: () => startChild(binary, []),
            startWorkload: workloadCommand ? () => startChild(workloadCommand, workloadArgs) : undefined
        });
        if (benchmark && workloadCommand) {
            const result = await compareScheduling(rounds, async mode => {
                console.error(`[sched_ext benchmark] ${mode}`);
                if (mode === "default") {
                    return runDefaultTrial({ ...options, startWorkload: () => startChild(workloadCommand, workloadArgs) });
                }
                const report = await runTrial();
                if (!report.success || !report.restored || !report.workload) {
                    throw new Error(JSON.stringify(report, null, 2));
                }
                return report.workload.elapsedMs;
            });
            console.log(formatBenchmarkReport(result, {
                kernel: release(), architecture: arch(), logicalCpus: cpus().length, node: process.version,
                scheduler: expectedScheduler, binary, workload: [workloadCommand, ...workloadArgs], timeoutSeconds: seconds
            }));
            if (result.failure) process.exitCode = 1;
        } else {
            const report = await runTrial();
            console.log(JSON.stringify(report, null, 2));
            if (!report.success) process.exitCode = 1;
        }
    } finally {
        for (const child of children) child.unref();
        process.off("SIGINT", interrupt);
        process.off("SIGTERM", interrupt);
        process.off("SIGHUP", interrupt);
        lock.close();
    }
}

main().catch(error => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[sched_ext trial] ${message}`);
    process.exitCode = 1;
});
