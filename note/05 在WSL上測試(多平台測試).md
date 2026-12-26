# 05　在WSL上測試(多平台測試)

2026.12.26　｜　DG_Ring0x0 開發日記

前兩天在 openEuler 上，九個 `yes` 已經能讓 Agent 把 Rusty 掛起來。今天換到自己筆電的 WSL，還沒開始壓 CPU，先跟自己的 ARTEX 撞上了。


### 一個終端說 healthy，另一個終端直接退出

~~~text
$ ./status.sh
DG PID 1577493  http://127.0.0.1:8788/api/status  log: .dg-runtime/runtime.log
healthy

$ ./agent.sh
[Cgroup Startup] 沒有符合配置的 cgroup v1 CPU 掛載；未啟動 Agent，請處理後重試。
~~~

這兩條命令走的是兩條路。`./start.sh` 啟動背景採樣和 HTTP 服務，`./agent.sh` 開互動 CLI，進入提示符之前還要初始化 cgroup、登記需要保護的進程。當時連模型都還沒問到。

~~~bash
findmnt -t cgroup,cgroup2 -o TARGET,FSTYPE
~~~

| 測試機 | 當時看到的 CPU 控制環境 |
| --- | --- |
| DG-Ring0x0，openEuler 24.03 LTS-SP3 | `/sys/fs/cgroup/cpu,cpuacct`，v1 |
| Jerrylaptop，WSL | `/sys/fs/cgroup`，只有 cgroup2 |

最早在 WSL 用唯讀診斷先把 CLI 跑起來。後來在 openEuler 專案補了 `skills/cgroup-v2-cpu/SKILL.md` 和四個 v2 工具。走 v2 分支時可以跳過 v1 管理根初始化，接著又卡在下一步。

### PID 1005 

~~~text
[Cgroup v2] 使用統一階層，跳過 v1 管理根初始化
[Agent Protection] 自動保護註冊失敗，未啟動 Agent：EACCES: permission denied, readlink '/proc/1005/ns/pid'
~~~

~~~bash
ps -p 1005 -o pid,ppid,user,comm
~~~

~~~text
 PID  PPID USER  COMMAND
1005  1004 root  Relay(1006)
~~~

Agent 要把自己和祖先進程登記起來，免得後續做資源控制時動到自己。沿著父進程一路往上查，碰到 WSL 的 Relay。它屬於 root，我用的是 ghsc，讀不到它的 PID namespace。換一個終端重現，報錯的 PID 又變了，寫死 1005 沒用。

WSL 工作區改了 `src/policy/cgroup-policy.ts`。只有在沒有 v1 CPU 掛載、存在 v2 掛載，且讀取祖先 PID namespace 被拒絕時，才再核對 UID。確認祖先屬於其他帳號後，停止往上追溯，保留 Agent 自己和已經核實的祖先。其他錯誤仍然會擋住啟動。

再用 ghsc 執行 `./agent.sh`，這次終於看到了提示符。

~~~text
[Runtime] Supervisor Agent initialized

DG_Ring0x0 >
~~~

這次 WSL 的型別檢查和 11 項保護策略測試都通過了。寫這篇時，openEuler 工作區的祖先追溯程式仍是原版，這項修正只在 WSL 驗證過。

### 還有一行藏在 runtime.log 裡

~~~text
auto_unavailable
ENOENT: no such file or directory, open '/sys/kernel/sched_ext/enable_seq'
~~~

這台 WSL 能採樣，也能進 CLI，但當時核心沒有提供調度試驗要讀的 `enable_seq`。v2 工具也需要獲得委派的可寫子目錄才能做配額短測。這次沒有驗證 WSL 的實際限流或 SCX 切換。

> 下次看到 healthy，我會再看兩個地方。先開一次 ./agent.sh，確認進得去。再看 runtime.log 裡是 auto_ready 還是 auto_unavailable。


## WSL 的 cgroup v2 Agent 工具不完整

在wsl測試隃放fork boom , agent用不了cgroup , 問了一下ai , 說是因為cgroup v2 Agent 工具不完整  , 差inspect_process_cpu_v2 , limit_process_cpu_v2 , 遇到的 /init.scope 需要額外的系統授權，這是 [Linux 核心的委派限制](https://docs.kernel.org/admin-guide/cgroup-v2.html#delegation-containment) , 最新 v2 在wsl 上agent 并不能像v1一樣完全控制控制組 , 為了解決造這方案:

加入了一些agent能用的cgroup tools : 
`"inspect_process_cpu_v2", "limit_process_cpu_v2", "list_process_limits_v2"`

一定要用下面的才可以使用cgroup：

```sh
./agent.sh --sudo
```

## runtime 在 WSL 不能用了

因為agent的限權不是很夠: 所以目前的wsl只支持在./agent.sh上使用cli互動模式做cgroup控制 , 但在OpenEuler上是可以全部功能都可以用的。

解決方案 :

./start.sh 不會觸發背景自動調度 , 目前背景自動決策依賴 sched_ext , 所以要在runtime 加上 cgroup v1v2 的自動選擇自動調度  . 目前還沒有實現

