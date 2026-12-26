---
name: cgroup-v1-cpu
description: >-
  為 DG-Ring0x0 提供 Linux cgroup v1 的 CPU 資源管控流程。
  當使用者要求檢查 CPU 控制器、管理工作負載的控制組、限制 CPU 配額、
  調整 CPU 競爭權重、分析限流、恢復原配置或刪除空控制組時使用。
  適用於 CPU Controller 掛載在 cgroup v1 的環境，包括相應的混合模式。
  透過已註冊的 Tools 執行環境檢測、策略快照、變更、驗證及回滾。
---

# cgroup v1 CPU 資源管控

僅查詢版本和管理能力時，先用 detect_cgroup 確認掛載與管理根，必要時用 list_cgroups 確認直接子組。不要附帶查詢負載、進程、排程器或執行試驗。區分掛載、專案支援和實際寫入權限，不能從 cpu 掛載推斷 RT 介面存在。配額和權重查詢需要指定受管子組，無子組不代表整機沒有限制。

## 1. 工作目標（Objective）

根據使用者的資源管理目標，對指定 Workload 執行可驗證、可恢復的 CPU 管控。

支援以下任務：

- 檢測 CPU Controller、CPU Accounting Controller 及實際掛載位置。
- 建立控制組、查詢成員及遷移指定進程。
- 透過 CPU Quota 限制整個控制組的 CPU 時間。
- 透過 CPU Shares 調整控制組的相對競爭權重。
- 讀取 CPU 用量及 Throttling 統計，驗證配置與效果。
- 恢復本次變更，刪除符合條件的空控制組。

本版聚焦普通公平調度任務。遇到 Real-time、Deadline 或實際由 sched_ext 管理的任務，先報告適用性限制，不套用本 Skill 的效果預期。

## 2. 工具與執行邊界（Execution Contract）

開始時檢查目前會話實際提供的 Tool 定義。下文工具名稱是 DG-Ring0x0 的介面約定；文件中出現名稱，不代表工具已經實作或註冊。

- 依實際 Tool Schema 傳入參數；同等功能工具可以映射使用。
- 缺少必要工具時，完成可做的只讀分析，列出缺失能力與尚未執行的動作。
- 所有寫入經過 Policy Guard 與 Native Backend。不得自行用任意 Shell 繞過缺失工具或拒絕結果。
- 沿用會話中已明確授權的目標及範圍。只有目標、CPU 百分比含義或新增操作範圍不清楚時才詢問。
- 本文件不授予作業系統權限，也不覆蓋 Runtime 的只讀限制。
- 先確認 Tools 操作的是指定主機，不能把開發機或其他容器的數據當作使用者的 openEuler 數據。

### 預期的 Tools

| Tool | 職責與必需結果 |
|---|---|
| `detect_cgroup` | 返回實際層級、版本、掛載點、Controller、可讀寫能力及不可用原因。 |
| `list_cgroups` | 列出指定管理範圍內的組及子組。 |
| `list_processes` | 列出可見進程及策略判斷，可按命令名精確匹配。選定目標後再查詢身份與歸屬。 |
| `get_process_info` | 返回 PID、名稱、UID、啟動時間、調度類別與進程身份資訊。 |
| `get_process_cgroup` | 返回指定進程及必要線程的各層級歸屬。 |
| `create_cgroup` | 在已授權父組內建立控制組；返回實際路徑及是否由本次操作建立。 |
| `list_cgroup_processes` | 返回直接成員 PID、TID；明確標示是否包含子組。 |
| `attach_process` | 核對身份後，透過 `cgroup.procs` 遷移指定進程。 |
| `detach_process` | 按快照將指定進程移回已記錄的原組。 |
| `get_cpu_period` | 讀取 `cpu.cfs_period_us`，單位 µs。 |
| `get_cpu_quota` | 讀取 `cpu.cfs_quota_us`，單位 µs；同時提供寫入校驗所需的 Burst 與祖先限制資訊。 |
| `set_cpu_quota` | 校驗並修改 Quota，返回舊值、請求值與讀回值。 |
| `get_cpu_shares` | 讀取 `cpu.shares`。 |
| `set_cpu_shares` | 校驗並修改 Shares，返回舊值、請求值與讀回值。 |
| `get_cgroup_cpu_usage` | 對明確的 Accounting 組採樣，返回實際間隔及單核等價使用率。 |
| `get_cgroup_cpu_stats` | 返回 `cpu.stat` 原始計數及可用的區間差值。 |
| `snapshot_cgroup_policy` | 持久保存變更前的身份、歸屬與配置，返回 snapshot ID。 |
| `restore_cgroup_policy` | 核對身份及配置衝突後，恢復該快照涉及的變更。 |
| `remove_cgroup` | 再次確認無任務、無子組後，以 `rmdir` 刪除。 |

`detect_cgroup` 應包含 Controller 資訊；若專案另外提供 `list_cgroup_controllers`，可以使用它補充查詢。
第一版不要求修改 Period、Burst 或實時調度參數的工具。

## 3. 環境與管理範圍（Discovery）

1. 讀取實際掛載資訊，辨認 FSTYPE 為 `cgroup` 且包含完整 `cpu` Controller 名稱的層級。
2. 分別定位 `cpu` 與 `cpuacct`，確認是否共用同一個 Hierarchy。
3. 檢查目標組實際存在的控制文件與存取權限，不能只依 Kernel 版本推斷。
4. 從 Backend 配置取得可管理的父組及允許操作的 Workload。
5. 檢查祖先組配額、目標調度類別及既有 CPU 限制，記錄會影響結果的條件。

遵守以下判斷規則：

- `/sys/fs/cgroup` 顯示 `tmpfs`，只能說明該目錄的文件系統類型；繼續查看其下的掛載。
- `/sys/fs/cgroup/cpu,cpuacct` 是常見例子，不能寫死為所有主機的路徑。
- Hybrid 環境以 CPU Controller 所在層級為準；CPU 在 v2 時交給相應 Backend。
- `/proc/cgroups` 的 `enabled=1` 不等於已掛載或有寫入權限。
- Backend 解析 `mountinfo` 時處理 mount root、掛載路徑轉義及 namespace；不能確認路徑映射時停止寫入。
- CPU 與 CPU Accounting 分開掛載時，遷移 CPU 組不會同步遷移 Accounting 組。只有 Backend 能分別管理、保存歸屬並證明統計對象一致時，才提供對應的組用量驗證。
- 缺少 `cpuacct` 不等於不能設置 CPU 配額；應將缺少的組用量數據標為 unavailable，不能填零。

### 管理範圍

只操作部署配置明確交由 Agent 管理的子樹或已授權的實驗組。
在 systemd 環境中，先確認 Delegation 或管理所有權，避免與 systemd 同時改寫同一組。

不得自動掛載控制器、修改 GRUB、修改根控制組配額，或接管未授權的系統服務。
回滾遷移可以寫入快照中已授權的原組 `cgroup.procs`，但不能修改該原組的資源配置。

所有控制文件都必須是已確認的 cgroupfs 介面。
Backend 不得在控制文件缺失時建立普通同名文件；開啟控制文件時禁止使用建立新文件的行為。
寫入前重新校驗實際路徑、所屬掛載及管理範圍，防止相對路徑、`..` 或符號鏈接導向其他位置。

## 4. 確認工作負載（Workload Identity）

每次遷移前：

1. 確認使用者要管理的是單一進程、進程樹，還是整個已存在的控制組。
2. 查詢當次真實 PID、名稱、UID、啟動時間及原 cgroup 歸屬。
3. 將 PID 與啟動時間、boot ID、PID namespace 等身份資訊一起記錄。
4. 重新核對身份，確認進程仍然存在。
5. 若管理整組，列出會受影響的成員；若只管理單一 Workload，使用專用組。

進程管理語義：

- 寫入 `cgroup.procs` 會移動整個 thread group；寫入 `tasks` 則移動單個 TID。
- 移動父進程不會自動搬移已存在的子進程。
- 新建立的子進程繼承建立它的父任務當時的 cgroup 歸屬。
- 第一版若不能完整保存並恢復各線程原歸屬，拒絕遷移原先分散於多個 CPU 組的多線程進程。
- 多個進程放在同一組時，共用組配額，不能承諾每個 PID 都能使用完整配額。

PID 會被重用。不得沿用上次對話中的 PID，也不能只憑進程名稱判定是同一個目標。
身份檢查能降低競態風險，不能宣稱已完全消除數字 PID 介面的競態；身份不穩定時停止遷移並報告。

## 5. 配額策略（CPU Quota）

使用 `cpu.cfs_quota_us` 設置整個組可使用的 CPU 時間上限。

```text
單核等價上限 = Quota / Period × 100%
```

例如 Period 為 100000 µs：

| Quota | 含義 |
|---:|---|
| 20000 | 單核等價上限約 20%。 |
| 50000 | 單核等價上限約 50%。 |
| 100000 | 相當於一個核心的 CPU 時間。 |
| 200000 | 相當於兩個核心的 CPU 時間。 |
| -1 | 解除本組配額，祖先組及其他限制仍然有效。 |

策略規則：

- 將百分比明確寫成「單核等價百分比」。使用者只說「50% CPU」且上下文不明時，確認是否指單核等價 50%。
- Quota 是時間預算，不是 CPU 綁核，也不是性能保證。
- 優先保留讀到的 Period，只計算並修改 Quota。
- 新組可以採用專案預設 Period 100000 µs，但仍要讀取實際值。
- Backend 檢查整數、內核限制及祖先約束；禁止把零當成「不限額」。本專案用 `-1` 表示解除本組配額。
- 讀取可用的 `cpu.cfs_burst_us`。本版保持 Burst 不變；若目標 Quota 與現有 Burst 不相容，回報不相容，不偷偷修改 Burst。
- 同時修改多個文件不是原子操作；若工具需要這樣做，必須處理中間狀態、部分成功及恢復。
- 配額耗盡後可能受到 Throttling；不要描述為每個週期固定先連續執行、再連續停止。
- 短時間觀測可能波動。不能因單次讀值稍超出等價上限，就認定內核控制失效。

## 6. 權重策略（CPU Shares）

使用 `cpu.shares` 調整同層級控制組競爭 CPU 時的相對權重。

- 新組常見預設值為 1024；實際操作以讀值為準。
- Backend 校驗 Shares 的有效整數範圍，並在寫入後讀回。
- 權重不是硬上限；CPU 有空閒時，低權重組也可能充分使用 CPU。
- 只有同級組持續競爭相同 CPU 資源，且沒有其他限制主導結果時，才用權重比例作近似預期。
- 1024 與 2048 表示約 1:2 的競爭權重，不能保證任意環境中固定得到 33% 與 67%。
- 需要硬上限時用 Quota；需要調整相對優先次序時用 Shares。
- 使用者只要求調整 Shares 時，不附帶修改 Quota、Affinity、nice 或其他組。

## 7. 標準變更流程（Change Workflow）

依序執行以下步驟：

1. **Discover**：確認目標主機、CPU 層級、可用工具及管理範圍。
2. **Inspect**：確認目標身份、成員、原歸屬、現有配置與限制。
3. **Plan**：明確列出要改的組、參數、舊值、目標值及驗證目標。
4. **Snapshot**：在第一次變更前持久保存原始狀態與恢復資訊。
5. **Prepare**：必要時建立專用組，先設置其目標配置，再遷入 Workload。
6. **Apply**：由 Policy Guard 核對授權，由 Backend 執行指定變更。
7. **Read back**：讀回配置，重新查詢進程歸屬，核對是否與請求一致。
8. **Measure**：採樣同一個 Workload 或同一個組，評估資源控制效果。
9. **Report / Restore**：報告結果；符合已約定的恢復條件時，執行回滾並再次驗證。

如果目標已在正確組、配置也已符合要求，回報 no_change，避免重複遷移和寫入。
現有組不得因同名就直接接管；先確認所有權、成員與本次操作範圍。

Snapshot 至少保存：

- 操作 ID、時間、目標主機及 boot ID。
- 進程身份、原層級與原歸屬。
- 目標組路徑及可核對的組身份。
- Quota、Period、Shares 與可用的 Burst 原值。
- 本次建立了哪些組、遷移了哪些進程、成功改了哪些值。
- 本次寫入後的預期狀態，供回滾時檢查外部修改。

新組先記錄為「原先不存在」；建立後補記其路徑、身份與初始配置，再寫入限制。
快照保存失敗時，不開始需要該快照才能恢復的寫入。

## 8. 驗證與採樣（Verification）

將結論分成三層：

1. **配置確認**：寫入成功，而且讀回值與目標一致。
2. **資源效果**：在適合的負載條件下，觀察到 CPU 約束或競爭分配的變化。
3. **性能結果**：有完成時間、吞吐量、延遲等數據，才能判定是否達成性能目標。

CPU 使用率下降不等於性能提升。限制至單核等價 30%，不能描述為「性能優化 70%」。

### CPU 使用率

`cpuacct.usage` 是累計 CPU 時間，單位 ns；包含該 Accounting 組及其子組。

```text
單核等價使用率 =
兩次 cpuacct.usage 的差值 / 實際採樣間隔的納秒數 × 100%
```

- 使用單調時鐘測量實際間隔，不能把要求等待 1 秒當成恰好經過 1 秒。
- 建議採樣至少三個約 1 秒的區間，附上實際間隔與負載狀態。
- 使用 BigInt 處理累計納秒計數，差值計算後再按需要轉換。
- 多核工作負載可以超過 100%，不要強制截斷成 100%。
- 組被重建、計數倒退或成員範圍變化時，丟棄受影響區間並重新建立基線。
- `cpuacct.stat` 的 user/system 單位是 USER_HZ，不能當成 ns。

### 限流與觀察對象

- 對 `cpu.stat` 的 `nr_periods`、`nr_throttled`、`throttled_time` 比較區間差值。
- `throttled_time` 單位為 ns；不能直接解釋成應用延遲、CPU 使用率或可相加的牆鐘百分比。
- 頻繁限流可能是配額策略的預期結果，不能單憑它判定策略失敗。
- 配額是上限，不會強迫空閒任務達到該使用率。
- 明確核對監控 PID 與被遷移 PID；不要調整一個進程，卻用另一個進程的 top 數據判斷。
- 組配額作用於全組；單一 PID 的 top 數據不能代替多進程組的總用量。

缺少可比較樣本時，報告「配置已確認，效果尚未驗證」，不要填寫猜測數值。

## 9. 恢復與回滾（Rollback）

依 snapshot ID 恢復本次實際變更的項目，不依靠對話記憶猜測舊值。

1. 確認快照對應同一主機、同一次開機及同一批目標。
2. 重新核對進程與控制組身份。
3. 比對當前配置是否仍為本次寫入的預期值；若被其他管理者改動，報告衝突，不盲目覆蓋。
4. 若只修改配置，只恢復該配置；若遷移了進程，移回記錄的原組。
5. 確認新產生的子進程與本次工作負載的關係；只處理明確屬於已授權範圍的成員。
6. 讀回恢復後的配置及歸屬，記錄每項成功、失敗或略過原因。
7. 只清理本次建立且已空的組。

cgroup 沒有通用的「退出所有控制組」操作；移出表示遷往另一組。
不得把所有進程一律移到根組。原組已消失、權限不足或發生身份衝突時，報告不能完整恢復。
進程已退出時，記錄 target_exited；不要操作後來重用相同 PID 的進程。

策略執行失敗、讀回不符或觸發事先約定的性能條件時，才按適用的恢復計畫處理。
使用者明確要求硬性限額時，不因 CPU 使用率降低而自行解除限額。

## 10. 刪除與故障處理（Cleanup）

刪除前重新檢查：

- `cgroup.procs` 無直接成員。
- `tasks` 無線程。
- 無子控制組。
- 目標仍是已授權且由 Agent 管理的組。

使用 `rmdir` 銷毀控制組。控制文件由內核提供，不逐個刪除，也不使用 `rm -rf`。

| 情況 | 處理方式 |
|---|---|
| `EBUSY` / Device or resource busy | 列出當前任務及子組；依已授權的遷移或清理計畫處理，不能自動殺進程。 |
| `ENOENT` / `ESRCH` | 重新辨認是組、文件還是進程已消失；不要建立假的控制文件。 |
| `EACCES` / `EPERM` | 回報權限或管理範圍限制，不以提權或任意 Shell 繞過。 |
| `EINVAL` | 檢查參數、Quota/Period/Burst 關係、祖先約束及調度類別。 |
| 配置未達到觀測預期 | 先查 PID、組歸屬、實際讀值、負載及採樣口徑。 |
| 外部配置衝突 | 停止覆蓋，回報本次快照與當前狀態的差異。 |

不得為刪除控制組執行 `killall yes`、批量終止未知進程或移走未知成員。
只有明確獲授權的測試任務，才能按其生命週期管理規則停止。

## 11. 回覆格式（Result Reporting）

使用中文回覆，保留必要英文術語。至少說明：

- **目標**：主機、實際 PID / Workload、控制組完整路徑。
- **操作**：計畫執行、已執行、沒有變更，或受阻。
- **配置**：舊值、目標值、讀回值及單位。
- **驗證**：觀察對象、採樣間隔、實測數據與限制。
- **恢復**：snapshot ID，以及是否已恢復、部分恢復或未觸發。
- **性能結論**：有證據的變化；證據不足時明確寫未評估。

對使用者展示命令時：

- 使用完整絕對路徑及當次已核對的實際 PID。
- 不用 Shell 變量代替關鍵路徑或 PID。
- 每次只展示相關步驟，說明用途及如何驗證。
- 清楚區分「示例」「預期」與「實測」。
- 不把文件中的例子、過往終端截圖或歷史 PID 當作當前真實狀態。

## 12. 任務示例（Example Workflows）

### 示例 A：限制單一測試進程

使用者：「把我剛確認的測試進程限制在單核等價 30%。」

確認身份與原歸屬，保存快照，建立專用組，讀取 Period。
如果實際 Period 為 100000 µs，將 Quota 設為 30000 µs，再遷入目標。
讀回配置及歸屬，採樣同一個組。只在有實測時回報使用率。

### 示例 B：提高編譯工作的競爭優先次序

使用者：「CPU 忙的時候，讓這個編譯工作比另一個測試工作優先。」

確認兩者的組層級及競爭關係，記錄原 Shares，生成相對權重方案。
只調整授權組的 Shares，觀察競爭下的結果，不承諾固定百分比或完成時間。

### 示例 C：刪除實驗控制組

使用者：「刪除我建立的 CPU 實驗組。」

先查成員與子組。若為空，刪除並驗證路徑已不存在。
若仍有任務，報告具體成員；按既有授權恢復歸屬，或在處置範圍不明時詢問。
不要把「刪除組」自動解釋為「終止其中所有進程」。

## 13. 參考資料（References）

- [Linux Kernel — Control Groups v1](https://docs.kernel.org/admin-guide/cgroup-v1/cgroups.html)
- [Linux Kernel — CFS Bandwidth Control](https://docs.kernel.org/scheduler/sched-bwc.html)
- [Linux Kernel — CPU Accounting Controller](https://docs.kernel.org/admin-guide/cgroup-v1/cpuacct.html)
- [Linux Kernel — Group Scheduler Extensions](https://docs.kernel.org/scheduler/sched-design-CFS.html#group-scheduler-extensions)
- [Linux manual — cgroups(7)](https://man7.org/linux/man-pages/man7/cgroups.7.html)
- [Linux manual — proc_pid_stat(5)](https://man7.org/linux/man-pages/man5/proc_pid_stat.5.html)
- [Linux manual — proc_pid_mountinfo(5)](https://man7.org/linux/man-pages/man5/proc_pid_mountinfo.5.html)
- [systemd — Control Group APIs and Delegation](https://systemd.io/CGROUP_DELEGATION/)
