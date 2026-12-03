/** 本機 cgroup v1 管理根生命週期；只供啟動器及人工 CLI，不註冊為 Agent Tool。 */
import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { parseEnv } from "node:util";
import {
    CgroupPolicyError, readCgroupConfiguration, readAgentProtection,
    migrateCgroupConfiguration, setCgroupRoot, withFileLock, atomicWrite
} from "./cgroup-policy.js";

const MAGIC = 0x27e0eb;
const KEY = "DG_CGROUP_ROOT";
const ROOT_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const SNAPSHOT_NAME = /^[0-9a-f-]{36}\.json$/;

type Mount = { target: string; root: string; controllers: string[]; readOnly: boolean };
type Identity = { path: string; dev: string; ino: string };
type RootRecord = { version: 1; root: Identity; mountTarget: string; bootId: string; mountNamespace: string; pidNamespace: string; recordedAt: string };

function fail(code: string, message: string): never { throw new CgroupPolicyError(code, message); }
function errno(error: unknown): string { return typeof error === "object" && error !== null && "code" in error ? String(error.code) : "ERROR"; }
function inside(parent: string, child: string) {
    const relative = path.relative(parent, child);
    return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}
function unescapeMount(value: string) {
    return value.replace(/\\(040|011|012|134)/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));
}

export function parseCpuMounts(raw: string): Mount[] {
    return raw.trim().split("\n").flatMap(line => {
        const separator = line.indexOf(" - ");
        if (separator < 0) return [];
        const left = line.slice(0, separator).split(" "), right = line.slice(separator + 3).split(" ");
        if (left.length < 6 || right.length < 3 || right[0] !== "cgroup") return [];
        const controllers = right[2].split(",");
        if (!controllers.includes("cpu")) return [];
        return [{ target: unescapeMount(left[4]), root: unescapeMount(left[3]), controllers,
            readOnly: left[5].split(",").includes("ro") || controllers.includes("ro") }];
    });
}

/** 只更改單一 dotenv 鍵，檢查其餘鍵的解析結果完全不變。 */
export function editRootEnv(text: string, root?: string): string {
    if (root !== undefined && (!path.isAbsolute(root) || /[\r\n\0"'`\\]/.test(root))) fail("INVALID_ROOT", "root 必須是可安全寫入 .env 的絕對路徑");
    const before = parseEnv(text);
    const newline = text.includes("\r\n") ? "\r\n" : "\n";
    let next = text.replace(/^[ \t]*(?:export[ \t]+)?DG_CGROUP_ROOT[ \t]*=.*(?:\r?\n|$)/gm, "");
    if (root !== undefined) {
        if (next && !next.endsWith("\n")) next += newline;
        next += `${KEY}="${root}"${newline}`;
    }
    const after = parseEnv(next);
    const strip = (v: Record<string, string | undefined>) => JSON.stringify(Object.entries(v).filter(([k]) => k !== KEY).sort(([a], [b]) => a.localeCompare(b)));
    if (strip(before) !== strip(after) || after[KEY] !== root) fail("ENV_FORMAT_CONFLICT", "無法安全更新 .env 的 DG_CGROUP_ROOT；請檢查多行值或特殊格式");
    return next;
}

async function readEnv(projectDir: string) {
    const filename = path.resolve(projectDir, ".env");
    let handle: Awaited<ReturnType<typeof fs.open>>;
    try { handle = await fs.open(filename, constants.O_RDONLY | constants.O_NOFOLLOW); }
    catch (error) { if (errno(error) === "ENOENT") return { filename, text: "", values: {} as Record<string, string> }; throw error; }
    try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.size > 1024 * 1024) fail("INVALID_ENV", ".env 必須是目前使用者擁有的一般文件，且不超過 1 MiB");
        const text = await handle.readFile("utf8");
        return { filename, text, values: parseEnv(text) };
    } finally { await handle.close(); }
}

async function syncEnv(projectDir: string, root?: string) {
    const env = await readEnv(projectDir), text = editRootEnv(env.text, root);
    if (text !== env.text) {
        const temp = `${env.filename}.${randomUUID()}.tmp`;
        try {
            const handle = await fs.open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
            try { await handle.writeFile(text); await handle.sync(); } finally { await handle.close(); }
            // Do not silently overwrite a concurrent manual edit.
            if ((await readEnv(projectDir)).text !== env.text) fail("ENV_CHANGED", ".env 在寫入期間被修改，請重試");
            await fs.rename(temp, env.filename);
            const parent = await fs.open(path.dirname(env.filename), constants.O_RDONLY | constants.O_DIRECTORY);
            try { await parent.sync(); } finally { await parent.close(); }
        } finally { await fs.unlink(temp).catch(error => { if (errno(error) !== "ENOENT") throw error; }); }
    }
    if (root === undefined) delete process.env[KEY]; else process.env[KEY] = root;
}

async function directory(location: string): Promise<Identity> {
    const info = await fs.lstat(location);
    if (!info.isDirectory() || info.isSymbolicLink() || await fs.realpath(location) !== location) fail("INVALID_ROOT", `不是正規的實際目錄：${location}`);
    if ((await fs.statfs(location)).type !== MAGIC) fail("NOT_CGROUP_V1", `不是 cgroup v1 文件系統：${location}`);
    const stat = await fs.stat(location, { bigint: true });
    return { path: location, dev: String(stat.dev), ino: String(stat.ino) };
}
function sameIdentity(a: Identity, b: Identity) { return a.path === b.path && a.dev === b.dev && a.ino === b.ino; }
async function session() {
    const [boot, mountNamespace, pidNamespace] = await Promise.all([fs.readFile("/proc/sys/kernel/random/boot_id", "utf8"), fs.readlink("/proc/self/ns/mnt"), fs.readlink("/proc/self/ns/pid")]);
    return { bootId: boot.trim(), mountNamespace, pidNamespace };
}
function sameSession(a: RootRecord, b: Awaited<ReturnType<typeof session>>) {
    return a.bootId === b.bootId && a.mountNamespace === b.mountNamespace && a.pidNamespace === b.pidNamespace;
}
function recordPath(projectDir: string) { return path.resolve(projectDir, "run/cgroup-root.json"); }
async function readRecord(projectDir: string): Promise<RootRecord | null> {
    let handle: Awaited<ReturnType<typeof fs.open>>;
    try { handle = await fs.open(recordPath(projectDir), constants.O_RDONLY | constants.O_NOFOLLOW); }
    catch (error) { if (errno(error) === "ENOENT") return null; throw error; }
    try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0 || stat.size > 65536) fail("INVALID_ROOT_RECORD", "root 記錄的類型、權限或大小無效");
        const value = JSON.parse(await handle.readFile("utf8")) as RootRecord;
        if (value?.version !== 1 || typeof value.root?.path !== "string" || !path.isAbsolute(value.root.path) || !/^\d+$/.test(value.root.dev) || !/^\d+$/.test(value.root.ino) || typeof value.mountTarget !== "string" || !inside(value.mountTarget, value.root.path) || typeof value.bootId !== "string" || typeof value.mountNamespace !== "string" || typeof value.pidNamespace !== "string" || typeof value.recordedAt !== "string") fail("INVALID_ROOT_RECORD", "root 記錄格式無效");
        return value;
    } finally { await handle.close(); }
}

async function selectRoot(projectDir: string, requested?: string) {
    if (process.platform !== "linux") fail("UNSUPPORTED_OS", "只支援 Linux");
    const [config, env, raw] = await Promise.all([readCgroupConfiguration(projectDir), readEnv(projectDir), fs.readFile("/proc/self/mountinfo", "utf8")]);
    const configured = config.root ?? process.env[KEY] ?? env.values[KEY];
    if (requested !== undefined && !path.isAbsolute(requested) && !ROOT_NAME.test(requested)) fail("INVALID_ROOT", "只接受單層組名或絕對路徑");
    const selection = requested ?? configured;
    if (requested === undefined && selection !== undefined && !path.isAbsolute(selection)) fail("INVALID_ROOT", "已配置的 root 必須是絕對路徑");
    const absolute = selection && path.isAbsolute(selection) ? selection : undefined;
    const candidates = parseCpuMounts(raw).filter(m => !absolute || inside(m.target, absolute) || absolute === m.target);
    candidates.sort((a, b) => absolute ? b.target.length - a.target.length : Number(a.root !== "/") - Number(b.root !== "/") || Number(a.readOnly) - Number(b.readOnly) || Number(b.controllers.includes("cpuacct")) - Number(a.controllers.includes("cpuacct")) || a.target.localeCompare(b.target));
    const mount = candidates[0];
    if (!mount) fail("CPU_V1_UNAVAILABLE", "沒有符合配置的 cgroup v1 CPU 掛載");
    if (mount.root !== "/" || mount.readOnly) fail("CPU_V1_UNWRITABLE", "CPU v1 掛載不是完整可寫層級");
    const root = absolute ?? path.join(mount.target, selection ?? "dg-ring0x0");
    if (path.resolve(root) !== root || !inside(mount.target, root) || !ROOT_NAME.test(path.basename(root))) fail("INVALID_ROOT", "root 不能是控制器根目錄、非正規路徑或無效組名");
    // Keep paths in the same mount, reject nested bind mounts or other controllers.
    const mountIdentity = await directory(mount.target), parent = await directory(path.dirname(root));
    if (mountIdentity.dev !== parent.dev) fail("INVALID_ROOT", "管理根的父目錄不屬於所選 CPU 層級");
    return { mount, root, parent, configured, env, config };
}

export async function withRootLifecycleLock<T>(projectDir: string, action: () => Promise<T>) {
    return withFileLock(recordPath(projectDir), action);
}
async function noActiveAgents(projectDir: string) {
    const protection = await readAgentProtection(projectDir);
    if (protection.activeRegistrations.length || protection.staleRegistrations.some(r => r.staleReason === "different_pid_namespace")) fail("AGENT_RUNNING", "請先停止所有已登記的 Agent，再變更管理根目錄");
}

/** Caller holds lifecycle lock. Only used by bootstrap or operator CLI. */
export async function initializeRootLocked(projectDir: string, requested?: string) {
    await noActiveAgents(projectDir);
    await migrateCgroupConfiguration(projectDir);
    const plan = await selectRoot(projectDir, requested), old = await readRecord(projectDir), current = await session();
    if (old && old.root.path !== plan.root) fail("ROOT_ALREADY_CONFIGURED", `已記錄 ${old.root.path}；請先 root remove 再建立新的根目錄`);
    if (!old && requested !== undefined && plan.configured && path.resolve(plan.configured) !== plan.root) fail("ROOT_ALREADY_CONFIGURED", "已有不同的 root 配置；先執行 root create 登記原根，再 root remove");
    if (old && old.bootId === current.bootId && !sameSession(old, current)) fail("ROOT_NAMESPACE_CHANGED", "root 記錄屬於不同 namespace，拒絕接管");
    // Preflight env editing before any filesystem mutation.
    editRootEnv(plan.env.text, plan.root);
    let identity: Identity, created = false;
    try { identity = await directory(plan.root); }
    catch (error) {
        if (errno(error) !== "ENOENT") throw error;
        if (!sameIdentity(plan.parent, await directory(plan.parent.path))) fail("ROOT_PARENT_CHANGED", "管理根父目錄已變更");
        await fs.mkdir(plan.root); created = true;
        identity = await directory(plan.root);
    }
    if (identity.dev !== plan.parent.dev) fail("INVALID_ROOT", "管理根不在所選 CPU 層級");
    if (old && sameSession(old, current) && !created && !sameIdentity(old.root, identity)) fail("ROOT_REPLACED", "同名管理根已被替換，拒絕自動接管");
    for (const file of ["cpu.cfs_quota_us", "cpu.cfs_period_us", "cpu.shares", "cgroup.procs", "tasks"]) {
        const info = await fs.lstat(path.join(plan.root, file));
        if (!info.isFile() || info.isSymbolicLink()) fail("INVALID_ROOT", `缺少有效控制文件：${file}`);
    }
    await fs.access(plan.root, constants.W_OK | constants.X_OK);
    const record: RootRecord = { version: 1, root: identity, mountTarget: plan.mount.target, ...current, recordedAt: new Date().toISOString() };
    // Record first; if config/.env sync fails, a retry can recover the same root.
    await atomicWrite(recordPath(projectDir), record, 65536);
    await setCgroupRoot(plan.root, projectDir);
    await syncEnv(projectDir, plan.root);
    return { root: plan.root, created, recordPath: recordPath(projectDir), configPath: plan.config.configPath, envPath: plan.env.filename };
}
export async function createManagedRoot(requested?: string, projectDir = process.cwd()) {
    return withRootLifecycleLock(projectDir, () => initializeRootLocked(projectDir, requested));
}

export async function listManagedRoot(projectDir = process.cwd()) {
    const [record, config, env] = await Promise.all([readRecord(projectDir), readCgroupConfiguration(projectDir), readEnv(projectDir)]);
    let exists = false, identityMatches = false, children: string[] = [], pids: string[] = [], tids: string[] = [], issue: string | undefined;
    if (record) {
        try {
            const identity = await directory(record.root.path); exists = true;
            identityMatches = sameIdentity(record.root, identity) && sameSession(record, await session());
            if (identityMatches) {
                children = (await fs.readdir(record.root.path, { withFileTypes: true })).filter(e => e.isDirectory()).map(e => e.name);
                pids = (await fs.readFile(path.join(record.root.path, "cgroup.procs"), "utf8")).trim().split(/\s+/).filter(Boolean);
                tids = (await fs.readFile(path.join(record.root.path, "tasks"), "utf8")).trim().split(/\s+/).filter(Boolean);
            }
        } catch (error) { if (errno(error) !== "ENOENT") issue = error instanceof Error ? error.message : String(error); }
    }
    return { configuredRoot: config.root ?? null, envRoot: env.values[KEY] ?? null, record, exists, identityMatches, children, pids, tids, issue, recordPath: recordPath(projectDir) };
}

async function pendingSnapshots(projectDir: string, record: RootRecord, config: Awaited<ReturnType<typeof readCgroupConfiguration>>, env: Awaited<ReturnType<typeof readEnv>>) {
    const state = config.stateDir ?? process.env.DG_CGROUP_STATE_DIR ?? env.values.DG_CGROUP_STATE_DIR ?? path.join(homedir(), ".local/state/dg-ring0x0/cgroup");
    let entries: string[];
    try { entries = await fs.readdir(state); } catch (error) { if (errno(error) === "ENOENT") return []; throw error; }
    const pending: string[] = [];
    for (const entry of entries.filter(e => SNAPSHOT_NAME.test(e))) {
        const file = await fs.open(path.join(state, entry), constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
            const info = await file.stat();
            if (!info.isFile() || info.size > 1024 * 1024) fail("INVALID_SNAPSHOT", `無效快照：${entry}`);
            const s = JSON.parse(await file.readFile("utf8"));
            if (s.root?.path === record.root.path && s.root?.dev === record.root.dev && s.root?.ino === record.root.ino && s.bootId === record.bootId && s.mountNamespace === record.mountNamespace && s.pidNamespace === record.pidNamespace && !s.closed && Array.isArray(s.actions) && s.actions.some((a: { state?: string }) => a.state === "pending")) pending.push(entry);
        } finally { await file.close(); }
    }
    return pending;
}

export async function removeManagedRoot(requested?: string, projectDir = process.cwd()) {
    return withRootLifecycleLock(projectDir, async () => {
        await noActiveAgents(projectDir);
        await migrateCgroupConfiguration(projectDir);
        const record = await readRecord(projectDir);
        if (!record) fail("ROOT_NOT_REGISTERED", "沒有已登記的管理根；先 root create 登記，不會刪除任意目錄");
        if (requested !== undefined && requested !== record.root.path && requested !== path.basename(record.root.path)) fail("ROOT_MISMATCH", "指定的 root 不等於已登記的管理根");
        const plan = await selectRoot(projectDir, record.root.path), current = await session();
        if (!sameSession(record, current) || record.mountTarget !== plan.mount.target) fail("ROOT_CONTEXT_CHANGED", "root 記錄不屬於當前開機與 namespace；請先重新初始化");
        if (plan.config.root && plan.config.root !== record.root.path || plan.env.values[KEY] && plan.env.values[KEY] !== record.root.path) fail("ROOT_CONFIG_CONFLICT", "設定與記錄不一致；先 root create 同步原根");
        editRootEnv(plan.env.text, undefined);
        const pending = await pendingSnapshots(projectDir, record, plan.config, plan.env);
        if (pending.length) fail("PENDING_SNAPSHOTS", `仍有未完成快照：${pending.join(", ")}；先處理回滾`);
        let identity: Identity | undefined;
        try { identity = await directory(record.root.path); } catch (error) { if (errno(error) !== "ENOENT") throw error; }
        if (identity) {
            if (!sameIdentity(record.root, identity)) fail("ROOT_REPLACED", "同名管理根已被替換，拒絕刪除");
            const [pids, tids, entries] = await Promise.all([fs.readFile(path.join(identity.path, "cgroup.procs"), "utf8"), fs.readFile(path.join(identity.path, "tasks"), "utf8"), fs.readdir(identity.path, { withFileTypes: true })]);
            if (pids.trim() || tids.trim() || entries.some(e => e.isDirectory())) fail("EBUSY", "管理根仍有進程、線程或子組；請先恢復並清理子組");
            if (!sameIdentity(identity, await directory(identity.path))) fail("ROOT_REPLACED", "管理根已變更");
            await fs.rmdir(identity.path);
        }
        // Keep record until both settings are synced so a failed sync is retryable.
        await setCgroupRoot(undefined, projectDir);
        await syncEnv(projectDir, undefined);
        await fs.unlink(recordPath(projectDir));
        return { root: record.root.path, removed: Boolean(identity), cleared: true, snapshotsPreserved: true, nextStartCreatesDefault: true };
    });
}
