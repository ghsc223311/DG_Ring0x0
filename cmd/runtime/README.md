# DG_Ring0x0 Runtime

在 Linux 專案根目錄執行 `npm run runtime`。服務只監聽 127.0.0.1，預設埠為 8788，可加 `-- --port 18888`。原有 `npm start` 互動模式不變。

~~~sh
curl -s http://127.0.0.1:8788/api/health
curl -s http://127.0.0.1:8788/api/status
~~~

每秒重新讀取主機 CPU、I/O 等待、平均負載、記憶體、PSI 和 sched_ext 狀態。第一筆 CPU 尚無時間差，缺失的 PSI 也以 null 表示。採樣失敗時 health 回傳 503，status 保留最後成功時間和資料。trialPlan 沿用 CPU 後端選擇器，由操作者另行執行試驗。服務不寫入 cgroup，也不切換調度器。

## 接入 clangd 補全延遲

使用根目錄 README 的 FIFO 建立和權限檢查步驟，在已開啟 fd 3 的子 Shell 內將 monitor 命令替換為以下命令。同一 FIFO 只使用一個讀取程序。

~~~sh
npm run runtime -- --stdin --diagnose <&3
~~~

`--stdin` 每行接收一個非負毫秒值，使用現有前台延遲規則。預設只記錄事件。加上 `--diagnose` 會呼叫已設定的模型，透過 Supervisor 委派唯讀 CPU Agent，可能產生 API 費用。診斷期間的新觸發會記為 skipped。status 存放最近 32 筆事件，包含觸發時和診斷完成時的主機指標。介面無驗證，本機其他使用者也能讀取，請勿對外轉發。

離線檢查可用下列樣本，待 listening 出現後才開始計時。輸入結束後 HTTP 服務仍持續，按 Ctrl+C 結束。

~~~sh
npm run runtime -- --stdin
~~~

每隔一秒輸入 230、240、250，各按一次 Enter，確認出現 foreground_degraded。執行 `node --import tsx --test tests/runtime.test.ts` 可自動驗證。
