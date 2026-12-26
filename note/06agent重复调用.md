# 06　Agent 怎么一直在叫自己人

2026.12.26　｜　DG_Ring0x0 开发日记

今天在 openEuler 上测试 ./agent.sh 的交互模式的时候，发现agent的响应时间太长了，大概有个几分钟。看了一下发现是CPU Agent 被反复初始化了五次。

~~~text
[Policy] ALLOW supervisor -> delegate_cpu
[Runtime] CPU Agent initialized
[Policy] ALLOW cpu -> detect_cgroup
~~~

又测试了一下 eBPF，发现同一次请求中 CPU Agent 被调用了三次。

### Supervisor重复委派的问题

目前发现的问题是：

- Supervisor 拿到专业Agent的结果后，仍然可能要求它重新诊断。
- 每次委派都需要重新初始化Session。
- 已经调用过的工具可能被重复调用。

先建个分支，解决重复委派的问题。

## 第一次修改，怎么直接不回答了

先改了一下Supervisor的提示词，让它尽量一次把任务交代清楚，顺便在程序里也限制了一下。同一次请求里，Supervisor再找同一个Agent就先用已有的结果，确实缺数据的时候再允许补采一次。

限制重复委派之后，CPU Agent 确实只被调用了一次，但是eBPF和cgroup查询都出现了其他问题。

~~~text
no complete diagnosis
~~~

工具已经调用了，但是没有生成完整的诊断报告。之前重复委派虽然慢，至少最后还能拿到结果，现在直接没有结果了。

先加个输出不完的时候保存结果，至少不丢失看看情况

### 把工具结果和模型回答分开

加了diagnosisRecovery.ts

主要解决以下几个问题：

- 模型回答为空时，保留已经成功取得的工具结果。
- 模型输出被截断时，尝试恢复已有的诊断数据。
- Agent 超时时，将本轮取得的数据作为部分结果返回。
- 不把失败的工具调用当成有效的诊断证据。

eBPF可以正常返回，但是cgroup查询还是出现了超时。

不过这次没有直接丢掉结果，Supervisor根据七次只读工具调用取得的数据，仍然给出了部分诊断报告。

## 查个cgroup调用太多工具

发现查个cgroup，调用了一堆工具，连cpu型号都查了，太浪费了这样

继续修改后提交，再次测试三个问题：

- 综合分析 CPU、内存、网络和系统安全状态。
- 使用 eBPF 采集全系统三秒的数据。
- 查询当前 cgroup 版本及支持的 CPU 管理能力。

第三个问题的工具调用记录变成了：

~~~text
[Policy] ALLOW supervisor -> delegate_cpu
[Policy] ALLOW cpu -> detect_cgroup
[Policy] ALLOW cpu -> list_cgroups
~~~

这次没有出现超时，也没有在报告后面重复输出原始 JSON。


最后三个问题都正常完成了，cgroup 的工具调用记录也从七次减少到了两次。

> 模型没有写完报告，不代表前面从系统中采集的数据没有用。

### 目前还有的问题

- 普通综合诊断仍然可能主动调用 eBPF。
- 没有记录每次修改前后的完整耗时，暂时不能确定具体的性能提升。
