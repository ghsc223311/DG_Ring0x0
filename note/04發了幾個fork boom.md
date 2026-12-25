# 04　發了幾個fork boom 

2026.12.25　｜　DG_Ring0x0 開發日記

今天在 openEuler 上開了兩個終端。一邊看 Runtime 的日誌，另一邊就只打了一行。

~~~bash
yes > /dev/null &
~~~

top 顯示 yes 已經吃了 98% CPU，怎麼 Agent 一點反應都沒有？再往上看，整台機器還有 86.3% idle。這台 VM 有八個邏輯核心，一個 yes 跑滿一核，全機也才用掉八分之一左右。

之前那個 PID 17398 還在跑。後來又起了八個，合計九個進程搶八個核心。這次透過 /api/status 看到 busyPct 為 100、runnable 為 13，phase 已經變成 deciding。

### Agent backend

./start.sh 啟動常駐 Runtime，每秒取一次樣本。連續 20 次 CPU 忙碌率至少 85%、可執行任務數超過邏輯核心數、I/O 等待低於 10%，才開始分派。這樣可以先在本機過濾短暫尖峰。

~~~text
16:20:45   auto_trigger
16:20:57   agent_dispatch    cpu / memory / network / security
16:21:08   agent_completed   四個專家全部回報
16:21:32   auto_choice       sched_ext
16:21:33   auto_active       switchAll=true   enableSeq=38
16:21:38   auto_release      no_latency_gain
16:21:38   auto_finished     restored=true
~~~

上面按 VM 的本地時間整理。JSON 裡 08:21:33 後面的 Z 代表 UTC，換成本地時間就是 16:21:33。

### 為什麼最後看到 disabled

切換前 Runtime 計時器延遲是 12.211 ms，切換後是 12.426 ms，增加約 1.76%。控制器要求改善至少 5%，因此五秒後主動卸載。啟用序號由 37 變成 38，表示這次確實載入過。

> 但這裡有個問題。量的是 Runtime 自己的計時器，那九個 yes 到底多做了多少工作？

## 把觀測拉回進程本身

這次在 cmd/runtime/workload.ts 加上進程採樣。先找到佔 CPU 的進程，再決定前後兩段數據能不能放在一起比。

~~~text
/proc/<pid>/stat    utime + stime、starttime、執行緒數
/proc/<pid>/io      wchar
getconf CLK_TCK     每秒時鐘刻度
~~~

兩次採樣的 CPU 時間差除以實際經過時間，就能算出單核百分比。PID 可能被重用，所以還要對 starttime。同一批進程中有目標消失，就放棄這次比較。

### 16:36　先開一個，再加到十二個

單個 yes 連續 20 次佔用至少 80% 單核時，日誌出現 process_hot。當時 PID 27818 的 CPU 為 97.2%。現在即使全機還很空閒，也看得到是哪個進程在忙。

接著補到十二個 yes。模型選擇短時試用 scx_rusty。控制器固定同一批進程，跳過切換中的一筆，前後各取五次樣本。這是 16:38:22 收到的結果。

| 指標 | 切換前 | 切換後 |
| --- | ---: | ---: |
| 12 個進程的合計 CPU | 778.80% | 782.88% |
| 合計 wchar 速率 | 54.56 GB/s | 55.93 GB/s |
| Runtime 計時器 P99 平均 | 13.78 ms | 12.30 ms |

yes 寫到 /dev/null，wchar 也會計數。這裡的 GB/s 按十進位換算，表示進程交給寫入系統呼叫的資料量。磁碟沒有寫入這麼多資料。

### 同一次試驗，兩種判斷

舊規則看到計時器延遲下降約 10.8% 就會暫時保留 SCX。新規則看到這批 yes 的寫入速率只提高 2.51%，低於 5% 門檻，於是記錄 no_workload_gain，卸載後確認 restored=true，啟用序號由 39 增至 40。

> 這個指標適合觀察持續輸出的 yes。換成編譯任務，最終還是要看相同程式碼花多久編完。

# 下個htop看全機 CPU 百分比

```sh
dnf install -y htop
htop
mpstat 1
```