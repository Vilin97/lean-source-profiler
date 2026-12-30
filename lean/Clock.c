/* Independent raw elapsed clock for calibrating Lean's monotonic trace timestamps.
 * No Lean runtime symbol or installed toolchain is replaced. */
#include <lean/lean.h>
#if defined(__linux__) && __SIZEOF_LONG__ == 8
/* leanc's bundled Linux sysroot supplies lean.h but not POSIX headers. Linux's
 * 64-bit clock_gettime ABI and clock IDs are shared by x86_64 and aarch64. */
struct lsp_timespec { long tv_sec; long tv_nsec; };
extern int clock_gettime(int clock, struct lsp_timespec *now);

LEAN_EXPORT lean_obj_res lsp_raw_nanos_now(lean_obj_arg world) {
    (void)world;
    struct lsp_timespec now;
    if (clock_gettime(4 /* CLOCK_MONOTONIC_RAW */, &now) != 0)
        lean_internal_panic("CLOCK_MONOTONIC_RAW is unavailable");
    uint64_t nanos = (uint64_t)now.tv_sec * UINT64_C(1000000000) + (uint64_t)now.tv_nsec;
    /* BaseIO's impossible error alternative is erased; its extern returns Nat directly. */
    return lean_uint64_to_nat(nanos);
}
#else
/* The native driver still links on other hosts; it advertises Lean's clock there. */
extern lean_obj_res lean_io_mono_nanos_now(lean_obj_arg world);
LEAN_EXPORT lean_obj_res lsp_raw_nanos_now(lean_obj_arg world) {
    return lean_io_mono_nanos_now(world);
}
#endif

static uint64_t (*lsp_instructions)(void);

/* Only the whole-pool Linux collector supplies this optional sampler. Keep POSIX
 * headers and libunwind out of the portable driver and leanc's sysroot. */
LEAN_EXPORT lean_obj_res lsp_phase(uint32_t phase, lean_obj_arg world) {
    (void)world;
#if defined(__linux__) && __SIZEOF_LONG__ == 8
    extern char *getenv(const char *);
    extern void *dlopen(const char *, int);
    extern void *dlsym(void *, const char *);
    static void (*mark)(uint32_t);
    if (!phase) {
        const char *library = getenv("LSP_WORK_LIBRARY");
        if (library && *library) {
            void *handle = dlopen(library, 2);
            if (!handle || !(mark = dlsym(handle, "work_phase")))
                lean_internal_panic("Cannot load the work sampler");
            lsp_instructions = dlsym(handle, "work_instructions");
        }
    }
    if (mark) mark(phase);
#endif
    return lean_box(0);
}

/* Instructions so far in a counting run; zero without the sampler or a hardware counter. */
LEAN_EXPORT lean_obj_res lsp_instructions_now(lean_obj_arg world) {
    (void)world;
    return lean_uint64_to_nat(lsp_instructions ? lsp_instructions() : 0);
}
