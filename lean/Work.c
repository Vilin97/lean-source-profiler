/* Linux whole-pool collector. The signal handler records only PCs. Symbol
 * resolution and aggregation run in the parent, outside the measured process. */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <link.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>
#include <stdatomic.h>

extern int unw_backtrace(void **, int);
enum { DEPTH = 512, PERIOD_US = 10000 };
static int fd;
static _Atomic unsigned phase, active, broken;
static uintptr_t base, end;
static uint64_t cpu[4];

static void check(int ok) {
    if (!ok) { perror("Lean CPU sampler"); exit(1); }
}

static int find_lean(struct dl_phdr_info *info, size_t size, void *data) {
    (void)size; (void)data;
    const char *name = strrchr(info->dlpi_name, '/');
    if (strcmp(name ? name + 1 : info->dlpi_name, "libleanshared.so")) return 0;
    base = info->dlpi_addr;
    for (int i = 0; i < info->dlpi_phnum; i++) {
        const ElfW(Phdr) *p = info->dlpi_phdr + i;
        if (p->p_type == PT_LOAD && (p->p_flags & PF_X)) end = base + p->p_vaddr + p->p_memsz;
    }
    return 1;
}

static void sample(int sig) {
    (void)sig;
    int saved = errno;
    active++;
    unsigned stage = phase;
    if (stage < 3) {
        void *pcs[DEPTH];
        uint32_t record[DEPTH + 1];
        int n = unw_backtrace(pcs, DEPTH);
        record[0] = stage | (n == DEPTH ? 4 : 0);
        int count = 1;
        for (int i = n - 1; i >= 0; --i) {
            uintptr_t pc = (uintptr_t)pcs[i];
            if (base < pc && pc < end) record[count++] = (uint32_t)(pc - base - 1);
        }
        record[0] |= (uint32_t)count << 8;
        size_t bytes = count * sizeof(uint32_t);
        if (write(fd, record, bytes) != (ssize_t)bytes) broken = 1;
    }
    active--;
    errno = saved;
}

void work_phase(uint32_t next) {
    if (next == 0) {
        check(dl_iterate_phdr(find_lean, NULL) && end > base && end - base < UINT32_MAX);
        fd = open(getenv("LSP_WORK_OUTPUT"), O_WRONLY|O_CREAT|O_EXCL|O_CLOEXEC, 0600);
        check(fd >= 0);
        void *warm[8];
        check(unw_backtrace(warm, 8) > 0);
        struct sigaction action = {.sa_handler = sample, .sa_flags = SA_RESTART};
        sigemptyset(&action.sa_mask);
        check(!sigaction(SIGPROF, &action, NULL));
        struct itimerval timer = {{0, PERIOD_US}, {0, PERIOD_US}};
        check(!setitimer(ITIMER_PROF, &timer, NULL));
    }
    struct timespec ts;
    check(next <= 3 && !clock_gettime(CLOCK_PROCESS_CPUTIME_ID, &ts));
    cpu[next] = (uint64_t)ts.tv_sec * 1000000000 + ts.tv_nsec;
    phase = next;
    if (next != 3) return;
    struct itimerval off = {0};
    check(!setitimer(ITIMER_PROF, &off, NULL));
    while (active) usleep(100);
    check(!broken && write(fd, cpu, sizeof(cpu)) == sizeof(cpu) && !close(fd));
}
