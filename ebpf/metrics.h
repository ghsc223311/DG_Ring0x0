#pragma once
#include <linux/types.h>

#define BINS 24
#define UNKNOWN_CALL 512
#define SLOW_NS 10000000ULL
struct call_stats {
    __u64 calls, errors, restarts, slow, ns, inner_calls, inner_ns;
};
#define PAGE_CALLS 32
#define CALL_PAGES (UNKNOWN_CALL / PAGE_CALLS + 1)
struct call_page { struct call_stats entries[PAGE_CALLS]; };
struct slow_call {
    __u64 at_ns, elapsed_ns, inner_ns;
    __u32 tid, nr, error, inner_calls;
};
#define CPU(X) X(switches) X(wakeups) X(preemptions) X(migrations)
#define TARGET_CPU(X) X(targetRunUs) X(targetSwitches) X(targetPreemptions) X(targetMigrations) X(targetWakeups)
#define MEMORY(X) X(userFaults) X(reclaims) X(reclaimUs) X(oomVictims)
#define TARGET_MEMORY(X) X(targetFaults) X(targetReclaimUs)
#define IO(X) X(requests) X(queueSamples) X(queueUs)
#define NETWORK(X) X(sendBytes) X(receiveBytes) X(retransmits) X(rttUs) X(rttSamples) \
    X(connects) X(connectUs) X(connectFailures)
#define TARGET_NETWORK(X) X(targetSendBytes) X(targetReceiveBytes)
#define HEALTH(X) X(mapErrors) X(dropped) X(unmatched)
#define COUNTERS(X) CPU(X) TARGET_CPU(X) MEMORY(X) TARGET_MEMORY(X) IO(X) NETWORK(X) TARGET_NETWORK(X) HEALTH(X)

struct metrics {
#define FIELD(name) __u64 name;
    COUNTERS(FIELD)
#undef FIELD
    __u64 wait[BINS], targetWait[BINS], disk[BINS];
};

struct detail {
    __u64 at_ns, wait_us, run_us;
    __u32 tid, cpu;
};
