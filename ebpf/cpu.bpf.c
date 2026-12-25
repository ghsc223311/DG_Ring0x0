#include "common.h"

TABLE(ready, __u64);

struct running {
    __u64 since, wait_us;
    __u32 tid, local_tid;
};
struct {
    __uint(type, BPF_MAP_TYPE_PERCPU_ARRAY);
    __uint(max_entries, 1);
    __type(key, __u32);
    __type(value, struct running);
} current_run SEC(".maps");

struct {
    __uint(type, BPF_MAP_TYPE_RINGBUF);
    __uint(max_entries, 256 * 1024);
} events SEC(".maps");

__u64 verbose_until;

static __always_inline void enqueue(struct metrics *m, __u64 tid, __u64 now)
{
    if (tid && bpf_map_update_elem(&ready, &tid, &now, BPF_ANY))
        m->mapErrors++;
}

static __always_inline int wake(struct task_struct *task)
{
    struct metrics *m = stats();
    if (!m) return 0;
    m->wakeups++;
    if (matches(task, target())) m->targetWakeups++;
    enqueue(m, BPF_CORE_READ(task, pid), bpf_ktime_get_ns());
    return 0;
}

SEC("raw_tp/sched_wakeup")
int on_wake(struct bpf_raw_tracepoint_args *ctx) { return wake((void *)ctx->args[0]); }
SEC("raw_tp/sched_wakeup_new")
int on_new(struct bpf_raw_tracepoint_args *ctx) { return wake((void *)ctx->args[0]); }

SEC("raw_tp/sched_migrate_task")
int migrate(struct bpf_raw_tracepoint_args *ctx)
{
    struct task_struct *task = (void *)ctx->args[0];
    struct metrics *m = stats();
    if (!m) return 0;
    m->migrations++;
    if (matches(task, target())) m->targetMigrations++;
    return 0;
}

SEC("raw_tp/sched_process_exit")
int on_exit(struct bpf_raw_tracepoint_args *ctx)
{
    __u64 tid = (__u32)bpf_get_current_pid_tgid();
    bpf_map_delete_elem(&ready, &tid);
    return 0;
}

SEC("raw_tp/sched_switch")
int on_switch(struct bpf_raw_tracepoint_args *ctx)
{
    struct task_struct *prev = (void *)ctx->args[1], *next = (void *)ctx->args[2];
    __u64 now = bpf_ktime_get_ns();
    __u32 zero = 0;
    __u64 pid = target();
    struct metrics *m = stats();
    struct running *r = bpf_map_lookup_elem(&current_run, &zero);
    if (!m || !r) return 0;

    m->switches++;
    __u64 out = BPF_CORE_READ(prev, pid), in = BPF_CORE_READ(next, pid);
    if (ctx->args[0]) m->preemptions++;
    // The switch tracepoint also covers runnable tasks yielding the CPU.
    if (ctx->args[0] || BPF_CORE_READ(prev, __state) == 0) enqueue(m, out, now);
    if (pid && r->tid && r->tid == out && now >= r->since) {
        __u64 run = (now - r->since) / 1000;
        m->targetRunUs += run;
        if (ctx->args[0]) m->targetPreemptions++;
        if (now <= verbose_until) {
            struct detail d = {now, r->wait_us, run, r->local_tid, bpf_get_smp_processor_id()};
            if (bpf_ringbuf_output(&events, &d, sizeof(d), 0)) m->dropped++;
        }
    }
    r->tid = 0;
    if (!in) return 0;
    int selected = matches(next, pid);
    if (selected) {
        m->targetSwitches++;
        r->tid = in;
        r->local_tid = local_id(next, pid, 0);
        r->since = now;
        r->wait_us = ~0ULL; // attach mid-flight, no observed enqueue
    }
    __u64 *start = bpf_map_lookup_elem(&ready, &in);
    if (!start || *start > now) {
        m->unmatched++;
        return 0;
    }
    __u64 us = (now - *start) / 1000;
    bpf_map_delete_elem(&ready, &in);
    __u32 slot = bucket(us);
    if (slot >= BINS) return 0;
    m->wait[slot]++;
    if (selected) {
        m->targetWait[slot]++;
        r->wait_us = us;
        if (us >= 10000) verbose_until = now + 5000000000ULL;
    }
    return 0;
}
