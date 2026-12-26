---
name: cgroup-v2-cpu
description: 在 Linux 統一階層診斷 CPU 配額、相對權重、限流與 PSI，執行隔離短測。
---

# cgroup v2 CPU

互動 CLI 先呼叫 detect_cgroup_v2。mounted=false 表示標準位置沒有 v2 掛載，停止 v2 操作。
mode=systemd-user 時，探測和短測各自建立臨時委派。temporary=true 的 root 路徑會隨該次探測結束而消失，不得重用。
短測權限看 detect_cgroup_v2 的 canTrial。get_cgroup_v2_cpu 是唯讀觀測，整機根 writable=false 也可在獨立委派中測試。
背景診斷只有 get_cgroup_v2_cpu 可用，不得發起短測。
get_cgroup_v2_cpu 查管理根。cpu.max 第一欄為配額，第二欄為週期，單位微秒。
max 表示此層無上限，祖先仍可能限流。cpu.weight 是同級爭用時的相對權重，不能當作百分比。
cpu.stat 的 usage_usec、nr_throttled、throttled_usec 為累計值，報告差值時註明採樣區間。
cpu.pressure 是等待壓力，null 表示指標不可用。get_process_cgroup_v2 只查目標 PID 歸屬，管理根的統計不能直接歸因給它。

僅在互動 CLI、使用者明確要求短測且 canTrial=true 時使用 trial_cgroup_v2_cpu。
percent 為單核 1 到 100，weight 為 1 到 10000。只測工具自建子組和一秒測試進程。
使用者明確要求功能冒煙測試但未指定參數時，可用 percent=50、weight=100。只執行一次。
核對 before/after 的 max、weight、stat、memoryMax、memoryCurrent，回報 membership.pid 是否在 members 中、empty 和 removed。
若有 subtreeBefore/subtreeAfter，核對這次臨時服務的控制器是否還原。單一進程無法證明同級權重分配效果。
只允許工具在自己的臨時委派內啟用及還原控制器。禁止搬移既有進程、修改委派以外的父組或掛載階層。清理失敗須回報。
