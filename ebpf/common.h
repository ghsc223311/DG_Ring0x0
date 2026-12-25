#pragma once
#include <linux/bpf.h>
#include <bpf/bpf_helpers.h>
#include <bpf/bpf_core_read.h>
#include "metrics.h"

char bpf_license[] SEC("license") = "GPL";
struct ns_common { unsigned int inum; } __attribute__((preserve_access_index));
struct pid_namespace { struct ns_common ns; } __attribute__((preserve_access_index));
struct upid { int nr; struct pid_namespace *ns; } __attribute__((preserve_access_index));
struct pid { unsigned int level; struct upid numbers[1]; } __attribute__((preserve_access_index));
struct task_struct {
    int pid, tgid;
    unsigned int __state;
    struct task_struct *group_leader;
    struct pid *thread_pid;
} __attribute__((preserve_access_index));

struct {
    __uint(type, BPF_MAP_TYPE_PERCPU_ARRAY);
    __uint(max_entries, 1);
    __type(key, __u32);
    __type(value, struct metrics);
} totals SEC(".maps");

#define TABLE(name, value_type) struct { \
    __uint(type, BPF_MAP_TYPE_HASH); \
    __uint(max_entries, 32768); \
    __type(key, __u64); \
    __type(value, value_type); \
} name SEC(".maps")

struct {
    __uint(type, BPF_MAP_TYPE_ARRAY);
    __uint(max_entries, 1);
    __type(key, __u32);
    __type(value, __u64);
} focus SEC(".maps");

static __always_inline struct metrics *stats(void)
{
    __u32 zero = 0;
    return bpf_map_lookup_elem(&totals, &zero);
}

static __always_inline __u64 target(void)
{
    __u32 zero = 0;
    __u64 *pid = bpf_map_lookup_elem(&focus, &zero);
    return pid ? *pid : 0;
}

// Compare in the collector's PID namespace. Use host TIDs only for kernel map keys.
static __always_inline __u32 local_id(struct task_struct *task, __u64 filter, int group)
{
    if ((filter >> 32) == 4026531836U)
        return group ? BPF_CORE_READ(task, tgid) : BPF_CORE_READ(task, pid);
    if (group) task = BPF_CORE_READ(task, group_leader);
    struct pid *p = BPF_CORE_READ(task, thread_pid);
    unsigned int level = BPF_CORE_READ(p, level);
    if (level > 32) return 0;
    struct upid id = {};
    bpf_core_read(&id, sizeof(id), &p->numbers[level]);
    return BPF_CORE_READ(id.ns, ns.inum) == (filter >> 32) ? id.nr : 0;
}

static __always_inline int matches(struct task_struct *task, __u64 filter)
{
    return filter && local_id(task, filter, 1) == (__u32)filter;
}

static __always_inline int focused(void)
{
    return matches((void *)bpf_get_current_task(), target());
}

// Bucket i covers [2^i, 2^(i+1)) us, with zero included and the last bin open.
static __always_inline __u32 bucket(__u64 us)
{
    __u32 i = 0;
#pragma unroll
    for (int b = 0; b < BINS - 1; b++)
        if (us >= (1ULL << (b + 1))) i = b + 1;
    return i < BINS ? i : BINS - 1;
}
