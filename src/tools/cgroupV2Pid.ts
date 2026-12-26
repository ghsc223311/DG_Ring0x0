import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { constants } from "node:fs";
import { access, readFile, readdir, realpath, stat } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { acquireCpuOperationLock } from "../../scripts/cpu-operation-lock.js";
import { parseStat } from "../../cmd/runtime/workload.js";
import { cpuState, inspectRoot, mount, read, unifiedMount } from "../core/cgroupV2Trial.js";
import { readAgentProtection, readCgroupConfiguration } from "../policy/cgroup-policy.js";
import { policyCheck } from "../policy/guard.js";

const run = promisify(execFile);
const helper = fileURLToPath(new URL("../../scripts/cgroup-v2-pid.py", import.meta.url));
const installed = "/usr/local/sbin/dg-cgroup-v2-pid";
const pidSchema = Type.Integer({ minimum: 1, maximum: 2147483647 });
export type ConfirmLimit = (offer: {
    mode: "trial" | "hold" | "release"; weight: number;
    pid: number; name: string; percent: number; seconds: number; sudo: boolean; cpuPct: number;
}) => Promise<boolean>;

async function identify(pid: number) {
    if (!Number.isInteger(pid) || pid < 1 || pid > 2147483647) throw Error("Invalid PID");
    const dir = "/proc/" + pid;
    const task = parseStat(await read(dir, "stat"));
    const at = performance.now();
    const status = await read(dir, "status");
    const path = (await read(dir, "cgroup")).match(/^0::(\/.*)$/m)?.[1];
    const uid = Number(status.match(/^Uid:\s+(\d+)/m)?.[1]);
    if (!path || path.split("/").includes("..") || !Number.isInteger(uid) ||
        Number(status.match(/^Tgid:\s+(\d+)/m)?.[1]) !== pid || ["Z", "X", "x"].includes(task.state))
        throw Error("需要存活的 cgroup v2 進程 PID");
    return { pid, name: task.name, startTicks: task.id.split("/")[1], uid, path, at, ticks: task.ticks };
}

type Target = Awaited<ReturnType<typeof identify>>;
function unchanged(a: Pick<Target, "startTicks" | "uid" | "name" | "path">, b: Target) {
    if (a.startTicks !== b.startTicks || a.uid !== b.uid || a.name !== b.name || a.path !== b.path)
        throw Error("PID 身分或歸屬已改變，請重新採樣");
}

export async function pidHelperReady() {
    try {
        const file = await stat(installed);
        return file.isFile() && file.uid === 0 && !(file.mode & 0o022) && !!(file.mode & 0o001)
            && await realpath(installed) === installed && (await readFile(installed)).equals(await readFile(helper));
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw e;
    }
}

function managed(target: Target) {
    const prefix = "dg-limit-" + [target.uid, target.pid, target.startTicks, ""].join("-");
    const group = join(mount, target.path);
    return group.startsWith(join(process.env.DG_CGROUP_V2_ROOT || mount, prefix)) &&
        /^\d+$/.test(group.slice(join(process.env.DG_CGROUP_V2_ROOT || mount, prefix).length));
}

async function permission(target: Target) {
    const { pid, uid, path } = target;
    const deny = (reason: string) => ({ mode: "blocked" as const, reason });
    if ((process.env.DG_CGROUP_V2_MODE || "auto") !== "auto") return deny("唯讀模式");
    if (pid === 1 || pid === process.pid || pid === process.ppid || path.endsWith(".service/init.scope") || uid === 0 || uid !== process.getuid?.())
        return deny("只允許自己的非 root 工作進程，禁止 PID 1、Agent 和父進程");
    const config = await readCgroupConfiguration();
    const registered = await readAgentProtection();
    if (config.blockedPids.includes(pid) || registered.protectedIdentities.some(p => p.pid === pid))
        return deny("受政策或 Agent 自我保護機制保護");
    const root = process.env.DG_CGROUP_V2_ROOT;
    if (root) {
        const info = await inspectRoot(root);
        const dir = join(mount, path);
        if (!info.canTrial || !dir.startsWith(info.root + "/")) return deny("目標不在可寫的指定委派子樹內");
        for (const parent of [info.root, dir]) {
            if (!await access(join(parent, "cgroup.procs"), constants.W_OK).then(() => true, () => false))
                return deny("無法遷移並恢復原組");
        }
        return { mode: "delegated" as const };
    }
    if (managed(target)) return await pidHelperReady() ? { mode: "sudo" as const } : deny("請先執行 ./install.sh --install-pid-helper");
    if (path !== "/init.scope") return deny("只支援 /init.scope 或 DG_CGROUP_V2_ROOT 內的工作進程");
    if (!(await read(join(mount, path), "cpu.max")).startsWith("max ")) return deny("原組已有限額");
    if (!await pidHelperReady()) return deny("請先執行 ./install.sh --install-pid-helper");
    return { mode: "sudo" as const };
}

export async function samplePid(pid: number, signal?: AbortSignal) {
    if (!unifiedMount(await readFile("/proc/self/mountinfo", "utf8"))) throw Error("NO_UNIFIED_MOUNT");
    const hz = Number((await run("/usr/bin/getconf", ["CLK_TCK"])).stdout);
    if (!(hz > 0)) throw Error("CLK_TCK unavailable");
    const first = await identify(pid);
    await delay(1000, undefined, { signal });
    const last = await identify(pid);
    unchanged(first, last);
    const elapsedMs = last.at - first.at;
    const cpuPct = (last.ticks - first.ticks) * 100000 / (elapsedMs * hz);
    if (!Number.isFinite(cpuPct) || cpuPct < 0) throw Error("Invalid CPU sample");
    const group = await cpuState(join(mount, last.path));
    const limit = await permission(last);
    unchanged(first, await identify(pid));
    return { pid, name: last.name, uid: last.uid, startTicks: last.startTicks, path: last.path,
        elapsedMs: Math.round(elapsedMs), cpuPct: Number(cpuPct.toFixed(2)),
        managedLimit: managed(last), groupCpuMax: group.max, groupCpuWeight: group.weight, limit };
}

function reply<T>(details: T) {
    return { details, content: [{ type: "text" as const, text: JSON.stringify(details) }] };
}

export const inspectPidV2 = defineTool({
    name: "inspect_process_cpu_v2", label: "PID CPU 採樣",
    description: "唯讀，測指定 PID 一秒的 CPU%（單核 100%）、名稱、UID、啟動時間、所屬組配額和可限額條件。",
    parameters: Type.Object({ pid: pidSchema }, { additionalProperties: false }),
    async execute(_id, { pid }, signal) {
        policyCheck("cpu", "inspect_process_cpu_v2");
        return reply(await samplePid(pid, signal));
    }
});

export const listLimitsV2 = defineTool({
    name: "list_process_limits_v2", label: "列出 DG 持續限額",
    description: "列出目前帳號在管理根內的持續限額組、成員、配額、權重及累計限流次數。",
    parameters: Type.Object({}),
    async execute() {
        policyCheck("cpu", "list_process_limits_v2");
        if (!unifiedMount(await readFile("/proc/self/mountinfo", "utf8"))) throw Error("NO_UNIFIED_MOUNT");
        const { root } = await inspectRoot(process.env.DG_CGROUP_V2_ROOT || mount);
        const groups = [];
        for (const name of await readdir(root)) {
            if (!name.startsWith("dg-limit-" + process.getuid?.() + "-") ||
                !/^dg-limit-\d+-\d+-\d+-\d+$/.test(name)) continue;
            const dir = join(root, name);
            try {
                const state = await cpuState(dir);
                const members = (await read(dir, "cgroup.procs")).split(/\s+/).filter(Boolean).map(Number);
                groups.push({ name, members, max: state.max, weight: state.weight, throttled: state.stat?.nr_throttled });
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            }
        }
        return reply({ root, groups });
    }
});

export async function unattendedTrialAllowed(pid: number, start: string, percent: number, seconds: number) {
    // Check only the exact bounded operation. Never authenticate or open a terminal here.
    try {
        await run("/usr/bin/sudo", ["-n", "-l", "--", installed, String(pid), start, String(percent),
            String(seconds), "trial", "100"], { timeout: 2000 });
        return true;
    } catch { return false; }
}

export function limitPidV2(confirm?: ConfirmLimit, backgroundOrigin?: string) {
    return defineTool({
        name: "limit_process_cpu_v2", label: "設定或解除 PID CPU 配額",
        description: "trial 需 percent 和 seconds，到時還原。hold 需 percent，保持至解除。release 移回原組，不填 percent 或 seconds。每次均須終端確認。",
        parameters: Type.Object({
            pid: pidSchema, expectedStartTicks: Type.String({ pattern: "^[0-9]+$" }),
            mode: Type.Optional(Type.Union([Type.Literal("trial"), Type.Literal("hold"), Type.Literal("release")])),
            percent: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
            weight: Type.Optional(Type.Integer({ minimum: 1, maximum: 10000 })),
            seconds: Type.Optional(Type.Integer({ minimum: 2, maximum: 60 }))
        }, { additionalProperties: false }),
        async execute(_id, { pid, expectedStartTicks, percent: requested, seconds: duration, weight: requestedWeight, mode = "trial" }, signal) {
            policyCheck("cpu", "limit_process_cpu_v2");
            const background = backgroundOrigin !== undefined;
            if (background && mode !== "trial") throw Error("Only bounded trials allowed");
            if (!confirm) throw Error("需要互動終端確認");
            const weight = requestedWeight ?? 100;
            const seconds = duration ?? 2, percent = requested ?? 100;
            if (!["trial", "hold", "release"].includes(mode) ||
                (mode === "trial") !== (duration !== undefined) ||
                (mode === "release") !== (requested === undefined) ||
                (mode === "release" && requestedWeight !== undefined) ||
                !Number.isInteger(weight) || weight < 1 || weight > 10000 ||
                !Number.isInteger(percent) || percent < 1 || percent > 100 ||
                !Number.isInteger(seconds) || seconds < 2 || seconds > 60 || !/^\d+$/.test(expectedStartTicks))
                throw Error("Invalid PID limit");
            const sample = await samplePid(pid, signal);
            if (background && sample.path !== backgroundOrigin) throw Error("Target moved before trial");
            if (sample.startTicks !== expectedStartTicks) throw Error("PID changed");
            const { limit } = sample;
            if (limit.mode === "blocked") return reply({ applied: false, reason: limit.reason });
            if (sample.managedLimit !== (mode === "release"))
                throw Error(sample.managedLimit ? "已有持續配額，請先解除" : "目標沒有 DG 持續配額");
            const sudo = limit.mode === "sudo";
            if (!await confirm({ mode, weight, pid, name: sample.name, percent, seconds, sudo, cpuPct: sample.cpuPct }))
                return reply({ applied: false, reason: "未確認或已取消，請勿重試" });
            const lock = await acquireCpuOperationLock();
            try {
                const now = await identify(pid);
                unchanged(sample, now);
                if ((await permission(now)).mode !== limit.mode) throw Error("權限或政策已改變");
                signal?.throwIfAborted();
                const args = [pid, expectedStartTicks, percent, seconds, mode, weight].map(String);
                // sudo reads its password from the controlling terminal, never from the model.
                const pending = sudo
                    ? run("/usr/bin/sudo", [...(background ? ["-n"] : []), "--", installed, ...args])
                    : run("/usr/bin/python3", ["-IS", helper, ...args]);
                const cancel = () => { pending.child.kill("SIGTERM"); };
                signal?.addEventListener("abort", cancel, { once: true });
                try {
                    const { stdout } = await pending;
                    const result = JSON.parse(stdout);
                    const verified = result.memberVerified && result.cpuMax === percent * 1000 + " 100000" &&
                        result.weight === weight;
                    const restored = result.restored && result.removed;
                    const ok = result.pid === pid && result.startTicks === expectedStartTicks &&
                        !result.cancelled && !result.error && (mode === "release" ? restored :
                            verified && (mode === "hold" ? result.active : restored));
                    return reply({ ...result, mode, ok: !!ok, beforeCpuPct: sample.cpuPct });
                } finally { signal?.removeEventListener("abort", cancel); }
            } finally { lock.close(); }
        }
    });
}
