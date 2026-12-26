# 03　把四個 Agent 跑起來

2026.12.23　｜　DG_Ring0x0 開發日記

前面把 cgroup 的工具接上了，接下來我想知道一件事。假如我跟 Agent 說「現在電腦很卡」，它到底會找誰？

打開 src/agents 一看，五個檔案都在。但 network.ts 和 security.ts 各自只有 0 byte。再往下翻，Supervisor 手上也只有 delegate_cpu 和 delegate_memory。

> 架構圖上畫了四個專家，當時真正叫得動的只有兩個。

這次把兩個空檔補起來。每個角色有自己的 PI Session，讀自己的 SKILL.md。先限制能看到的工具，再由 policyCheck 檢查每次呼叫。

~~~text
src/agents/             skills/
├── supervisor.ts
├── cpu.ts              cpu-diagnostics/
├── memory.ts           memory-diagnostics/
├── network.ts          network-diagnostics/
└── security.ts         security-diagnostics/
~~~

### 為了知道真的有分工

直接跑一個需要四個角色一起回答的任務。

~~~bash
./agent.sh "分析目前主機的資源瓶頸和安全設定"
~~~

這一輪我看的是每個角色實際取回的資料。CPU 拿到 8 個邏輯核心和 3.16% 使用率，Memory 讀到 4616 MB 可用記憶體，Network 讀到 11 條 TCP 當前連線，Security 讀到 SELinux 強制模式和 ASLR 設定值 2。

四個角色合計用到 13 個唯讀工具。某組缺少工具結果，就把它列進 failed，讓 Supervisor 知道哪些資料還沒拿到。

### 兩個入口

平常用 ./agent.sh 進 CLI，按問題分派。帶上任務文字會跑一次完整的四組診斷。背景服務則由 ./start.sh 啟動，下一篇再講它怎麼決定何時介入。

## 換了個調度器

在 openEuler 24.03 LTS SP3 上換到 7.3.7-ring0x0 核心後，第一次測 scx_rusty 就遇到一個問題。明明終端已經印出 started，程式卻說調度器名稱不符，然後自己卸載了。

~~~text
expected   rusty
root/ops   rusty_1.1.5_x86_64_unknown_linux_gnu
~~~

原來要核對的是核心登記的完整名稱。修正之後，再確認 switch_all=1，才開始量工作負載。

### 先量調度器，再量決策

./benchmark.sh 對照預設和固定 SCX。./decision.sh 多加一組，讓四個 Agent 看匿名試跑數據，交給 Supervisor 選。每種負載先試四次，再把三種策略各跑六次，輪流排第一個。

~~~bash
./decision.sh /root/.cargo/bin/scx_rusty rusty_1.1.5_x86_64_unknown_linux_gnu 6
~~~

下面是六輪負載耗時的中位數，單位為 ms。計時包含 Node 啟動，另計試跑和模型時間。

| 場景 | 預設 | 固定 SCX | Agent 自選 |
| --- | ---: | ---: | ---: |
| CPU 密集 | 1209.47 | 1213.19 | 1147.58 |
| 頻繁喚醒 | 974.23 | 961.85 | 957.03 |
| 混合負載 | 1199.84 | 1233.65 | 1236.27 |

CPU 第二輪自選 SCX 慢了 20.1%，後四輪退回預設。到了第三輪，兩組都用預設，耗時卻差了約 54%。單看表裡的 1147.58 ms，還不能把差距歸功於 Agent。

### 最容易忽略的是等待時間

混合負載的計時器 P99，預設為 3.74 ms，固定 SCX 為 11.51 ms。Agent 選了預設，量到 3.84 ms。這次避開了較長的尾延遲，但光是多 Agent 推理就花了 45.21 秒。

> 一個只跑一秒的任務，等模型回答時早就跑完了。背景服務得先判斷負載會不會持續。

本次共 66 次執行，26 次載入 SCX。測試方法見 bench/DECISION.md，對應提交 ce64b19。
