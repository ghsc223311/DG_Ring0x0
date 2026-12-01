
import { readFile } from "node:fs/promises";
import { Type } from "typebox";
import { defineTool } from "@earendil-works/pi-coding-agent";

import { policyCheck } from "../policy/guard.js";

export const getMemoryInfo = defineTool({
    name: "get_memory_info",
    label: "系统内存信息",
    description: "通过读取 Linux 的 /proc/meminfo，获取系统总内存、可用内存、已使用内存及内存使用率",
    parameters: Type.Object({}),

    execute: async () => {

        policyCheck("memory", "get_memory_info");
        // 读取内核提供的memory info 
        const raw = await readFile(
            "/proc/meminfo",
            "utf-8"
        );

        const values = Object.fromEntries(
            [...raw.matchAll(/^(\w+):\s+(\d+)\s+kB/gm)]
                .map(match => [
                    match[1],
                    Number(match[2])
                ])
        );

        const total = values.MemTotal;
        const available = values.MemAvailable;

        if (!total || available === undefined) {
            throw new Error("内存监测数据无效");
        }
        // 计算内存使用情况
        const data = {
            totalMB: Math.round(total / 1024),
            availableMB: Math.round(available / 1024),
            usedMB: Math.round((total - available) / 1024),
            usage: Number(
                ((total - available) / total * 100)
                    .toFixed(2)
            )
        };

        return {
            content: [{
                type: "text",
                text: JSON.stringify(data, null, 2)
            }],
            details: data
        };
    }
});
