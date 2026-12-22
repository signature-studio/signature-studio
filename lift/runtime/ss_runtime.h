/* Runtime support for fe-lift output. Identity memory map, eager status flags. */
#ifndef SS_RUNTIME_H
#define SS_RUNTIME_H

#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/* The target is decided here and nowhere else (decision 0243): the wasm build (emscripten) keeps the guest register file R, the flags FL and the XMM file X in the thread-local block
 * ss_ctx (ss_lowregs.h, ss_ctx_tls.c); the generated C tests these two names, so they are defined here, before anything is included. A native build has the arrays R, FL, X. */
#ifdef __EMSCRIPTEN__
#define SS_LOWREGS 1
#define SS_LOWREGS_X 1
#endif

/* Plugin boundary (ss_realmod.c, ss_plugin_call; Issue #2515): a stop inside a plugin call returns to that call instead of ending the run (an exit request, ss_stop_process_end, does not). Weak: a link without ss_realmod.c has no guard, so a stop aborts as before. Declared for every target (the wasm build too). */
void ss_plugin_guard_fault(const char *api) __attribute__((weak));

/* The end of every stop (Issue #2515): ss_plugin_guard_fault returns only when no plugin call is running, and then the run aborts as before. Defined before ss_ai.h and
 * ss_flags.h, so that the flag and FP helpers (ss_flags.h, ss_sse.h, ss_mxcsr_flags.h, ss_vex.h) and the libc-only runtime files can stop through it too. */
static __attribute__((noreturn, cold, noinline, unused)) void ss_fatal_stop(const char *api) {
    if (ss_plugin_guard_fault) ss_plugin_guard_fault(api);
    abort();
}

#include "ss_ai.h"
#include "ss_flags.h"

/* Per-worker OS thread identity (1 on dedicated OS Web Worker pthreads, 0 on cooperative worker 0). */
_Thread_local int ss_is_os_worker __attribute__((weak)) = 0;

#ifdef SS_LOWREGS
#include "ss_lowregs.h"
static inline void *ss_xmm_state_ptr(void) { return ss_ctx + SS_CTX_X; }
#else
struct ss_landing;
extern uint64_t R[16];
extern void *ss_xmm_native_ptr(void) __attribute__((weak));
static inline void *ss_xmm_state_ptr(void) { return ss_xmm_native_ptr ? ss_xmm_native_ptr() : NULL; }
__attribute__((weak)) uint32_t ss_mxcsr_native = 0x1F80;
__attribute__((weak)) uint64_t ss_progress_count_native = 0;
__attribute__((weak)) uint64_t ss_progress_limit_native = UINT64_MAX;
__attribute__((weak)) struct ss_landing *ss_landing_top_native = 0;
__attribute__((weak)) uint8_t *ss_teb_cur_native = 0;
__attribute__((weak)) uint64_t *ss_tls_cur_native = 0;
__attribute__((weak)) uint32_t ss_cur_tid_native = 0;
#define ss_mxcsr          ss_mxcsr_native
#define ss_progress_count ss_progress_count_native
#define ss_progress_limit ss_progress_limit_native
#define ss_landing_top    ss_landing_top_native
#define ss_teb_cur        ss_teb_cur_native
#define ss_tls_cur        ss_tls_cur_native
#define ss_cur_tid        ss_cur_tid_native
#endif

/* Guest addresses are 64-bit values used as host addresses (identity map). On wasm32 (emscripten) a host address
 * is 32 bits, so (uintptr_t)a would silently drop bits 63:32 and a wild guest pointer would alias another address
 * (docs/decisions/0045-wasm-port.md). The wasm build therefore stops on an address above 4 GiB, the counterpart of
 * the SIGSEGV a native run gets. SS_WASM32 is set by emscripten; SS_CHECK_HI32 may also be set by hand (a native
 * non-PIE program whose data lies below 4 GiB, as the tests do).
 */
#if defined(__EMSCRIPTEN__) && !defined(SS_WASM32)
#define SS_WASM32 1
#endif
#if defined(SS_WASM32) && !defined(SS_CHECK_HI32)
#define SS_CHECK_HI32 1
#endif

/* Guest NULL-page fault (< 0x10000): dispatches Windows STATUS_ACCESS_VIOLATION (0xC0000005)
 * through SEH when ss_seh.c is linked and a valid SEH frame is active; falls back to abort(). */
void ss_seh_raise_av(uint64_t a, unsigned n, int store) __attribute__((weak, noreturn, cold));

#if defined(SS_CHECK_HI32)
/* bits 63:32 of a guest address are not zero. Never returns (ss_host.c). */
void ss_addr_fault(uint64_t a, unsigned n, int store) __attribute__((noreturn, cold));

static __attribute__((noreturn, cold, noinline, unused)) void ss_null_fault(uint64_t a, unsigned n, int store) {
    if (ss_seh_raise_av) ss_seh_raise_av(a, n, store);
    fprintf(stderr, "fle: guest NULL-page access violation at %#llx (%u-byte %s) [ss_null_av]\n",
            (unsigned long long)a, n, store ? "store" : "load");
    ss_fatal_stop("ss_null_fault");
}
#endif

#if defined(SS_CHECK_HI32)
/* Single-branch range guard: rejects both the 64 KiB Windows NULL guard region (< 0x10000, preventing silent
 * reads of Emscripten offset-0 "emsc" bytes into guest state/pixels) and addresses >= 4 GiB. */
static inline SS_AI uintptr_t ss_addr(uint64_t a, unsigned n, int store) {
    if (__builtin_expect((a - UINT64_C(0x10000)) >= UINT64_C(0xFFFF0000), 0)) {
        if (a < UINT64_C(0x10000)) ss_null_fault(a, n, store);
        ss_addr_fault(a, n, store);
    }
    return (uintptr_t)a;
}
/* A guest pointer argument that the API may legally receive as NULL (checked after the conversion): NULL is
 * passed through, anything else goes through ss_addr. */
static inline SS_AI uintptr_t ss_addr_opt(uint64_t a, unsigned n, int store) {
    return a ? ss_addr(a, n, store) : (uintptr_t)0;
}
#else
/* native: exactly the original conversion, no call */
#define ss_addr(a, n, store) ((uintptr_t)(a))
#define ss_addr_opt(a, n, store) ((uintptr_t)(a))
#endif

/* ss_ld / ss_st: the little-endian n bytes at the guest address in the low bytes of a uint64_t (the rest 0) / the low n bytes of v stored. A memcpy with a run-time n is a call (a wasm
 * memory.copy) when n is not a constant at the point of use (a call that is not inlined, 4.4-5.0 ns against 0.9-1.5 ns in node 24, decision 0234); the switch makes every n in 1, 2, 4, 8 a
 * constant-size access, which is what a constant n already folded to. Any other n (3, 5, 6, 7, ...) is the memcpy of before. The address check (ss_addr) is made once, first, with the same
 * arguments as before. */
static inline SS_AI uint64_t ss_ld(uint64_t a, unsigned n) {
    const void *p = (const void *)ss_addr(a, n, 0);
    switch (n) {
    case 1: { uint8_t x; memcpy(&x, p, 1); return x; }
    case 2: { uint16_t x; memcpy(&x, p, 2); return x; }
    case 4: { uint32_t x; memcpy(&x, p, 4); return x; }
    case 8: { uint64_t x; memcpy(&x, p, 8); return x; }
    default: { uint64_t v = 0; memcpy(&v, p, n); return v; }
    }
}

static inline SS_AI void ss_st(uint64_t a, unsigned n, uint64_t v) {
    void *p = (void *)ss_addr(a, n, 1);
    switch (n) {
    case 1: { uint8_t x = (uint8_t)v; memcpy(p, &x, 1); break; }
    case 2: { uint16_t x = (uint16_t)v; memcpy(p, &x, 2); break; }
    case 4: { uint32_t x = (uint32_t)v; memcpy(p, &x, 4); break; }
    case 8: memcpy(p, &v, 8); break;
    default: memcpy(p, &v, n); break;
    }
}

/* Instruction outside the minimal set. Stop instead of skipping it. */
static __attribute__((noreturn, cold, noinline, unused)) void ss_unsupported_fail(uint64_t va) {
    fprintf(stderr, "fle: unsupported instruction at %#llx\n", (unsigned long long)va);
    ss_fatal_stop("ss_unsupported_fail");
}

static inline SS_AI void ss_unsupported(uint64_t va) {
    ss_unsupported_fail(va);
}

/* A call or jump through an IAT slot that no row of the import table answers (Issue #1538): the stop
 * names the import, "dll!name" (the DLL name in lower case, as the import table gives it). */
static inline SS_AI void ss_import_stop(const char *dll_name) {
    fprintf(stderr, "fle: import %s is not modeled\n", dll_name);
    ss_fatal_stop("ss_import_stop");
}

#include "ss_rmw.h"   /* mt4 stage A: ss_cas, ss_xchg, ss_xadd, ss_cmpxchg16b: the guest's atomic read-modify-write instructions (they use ss_addr, ss_ld and ss_st above) */

#endif
