import { readFile, stat } from "node:fs/promises";
import { parseCpuMounts } from "../src/policy/cgroup-root.js";
import { inspectV2, trialCpu, unifiedMount } from "../src/tools/cgroupV2.js";

async function check() {
    const mounts = await readFile("/proc/self/mountinfo", "utf8");
    if (parseCpuMounts(mounts).length) {
        console.log("[DG] 已掛載 cgroup v1 CPU，沿用原本的管理根初始化，略過 v2 短測。");
        return;
    }
    if (!unifiedMount(mounts)) throw Error("沒有 cgroup v2 統一掛載");
    const info = await inspectV2();
    if (!info.mounted || !info.canTrial)
        throw Error(info.reason || "請檢查使用者委派、DG_CGROUP_V2_MODE 或 DG_CGROUP_V2_ROOT");
    console.log(`[DG] cgroup v2 ${info.mode} writable=${info.writable} canTrial=${info.canTrial}`);
    const trial = await trialCpu(50, 100);
    const { before, after, membership, dir, empty, removed } = trial;
    const gone = await stat(dir).then(() => false, e => {
        if (e.code === "ENOENT") return true;
        throw e;
    });
    if (!gone || !removed || !empty || !membership.members.includes(membership.pid) ||
        before.max !== "50000 100000" || after.weight !== "100" ||
        !before.stat || !after.stat || !(after.stat.usage_usec > before.stat.usage_usec))
        throw Error("短測未通過，請檢查 " + dir);
    console.log(JSON.stringify(trial));
    console.log("[DG] cgroup v2 已驗證寫入、測試進程歸屬、CPU 計數和清理。");
}

check().catch(error => {
    console.error("[DG] cgroup v2 短測未通過，仍可使用唯讀診斷。", error.stderr?.trim() || error.message);
    process.exitCode = 1;
});
