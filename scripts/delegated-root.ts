// Run only as a short-lived, delegated systemd --user service.
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { inspectRoot, mount, read } from "../src/core/cgroupV2Trial.js";

export async function withDelegatedRoot<T>(unit: string,
    action: (info: Awaited<ReturnType<typeof inspectRoot>>) => Promise<T>) {
    const path = (await readFile("/proc/self/cgroup", "utf8")).match(/^0::(.*)$/m)?.[1];
    if (!/^dg-trial-[0-9a-f-]+\.service$/.test(unit) || !path?.endsWith("/" + unit + "/agent"))
        throw Error("Expected a private delegated service with DelegateSubgroup=agent");
    const root = join(mount, path.slice(0, -"/agent".length));
    const initial = await inspectRoot(root);
    if (!initial.controllers.includes("cpu") || !initial.writable)
        throw Error("User service has no delegated CPU controller");
    const add = ["cpu", "memory"].filter(c => initial.controllers.includes(c) && !initial.enabled.includes(c));
    const update = (sign: string) => writeFile(join(root, "cgroup.subtree_control"),
        add.map(c => sign + c).join(" "), { flag: "r+" });
    if (add.length) await update("+");
    let result;
    try {
        const info = await inspectRoot(root);
        if (!info.canTrial) throw Error("Could not enable cpu for delegated children");
        result = await action(info);
    } finally {
        if (add.length) await update("-");
    }
    const restored = await read(root, "cgroup.subtree_control");
    if (initial.enabled.join(" ") !== restored) throw Error("subtree_control restoration failed");
    return { result, subtreeBefore: initial.enabled, subtreeAfter: restored.split(/\s+/).filter(Boolean) };
}
