// Only freshly spawned benchmark children enter the new group.
import { readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";

const [, , scenario, dir, cpu] = process.argv;
if (scenario === "share") execFileSync("taskset", ["-pc", cpu, String(process.pid)]);
writeFileSync(dir + "/cgroup.procs", "0", { flag: "r+" });
if (!readFileSync(dir + "/cgroup.procs", "utf8").trim().split(/\s+/).includes(String(process.pid)))
    throw Error("cgroup membership verification failed");

if (scenario === "share") {
    const now = () => Number(process.hrtime.bigint() / 1000000n);
    const gate = once(process, "message");
    process.send("ready");
    const [start] = await gate;
    process.disconnect();
    await sleep(Math.max(0, start - now()));
    const initial = process.cpuUsage();
    const began = now();
    while (now() < start + 1500) { /* compete on the same logical CPU */ }
    const used = process.cpuUsage(initial);
    console.log(JSON.stringify({ cpuMs: (used.user + used.system) / 1000, began, ended: now() }));
} else {
    await import("./workload.mjs");
}
