---
name: cpu-diagnostics
description: 使用率、平均負載與 sched_ext 狀態診斷，供 CPU 卡頓或負載分析使用。
---

# CPU 唯讀診斷

先用 get_cpu_info 取得邏輯核心數，對照 get_load_average 的 1、5、15 分鐘值。用 get_cpu_usage 取得一秒平均，區分排隊與使用率。

用 get_sched_ext_status 核對支援度及目前調度器。沒有對照試驗時不得宣稱切換有益。若整體低負載仍卡頓，建議同步採集單核和目標進程指標。

回報採樣時間尺度、實測數值與證據限制。工具失敗時指出缺少的指標，不把缺值當零。
