import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, mkdir, readFile, realpath, rmdir, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

export const mount = "/sys/fs/cgroup";
export const read = async (dir: string, name: string) => (await readFile(join(dir, name), "utf8")).trim();
const optional = (dir: string, name: string) => read(dir, name).catch(e => {
    if (e.code === "ENOENT" || e.code === "EOPNOTSUPP") return null;
    throw e;
});

export function unifiedMount(info: string) {
    return info.split("\n").some(line => line.includes(" - cgroup2 ") && line.split(" ")[4] === mount);
}

export async function inspectRoot(dir: string) {
    const root = resolve(dir);
    if ((root !== mount && !root.startsWith(mount + "/")) || await realpath(root) !== root)
        throw Error("Invalid DG_CGROUP_V2_ROOT");
    const controllers = (await read(root, "cgroup.controllers")).split(/\s+/).filter(Boolean);
    const enabled = (await read(root, "cgroup.subtree_control")).split(/\s+/).filter(Boolean);
    const writable = await access(root, constants.W_OK | constants.X_OK).then(() => true, () => false);
    const canTrial = (root !== mount || process.geteuid?.() === 0) && controllers.includes("cpu") && enabled.includes("cpu") && writable;
    return { mounted: true as const, root, controllers, enabled, writable, canTrial };
}

export async function cpuState(dir: string) {
    const [max, weight, stat, pressure, memoryMax, memoryCurrent] = await Promise.all(
        ["cpu.max", "cpu.weight", "cpu.stat", "cpu.pressure", "memory.max", "memory.current"]
            .map(name => optional(dir, name)));
    return { max, weight, stat: stat === null ? null : Object.fromEntries(stat.split("\n").map(line => {
        const [key, value] = line.split(/\s+/);
        return [key, Number(value)];
    })), pressure, memoryMax, memoryCurrent };
}

export function checkLimits(percent: number, weight: number) {
    if (!Number.isInteger(percent) || percent < 1 || percent > 100 ||
        !Number.isInteger(weight) || weight < 1 || weight > 10000) throw Error("Invalid CPU limits");
}

// Only this one-second worker moves. Never accept a command or PID from a model.
const worker = `
const fs = require("node:fs");
const original = fs.readFileSync("/proc/self/cgroup", "utf8").trim();
fs.writeFileSync("cgroup.procs", "0", {flag: "r+"});
const members = fs.readFileSync("cgroup.procs", "utf8").trim().split(/\\s+/).map(Number);
if (!members.includes(process.pid)) throw Error("Worker absent from cgroup.procs");
const current = fs.readFileSync("/proc/self/cgroup", "utf8").trim();
console.log(JSON.stringify({pid: process.pid, original, current, members}));
const end = performance.now() + 1000;
while (performance.now() < end) {}
`;

export async function runTrial(root: string, percent: number, weight: number, signal?: AbortSignal) {
    checkLimits(percent, weight);
    const info = await inspectRoot(root);
    if (!info.canTrial) throw Error("Need a delegated DG_CGROUP_V2_ROOT with +cpu");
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
        // Wait for close before rmdir, even on cancellation.
        const pending = promisify(execFile)(process.execPath, ["-e", worker], {
            cwd: dir, env: {}, timeout: 5000, killSignal: "SIGKILL"
        });
        const stop = () => { pending.child.kill("SIGKILL"); };
        signal?.addEventListener("abort", stop, { once: true });
        let membership;
        try {
            const { stdout } = await pending;
            membership = JSON.parse(stdout);
        } finally { signal?.removeEventListener("abort", stop); }
        signal?.throwIfAborted();
        const after = await cpuState(dir);
        const empty = (await read(dir, "cgroup.procs")) === "";
        if (!empty) throw Error("Trial group still populated");
        return { dir, before, after, membership, empty, removed: true };
    } finally {
        await rmdir(dir);
    }
}
