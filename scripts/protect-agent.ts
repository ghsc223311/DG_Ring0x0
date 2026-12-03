/**
 * Agent 啟動前的 preload。必須先載入 tsx，再載入此檔：
 * node --env-file=.env --import tsx --import ./scripts/protect-agent.ts src/cli.ts
 *
 * 正常自然退出時註銷；不接管 SIGINT / SIGTERM。
 * 異常退出留下的記錄由身份檢查判定失效，可用 policy CLI 的 prune 清理。
 */

import {
    registerCurrentAgent,
    unregisterAgent
} from "../src/policy/cgroup-policy.js";

// 固定本次註冊使用的專案目錄，避免主程式之後 chdir 導致清理錯地方。
const projectDir = process.cwd();

let registration: Awaited<ReturnType<typeof registerCurrentAgent>>;
try {
    registration = await registerCurrentAgent(projectDir);
} catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await new Promise<void>(resolve => {
        process.stderr.write(`[Agent Protection] 自動保護註冊失敗，未啟動 Agent：${message}\n`, () => resolve());
    });
    process.exit(1);
}

console.log(`[Agent Protection] Agent PID ${registration.pid} 已註冊，自動保護 PID：${registration.protectedPids.join(", ")}`);

// beforeExit 可排入非同步 I/O；once 確保清理 I/O 結束後不會再次註銷。
process.once("beforeExit", () => {
    void unregisterAgent(registration.registrationId, projectDir).catch(error => {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`[Agent Protection] 自動記錄清理失敗：${message}；退出後該記錄會失效，可稍後執行 prune。`);
        if (Number(process.exitCode ?? 0) === 0) process.exitCode = 1;
    });
});
