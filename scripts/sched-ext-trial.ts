import { spawn } from "node:child_process";
import { access, constants, stat } from "node:fs/promises";
import { createServer } from "node:net";
import { isAbsolute } from "node:path";

import { runSchedExtTrial } from "../src/core/schedExtLifecycle.js";
import { readSchedExtField } from "../src/tools/schedExt.js";

async function readStatus() {
    const enableSeq = await readSchedExtField("enable_seq");
    const state = await readSchedExtField("state");
    const scheduler = state === "enabled" ? await readSchedExtField("root/ops") : null;
    if (enableSeq !== await readSchedExtField("enable_seq")) {
        return { state: null, scheduler: null, enableSeq: null };
    }
    return { state, scheduler, enableSeq };
}

async function main() {
    const [binary, expectedScheduler, duration = "5", extra] = process.argv.slice(2);
    const seconds = Number(duration);
    if (!binary || !isAbsolute(binary) || !expectedScheduler || extra !== undefined ||
        !Number.isSafeInteger(seconds * 1000) || seconds <= 0) {
        throw new Error("Usage: npm run sched-ext:trial -- <absolute-foreground-binary-path> <expected-ops-name> [seconds]");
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
    let child: ReturnType<typeof spawn> | undefined;

    try {
        const report = await runSchedExtTrial({
            expectedScheduler,
            durationMs: seconds * 1000,
            readStatus,
            signal: controller.signal,
            start() {
                const scheduler = spawn(binary, [], { shell: false, stdio: ["ignore", "inherit", "inherit"] });
                child = scheduler;
                let processError: Error | undefined;
                scheduler.on("error", error => { processError = error; });
                return {
                    get exited() {
                        return scheduler.exitCode !== null || scheduler.signalCode !== null ||
                            (scheduler.pid === undefined && processError !== undefined);
                    },
                    get error() { return processError; },
                    stop(signal) { scheduler.kill(signal); }
                };
            }
        });
        console.log(JSON.stringify(report, null, 2));
        if (!report.success) process.exitCode = 1;
    } finally {
        child?.unref();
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
