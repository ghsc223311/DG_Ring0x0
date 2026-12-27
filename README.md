# DG_Ring0x0

面向 openEuler 的資源管理 Agent，適用於 OS Competition 2026，亦支援 WSL2 上的 Ubuntu 環境。Supervisor 委派 CPU、記憶體、網路及安全診斷，支援 cgroup v1 管理與 v2 CPU 診斷、短測及既有 PID 的限時與持續配額管理，並透過 sched_ext 進行調度器試驗。

## 專案演示與文檔

- [DG_Ring0x0 專案演示影片（百度網盤）](https://pan.baidu.com/s/12QceagwftkwbnPjxhBUrHg?pwd=4c4n)，提取碼 `4c4n`
- 研發過程文檔（[PDF](DG_Ring0x0_研发过程文档.pdf) · [Word](DG_Ring0x0_研发过程文档.docx)）

## 系統流程圖

![DG_Ring0x0 背景負載感知](image/DG_Ring0x0_04.png)

![DG_Ring0x0 CLI 互動](image/DG_Ring0x0_05.png)

![DG_Ring0x0 測試](image/DG_Ring0x0_06.png)

日常互動使用 `sudo ./agent.sh`。`sudo ./start.sh` 啟用背景調度，HTTP 提供唯讀監控入口。調度器對照由 `sudo ./decision.sh` 執行。

## 安裝與啟動

**DG 的安裝、Agent、背景服務、eBPF 採集與基準測試需要 Linux root 權限。** 在普通帳號下使用 `sudo ./agent.sh` 和 `sudo ./start.sh`。已登入 root 時省略 `sudo`。只在可信的專案副本執行，因為程式、依賴和本機設定會以 root 權限載入。

### 執行要求

| 項目 | 要求 |
| --- | --- |
| 系統 | Linux x86_64，開發環境 openEuler 24.03 LTS SP3，亦可在 Ubuntu WSL2 驗證 |
| JavaScript | root 的 PATH 內有 Linux Node.js 22.19 或以上及 npm |
| 基本工具 | Bash、curl、util-linux（flock）、Python 3（v2 PID 控制） |
| eBPF | Clang 的 BPF 後端、GCC、Make、Linux UAPI headers、libbpf 1.x 開發套件、libelf，核心須提供 BPF、BTF 和相應追蹤點 |
| CPU 調度 | 按主機支援選擇 cgroup v1、v2 或 sched_ext。eBPF 採集不依賴 sched_ext |

Ubuntu / WSL2 安裝編譯依賴

~~~bash
sudo apt update
sudo apt install clang gcc make libbpf-dev libelf-dev linux-libc-dev curl util-linux python3
~~~

openEuler 安裝編譯依賴

~~~bash
sudo dnf install clang gcc make libbpf-devel elfutils-libelf-devel kernel-headers curl util-linux python3
~~~

**先用 root 身分檢查 Node.js。** WSL 的一般帳號可能已透過 nvm 安裝 Node 22，sudo 卻仍使用系統的 Node 18。若下列檢查未通過，請先為 root 安裝符合版本的 Linux Node.js 和 npm，避免使用 Windows 的 npm。使用 root 自己的 nvm 時，先進入 `sudo -i`，執行 `nvm install 22 && nvm use 22`，再回到專案目錄執行腳本。

~~~bash
sudo node -v
sudo npm -v
sudo which node npm
~~~

### 首次安裝和啟動

~~~bash
git clone https://github.com/ghsc223311/DG_Ring0x0.git
cd DG_Ring0x0
sudo ./install.sh
sudo ./start.sh
sudo ./status.sh
curl -fsS http://127.0.0.1:8788/api/status
sudo ./agent.sh
# 離開 CLI 後按需重啟或停止背景服務
sudo ./restart.sh
sudo ./stop.sh
~~~

安裝會自動編譯 `core/ebpf-collector`，支援自動選取帶版本號的 Clang。若已有專案設定，會保留 `.dg-model.env`。使用 PI 個人憑證時，root 和普通帳號的主目錄不同，請用 `sudo ./setting.sh` 確認目前的模型設定。不要將 API Key 貼到對話裡。

安裝會以 npm ci 按鎖檔重建 node_modules 並檢查型別，保留現有 .env。重新安裝前先停止服務和互動 CLI。HTTP 只監聽本機。預設啟用背景調度，持續 CPU 爭用會觸發模型呼叫並可能短暫切換全機調度器。可用 `sudo ./start.sh --port 18888`，重啟沿用埠號。日誌在 `.dg-runtime/runtime.log`，下次啟動會替換。status 退出碼 0、1、3 分別代表正常、健康檢查失敗、未運行。

### 模型與 API 接口

`sudo ./install.sh` 在互動終端提供設定選單，按 Enter 沿用現有設定。首次安裝從 `.env.example` 建立 `.env`，保留已有檔案。自動安裝可用 `sudo ./install.sh --skip-model`。隨時執行 `sudo ./setting.sh` 更換模型，不需重新安裝。

~~~sh
sudo ./setting.sh --show                  # 顯示目前模型，不顯示金鑰
sudo ./setting.sh --providers             # PI 可用的供應商名稱
sudo ./setting.sh --list anthropic         # 列出該供應商的模型 ID
sudo ./setting.sh --use provider/model-id  # 替換成上面列出的完整名稱
sudo ./setting.sh --custom https://example.com/v1 model-id
sudo ./setting.sh --reset                 # 清除專案模型設定及專用金鑰，恢復 PI
~~~

- PI 模型可隱藏輸入 API Key，留空則使用該供應商的 PI 憑證或環境變數。切換會替換上一次的專案專用金鑰。
- 自訂接口使用 OpenAI Chat Completions，填 Base URL、模型 ID 和獨立金鑰。遠端限 HTTPS，本機可用 HTTP。模型須支援串流和工具呼叫。PI 供應商模板 `config/openai-compatible.json` 預設採用 32K 上下文及 4096 輸出上限，請先確認接口能力。請只使用可信接口，模型會收到診斷資料。
- 設定保存在專案根目錄 `.dg-model.env`，權限 600，使用明文並由 Git 忽略。請勿分享。設定時只做本機檢查，不驗證遠端金鑰及額度。
- 專案設定優先於 PI，適用於 CLI、背景服務和決策測試。已啟動的 CLI 請重新開啟。背景服務會在建立新 Agent 時讀取設定，建議等本輪結束再切換，並執行 `sudo ./restart.sh`。獨立的 `npm run pi` 仍由 PI 管理。

### cgroup v2 CPU 工具

`sudo ./agent.sh` 優先使用既有的 v1 CPU 掛載。主機只有統一階層（`/sys/fs/cgroup` 的檔案系統為 `cgroup2`）時，CPU Agent 載入 `skills/cgroup-v2-cpu/SKILL.md`。此模式不初始化 v1 管理根，也不使用 v1 配額或遷移工具。

| 工具 | 用途 |
| --- | --- |
| `detect_cgroup_v2` | 檢查掛載、控制器、子組啟用狀態和試驗條件 |
| `get_cgroup_v2_cpu` | 讀取管理根的 cpu.max、cpu.weight、cpu.stat 和 cpu.pressure |
| `get_process_cgroup_v2` | 查詢 PID 的統一階層歸屬 |
| `trial_cgroup_v2_cpu` | 設定臨時子組配額和權重，回讀驗證，自建一秒測試進程，退出後移除子組 |
| `inspect_process_cpu_v2` | 用一秒的進程 CPU 時間差計算單核用量，讀取 UID、啟動時間、原組配額和權重 |
| `limit_process_cpu_v2` | 在終端確認後，設定限時或持續配額、權重，或解除限制 |
| `list_process_limits_v2` | 查詢目前帳號建立的持續限額、成員、權重和限流次數 |

#### 限制已在執行的 PID

在 WSL 終端中，普通帳號的進程也可能位於 `/init.scope`。系統層和使用者委派區分屬不同分支，[核心要求遷移者有權寫入共同祖先的 cgroup.procs](https://docs.kernel.org/admin-guide/cgroup-v2.html#delegation-containment)。`canTrial=true` 只說明可以跑隔離短測。

使用 `sudo ./agent.sh` 時，v2 工具會核對原本發起 sudo 的使用者身分（SUDO_UID），只接受該帳號的非 root 工作進程。WSL 的 `/init.scope` 由專案內的 Python 工具直接處理，無需另外安裝 sudo helper。PID 1、Agent、祖先及受保護進程仍禁止操作。直接登入 root 且沒有 SUDO_UID 時，v2 既有 PID 調整會拒絕執行，隔離短測和 eBPF 不受影響。設定 `DG_CGROUP_V2_ROOT` 時，目標必須在指定管理根下。

要持續限制某個 PID，可以依次輸入以下要求。

- 「把 PID 12345 的 CPU 限在單核 30%，權重 125，直到我解除。」
- 「列出現在由 DG 持續限制的進程。」
- 「解除 PID 12345 的限額，移回原組。」

持續模式會先量測兩秒再回報。退出 CLI 後仍保留限制，重新開啟 CLI 可解除。它不跨主機重啟。只有原始 PID、啟動時間、原組識別碼和成員相符時才會移回。若有其他成員，解除操作會停止並回報衝突。進程提前結束可能留下空組，請用查詢工具確認。

在互動提示輸入「PID 12345 用量很高，用 cgroup 限制到單核 40%，測 10 秒後還原」，將 12345 換成現有 PID。CPU Agent 會先採樣，顯示 PID、名稱和提議的配額。輸入同一 PID 確認，按 Enter 取消。若系統要求密碼，只在 sudo 的終端提示輸入。

未指定數值時，高用量進程預設提議單核 50%、10 秒。範圍為 1–100%、2–60 秒。配額只作用於新組，不改整個 `/init.scope`。工具以啟動時間核對身分，記錄 `cpu.max`、成員和限流次數。核對 `restored` 和 `removed` 確認移回及清理。測試期間新派生的子進程會繼承組別，若仍有成員，工具會嘗試解除限額並回報殘留路徑，不會殺掉其他進程。請避免對持續派生子進程的服務使用此短測。

#### 隔離短測

**安裝時會驗證 v2 寫入權限。** 以 root 執行 `sudo ./install.sh`。在只有 v2 的主機上，安裝會嘗試一次 50% 單核、權重 100 的一秒短測，不呼叫模型。已安裝者直接執行以下命令，無需停止背景服務、重裝依賴或重填金鑰。

~~~bash
sudo ./install.sh --check-cgroup
sudo ./agent.sh
~~~

- **root 模式**　未指定管理根時，若統一階層已啟用 CPU 控制器，工具會在獨立子組短測並清理，不修改父組配額。
- **手動委派**　若已有管理員委派的子目錄，可在 `.env` 設定 `DG_CGROUP_V2_ROOT`。需啟用 `cpu`，並且有建立子組及從原位置遷入自建測試進程的權限。此路徑優先，失敗不會自動改用其他目錄。
- **唯讀**　用 `DG_CGROUP_V2_MODE=readonly` 停用試驗。若使用者服務無法委派，安裝會提示原因，依賴仍可使用。`--check-cgroup` 在 v2 短測未通過時退出碼非零，v1 主機會明確跳過。背景診斷只讀取觀測根，無短測工具。

`detect_cgroup_v2` 回報的 `canTrial` 表示試驗條件。實測結果中，`membership` 包含測試進程的 PID 和進入前後的歸屬，`before` 和 `after` 包含 CPU 限流統計與可讀取的記憶體指標。`empty` 與 `removed` 確認進程已結束、測試組已移除。自動模式另核對臨時委派的 `subtreeBefore`、`subtreeAfter`。

可在互動 CLI 詢問「檢查 v2 CPU 配額和限流統計」。確認具備條件後，可要求「在臨時組測試 50% 單核配額、權重 100，回報結果和清理狀態」。單組短測只驗證權重回讀，不代表已量測同級競爭效果。

### 背景調度

**執行 `sudo ./start.sh` 後，Supervisor 可以在背景委派 CPU、Memory、Network、Security 四個 Agent，無需開啟互動 CLI。** 即使沒有 sched_ext，也會監測負載、觸發診斷並評估 cgroup。啟動前請用 `sudo ./setting.sh` 設定模型或沿用 PI 憑證。

| 後端 | 選用條件 | 試驗範圍 |
| --- | --- | --- |
| `sched_ext` | 主機持續爭用或同核爭用，核心介面可用、無其他調度器、具備載入權限且找到 Rusty | 短暫切換全機調度器。可用 `SCX_BINARY` 指定 Rusty 路徑 |
| `cgroup_v1` | v1 CPU 掛載且已登記可寫管理根 | 只對符合條件的進程試行配額，依快照恢復 |
| `cgroup_v2` | 統一階層、有權移入與移回目標 | 只對符合條件的進程試行配額，讀回成員及上限後移回並清理 |

先看 `auto.backends` 確認偵測到的後端，再看日誌 `auto_candidates` 了解此次授權及負載符合哪些條件。Supervisor 可以選擇維持現況。缺少專家報告、選項格式不符、目標改變或操作鎖忙碌時跳過變更。沒有候選時只做診斷。

#### 背景進程限額

未指定 PID 時，只考慮管理根下 `dg-auto` 子組內的同帳號進程。也可在啟動時指定一個已有進程，Runtime 會綁定其啟動時間。請勿將臨時 PID 長期寫進 `.env`。以下示例僅用於隔離測試機。

~~~bash
yes >/dev/null &
worker=$!
sudo DG_AUTO_CPU_PID="$worker" DG_AUTO_CPU_PERCENT=40 ./restart.sh
sudo tail -f .dg-runtime/runtime.log
# 觀察 auto_finished 後用 Ctrl+C 退出 tail，再清理本次工作
kill "$worker"
~~~

上限為單核 1–100%，預設 50%。每次僅試行 5 秒，核對用量及原組是否恢復。配額達標只代表限額生效。單進程熱點不觸發全機 SCX 切換。新子進程會繼承組別，避免選用持續派生子進程的服務。

v1 先用 `npm run cgroup:policy -- root list` 查看管理根。v2 可指定已有 CPU 委派的 `DG_CGROUP_V2_ROOT`。WSL 一般終端的 `/init.scope` 需由原使用者透過 sudo 啟動服務，後台沿用啟動時的 SUDO_UID。若沒有權限，使用委派區內的工作進程，或透過互動 CLI 確認。隔離短測的 `canTrial` 不代表有權搬移其他 PID。

設定 `DG_AUTO=0` 可只監控。舊設定 `DG_AUTO_SCX=0` 也保留只監控行為。若要只停用 SCX，請同時設 `DG_AUTO=1` 和 `DG_AUTO_SCX=0`，再執行 `sudo ./restart.sh`。

#### 觸發、驗證與回滾

Runtime 每秒讀取一次 `/proc`，以 PID 和啟動時間辨識進程。`latest.processes` 顯示 CPU 用量最高的 32 個活躍進程，100% 代表一個邏輯核心。`latest.workload` 顯示本次負載類別和相關進程 ID。

| 類別 | 觀察條件 | 背景動作 |
| --- | --- | --- |
| `host` | 全機 CPU 忙碌率 ≥ 85%，可執行任務數超過邏輯核心數 | 持續 20 次後請多 Agent 評估試驗 |
| `pinned` | 至少兩個可執行的單執行緒進程只允許在同一核心運行，合計佔用 ≥ 85% 單核 | 即使整機仍有空閒核心，持續 20 次後也會評估。保留原 CPU 親和性 |
| `hot` | 未達上述爭用條件，但有進程連續 20 次佔用 ≥ 80% 單核 | 記錄 `process_hot`，觸發多 Agent 診斷，有授權時可以試行進程配額 |
| `normal` | 其餘狀況 | 繼續採樣 |

以下為 sched_ext 的驗證流程。

1. **選擇策略。** `host` 和 `pinned` 都要求 I/O 等待率 < 10%。Supervisor 委派 CPU、Memory、Network、Security 四位專家。報告齊全後，可保留預設調度器或從 `rusty`（原始參數）、`throughput`（同一個 Rusty 的過載時間片設為 5 ms，需版本支援）選擇一至兩組有順序的試驗。SCX 影響全機。Runtime 取得操作鎖，重新核對負載、目標進程、核心狀態與啟用序號後才會執行。
2. **驗證效果。** 用切換前 5 次採樣作基線，跳過切換中的一筆。同一批進程的基線寫入量達 1 MiB/s 時比較 `wchar` 每秒速率（含 `/dev/null`），其他情況比較組內最低進程 CPU 份額，作為公平性參考。這些數值不能直接代表應用吞吐或請求延遲。每 5 個新樣本算一輪，最多三輪。有兩輪改善至少 5% 才暫時保留。兩輪未達標則卸載，記為 `no_workload_gain`。
3. **回復及改試備選。** 每組最長 60 秒。目標消失、採樣中斷、負載消退、主要指標或目標總 CPU 下降超過 5%，或 Runtime 事件迴圈 P99 的五次均值上升超過 20%，都會提前卸載。只有首選收益不足、確認已回復且 Supervisor 指定備選時，才重新採集預設調度器的基線並試第二組。性能退化或回復出錯會停止當輪試驗。調度決策後冷卻 5 分鐘。

#### 查看目前狀態

~~~sh
sudo ./status.sh
curl -fsS http://127.0.0.1:8788/api/status
cat /sys/kernel/sched_ext/state
grep '"event":"auto_' .dg-runtime/runtime.log | tail -n 15
~~~

若啟動時指定了其他埠，請替換上面的 `8788`。在 API 回應中查看 `auto.phase`、`auto.activeProfile`、`auto.lastResult`、`auto.lastOutcome` 和 `auto.cooldownSeconds`。

| 階段 | 含義 |
| --- | --- |
| `watching` | 持續採樣，冷卻結束後可再次觸發 |
| `diagnosing` | 專家與 Supervisor 正在診斷進程熱點，僅讀取資訊 |
| `deciding` | 四個專家與 Supervisor 正在分析爭用和選擇策略 |
| `starting`、`verifying` | 正在載入調度器或比較切換前後的進程指標 |
| `rebaseline` | 首選已卸載，採集備選的比較基線 |
| `holding` | 兩輪驗證通過，暫時保留 SCX 並持續監測 |
| `recovery_failed` | 無法確認已回復預設，暫停自動調度，請檢查核心狀態和日誌 |

若 `auto` 為 `null`，請檢查 `DG_AUTO` 和 `DG_AUTO_SCX` 設定。單一後端失敗可查看 `backend_unavailable`。日誌中的 `auto_choice` 記錄模型建議，`auto_active` 表示核心已啟用 SCX。`auto_verified` 的 `metric` 是本次比較指標，`ratio` 是相對基線的倍數，1.05 表示提升 5%。`auto_retained` 表示已達保留條件。`auto_finished` 的 `restored: true` 表示該次 SCX 或進程配額試驗已回復。

例如單個 `yes > /dev/null` 可以觸發熱點診斷。兩個 `yes` 都用 `taskset` 綁在同一顆可用核心，則可以觀察 `pinned`。只在隔離 VM 測試，模型分析期間仍會繼續採樣，若目標進程退出或負載改變，會取消過期分析，新的爭用可重新累積 20 次採樣。等待模型最長 180 秒，超時會放棄本次操作。啟用模型時，會將目標 PID、執行緒數、CPU 用量、單核綁定、寫入速率等診斷資料傳給所選模型。

### 使用 Agent

模型設定見上方「模型與 API 接口」。互動模式沿用原 cgroup 初始化，需要對應權限。一次性任務會讓四個專家進行唯讀診斷，會使用模型額度。詳見 [Runtime](cmd/runtime/README.md)。

~~~sh
sudo ./agent.sh "分析 CPU、記憶體、網路和安全設定"
sudo ./agent.sh
~~~

Supervisor 和四個專家共用回答續寫機制。模型以 `length` 結束純文字時，系統最多再請求兩次，合計最長 45 秒，仍受原本的診斷時限約束。續寫可能產生額外的模型費用。續寫不提供工具，不重放委派或操作。未完成的工具參數不會執行。若無法得到完整解讀，介面會保留本輪已取得的唯讀證據。自動調度不採用經過續寫的決策。

可在專案根目錄執行 `node --import tsx scripts/check-continuation.mjs`，以本機模擬模型驗證續寫和工具隔離。具備 eBPF 權限且已編譯採集器時，可另執行 `sudo node --import tsx scripts/check-ebpf-interactive.mjs`，檢查真實採樣與報告恢復。兩項測試都不需要外部模型金鑰。

## 按需啟用唯讀 eBPF 診斷

在支援 BTF 的 Linux x86-64 上安裝編譯工具及 libbpf 開發套件，於專案根目錄執行

```bash
sudo ./install.sh --build-ebpf
sudo npm run ebpf:test
sudo node tests/ebpf-live.mjs
```

- `NOT_BUILT` 表示採集器不存在。執行 `sudo ./install.sh --build-ebpf` 單獨編譯，不重裝 npm 套件或更改模型設定。
- `Operation not permitted` 表示核心拒絕載入探針。確認有效 UID 是 0，再檢查核心和容器權限。僅加 sudo 無法補上缺失的採集器。
- WSL2 可使用 eBPF。若核心未啟用 `CONFIG_SCHED_CLASS_EXT`，仍能採集系統指標和使用 cgroup v2。

配置好模型後，可在有探針掛載權限的環境執行 `sudo ./agent.sh --ebpf "採樣 3 秒，分析 PID 3782 的 CPU 競爭和慢系統呼叫"`。請換成仍在執行的 PID。此選項只在單次任務中給 CPU Agent 增加唯讀工具。資料不完整時檢查 `tool_result` 的狀態碼與限制，程序會以 2 結束。普通四 Agent 任務與自動調度保持原有工具集。互動模式可直接詢問 CPU Agent 使用 eBPF。

## 多 Agent 調度決策對照

在隔離 VM 配好 PI 模型後，可直接執行下列任一命令。下例會多次短暫切換全機調度器並呼叫模型。

~~~sh
sudo ./decision.sh          # 自動偵測 scx_rusty，預設 6 輪
sudo ./decision.sh 3        # 自動偵測，執行 3 輪
sudo ./decision.sh --help   # 查看用法
# 手動指定範例
sudo ./decision.sh /root/.cargo/bin/scx_rusty rusty_1.1.5_x86_64_unknown_linux_gnu 6
~~~

[決策測試集與判讀方式](bench/DECISION.md)涵蓋匿名試跑、四個專家委派、Supervisor 決策、三臂交叉比較與退回預設策略。報告位於 `.dg-runtime/decision-*/`。

## 可重現負載測試

`./test.sh` 執行型別與回歸測試。`sudo ./benchmark.sh` 在現有調度器下各執行一次短負載，不啟用 SCX，也不呼叫模型。

| 場景 | 固定工作量 | 觀察重點 |
| --- | --- | --- |
| cpu | 12 個計算執行緒各 300 批 | 整體完成時間 |
| wakeup | 8 個執行緒各等待 300 次 2 ms | 計時器 P99 |
| mixed | 10 個計算執行緒與 2 個週期喚醒執行緒 | 吞吐與前台等待的取捨 |

### 自動偵測與 cgroup 對照

~~~bash
sudo ./benchmark.sh --all          # 基線一次，再跑本機可用的 cgroup 及 SCX 對照
sudo ./benchmark.sh --cgroup-v1    # CPU 配額、cpu.shares
sudo ./benchmark.sh --cgroup-v2    # CPU 配額、cpu.weight
sudo ./benchmark.sh --scx          # 自動搜尋 scx_rusty
sudo ./benchmark.sh --all 1        # 快測，每組一輪
~~~

新選項預設每組兩輪，接受 1 至 30 輪。`--all` 和 `--scx` 會短暫切換全機調度器，只在隔離測試機執行。自動模式使用環境變數 `SCX_BINARY` 或搜尋 Cargo、常用安裝目錄與 PATH。執行前確認二進位檔可信。全程不呼叫模型。

- v1 使用已登記且身分相符的管理根，可用 `npm run cgroup:policy -- root list` 檢查。v2 使用既有的手動委派或 systemd 使用者臨時委派。兩者只操作新建的測試子組，工作進程自行加入，退出後清理。
- 配額對照在同一父組下交替跑 base（子組不加限額）和 quota（每 100 ms 最多用 100 ms CPU，即一個邏輯核心的算力）。兩組都受祖先限制。CPU% 取工作區間 CPU 時間除以牆鐘時間，多核可超過 100%。限流時間為各 CPU 累計值，可能超過總耗時。
- 權重測試讓兩個自建子組的計算進程綁定同一顆可用核心，同步競爭 1.5 秒，分別測 1:1 和 1:2。第二組的預期份額約為 50% 和 66.7%。負載、虛擬化及取樣時間都可能造成偏差。
- 報告見終端列出的 `.dg-runtime/bench-*/summary.md`，原始資料為 `baseline.jsonl`（僅 --all）和 `v1.jsonl` 或 `v2.jsonl`。`SKIP` 表示後端不可用，單獨指定該後端則會失敗。量測錯誤、結果不一致或無法清理都會中止。各後端與本身的基線成對比較。

### 手動指定 SCX

在隔離 VM 上對照預設調度器與可信的 SCX 執行檔。需先確認 sched_ext 已停用、權限足夠、支援 switch_all，並以實際核心登記的 ops 名稱替換第二個參數。下例使用本機測過的版本。

~~~sh
sudo ./benchmark.sh /root/.cargo/bin/scx_rusty rusty_1.1.5_x86_64_unknown_linux_gnu 4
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
