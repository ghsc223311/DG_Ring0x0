import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { policyCheck } from "../policy/guard.js";

export function totals(raw: string) {
    const counts = [0, 0, 0, 0, 0, 0];
    let interfaces = 0;
    for (const line of raw.trim().split("\n").slice(2)) {
        const [name, counters] = line.split(":");
        if (name.trim() === "lo") continue;
        const fields = counters.trim().split(/\s+/).map(Number);
        [0, 2, 3, 8, 10, 11].forEach((index, i) => {
            if (!Number.isSafeInteger(fields[index])) throw new Error("Invalid network sample");
            counts[i] += fields[index];
        });
        interfaces++;
    }
    return { counts, interfaces };
}

export const network = defineTool({
    name: "get_network_delta", label: "Network counters",
    description: "讀取一秒內非回環介面的總收發位元組、錯誤與丟包增量。",
    parameters: Type.Object({}),
    execute: async () => {
        policyCheck("network", "get_network_delta");
        const sample = async () => totals(await readFile("/proc/net/dev", "utf8"));
        const startedAt = new Date().toISOString();
        const start = performance.now();
        const a = await sample();
        await sleep(1000);
        const b = await sample();
        const delta = b.counts.map((n, i) => n - a.counts[i]);
        if (!a.interfaces || a.interfaces !== b.interfaces || delta.some(n => n < 0)) {
            throw new Error("No stable network sample");
        }
        const [rxBytes, rxErrors, rxDrops, txBytes, txErrors, txDrops] = delta;
        const details = { startedAt, sampleMs: Math.round(performance.now() - start), rxBytes, rxErrors, rxDrops, txBytes, txErrors, txDrops };
        return { details, content: [{ type: "text", text: JSON.stringify(details) }] };
    }
});

export const security = defineTool({
    name: "get_security_status", label: "Local controls",
    description: "唯讀查詢 SELinux 強制模式和 ASLR 狀態，無法讀取時為 null。",
    parameters: Type.Object({}),
    execute: async () => {
        policyCheck("security", "get_security_status");
        const read = async (path: string) => readFile(path, "utf8").then(s => s.trim()).catch(() => null);
        const details = {
            selinuxEnforce: await read("/sys/fs/selinux/enforce"),
            randomizeVaSpace: await read("/proc/sys/kernel/randomize_va_space")
        };
        return { details, content: [{ type: "text", text: JSON.stringify(details) }] };
    }
});

function probe(role: string, name: string, description: string, collect: () => Promise<unknown>) {
    return defineTool({
        name, label: name, description, parameters: Type.Object({}),
        execute: async () => {
            policyCheck(role, name);
            const details = await collect();
            return { details, content: [{ type: "text", text: JSON.stringify(details) }] };
        }
    });
}

function counters(data: string, keys: string[]) {
    const values = Object.fromEntries(data.trim().split("\n").map(line => line.replace(":", "").split(/\s+/)));
    return Object.fromEntries(keys.map(key => [key, values[key] === undefined ? null : Number(values[key])]));
}

export const swap = probe("memory", "get_swap_info", "查詢交換區與快取容量，單位 KiB", async () =>
    counters(await readFile("/proc/meminfo", "utf8"), ["SwapTotal", "SwapFree", "Cached", "Dirty", "Writeback"]));

export const paging = probe("memory", "get_paging_delta", "測量一秒換頁、重大缺頁與 OOM 次數增量", async () => {
    const keys = ["pswpin", "pswpout", "pgmajfault", "oom_kill"];
    const sample = async () => counters(await readFile("/proc/vmstat", "utf8"), keys);
    const start = performance.now();
    const a = await sample();
    await sleep(1000);
    const b = await sample();
    return { sampleMs: Math.round(performance.now() - start), ...Object.fromEntries(keys.map(k => {
        const x = a[k], y = b[k];
        return [k, x === null || y === null || y < x ? null : y - x];
    })) };
});

export const sockets = probe("network", "get_socket_summary", "本機 socket 使用量與 TCP TIME_WAIT 計數", async () => {
    const text = await readFile("/proc/net/sockstat", "utf8");
    function count(group: string, field: string) {
        const parts = text.split("\n").find(s => s.startsWith(group + ":"))?.split(/\s+/) ?? [];
        const index = parts.indexOf(field);
        return index < 0 ? null : Number(parts[index + 1]);
    }
    return { sockets: count("sockets", "used"), tcpInUse: count("TCP", "inuse"),
        tcpTimeWait: count("TCP", "tw"), udpInUse: count("UDP", "inuse") };
});

export const tcp = probe("network", "get_tcp_stats", "本機 TCP 當前連線及累積錯誤、重傳統計", async () => {
    const [names, values] = (await readFile("/proc/net/snmp", "utf8")).split("\n")
        .filter(line => line.startsWith("Tcp:")).map(line => line.split(/\s+/));
    return Object.fromEntries(["CurrEstab", "OutSegs", "RetransSegs", "InErrs"].map(k =>
        [k, names.includes(k) ? Number(values[names.indexOf(k)]) : null]));
});

export const kernel = probe("security", "get_kernel_restrictions", "查核核心日誌、指標與追蹤限制", async () => {
    const keys = ["dmesg_restrict", "kptr_restrict", "yama/ptrace_scope"];
    return Object.fromEntries(await Promise.all(keys.map(async key => [key,
        await readFile("/proc/sys/kernel/" + key, "utf8").then(s => s.trim()).catch(() => null)])));
});

export const processControls = probe("security", "get_runtime_controls", "查核本 Agent 進程的 seccomp 與 NoNewPrivs", async () => ({
    scope: "agent_self", pid: process.pid,
    ...counters(await readFile("/proc/self/status", "utf8"), ["NoNewPrivs", "Seccomp", "Seccomp_filters"])
}));
