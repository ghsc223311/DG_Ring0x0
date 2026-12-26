---
name: ebpf-diagnostics
description: 解释 get_ebpf_metrics 返回的调度等待、系统调用、内核函数和采集质量，供 CPU Agent 做只读诊断。
---

# eBPF 只读诊断

先确认观察对象、采样窗口和数据完整性，再解释指标。只使用工具返回的数据。诊断结果不授权提权或自动调控。

## 采集范围与状态

- 以 status.scope、status.pid 和 kernelPathStatus 为准。system 表示全系统，target 表示指定进程。全系统排行不能归因到某个进程。指定 PID 后，systemWait、块设备延迟、全局内存与网络计数仍反映整个系统。
- not_requested 表示全系统模式按设计跳过内部函数追踪。此时 kernelPaths=false 完全正常，无需报错或建议重编内核。
- 全系统模式的 scheduling=null 和 targetWait=null 是预期行为。这两个字段仅对应目标 PID。全系统调度等待看每个窗口的 systemWait 和合并后的 combinedWait.system。
- active 表示已启用嵌套追踪。nested 为空数组表示窗口内没有匹配记录。仅覆盖 read → vfs_read、write → vfs_write、futex → futex_wait。
- unavailable 表示指定 PID 时内部函数追踪降级，基础调用统计仍可用。disabled 表示未选用 Syscall 模块，syscall_unavailable 表示该模块不可用。unknown 表示证据不足。
- PARTIAL 时说明 limitations 中与问题有关的缺口。TARGET_EXIT 表示目标已退出。权限不足时报告权限问题。null 是无数据，零是观测值。unmatched 表示事件未配对，不能直接当作失败调用。

## 指标口径

- get_ebpf_metrics 联合使用内核探针和 procfs。调度等待来自 eBPF；proc.cores[].busyPct 来自 /proc/stat 两次读数的差值，proc.runnableIncludingRunning 来自同文件的 procs_running 瞬时读数。目标 CPU 和 Top CPU 来自 /proc/PID/stat 差值。不能把这些全部归为探针直接测量。
- get_cpu_usage 是独立的 Node.js os.cpus() 整机采样，与每核统计可能不同窗、不同口径。各自注明来源和时间，禁止将一个窗口的整机均值与另一窗口的每核峰值直接比较。TCP 计数为零只代表对应事件在窗口内未观测到，不能断言所有协议无流量。
- count 大于零表示观察到等待样本。即使长等待占比为零，也只能说未观察到达到该阈值的等待，不能说没有排队或延迟。1024 µs 是 1.024 ms，禁止改写成精确的 1 ms。count 为零时占比未知。

- monoMs 是单调时钟时间戳，intervalMs 是采样间隔。计数属于各自窗口。比较频率时用计数除以实际窗口秒数。不要把后采样的数据当作历史卡顿现场。
- P50、P95、P99 是等待时间的分桶估计。minUs 含下界，maxExclusiveUs 不含上界，为 null 时只报下界。8192 到 16384 微秒应写成 [8.192, 16.384) 毫秒。跨窗口不能平均分位数。样本数过少要说明。
- 单核满载不代表整机饱和。进程 CPU 百分比以单核为 100%，多线程可超过 100%。抢占次数要结合等待、负载和窗口时长。零迁移不能证明固定了亲和性。缺少每核或进程数据时不猜测。
- calls 统计已配对的调用退出事件。totalUs 为累计墙钟耗时，包含等待和嵌套函数耗时，多线程可重叠。不可与 innerUs、调度等待重复相加。topByTime 按累计耗时排序，slowest 仅包含最慢的少量已上报明细。
- errorRate 为 errors / calls 的比例，按百分数展示时乘 100。跨窗口用总 errors 除以总 calls。errors 包含超时等负返回，不等于应用失败次数。restarts 单独计数。仅对明细引用 kernelError、errorName 和 errorMeaning，不能从汇总推断具体错误码。
- futex 超时可能是定时等待，不能据此断言锁竞争或死锁。clock_nanosleep 和 nanosleep 通常是主动休眠。epoll_wait 可能是事件循环空闲。read 可能等待文件、管道或套接字，不能单凭耗时认定磁盘拥堵。

## 推理边界

- 仅能看到采集窗口内成功配对的系统调用退出。仍未返回的调用可能完全不可见。futex 的 ETIMEDOUT 只说明本次等待到期，EAGAIN 可能是条件已变化，反复 EAGAIN 也不是死锁特征码。低调度等待、低 CPU 或其他线程持续返回，都不能确认或排除死锁、活锁或业务停滞。还需线程栈、锁依赖和业务进度证据。
- 排序后第 ceil(count × 0.95) 项所在桶就是 P95 桶。P95 落在某桶不能推出 95% 的样本超过桶下界。P50 和 P95 同桶也不能推出绝大多数样本都在该桶。只用 thresholds 的 atLeastUs、count、ratio 报告达到阈值的数量和比例。10 ms 处没有桶边界，不能给精确占比。跨窗口使用 combinedWait，并说明覆盖窗口数。
- poll 超时通常返回 0，有事件就绪则返回正数。kernelError=0 只说明没有负错误返回，区分不了上述情况。非阻塞 connect 未完成通常返回 EINPROGRESS，UNIX 域等特定场景可返回 EAGAIN。需后续 SO_ERROR 等证据判断连接结果。innerUs 本身也可能含调度等待。
- Linux load average 包含运行中、可运行和不可中断睡眠任务，区分于瞬时 runnableIncludingRunning 和 CPU 使用率。不要将不同时间的单独采样拼成同一现场。

## 判断局部竞争

- 使用同一窗口中 aligned 为真的 proc.cores[].busyPct、proc.target.cpuPct 和调度等待交叉验证。aligned 为假时分开报告。lastCpu 只表示主线程最近运行的核心。scheduling.cores 是有切换记录的核心，targetRunUs 在切出时记账，可能跨窗口，不能据此反算 CPU 利用率。workload 仅为启发式提示。
- affinity 是窗口末快照。leaderAllowedCpuList 是主线程有效允许集合。只有 complete 和 uniform 均为真才能将其用于所有已检查线程。集合受限不能说明一定由 taskset 设置。核对目标所在核心忙碌程度、其他核余量、抢占和等待后再讨论局部竞争。
- 怀疑配额限流时只使用当前会话提供的只读工具。v1 可调用 get_process_cgroup，仅在目标线程归属一致、确认属于允许查询的管理根直接子组时，用 get_cgroup_cpu_stats 的 sampleMs 查询增量，区分 nr_throttled 与 throttled_time（纳秒）。
- v2 可用 get_process_cgroup_v2 查询 PID 归属。get_cgroup_v2_cpu 读取管理根，不能用管理根统计推断目标子组的限流情况。区分 throttled_usec（微秒）与 v1 的纳秒值。工具缺失或归属无法确认时报告未知。注明独立采样窗口，不能将组级限流归因到单个线程。禁止修改配额、移动进程或切换调度器。

## 回复

工具向模型提供本地聚合的可读文本，原始逐窗结果保留在 details。综合报告中的每核平均按 procfs 间隔加权，系统调用先按编号合并再排行，块 I/O 延迟从合并直方图计算。分清各模块覆盖窗口、未观测事件与无数据。交互式 CLI 独立附上实测报告，回答聚焦用户的问题、异常证据、可能原因与建议，不重复抄录整份报告。

交互式单 PID 调度诊断可直接返回本地报告。若工具已给出本次和上次有效基线，直接引用所需指标和结论，避免重复展开每秒数据。每核与目标 CPU 是按 procfs 实际间隔加权的近似值，抢占和迁移为各窗口增量之和，分位数来自合并直方图。未得到相同 PID 和启动时间的历史记录时，明确说明基线缺失。仅比较已有采样，不通过重采构造历史基线。

先给出采集范围和主要发现，再引用关键数据、可能原因及验证建议。指出证据局限。区分观察到的事实和推测，勿声称已执行优化。
