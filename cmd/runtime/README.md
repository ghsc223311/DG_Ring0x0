# DG_Ring0x0 Runtime

在 Linux 專案根目錄執行 `npm run runtime`。服務只監聽 127.0.0.1，預設埠為 8788，可加 `-- --port 18888`。原有 `npm start` 互動模式不變。

~~~sh
curl -s http://127.0.0.1:8788/api/health
curl -s http://127.0.0.1:8788/api/status
~~~

每秒重新讀取主機 CPU、I/O 等待、平均負載、記憶體、PSI 和 sched_ext 狀態。第一筆 CPU 尚無時間差，缺失的 PSI 也以 null 表示。採樣失敗時 health 回傳 503，status 保留最後成功時間和資料。trialPlan 僅描述 SCX 核心前提。背景後端見 auto.backends，選擇和結果見 auto_choice 及 auto_finished。直接執行 npm run runtime 提供唯讀監控。專案的 sudo ./start.sh 會加上 --auto 啟用背景調度，詳見根目錄 README。

## 多 Agent 診斷

~~~sh
npm run runtime -- --task "檢查目前主機資源瓶頸與安全設定"
~~~

單次任務與自動診斷共用 team.ts。Supervisor 讀取 knowledge.json，使用 delegate_team 分解任務。四個獨立 PI 工作階段只取得本角色的工具和診斷指引。工具在讀取系統資料之前執行 policyCheck。

| Agent | 唯讀工具 |
| --- | --- |
| CPU | get_cpu_info、get_cpu_usage、get_load_average、get_sched_ext_status |
| Memory | get_memory_info、get_swap_info、get_paging_delta |
| Network | get_network_delta、get_socket_summary、get_tcp_stats |
| Security | get_security_status、get_kernel_restrictions、get_runtime_controls |

每輪都會啟動四個角色，模型會收到任務與上述量測資料。呼叫和續寫有費用。缺少工具結果或模型解讀失敗的角色列入 `failed`，其已取得的唯讀證據仍可在 `reports` 查看。Supervisor 無法完成匯總時，`summary` 保留已有的專家報告。使用 `--ebpf` 時可在 `diagnosis_completed` 的 `result.measurements` 讀取本地採樣報告。單次模式退出碼 0 表示完整，2 表示部分成功，1 表示失敗。互動模式 npm start 可按需委派四個角色。runtime 會從 skills/<角色>-diagnostics/SKILL.md 載入各自的指引，skill_loaded 事件列出可用工具。原有 cgroup-v1-cpu 供互動 CPU Agent 管控使用。

## 接入 clangd 補全延遲

使用根目錄 README 的 FIFO 建立和權限檢查步驟，在已開啟 fd 3 的子 Shell 內將 monitor 命令替換為以下命令。同一 FIFO 只使用一個讀取程序。

~~~sh
npm run runtime -- --stdin --diagnose <&3
~~~

`--stdin` 每行接收一個非負毫秒值，使用現有前台延遲規則。預設只記錄事件。加上 `--diagnose` 會呼叫已設定的模型，透過 Supervisor 並行委派四個唯讀 Agent，可能產生 API 費用。診斷期間的新觸發會記為 skipped。status 存放最近 32 筆事件，包含觸發時和診斷完成時的主機指標。介面無驗證，本機其他使用者也能讀取，請勿對外轉發。

離線檢查可用下列樣本，待 listening 出現後才開始計時。輸入結束後 HTTP 服務仍持續，按 Ctrl+C 結束。

~~~sh
npm run runtime -- --stdin
~~~

每隔一秒輸入 230、240、250，各按一次 Enter，確認出現 foreground_degraded。執行 `node --import tsx --test tests/runtime.test.ts` 可自動驗證。
