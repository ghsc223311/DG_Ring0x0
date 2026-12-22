# DG_Ring0x0

面向 openEuler 的資源管理 Agent，適用於 OS Competition 2026。Supervisor 委派 CPU 和記憶體診斷，資源控制使用 cgroup v1，sched_ext 用於調度器試驗。

## 安裝與啟動

開發環境為 openEuler 24.03 LTS SP3 x86_64，需要 Node.js 22.19 或更新版本及 npm。

~~~sh
git clone https://github.com/ghsc223311/DG_Ring0x0.git
cd DG_Ring0x0
npm ci
cp -n .env_exmaple .env
~~~

在 `.env` 設定模型 API 金鑰，例如 `DEEPSEEK_API_KEY`。執行 `npm run pi` 並以 `/model` 選擇模型，按 Ctrl+S 儲存預設模型。退出後執行 `npm start`，可輸入「查看当前 CPU 信息」。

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
