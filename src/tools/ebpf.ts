import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { policyCheck } from "../policy/guard.js";
import { queryEbpf } from "../core/ebpfQuery.js";

export const getEbpfMetrics = defineTool({
    name: "get_ebpf_metrics",
    label: "eBPF 系统调用与资源诊断",
    description: "只读采集 CPU 调度等待、内存、块 I/O、TCP 和系统调用排行。传入指定 PID 可分析该进程慢调用及内核函数耗时，不传则汇总全系统。默认观察 2 秒。",
    parameters: Type.Object({
        pid: Type.Optional(Type.Integer({ minimum: 1, maximum: 2147483647 })),
        seconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 5 }))
    }, { additionalProperties: false }),
    execute: async (_id, params, signal) => {
        policyCheck("cpu", "get_ebpf_metrics");
        const data = await queryEbpf(params.pid, params.seconds, signal);
        return { content: [{ type: "text", text: JSON.stringify(data) }], details: data };
    }
});
