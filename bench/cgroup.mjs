import { access, readFile } from "node:fs/promises";
import { constants } from "node:fs";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolve } from "node:path";
import { acquireCpuOperationLock } from "../scripts/cpu-operation-lock.ts";
import { listManagedRoot, parseCpuMounts } from "../src/policy/cgroup-root.ts";
import { inspectV2 } from "../src/tools/cgroupV2.ts";
import { report, runSuite } from "./group-trials.mjs";

const [version, count, folder] = process.argv.slice(2);
const rounds = Number(count);
if (!["v1", "v2"].includes(version) || !Number.isInteger(rounds) || rounds < 1 || rounds > 30)
    throw Error("Use ./benchmark.sh --help");
const out = resolve(folder);
const stop = new AbortController();
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, () => stop.abort(Error(sig)));

function skip(reason) {
    console.log(reason);
    process.exitCode = 77;
}

async function main() {
    const mounts = await readFile("/proc/self/mountinfo", "utf8");
    let root;
    if (version === "v1") {
        if (!parseCpuMounts(mounts).length) return skip("沒有 v1 CPU 掛載");
        const state = await listManagedRoot();
        if (!state.record || !state.identityMatches || !state.exists)
            return skip("未找到已登記且身分相符的 v1 管理根，請先執行 npm run cgroup:policy -- root create");
        root = state.record.root.path;
    } else {
        const state = await inspectV2(true, stop.signal);
        if (!state.mounted) return skip("沒有 v2 統一掛載");
        if (!state.canTrial) return skip(state.reason || "未取得 v2 CPU 委派");
        if (state.mode === "manual" || state.mode === "root") root = state.root;
    }
    if (root) {
        try { await access(root, constants.W_OK | constants.X_OK); }
        catch (e) { if (["EACCES", "EROFS"].includes(e.code)) return skip("管理根不可寫"); throw e; }
    }
    const lock = await acquireCpuOperationLock();
    try {
        stop.signal.throwIfAborted();
        let rows;
        if (root) {
            rows = await runSuite(root, version, rounds, out, stop.signal);
        } else {
            const unit = "dg-trial-" + randomUUID() + ".service";
            const abort = () => execFile("systemctl", ["--user", "stop", unit], () => {});
            stop.signal.addEventListener("abort", abort, { once: true });
            try {
                const { stdout } = await promisify(execFile)("systemd-run", [
                    "--user", "--quiet", "--collect", "--wait", "--pipe", "--unit=" + unit,
                    "--property=Delegate=cpu memory", "--property=DelegateSubgroup=agent",
                    "--property=RuntimeMaxSec=" + (rounds * 480 + 20) + "s",
                    "--working-directory=" + process.cwd(), "--", process.execPath,
                    "--import", "tsx", "bench/delegated.mjs", unit, count, out
                ]);
                rows = JSON.parse(stdout);
            } finally { stop.signal.removeEventListener("abort", abort); }
        }
        stop.signal.throwIfAborted();
        console.log(report(rows, version, rounds));
    } finally { lock.close(); }
}
await main();
