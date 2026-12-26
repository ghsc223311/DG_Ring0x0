#include "common.h"
TABLE(inserted, __u64);
TABLE(issued, __u64);

SEC("raw_tp/block_rq_insert")
int insert(struct bpf_raw_tracepoint_args *ctx)
{
    __u64 rq = ctx->args[0], now = bpf_ktime_get_ns();
    struct metrics *m = stats();
    if (m && bpf_map_update_elem(&inserted, &rq, &now, BPF_ANY)) m->mapErrors++;
    return 0;
}

SEC("raw_tp/block_rq_issue")
int issue(struct bpf_raw_tracepoint_args *ctx)
{
    __u64 rq = ctx->args[0], now = bpf_ktime_get_ns();
    struct metrics *m = stats();
    if (!m) return 0;
    __u64 *start = bpf_map_lookup_elem(&inserted, &rq);
    if (start) {
        m->queueUs += (now - *start) / 1000;
        m->queueSamples++;
        bpf_map_delete_elem(&inserted, &rq);
    }
    if (bpf_map_update_elem(&issued, &rq, &now, BPF_ANY)) m->mapErrors++;
    return 0;
}

SEC("raw_tp/block_rq_complete")
int complete(struct bpf_raw_tracepoint_args *ctx)
{
    __u64 rq = ctx->args[0];
    struct metrics *m = stats();
    if (!m) return 0;
    __u64 *start = bpf_map_lookup_elem(&issued, &rq);
    if (!start) { m->unmatched++; return 0; }
    __u32 slot = bucket((bpf_ktime_get_ns() - *start) / 1000);
    if (slot < BINS) m->disk[slot]++;
    m->requests++;
    bpf_map_delete_elem(&issued, &rq);
    return 0;
}
