/**
 * DG-Ring0x0 — cgroup v1 CPU Tools
 *
 * 沿用專案 defineTool + TypeBox + policyCheck("cpu", toolName) 的格式。
 * 接入 Agent 前，將下面的 tool names 加入 guard.ts 的 cpu 白名單。
 *
 * 預設採用 PID blocklist：不需 DG_CGROUP_ALLOWED_PIDS，該舊設定不再生效。
 * 可選 config/policy.json：{"blockedPids": [12345, 12346]}。
 * 每次操作重新讀取；PID 1、Agent 自身、祖先進程及 kernel thread 固定保護。
 * 工具不提供修改阻擋清單的入口；expectedStartTicks 身份核對仍然保留。
 * scripts/protect-agent.ts 可在啟動時把 Agent 身份登記到 run/cgroup-agents.json，
 * 同專案的其他工具進程也會保護仍存活的已註冊 Agent 及其祖先。
 *
 * 自動發現 v1 CPU 掛載，管理根預設為 <CPU mount>/dg-ring0x0。
 * scripts/start-agent.ts 啟動時建立並登記管理根；舊入口仍可由 create_cgroup 初始化。
 * detect/list 等查詢不建立目錄。
 * root、stateDir 可在上述 JSON 設定為絕對路徑；也兼容可選的
 * DG_CGROUP_ROOT / DG_CGROUP_STATE_DIR。未設定 stateDir 時使用
 * ~/.local/state/dg-ring0x0/cgroup，目錄 0700、快照 0600。
 *
 * 一個管理子樹只交由一個 Agent 進程管理。mutex 防止本進程交錯寫入，
 * 不代替 systemd delegation，也不能完全消除其他 root 管理者或 PID 的競態。
 * 本版不修改 Period/Burst，不殺進程，不掛載控制器；只配置自己的管理子樹。
 * blocklist 限制新接管和組配置；已記錄的進程歸屬恢復仍可執行。
 */

import fs from "node:fs/promises";
import { constants } from "node:fs";
import { homedir, hostname } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import { defineTool } from "@earendil-works/pi-coding-agent";

import { policyCheck } from "../policy/guard.js";
import { readCgroupConfiguration, readAgentProtection } from "../policy/cgroup-policy.js";

// -----------------------------------------------------------------------------
// 共用型別、參數及 Tool 結果
// -----------------------------------------------------------------------------

const CGROUP_V1_MAGIC = 0x27e0eb;
const GROUP_PATTERN = "^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$";
const UUID_PATTERN = "^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$";
const Group = Type.String({ pattern: GROUP_PATTERN, description: "管理子樹內的單層組名，例如 compile；不要傳入路徑" });
const Pid = Type.Integer({ minimum: 2, maximum: 2147483647 });
const ReadPid = Type.Integer({ minimum: 1, maximum: 2147483647 });
const StartTicks = Type.String({ pattern: "^\\d+$", description: "先查詢 get_process_info，再原樣傳入返回的 startTicks；不要自行猜測" });
const SnapshotId = Type.String({ pattern: UUID_PATTERN });
const GroupParams = Type.Object({ group: Group }, { additionalProperties: false });
const MutationParams = { group: Group, snapshotId: Type.Optional(SnapshotId) };

class CgroupError extends Error {
    constructor(public code: string, message: string, public extra: Record<string, unknown> = {}) {
        super(message);
    }
}

function fail(code: string, message: string, extra: Record<string, unknown> = {}): never {
    throw new CgroupError(code, message, extra);
}

function errno(error: unknown): string {
    return typeof error === "object" && error !== null && "code" in error ? String(error.code) : "ERROR";
}

let mutationQueue: Promise<void> = Promise.resolve();

async function exclusive<T>(action: () => Promise<T>): Promise<T> {
    const previous = mutationQueue;
    let release!: () => void;
    mutationQueue = new Promise<void>(resolve => { release = resolve; });
    await previous;
    try { return await action(); } finally { release(); }
}

async function invoke(name: string, action: () => Promise<object>, mutation = false, signal?: AbortSignal) {
    try {
        policyCheck("cpu", name);
        const run = async () => { signal?.throwIfAborted(); return action(); };
        const data = { success: true, ...(await (mutation ? exclusive(run) : run())) };
        return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }], details: data };
    } catch (error) {
        const data = {
            success: false,
            code: errno(error),
            message: error instanceof Error ? error.message : String(error),
            ...(error instanceof CgroupError ? error.extra : {})
        };
        return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }], details: data, isError: true };
    }
}

function integer(value: string, label: string): number {
    if (!/^-?\d+$/.test(value)) fail("INVALID_DATA", `${label} 不是整數`);
    const result = Number(value);
    if (!Number.isSafeInteger(result)) fail("INVALID_DATA", `${label} 超出安全整數範圍`);
    return result;
}

function groupName(value: string): string {
    if (!new RegExp(GROUP_PATTERN).test(value)) fail("INVALID_GROUP", "group 只接受 1–64 位英文、數字、底線或連字號；不能傳路徑");
    return value;
}

function validPid(pid: number) {
    if (!Number.isSafeInteger(pid) || pid < 1 || pid > 2147483647) fail("INVALID_PID", "PID 必須是有效的正整數");
}

function inside(parent: string, child: string): boolean {
    const relative = path.relative(parent, child);
    return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

// -----------------------------------------------------------------------------
// Controller / cgroupfs 探測。只處理本 namespace 可直接映射、mount root 為 / 的 v1。
// -----------------------------------------------------------------------------

interface Mount { target: string; root: string; type: string; controllers: string[]; readOnly: boolean }
interface Directory { path: string; dev: string; ino: string }
interface Context { mount: Mount; root: Directory; bootId: string; pidNamespace: string; mountNamespace: string; stateDir: string }

const configuration = readCgroupConfiguration;

function unescapeMount(value: string): string {
    return value.replace(/\\(040|011|012|134)/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));
}

async function mounts(): Promise<Mount[]> {
    if (process.platform !== "linux") fail("UNSUPPORTED_OS", "cgroup Tools 只能在 Linux 上執行");
    const raw = await fs.readFile("/proc/self/mountinfo", "utf8");
    return raw.trim().split("\n").flatMap(line => {
        const separator = line.indexOf(" - ");
        if (separator < 0) return [];
        const left = line.slice(0, separator).split(" ");
        const right = line.slice(separator + 3).split(" ");
        if (left.length < 6 || right.length < 3 || !["cgroup", "cgroup2"].includes(right[0])) return [];
        return [{ target: unescapeMount(left[4]), root: unescapeMount(left[3]), type: right[0],
            controllers: right[0] === "cgroup" ? right[2].split(",") : [],
            readOnly: left[5].split(",").includes("ro") || right[2].split(",").includes("ro") }];
    });
}

async function directory(location: string): Promise<Directory> {
    const link = await fs.lstat(location);
    if (link.isSymbolicLink() || !link.isDirectory()) fail("INVALID_PATH", `目標不是實際目錄：${location}`);
    const actual = await fs.realpath(location);
    if (actual !== location) fail("INVALID_PATH", `路徑包含符號鏈接或非正規部分：${location}`);
    if ((await fs.statfs(actual)).type !== CGROUP_V1_MAGIC) fail("NOT_CGROUP_V1", `不是 cgroup v1 文件系統：${actual}`);
    const stat = await fs.stat(actual, { bigint: true });
    return { path: actual, dev: String(stat.dev), ino: String(stat.ino) };
}

async function sameDirectory(expected: Directory): Promise<void> {
    const actual = await directory(expected.path);
    if (actual.dev !== expected.dev || actual.ino !== expected.ino) fail("CGROUP_REPLACED", `控制組已被替換：${expected.path}`);
}

async function rootPlan(detected?: Mount[]) {
    const config = await configuration();
    const configured = config.root ?? process.env.DG_CGROUP_ROOT;
    if (configured !== undefined && !path.isAbsolute(configured)) fail("INVALID_CONFIG", "管理根目錄必須是絕對路徑");
    const candidates = (detected ?? await mounts()).filter(m => m.type === "cgroup" && m.controllers.includes("cpu") && (!configured || inside(m.target, path.resolve(configured))));
    candidates.sort((a, b) => configured ? b.target.length - a.target.length :
        Number(a.root !== "/") - Number(b.root !== "/") || Number(a.readOnly) - Number(b.readOnly) ||
        Number(b.controllers.includes("cpuacct")) - Number(a.controllers.includes("cpuacct")) || a.target.localeCompare(b.target));
    const mount = candidates[0];
    if (!mount) fail("CPU_V1_UNAVAILABLE", "沒有可用的 cgroup v1 CPU 掛載，或指定根目錄不屬於該層級");
    if (mount.root !== "/") fail("UNSUPPORTED_MOUNT_ROOT", "本版不寫入 mount root 非 / 的子樹掛載；避免 namespace 路徑映射錯誤");
    if (mount.readOnly) fail("READ_ONLY_MOUNT", "CPU Controller 掛載為唯讀");
    const rootPath = path.resolve(configured ?? path.join(mount.target, "dg-ring0x0"));
    if (rootPath === mount.target) fail("ROOT_FORBIDDEN", "管理子樹不能設為 CPU Controller 的根目錄");
    await directory(mount.target);
    return { mount, rootPath, config,
        stateDir: path.resolve(config.stateDir ?? process.env.DG_CGROUP_STATE_DIR ?? path.join(homedir(), ".local/state/dg-ring0x0/cgroup")) };
}

async function context(initializeRoot = false): Promise<Context> {
    const plan = await rootPlan();
    let root: Directory;
    try { root = await directory(plan.rootPath); }
    catch (error) {
        if (errno(error) !== "ENOENT") throw error;
        if (!initializeRoot) fail("ROOT_NOT_INITIALIZED", "管理根尚未建立；create_cgroup 會自動初始化", { root: plan.rootPath });
        // 只建立一層管理根；先驗證父目錄確實是 CPU cgroupfs，不使用 recursive mkdir。
        const parent = await directory(path.dirname(plan.rootPath));
        await sameDirectory(parent);
        try { await fs.mkdir(plan.rootPath); }
        catch (mkdirError) { if (errno(mkdirError) !== "EEXIST") throw mkdirError; }
        root = await directory(plan.rootPath);
    }
    const [bootId, pidNamespace, mountNamespace] = await Promise.all([
        fs.readFile("/proc/sys/kernel/random/boot_id", "utf8"),
        fs.readlink("/proc/self/ns/pid"), fs.readlink("/proc/self/ns/mnt")
    ]);
    return { mount: plan.mount, root, bootId: bootId.trim(), pidNamespace, mountNamespace, stateDir: plan.stateDir };
}

async function groupDirectory(ctx: Context, name: string): Promise<Directory> {
    await sameDirectory(ctx.root);
    return directory(path.join(ctx.root.path, groupName(name)));
}

function hierarchyPath(ctx: Context, location: string): string {
    if (!inside(ctx.mount.target, location)) fail("OUTSIDE_HIERARCHY", "路徑不在 CPU 層級內");
    return `/${path.relative(ctx.mount.target, location).split(path.sep).join("/")}`;
}

function hierarchyDirectory(ctx: Context, relative: string): string {
    if (!relative.startsWith("/") || relative.includes("\0") || relative.split("/").includes("..")) fail("INVALID_MEMBERSHIP", "無法安全映射進程的 cgroup 歸屬");
    const result = path.resolve(ctx.mount.target, `.${relative}`);
    if (!inside(ctx.mount.target, result)) fail("INVALID_MEMBERSHIP", "cgroup 歸屬超出可見層級");
    return result;
}

const CONTROL_FILES = new Set(["cgroup.procs", "tasks", "cpu.cfs_period_us", "cpu.cfs_quota_us", "cpu.cfs_burst_us", "cpu.shares", "cpu.stat", "cpuacct.usage"]);

async function readControl(dir: Directory, file: string): Promise<string> {
    if (!CONTROL_FILES.has(file)) fail("INVALID_FILE", "未允許的控制文件");
    await sameDirectory(dir);
    const handle = await fs.open(path.join(dir.path, file), constants.O_RDONLY | constants.O_NOFOLLOW);
    try { return (await handle.readFile("utf8")).trim(); } finally { await handle.close(); }
}

async function writeControl(dir: Directory, file: string, value: number, markAttempt?: () => void): Promise<void> {
    if (!["cgroup.procs", "cpu.cfs_quota_us", "cpu.shares"].includes(file)) fail("INVALID_FILE", "不支援修改此控制文件");
    if (file !== "cgroup.procs") await assertGroupControllable(dir);
    await sameDirectory(dir);
    // 刻意沒有 O_CREAT / O_TRUNC：路徑錯誤或文件不存在時必須失敗。
    const handle = await fs.open(path.join(dir.path, file), constants.O_WRONLY | constants.O_NOFOLLOW);
    try {
        const text = `${value}\n`;
        markAttempt?.();
        const result = await handle.write(text, null, "utf8");
        if (result.bytesWritten !== Buffer.byteLength(text)) fail("SHORT_WRITE", `控制文件未完整寫入：${file}`);
    } finally { await handle.close(); }
}

interface Policy { quotaUs: number; periodUs: number; shares: number; burstUs: number | null }

async function policy(dir: Directory): Promise<Policy> {
    const [quota, period, shares] = await Promise.all([
        readControl(dir, "cpu.cfs_quota_us"), readControl(dir, "cpu.cfs_period_us"), readControl(dir, "cpu.shares")
    ]);
    let burstUs: number | null = null;
    try { burstUs = integer(await readControl(dir, "cpu.cfs_burst_us"), "Burst"); }
    catch (error) { if (errno(error) !== "ENOENT") throw error; }
    return { quotaUs: integer(quota, "Quota"), periodUs: integer(period, "Period"), shares: integer(shares, "Shares"), burstUs };
}

async function ancestors(ctx: Context, dir: Directory) {
    const result: { path: string; quotaUs: number; periodUs: number }[] = [];
    for (let location = path.dirname(dir.path); inside(ctx.mount.target, location); location = path.dirname(location)) {
        const current = await directory(location);
        result.push({ path: location, quotaUs: integer(await readControl(current, "cpu.cfs_quota_us"), "Quota"),
            periodUs: integer(await readControl(current, "cpu.cfs_period_us"), "Period") });
        if (location === ctx.mount.target) break;
    }
    return result;
}

function ids(raw: string): number[] {
    if (!raw) return [];
    return [...new Set(raw.split(/\s+/).map(value => integer(value, "PID/TID")))].sort((a, b) => a - b);
}

async function members(dir: Directory) {
    const [procs, tasks, entries] = await Promise.all([
        readControl(dir, "cgroup.procs"), readControl(dir, "tasks"), fs.readdir(dir.path, { withFileTypes: true })
    ]);
    return { pids: ids(procs), tids: ids(tasks), children: entries.filter(entry => entry.isDirectory()).map(entry => entry.name).sort() };
}

// -----------------------------------------------------------------------------
// 進程身份。starttime 是 /proc/PID/stat 欄位 22；comm 可以含空白及括號。
// -----------------------------------------------------------------------------

interface ProcessIdentity { pid: number; startTicks: string; pidNamespace: string; uid: number; command: string }

function parseMembership(raw: string) {
    return raw.trim().split("\n").filter(Boolean).map(line => {
        const first = line.indexOf(":"), second = line.indexOf(":", first + 1);
        if (first < 0 || second < 0) fail("INVALID_DATA", "無法解析 /proc/PID/cgroup");
        return { hierarchyId: line.slice(0, first), controllers: line.slice(first + 1, second).split(",").filter(Boolean), path: line.slice(second + 1) };
    });
}

async function processInfo(pid: number) {
    validPid(pid);
    const [raw, status, pidNamespace] = await Promise.all([
        fs.readFile(`/proc/${pid}/stat`, "utf8"), fs.readFile(`/proc/${pid}/status`, "utf8"), fs.readlink(`/proc/${pid}/ns/pid`)
    ]);
    const closing = raw.lastIndexOf(")"), opening = raw.indexOf("(");
    const fields = raw.slice(closing + 1).trim().split(/\s+/);
    if (opening < 0 || closing < opening || fields.length < 39 || !/^\d+$/.test(fields[19]) || !/^\d+$/.test(fields[6])) fail("INVALID_DATA", "無法解析進程 stat");
    const uid = status.match(/^Uid:\s+(\d+)/m);
    const tgid = status.match(/^Tgid:\s+(\d+)/m);
    if (!uid || !tgid) fail("INVALID_DATA", "進程 UID / TGID 不可用");
    const identity: ProcessIdentity = { pid, startTicks: fields[19], pidNamespace, uid: Number(uid[1]), command: raw.slice(opening + 1, closing) };
    return { ...identity, tgid: Number(tgid[1]), state: fields[0], parentPid: integer(fields[1], "PPID"),
        isKernelThread: /^Kthread:\s+1\s*$/m.test(status) || (BigInt(fields[6]) & 0x00200000n) !== 0n,
        schedulingPolicy: integer(fields[38], "Scheduling policy") };
}

async function assertProcess(expected: ProcessIdentity): Promise<void> {
    const current = await processInfo(expected.pid);
    if (current.startTicks !== expected.startTicks || current.pidNamespace !== expected.pidNamespace || current.uid !== expected.uid) fail("PROCESS_CHANGED", "PID 對應的進程身份已改變，停止操作");
}

async function cpuMembership(pid: number, tid?: number): Promise<string> {
    const file = tid === undefined ? `/proc/${pid}/cgroup` : `/proc/${pid}/task/${tid}/cgroup`;
    const row = parseMembership(await fs.readFile(file, "utf8")).find(item => item.controllers.includes("cpu"));
    if (!row) fail("CPU_V1_UNAVAILABLE", "目標進程沒有可見的 v1 CPU 歸屬");
    return row.path;
}

async function uniformMembership(pid: number): Promise<string> {
    const original = await cpuMembership(pid);
    const tasks = await fs.readdir(`/proc/${pid}/task`);
    for (const item of tasks) {
        if (!/^\d+$/.test(item)) continue;
        if (await cpuMembership(pid, Number(item)) !== original) fail("SPLIT_THREADS", "進程線程分散於不同 CPU 組；本版不執行無法完整恢復的遷移");
    }
    return original;
}

type ProcessInfo = Awaited<ReturnType<typeof processInfo>>;

async function controlRules() {
    const config = await configuration();
    const registered = await readAgentProtection();
    const protectedPids = new Set([1, process.pid]);
    let current = process.pid;
    for (let depth = 0; depth < 128; depth++) {
        let info: ProcessInfo;
        try { info = await processInfo(current); }
        catch (error) { if (["ENOENT", "ESRCH"].includes(errno(error))) break; throw error; }
        if (info.parentPid <= 1) break;
        if (protectedPids.has(info.parentPid)) fail("INVALID_PROCESS_TREE", "Agent 祖先鏈出現循環，停止操作");
        protectedPids.add(info.parentPid);
        current = info.parentPid;
        if (depth === 127) fail("INVALID_PROCESS_TREE", "Agent 祖先鏈過深，停止操作");
    }
    return { blockedPids: new Set(config.blockedPids), protectedPids, registeredIdentities: registered.protectedIdentities,
        pidNamespace: await fs.readlink("/proc/self/ns/pid"), configPath: config.configPath };
}

function blockedReason(info: ProcessInfo, rules: Awaited<ReturnType<typeof controlRules>>) {
    if (info.pid !== info.tgid) return { code: "NOT_PROCESS_LEADER", message: "請使用整個進程的 TGID，不能傳入單個線程的 TID" };
    if (info.pid === 1) return { code: "INIT_FORBIDDEN", message: "PID 1 固定保護" };
    if (info.pid === process.pid) return { code: "SELF_FORBIDDEN", message: "Agent 自身固定保護" };
    if (rules.protectedPids.has(info.pid)) return { code: "ANCESTOR_FORBIDDEN", message: "Agent 的祖先進程固定保護" };
    if (rules.registeredIdentities.some(identity => identity.pid === info.pid && identity.startTicks === info.startTicks &&
        identity.pidNamespace === info.pidNamespace && identity.uid === info.uid)) {
        return { code: "AGENT_REGISTERED_PROTECTED", message: "該進程是仍存活的已註冊 Agent，或其已核對身份的祖先" };
    }
    if (info.isKernelThread) return { code: "KERNEL_THREAD_FORBIDDEN", message: "內核線程固定保護" };
    if (rules.blockedPids.has(info.pid)) return { code: "PID_BLOCKED", message: "PID 位於 policy.json 的 blockedPids 中" };
    if (info.pidNamespace !== rules.pidNamespace) return { code: "NAMESPACE_MISMATCH", message: "本版只遷移與 Agent 位於同一 PID namespace 的進程" };
    if (![0, 3, 5].includes(info.schedulingPolicy)) return { code: "UNSUPPORTED_SCHEDULER", message: "本版只管理普通公平調度任務，不能遷移 RT / Deadline / sched_ext 任務" };
    if (["Z", "X", "x"].includes(info.state)) return { code: "TARGET_EXITED", message: "目標進程已退出" };
    return null;
}

async function transferable(ctx: Context, pid: number) {
    const info = await processInfo(pid), rules = await controlRules();
    if (rules.pidNamespace !== ctx.pidNamespace) fail("NAMESPACE_MISMATCH", "Agent namespace 在操作期間改變");
    const blocked = blockedReason(info, rules);
    if (blocked) fail(blocked.code, blocked.message, { pid, tgid: info.tgid });
    return info;
}

async function assertGroupControllable(dir: Directory): Promise<void> {
    const rules = await controlRules();
    const pending = [dir];
    let visited = 0;
    while (pending.length) {
        const current = pending.pop()!;
        if (++visited > 4096) fail("SUBTREE_TOO_LARGE", "子樹過大，無法完整核對受影響進程");
        const present = await members(current);
        for (const pid of present.pids) {
            let info: ProcessInfo;
            try { info = await processInfo(pid); }
            catch (error) { if (["ENOENT", "ESRCH"].includes(errno(error))) continue; throw error; }
            const blocked = blockedReason(info, rules);
            if (blocked) fail("BLOCKED_GROUP_MEMBER", "目標組或其子組含不可管控進程，未寫入配置", {
                pid, cgroup: current.path, blockedReason: blocked.code, reason: blocked.message,
                recovery: "若該 PID 的移入由本次快照記錄，可先使用 detach_process 恢復其原歸屬，再重試 restore_cgroup_policy"
            });
        }
        for (const child of present.children) pending.push(await directory(path.join(current.path, child)));
    }
}

// -----------------------------------------------------------------------------
// 持久操作日誌（Snapshot）。先記錄 pending，再操作內核，再寫入 applied。
// -----------------------------------------------------------------------------

const DirectorySchema = Type.Object({ path: Type.String(), dev: Type.String({ pattern: "^\\d+$" }), ino: Type.String({ pattern: "^\\d+$" }) }, { additionalProperties: false });
const IdentitySchema = Type.Object({ pid: Pid, startTicks: Type.String({ pattern: "^\\d+$" }), pidNamespace: Type.String(), uid: Type.Integer({ minimum: 0 }), command: Type.String() }, { additionalProperties: false });
const StateSchema = Type.Union([Type.Literal("pending"), Type.Literal("applied"), Type.Literal("reverted")]);
const PolicySchema = Type.Object({ quotaUs: Type.Integer(), periodUs: Type.Integer({ minimum: 1 }), shares: Type.Integer(), burstUs: Type.Union([Type.Integer(), Type.Null()]) }, { additionalProperties: false });
const ActionSchema = Type.Union([
    Type.Object({ kind: Type.Literal("create"), state: StateSchema, directory: Type.Union([DirectorySchema, Type.Null()]), initialPolicy: Type.Union([PolicySchema, Type.Null()]) }, { additionalProperties: false }),
    Type.Object({ kind: Type.Literal("policy"), state: StateSchema, directory: DirectorySchema,
        field: Type.Union([Type.Literal("cpu.cfs_quota_us"), Type.Literal("cpu.shares")]), before: Type.Integer(), after: Type.Integer(),
        periodUs: Type.Integer({ minimum: 1 }), burstUs: Type.Union([Type.Integer(), Type.Null()]) }, { additionalProperties: false }),
    Type.Object({ kind: Type.Literal("move"), state: StateSchema, directory: DirectorySchema, identity: IdentitySchema,
        origin: DirectorySchema, originMembership: Type.String(), targetMembership: Type.String() }, { additionalProperties: false })
]);
const SnapshotSchema = Type.Object({ version: Type.Literal(1), id: SnapshotId, createdAt: Type.String(), hostname: Type.String(),
    bootId: Type.String(), pidNamespace: Type.String(), mountNamespace: Type.String(), mountTarget: Type.String(), root: DirectorySchema,
    group: Group, baseline: Type.Union([PolicySchema, Type.Null()]), baselineDirectory: Type.Union([DirectorySchema, Type.Null()]),
    closed: Type.Boolean(), actions: Type.Array(ActionSchema, { maxItems: 100 }) }, { additionalProperties: false });
type Snapshot = Static<typeof SnapshotSchema>;
type Action = Static<typeof ActionSchema>;

async function stateDirectory(ctx: Context): Promise<string> {
    await fs.mkdir(ctx.stateDir, { recursive: true, mode: 0o700 });
    const stat = await fs.lstat(ctx.stateDir);
    if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid!()) fail("INSECURE_STATE_DIR", "快照目錄必須由當前使用者擁有、權限 0700，且不能是符號鏈接");
    if (await fs.realpath(ctx.stateDir) !== ctx.stateDir) fail("INSECURE_STATE_DIR", "快照目錄路徑不能經過符號鏈接");
    return ctx.stateDir;
}

async function saveSnapshot(ctx: Context, snapshot: Snapshot): Promise<void> {
    const directory = await stateDirectory(ctx);
    const temporary = path.join(directory, `${snapshot.id}.${randomUUID()}.tmp`);
    const handle = await fs.open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    try { await handle.writeFile(JSON.stringify(snapshot, null, 2)); await handle.sync(); }
    finally { await handle.close(); }
    try { await fs.rename(temporary, path.join(directory, `${snapshot.id}.json`)); }
    catch (error) { await fs.unlink(temporary).catch(() => {}); throw error; }
    const parent = await fs.open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { await parent.sync(); } finally { await parent.close(); }
}

async function loadSnapshot(ctx: Context, id: string): Promise<Snapshot> {
    if (!new RegExp(UUID_PATTERN).test(id)) fail("INVALID_SNAPSHOT", "snapshotId 格式錯誤");
    const filename = path.join(await stateDirectory(ctx), `${id}.json`);
    const handle = await fs.open(filename, constants.O_RDONLY | constants.O_NOFOLLOW);
    let parsed: unknown;
    try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.uid !== process.getuid!() || (stat.mode & 0o077) !== 0 || stat.size > 1024 * 1024) fail("INVALID_SNAPSHOT", "快照權限、類型或大小不符合要求");
        parsed = JSON.parse(await handle.readFile("utf8"));
    } finally { await handle.close(); }
    if (!Check(SnapshotSchema, parsed)) fail("INVALID_SNAPSHOT", "快照結構校驗失敗");
    const snapshot = parsed as Snapshot;
    if (snapshot.id !== id || snapshot.bootId !== ctx.bootId || snapshot.pidNamespace !== ctx.pidNamespace || snapshot.mountNamespace !== ctx.mountNamespace || snapshot.mountTarget !== ctx.mount.target || JSON.stringify(snapshot.root) !== JSON.stringify(ctx.root)) fail("SNAPSHOT_CONTEXT_CHANGED", "快照不屬於當前開機、namespace 或管理子樹");
    const target = path.join(ctx.root.path, groupName(snapshot.group));
    if (snapshot.baselineDirectory && snapshot.baselineDirectory.path !== target) fail("INVALID_SNAPSHOT", "快照的原始目錄身份不匹配");
    if ((snapshot.baseline === null) !== (snapshot.baselineDirectory === null)) fail("INVALID_SNAPSHOT", "快照的原始配置與目錄身份不一致");
    for (const action of snapshot.actions) {
        if (action.directory && action.directory.path !== target) fail("INVALID_SNAPSHOT", "快照的目標組路徑不匹配");
        if (action.kind === "move" && (action.origin.path !== hierarchyDirectory(ctx, action.originMembership) || action.targetMembership !== hierarchyPath(ctx, target))) fail("INVALID_SNAPSHOT", "快照中的進程歸屬映射不匹配");
    }
    return snapshot;
}

async function newSnapshot(ctx: Context, name: string): Promise<Snapshot> {
    let baseline: Policy | null = null;
    let baselineDirectory: Directory | null = null;
    try { baselineDirectory = await groupDirectory(ctx, name); baseline = await policy(baselineDirectory); }
    catch (error) {
        // 只接受目標目錄本身尚不存在；存在但少控制文件的普通目錄不可偽裝成新組。
        if (errno(error) !== "ENOENT") throw error;
        try { await fs.lstat(path.join(ctx.root.path, groupName(name))); fail("MISSING_CONTROL_FILE", "目標已存在，但缺少必要 CPU 控制文件"); }
        catch (probe) { if (errno(probe) !== "ENOENT") throw probe; }
        baselineDirectory = null;
    }
    const snapshot: Snapshot = { version: 1, id: randomUUID(), createdAt: new Date().toISOString(), hostname: hostname(),
        bootId: ctx.bootId, pidNamespace: ctx.pidNamespace, mountNamespace: ctx.mountNamespace, mountTarget: ctx.mount.target,
        root: ctx.root, group: groupName(name), baseline, baselineDirectory, closed: false, actions: [] };
    await saveSnapshot(ctx, snapshot);
    return snapshot;
}

async function journal(ctx: Context, name: string, id?: string): Promise<Snapshot> {
    const snapshot = id ? await loadSnapshot(ctx, id) : await newSnapshot(ctx, name);
    if (snapshot.group !== name || snapshot.closed) fail("INVALID_SNAPSHOT", "快照的目標組不匹配，或快照已關閉");
    if (snapshot.actions.some(action => action.state === "pending")) fail("PENDING_OPERATION", "快照有未完成操作，請先恢復或檢查", { snapshotId: snapshot.id });
    if (snapshot.actions.length >= 100) fail("SNAPSHOT_FULL", "單一快照最多記錄 100 項操作，請建立新快照");
    const created = [...snapshot.actions].reverse().find(action => action.kind === "create" && action.state !== "reverted");
    const expected = created?.directory ?? snapshot.baselineDirectory;
    if (expected) await sameDirectory(expected);
    else {
        try { await fs.lstat(path.join(ctx.root.path, groupName(name))); fail("CGROUP_REPLACED", "快照原本沒有此組，不能接管後來出現的同名組"); }
        catch (error) { if (errno(error) !== "ENOENT") throw error; }
    }
    return snapshot;
}

async function recordAction<T>(ctx: Context, snapshot: Snapshot, action: Action, execute: (markAttempt: () => void) => Promise<T>): Promise<T> {
    snapshot.actions.push(action);
    let attempted = false;
    try {
        await saveSnapshot(ctx, snapshot); // 任何內核變更前，必須先寫入日誌。
        const result = await execute(() => { attempted = true; });
        action.state = "applied";
        await saveSnapshot(ctx, snapshot);
        return result;
    } catch (error) {
        if (!attempted) {
            // 已知沒有呼叫寫入時不能留下可回滾的 pending，否則可能覆蓋外部變更。
            action.state = "reverted";
            try { await saveSnapshot(ctx, snapshot); }
            catch (persistenceError) {
                throw new CgroupError("JOURNAL_WRITE_FAILED", "內核未變更，但無法持久記錄未執行狀態；需人工核對日誌，不能自動恢復",
                    { snapshotId: snapshot.id, operationState: "not_applied", originalError: errno(error), persistenceError: errno(persistenceError) });
            }
        }
        throw new CgroupError(errno(error), error instanceof Error ? error.message : String(error),
            { ...(error instanceof CgroupError ? error.extra : {}), snapshotId: snapshot.id, operationState: attempted ? "pending" : "not_applied",
                recovery: attempted ? "使用 restore_cgroup_policy 核對實際狀態並恢復；不要盲目重試寫入" : "本次操作未寫入內核，請先處理錯誤原因" });
    }
}

async function ensureEmpty(dir: Directory): Promise<void> {
    const occupied = await members(dir);
    if (occupied.pids.length || occupied.tids.length || occupied.children.length) fail("EBUSY", "控制組仍有進程、線程或子組；未刪除，也未終止任務", occupied);
}

async function ensureNoOtherJournal(ctx: Context, dir: Directory, ownId: string): Promise<void> {
    for (const entry of await fs.readdir(await stateDirectory(ctx))) {
        if (!entry.endsWith(".json") || !new RegExp(UUID_PATTERN).test(entry.slice(0, -5)) || entry === `${ownId}.json`) continue;
        let other: Snapshot;
        try { other = await loadSnapshot(ctx, entry.slice(0, -5)); }
        catch (error) { if (errno(error) === "SNAPSHOT_CONTEXT_CHANGED") continue; throw error; }
        if (!other.closed && other.actions.some(item => item.state !== "reverted" && item.directory?.path === dir.path && item.directory.dev === dir.dev && item.directory.ino === dir.ino)) {
            fail("ACTIVE_SNAPSHOT", "此組仍有另一份快照的操作未恢復，不能刪除", { blockingSnapshotId: other.id });
        }
    }
}

async function revertAction(ctx: Context, snapshot: Snapshot, action: Action): Promise<object> {
    if (action.state === "reverted") return { status: "already_reverted" };
    if (action.kind === "create") {
        if (!action.directory) {
            // 若 mkdir 後崩潰、尚未保存 inode，不能認領同名目錄。
            try { await fs.lstat(path.join(ctx.root.path, snapshot.group)); }
            catch (error) { if (errno(error) === "ENOENT") return { status: "not_created" }; throw error; }
            fail("UNVERIFIED_CREATION", "建立操作未記錄組身份，需人工核對現有同名組，不能自動刪除");
        }
        try { await sameDirectory(action.directory); }
        catch (error) { if (errno(error) === "ENOENT") return { status: "already_removed" }; throw error; }
        if (!action.initialPolicy || JSON.stringify(await policy(action.directory)) !== JSON.stringify(action.initialPolicy)) fail("CONFIG_CONFLICT", "新建組的配置尚未恢復，不能刪除其他操作的結果");
        await ensureNoOtherJournal(ctx, action.directory, snapshot.id);
        await ensureEmpty(action.directory);
        await sameDirectory(action.directory);
        await fs.rmdir(action.directory.path);
        return { status: "removed", path: action.directory.path };
    }
    await sameDirectory(action.directory);
    if (action.kind === "policy") {
        const current = await policy(action.directory);
        if (current.periodUs !== action.periodUs || current.burstUs !== action.burstUs) fail("CONFIG_CONFLICT", "Period / Burst 已被外部修改，停止回滾");
        const value = action.field === "cpu.shares" ? current.shares : current.quotaUs;
        if (value === action.before) return { status: "already_restored", field: action.field };
        if (value !== action.after) fail("CONFIG_CONFLICT", "目前配置不等於本次寫入值，不能覆蓋其他管理者的變更", { field: action.field, current: value, expected: action.after });
        await writeControl(action.directory, action.field, action.before);
        const readBack = integer(await readControl(action.directory, action.field), action.field);
        if (readBack !== action.before) fail("VERIFY_FAILED", "恢復後的配置讀值不符");
        return { status: "restored", field: action.field, readBack };
    }
    try { await assertProcess(action.identity); }
    catch (error) { if (["ENOENT", "ESRCH"].includes(errno(error))) return { status: "target_exited", pid: action.identity.pid }; throw error; }
    const current = await uniformMembership(action.identity.pid);
    await sameDirectory(action.origin);
    if (current === action.originMembership) return { status: "already_restored", pid: action.identity.pid };
    if (current !== action.targetMembership) fail("MEMBERSHIP_CONFLICT", "進程已被移到其他組，停止回滾");
    await assertProcess(action.identity);
    await writeControl(action.origin, "cgroup.procs", action.identity.pid);
    await assertProcess(action.identity);
    if (await uniformMembership(action.identity.pid) !== action.originMembership) fail("VERIFY_FAILED", "進程原歸屬恢復失敗");
    return { status: "restored", pid: action.identity.pid, membership: action.originMembership };
}

// -----------------------------------------------------------------------------
// Tools：環境、進程及生命週期
// -----------------------------------------------------------------------------

export const detectCgroup = defineTool({
    name: "detect_cgroup", label: "Cgroup 環境檢測",
    description: "檢測實際 cgroup 掛載、管理子樹及 PID blocklist；根目錄不存在時由 create_cgroup 自動建立，本工具只讀",
    parameters: Type.Object({}),
    execute: async (_id, _params, signal) => invoke("detect_cgroup", async () => {
        const detected = await mounts();
        const hasV1 = detected.some(m => m.type === "cgroup"), hasV2 = detected.some(m => m.type === "cgroup2");
        let management: object;
        try {
            const plan = await rootPlan(detected);
            let root: Directory | null = null;
            try { root = await directory(plan.rootPath); }
            catch (error) { if (errno(error) !== "ENOENT") throw error; }
            const accessDirectory = root ?? await directory(path.dirname(plan.rootPath));
            let writable = true;
            try { await fs.access(accessDirectory.path, constants.W_OK | constants.X_OK); } catch { writable = false; }
            management = { available: true, configuredRoot: plan.rootPath, initialized: root !== null, rootExists: root !== null,
                autoInitialize: true, writable, cpuacctCombined: plan.mount.controllers.includes("cpuacct"), stateDir: plan.stateDir,
                accessMode: "blocklist", blockedPids: plan.config.blockedPids, configPath: plan.config.configPath,
                configExists: plan.config.configExists, legacyAllowlistIgnored: process.env.DG_CGROUP_ALLOWED_PIDS !== undefined,
                builtInProtection: ["PID 1", "Agent 自身", "Agent 祖先進程", "kernel threads"],
                note: root ? "寫入是否允許仍以操作時的權限與內核檢查為準" : "管理根尚未建立；直接調用 create_cgroup 即可自動初始化" };
        } catch (error) { management = { available: false, code: errno(error), reason: error instanceof Error ? error.message : String(error) }; }
        return { hostname: hostname(), mode: hasV1 && hasV2 ? "hybrid" : hasV1 ? "v1" : hasV2 ? "v2" : "none", mounts: detected, management };
    }, false, signal)
});

export const listCgroups = defineTool({
    name: "list_cgroups", label: "列出管理控制組", description: "列出管理根下的直接子組；尚未初始化時返回空清單，本工具不建立目錄",
    parameters: Type.Object({}),
    execute: async (_id, _params, signal) => invoke("list_cgroups", async () => {
        const plan = await rootPlan();
        let root: Directory;
        try { root = await directory(plan.rootPath); }
        catch (error) { if (errno(error) === "ENOENT") return { root: plan.rootPath, initialized: false, groups: [] }; throw error; }
        const entries = await fs.readdir(root.path, { withFileTypes: true });
        return { root: root.path, initialized: true, groups: entries.filter(item => item.isDirectory()).map(item => ({ group: item.name, path: path.join(root.path, item.name), supportedName: new RegExp(GROUP_PATTERN).test(item.name) })) };
    }, false, signal)
});

export const listProcesses = defineTool({
    name: "list_processes", label: "查找可管控進程",
    description: "列出可見進程及 blocklist 判斷；可用 command 精確匹配名稱，例如 yes。policyAllowed 表示當前策略允許，操作時仍重新檢查身份與權限",
    parameters: Type.Object({ command: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })) }, { additionalProperties: false }),
    execute: async (_id, params, signal) => invoke("list_processes", async () => {
        if (process.platform !== "linux") fail("UNSUPPORTED_OS", "cgroup Tools 只能在 Linux 上執行");
        const limit = params.limit ?? 50;
        if (!Number.isInteger(limit) || limit < 1 || limit > 200) fail("INVALID_LIMIT", "limit 必須在 1–200 之間");
        const rules = await controlRules();
        const pids = (await fs.readdir("/proc")).filter(item => /^\d+$/.test(item)).map(Number).sort((a, b) => a - b);
        const processes: object[] = [];
        let skipped = 0, scanned = 0, truncated = false;
        for (const pid of pids) {
            signal?.throwIfAborted();
            scanned++;
            try {
                const info = await processInfo(pid);
                if (params.command !== undefined && info.command !== params.command) continue;
                const blocked = blockedReason(info, rules);
                let cpuCgroup: string | null = null;
                try { cpuCgroup = await cpuMembership(pid); }
                catch (error) { if (errno(error) !== "CPU_V1_UNAVAILABLE") throw error; }
                if (processes.length === limit) { truncated = true; break; }
                processes.push({ ...info, cpuCgroup, policyAllowed: blocked === null && cpuCgroup !== null,
                    blockedReason: blocked?.code ?? (cpuCgroup === null ? "CPU_V1_UNAVAILABLE" : null), reason: blocked?.message ?? null });
            } catch (error) {
                if (["ENOENT", "ESRCH", "EACCES", "EPERM"].includes(errno(error))) { skipped++; continue; }
                throw error;
            }
        }
        return { accessMode: "blocklist", command: params.command ?? null, processes, scanned, skipped, truncated,
            configuredBlockedPids: [...rules.blockedPids],
            protectedPids: [...new Set([...rules.protectedPids, ...rules.registeredIdentities.map(identity => identity.pid)])].sort((a, b) => a - b),
            registeredProtectedPids: [...new Set(rules.registeredIdentities.map(identity => identity.pid))].sort((a, b) => a - b) };
    }, false, signal)
});

export const getProcessInfo = defineTool({
    name: "get_process_info", label: "查詢進程身份", description: "讀取 PID、名稱、UID、starttime、調度類別與 namespace；名稱相同不代表是同一進程",
    parameters: Type.Object({ pid: ReadPid }),
    execute: async (_id, params, signal) => invoke("get_process_info", async () => ({ ...(await processInfo(params.pid)), bootId: (await fs.readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim() }), false, signal)
});

export const getProcessCgroup = defineTool({
    name: "get_process_cgroup", label: "查詢進程 Cgroup 歸屬", description: "查詢指定進程各層級歸屬，以及各線程是否位於相同的 v1 CPU 組",
    parameters: Type.Object({ pid: ReadPid }),
    execute: async (_id, params, signal) => invoke("get_process_cgroup", async () => {
        const identity = await processInfo(params.pid);
        const memberships = parseMembership(await fs.readFile(`/proc/${params.pid}/cgroup`, "utf8"));
        const threads: { tid: number; cpuCgroup: string | null }[] = [];
        for (const entry of await fs.readdir(`/proc/${params.pid}/task`)) {
            if (!/^\d+$/.test(entry)) continue;
            const rows = parseMembership(await fs.readFile(`/proc/${params.pid}/task/${entry}/cgroup`, "utf8"));
            threads.push({ tid: Number(entry), cpuCgroup: rows.find(row => row.controllers.includes("cpu"))?.path ?? null });
        }
        await assertProcess(identity);
        return { identity, memberships, threads, cpuMembershipUniform: new Set(threads.map(item => item.cpuCgroup)).size <= 1 };
    }, false, signal)
});

export const createCgroup = defineTool({
    name: "create_cgroup", label: "建立 CPU 控制組", description: "自動發現 CPU v1 掛載並按需初始化管理根，再建立子組；內核生成控制文件，返回可回滾的 snapshotId",
    parameters: Type.Object(MutationParams, { additionalProperties: false }),
    execute: async (_id, params, signal) => invoke("create_cgroup", async () => {
        const name = groupName(params.group), ctx = await context(true);
        try {
            const existing = await groupDirectory(ctx, name);
            await policy(existing);
            if (params.snapshotId) await journal(ctx, name, params.snapshotId);
            return { changed: false, path: existing.path, reason: "already_exists", snapshotId: params.snapshotId };
        }
        catch (error) {
            if (errno(error) !== "ENOENT") throw error;
            try { await fs.lstat(path.join(ctx.root.path, name)); fail("MISSING_CONTROL_FILE", "已有同名目錄但缺少控制文件"); }
            catch (probe) { if (errno(probe) !== "ENOENT") throw probe; }
        }
        const snapshot = await journal(ctx, name, params.snapshotId);
        const action: Action = { kind: "create", state: "pending", directory: null, initialPolicy: null };
        const created = await recordAction(ctx, snapshot, action, async markAttempt => {
            await sameDirectory(ctx.root);
            markAttempt();
            await fs.mkdir(path.join(ctx.root.path, name));
            action.directory = await groupDirectory(ctx, name);
            action.initialPolicy = await policy(action.directory);
            await saveSnapshot(ctx, snapshot);
            return { path: action.directory.path, policy: action.initialPolicy };
        });
        return { changed: true, snapshotId: snapshot.id, ...created };
    }, true, signal)
});

export const listCgroupProcesses = defineTool({
    name: "list_cgroup_processes", label: "列出控制組成員", description: "讀取指定組的直接 PID、TID 和子組；不包含子組內的進程",
    parameters: GroupParams,
    execute: async (_id, params, signal) => invoke("list_cgroup_processes", async () => {
        const dir = await groupDirectory(await context(), params.group);
        return { path: dir.path, includesDescendants: false, ...(await members(dir)) };
    }, false, signal)
});

export const attachProcess = defineTool({
    name: "attach_process", label: "移入 CPU 控制組", description: "先查詢 startTicks，再核對 PID blocklist 與進程身份並保存原歸屬；不需 PID allowlist，只接受進程 leader PID",
    parameters: Type.Object({ ...MutationParams, pid: Pid, expectedStartTicks: StartTicks, expectedOrigin: Type.Optional(Type.String()) }, { additionalProperties: false }),
    execute: async (_id, params, signal) => invoke("attach_process", async () => {
        const ctx = await context(), dir = await groupDirectory(ctx, params.group);
        const info = await transferable(ctx, params.pid), originMembership = await uniformMembership(params.pid);
        if (!/^\d+$/.test(params.expectedStartTicks ?? "") || info.startTicks !== params.expectedStartTicks) fail("PROCESS_CHANGED", "PID 身份與查詢時不一致；請重新確認目標，不能沿用舊 PID");
        if (params.expectedOrigin !== undefined && params.expectedOrigin !== originMembership)
            fail("MEMBERSHIP_CONFLICT", "進程已離開授權時的 CPU 組");
        const targetMembership = hierarchyPath(ctx, dir.path);
        if (originMembership === targetMembership) {
            if (params.snapshotId) await journal(ctx, params.group, params.snapshotId);
            return { changed: false, pid: params.pid, path: dir.path, reason: "already_attached" };
        }
        const origin = await directory(hierarchyDirectory(ctx, originMembership));
        const snapshot = await journal(ctx, params.group, params.snapshotId);
        const identity: ProcessIdentity = { pid: info.pid, startTicks: info.startTicks, pidNamespace: info.pidNamespace, uid: info.uid, command: info.command };
        const action: Action = { kind: "move", state: "pending", directory: dir, identity, origin, originMembership, targetMembership };
        await recordAction(ctx, snapshot, action, async markAttempt => {
            await transferable(ctx, params.pid);
            await assertProcess(identity);
            if (await uniformMembership(params.pid) !== originMembership) fail("MEMBERSHIP_CONFLICT", "進程歸屬在操作前已改變");
            await writeControl(dir, "cgroup.procs", params.pid, markAttempt);
            await assertProcess(identity);
            if (await uniformMembership(params.pid) !== targetMembership) fail("VERIFY_FAILED", "移入後的進程歸屬不符");
        });
        return { changed: true, snapshotId: snapshot.id, identity, originalCgroup: originMembership, currentCgroup: targetMembership, existingChildrenMoved: false };
    }, true, signal)
});

export const detachProcess = defineTool({
    name: "detach_process", label: "恢復進程原歸屬", description: "依 snapshotId 將指定進程移回記錄的原 CPU 組；不能猜測原組或一律移至根組",
    parameters: Type.Object({ snapshotId: SnapshotId, pid: Pid }, { additionalProperties: false }),
    execute: async (_id, params, signal) => invoke("detach_process", async () => {
        const ctx = await context(), snapshot = await loadSnapshot(ctx, params.snapshotId);
        const action = [...snapshot.actions].reverse().find(item => item.kind === "move" && item.identity.pid === params.pid && item.state !== "reverted");
        if (!action) fail("NO_MEMBERSHIP_RECORD", "快照中沒有此 PID 尚待恢復的遷移紀錄");
        const result = await revertAction(ctx, snapshot, action);
        action.state = "reverted";
        await saveSnapshot(ctx, snapshot);
        return { snapshotId: snapshot.id, ...result };
    }, true, signal)
});

export const removeCgroup = defineTool({
    name: "remove_cgroup", label: "刪除空 CPU 控制組", description: "只對無進程、無線程、無子組的管理控制組執行 rmdir；不終止任務，刪除後的統計計數不能恢復",
    parameters: GroupParams,
    execute: async (_id, params, signal) => invoke("remove_cgroup", async () => {
        const ctx = await context();
        let dir: Directory;
        try { dir = await groupDirectory(ctx, params.group); }
        catch (error) { if (errno(error) === "ENOENT") return { changed: false, reason: "already_absent" }; throw error; }
        await ensureEmpty(dir);
        await sameDirectory(dir);
        await fs.rmdir(dir.path);
        return { changed: true, removed: dir.path, countersRecoverable: false };
    }, true, signal)
});

// -----------------------------------------------------------------------------
// Tools：CPU 配置
// -----------------------------------------------------------------------------

export const getCpuPeriod = defineTool({
    name: "get_cpu_period", label: "讀取 CPU 配額週期", description: "讀取 cpu.cfs_period_us；單位為微秒，不是進程時間片",
    parameters: GroupParams,
    execute: async (_id, params, signal) => invoke("get_cpu_period", async () => {
        const dir = await groupDirectory(await context(), params.group);
        return { path: dir.path, periodUs: integer(await readControl(dir, "cpu.cfs_period_us"), "Period") };
    }, false, signal)
});

export const getCpuQuota = defineTool({
    name: "get_cpu_quota", label: "讀取 CPU 配額", description: "讀取 Quota、Period、Burst 及祖先配額；-1 只代表本組不限額",
    parameters: GroupParams,
    execute: async (_id, params, signal) => invoke("get_cpu_quota", async () => {
        const ctx = await context(), dir = await groupDirectory(ctx, params.group), current = await policy(dir);
        return { path: dir.path, ...current, groupIdentity: { dev: dir.dev, ino: dir.ino },
            percentOfOneCore: current.quotaUs < 0 ? null : current.quotaUs / current.periodUs * 100, ancestors: await ancestors(ctx, dir) };
    }, false, signal)
});

async function changePolicy(name: string, field: "cpu.cfs_quota_us" | "cpu.shares", requested: number, id?: string,
    expectedQuota?: { quotaUs: number; periodUs: number; groupIdentity: { dev: string; ino: string } }) {
    const ctx = await context(), dir = await groupDirectory(ctx, name), beforePolicy = await policy(dir);
    if (expectedQuota && (expectedQuota.quotaUs !== beforePolicy.quotaUs || expectedQuota.periodUs !== beforePolicy.periodUs ||
        expectedQuota.groupIdentity.dev !== dir.dev || expectedQuota.groupIdentity.ino !== dir.ino)) {
        fail("CONFIG_CONFLICT", "目標控制組、配額或週期在採樣後變更，停止寫入");
    }
    if (field === "cpu.cfs_quota_us") {
        if (!Number.isSafeInteger(requested) || (requested !== -1 && requested < 1000)) fail("INVALID_QUOTA", "quotaUs 必須為 -1 或至少 1000 的整數，單位 µs");
        if (requested !== -1 && (beforePolicy.burstUs ?? 0) > requested) fail("INVALID_QUOTA", "Quota 不能小於現有 Burst；本工具不會偷偷修改 Burst");
        for (const ancestor of await ancestors(ctx, dir)) {
            if (requested > 0 && ancestor.quotaUs > 0 && BigInt(requested) * BigInt(ancestor.periodUs) > BigInt(ancestor.quotaUs) * BigInt(beforePolicy.periodUs)) fail("ANCESTOR_LIMIT", "目標配額超過祖先組允許的帶寬", { ancestor });
        }
    } else if (!Number.isSafeInteger(requested) || requested < 2 || requested > 262144) fail("INVALID_SHARES", "shares 必須是 2–262144 之間的整數");
    const before = field === "cpu.shares" ? beforePolicy.shares : beforePolicy.quotaUs;
    if (before === requested) {
        if (id) await journal(ctx, name, id);
        return { changed: false, path: dir.path, field, readBack: before };
    }
    await assertGroupControllable(dir);
    const snapshot = await journal(ctx, name, id);
    const action: Action = { kind: "policy", state: "pending", directory: dir, field, before, after: requested, periodUs: beforePolicy.periodUs, burstUs: beforePolicy.burstUs };
    const readBack = await recordAction(ctx, snapshot, action, async markAttempt => {
        const current = await policy(dir);
        if (JSON.stringify(current) !== JSON.stringify(beforePolicy)) fail("CONFIG_CONFLICT", "配置在快照後被修改，停止寫入");
        await writeControl(dir, field, requested, markAttempt);
        const value = integer(await readControl(dir, field), field);
        if (value !== requested) fail("VERIFY_FAILED", "配置讀回值與請求不符", { requested, readBack: value });
        return value;
    });
    return { changed: true, path: dir.path, field, before, requested, readBack, snapshotId: snapshot.id,
        periodUs: beforePolicy.periodUs, performanceEvaluated: false };
}

export const setCpuQuota = defineTool({
    name: "set_cpu_quota", label: "設定 CPU 配額", description: "以微秒設定整組 CPU Quota，保持現有 Period/Burst；先保存快照再寫入讀回。例：Period=100000，quotaUs=30000 表示單核等價30%",
    parameters: Type.Object({
        ...MutationParams,
        quotaUs: Type.Integer({ minimum: -1, maximum: Number.MAX_SAFE_INTEGER }),
        expectedQuota: Type.Optional(Type.Object({
            quotaUs: Type.Integer(), periodUs: Type.Integer({ minimum: 1 }),
            groupIdentity: Type.Object({ dev: Type.String(), ino: Type.String() }, { additionalProperties: false })
        }, { additionalProperties: false }))
    }, { additionalProperties: false }),
    execute: async (_id, params, signal) => invoke("set_cpu_quota", () =>
        changePolicy(params.group, "cpu.cfs_quota_us", params.quotaUs, params.snapshotId, params.expectedQuota), true, signal)
});

export const getCpuShares = defineTool({
    name: "get_cpu_shares", label: "讀取 CPU 權重", description: "讀取 cpu.shares；權重是競爭比例，不是 CPU 使用率上限",
    parameters: GroupParams,
    execute: async (_id, params, signal) => invoke("get_cpu_shares", async () => {
        const dir = await groupDirectory(await context(), params.group);
        return { path: dir.path, shares: integer(await readControl(dir, "cpu.shares"), "Shares") };
    }, false, signal)
});

export const setCpuShares = defineTool({
    name: "set_cpu_shares", label: "設定 CPU 競爭權重", description: "設定 cpu.shares，先持久保存舊值並讀回驗證；不附帶改動 CPU Quota",
    parameters: Type.Object({ ...MutationParams, shares: Type.Integer({ minimum: 2, maximum: 262144 }) }, { additionalProperties: false }),
    execute: async (_id, params, signal) => invoke("set_cpu_shares", () => changePolicy(params.group, "cpu.shares", params.shares, params.snapshotId), true, signal)
});

// -----------------------------------------------------------------------------
// Tools：用量與 Throttling。ns 計數保留為字串，避免 JSON / Number 精度損失。
// -----------------------------------------------------------------------------

function counters(raw: string): Record<string, string> {
    return Object.fromEntries(raw.split("\n").filter(Boolean).map(line => {
        const [key, value] = line.trim().split(/\s+/);
        if (!key || !/^\d+$/.test(value ?? "")) fail("INVALID_DATA", "CPU 計數格式錯誤");
        return [key, value];
    }));
}

function sampleMilliseconds(value: number) {
    if (!Number.isSafeInteger(value) || value < 100 || value > 5000) fail("INVALID_INTERVAL", "sampleMs 必須在 100–5000 之間");
}

export const getCgroupCpuUsage = defineTool({
    name: "get_cgroup_cpu_usage", label: "採樣控制組 CPU 使用率", description: "用 cpuacct.usage 差值及單調時鐘計算單核等價使用率，可超過100%；本版需 cpu/cpuacct 共用層級，且目標為無子組的 Workload 組",
    parameters: Type.Object({ group: Group, sampleMs: Type.Optional(Type.Integer({ minimum: 100, maximum: 5000 })), samples: Type.Optional(Type.Integer({ minimum: 1, maximum: 5 })) }),
    execute: async (_id, params, signal) => invoke("get_cgroup_cpu_usage", async () => {
        const ctx = await context(), dir = await groupDirectory(ctx, params.group);
        if (!ctx.mount.controllers.includes("cpuacct")) return { available: false, reason: "CPU 與 cpuacct 未共用層級，本版不以其他 Accounting 組代替目標統計", path: dir.path };
        const interval = params.sampleMs ?? 1000, count = params.samples ?? 3;
        sampleMilliseconds(interval);
        if (!Number.isInteger(count) || count < 1 || count > 5) fail("INVALID_SAMPLES", "samples 必須在 1–5 之間");
        const initialMembers = await members(dir);
        if (initialMembers.children.length) return { available: false, path: dir.path, reason: "本版採樣要求目標無子組，以便核對 Workload 成員是否變化" };
        const sample = async () => {
            const start = process.hrtime.bigint();
            const raw = await readControl(dir, "cpuacct.usage");
            if (!/^\d+$/.test(raw)) fail("INVALID_DATA", "cpuacct.usage 不是有效的納秒計數");
            const end = process.hrtime.bigint();
            return { usage: BigInt(raw), time: (start + end) / 2n };
        };
        let previous = await sample();
        const observations: object[] = [];
        for (let index = 0; index < count; index++) {
            await setTimeout(interval, undefined, { signal });
            const next = await sample(), elapsed = next.time - previous.time, used = next.usage - previous.usage;
            if (elapsed <= 0n || used < 0n) fail("COUNTER_RESET", "計數倒退或採樣間隔異常，這次樣本無效");
            if (JSON.stringify(await members(dir)) !== JSON.stringify(initialMembers)) fail("MEMBERSHIP_CHANGED", "採樣期間成員或子組變化，請重新建立基線");
            observations.push({ cpuTimeNs: used.toString(), elapsedNs: elapsed.toString(), actualSampleMs: Number(elapsed) / 1e6,
                percentOfOneCore: Number((Number(used) / Number(elapsed) * 100).toFixed(2)) });
            previous = next;
        }
        return { available: true, path: dir.path, pids: initialMembers.pids, unit: "percent_of_one_logical_cpu", observations, performanceEvaluated: false };
    }, false, signal)
});

export const getCgroupCpuStats = defineTool({
    name: "get_cgroup_cpu_stats", label: "讀取 CPU 限流統計", description: "讀取 cpu.stat；可指定 sampleMs 計算區間差值。throttled_time 是 ns，不能直接當作應用延遲百分比",
    parameters: Type.Object({ group: Group, sampleMs: Type.Optional(Type.Integer({ minimum: 100, maximum: 5000 })) }),
    execute: async (_id, params, signal) => invoke("get_cgroup_cpu_stats", async () => {
        const dir = await groupDirectory(await context(), params.group);
        const before = counters(await readControl(dir, "cpu.stat"));
        const units = { nr_periods: "count", nr_throttled: "count", throttled_time: "ns", nr_bursts: "count", burst_time: "ns" };
        if (params.sampleMs === undefined) return { path: dir.path, counters: before, units };
        sampleMilliseconds(params.sampleMs);
        const start = process.hrtime.bigint();
        await setTimeout(params.sampleMs, undefined, { signal });
        const after = counters(await readControl(dir, "cpu.stat")), elapsedNs = process.hrtime.bigint() - start;
        const delta: Record<string, string> = {};
        for (const [key, value] of Object.entries(after)) {
            if (before[key] === undefined) continue;
            const difference = BigInt(value) - BigInt(before[key]);
            if (difference < 0n) fail("COUNTER_RESET", "限流計數已重置，樣本無效");
            delta[key] = difference.toString();
        }
        return { path: dir.path, counters: after, delta, elapsedNs: elapsedNs.toString(), units };
    }, false, signal)
});

export const snapshotCgroupPolicy = defineTool({
    name: "snapshot_cgroup_policy", label: "保存 Cgroup 策略快照", description: "保存組的原始配置並建立持久操作日誌；後續 create/set/attach 傳入同一 snapshotId，才能作為一批變更恢復",
    parameters: GroupParams,
    execute: async (_id, params, signal) => invoke("snapshot_cgroup_policy", async () => {
        const ctx = await context(), snapshot = await newSnapshot(ctx, params.group);
        return { snapshotId: snapshot.id, group: snapshot.group, baseline: snapshot.baseline,
            note: "此快照只恢復帶此 snapshotId 記錄的操作；不會覆蓋之後由外部管理者做的變更" };
    }, true, signal)
});

export const restoreCgroupPolicy = defineTool({
    name: "restore_cgroup_policy", label: "恢復 Cgroup 策略", description: "依操作日誌逆序核對並恢復配置與原進程歸屬；遇外部修改、PID重用或非空新組時停止並回報已完成部分",
    parameters: Type.Object({ snapshotId: SnapshotId }, { additionalProperties: false }),
    execute: async (_id, params, signal) => invoke("restore_cgroup_policy", async () => {
        const ctx = await context(), snapshot = await loadSnapshot(ctx, params.snapshotId);
        if (snapshot.closed) return { snapshotId: snapshot.id, changed: false, status: "already_restored" };
        const results: object[] = [];
        for (let index = snapshot.actions.length - 1; index >= 0; index--) {
            const action = snapshot.actions[index];
            if (action.state === "reverted") continue;
            try {
                const result = await revertAction(ctx, snapshot, action);
                action.state = "reverted";
                await saveSnapshot(ctx, snapshot);
                results.push({ index, kind: action.kind, ...result });
            } catch (error) {
                throw new CgroupError(errno(error), error instanceof Error ? error.message : String(error), {
                    ...(error instanceof CgroupError ? error.extra : {}), snapshotId: snapshot.id, status: "partial_or_blocked", completed: results });
            }
        }
        snapshot.closed = true;
        await saveSnapshot(ctx, snapshot);
        return { snapshotId: snapshot.id, status: "restored", results };
    }, true, signal)
});

// registry.ts 可透過 ...cgroupTools 加入 CPU Agent；此檔不修改 Agent 或白名單。
export const cgroupReadTools = [detectCgroup, listCgroups, listProcesses, getProcessInfo, getProcessCgroup, listCgroupProcesses,
    getCpuPeriod, getCpuQuota, getCpuShares, getCgroupCpuUsage, getCgroupCpuStats];
export const cgroupWriteTools = [createCgroup, attachProcess, detachProcess, setCpuQuota, setCpuShares,
    snapshotCgroupPolicy, restoreCgroupPolicy, removeCgroup];
export const cgroupTools = [...cgroupReadTools, ...cgroupWriteTools];
export const cgroupToolNames = cgroupTools.map(tool => tool.name);
