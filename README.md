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

## 前台延遲保護

在同一台 Linux 主機上運行前台服務和已明確選定的背景工作。把背景工作放入既有、無子組的受管 cgroup v1 CPU 組，主機需提供 cpuacct 和 `/proc/pressure/cpu`。sched_ext 必須已停用或明確不受支援。

```sh
npm run cpu:guard -- watch background 200
```

將 `background` 換成實際組名。`200` 表示臨時上限相當於兩個邏輯 CPU 的合計時間。命令可逐行讀取即時測得的前台請求耗時，單位是毫秒。

最近三次有效延遲都達到 200 ms、樣本橫跨至少 1 秒、CPU 等待時間比例達到 5%，且目標組的 CPU 用量高於指定上限時才套用臨時配額。連續三次恢復到 120 ms 以內、限額後三次讀數的中位數改善不足 10%、超過 5 秒沒有新讀數，或試驗窗口到期時，都會恢復原配額。修改前的快照 ID 會出現在 `applying` 日誌。

按 Ctrl+C 結束後檢查 `restored` 日誌。若進程被強制終止而沒有恢復，在同一 Linux 環境中用日誌裡的快照 ID 恢復：

```sh
npm run cpu:guard -- restore <snapshot-id>
```

### 從 VS Code Remote SSH 自動採集補全延遲

此入口支援遠端的 clangd C/C++ 補全。它計算代理收到補全請求、到收到語言服務回覆的時間，將毫秒數送給 `cpu:guard`。VS Code 視窗渲染與網路傳輸時間不包含在這個數字中。代理維持原有協議資料流，採集端只輸出數字。

在 openEuler 的專案根目錄執行，並確認遠端擴充程序的 PATH 可找到 `node` 和 `clangd`。

```sh
node -v
clangd --version
chmod +x scripts/clangd-with-latency.mjs
realpath scripts/clangd-with-latency.mjs
```

在 VS Code 的 **遠端設定** 將 `clangd.path` 設為最後一行輸出的絕對路徑，再重啟 clangd。守護命令和 VS Code Remote SSH 使用同一個 Linux 帳號時，可在另一個 SSH 終端使用預設的私有管道：

```sh
latency_dir="$HOME/.local/state/dg-ring0x0/completion"
mkdir -p -m 700 "$latency_dir"
fifo="$latency_dir/samples"
[ -p "$fifo" ] || mkfifo -m 600 "$fifo"

test ! -L "$latency_dir" && test -O "$latency_dir" && test "$(stat -c %a "$latency_dir")" = 700 &&
test ! -L "$fifo" && test -p "$fifo" && test -O "$fifo" && test "$(stat -c %a "$fifo")" = 600 && (
  exec 3<>"$fifo"
  npm run cpu:guard -- watch background 200 <&3
)
```

將 `background` 換成你的背景組名。在 VS Code 開啟 C/C++ 檔案並觸發補全，終端應出現含 `latencyMs` 的 `measurement`。有 CPU 競爭和持續慢樣本時，再檢查 `limited` 與 `restored`。若 clangd 不在預設 PATH，可在遠端擴充環境設定 `CLANGD_BINARY` 為實際執行檔。

### 前台卡頓自動診斷

沿用專案的模型與 API 設定。在上面的管道命令中，將 `npm run cpu:guard -- watch background 200 <&3` 換成 `npm run cpu:monitor <&3`。同一個 FIFO 一次由一個命令讀取。

監控在最近 5 秒內收到連續三個至少 200 ms 的樣本，且首尾間隔至少 1 秒時，透過 Supervisor 的程式路由委派 CPU Agent。CPU Agent 只可讀取系統 CPU 使用率和平均負載。診斷不需要 cgroup 或 PSI，也不會調整配額。連續三個樣本回到 120 ms 以內且首尾間隔至少 1 秒，或樣本中斷至少 5 秒後，可觸發下一次診斷。

也可用模擬樣本快速驗收觸發流程：

```sh
for ms in 80 90 100 230 240 250 260; do
  printf '%s\n' "$ms"
  sleep 1
done | npm run --silent cpu:monitor
```

前 3 筆樣本維持監控。後 4 筆慢樣本只產生一次 `foreground_degraded` 和一次 `agent_dispatch`。模型回覆後輸出 `diagnosis_completed`。模型失敗時輸出 `diagnosis_failed`，監控繼續讀取樣本。若新的卡頓事件發生時仍有診斷在執行，該次事件記為 `diagnosis_skipped`。

# 測試
```sh
npm run typecheck
node --import tsx --test tests/sched-ext-lifecycle.test.ts tests/sched-ext-benchmark.test.ts tests/cpu-backend.test.ts tests/foreground-cpu-guard.test.ts tests/foreground-latency-monitor.test.ts
node --test tests/completion-latency.test.mjs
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
