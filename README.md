# DG_Ring0x0

面向 openEuler 的資源管理 Agent，適用於 OS Competition 2026。Supervisor 委派 CPU、記憶體、網路及安全診斷，資源控制使用 cgroup v1，sched_ext 用於調度器試驗。

## 系統架構

![DG_Ring0x0 多 Agent 系統架構](image/DG_Ring0x0_02.png)

日常互動使用 `./agent.sh`。`./start.sh` 啟用背景調度，HTTP 提供唯讀監控入口。調度器對照由 `./decision.sh` 執行。

## 安裝與啟動

開發環境為 openEuler 24.03 LTS SP3 x86_64，需要 Node.js 22.19 或更新版本及 npm。

需要 Bash、Node.js ≥ 22.19、npm、curl 及 util-linux 的 flock。腳本在專案根目錄執行，無需 Docker。建議一般使用者啟動監控，調度器試驗另在隔離 VM 執行。

~~~sh
git clone https://github.com/ghsc223311/DG_Ring0x0.git
cd DG_Ring0x0
./install.sh
./start.sh
./status.sh
curl -fsS http://127.0.0.1:8788/api/status
./restart.sh
./stop.sh
~~~

安裝會以 npm ci 按鎖檔重建 node_modules 並檢查型別，保留現有 .env。重新安裝前先停止服務和互動 CLI。HTTP 只監聽本機。預設啟用背景調度，持續 CPU 爭用會觸發模型呼叫並可能短暫切換全機調度器。可用 `./start.sh --port 18888`，重啟沿用埠號。日誌在 `.dg-runtime/runtime.log`，下次啟動會替換。status 退出碼 0、1、3 分別代表正常、健康檢查失敗、未運行。

### 背景調度

**執行 `./start.sh` 就能啟動背景監控與自動調度，無需另開 `./agent.sh`。** Runtime 常駐採樣，必要時才透過 Linux 核心的 `sched_ext` 框架載入 `scx_rusty` 調度器。平時看到 `auto.phase` 為 `watching`、核心狀態為 `disabled`，表示服務正在監控，主機使用預設調度器。

啟動前請在 `.env` 設定模型金鑰，透過 `npm run pi` 的 `/model` 選擇模型。自動調度需要核心支援 `sched_ext` 和全量切換，服務帳號須有載入調度器的權限。Runtime 會搜尋 `scx_rusty`，也可在 `.env` 用 `SCX_BINARY` 指定其絕對路徑。若只需要監控，設定 `DG_AUTO_SCX=0` 後執行 `./restart.sh`。

#### 觸發、驗證與回滾

1. **感知負載。** 每秒採樣一次。連續 20 次同時符合 CPU 忙碌率 ≥ 85%、可執行任務數超過邏輯核心數、I/O 等待率 < 10%，且調度器可供試驗時，觸發診斷。
2. **選擇策略。** Supervisor 委派 CPU、Memory、Network、Security 四個專家。四份報告齊全且 Supervisor 選擇 SCX 時，Runtime 取得操作鎖，重新確認負載、核心狀態與啟用序號。若條件已改變，跳過本次切換。
3. **驗證效果。** 載入後核對調度器名稱及 `switch_all=1`。以 Runtime 事件迴圈的 10 ms 計時器延遲為指標，比較切換前後各五秒的每秒 P99 平均值。首次改善至少 5% 才暫時保留。這項指標反映 Runtime 響應度，應用程式吞吐量需另行量測。
4. **回復預設。** 每次試驗最長 60 秒。若首次改善不足、延遲比基線高出超過 20%、採樣中斷，或連續三次出現 CPU 忙碌率低於 70% 或可執行數不超過核心數，會提早卸載。執行 `./stop.sh` 也會要求回復。Runtime 核對卸載結果，每次決策結束後冷卻 5 分鐘。

#### 查看目前狀態

~~~sh
./status.sh
curl -fsS http://127.0.0.1:8788/api/status
cat /sys/kernel/sched_ext/state
grep '"event":"auto_' .dg-runtime/runtime.log | tail -n 15
~~~

若啟動時指定了其他埠，請替換上面的 `8788`。在 API 回應中查看 `auto.phase` 和 `auto.cooldownSeconds`。

| 階段 | 含義 |
| --- | --- |
| `watching` | 持續採樣，冷卻結束後可再次觸發 |
| `deciding` | 四個專家與 Supervisor 正在分析負載 |
| `starting`、`verifying` | 正在載入調度器或比較切換前後的延遲 |
| `holding` | 首次驗證通過，暫時保留 SCX |
| `recovery_failed` | 無法確認已回復預設，暫停自動調度，請檢查核心狀態和日誌 |

若 `auto` 為 `null`，請檢查 `DG_AUTO_SCX` 設定和日誌中的 `auto_unavailable`。日誌中的 `auto_choice` 記錄模型建議，`auto_active` 表示核心已啟用 SCX，`auto_finished` 的 `restored: true` 表示已確認回復。

### 使用 Agent

在 `.env` 設定模型 API 金鑰，例如 `DEEPSEEK_API_KEY`。執行 `npm run pi` 並以 `/model` 選擇模型，按 Ctrl+S 儲存預設模型。退出後使用以下入口。互動模式沿用原 cgroup 初始化，需要對應權限。一次性任務會讓四個專家進行唯讀診斷，會使用模型額度。詳見 [Runtime](cmd/runtime/README.md)。

~~~sh
./agent.sh "分析 CPU、記憶體、網路和安全設定"
./agent.sh
~~~

## 多 Agent 調度決策對照

在隔離 VM 配好 PI 模型後，可直接執行下列任一命令。下例會多次短暫切換全機調度器並呼叫模型。

~~~sh
./decision.sh          # 自動偵測 scx_rusty，預設 6 輪
./decision.sh 3        # 自動偵測，執行 3 輪
./decision.sh --help   # 查看用法
# 手動指定範例
./decision.sh /root/.cargo/bin/scx_rusty rusty_1.1.5_x86_64_unknown_linux_gnu 6
~~~

[決策測試集與判讀方式](bench/DECISION.md)涵蓋匿名試跑、四個專家委派、Supervisor 決策、三臂交叉比較與退回預設策略。報告位於 `.dg-runtime/decision-*/`。

## 可重現負載測試

`./test.sh` 執行型別與回歸測試。`./benchmark.sh` 在現有調度器下各執行一次短負載，不啟用 SCX，也不呼叫模型。

| 場景 | 固定工作量 | 觀察重點 |
| --- | --- | --- |
| cpu | 12 個計算執行緒各 300 批 | 整體完成時間 |
| wakeup | 8 個執行緒各等待 300 次 2 ms | 計時器 P99 |
| mixed | 10 個計算執行緒與 2 個週期喚醒執行緒 | 吞吐與前台等待的取捨 |

在隔離 VM 上對照預設調度器與可信的 SCX 執行檔。需先確認 sched_ext 已停用、權限足夠、支援 switch_all，並以實際核心登記的 ops 名稱替換第二個參數。下例使用本機測過的版本。

~~~sh
./benchmark.sh /root/.cargo/bin/scx_rusty rusty_1.1.5_x86_64_unknown_linux_gnu 4
~~~

每組交替先後順序，失敗中止。輸出在每次獨立的 `.dg-runtime/bench-*/`，包含環境、每輪 Markdown、原始日誌和 summary.md。總耗時含 Node 啟動，計時器等待含 2 ms 目標時間及事件迴圈開銷。正式比較應固定 VM 核數、背景負載及版本，增加輪數並檢查離群值。這是固定調度器對照，未評估 Agent 自主選擇策略。

## 前台卡頓診斷

`cpu:monitor` 每行讀取一筆延遲（ms）。最近 5 秒內連續三筆達到 200 ms 且首尾相隔至少 1 秒時，Supervisor 委派 CPU Agent 讀取 CPU 使用率和平均負載。診斷沿用上述模型設定，僅提供只讀分析。

~~~sh
for ms in 80 90 100 230 240 250 260; do
  printf '%s\n' "$ms"
  sleep 1
done | npm run --silent cpu:monitor
~~~

上述樣本應只觸發一次 `agent_dispatch`。結果見 `diagnosis_completed`，模型錯誤見 `diagnosis_failed`。

### VS Code Remote SSH

在遠端確認 `node` 和 `clangd` 可用。將 VS Code 遠端設定的 `clangd.path` 指向 `scripts/clangd-with-latency.mjs` 的絕對路徑，再重啟 clangd。代理採集 C/C++ 補全請求在遠端語言服務的往返耗時。

用同一個 Linux 帳號在另一個 SSH 終端執行以下命令，再到 VS Code 觸發補全。每個 FIFO 只啟動一個讀取程序。

~~~sh
latency_dir="$HOME/.local/state/dg-ring0x0/completion"
mkdir -p -m 700 "$latency_dir"
fifo="$latency_dir/samples"
[ -p "$fifo" ] || mkfifo -m 600 "$fifo"

test ! -L "$latency_dir" && test -O "$latency_dir" && test "$(stat -c %a "$latency_dir")" = 700 &&
test ! -L "$fifo" && test -p "$fifo" && test -O "$fifo" && test "$(stat -c %a "$fifo")" = 600 && (
  exec 3<>"$fifo"
  npm run --silent cpu:monitor <&3
)
~~~

## CPU 配額與 sched_ext 試驗

- `npm run cgroup:policy -- help` 查看 cgroup v1 策略 CLI。
- `npm run cpu:guard -- watch background 50` 從標準輸入接收延遲，在持續卡頓與 CPU 爭用時臨時限制背景組。換成已授權的受管組名，`50` 表示半個邏輯 CPU。主機須支援 cpuacct 和 `/proc/pressure/cpu`，sched_ext 須已停用或明確不受支援。也可在上面的 FIFO 命令中使用 Guard。
- Guard 結束後查看 `restored`。若被強制終止，使用 `npm run cpu:guard -- restore SNAPSHOT_ID` 恢復原配額，快照 ID 見 `applying` 日誌。
- CPU Agent 的 `plan_cpu_backend` 只讀檢查後端。使用 cgroup 替代指定的 sched_ext 組策略須獲得明確同意。

在支援 sched_ext 的隔離 Linux 虛擬機中試驗。先確認 `/sys/kernel/sched_ext/state` 為 `disabled`，並替換成可信的調度器執行檔。試驗結束後查看 `success`、`restored` 和 `after.state`。性能對照要求調度器啟用時 `switch_all=1`。

~~~sh
npm run sched-ext:trial -- /path/to/scx_simple simple 5
npm run --silent sched-ext:benchmark -- /path/to/scx_simple simple 10 4 \
  -- node -e 'require("node:crypto").pbkdf2Sync("trial", "salt", 1000000, 32, "sha256")' \
  > sched-ext-benchmark.md
~~~

## 驗證

~~~sh
npm run typecheck
node --import tsx --test tests/sched-ext-*.test.ts tests/cpu-backend.test.ts tests/foreground-*.test.ts tests/completion-latency.test.mjs
# 在 Linux 上執行 cgroup 測試
node --import tsx --test tests/cgroup*.test.ts
~~~
