#define _DARWIN_C_SOURCE 1
#include <errno.h>
#include <inttypes.h>
#include <libproc.h>
#include <mach/mach_time.h>
#include <stdio.h>
#include <stdlib.h>
#include <stdint.h>
#include <string.h>
#include <sys/resource.h>
#include <time.h>
#include <unistd.h>

typedef struct {
    pid_t pid;
    char role[64];
    uint64_t start;
    int ended;
} Owner;
static Owner ownership[32];
static size_t known = 0;
// The driver appends verified WebKit PIDs to this file. Never follow a reused PID.
static void load_owners(FILE *list) {
    clearerr(list);
    int pid;
    char role[64];
    while (fscanf(list, "%d %63s", &pid, role) == 2) {
        if (pid <= 1 || known >= 32)
            exit(3);
        for (size_t j = 0; j < known; j++)
            if (ownership[j].pid == pid)
                exit(4);
        Owner *o = &ownership[known++];
        o->pid = pid;
        strcpy(o->role, role);
    }
}
static uint64_t ts_ns(clockid_t clock) {
    struct timespec t = {0};
    if (clock_gettime(clock, &t) != 0)
        exit(5);
    return t.tv_sec * UINT64_C(1000000000) + t.tv_nsec;
}
int main(int argc, char **argv) {
    if (argc != 3)
        return 2;
    FILE *list = fopen(argv[1], "r");
    if (!list)
        return 2;
    load_owners(list);
    if (known == 0 || strcmp(ownership[0].role, "main"))
        return 2;
    int duration = atoi(argv[2]);
    if (duration < 1 || duration > 86400)
        return 2;
    mach_timebase_info_data_t tb;
    if (mach_timebase_info(&tb) != KERN_SUCCESS)
        return 2;
    const double ns_per_tick = (double)tb.numer / tb.denom;
    setlinebuf(stdout);
    fprintf(stderr, "timebase %u/%u ns/tick\n", tb.numer, tb.denom);
    puts("sample,unix_ns,elapsed,wall_elapsed,pid,role,start,user_ticks,system_ticks,cpu_sec,rss,"
         "footprint,energy_nj,pkg,interrupt,read,write,logical,cycles,instructions");
    // Fixed deadlines avoid accumulating the sampling work as clock drift.
    uint64_t zero = mach_absolute_time(), wall0 = ts_ns(CLOCK_MONOTONIC_RAW);
    for (int n = 0; n <= duration; n++) {
        uint64_t target = zero + (uint64_t)n * 1000000000 * tb.denom / tb.numer;
        while (mach_absolute_time() < target)
            mach_wait_until(target);
        uint64_t now = mach_absolute_time();
        const double elapsed = (now - zero) * ns_per_tick / 1e9;
        const double wall_elapsed = (ts_ns(CLOCK_MONOTONIC_RAW) - wall0) / 1e9;
        const uint64_t unix_ns = ts_ns(CLOCK_REALTIME);
        load_owners(list);
        for (size_t i = 0; i < known; i++) {
            Owner *o = &ownership[i];
            if (o->ended)
                continue;
            struct rusage_info_v6 r = {0};
            int ret = proc_pid_rusage(o->pid, RUSAGE_INFO_V6, (rusage_info_t *)&r);
            int error = ret ? errno : 0;
            if (ret != 0 || (o->start && o->start != r.ri_proc_start_abstime)) {
                fprintf(stderr, "gone %d %d %s %d %s\n", n, o->pid, o->role, error,
                        ret ? strerror(error) : "pid reused");
                if (!i || !o->start || (ret && error != ESRCH))
                    return 6;
                o->ended = 1;
                continue;
            }
            o->start = r.ri_proc_start_abstime;
            double cpu = (r.ri_user_time + r.ri_system_time) * ns_per_tick / 1e9;
            printf("%d,%" PRIu64 ",%.9f,%.9f,%d,%s,%" PRIu64 ",%" PRIu64 ",%" PRIu64 ",%.9f", n, unix_ns,
                   elapsed, wall_elapsed, o->pid, o->role, o->start, r.ri_user_time, r.ri_system_time,
                   cpu);
            const uint64_t counters[] = {
                r.ri_resident_size,       r.ri_phys_footprint,  r.ri_energy_nj,
                r.ri_pkg_idle_wkups,      r.ri_interrupt_wkups, r.ri_diskio_bytesread,
                r.ri_diskio_byteswritten, r.ri_logical_writes,  r.ri_cycles,
                r.ri_instructions};
            for (size_t k = 0; k < sizeof(counters) / sizeof(counters[0]); k++) {
                printf(",%" PRIu64, counters[k]);
            }
            putchar('\n');
        }
    }
    fclose(list);
    return 0;
}
