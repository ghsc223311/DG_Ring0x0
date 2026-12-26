import "../src/core/requireRoot.js";
import { readFile } from "node:fs/promises";
import { inspectV2, unifiedMount } from "../src/tools/cgroupV2.js";
/** 新的啟動 preload：先完成管理根初始化，再登記 Agent PID。 */
import { parseCpuMounts, initializeRootLocked, withRootLifecycleLock } from "../src/policy/cgroup-root.js";

const projectDir = process.cwd();
try {
    const mounts = await readFile("/proc/self/mountinfo", "utf8");
    if (!parseCpuMounts(mounts).length && unifiedMount(mounts)) {
        const info = await inspectV2();
        if (info.mounted && info.canTrial) {
            console.log(`[Cgroup v2] ${info.mode} 可進行隔離 CPU 短測 (canTrial=true)`);
        } else {
            console.warn("[Cgroup v2] 隔離短測不可用 (canTrial=false)，既有 PID 權限另查", info.reason || "請檢查使用者委派設定");
        }
        await import("./protect-agent.js");
    } else await withRootLifecycleLock(projectDir, async () => {
        const result = await initializeRootLocked(projectDir);
        console.log(`[Cgroup Root] ${result.created ? "已建立" : "已確認"} ${result.root}`);
        console.log(`[Cgroup Root] 已同步 .env、config/policy.json；記錄：${result.recordPath}`);
        // Same Node process; the previous preload registers its real PID and ancestors.
        await import("./protect-agent.js");
    });
} catch (error) {
    console.error(`[Cgroup Startup] ${error instanceof Error ? error.message : String(error)}；未啟動 Agent，請處理後重試。`);
    process.exit(1);
}
