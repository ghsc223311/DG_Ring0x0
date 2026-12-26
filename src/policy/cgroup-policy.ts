/**
 * Cgroup 本機政策與 Agent 保護登記。只處理 JSON / /proc，不操作 cgroup。
 *
 * 手動：config/policy.json = { blockedPids?: number[], root?: string, stateDir?: string }
 * 自動：run/cgroup-agents.json = { version: 1, registrations: AgentRegistration[] }
 * identity 固定為 { pid, startTicks: string, pidNamespace: string, uid }。
 * registration.token 就是 API 回傳的 registrationId；不同註冊互不覆蓋。
 * 只有同 boot / PID namespace 且 owner 身份仍存活的註冊提供保護；祖先身份亦逐一核對。
 * 不同 PID namespace 的記錄在本 namespace 不生效，也不會因無法觀測而被 prune。
 */

import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { Type, type Static } from "typebox";
import { Check } from "typebox/value";

const UUID_PATTERN = "^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$";
const Pid = Type.Integer({ minimum: 1, maximum: 2147483647 });
const IdentitySchema = Type.Object({
    pid: Pid,
    startTicks: Type.String({ pattern: "^\\d+$" }),
    pidNamespace: Type.String({ pattern: "^pid:\\[\\d+\\]$" }),
    uid: Type.Integer({ minimum: 0, maximum: 4294967295 })
}, { additionalProperties: false });
const ConfigurationSchema = Type.Object({
    blockedPids: Type.Optional(Type.Array(Pid, { maxItems: 10000, uniqueItems: true })),
    root: Type.Optional(Type.String({ minLength: 1 })),
    stateDir: Type.Optional(Type.String({ minLength: 1 }))
}, { additionalProperties: false });
const RegistrationSchema = Type.Object({
    token: Type.String({ pattern: UUID_PATTERN }),
    bootId: Type.String({ minLength: 1, maxLength: 128 }),
    agent: IdentitySchema,
    ancestors: Type.Array(IdentitySchema, { maxItems: 128 }),
    registeredAt: Type.String({ minLength: 1, maxLength: 64 })
}, { additionalProperties: false });
const RuntimeSchema = Type.Object({
    version: Type.Literal(1),
    registrations: Type.Array(RegistrationSchema, { maxItems: 1024 })
}, { additionalProperties: false });
const LockOwnerSchema = Type.Object({
    token: Type.String({ pattern: UUID_PATTERN }),
    bootId: Type.String({ minLength: 1, maxLength: 128 }),
    owner: IdentitySchema
}, { additionalProperties: false });

export type ProcessIdentity = Static<typeof IdentitySchema>;
export type AgentRegistration = Static<typeof RegistrationSchema>;
type Runtime = Static<typeof RuntimeSchema>;
type LockOwner = Static<typeof LockOwnerSchema>;

export interface CgroupConfiguration {
    blockedPids: number[];
    root?: string;
    stateDir?: string;
    configPath: string;
    configExists: boolean;
}

export interface StaleAgentRegistration extends AgentRegistration {
    staleReason: "different_boot" | "different_pid_namespace" | "owner_missing" | "owner_changed" | "owner_exited";
    prunable: boolean;
}

export interface AgentProtection {
    activeRegistrations: AgentRegistration[];
    staleRegistrations: StaleAgentRegistration[];
    protectedIdentities: ProcessIdentity[];
    runtimePath: string;
}

export class CgroupPolicyError extends Error {
    constructor(public code: string, message: string) {
        super(message);
        this.name = "CgroupPolicyError";
    }
}

function fail(code: string, message: string): never { throw new CgroupPolicyError(code, message); }
function errno(error: unknown): string {
    return typeof error === "object" && error !== null && "code" in error ? String(error.code) : "ERROR";
}
function filenames(projectDir = process.cwd()) {
    return { configPath: path.resolve(projectDir, "config/policy.json"), legacyPath: path.resolve(projectDir, "config/cgroup-policy.json"), runtimePath: path.resolve(projectDir, "run/cgroup-agents.json") };
}
function equalIdentity(left: ProcessIdentity, right: ProcessIdentity) {
    return left.pid === right.pid && left.startTicks === right.startTicks && left.pidNamespace === right.pidNamespace && left.uid === right.uid;
}

async function readJson(filename: string, fallback: unknown, maximum: number, code: string) {
    let text: string;
    try { text = await fs.readFile(filename, "utf8"); }
    catch (error) { if (errno(error) === "ENOENT") return { data: fallback, exists: false }; throw error; }
    if (Buffer.byteLength(text) > maximum) fail(code, `${filename} 過大`);
    try { return { data: JSON.parse(text) as unknown, exists: true }; }
    catch { fail(code, `${filename} 不是有效 JSON`); }
}

export async function readCgroupConfiguration(projectDir?: string): Promise<CgroupConfiguration> {
    const { configPath, legacyPath } = filenames(projectDir);
    let modern = await readJson(configPath, {}, 256 * 1024, "INVALID_CONFIG");
    const legacy = await readJson(legacyPath, {}, 256 * 1024, "INVALID_CONFIG");
    // A concurrent rename can occur between reads. Recheck the new path before treating config as absent.
    if (!modern.exists && !legacy.exists) modern = await readJson(configPath, {}, 256 * 1024, "INVALID_CONFIG");
    if (modern.exists && legacy.exists) fail("CONFIG_CONFLICT", "config/policy.json 與舊 config/cgroup-policy.json 同時存在；請人工合併後移走舊檔");
    const { data, exists } = modern.exists ? modern : legacy;
    if (!Check(ConfigurationSchema, data)) fail("INVALID_CONFIG", "policy.json 只接受有效的 blockedPids、root、stateDir");
    const config = data as Static<typeof ConfigurationSchema>;
    for (const value of [config.root, config.stateDir]) {
        if (value !== undefined && !path.isAbsolute(value)) fail("INVALID_CONFIG", "root / stateDir 必須是絕對路徑");
    }
    return { ...config, blockedPids: config.blockedPids ?? [], configPath, configExists: exists };
}

async function readRuntime(runtimePath: string): Promise<Runtime> {
    const { data } = await readJson(runtimePath, { version: 1, registrations: [] }, 4 * 1024 * 1024, "INVALID_AGENT_REGISTRY");
    if (!Check(RuntimeSchema, data)) fail("INVALID_AGENT_REGISTRY", "cgroup-agents.json 的版本或註冊格式無效");
    const runtime = data as Runtime;
    if (new Set(runtime.registrations.map(item => item.token)).size !== runtime.registrations.length ||
        runtime.registrations.some(item => !Number.isFinite(Date.parse(item.registeredAt)))) {
        fail("INVALID_AGENT_REGISTRY", "Agent 註冊 token 重複或 registeredAt 無效");
    }
    return runtime;
}

async function processRecord(pid: number) {
    if (process.platform !== "linux") fail("UNSUPPORTED_OS", "Agent 自動保護只支援 Linux /proc");
    const [stat, status, pidNamespace] = await Promise.all([
        fs.readFile(`/proc/${pid}/stat`, "utf8"), fs.readFile(`/proc/${pid}/status`, "utf8"), fs.readlink(`/proc/${pid}/ns/pid`)
    ]);
    const closing = stat.lastIndexOf(")");
    const fields = stat.slice(closing + 1).trim().split(/\s+/);
    const uid = status.match(/^Uid:\s+(\d+)/m), tgid = status.match(/^Tgid:\s+(\d+)/m);
    if (closing < 0 || fields.length < 20 || !/^\d+$/.test(fields[19]) || !/^\d+$/.test(fields[1]) || !uid || !tgid) {
        fail("INVALID_PROCESS_DATA", `無法解析 PID ${pid} 的身份`);
    }
    const identity: ProcessIdentity = { pid, startTicks: fields[19], pidNamespace, uid: Number(uid[1]) };
    if (!Check(IdentitySchema, identity)) fail("INVALID_PROCESS_DATA", `PID ${pid} 的身份格式無效`);
    return { identity, parentPid: Number(fields[1]), tgid: Number(tgid[1]), alive: !["Z", "X", "x"].includes(fields[0]) };
}
type ProcessRecord = Awaited<ReturnType<typeof processRecord>>;

async function maybeProcess(pid: number): Promise<ProcessRecord | null> {
    try { return await processRecord(pid); }
    catch (error) { if (["ENOENT", "ESRCH"].includes(errno(error))) return null; throw error; }
}

async function currentSession() {
    const [bootId, self] = await Promise.all([
        fs.readFile("/proc/sys/kernel/random/boot_id", "utf8"), processRecord(process.pid)
    ]);
    if (!self.alive || self.tgid !== process.pid || !bootId.trim()) fail("INVALID_PROCESS_DATA", "目前 Agent 身份無效");
    return { bootId: bootId.trim(), self };
}
type Session = Awaited<ReturnType<typeof currentSession>>;

async function inspectRuntime(runtime: Runtime, session: Session, runtimePath: string): Promise<AgentProtection> {
    const activeRegistrations: AgentRegistration[] = [], staleRegistrations: StaleAgentRegistration[] = [];
    const protectedIdentities = new Map<string, ProcessIdentity>();
    const cache = new Map<number, Promise<ProcessRecord | null>>();
    const lookup = (pid: number) => {
        let result = cache.get(pid);
        if (!result) { result = maybeProcess(pid); cache.set(pid, result); }
        return result;
    };
    for (const registration of runtime.registrations) {
        let staleReason: StaleAgentRegistration["staleReason"] | undefined;
        if (registration.bootId !== session.bootId) staleReason = "different_boot";
        else if (registration.agent.pidNamespace !== session.self.identity.pidNamespace) staleReason = "different_pid_namespace";
        let owner: ProcessRecord | null = null;
        if (!staleReason) {
            owner = await lookup(registration.agent.pid);
            if (!owner) staleReason = "owner_missing";
            else if (!equalIdentity(owner.identity, registration.agent) || owner.tgid !== registration.agent.pid) staleReason = "owner_changed";
            else if (!owner.alive) staleReason = "owner_exited";
        }
        if (staleReason) {
            staleRegistrations.push({ ...registration, staleReason, prunable: staleReason !== "different_pid_namespace" });
            continue;
        }
        activeRegistrations.push(registration);
        for (const identity of [registration.agent, ...registration.ancestors]) {
            if (identity.pidNamespace !== session.self.identity.pidNamespace) continue;
            const current = await lookup(identity.pid);
            if (current?.alive && current.tgid === identity.pid && equalIdentity(current.identity, identity)) {
                protectedIdentities.set(`${identity.pid}:${identity.startTicks}:${identity.pidNamespace}:${identity.uid}`, identity);
            }
        }
    }
    return { activeRegistrations, staleRegistrations, protectedIdentities: [...protectedIdentities.values()].sort((a, b) => a.pid - b.pid), runtimePath };
}

export async function readAgentProtection(projectDir?: string): Promise<AgentProtection> {
    const { runtimePath } = filenames(projectDir), runtime = await readRuntime(runtimePath);
    if (!runtime.registrations.length) return { activeRegistrations: [], staleRegistrations: [], protectedIdentities: [], runtimePath };
    return inspectRuntime(runtime, await currentSession(), runtimePath);
}

// 非空鎖目錄先在旁邊完整準備，再 rename 發佈。已持有的鎖非空，rename 不會覆蓋它。
// 解鎖只刪自己的唯一 token 檔再 rmdir；即使新 owner 已接手，非空目錄也不會被刪。
async function releaseLock(lockPath: string, token: string) {
    try { await fs.unlink(path.join(lockPath, `${token}.json`)); }
    catch (error) { if (errno(error) === "ENOENT") return; throw error; }
    try { await fs.rmdir(lockPath); }
    catch (error) { if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(errno(error))) throw error; }
}

async function reapDeadLock(lockPath: string, session: Session) {
    let entries: string[];
    try {
        if (!(await fs.lstat(lockPath)).isDirectory()) fail("INVALID_POLICY_LOCK", "政策鎖不是實際目錄");
        entries = await fs.readdir(lockPath);
    } catch (error) { if (errno(error) === "ENOENT") return; throw error; }
    if (!entries.length) return; // 下一次 rename 可以原子替換解鎖中的空目錄。
    if (entries.length !== 1 || !new RegExp(UUID_PATTERN).test(entries[0].replace(/\.json$/, "")) || !entries[0].endsWith(".json")) {
        fail("INVALID_POLICY_LOCK", "政策鎖的 owner 記錄無效");
    }
    const { data, exists } = await readJson(path.join(lockPath, entries[0]), null, 4096, "INVALID_POLICY_LOCK");
    if (!exists) return;
    if (!Check(LockOwnerSchema, data)) fail("INVALID_POLICY_LOCK", "政策鎖的 owner 身份無效");
    const owner = data as LockOwner;
    if (`${owner.token}.json` !== entries[0]) fail("INVALID_POLICY_LOCK", "政策鎖 token 不一致");
    let dead = owner.bootId !== session.bootId;
    if (!dead && owner.owner.pidNamespace === session.self.identity.pidNamespace) {
        const current = await maybeProcess(owner.owner.pid);
        dead = !current || !current.alive || !equalIdentity(current.identity, owner.owner);
    }
    if (dead) await releaseLock(lockPath, owner.token);
}

export async function withFileLock<T>(filename: string, action: () => Promise<T>): Promise<T> {
    const parent = path.dirname(filename);
    await fs.mkdir(parent, { recursive: true, mode: 0o700 });
    const session = await currentSession(), token = randomUUID(), lockPath = `${filename}.lock`;
    const staged = `${lockPath}.${token}.pending`;
    let acquired = false;
    await fs.mkdir(staged, { mode: 0o700 });
    try {
        const owner: LockOwner = { token, bootId: session.bootId, owner: session.self.identity };
        const handle = await fs.open(path.join(staged, `${token}.json`), constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
        try { await handle.writeFile(JSON.stringify(owner)); await handle.sync(); } finally { await handle.close(); }
        const deadline = Date.now() + 10000;
        for (;;) {
            try { await fs.rename(staged, lockPath); acquired = true; break; }
            catch (error) { if (!["EEXIST", "ENOTEMPTY"].includes(errno(error))) throw error; }
            await reapDeadLock(lockPath, session);
            if (Date.now() >= deadline) fail("POLICY_LOCK_TIMEOUT", `等待政策鎖逾時：${filename}`);
            await setTimeout(20 + Math.floor(Math.random() * 20));
        }
        return await action();
    } finally {
        if (acquired) await releaseLock(lockPath, token);
        else await fs.rm(staged, { recursive: true, force: true });
    }
}

export async function atomicWrite(filename: string, data: unknown, maximum: number) {
    const text = `${JSON.stringify(data, null, 2)}\n`;
    if (Buffer.byteLength(text) > maximum) fail("POLICY_FILE_TOO_LARGE", `${filename} 的結果超過大小限制`);
    try {
        const current = await fs.lstat(filename);
        if (!current.isFile() || current.isSymbolicLink()) fail("INVALID_POLICY_FILE", "政策檔案必須是一般檔案，不能是符號連結");
    } catch (error) { if (errno(error) !== "ENOENT") throw error; }
    const temporary = `${filename}.${randomUUID()}.tmp`;
    try {
        const handle = await fs.open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
        try { await handle.writeFile(text); await handle.sync(); } finally { await handle.close(); }
        await fs.rename(temporary, filename);
        const directory = await fs.open(path.dirname(filename), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        try { await directory.sync(); } finally { await directory.close(); }
    } finally {
        try { await fs.unlink(temporary); } catch (error) { if (errno(error) !== "ENOENT") throw error; }
    }
}

// Both writers use the same lock, preserving manual PID and stateDir settings.
async function migrateUnlocked(projectDir?: string) {
    const current = await readCgroupConfiguration(projectDir);
    const { configPath, legacyPath } = filenames(projectDir);
    try {
        const old = await fs.lstat(legacyPath);
        if (!old.isFile() || old.isSymbolicLink()) fail("INVALID_POLICY_FILE", "舊設定必須為一般文件");
        await fs.rename(legacyPath, configPath);
    } catch (error) { if (errno(error) !== "ENOENT") throw error; }
    return current;
}

export async function migrateCgroupConfiguration(projectDir?: string) {
    return withFileLock(filenames(projectDir).configPath, () => migrateUnlocked(projectDir));
}

export async function setCgroupRoot(root: string | undefined, projectDir?: string) {
    if (root !== undefined && !path.isAbsolute(root)) fail("INVALID_CONFIG", "root 必須為絕對路徑");
    const { configPath } = filenames(projectDir);
    return withFileLock(configPath, async () => {
        const current = await migrateUnlocked(projectDir);
        const data = { blockedPids: current.blockedPids,
            ...(root === undefined ? {} : { root }),
            ...(current.stateDir === undefined ? {} : { stateDir: current.stateDir }) };
        await atomicWrite(configPath, data, 256 * 1024);
        return data;
    });
}

export async function updateBlockedPids(operation: "add" | "remove", pids: number[], projectDir?: string): Promise<{ changed: boolean; blockedPids: number[]; configPath: string }> {
    if (!["add", "remove"].includes(operation) || !Array.isArray(pids) || pids.some(pid => !Check(Pid, pid))) {
        fail("INVALID_ARGUMENT", "操作只接受 add / remove，以及有效的正整數 PID");
    }
    const { configPath } = filenames(projectDir);
    return withFileLock(configPath, async () => {
        const current = await migrateUnlocked(projectDir), result = new Set(current.blockedPids);
        for (const pid of pids) { if (operation === "add") result.add(pid); else result.delete(pid); }
        if (result.size > 10000) fail("INVALID_CONFIG", "blockedPids 最多 10000 項");
        const blockedPids = [...result].sort((a, b) => a - b);
        const changed = blockedPids.length !== current.blockedPids.length || current.blockedPids.some(pid => !result.has(pid));
        if (changed) await atomicWrite(configPath, { blockedPids, ...(current.root === undefined ? {} : { root: current.root }),
            ...(current.stateDir === undefined ? {} : { stateDir: current.stateDir }) }, 256 * 1024);
        return { changed, blockedPids, configPath };
    });
}

export async function registerCurrentAgent(projectDir?: string): Promise<{ registrationId: string; pid: number; protectedPids: number[]; runtimePath: string }> {
    const { runtimePath } = filenames(projectDir), session = await currentSession();
    const ancestors: ProcessIdentity[] = [], seen = new Set([process.pid]);
    let parentPid = session.self.parentPid;
    while (parentPid > 0) {
        if (seen.has(parentPid) || ancestors.length >= 128) fail("INVALID_PROCESS_TREE", "Agent 祖先鏈循環或過深");
        seen.add(parentPid);
        let ancestor: ProcessRecord | null;
        try {
            ancestor = await maybeProcess(parentPid);
        } catch (error) {
            // v2 user sessions can have a root relay or a non-dumpable systemd user manager.
            const e = error as NodeJS.ErrnoException;
            if (!["EACCES", "EPERM"].includes(errno(error)) ||
                e.syscall !== "readlink" || e.path !== `/proc/${parentPid}/ns/pid`) throw error;
            const mounts = await fs.readFile("/proc/self/mountinfo", "utf8");
            const { parseCpuMounts } = await import("./cgroup-root.js");
            if (parseCpuMounts(mounts).length || !mounts.includes(" - cgroup2 ")) throw error;
            const status = await fs.readFile(`/proc/${parentPid}/status`, "utf8");
            const uid = status.match(/^Uid:\s+(\d+)/m);
            if (!uid) throw error;
            if (Number(uid[1]) === session.self.identity.uid) {
                const group = await fs.readFile(`/proc/${parentPid}/cgroup`, "utf8");
                const manager = `0::/user.slice/user-${uid[1]}.slice/user@${uid[1]}.service/init.scope`;
                if (!/^PPid:\s+1$/m.test(status) || group.trim() !== manager) throw error;
                console.warn("[Agent Protection] 到達 systemd 使用者管理器，停止向上追溯");
                break;
            }
            console.warn(`[Agent Protection] PID ${parentPid} 屬於其他帳號，無法讀取 namespace，停止向上追溯`);
            break;
        }
        if (!ancestor || ancestor.identity.pidNamespace !== session.self.identity.pidNamespace) break;
        if (ancestor.alive && ancestor.tgid === parentPid) ancestors.push(ancestor.identity);
        parentPid = ancestor.parentPid;
    }
    const registration: AgentRegistration = { token: randomUUID(), bootId: session.bootId, agent: session.self.identity, ancestors, registeredAt: new Date().toISOString() };
    await withFileLock(runtimePath, async () => {
        const runtime = await readRuntime(runtimePath);
        if (runtime.registrations.length >= 1024) fail("AGENT_REGISTRY_FULL", "Agent 註冊已滿，請先 prune 已失效的記錄");
        runtime.registrations.push(registration);
        await atomicWrite(runtimePath, runtime, 4 * 1024 * 1024);
    });
    return { registrationId: registration.token, pid: process.pid, protectedPids: [process.pid, ...ancestors.map(item => item.pid)], runtimePath };
}

export async function unregisterAgent(registrationId: string, projectDir?: string): Promise<{ changed: boolean; registrationId: string; runtimePath: string }> {
    if (!new RegExp(UUID_PATTERN).test(registrationId)) fail("INVALID_REGISTRATION_ID", "registrationId 格式無效");
    const { runtimePath } = filenames(projectDir), session = await currentSession();
    return withFileLock(runtimePath, async () => {
        const runtime = await readRuntime(runtimePath), target = runtime.registrations.find(item => item.token === registrationId);
        if (!target) return { changed: false, registrationId, runtimePath };
        if (target.bootId !== session.bootId || !equalIdentity(target.agent, session.self.identity)) {
            fail("REGISTRATION_NOT_OWNED", "只能清理目前 Agent 自己的註冊，不能刪除其他 Agent 的記錄");
        }
        runtime.registrations = runtime.registrations.filter(item => item.token !== registrationId);
        await atomicWrite(runtimePath, runtime, 4 * 1024 * 1024);
        return { changed: true, registrationId, runtimePath };
    });
}

export async function pruneAgentRegistrations(projectDir?: string): Promise<{ changed: boolean; removedRegistrationIds: string[]; remainingRegistrations: number; runtimePath: string }> {
    const { runtimePath } = filenames(projectDir);
    return withFileLock(runtimePath, async () => {
        const runtime = await readRuntime(runtimePath), protection = await inspectRuntime(runtime, await currentSession(), runtimePath);
        const removedRegistrationIds = protection.staleRegistrations.filter(item => item.prunable).map(item => item.token);
        const removed = new Set(removedRegistrationIds);
        runtime.registrations = runtime.registrations.filter(item => !removed.has(item.token));
        if (removed.size) await atomicWrite(runtimePath, runtime, 4 * 1024 * 1024);
        return { changed: removed.size > 0, removedRegistrationIds, remainingRegistrations: runtime.registrations.length, runtimePath };
    });
}
