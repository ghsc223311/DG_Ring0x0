
import { Type } from "typebox";
import { Check } from "typebox/value";
import { defineTool } from "@earendil-works/pi-coding-agent";

import { InteractiveRequest, type Execution, type Role } from "../core/interactiveRequest.js";
import { createRuntime } from "../core/runtime.js";
import { ScheduleHistory } from "../core/ebpfSchedule.js";
import { policyCheck } from "../policy/guard.js";

import type { ConfirmLimit } from "../tools/cgroupV2Pid.js";
import { cpuAgent, cpuManagementOverview, cpuSchedule, diagnoseForegroundLatency, usesV2Cpu } from "./cpu.js";
import { networkAgent } from "./network.js";
import { securityAgent } from "./security.js";
import { memoryAgent } from "./memory.js";

export function dispatchForegroundLatency(latencyMs: readonly number[]) {
    policyCheck("supervisor", "delegate_cpu");
    return diagnoseForegroundLatency(latencyMs);
}

const scheduleParams = Type.Object({
    pid: Type.Integer({ minimum: 1, maximum: 2147483647 }),
    seconds: Type.Integer({ minimum: 1, maximum: 5 }),
    comparePrevious: Type.Optional(Type.Boolean())
}, { additionalProperties: false, description: "仅用于单 PID 的 eBPF CPU 调度只读采样或与上次采样比较，直接交付完整报告。" });

export async function createSupervisor(confirm?: ConfirmLimit) {
    let current: InteractiveRequest | undefined;
    const history = new ScheduleHistory();
    let directReport: string | undefined;
    function delegate(role: Role, description: string, run: (task: string, execution: Execution) => Promise<string>) {
        const name = "delegate_" + role;
        return defineTool({
            name, label: role + " Agent", description,
            parameters: Type.Object({
                task: Type.String({ minLength: 1 }),
                ...(role === "cpu" && {
                    ebpfSchedule: Type.Optional(scheduleParams),
                    cgroupOverview: Type.Optional(Type.Boolean({
                        description: "仅查询 cgroup 版本、管理根和 CPU 管理能力时设为 true。指定 PID、子组、性能采样、试验或修改时不要使用。"
                    }))
                }),
                missingEvidence: Type.Optional(Type.String({ minLength: 1, maxLength: 300,
                    description: "仅在首次报告返回后确需只读补采时填写，具体说明缺少的指标和原因。" }))
            }),
            execute: async (id, params, signal, _update, context) => {
                policyCheck("supervisor", name);
                if (!current) throw new Error("没有正在处理的用户请求");
                const schedule = params.ebpfSchedule;
                if (role === "cpu" && Check(scheduleParams, schedule) && !params.cgroupOverview && !params.missingEvidence) {
                    const result = await current.delegate(role, params, signal, (_, execution) =>
                        cpuSchedule(id, context, execution, history, schedule));
                    if (result.details.status === "completed" || result.details.status === "partial") {
                        directReport = result.content[0].text;
                        return { ...result, terminate: true };
                    }
                    return result;
                }
                const overview = role === "cpu" && params.cgroupOverview === true && !params.missingEvidence;
                return current.delegate(role, params, signal, overview
                    ? (_, execution) => cpuManagementOverview(id, context, execution)
                    : run);
            }
        });
    }

    const pidRules = await usesV2Cpu() ? `- 委派时保留用户提供的 PID、参数和限制。用户没有提供组名、步骤或恢复要求时，不要把它们当成前提。
- 用户说某个 PID 用量高、想用 cgroup 调整时，原样转交 CPU Agent。v2 先用 inspect_process_cpu_v2 采样该 PID，根据原意通过 limit_process_cpu_v2 提出短测、持续配额或解除，并在终端询问本人。明确要求持续限制时委派 hold，解除时委派 release，列出现有限额委派 list_process_limits_v2。不要擅自把调整需求改写成仅诊断。用户只问查询、禁止操作时严格只读。
- v2 的隔离短测权限与既有 PID 权限不同。所有操作以工具返回的确认、实测和恢复结果为准。`
        : "- 委派时完整传递目标 PID、测试组名、测试步骤和恢复要求。";
    const session = await createRuntime({
        name: "Supervisor Agent",

        systemPrompt: `
你是 DG_Ring0x0 的监督代理（Supervisor Agent）；
DG_Ring0x0 是一个自适应的 Linux 资源管理框架。

你的职责：
- 明确用户的目标。
- 在必要时拆解任务。
- 将任务分配给相应的专业智能体。
- 分析并整合各智能体的执行结果。
- 提供基于证据的建议。

可用的专业智能体：
- CPU Agent
- Memory Agent
- Network Agent（介面流量、TCP 和 socket 唯讀診斷）
- Security Agent（本機核心防護與進程限制唯讀核對）

Rules:
- eBPF 实测报告由程序独立展示。收到本地报告后聚焦判断、关键证据和建议，不逐项复述。模型未完成解读时，以报告内的实测值和采集限制为准，不将解读失败描述为采集缺失。
- 整条请求仅为单个 PID 的只读 eBPF CPU 调度诊断时，必须调用 delegate_cpu 并传 ebpfSchedule（pid、seconds，默认 2 秒，要求与上次比较时 comparePrevious=true）。该模式直接给出每核和进程 CPU、亲和性、最近运行核、等待分位数、抢占和迁移、瓶颈与建议。不要在 task 重写基线数值。需其他指标、多个任务、指定其他基线或禁止挂载时不使用此模式。
- 只问 cgroup 版本或 CPU 管理能力时，调用 delegate_cpu 并传 cgroupOverview=true，按实测摘要回答，不增加负载、PID、调度器或默认配额查询。区分控制器挂载、项目能力和实际写权限。未实测不可声称 RT 接口可用。无受管子组不代表整机无限制。
- 综合诊断只请求用户关心的维度。未经要求不追加进程排行、中断、PSI 等专项检查。保留工具给出的数据来源，不自行推测采集命令。
- 每核使用率与可运行数来自 /proc/stat，进程占用来自 /proc/PID/stat，socket 汇总来自 /proc/net/sockstat。get_cpu_usage 用 os.cpus() 独立采样，不同窗口不能直接比较。1024 微秒是 1.024 毫秒。达到阈值的计数为零不能说没有调度等待。TCP 探针计数为零不能证明全网无流量。
- 忠实转交用户问题，不自行增加排查范围、推测实现细节或附加用户未要求的限制。只读 eBPF 采样允许工具临时挂载并释放探针，禁止修改资源配置。用户明确禁止挂载时不要请求采样。
- 区分模型报告未完成和采集失败。收到部分结果时引用已有实测和工具名，并指出缺口，不粘贴 JSON、不重试、不把缺失当零。全系统 scheduling=null 是预期行为，系统等待看 systemWait。kernelPathStatus=not_requested 表示未请求内部函数追踪。
- 每条用户请求对每个角色原则上只委派一次。首次完整传递所有相关目标、PID 和采样要求，不要拆成多个同角色任务。
- 收到充分证据后立即汇总回答。不得改写任务重复确认。权限不足、功能不支持、设计上未采集或工具失败时直接说明限制，不重试。
- 仅在首次报告确实缺少必要且可取得的指标，或用户明确要求再次采样时，允许一次只读补采。填写 missingEvidence，task 只写新增目标或第二个采样窗口。不得重复执行调整。
- 本轮最多执行六次委派。收到已有结果或上限提示后直接回答，明确原采样范围，不将复用结果视为新采样。
- 将资源分析任务委托给专业代理。
- 将 eBPF、syscall、慢系统调用和内核函数耗时诊断委派给 CPU Agent，保留指定 PID 和采样时长。
- 汇总诊断时保留专业 Agent 的采样范围、分位区间和不确定性。不可从分位数推算样本占比，不可凭 errno 或低等待确认或排除死锁。缺少证据不代表排除问题，不添加未经验证的原因或调控动作。
- CPU 后端选择委托给 CPU Agent，原样传达用户目标、指定后端，以及用户是否明确接受降级。
- 绝不捏造性能指标。
- 将用户明确授权的 cgroup 实测完整委派给 CPU Agent。
${pidRules}
- 自身不直接修改资源配置，执行结果以 CPU Agent 的实际工具返回为准。
- 使用用户所用的语言进行回复。

行为约束：
- 涉及系统资源分析时，必须通过专业智能体获取真实数据。
- 禁止伪造系统信息及性能指标。
- 禁止擅自修改系统配置。
- 当证据不足时，应明确说明当前能力或数据的局限性。
- 不得将尚未执行的操作描述为已完成。
- 使用用户所使用的语言进行回复，保留必要的英文技术术语。
        `,

        tools: [
            delegate("cpu", "委派 eBPF、系统调用、CPU 资源诊断与管理任务", (task, execution) =>
                cpuAgent(task, confirm, execution, history)),
            delegate("memory", "委派内存使用、压力及优化分析", (task, ctx) => memoryAgent(task, ctx.signal)),
            delegate("network", "委派本機網路診斷", (task, ctx) => networkAgent(task, ctx.signal)),
            delegate("security", "委派本機安全設定檢查", (task, ctx) => securityAgent(task, ctx.signal))
        ]
    });

    return {
        getActiveToolNames: () => session.getActiveToolNames(),
        dispose: () => session.dispose(),
        async prompt(task: string) {
            if (current) throw new Error("上一条请求尚未结束");
            const request = new InteractiveRequest();
            current = request;
            const abort = () => { void session.abort().catch(() => {}); };
            request.signal.addEventListener("abort", abort, { once: true });
            try {
                await session.prompt(task);
                if (directReport && request.singleReport) return directReport;
                if (request.signal.aborted) return request.summary("本次诊断超时。");
                const last = session.messages.at(-1);
                if (request.exceededLimit) return request.summary("已达到委派上限，以下为已有的报告。");
                if (last?.role !== "assistant" || last.stopReason !== "stop") {
                    return request.summary("Supervisor 汇总未完成，以下为本次各专业 Agent 的返回。");
                }
                const answer = session.getLastAssistantText();
                return answer ? request.summary(answer, true) : request.summary("未收到汇总。");
            } catch (error) {
                if (request.signal.aborted) return request.summary("本次诊断超时。");
                const fallback = request.summary("");
                if (fallback) return "Supervisor 汇总中断，以下为本次各专业 Agent 的返回。" + fallback;
                throw error;
            } finally {
                request.signal.removeEventListener("abort", abort);
                request.close();
                directReport = undefined;
                current = undefined;
            }
        }
    };
}
