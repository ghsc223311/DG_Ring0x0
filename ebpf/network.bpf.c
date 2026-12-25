#include "common.h"
#include <bpf/bpf_tracing.h>

struct tcp_sock { __u32 srtt_us; } __attribute__((preserve_access_index));
struct sock { __u16 sk_protocol; } __attribute__((preserve_access_index));
TABLE(connect_start, __u64);

SEC("raw_tp/tcp_retransmit_skb")
int retransmit(void *ctx)
{
    struct metrics *m = stats();
    if (m) m->retransmits++;
    return 0;
}

// Count outbound TCP handshakes, including SYN_SENT -> CLOSE failures.
SEC("raw_tp/inet_sock_set_state")
int state(struct bpf_raw_tracepoint_args *ctx)
{
    __u64 sk = ctx->args[0], now = bpf_ktime_get_ns();
    int from = ctx->args[1], to = ctx->args[2];
    if (to != 2 && from != 2) return 0;
    if (BPF_CORE_READ((struct sock *)sk, sk_protocol) != 6) return 0;
    struct metrics *m = stats();
    if (!m) return 0;
    if (to == 2) {
        if (bpf_map_update_elem(&connect_start, &sk, &now, BPF_ANY)) m->mapErrors++;
    } else {
        __u64 *start = bpf_map_lookup_elem(&connect_start, &sk);
        if (!start) { m->unmatched++; return 0; }
        if (to == 1) {
            m->connects++;
            m->connectUs += (now - *start) / 1000;
        } else if (to == 7) m->connectFailures++;
        bpf_map_delete_elem(&connect_start, &sk);
    }
    return 0;
}

SEC("fexit/tcp_sendmsg")
int BPF_PROG(sent, struct tcp_sock *sk)
{
    __u64 result = 0;
    if (bpf_get_func_ret(ctx, &result)) return 0;
    int ret = result;
    struct metrics *m = stats();
    if (!m || ret <= 0) return 0;
    m->sendBytes += ret;
    if (focused()) m->targetSendBytes += ret;
    __u32 rtt = BPF_CORE_READ(sk, srtt_us) >> 3;
    if (rtt) { m->rttUs += rtt; m->rttSamples++; }
    return 0;
}

SEC("fexit/tcp_recvmsg")
int BPF_PROG(received, void *sk, void *msg, unsigned long len, int flags)
{
    __u64 result = 0;
    if (bpf_get_func_ret(ctx, &result)) return 0;
    int ret = result;
    struct metrics *m = stats();
    if (!m || ret <= 0 || (flags & 2)) return 0; // MSG_PEEK
    m->receiveBytes += ret;
    if (focused()) m->targetReceiveBytes += ret;
    return 0;
}
