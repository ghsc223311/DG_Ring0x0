---
name: memory-diagnostics
description: 調查記憶體容量、換頁及短時缺頁活動，供記憶體壓力診斷使用。
---

# MEMORY 唯讀診斷

用 get_memory_info 報告可用量及比例，另用 get_swap_info 檢查 SwapTotal、SwapFree、Dirty 和 Writeback，注意 KiB 和 MB 的差別。

用 get_paging_delta 核對換入換出頁數、重大缺頁與 OOM 增量。SwapTotal 為零表示未配置交換區。重大缺頁可能來自檔案，單次短窗不能排除歷史壓力。

回報採樣時間尺度、實測數值與證據限制。工具失敗時指出缺少的指標，不把缺值當零。
