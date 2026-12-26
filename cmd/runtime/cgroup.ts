import { constants } from "node:fs";
import { access, readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { relative } from "node:path";
import { acquireCpuOperationLock } from "../../scripts/cpu-operation-lock.js";
import { listManagedRoot, parseCpuMounts } from "../../src/policy/cgroup-root.js";
import { readAgentProtection, readCgroupConfiguration } from "../../src/policy/cgroup-policy.js";
import { unifiedMount, mount, read } from "../../src/core/cgroupV2Trial.js";
import { attachProcess, createCgroup, restoreCgroupPolicy, setCpuQuota } from "../../src/tools/cgroup.js";
import { limitPidV2, samplePid, unattendedTrialAllowed } from "../../src/tools/cgroupV2Pid.js";
import { parseStat } from "./workload.js";
import { execFileSync } from "node:child_process";

type Backend = "cgroup_v1" | "cgroup_v2";
type Target = { id: string; pid: number; start: string; origin: string; backend: Backend; percent: number };
type Log = (event: string, details: Record<string, unknown>) => void;
const duration = 5;

async function identity(pid: number) {
    const task = parseStat(await read("/proc/" + pid, "stat"));
    if (task.pid !== pid || ["Z", "X"].includes(task.state)) throw Error("target exited");
    return task;
}

export async function detectGroups() {
    const mounts = await readFile("/proc/self/mountinfo", "utf8");
    const v1 = parseCpuMounts(mounts).length > 0;
    if (!v1 && !unifiedMount(mounts)) return;
    const backend: Backend = v1 ? "cgroup_v1" : "cgroup_v2";
    let managed: string | undefined;
    if (v1) {
        const { record, identityMatches } = await listManagedRoot();
        if (!record || !identityMatches) throw Error("cgroup v1 管理根未初始化或身分不符");
        await access(record.root.path, constants.W_OK | constants.X_OK);
        managed = "/" + relative(record.mountTarget, record.root.path) + "/dg-auto";
    } else {
        if ((process.env.DG_CGROUP_V2_MODE || "auto") !== "auto") throw Error("v2 readonly");
        const root = process.env.DG_CGROUP_V2_ROOT;
        if (root) managed = "/" + relative(mount, root) + "/dg-auto";
    }
    // Bind an explicitly selected process to this lifetime before watching. Never reuse a bare PID.
    const pid = Number(process.env.DG_AUTO_CPU_PID || 0);
    const percent = Number(process.env.DG_AUTO_CPU_PERCENT || 50);
    if (!Number.isInteger(percent) || percent < 1 || percent > 100 || !Number.isSafeInteger(pid) || pid < 0 || pid === 1)
        throw Error("Invalid DG_AUTO_CPU_PID or DG_AUTO_CPU_PERCENT");
    const bound = pid ? (await identity(pid)).id : undefined;
    async function eligible(id: string): Promise<Target | undefined> {
        if (bound ? id !== bound : !managed) return;
        const [number, start] = id.split("/");
        const target = Number(number);
        if (target <= 1 || target === process.pid || target === process.ppid || !Number.isSafeInteger(target)) return;
        const dir = "/proc/" + target;
        const groups = await read(dir, "cgroup");
        const origin = v1 ? groups.split("\n").find(row => row.split(":")[1]?.split(",").includes("cpu"))?.split(":").slice(2).join(":")
            : groups.match(/^0::(\/.*)$/m)?.[1];
        if (!origin || (!bound && origin !== managed)) return;
        const status = await read(dir, "status");
        if (Number(status.match(/^Uid:\s+(\d+)/m)?.[1]) !== process.getuid?.() ||
            (await identity(target)).id !== id || (await readCgroupConfiguration()).blockedPids.includes(target) ||
            (await readAgentProtection()).protectedIdentities.some(p => p.pid === target)) return;
        if (!v1) {
            const sample = await samplePid(target);
            if (sample.startTicks !== start || sample.path !== origin || sample.managedLimit ||
                sample.limit.mode === "blocked" || (sample.limit.mode === "sudo" &&
                    !await unattendedTrialAllowed(target, start, percent, duration))) return;
        }
        return { id, pid: target, start, origin, percent, backend };
    }
    return {
        backend, bound, managed, percent,
        async select(ids: string[]) {
            for (const id of ids) {
                const candidate = await eligible(id).catch(() => undefined);
                if (candidate) return candidate;
            }
        },
        async run(target: Target, signal: AbortSignal, log: Log) {
            const fresh = await eligible(target.id);
            signal.throwIfAborted();
            if (!fresh || fresh.origin !== target.origin) throw Error("target no longer eligible");
            const { pid, start: expectedStartTicks } = target;
            if (v1) return trialV1(target, signal, log);
            const tool = limitPidV2(async offer => offer.mode === "trial" && offer.pid === pid &&
                offer.percent === percent && offer.seconds === duration, target.origin);
            const { details } = await tool.execute("auto", { pid, expectedStartTicks, percent, seconds: duration },
                signal, undefined, {} as never);
            if (details.applied === false) throw Error(details.reason || "cgroup v2 trial skipped");
            return { ...details, restored: !!(details.restored && details.removed),
                verified: !!details.ok && details.cpuPct <= percent + 5 };
        }
    };
}
export type Groups = NonNullable<Awaited<ReturnType<typeof detectGroups>>>;

async function trialV1(target: Target, signal: AbortSignal, log: Log) {
    const lock = await acquireCpuOperationLock();
    const { pid, start: expectedStartTicks, percent } = target;
    const group = "dg-auto-" + randomUUID();
    let snapshotId: string | undefined;
    try {
        signal.throwIfAborted();
        const hz = Number(execFileSync("/usr/bin/getconf", ["CLK_TCK"], { encoding: "utf8" }));
        const created = (await createCgroup.execute("auto", { group }, signal, undefined, {} as never)).details as {
            success: boolean; changed?: boolean; message?: string; snapshotId?: string; path: string; policy: { periodUs: number };
        };
        snapshotId = created.snapshotId;
        if (!created.changed || !snapshotId) throw Error(created.message || "group creation failed");
        log("auto_snapshot", { group, snapshotId, pid });
        const quotaUs = Math.round(created.policy.periodUs * percent / 100);
        const quota = await setCpuQuota.execute("auto", { group, snapshotId, quotaUs }, signal, undefined, {} as never);
        if (!quota.details.success) throw Error(JSON.stringify(quota.details));
        const attach = await attachProcess.execute("auto", { group, snapshotId, pid, expectedStartTicks, expectedOrigin: target.origin }, signal, undefined, {} as never);
        if (!attach.details.success) throw Error(JSON.stringify(attach.details));
        const before = await identity(pid), then = performance.now();
        await wait(duration * 1000, undefined, { signal });
        const after = await identity(pid);
        const cpuPct = (after.ticks - before.ticks) * 100000 / (hz * (performance.now() - then));
        const members = await read(created.path, "cgroup.procs");
        const actual = Number(await read(created.path, "cpu.cfs_quota_us"));
        const verified = before.id === target.id && after.id === target.id && members === String(pid) &&
            actual === quotaUs && cpuPct >= 0 && cpuPct <= percent + 5;
        return { verified, pid, percent, cpuPct, quotaUs, snapshotId, restored: true };
    } finally {
        try {
            if (snapshotId) {
                const result = await restoreCgroupPolicy.execute("auto", { snapshotId }, undefined, undefined, {} as never);
                if (!result.details.success) throw Error("recovery_failed " + snapshotId + " " + JSON.stringify(result.details));
                log("auto_restored", { pid, snapshotId });
            }
        } finally { lock.close(); }
    }
}
