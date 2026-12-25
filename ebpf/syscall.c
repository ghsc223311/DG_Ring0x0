#include <bpf/bpf.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "metrics.h"
#include "syscall.h"

static const char *const names[UNKNOWN_CALL] = {
#include "build/names.h"
};
static struct call_page *pages;
static struct call_stats snapshots[2][UNKNOWN_CALL + 1];
static unsigned current, detailed, omitted;

static const char *name_of(unsigned int nr)
{
    return nr < UNKNOWN_CALL && names[nr] ? names[nr] : "unknown";
}

int prepare_calls(int cpus)
{
    pages = calloc(cpus, sizeof(*pages));
    return pages ? 0 : -1;
}

void release_calls(void) { free(pages); }

int slow_detail(void *ctx, void *data, size_t size)
{
    (void)ctx;
    if (size != sizeof(struct slow_call)) return 0;
    if (detailed >= 64) { omitted++; return 0; }
    detailed++;
    struct slow_call d;
    memcpy(&d, data, sizeof(d));
    printf("{\"event\":\"slow_syscall\",\"monoUs\":%llu,\"tid\":%u,\"nr\":%u,"
           "\"name\":\"%s\",\"elapsedUs\":%llu,\"kernelError\":%u,\"innerUs\":",
           d.at_ns / 1000, d.tid, d.nr, name_of(d.nr), d.elapsed_ns / 1000, d.error);
    if (d.inner_calls) printf("%llu}\n", d.inner_ns / 1000);
    else puts("null}");
    return 0;
}

// Group adjacent IDs so polling the collector itself generates few syscalls.
bool read_calls(int fd, int cpus)
{
    struct call_stats *next = snapshots[1 - current];
    memset(next, 0, sizeof(snapshots[0]));
    for (unsigned page = 0; page < CALL_PAGES; page++) {
        if (bpf_map_lookup_elem(fd, &page, pages)) return false;
        for (unsigned i = 0; i < PAGE_CALLS; i++) {
            unsigned nr = page * PAGE_CALLS + i;
            if (nr > UNKNOWN_CALL) break;
            struct call_stats *sum = &next[nr];
            for (int cpu = 0; cpu < cpus; cpu++) {
                struct call_stats *s = &pages[cpu].entries[i];
                sum->calls += s->calls;
                sum->errors += s->errors;
                sum->restarts += s->restarts;
                sum->slow += s->slow;
                sum->ns += s->ns;
                sum->inner_calls += s->inner_calls;
                sum->inner_ns += s->inner_ns;
            }
        }
    }
    current = 1 - current;
    return true;
}

void print_calls(bool targeted, bool paths)
{
    printf(",\"scope\":\"%s\",\"kernelPaths\":%s,\"omitted\":%u,\"entries\":[",
           targeted ? "target" : "system", paths ? "true" : "false", omitted);
    detailed = omitted = 0;
    bool first = true;
    for (unsigned nr = 0; nr <= UNKNOWN_CALL; nr++) {
        const struct call_stats *a = &snapshots[1 - current][nr], *b = &snapshots[current][nr];
        if (b->calls == a->calls) continue;
        printf("%s{\"nr\":%u,\"name\":\"%s\",\"calls\":%llu,\"errors\":%llu,"
               "\"restarts\":%llu,\"slow\":%llu,\"totalUs\":%.3f,"
               "\"innerCalls\":%llu,\"innerUs\":%.3f}",
               first ? "" : ",", nr, name_of(nr), b->calls - a->calls, b->errors - a->errors,
               b->restarts - a->restarts, b->slow - a->slow, (b->ns - a->ns) / 1000.0,
               b->inner_calls - a->inner_calls, (b->inner_ns - a->inner_ns) / 1000.0);
        first = false;
    }
    putchar(']');
}
