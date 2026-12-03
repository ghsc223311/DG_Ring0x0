/**
 * 本機管理 CLI；不註冊為 Agent Tool。
 *
 * node --import tsx scripts/cgroup-policy.ts add 12345 23456
 * node --import tsx scripts/cgroup-policy.ts remove 12345
 * node --import tsx scripts/cgroup-policy.ts list
 * node --import tsx scripts/cgroup-policy.ts prune
 * 在任意位置加 --json，可取得機器可讀的結果。
 */

import {
    readCgroupConfiguration,
    readAgentProtection,
    updateBlockedPids,
    pruneAgentRegistrations
} from "../src/policy/cgroup-policy.js";

import { createManagedRoot, listManagedRoot, removeManagedRoot } from "../src/policy/cgroup-root.js";

const supplied = process.argv.slice(2);
const jsonOutput = supplied.includes("--json");
const args = supplied.filter(item => item !== "--json");
const command = args[0] ?? "help";

const help = {
    usage: "node --import tsx scripts/cgroup-policy.ts <add|remove|list|prune|root|help> [PID ...] [--json]",
    commands: {
        add: "加入一個或多個手動 blockedPids",
        remove: "移除手動 blockedPids；內建及啟動自動保護仍然生效",
        list: "查看手動清單、有效自動保護及失效註冊數量",
        prune: "清理已退出或身份已失效的 Agent 註冊，不改手動清單",
        root: "root create [NAME|PATH]、root list、root remove [NAME|PATH] 管理 cgroup 根目錄",
        help: "顯示此說明"
    },
    paths: {
        manual: "config/policy.json",
        automatic: "run/cgroup-agents.json",
        root: "run/cgroup-root.json"
    }
};

function invalid(code: string, message: string): never {
    throw Object.assign(new Error(message), { code });
}

function parsePids(values: string[]): number[] {
    if (!values.length) invalid("MISSING_PID", `${command} 至少需要一個 PID`);
    const pids = values.map(value => {
        if (!/^\d+$/.test(value)) invalid("INVALID_PID", `PID 必須是正整數：${JSON.stringify(value)}`);
        const pid = Number(value);
        if (!Number.isSafeInteger(pid) || pid < 1 || pid > 2147483647) invalid("INVALID_PID", `PID 超出有效範圍：${value}`);
        return pid;
    });
    return [...new Set(pids)].sort((a, b) => a - b);
}

function pidsText(pids: number[]): string {
    return pids.length ? pids.join(", ") : "（空）";
}

function output(value: Record<string, unknown>, lines: string[]): void {
    if (jsonOutput) console.log(JSON.stringify({ success: true, command, ...value }, null, 2));
    else console.log(lines.join("\n"));
}

async function main(): Promise<void> {
    if (["help", "--help", "-h"].includes(command)) {
        if (args.length > 1) invalid("UNEXPECTED_ARGUMENT", "help 不接受額外參數");
        output(help, [
            help.usage,
            "",
            "add 12345 23456    加入手動阻擋清單",
            "remove 12345       從手動阻擋清單移除",
            "list               查看目前清單",
            "prune              清理失效的自動註冊",
            "root create [NAME|PATH]  建立或登記管理根並同步 .env",
            "root list               查看實際 root、記錄和成員",
            "root remove [NAME|PATH]  刪除已登記的空管理根並清理設定（先停 Agent）",
            "",
            "請從專案根目錄執行；add/remove 不會修改自動註冊或其他配置。"
        ]);
        return;
    }

    if (command === "root") {
        const operation = args[1] ?? "list";
        if (operation === "list") {
            if (args.length > 2) invalid("UNEXPECTED_ARGUMENT", "root list 不接受額外參數");
            const result = await listManagedRoot();
            output({ ...result }, [
                `配置 root：${result.configuredRoot ?? "（未設定）"}`,
                `.env root：${result.envRoot ?? "（未設定）"}`,
                `已登記 root：${result.record?.root.path ?? "（未登記）"}`,
                `實際存在：${result.exists}；身份相符：${result.identityMatches}`,
                `直接 PID：${result.pids.join(", ") || "（空）"}`,
                `直接 TID：${result.tids.join(", ") || "（空）"}`,
                `子組：${result.children.join(", ") || "（空）"}`,
                `記錄：${result.recordPath}`,
                ...(result.issue ? [`檢查問題：${result.issue}`] : [])
            ]);
            return;
        }
        if (operation === "create" || operation === "remove") {
            if (args.length > 3) invalid("UNEXPECTED_ARGUMENT", "root create/remove 只接受一個組名或路徑");
            if (operation === "create") {
                const result = await createManagedRoot(args[2]);
                output({ ...result }, [`管理根：${result.root}`, result.created ? "已建立 cgroup。" : "已驗證並登記現有 cgroup。", `已同步 ${result.envPath} 和 ${result.configPath}`, `記錄：${result.recordPath}`]);
            } else {
                const result = await removeManagedRoot(args[2]);
                output({ ...result }, [`管理根：${result.root}`, result.removed ? "已刪除空 cgroup。" : "cgroup 已不存在。", "已移除 .env 與 policy.json 的 root 設定；保留 PID 清單及快照。下次啟動將重新建立預設根。"]);
            }
            return;
        }
        invalid("UNKNOWN_COMMAND", "root 只支援 create、list、remove");
    }

    if (command === "add" || command === "remove") {
        const requestedPids = parsePids(args.slice(1));
        const result = await updateBlockedPids(command, requestedPids);
        output({ ...result, requestedPids }, [
            result.changed ? "手動阻擋清單已更新。" : "手動阻擋清單未變更。",
            `blockedPids：${pidsText(result.blockedPids)}`,
            `配置文件：${result.configPath}`,
            "內建保護及有效的 Agent 自動註冊仍然生效。"
        ]);
        return;
    }

    if (command === "list") {
        if (args.length > 1) invalid("UNEXPECTED_ARGUMENT", "list 不接受 PID 或其他參數");
        const [config, automatic] = await Promise.all([
            readCgroupConfiguration(),
            readAgentProtection()
        ]);
        const automaticProtectedPids = [...new Set(automatic.protectedIdentities.map(identity => identity.pid))].sort((a, b) => a - b);
        const prunableRegistrationCount = automatic.staleRegistrations.filter(item => item.prunable).length;
        const foreignNamespaceRegistrationCount = automatic.staleRegistrations.filter(item => item.staleReason === "different_pid_namespace").length;
        output({
            manualBlockedPids: config.blockedPids,
            automaticProtectedPids,
            activeRegistrations: automatic.activeRegistrations,
            staleRegistrations: automatic.staleRegistrations,
            prunableRegistrationCount,
            foreignNamespaceRegistrationCount,
            configPath: config.configPath,
            configExists: config.configExists,
            runtimePath: automatic.runtimePath,
            builtInProtection: ["PID 1", "Agent 自身", "Agent 祖先進程", "內核線程"]
        }, [
            `手動 blockedPids：${pidsText(config.blockedPids)}`,
            `有效自動保護 PID：${pidsText(automaticProtectedPids)}`,
            `有效 Agent 註冊：${automatic.activeRegistrations.length}`,
            `可清理失效註冊：${prunableRegistrationCount}（可用 prune 清理）`,
            `其他 PID namespace 註冊：${foreignNamespaceRegistrationCount}（保留）`,
            "內建保護：PID 1、Agent 自身及祖先、內核線程。",
            `手動配置：${config.configPath}`,
            `自動記錄：${automatic.runtimePath}`
        ]);
        return;
    }

    if (command === "prune") {
        if (args.length > 1) invalid("UNEXPECTED_ARGUMENT", "prune 不接受 PID 或其他參數");
        const result = await pruneAgentRegistrations();
        output({ ...result }, [
            `已清理 ${result.removedRegistrationIds.length} 筆失效 Agent 註冊。`,
            `剩餘註冊：${result.remainingRegistrations}`,
            `自動記錄：${result.runtimePath}`,
            "手動 blockedPids 保留不變。"
        ]);
        return;
    }

    invalid("UNKNOWN_COMMAND", `未知命令：${JSON.stringify(command)}；請使用 add、remove、list、prune、root 或 help`);
}

try {
    await main();
} catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "ERROR";
    const message = error instanceof Error ? error.message : String(error);
    if (jsonOutput) console.error(JSON.stringify({ success: false, command, code, message }, null, 2));
    else console.error(`[Cgroup Policy] ${code}: ${message}`);
    process.exitCode = 1;
}
