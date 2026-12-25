#include "common.h"
#include <asm/unistd_64.h>

struct invocation {
    __u64 start, inner_start, inner_ns;
    __u32 nr, inner_calls;
};
TABLE(inflight, struct invocation);

struct {
    __uint(type, BPF_MAP_TYPE_PERCPU_ARRAY);
    __uint(max_entries, CALL_PAGES);
    __type(key, __u32);
    __type(value, struct call_page);
} calls SEC(".maps");

struct {
    __uint(type, BPF_MAP_TYPE_RINGBUF);
    __uint(max_entries, 128 * 1024);
} slow_events SEC(".maps");

SEC("raw_tp/sys_enter")
int call_enter(struct bpf_raw_tracepoint_args *ctx)
{
    __u64 filter = target(), id = bpf_get_current_pid_tgid();
    if (filter && !matches((void *)bpf_get_current_task(), filter)) return 0;
    struct invocation call = { .start = bpf_ktime_get_ns(), .nr = ctx->args[1] };
    if (bpf_map_update_elem(&inflight, &id, &call, BPF_ANY)) {
        struct metrics *m = stats();
        if (m) m->mapErrors++;
    }
    return 0;
}

SEC("raw_tp/sched_process_exit")
int call_cleanup(void *ctx)
{
    __u64 id = bpf_get_current_pid_tgid();
    bpf_map_delete_elem(&inflight, &id);
    return 0;
}

// Only attribute these nested functions to the matching synchronous syscall.
static __always_inline int inner(__u32 nr, int enter)
{
    __u64 id = bpf_get_current_pid_tgid();
    struct invocation *call = bpf_map_lookup_elem(&inflight, &id);
    if (!call || call->nr != nr) return 0;
    __u64 now = bpf_ktime_get_ns();
    if (enter) call->inner_start = now;
    else if (call->inner_start) {
        call->inner_ns += now - call->inner_start;
        call->inner_calls++;
        call->inner_start = 0;
    }
    return 0;
}

#define PATH_PROBE(fn, nr) \
    SEC("fentry/" #fn) int enter_##fn(void *ctx) { return inner(nr, 1); } \
    SEC("fexit/" #fn) int exit_##fn(void *ctx) { return inner(nr, 0); }
PATH_PROBE(vfs_read, __NR_read)
PATH_PROBE(vfs_write, __NR_write)
PATH_PROBE(futex_wait, __NR_futex)

SEC("raw_tp/sys_exit")
int call_exit(struct bpf_raw_tracepoint_args *ctx)
{
    __u64 now = bpf_ktime_get_ns(), id = bpf_get_current_pid_tgid();
    struct invocation *entry = bpf_map_lookup_elem(&inflight, &id);
    if (!entry) {
        if (!target() || focused()) {
            struct metrics *m = stats();
            if (m) m->unmatched++;
        }
        return 0;
    }
    struct invocation call = *entry;
    bpf_map_delete_elem(&inflight, &id);
    __u32 key = call.nr < UNKNOWN_CALL ? call.nr : UNKNOWN_CALL;
    __u32 page = key / PAGE_CALLS;
    struct call_page *group = bpf_map_lookup_elem(&calls, &page);
    if (!group) return 0;
    struct call_stats *s = &group->entries[key % PAGE_CALLS];
    __u64 elapsed = now - call.start;
    __s64 result = ctx->args[1];
    __u32 error = result < 0 && result >= -4095 ? -result : 0;
    int restart = error == 512 || error == 513 || error == 514 || error == 516;
    s->ns += elapsed;
    s->inner_ns += call.inner_ns;
    s->inner_calls += call.inner_calls;
    if (restart) s->restarts++;
    else if (error) s->errors++;
    s->calls++;
    if (elapsed < SLOW_NS) return 0;
    s->slow++;
    __u64 filter = target();
    if (filter) {
        struct slow_call d = {
            now, elapsed, call.inner_ns, local_id((void *)bpf_get_current_task(), filter, 0),
            call.nr, error, call.inner_calls
        };
        if (bpf_ringbuf_output(&slow_events, &d, sizeof(d), 0)) {
            struct metrics *m = stats();
            if (m) m->dropped++;
        }
    }
    return 0;
}
