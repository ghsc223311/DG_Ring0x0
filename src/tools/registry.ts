import {
    getCpuInfo,
    getCpuUsage,
    getLoadAverage
} from "./cpu.js";

import {
    getMemoryInfo
} from "./memory.js";

export const cpuTools = [
    getCpuInfo,
    getCpuUsage,
    getLoadAverage
];

export const memoryTools = [
    getMemoryInfo
];
