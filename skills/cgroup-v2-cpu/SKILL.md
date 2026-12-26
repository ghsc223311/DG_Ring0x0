---
name: cgroup-v2-cpu
description: 在 Linux 統一階層診斷 CPU 配額、相對權重、限流與 PSI，執行隔離短測。
---

# cgroup v2 CPU

先呼叫 detect_cgroup_v2。mounted=false 表示標準位置沒有 v2 掛載，停止 v2 操作。
get_cgroup_v2_cpu 查管理根。cpu.max 第一欄為配額，第二欄為週期，單位微秒。
max 表示此層無上限，祖先仍可能限流。cpu.weight 是同級爭用時的相對權重，不能當作百分比。
cpu.stat 的 usage_usec、nr_throttled、throttled_usec 為累計值，報告差值時註明採樣區間。
cpu.pressure 是等待壓力，null 表示指標不可用。get_process_cgroup_v2 只查目標 PID 歸屬，管理根的統計不能直接歸因給它。

僅在互動 CLI、使用者明確要求短測且 canTrial=true 時使用 trial_cgroup_v2_cpu。
percent 為單核 1 到 100，weight 為 1 到 10000。只測工具自建子組和一秒測試進程。
核對回讀限制、統計及 removed。單一進程無法證明同級權重分配效果。
禁止搬移現有進程、修改父組、掛載階層或自行開啟控制器。清理失敗須回報。
