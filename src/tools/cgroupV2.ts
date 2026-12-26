import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { policyCheck } from "../policy/guard.js";
import { acquireCpuOperationLock } from "../../scripts/cpu-operation-lock.js";
import { checkLimits, cpuState, inspectRoot, mount, read, runTrial, unifiedMount } from "../core/cgroupV2Trial.js";
export { cpuState, unifiedMount };

type Probe = Awaited<ReturnType<typeof inspectRoot>>;
type Trial = Awaited<ReturnType<typeof runTrial>>;
type Restoration = { subtreeBefore: string[]; subtreeAfter: string[] };
async function delegated(args: [], signal?: AbortSignal): Promise<Probe & Restoration>;
async function delegated(args: [string, string], signal?: AbortSignal): Promise<Trial & Restoration>;
async function delegated(args: string[], signal?: AbortSignal) {
    const unit = "dg-trial-" + randomUUID() + ".service";
    // Keep the caller (including the CLI, credentials and terminal) outside the trial.
    signal?.throwIfAborted();
    const { stdout } = await promisify(execFile)("systemd-run", [
        "--user", "--quiet", "--wait", "--collect", "--pipe", "--unit=" + unit,
        "--property=Delegate=cpu memory", "--property=DelegateSubgroup=agent",
        "--property=RuntimeMaxSec=12s", "--working-directory=" + process.cwd(),
        "--", process.execPath, "--import", "tsx", "scripts/cgroup-v2-delegate.ts", unit, ...args
    ], { timeout: 16000 });
    // Keep the operation lock until the short-lived unit has completed cleanup.
    signal?.throwIfAborted();
    return JSON.parse(stdout);
}

function managedMode() {
    if ((process.env.DG_CGROUP_V2_MODE || "auto") !== "auto") return "readonly";
    if (process.env.DG_CGROUP_V2_ROOT) return "manual";
    return process.getuid?.() === 0 ? "root" : "systemd-user";
}

export async function inspectV2(probe = true, signal?: AbortSignal) {
    if (!unifiedMount(await readFile("/proc/self/mountinfo", "utf8")))
        return { mounted: false as const, canTrial: false, reason: "NO_UNIFIED_MOUNT" };
    const info = await inspectRoot(process.env.DG_CGROUP_V2_ROOT || mount);
    const mode = managedMode();
    if (mode === "systemd-user" && probe) {
        try {
            const result = await delegated([], signal);
            return { ...result, mode, temporary: true, observedRoot: info.root };
        } catch (error) {
            signal?.throwIfAborted();
            const e = error as Error & { stderr?: string };
            return { ...info, mode, canTrial: false, reason: e.stderr?.trim() || e.message };
        }
    }
    return { ...info, mode, canTrial: (mode === "manual" || mode === "root") && info.canTrial };
}

function reply<T>(details: T) {
    return { details, content: [{ type: "text" as const, text: JSON.stringify(details) }] };
}

export const detectV2 = defineTool({
    name: "detect_cgroup_v2", label: "Cgroup v2",
    description: "檢查 CPU 試驗權限。temporary=true 代表獨立的 systemd 使用者委派，路徑只在本次探測有效。",
    parameters: Type.Object({}),
    async execute(_id, _params, signal) {
        policyCheck("cpu", "detect_cgroup_v2");
        return reply(await inspectV2(true, signal));
    }
});

export const getV2Cpu = defineTool({
    name: "get_cgroup_v2_cpu", label: "Cgroup v2 CPU",
    description: "只讀觀測根的 CPU 與記憶體統計，試驗權限以 detect_cgroup_v2 為準。",
    parameters: Type.Object({}),
    async execute() {
        policyCheck("cpu", "get_cgroup_v2_cpu");
        const info = await inspectV2(false);
        const { canTrial, ...observed } = info;
        return reply(info.mounted ? { ...observed, cpu: await cpuState(info.root) } : info);
    }
});

export const getV2Process = defineTool({
    name: "get_process_cgroup_v2", label: "Process cgroup v2",
    description: "查詢正整數 PID 的統一階層歸屬，不移動進程。",
    parameters: Type.Object({ pid: Type.Integer({ minimum: 1 }) }),
    async execute(_id, { pid }) {
        policyCheck("cpu", "get_process_cgroup_v2");
        if (!Number.isSafeInteger(pid) || pid < 1) throw Error("Invalid PID");
        const path = (await read("/proc/" + pid, "cgroup")).match(/^0::(.*)$/m)?.[1] ?? null;
        return reply({ pid, path });
    }
});

export async function trialCpu(percent: number, weight: number, signal?: AbortSignal) {
    policyCheck("cpu", "trial_cgroup_v2_cpu");
    checkLimits(percent, weight);
    const lock = await acquireCpuOperationLock();
    try {
        const info = await inspectV2(false);
        signal?.throwIfAborted();
        if (info.mounted && info.mode === "systemd-user")
            return await delegated([String(percent), String(weight)], signal);
        if (!info.mounted || !info.canTrial) throw Error("Need a delegated DG_CGROUP_V2_ROOT with +cpu");
        return await runTrial(info.root, percent, weight, signal);
    } finally { lock.close(); }
}

export const trialV2 = defineTool({
    name: "trial_cgroup_v2_cpu", label: "Temporary cgroup v2 CPU trial",
    description: "授權後設定臨時子組 CPU 配額和權重，自建進程跑一秒，回報 PID、歸屬、CPU 和記憶體數據及清理結果。",
    parameters: Type.Object({
        percent: Type.Integer({ minimum: 1, maximum: 100 }),
        weight: Type.Integer({ minimum: 1, maximum: 10000 })
    }, { additionalProperties: false }),
    async execute(_id, { percent, weight }, signal) {
        return reply(await trialCpu(percent, weight, signal));
    }
});
