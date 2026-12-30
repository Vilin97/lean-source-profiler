/* Linux whole-pool collector. The signal handler records only PCs. Symbol
 * resolution and aggregation run in the parent, outside the measured process. */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/perf_event.h>
#include <link.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/syscall.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>
#include <stdatomic.h>

#ifdef __aarch64__
#include <pthread.h>
#include <ucontext.h>
enum { DEPTH = 2048 };
#else
#define UNW_LOCAL_ONLY
#include <libunwind.h>
enum { DEPTH = 512 };
#endif
enum { PERIOD_US = 10000 };
/* A counting run samples once per this many instructions, about 15 ms of work. */
enum { PERIOD_INSTRUCTIONS = 50000000 };
static int fd;
static _Atomic unsigned phase, active, broken;
static uintptr_t base, end;
static uint64_t cpu[4];

/* Counting runs (LSP_WORK_COUNT=1). `total` counts the user-space instructions
 * of every thread; `paused` is what the sampler itself spent, to be taken off. */
static int counting, total = -1;
static _Atomic uint64_t paused;
static uint64_t instructions[4];
static uint64_t (*heartbeats)(void);
static __thread uint64_t last_heartbeats __attribute__((tls_model("initial-exec")));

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

static int add(uint32_t *record, int count, uintptr_t pc) {
    if (base < pc && pc < end) record[count++] = (uint32_t)(pc - base);
    return count;
}

#ifdef __aarch64__
/* Lean is compiled with frame pointers on this processor, so the stack is a
 * list: each frame starts with the address of its caller's frame and its return
 * address. libunwind hung or crashed here when it was interrupted at a bad moment. */
extern void *__libc_stack_end;
static uintptr_t plain(uintptr_t address) {
    /* Pointer authentication keeps a signature above the 48 address bits. */
    return address & ((UINT64_C(1) << 48) - 1);
}

static int walk(void *context, uint32_t *record, int *frames) {
    const mcontext_t *machine = &((const ucontext_t *)context)->uc_mcontext;
    uintptr_t low = machine->sp, frame = machine->regs[29], self = (uintptr_t)pthread_self();
    /* A thread's descriptor lies above its stack. The first thread's lies below. */
    uintptr_t top = low < self ? self : (uintptr_t)__libc_stack_end;
    int count = add(record, 1, machine->pc);
    /* A function without a frame of its own has its caller only here. In others
     * this is an address in the function itself, or its caller once more. */
    uintptr_t link = plain(machine->regs[30]);
    count = add(record, count, link - 1);
    for (*frames = 2; *frames < DEPTH; ++*frames) {
        if (frame < low || frame % 16 || frame + 16 > top) break;
        const uintptr_t *entry = (const uintptr_t *)frame;
        if (*frames > 2 || plain(entry[1]) != link) count = add(record, count, plain(entry[1]) - 1);
        low = frame + 16;
        frame = entry[0];
    }
    return count;
}
#else
/* Start directly at the interrupted instruction. unw_backtrace's fast
 * path can allocate a per-thread trace cache on its first signal, even
 * when the thread was interrupted in the allocator itself. */
static int walk(void *context, uint32_t *record, int *frames) {
    unw_cursor_t cursor;
    int count = 1;
    if (unw_init_local2(&cursor, context, UNW_INIT_SIGNAL_FRAME) >= 0) {
        do {
            unw_word_t pc;
            if (unw_get_reg(&cursor, UNW_REG_IP, &pc) < 0) break;
            count = add(record, count, pc - (*frames != 0));
            ++*frames;
        } while (*frames < DEPTH && unw_step(&cursor) > 0);
    }
    return count;
}
#endif

static int collect(void *context, uint32_t *record, unsigned stage) {
    int frames = 0, count = walk(context, record, &frames);
    for (int lo = 1, hi = count - 1; lo < hi; ++lo, --hi) {
        uint32_t temp = record[lo];
        record[lo] = record[hi];
        record[hi] = temp;
    }
    record[0] = stage | (frames == DEPTH ? 4 : 0) | ((uint32_t)count << 8);
    return count;
}

static uint64_t counted(void) {
    uint64_t value = 0;
    if (total >= 0 && read(total, &value, sizeof(value)) != sizeof(value)) broken = 1;
    return value;
}

/* User-space instructions of the process so far, without the sampler's own. */
uint64_t work_instructions(void) { return counted() - paused; }

static void sample(int sig, siginfo_t *info, void *context) {
    (void)info;
    (void)sig;
    int saved = errno;
    active++;
    uint64_t entered = counted();
    unsigned stage = phase;
    if (stage < 3) {
        uint32_t record[DEPTH + 2];
        int count = collect(context, record, stage);
        if (counting) {
            /* Heartbeats of this thread since its last sample. Lean can set the
             * counter back, so a decrease counts as none. */
            uint64_t now = heartbeats(), passed = now > last_heartbeats ? now - last_heartbeats : 0;
            last_heartbeats = now;
            record[count++] = passed < UINT32_MAX ? (uint32_t)passed : UINT32_MAX;
            record[0] += 1u << 8;
        }
        size_t bytes = count * sizeof(uint32_t);
        if (write(fd, record, bytes) != (ssize_t)bytes) broken = 1;
    }
    if (counting) paused += counted() - entered;
    active--;
    errno = saved;
}

static int counter(uint64_t period) {
    struct perf_event_attr event = {.type = PERF_TYPE_HARDWARE, .size = sizeof(event),
        .config = PERF_COUNT_HW_INSTRUCTIONS, .exclude_kernel = 1, .exclude_hv = 1, .inherit = 1};
    if (period) {
        /* Each thread interrupts itself, at the instruction that ends its period. */
        event.sample_period = period;
        event.sigtrap = event.inherit_thread = event.remove_on_exec = 1;
    }
    return (int)syscall(SYS_perf_event_open, &event, 0, -1, -1, PERF_FLAG_FD_CLOEXEC);
}

/* Without a hardware counter (most x86 cloud machines) the run still counts
 * heartbeats; its samples then follow CPU time and its instructions are zero. */
static int count_instructions(struct sigaction *action) {
    heartbeats = (uint64_t (*)(void))dlsym(RTLD_DEFAULT, "_ZN4lean18get_num_heartbeatsEv");
    if (!heartbeats) { fprintf(stderr, "Lean's heartbeat counter is missing.\n"); exit(1); }
    total = counter(0);
    if (total < 0) return 0;
    check(!sigaction(SIGTRAP, action, NULL));
    check(counter(PERIOD_INSTRUCTIONS) >= 0);
    return 1;
}

void work_phase(uint32_t next) {
    if (next == 0) {
        check(dl_iterate_phdr(find_lean, NULL) && end > base && end - base < UINT32_MAX);
        fd = open(getenv("LSP_WORK_OUTPUT"), O_WRONLY|O_CREAT|O_EXCL|O_CLOEXEC, 0600);
        check(fd >= 0);
#ifndef __aarch64__
        unw_context_t context;
        unw_cursor_t cursor;
        check(unw_getcontext(&context) == 0 && unw_init_local(&cursor, &context) == 0);
        check(unw_step(&cursor) >= 0);
#endif
        struct sigaction action = {.sa_sigaction = sample, .sa_flags = SA_RESTART | SA_SIGINFO};
        sigemptyset(&action.sa_mask);
        const char *count = getenv("LSP_WORK_COUNT");
        counting = count && !strcmp(count, "1");
        if (!counting || !count_instructions(&action)) {
            check(!sigaction(SIGPROF, &action, NULL));
            struct itimerval timer = {{0, PERIOD_US}, {0, PERIOD_US}};
            check(!setitimer(ITIMER_PROF, &timer, NULL));
        }
    }
    struct timespec ts;
    check(next <= 3 && !clock_gettime(CLOCK_PROCESS_CPUTIME_ID, &ts));
    cpu[next] = (uint64_t)ts.tv_sec * 1000000000 + ts.tv_nsec;
    instructions[next] = work_instructions();
    phase = next;
    if (next != 3) return;
    struct itimerval off = {0};
    check(!setitimer(ITIMER_PROF, &off, NULL));
    while (active) usleep(100);
    check(!broken && (!counting || write(fd, instructions, sizeof(instructions)) == sizeof(instructions)));
    check(write(fd, cpu, sizeof(cpu)) == sizeof(cpu) && !close(fd));
}
