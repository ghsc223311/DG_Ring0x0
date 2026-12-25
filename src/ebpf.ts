import { spawn, execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { release } from "node:os";
import { createInterface } from "node:readline";
import { collectorBinary as binary, History, moduleNames, summarize } from "./core/ebpf.js";
import { compare, snapshot } from "./core/ebpfProc.js";
import { describeCollector } from "./core/syscall.js";
import { explainSlowCall } from "./core/syscallErrors.js";

const emit = (data: unknown) => console.log(JSON.stringify(data));

const usage = `Linux x86_64 · 只读 eBPF 采集
构建需要支持 BPF 的 Clang、Linux UAPI 头文件、libbpf 1.x 开发包、GCC 和 Make。
  make -C ebpf
  npm run ebpf -- check
已有 BPF 挂载权限时，可直接运行
  npm run --silent ebpf -- watch [--pid PID | --clangd] [--seconds N] [--modules cpu,memory,io,network,syscall]
只给原生采集器提权时，可通过管道运行（示例为全系统采集 10 秒）
  sudo core/ebpf-collector 0 10 | npm run --silent ebpf -- pipe
  sudo core/ebpf-collector PID 0 cpu syscall | npm run --silent ebpf -- pipe
syscall 按 x86_64 原生系统调用号统计已完成的调用，指定 PID 时仅统计该进程，慢调用 ≥10 ms，每秒最多输出 64 条。
kernelPathStatus 为 not_requested 表示全系统模式正常跳过内部函数。指定 PID 时 active 表示已启用，unavailable 表示回退至基础统计。
嵌套及调度耗时不可与系统调用耗时相加。慢调用明细包含 errorName 和 errorMeaning。
errors 表示内核负错误返回，包含正常超时等情况，内部重启单独计数。nr=512 汇总超出范围的编号。
原生参数依次为 PID、秒数、模块名列表。0 表示不指定进程或持续运行。默认启用所有模块。
在 watch 终端输入 history 60 查看最近 60 秒。也可向 status.readerPid 发送 SIGUSR2 查看最近 5 分钟。
输出为 JSON Lines。unavailable 表示挂载失败，null 表示没有可用数据。百分位为微秒区间。
单次目标调度等待达到 10 ms 时记录 5 秒线程明细，每秒最多输出 128 条。Ctrl+C 停止。
实机测试可执行 sudo -v 后运行 node tests/ebpf-live.mjs --sudo，仅原生采集器使用 sudo。`;

function clangdPid() {
    const found = readdirSync("/proc").filter(name => {
        if (!/^\d+$/.test(name)) return false;
        try { return readFileSync("/proc/" + name + "/comm", "utf8").trim() === "clangd"; }
        catch { return false; }
    });
    if (found.length !== 1) throw new Error("Expected one clangd process. Set --pid explicitly. Matches: " + found.join(","));
    return Number(found[0]);
}

function options(args: string[]) {
    let pid = 0, seconds = 0, clangd = false;
    let modules: string[] = [...moduleNames];
    const seen = new Set<string>();
    while (args.length) {
        const key = args.shift()!;
        if (seen.has(key)) throw new Error("Repeated argument " + key);
        seen.add(key);
        if (key === "--clangd") { clangd = true; continue; }
        const value = args.shift() ?? "";
        if (key === "--modules") {
            modules = value.split(",");
            if (modules.some(s => !moduleNames.some(name => s === name))) throw new Error("Invalid module list");
        } else if (key === "--pid" || key === "--seconds") {
            if (!/^[1-9]\d*$/.test(value) || Number(value) > 2147483647) throw new Error("Invalid value for " + key);
            if (key === "--pid") pid = Number(value);
            else seconds = Number(value);
        } else throw new Error("Unknown argument " + key);
    }
    if (pid && clangd) throw new Error("Select either --pid or --clangd");
    return { pid: clangd ? clangdPid() : pid, seconds, modules };
}

async function main() {
    const [action = "check", ...args] = process.argv.slice(2);
    if (action === "help" || action === "--help") {
        console.log(usage);
        return;
    }
    const linux = process.platform === "linux";
    const built = existsSync(binary);
    if (action === "check") {
        emit({ event: "environment", platform: process.platform, kernel: release(), arch: process.arch, built,
            btf: linux && existsSync("/sys/kernel/btf/vmlinux"), proc: linux && existsSync("/proc/stat"),
            uid: process.getuid?.() ?? null, attach: "untested" });
        return;
    }
    if (action !== "watch" && action !== "pipe") throw new Error("Expected check, watch or pipe");
    if (!linux) throw new Error("eBPF requires Linux");
    if (action === "pipe" && args.length) throw new Error("Pass sampling options to the native collector");
    const settings = options(args);
    const hz = Number(execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8" }).trim());
    if (!Number.isFinite(hz) || hz <= 0) throw new Error("Invalid CLK_TCK");
    if (action === "watch" && !built) throw new Error("Build with make -C ebpf first");
    const history = new History<ReturnType<typeof summarize>>();
    const child = action === "watch" ? spawn(binary, [String(settings.pid), String(settings.seconds), ...settings.modules],
        { stdio: ["ignore", "pipe", "inherit"] }) : undefined;
    const completion = child && new Promise<number>(resolve => {
        child.once("error", error => { console.error(error.message); resolve(1); });
        child.once("close", (code, signal) => resolve(code ?? (signal === "SIGINT" ? 0 : 1)));
    });
    const input = createInterface({ input: child?.stdout ?? process.stdin, terminal: false });
    let pid = 0, io = false, status = false;
    let before: ReturnType<typeof snapshot> | undefined;
    function replay(seconds: number) {
        const rows = history.recent(seconds, Number(process.hrtime.bigint() / 1000000n));
        emit({ event: "history", seconds, count: rows.length, samples: rows });
    }
    const commands = child && process.stdin.isTTY ? createInterface({ input: process.stdin }) : undefined;
    commands?.on("line", line => {
        const match = /^history(?: (\d+))?$/.exec(line.trim());
        const n = Number(match?.[1] ?? 300);
        if (match && n >= 1 && n <= 300) replay(n);
        else console.error("history [1-300]");
    });
    process.on("SIGUSR2", () => replay(300));
    const stop = () => { if (child) child.kill("SIGTERM"); else input.close(); };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    let finished = false;
    try {
        for await (const line of input) {
            const frame = JSON.parse(line);
            if (frame.event === "status") {
                if (status || !Number.isInteger(frame.pid) || frame.pid < 0) throw new Error("Invalid collector status");
                status = true;
                pid = frame.pid;
                io = frame.io === "active";
                emit({ ...describeCollector(frame), readerPid: process.pid });
                if (!moduleNames.some(m => frame[m] === "active")) process.exitCode = 1;
            } else if (!status) throw new Error("Missing collector status");
            else if (frame.event === "baseline") before = snapshot(io);
            else if (frame.event === "sample") {
                if (!before || !Number.isSafeInteger(frame.monoMs) || !(frame.intervalMs > 0))
                    throw new Error("Invalid collector interval");
                const after = snapshot(io);
                const row = summarize(frame, compare(before, after, pid, hz));
                before = after;
                history.add(row);
                emit(row);
            } else if (frame.event === "slow_syscall") emit(explainSlowCall(frame));
            else if (frame.event === "thread" || frame.event === "target_exit") emit(frame);
            else throw new Error("Invalid collector event");
        }
        if (!status) throw new Error("Collector returned no status");
        finished = true;
    } finally {
        commands?.close();
        if (!finished && child && child.exitCode === null && child.signalCode === null) child.kill();
        if (completion && await completion) process.exitCode = 1;
    }
}

main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
});
