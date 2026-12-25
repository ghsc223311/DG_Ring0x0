#include <bpf/bpf.h>
#include <bpf/libbpf.h>
#include <errno.h>
#include <limits.h>
#include <poll.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/syscall.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>
#include "metrics.h"
#include "syscall.h"

#define DECLARE(n) extern const unsigned char _binary_##n##_bpf_o_start[], _binary_##n##_bpf_o_end[]
DECLARE(cpu);
DECLARE(memory);
DECLARE(io);
DECLARE(network);
DECLARE(syscall);

struct module {
    const char *name;
    const unsigned char *start, *end;
    struct bpf_object *obj;
    struct bpf_link *links[12];
    int count, fd;
    bool enabled, valid;
    struct metrics previous;
};

#define MODULE(n) { .name = #n, .start = _binary_##n##_bpf_o_start, .end = _binary_##n##_bpf_o_end }
static struct module modules[] = {MODULE(cpu), MODULE(memory), MODULE(io), MODULE(network), MODULE(syscall)};
static bool kernel_paths;
static int calls_fd;
#define EACH(m) for (struct module *m = modules; m < modules + sizeof(modules)/sizeof(*modules); m++)
static struct ring_buffer *ring;
static volatile sig_atomic_t done;
static int cpus;
static struct metrics *values, *last_cpu;
static unsigned int details, omitted;

static void stop(int sig) { (void)sig; done = 1; }
static long long millis(void)
{
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return t.tv_sec * 1000LL + t.tv_nsec / 1000000;
}

static int detail(void *ctx, void *data, size_t size)
{
    (void)ctx;
    if (size != sizeof(struct detail)) return 0;
    if (details >= 128) { omitted++; return 0; }
    details++;
    struct detail d;
    memcpy(&d, data, sizeof(d));
    printf("{\"event\":\"thread\",\"monoUs\":%llu,\"tid\":%u,\"cpu\":%u,\"runUs\":%llu,\"waitUs\":",
        d.at_ns / 1000, d.tid, d.cpu, d.run_us);
    if (d.wait_us == ~0ULL) puts("null}");
    else printf("%llu}\n", d.wait_us);
    return 0;
}

static void detach(struct module *m)
{
    while (m->count) bpf_link__destroy(m->links[--m->count]);
    bpf_object__close(m->obj);
    m->obj = NULL;
}

static int attach(struct module *m, unsigned int pid, bool paths)
{
    m->obj = bpf_object__open_mem(m->start, (uintptr_t)m->end - (uintptr_t)m->start, NULL);
    if (!m->obj) return -1;
    struct bpf_program *prog;
    bool syscalls = !strcmp(m->name, "syscall");
    if (syscalls && !paths) {
        bpf_object__for_each_program(prog, m->obj) {
            if (bpf_program__type(prog) == BPF_PROG_TYPE_TRACING)
                bpf_program__set_autoload(prog, false);
        }
    }
    if (bpf_object__load(m->obj)) return -1;
    int zero = 0;
    m->fd = bpf_object__find_map_fd_by_name(m->obj, "totals");
    int focus = bpf_object__find_map_fd_by_name(m->obj, "focus");
    struct stat ns;
    if (stat("/proc/self/ns/pid", &ns)) return -1;
    __u64 filter = pid ? ((__u64)ns.st_ino << 32) | pid : 0;
    if (m->fd < 0 || (focus >= 0 && bpf_map_update_elem(focus, &zero, &filter, BPF_ANY))) return -1;
    bpf_object__for_each_program(prog, m->obj) {
        if (!bpf_program__autoload(prog)) continue;
        if (m->count == 12) return -1;
        struct bpf_link *link = bpf_program__attach(prog);
        if (!link) return -1;
        m->links[m->count++] = link;
    }
    if (m == modules) {
        int fd = bpf_object__find_map_fd_by_name(m->obj, "events");
        ring = ring_buffer__new(fd, detail, NULL, NULL);
        if (!ring) return -1;
    }
    if (syscalls) {
        calls_fd = bpf_object__find_map_fd_by_name(m->obj, "calls");
        if (calls_fd < 0) return -1;
        if (pid) {
            int fd = bpf_object__find_map_fd_by_name(m->obj, "slow_events");
            if (ring) {
                if (ring_buffer__add(ring, fd, slow_detail, NULL)) return -1;
            } else {
                ring = ring_buffer__new(fd, slow_detail, NULL, NULL);
                if (!ring) return -1;
            }
        }
        kernel_paths = paths;
    }
    return 0;
}

static void histogram(const char *name, __u64 *now, __u64 *prev)
{
    printf(",\"%s\":[", name);
    for (int i = 0; i < BINS; i++) printf("%s%llu", i ? "," : "", now[i] - prev[i]);
    putchar(']');
}

static void sample(struct module *m, int pid)
{
    int zero = 0;
    bool syscalls = !strcmp(m->name, "syscall");
    if (bpf_map_lookup_elem(m->fd, &zero, values) || (syscalls && !read_calls(calls_fd, cpus))) {
        m->valid = false;
        printf("null");
        return;
    }
    struct metrics sum = {0};
    for (int c = 0; c < cpus; c++) {
#define ADD(n) sum.n += values[c].n;
        COUNTERS(ADD)
#undef ADD
        for (int i = 0; i < BINS; i++) {
            sum.wait[i] += values[c].wait[i];
            sum.targetWait[i] += values[c].targetWait[i];
            sum.disk[i] += values[c].disk[i];
        }
    }
    if (!m->valid) printf("null");
    else {
        printf("{\"ok\":true");
#define PRINT(n) printf(",\"" #n "\":%llu", sum.n - m->previous.n);
        HEALTH(PRINT)
        if (m == modules) {
            CPU(PRINT)
            histogram("wait", sum.wait, m->previous.wait);
            if (pid) {
                TARGET_CPU(PRINT)
                histogram("targetWait", sum.targetWait, m->previous.targetWait);
            }
            printf(",\"cores\":[");
            bool first = true;
            for (int c = 0; c < cpus; c++) {
                __u64 switches = values[c].switches - last_cpu[c].switches;
                if (!switches) continue;
                printf("%s{\"cpu\":%d,\"switches\":%llu", first ? "" : ",", c, switches);
                if (pid) printf(",\"targetRunUs\":%llu", values[c].targetRunUs - last_cpu[c].targetRunUs);
                putchar('}');
                first = false;
            }
            putchar(']');
        } else if (!strcmp(m->name, "io")) {
            IO(PRINT)
            histogram("disk", sum.disk, m->previous.disk);
        } else if (!strcmp(m->name, "memory")) {
            MEMORY(PRINT)
            if (pid) { TARGET_MEMORY(PRINT) }
        } else if (syscalls) {
            print_calls(pid != 0, kernel_paths);
        } else {
            NETWORK(PRINT)
            if (pid) { TARGET_NETWORK(PRINT) }
        }
#undef PRINT
        putchar('}');
    }
    if (m == modules) memcpy(last_cpu, values, cpus * sizeof(*values));
    m->previous = sum;
    m->valid = true;
}

static int number(const char *s)
{
    char *end;
    long v = strtol(s, &end, 10);
    if (!*s || *end || v < 0 || v > INT_MAX) return -1;
    return v;
}

int main(int argc, char **argv)
{
    int pid = argc > 1 ? number(argv[1]) : 0;
    int seconds = argc > 2 ? number(argv[2]) : 0;
    if (pid < 0 || seconds < 0) {
        fprintf(stderr, "collector [pid|0] [seconds|0] [cpu memory io network syscall]\n");
        return 2;
    }
    EACH(m) m->enabled = argc <= 3;
    for (int i = 3; i < argc; i++) {
        bool found = false;
        EACH(m) if (!strcmp(m->name, argv[i])) found = m->enabled = true;
        if (!found) { fprintf(stderr, "Unknown module: %s\n", argv[i]); return 2; }
    }
    struct pollfd watch = { .fd = -1, .events = POLLIN };
    if (pid && (watch.fd = syscall(SYS_pidfd_open, pid, 0)) < 0) {
        perror("pidfd_open");
        return 2;
    }
    cpus = libbpf_num_possible_cpus();
    if (cpus <= 0 || !(values = calloc(cpus, sizeof(*values)))) return 2;
    if (!(last_cpu = calloc(cpus, sizeof(*last_cpu)))) return 2;
    signal(SIGINT, stop);
    signal(SIGTERM, stop);
    setvbuf(stdout, NULL, _IOLBF, 0);
    int active = 0;
    EACH(m) {
        if (!m->enabled) continue;
        bool syscalls = !strcmp(m->name, "syscall");
        if (syscalls && prepare_calls(cpus)) continue;
        int rc = attach(m, pid, syscalls && pid);
        if (rc && syscalls && pid) {
            detach(m);
            fprintf(stderr, "Retrying syscall without nested kernel timing\n");
            rc = attach(m, pid, false);
        }
        if (rc) {
            fprintf(stderr, "%s unavailable: %s\n", m->name, strerror(errno));
            detach(m);
        } else active++;
    }
    printf("{\"event\":\"status\",\"pid\":%d,\"btf\":%s", pid,
        access("/sys/kernel/btf/vmlinux", R_OK) ? "false" : "true");
    EACH(m) printf(",\"%s\":\"%s\"", m->name, !m->enabled ? "disabled" :
        m->obj ? "active" : "unavailable");
    printf(",\"kernelPaths\":%s}\n", kernel_paths ? "true" : "false");
    long long last = millis();
    int result = active ? 0 : 1;
    for (long long n = 0; active && !done && (!seconds || n <= seconds); n++) {
        if (n) {
            int timeout;
            while (!done && (timeout = last + 1000 - millis()) > 0) {
                int rc = ring ? ring_buffer__poll(ring, timeout) : poll(NULL, 0, timeout);
                if (rc < 0 && errno != EINTR) { result = 1; done = 1; }
            }
        }
        if (done) break;
        if (pid && poll(&watch, 1, 0) != 0) { puts("{\"event\":\"target_exit\"}"); break; }
        long long now = millis();
        printf("{\"event\":\"%s\",\"monoMs\":%lld,\"intervalMs\":%lld,\"omitted\":%u",
            n ? "sample" : "baseline", now, now - last, omitted);
        EACH(m) {
            printf(",\"%s\":", m->name);
            if (m->obj) sample(m, pid); else printf("null");
        }
        puts("}");
        last = now;
        details = omitted = 0;
    }
    ring_buffer__free(ring);
    EACH(m) detach(m);
    free(values);
    free(last_cpu);
    release_calls();
    if (pid) close(watch.fd);
    return result;
}
