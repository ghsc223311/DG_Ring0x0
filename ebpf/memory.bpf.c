#include "common.h"
TABLE(reclaim_start, __u64);

SEC("raw_tp/mm_vmscan_direct_reclaim_begin")
int begin_reclaim(void *ctx)
{
    __u64 id = bpf_get_current_pid_tgid(), now = bpf_ktime_get_ns();
    struct metrics *m = stats();
    if (m && bpf_map_update_elem(&reclaim_start, &id, &now, BPF_ANY)) m->mapErrors++;
    return 0;
}

SEC("raw_tp/mm_vmscan_direct_reclaim_end")
int end_reclaim(void *ctx)
{
    __u64 id = bpf_get_current_pid_tgid();
    struct metrics *m = stats();
    __u64 *start = bpf_map_lookup_elem(&reclaim_start, &id);
    if (!m) return 0;
    if (!start) { m->unmatched++; return 0; }
    __u64 us = (bpf_ktime_get_ns() - *start) / 1000;
    bpf_map_delete_elem(&reclaim_start, &id);
    m->reclaims++;
    m->reclaimUs += us;
    if (focused()) m->targetReclaimUs += us;
    return 0;
}

SEC("raw_tp/page_fault_user")
int fault(void *ctx)
{
    struct metrics *m = stats();
    if (!m) return 0;
    m->userFaults++;
    if (focused()) m->targetFaults++;
    return 0;
}

SEC("raw_tp/mark_victim")
int victim(void *ctx)
{
    struct metrics *m = stats();
    if (m) m->oomVictims++;
    return 0;
}
