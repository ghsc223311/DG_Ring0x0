---
name: network-diagnostics
description: 本機網路吞吐、錯誤、丟包和連線壓力診斷，適用遠端操作延遲。
---

# NETWORK 唯讀診斷

用 get_network_delta 取得一次非回環介面增量。依 sampleMs 換算速率，分開報告 RX 與 TX，勿把重疊時間窗相加。

get_socket_summary 讀取 /proc/net/sockstat，區分使用中 socket 和 TIME_WAIT，未執行 ss。get_tcp_stats 讀取 /proc/net/snmp，CurrEstab 是當前值，RetransSegs 和 InErrs 是累積計數，不可當成當秒故障。只使用主機統計，不探測其他節點。

回報採樣時間尺度、實測數值與證據限制。工具失敗時指出缺少的指標，不把缺值當零。
