//用来读取当前运行的内核版本，是否支持sched_ext，以及sched_ext的启用状态和调度器名称。
import { readFile } from "node:fs/promises";
import { platform, release } from "node:os";
import { gunzipSync } from "node:zlib";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { policyCheck } from "../policy/guard.js";

const schedExtDir = "/sys/kernel/sched_ext";
// 读取可选文件，如果文件不存在或无法访问，则返回 null
async function readOptionalFile(path: string): Promise<Buffer | null> {
    try {
        return await readFile(path);
    } catch (error) {
        if (
            error instanceof Error &&
            "code" in error &&
            ["ENOENT", "EACCES", "EPERM"].includes(String(error.code))
        ) {
            return null;
        }

        throw error;
    }
}
// 解析内核配置文件，判断是否支持 sched_ext
function parseKernelConfig(
    config: string
): "supported" | "unsupported" | "unknown" {
    const lines = config.split(/\r?\n/);

    if (lines.includes("CONFIG_SCHED_CLASS_EXT=y")) {
        return "supported";
    }

    if (lines.includes("# CONFIG_SCHED_CLASS_EXT is not set")) {
        return "unsupported";
    }

    return "unknown";
}

async function detectKernelSupport(kernelRelease: string) {
    if (platform() !== "linux") {
        return "unknown";
    }

    const compressedConfig = await readOptionalFile("/proc/config.gz");
    if (compressedConfig) {
        const support = parseKernelConfig(
            gunzipSync(compressedConfig).toString("utf8")
        );
        if (support !== "unknown") {
            return support;
        }
    }

    const bootConfig = await readOptionalFile(`/boot/config-${kernelRelease}`);
    return bootConfig ? parseKernelConfig(bootConfig.toString("utf8")) : "unknown";
}
export async function readSchedExtField(field: "state" | "root/ops" | "enable_seq" | "switch_all"): Promise<string | null> {
    const value = await readOptionalFile(`${schedExtDir}/${field}`);
    return value?.toString("utf8").trim() || null;
}

export async function readSchedExtStatus() {
    const rawState = await readSchedExtField("state");
    const state: "enabled" | "disabled" | "unknown" =
        rawState === "enabled" || rawState === "disabled" ? rawState : "unknown";
    const kernelRelease = release();
    return {
        kernelRelease,
        support: state === "unknown" ? await detectKernelSupport(kernelRelease) : "supported" as const,
        state,
        scheduler: state === "enabled" ? await readSchedExtField("root/ops") : null
    };
}

//是否支持sched_ext
export const getSchedExtStatus = defineTool({
    name: "get_sched_ext_status",
    label: "sched_ext 调度状态",
    description: "读取当前 Linux 内核的 sched_ext 启用状态和调度器名称。",
    parameters: Type.Object({}),

    execute: async () => {
        policyCheck("cpu", "get_sched_ext_status");

        const data = await readSchedExtStatus();

        return {
            content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
            details: data
        };
    }
});
