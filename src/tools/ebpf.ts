import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { policyCheck } from "../policy/guard.js";
import { queryEbpf } from "../core/ebpfQuery.js";
import { ebpfReport } from "../core/ebpfReport.js";

export const getEbpfMetrics = defineTool({
    name: "get_ebpf_metrics",
    label: "eBPF 系统调用与资源诊断",
    description: "只读采集每核 CPU 利用率、调度等待分布、内存、块 I/O、TCP 和系统调用排行。指定 PID 可看目标占用率、亲和性、最近运行核心、抢占迁移和慢调用。默认观察 2 秒，阈值占比见 thresholds。",
    parameters: Type.Object({
        includeTop: Type.Optional(Type.Boolean({ description: "仅需进程排行时启用全进程扫描，返回 CPU 和磁盘 I/O 前十的 PID 与计数。" })),
        pid: Type.Optional(Type.Integer({ minimum: 1, maximum: 2147483647 })),
        seconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 5 }))
    }, { additionalProperties: false }),
    execute: async (_id, params, signal) => {
        policyCheck("cpu", "get_ebpf_metrics");
        const data = await queryEbpf(params.pid, params.seconds, signal, params.includeTop === true);
        const text = "samples" in data ? ebpfReport(data) : JSON.stringify(data);
        return { content: [{ type: "text", text }], details: data };
    }
});
