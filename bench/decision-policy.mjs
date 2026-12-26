export const arms = ["default", "fixed", "agent"];
export function sequence(round, index) {
    const offset = (round + index) % 3;
    const order = arms.slice(offset).concat(arms.slice(0, offset));
    return Math.floor(round / 3) % 2 ? order.reverse() : order;
}
export function parseChoice(response) {
    if (response.partial) throw Error("Incomplete specialist results");
    const match = response.summary.trim().match(/(?:^|\n)CHOICE=(default|sched_ext)$/);
    if (!match) throw Error("Missing terminal scheduler choice");
    return match[1];
}
export function verify(base, actual) {
    if (base.checksum !== actual.checksum || base.samples !== actual.samples ||
        base.workers !== actual.workers || base.scenario !== actual.scenario) throw Error("Different workload");
    if (![base, actual].every(r => Number.isFinite(r.workMs) && r.workMs > 0 &&
        Number.isFinite(r.elapsedMs) && r.elapsedMs > 0 &&
        (!r.samples || Number.isFinite(r.timerP99Ms) && r.timerP99Ms > 0))) throw Error("Invalid measurement");
    const elapsedRatio = actual.elapsedMs / base.elapsedMs;
    const tailRatio = base.samples ? actual.timerP99Ms / base.timerP99Ms : null;
    return { elapsedRatio, tailRatio, regression: elapsedRatio > 1.10 || (tailRatio !== null && tailRatio > 1.20) };
}
export function median(a) {
    const sorted = [...a].sort((x,y) => x-y);
    const mid = Math.floor(sorted.length / 2);
    return (sorted[mid] + sorted[sorted.length - mid - 1])/2;
}
