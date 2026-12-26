import { execFileSync } from "node:child_process";
import { compare, snapshot } from "./ebpfProc.js";

export type ProcWindow = ReturnType<typeof compare> & {
    aligned: boolean; skewMs: number; rankings: boolean; targetStart?: string
};

// Capture at baseline and each native sample, before any model/report processing.
export function createSampler(pid: number, io: boolean, rankings: boolean,
    hz = Number(execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8", timeout: 1000 })),
    capture = snapshot) {
    if (!Number.isFinite(hz) || hz <= 0) throw new Error("Invalid CLK_TCK");
    let before: ReturnType<typeof snapshot> | undefined;
    let previousMono = 0;
    return (frame: { event: string; monoMs: number; intervalMs: number }): ProcWindow | undefined => {
        if (frame.event !== "baseline" && frame.event !== "sample") return;
        if (!Number.isSafeInteger(frame.monoMs)) throw new Error("Invalid collector time");
        if (frame.event === "baseline") {
            if (before) throw new Error("Duplicate collector baseline");
            previousMono = frame.monoMs;
            before = capture(io, rankings ? undefined : pid, pid);
            return;
        }
        const delta = frame.monoMs - previousMono;
        if (!before || !(frame.intervalMs > 0) || delta !== frame.intervalMs)
            throw new Error("Invalid collector interval");
        const after = capture(io, rankings ? undefined : pid, pid);
        const proc = compare(before, after, pid, hz);
        previousMono = frame.monoMs;
        before = after;
        const skewMs = Math.abs(proc.intervalMs - delta);
        return { ...proc, rankings, skewMs, aligned: skewMs <= delta * 0.2,
            targetStart: proc.target ? after.processes.get(pid)?.start : undefined };
    };
}
