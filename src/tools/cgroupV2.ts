import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { access, mkdir, readFile, realpath, rmdir, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { join, resolve } from "node:path";
import { policyCheck } from "../policy/guard.js";
import { acquireCpuOperationLock } from "../../scripts/cpu-operation-lock.js";

const mount = "/sys/fs/cgroup";
const read = async (dir: string, name: string) => (await readFile(join(dir, name), "utf8")).trim();
const optional = (dir: string, name: string) => read(dir, name).catch(e => {
    if (e.code === "ENOENT" || e.code === "EOPNOTSUPP") return null;
    throw e;
});

export function unifiedMount(info: string) {
    return info.split("\n").some(line => line.includes(" - cgroup2 ") && line.split(" ")[4] === mount);
}

export async function inspectV2() {
    if (!unifiedMount(await readFile("/proc/self/mountinfo", "utf8")))
        return { mounted: false, canTrial: false, reason: "NO_UNIFIED_MOUNT" };
    const root = resolve(process.env.DG_CGROUP_V2_ROOT || mount);
    if ((root !== mount && !root.startsWith(mount + "/")) || await realpath(root) !== root)
        throw Error("Invalid DG_CGROUP_V2_ROOT");
    const controllers = (await read(root, "cgroup.controllers")).split(/\s+/).filter(Boolean);
    const enabled = (await read(root, "cgroup.subtree_control")).split(/\s+/).filter(Boolean);
    const writable = await access(root, constants.W_OK | constants.X_OK).then(() => true, () => false);
    const canTrial = root !== mount && controllers.includes("cpu") && enabled.includes("cpu") && writable;
    return { mounted: true, root, controllers, enabled, writable, canTrial };
}

export async function cpuState(dir: string) {
    const [max, weight, stat, pressure] = await Promise.all(
        ["cpu.max", "cpu.weight", "cpu.stat", "cpu.pressure"].map(name => optional(dir, name)));
    return { max, weight, stat: stat === null ? null : Object.fromEntries(stat.split("\n").map(line => {
        const [key, value] = line.split(/\s+/);
        return [key, Number(value)];
    })), pressure };
}

function reply<T>(details: T) {
    return { details, content: [{ type: "text" as const, text: JSON.stringify(details) }] };
}

export const detectV2 = defineTool({
    name: "detect_cgroup_v2", label: "Cgroup v2",
    description: "查詢統一掛載、管理根、控制器與 CPU 試驗前提。",
    parameters: Type.Object({}),
    async execute() {
        policyCheck("cpu", "detect_cgroup_v2");
        return reply(await inspectV2());
    }
});

export const getV2Cpu = defineTool({
    name: "get_cgroup_v2_cpu", label: "Cgroup v2 CPU",
    description: "讀取管理根的 cpu.max、cpu.weight、cpu.stat、cpu.pressure。",
    parameters: Type.Object({}),
    async execute() {
        policyCheck("cpu", "get_cgroup_v2_cpu");
        const info = await inspectV2();
        return reply(info.mounted && info.root ? { ...info, cpu: await cpuState(info.root) } : info);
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

// Only the new worker moves itself. Never use a caller-supplied PID or shell command.
const worker = `
require("node:fs").writeFileSync("cgroup.procs", "0");
const end = performance.now() + 1000;
while (performance.now() < end) {}
`;

export const trialV2 = defineTool({
    name: "trial_cgroup_v2_cpu", label: "Temporary cgroup v2 CPU trial",
    description: "明確授權後，在獨立臨時子組設定 CPU 配額與權重，執行一秒自有測試並清理。百分比以單核為準。",
    parameters: Type.Object({
        percent: Type.Integer({ minimum: 1, maximum: 100 }),
        weight: Type.Integer({ minimum: 1, maximum: 10000 })
    }, { additionalProperties: false }),
    async execute(_id, { percent, weight }, signal) {
        policyCheck("cpu", "trial_cgroup_v2_cpu");
        if (!Number.isInteger(percent) || percent < 1 || percent > 100 ||
            !Number.isInteger(weight) || weight < 1 || weight > 10000) throw Error("Invalid CPU limits");
        const lock = await acquireCpuOperationLock();
        try {
            const info = await inspectV2();
            if (!info.canTrial || !info.root) throw Error("Need a delegated DG_CGROUP_V2_ROOT with +cpu");
            signal?.throwIfAborted();
            const dir = join(info.root, "dg-test-" + randomUUID());
            await mkdir(dir, { mode: 0o700 });
            try {
                const max = percent * 1000 + " 100000";
                await writeFile(join(dir, "cpu.max"), max, { flag: "r+" });
                await writeFile(join(dir, "cpu.weight"), String(weight), { flag: "r+" });
                const before = await cpuState(dir);
                if (before.max !== max || before.weight !== String(weight)) throw Error("CPU settings mismatch");
                signal?.throwIfAborted();
                const child = execFile(process.execPath, ["-e", worker], {
                    cwd: dir, env: {}, timeout: 5000, killSignal: "SIGKILL"
                });
                const stop = () => { child.kill("SIGKILL"); };
                signal?.addEventListener("abort", stop, { once: true });
                try {
                    const [code] = await once(child, "close");
                    signal?.throwIfAborted();
                    if (code !== 0) throw Error("CPU worker failed or timed out");
                } finally { signal?.removeEventListener("abort", stop); }
                const after = await cpuState(dir);
                return reply({ before, after, removed: true });
            } finally {
                await rmdir(dir);
            }
        } finally { lock.close(); }
    }
});
