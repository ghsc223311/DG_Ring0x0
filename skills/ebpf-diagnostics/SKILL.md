---
name: ebpf-diagnostics
description: 解释 get_ebpf_metrics 返回的调度等待、系统调用、内核函数和采集质量，供 CPU Agent 做只读诊断。
---

# eBPF 只读诊断

先确认观察对象、采样窗口和数据完整性，再解释指标。只使用工具返回的数据。诊断结果不授权提权或自动调控。

## 采集范围与状态

- 以 status.scope、status.pid 和 kernelPathStatus 为准。system 表示全系统，target 表示指定进程。全系统排行不能归因到某个进程。指定 PID 后，systemWait、块设备延迟、全局内存与网络计数仍反映整个系统。
- not_requested 表示全系统模式按设计跳过内部函数追踪。此时 kernelPaths=false 完全正常，无需报错或建议重编内核。
- active 表示已启用嵌套追踪。nested 为空数组表示窗口内没有匹配记录。仅覆盖 read → vfs_read、write → vfs_write、futex → futex_wait。
- unavailable 表示指定 PID 时内部函数追踪降级，基础调用统计仍可用。disabled 表示未选用 Syscall 模块，syscall_unavailable 表示该模块不可用。unknown 表示证据不足。
- PARTIAL 时说明 limitations 中与问题有关的缺口。TARGET_EXIT 表示目标已退出。权限不足时报告权限问题。null 是无数据，零是观测值。unmatched 表示事件未配对，不能直接当作失败调用。

## 指标口径

- monoMs 是单调时钟时间戳，intervalMs 是采样间隔。计数属于各自窗口。比较频率时用计数除以实际窗口秒数。不要把后采样的数据当作历史卡顿现场。
- P50、P95、P99 是等待时间的分桶估计。minUs 含下界，maxExclusiveUs 不含上界，为 null 时只报下界。8192 到 16384 微秒应写成 [8.192, 16.384) 毫秒。跨窗口不能平均分位数。样本数过少要说明。
- 单核满载不代表整机饱和。进程 CPU 百分比以单核为 100%，多线程可超过 100%。抢占次数要结合等待、负载和窗口时长。零迁移不能证明固定了亲和性。缺少每核或进程数据时不猜测。
- calls 统计已配对的调用退出事件。totalUs 为累计墙钟耗时，包含等待和嵌套函数耗时，多线程可重叠。不可与 innerUs、调度等待重复相加。topByTime 按累计耗时排序，slowest 仅包含最慢的少量已上报明细。
- errorRate 为 errors / calls 的比例，按百分数展示时乘 100。跨窗口用总 errors 除以总 calls。errors 包含超时等负返回，不等于应用失败次数。restarts 单独计数。仅对明细引用 kernelError、errorName 和 errorMeaning，不能从汇总推断具体错误码。
- futex 超时可能是定时等待，不能据此断言锁竞争或死锁。clock_nanosleep 和 nanosleep 通常是主动休眠。epoll_wait 可能是事件循环空闲。read 可能等待文件、管道或套接字，不能单凭耗时认定磁盘拥堵。

## 回复

先给出采集范围和主要发现，再引用关键数据、可能原因及验证建议。指出证据局限。区分观察到的事实和推测，勿声称已执行优化。
