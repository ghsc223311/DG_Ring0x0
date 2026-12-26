---
name: security-diagnostics
description: 核對本機核心防護和 Agent 進程限制，適用唯讀安全設定檢視。
---

# SECURITY 唯讀診斷

先用 get_security_status 核對 SELinux enforce 和 ASLR 原始值，讀不到須標為未知。再用 get_kernel_restrictions 報告 dmesg、核心指標和 ptrace 限制。

用 get_runtime_controls 檢查當前 Agent 進程的 NoNewPrivs 和 Seccomp，勿推廣到整台主機。分列已觀察的設定與缺失資料，不更動策略或讀取機密。

回報採樣時間尺度、實測數值與證據限制。工具失敗時指出缺少的指標，不把缺值當零。
