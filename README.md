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
cp -n .env_exmaple .env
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

## sched_ext 試驗

在已啟用 sched_ext 內核支援的隔離 Linux 虛擬機中執行。試驗使用可信的前台調度器，開始前確認 `/sys/kernel/sched_ext/state` 為 `disabled`，並暫停其他調度器管理程序。下列二進位路徑是示例，請按虛擬機的實際安裝位置調整。試驗命令可直接在終端執行，無需模型或 `.env`。

```sh
cat /sys/kernel/sched_ext/state
npm run sched-ext:trial -- \
  /usr/src/linux-7.3.7/tools/sched_ext/build/bin/scx_simple simple 5
```

帶上 `--` 和一個單進程前台任務，可在調度器啟用後運行任務並採集耗時。下例的 `10` 是任務超時秒數。

```sh
npm run sched-ext:trial -- \
  /usr/src/linux-7.3.7/tools/sched_ext/build/bin/scx_simple simple 10 \
  -- node -e 'require("node:crypto").pbkdf2Sync("trial", "salt", 1000000, 32, "sha256")'
```

查看最終報告的 `active.scheduler`、`after.state`、`success` 和 `restored`。帶任務的試驗另需核對 `workload.exitCode` 為 `0`，並保留 `workload.elapsedMs` 供後續比較。

## sched_ext 性能對照

在同一台隔離的 openEuler 虛擬機中，用相同且可重複的前台單進程任務比較預設調度與指定的 sched_ext 調度器。對照要求試驗調度器的 `switch_all=1`，任務使用一般調度類別。以下命令執行四輪，每輪各運行一次，奇偶輪交換先後順序。`10` 是單次任務的超時秒數。

```sh
npm run --silent sched-ext:benchmark -- \
  /usr/src/linux-7.3.7/tools/sched_ext/build/bin/scx_simple simple 10 4 \
  -- node -e 'require("node:crypto").pbkdf2Sync("trial", "salt", 1000000, 32, "sha256")' \
  > sched-ext-benchmark.md
```

逐輪耗時、調度器、內核環境和中位數寫入 Markdown 報告，子進程日誌送到終端。失敗時保留已完成的數據及錯誤，命令以非零狀態退出。這個例子用於驗證對照流程，性能結論應以目標工作負載的數據為依據。

## CPU 後端選擇

CPU Agent 可透過 `plan_cpu_backend` 讀取內核與 cgroup 能力，依任務目標返回候選後端、需確認事項或阻塞原因。一般 CPU 診斷使用本機指標，組配額和競爭權重使用可寫的 cgroup v1 CPU 後端。使用者指定偏好 sched_ext 時，只有在明確接受 cgroup 替代方案後，才會把符合相同組策略需求的 cgroup 路徑標為降級候選。sched_ext 調度器試驗交由操作者執行。

下面的命令直接檢查這台主機上的 sched_ext 試驗條件，無需模型或 API 密鑰。

```sh
node --import tsx --input-type=module -e "import { planCpuBackend } from './src/tools/cpuBackend.ts'; console.log((await planCpuBackend.execute('check', { goal: 'test_scheduler' })).details)"
```

若要驗收組配額降級，可將參數換為 `{ goal: 'limit_group_cpu', preferSchedExt: true, allowCgroupFallback: true }`。當 cgroup v1 可寫且已確認 sched_ext 停用或不受支援時，會返回候選方案。要驗證未同意降級的情況，可移除 `allowCgroupFallback`，同一主機應返回 `confirmation_required`。實際寫入仍依 Agent 的授權範圍規則及原有工具的進程身份、配置和快照檢查。

# 測試
```sh
npm run typecheck
node --import tsx --test tests/sched-ext-lifecycle.test.ts tests/sched-ext-benchmark.test.ts tests/cpu-backend.test.ts
# 在 Linux 環境運行 cgroup 測試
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
- Experimental Scheduling Backend：sched_ext 只讀查詢及獨立啟動與恢復試驗
