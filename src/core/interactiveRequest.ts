import { IncompleteDiagnosis } from "./diagnosisRecovery.js";

export type Role = "cpu" | "memory" | "network" | "security";
export interface Delegation {
    task: string;
    missingEvidence?: string;
}
export interface Execution {
    signal: AbortSignal;
    followUp: boolean;
    retainReport?(report: string): void;
    outsideDiagnosis<T>(action: () => Promise<T>): Promise<T>;
}

// Do not time out a human confirmation, resource operation or its cleanup.
class Deadline {
    readonly controller = new AbortController();
    private timer?: NodeJS.Timeout;
    private started = 0;
    private pauses = 0;
    constructor(private remaining: number, private message: string) { this.start(); }

    private start() {
        this.started = performance.now();
        this.timer = setTimeout(() => this.controller.abort(new Error(this.message)), this.remaining);
    }
    stop() { clearTimeout(this.timer); }
    async pause<T>(action: () => Promise<T>): Promise<T> {
        this.controller.signal.throwIfAborted();
        if (++this.pauses === 1) {
            this.stop();
            this.remaining -= performance.now() - this.started;
        }
        try { return await action(); }
        finally { if (--this.pauses === 0) this.start(); }
    }
}

interface Job {
    key: string;
    task: string;
    result: Promise<string>;
    report?: string;
    sources?: string[];
    status: "completed" | "partial" | "failed";
}

// One instance per user message, never shared across the interactive session.
export class InteractiveRequest {
    private readonly jobs = new Map<Role, Job[]>();
    private readonly evidence: string[] = [];
    private readonly deadline: Deadline;
    private attempts = 0;
    private executions = 0;

    constructor(private agentMs = 90_000, totalMs = 180_000) {
        this.deadline = new Deadline(totalMs, "本次诊断超时");
    }
    get signal() { return this.deadline.controller.signal; }
    get exceededLimit() { return this.attempts > 8; }
    get singleReport() { return this.executions === 1; }
    close() { this.deadline.stop(); }
    summary(reason: string, partialOnly = false) {
        const reports = [...this.jobs].flatMap(([role, jobs]) =>
            jobs.filter(job => job.report && (!partialOnly || job.status === "partial"))
                .map(job => {
                    const report = job.report!;
                    if (partialOnly && job.sources?.length &&
                        job.sources.every(source => source.includes("cgroup") && reason.includes(source)))
                        return `[${role}] 部分结果（${report.split("\n", 1)[0]}）`;
                    return `[${role}] ${report}`;
                }));
        const answer = [reason, ...reports].join("\n");
        const missing = this.evidence.filter(report => !answer.includes(report));
        return [answer, ...missing].join("\n");
    }

    async delegate(role: Role, input: Delegation, signal: AbortSignal | undefined,
        run: (task: string, execution: Execution) => Promise<string>) {
        this.signal.throwIfAborted();
        signal?.throwIfAborted();
        const reply = (text: string, status: string, terminate = false) => ({
            content: [{ type: "text" as const, text }], details: { role, status }, terminate
        });
        // Bound even repeated cache hits. Keep the completed reports for the CLI.
        this.attempts++;
        if (this.exceededLimit) {
            return reply(this.summary("已达到委派请求上限，以下为已完成的报告。"), "limit", true);
        }
        const task = input.task.trim();
        if (!task) return reply("委派任务不能为空。", "invalid");
        const key = task.replace(/\s+/g, " ");
        const jobs = this.jobs.get(role) ?? [];
        const last = jobs.at(-1);
        const missing = input.missingEvidence?.trim();
        const same = jobs.find(job => job.key === key);
        const canSupplement = missing && last?.report && last.status === "completed" && !same &&
            jobs.length === 1 && this.executions < 6;
        if (last && !canSupplement) {
            const job = same ?? last;
            const report = await job.result;
            return reply(`未重复执行。已有任务「${job.task}」的结果如下，仅覆盖原任务范围。请汇总已有证据并说明局限。\n${report}`,
                job.status === "completed" ? "reused" : job.status);
        }
        if (this.executions >= 6) return reply("已达到执行上限，请汇总已有结果。", "limit");

        const timer = new Deadline(this.agentMs, "专业 Agent 诊断超时");
        const abort = AbortSignal.any([this.signal, timer.controller.signal, ...(signal ? [signal] : [])]);
        const job: Job = {
            key, task, status: "completed",
            // Publish the in-flight promise before invoking any specialist.
            result: Promise.resolve().then(async () => {
                abort.throwIfAborted();
                const report = await run(last ? `仅只读补采，缺少的证据：${missing}\n${task}` : task, {
                    signal: abort, followUp: !!last,
                    retainReport: report => this.evidence.push(report),
                    outsideDiagnosis: action => this.deadline.pause(() => timer.pause(action))
                });
                abort.throwIfAborted();
                if (!report.trim()) throw new Error("未取得有效报告");
                return report;
            }).catch(error => {
                if (error instanceof IncompleteDiagnosis) {
                    job.status = error.partial ? "partial" : "failed";
                    job.sources = error.sources;
                    return timer.controller.signal.aborted ? "专业 Agent 诊断超时。\n" + error.message : error.message;
                }
                job.status = "failed";
                return timer.controller.signal.aborted ? "专业 Agent 诊断超时，停止重试。" :
                    `专业 Agent 执行失败，停止重试。\n${error instanceof Error ? error.message : "未取得报告"}`;
            }).finally(() => timer.stop())
        };
        this.executions++;
        jobs.push(job);
        this.jobs.set(role, jobs);
        job.report = await job.result;
        return reply(job.report, job.status);
    }
}
