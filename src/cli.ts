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

    const supervisor = await createSupervisor();

    const rl = createInterface({
        input: stdin,
        output: stdout
    });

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

                await supervisor.prompt(task);

                console.log(
                    "\n[Supervisor]\n",
                    supervisor.getLastAssistantText()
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
