# DG_Ring0x0 
Adaptive Resource Management Agent for openEuler - OS Competition 2026

DG_Ring0x0 是一個面向 Linux 的自適應資源管理 Agent 框架，基於 PI SDK 構建多智能體協作架構，通過系統指標採集、Workload 分析、資源策略調整與效果驗證，探索 AI 驅動的操作系統資源管理。

項目優先使用 Linux 原生資源管理機制，並探索 sched_ext / eBPF 調度後端，以兼顧不同 Linux 發行版的兼容性。

架構設計:

![初版架構](image/DG_Ring0x0_01.png)
參考 :  [PI SDK](https://github.com/earendil-works/pi/tree/main)

install :
```sh
git clone https://github.com/ghsc223311/DG_Ring0x0.git
cd DG_Ring0x0
npm ci
cp .env.example .env
```
在.env加入自己的api `DEEPSEEK_API_KEY=your_api_key`

配置模型:
```sh
npm run pi
/model
```
選中要用的模型
启動 Agent:
```sh
npm start
```
使用示例:
```sh
DG_Ring0x0 > hi
DG_Ring0x0 > 查看当前 CPU 信息
DG_Ring0x0 > 分析当前内存使用情况
DG_Ring0x0 > 分析当前系统资源使用情况
```

# CPU 資源管理實測
在另一個終端啟動測試負載：

```sh
yes > /dev/null &
```
在 Agent 中輸入以下任務:

```sh
DG_Ring0x0 > 查找刚启动的 yes 测试进程，确认目标后自动创建测试 cgroup，依次测试单核等价 50% 和 20% 的 CPU 配额，采样 CPU 使用率及限流统计，最后恢复原配置和进程归属并清理测试组。
```
CPU Agent 通過 cgroup Tools 完成資源調整

# Cgroup Policy CLI
在專案根目錄使用 CLI 管理本機資源策略，無需修改 Agent 提示詞或手動編輯 .env
```sh
npm run cgroup:policy -- help
```
# 測試
```sh
npm run typecheck
node --import tsx --test tests/cgroup.test.ts tests/cgroup-policy.test.ts tests/cgroup-root.test.ts
```


工具列表:
- [scx](https://github.com/sched-ext/scx)
- cgroup v1/v2


# 開發環境 
- 本項目使用了 `openEuler 24.03 LTS SP3 x86_64` 環境進行開發
- Runtime：Node.js / TypeScript
- Agent Framework：PI SDK
- Native Resource Backend：Linux cgroup v1 CPU Controller
- Planned Scheduling Backend：sched_ext / eBPF
