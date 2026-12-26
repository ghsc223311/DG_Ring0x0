import "dotenv/config";

import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";

import { createSupervisor } from "./agents/supervisor.js";

async function main() {

    console.log(`
╔══════════════════════════════════════╗
║           DG_Ring0x0 v0.1.0           ║
║    Adaptive Resource Management     ║
║       Supervisor Agent Runtime      ║
╚══════════════════════════════════════╝
    `);

    let offered = false;
    const supervisor = await createSupervisor(async ({ mode, weight, pid, name, percent, seconds, sudo, cpuPct }) => {
        if (offered || !stdin.isTTY || !stdout.isTTY) return false;
        offered = true;
        console.log("\n[CPU] PID", pid, JSON.stringify(name), "目前單核用量", cpuPct + "%");
        if (mode === "release") console.log("解除此 PID 的 DG 限額並移回原組。");
        else {
            console.log("單核配額 " + percent + "%，權重 " + weight + "。新子進程會繼承限制。");
            console.log(mode === "hold" ? "持續生效，關閉 CLI 後仍保留，須另行解除。" : seconds + " 秒後移回原組。");
        }
        if (sudo) console.log("確認後由 sudo 執行已安裝的 PID 工具。");
        const answer = await rl.question("輸入 " + pid + " 確認，直接 Enter 取消 > ");
        if (answer.trim() !== String(pid)) return false;
        // Release the terminal while sudo owns it. No password goes through readline or the model.
        rl.pause();
        stdin.setRawMode(false);
        return true;
    });

    const rl = createInterface({ input: stdin, output: stdout });
    try {

        while (true) {

            const input = await rl.question(
                "\nDG_Ring0x0 > "
            );

            const task = input.trim();

            if (task === "exit" || task === "quit") {
                break;
            }

            if (!task) {
                continue;
            }

            try {

                offered = false;
                let answer: string;
                try { answer = await supervisor.prompt(task); }
                finally {
                    if (offered && stdin.isTTY) {
                        stdin.setRawMode(true);
                        rl.resume();
                    }
                }

                console.log(
                    "\n[Supervisor]\n",
                    answer
                );

            } catch (error) {
                console.error("[Error]", error);
            }
        }

    } finally {
        rl.close();
        supervisor.dispose();
    }
}

main().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
