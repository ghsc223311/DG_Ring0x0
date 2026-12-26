
import os from "node:os";
import { setTimeout } from "node:timers/promises";
import { Type } from "typebox";
import { defineTool } from "@earendil-works/pi-coding-agent";

import { policyCheck } from "../policy/guard.js";

function cpuTimes() {
    return os.cpus().reduce(
        (acc, cpu) => {
            acc.idle += cpu.times.idle;

            acc.total += Object.values(cpu.times)
                .reduce((a, b) => a + b, 0);

            return acc;
        },
        { idle: 0, total: 0 }
    );
}

export const getCpuInfo = defineTool({
    name: "get_cpu_info",
    label: "CPU 使用率",
    description: "获取 CPU 型号、架构及逻辑核心数",
    parameters: Type.Object({}),

    execute: async () => {

        policyCheck("cpu", "get_cpu_info");

        const data = {
            architecture: os.arch(),
            platform: os.platform(),
            model: os.cpus()[0]?.model,
            logicalCores: os.cpus().length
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

export const getCpuUsage = defineTool({
    name: "get_cpu_usage",
    label: "CPU 使用率",
    description: "通过采集间隔为一秒的两组 CPU 时间数据，计算当前系统所有逻辑核心的平均 CPU 使用率",
    parameters: Type.Object({}),

    execute: async () => {

        policyCheck("cpu", "get_cpu_usage");

        const before = cpuTimes();

        await setTimeout(1000);

        const after = cpuTimes();

        const idle = after.idle - before.idle;
        const total = after.total - before.total;

        if (total <= 0) {
            throw new Error("CPU 采样数据无效");
        }

        const usage = (1 - idle / total) * 100;

        const data = {
            usage: Number(usage.toFixed(2)),
            unit: "percent",
            sampleMs: 1000
        };

        return {
            content: [{
                type: "text",
                text: JSON.stringify(data)
            }],
            details: data
        };
    }
});

export const getLoadAverage = defineTool({
    name: "get_load_average",
    label: "系统平均负载",
    description: "读取 Linux 1、5、15 分钟平均负载，包含运行中、可运行和不可中断睡眠任务，不等同于 CPU 使用率或当前排队数量。",
    parameters: Type.Object({}),

    execute: async () => {

        policyCheck("cpu", "get_load_average");

        const [one, five, fifteen] = os.loadavg();

        const data = {
            load1: one,
            load5: five,
            load15: fifteen
        };

        return {
            content: [{
                type: "text",
                text: JSON.stringify(data)
            }],
            details: data
        };
    }
});
