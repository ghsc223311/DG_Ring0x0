import {
    getCpuInfo,
    getCpuUsage,
    getLoadAverage
} from "./cpu.js";

import {
    detectCgroup,
    listCgroups,
    listProcesses,
    getProcessInfo,
    getProcessCgroup,
    createCgroup,
    listCgroupProcesses,
    attachProcess,
    detachProcess,
    removeCgroup,
    getCpuPeriod,
    getCpuQuota,
    setCpuQuota,
    getCpuShares,
    setCpuShares,
    getCgroupCpuUsage,
    getCgroupCpuStats,
    snapshotCgroupPolicy,
    restoreCgroupPolicy
} from "./cgroup.js"

import {
    getMemoryInfo
} from "./memory.js";

import { getSchedExtStatus } from "./schedExt.js";
import { getEbpfMetrics } from "./ebpf.js";
import { planCpuBackend } from "./cpuBackend.js";

export const cpuTools = [
    // 系統 CPU 資訊
    getCpuInfo,
    getCpuUsage,
    getLoadAverage,
    getSchedExtStatus,
    getEbpfMetrics,
    planCpuBackend,

    // Cgroup 環境與進程查詢
    detectCgroup,
    listCgroups,
    listProcesses,
    getProcessInfo,
    getProcessCgroup,
    listCgroupProcesses,

    // 控制組與進程管理
    createCgroup,
    attachProcess,
    detachProcess,
    removeCgroup,

    // CPU 配額與權重
    getCpuPeriod,
    getCpuQuota,
    setCpuQuota,
    getCpuShares,
    setCpuShares,

    // CPU 使用率與限流統計
    getCgroupCpuUsage,
    getCgroupCpuStats,

    // 策略快照與恢復
    snapshotCgroupPolicy,
    restoreCgroupPolicy
];

import { network, sockets, tcp, security, kernel, processControls, swap, paging } from "./diagnostics.js";

export const memoryTools = [getMemoryInfo, swap, paging];
export const networkTools = [network, sockets, tcp];
export const securityTools = [security, kernel, processControls];
export const diagnosticCpuTools = [getCpuInfo, getCpuUsage, getLoadAverage, getSchedExtStatus];

import { detectV2, getV2Cpu, getV2Process, trialV2 } from "./cgroupV2.js";
import { inspectPidV2, listLimitsV2, limitPidV2, type ConfirmLimit } from "./cgroupV2Pid.js";
export const cpuV2Tools = (confirm?: ConfirmLimit) =>
    [...diagnosticCpuTools, getEbpfMetrics, detectV2, getV2Cpu, getV2Process, trialV2, inspectPidV2, listLimitsV2, limitPidV2(confirm)];
