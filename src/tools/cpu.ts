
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
    label: "CPU Information",
    description: "Get CPU model, architecture and logical core count.",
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
    label: "CPU Usage",
    description: "Measure average CPU utilization over one second.",
    parameters: Type.Object({}),

    execute: async () => {

        policyCheck("cpu", "get_cpu_usage");

        const before = cpuTimes();

        await setTimeout(1000);

        const after = cpuTimes();

        const idle = after.idle - before.idle;
        const total = after.total - before.total;

        if (total <= 0) {
            throw new Error("Invalid CPU sample");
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
    label: "System Load",
    description: "Get Linux 1, 5 and 15 minute load averages.",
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
