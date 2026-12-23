# DG_Ring0x0

面向 openEuler 的資源管理 Agent，適用於 OS Competition 2026。Supervisor 委派 CPU 和記憶體診斷，資源控制使用 cgroup v1，sched_ext 用於調度器試驗。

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

安裝會以 npm ci 按鎖檔重建 node_modules 並檢查型別，保留現有 .env。重新安裝前先停止服務和互動 CLI。啟動只監聽本機，預設不呼叫模型。可用 `./start.sh --port 18888`，重啟沿用埠號。日誌在 `.dg-runtime/runtime.log`，下次啟動會替換。status 退出碼 0、1、3 分別代表正常、健康檢查失敗、未運行。

### 使用 Agent

在 `.env` 設定模型 API 金鑰，例如 `DEEPSEEK_API_KEY`。執行 `npm run pi` 並以 `/model` 選擇模型，按 Ctrl+S 儲存預設模型。退出後使用以下入口。互動模式沿用原 cgroup 初始化，需要對應權限。一次性任務會讓四個專家進行唯讀診斷，會使用模型額度。詳見 [Runtime](cmd/runtime/README.md)。

~~~sh
./agent.sh "分析 CPU、記憶體、網路和安全設定"
./agent.sh
~~~

## 多 Agent 調度決策對照

在隔離 VM 配好 PI 模型後，使用可信的 SCX 路徑與對應 ops 名稱。下例會多次短暫切換全機調度器並呼叫模型。

~~~sh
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
