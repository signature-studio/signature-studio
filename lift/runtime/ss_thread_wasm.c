/* Thread switching by JSPI: the C side (docs/decisions/0124-wasm-thread-switching.md, PROVISIONAL; see ss_thread_wasm.h). The scheduling decision is made in ss_thread.c before
 * anything here is called; this file only moves the processor: it saves the shadow stack pointer, asks the JS scheduler (harness/web/threads/ss_thread_lib.js) to run thread `to`, and
 * the import suspends the calling JSPI stack. Nothing here reads the host: no clock, no real thread. Empty on native (the file is part of the glob ss_*.c of the build scripts). */
#ifdef __EMSCRIPTEN__
#include <emscripten.h>
#include <emscripten/stack.h>
#include <inttypes.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_thread.h"
#include "ss_thread_wasm.h"
#include "ss_callback.h"
#include "ss_direct.h"

/* The JS library (harness/web/threads/ss_thread_lib.js). `ss_wasm_thread_switch` is an async import (WebAssembly.Suspending under -sJSPI): it returns when another thread has
 * switched back to `from`. `ss_wasm_thread_exit` throws a JS exception that ends the calling JSPI stack and hands over to `to`; it never returns. */
void ss_wasm_thread_init(void);
void ss_wasm_thread_switch(unsigned from, unsigned to, uintptr_t sp_now, uintptr_t sp_new);
void ss_wasm_thread_exit(unsigned to, uintptr_t sp_new) __attribute__((noreturn));
/* decision 0196: the table place `idx` is given to a new thread (a finished thread's place is used again once the table is full): the JS scheduler forgets that a thread was started there. */
void ss_wasm_thread_slot_new(unsigned idx);
/* Dedicated OS Web Worker pthread host imports (wasm-runtime.ts / pthread-worker.ts). */
int ss_wasm_os_thread_spawn(unsigned idx, uint32_t cstack_top, uint32_t tls_ptr, uint32_t pthread_ptr, uint32_t done_futex_ptr);
void ss_wasm_os_wake_main(void);
int ss_js_xmod_sync(void);
/* Non-suspending check: 1 while a plugin loaded on another worker has not been synchronized here yet. ss_js_xmod_wait is called only in that case. */
int ss_js_xmod_pending(void);
int ss_js_xmod_wait(void);
/* The cooperative Worker must dispatch pthread OPFS calls even while waiting on a guest lock or join. */
int ss_js_coop_futex_wait(uint32_t *addr, uint32_t expected, int64_t timeout_ns);

/* The contended wait of an internal lock (ss_spin_lock, ss_futex.h): a synchronous hardware wait that never suspends the JSPI stack, on the cooperative Worker too. Boundary:
 * an internal lock is held only for a short table access and never across a guest wait or an event-loop wait of Worker #1, so the wait here ends when the holder
 * releases it. A guest wait is ss_futex_wait32 below, and it is the only wait that may suspend the cooperative Worker. */
int ss_futex_wait32_sync(uint32_t *addr, uint32_t expected, int64_t timeout_ns)
{
    return __builtin_wasm_memory_atomic_wait32((int *)addr, (int)expected, timeout_ns);
}

/* Issue #3202: 1 while the page calls an engine export directly (jspi.ts directEntry, outside WebAssembly.promising). That call cannot suspend the stack, so a guest
 * wait made in it blocks synchronously too. A plain import: calling it never suspends. */
int ss_js_direct_entry(void);

int ss_direct_host_entry(void)
{
    return ss_js_direct_entry();
}

/* A guest wait (the futex of a Windows wait, of a critical section or of a join). The cooperative Worker suspends its JSPI stack here, because it must still dispatch
 * the OPFS calls of pthreads while the guest waits (ss_js_coop_futex_wait); an OS worker blocks in the hardware wait, and so does a direct host entry (ss_direct.h). */
int ss_futex_wait32(uint32_t *addr, uint32_t expected, int64_t timeout_ns)
{
    static unsigned direct_timeouts;
    int r;

    if (!ss_is_os_worker && !ss_direct_host_entry()) return ss_js_coop_futex_wait(addr, expected, timeout_ns);
    r = ss_futex_wait32_sync(addr, expected, timeout_ns);
    if (ss_direct_host_entry() && ss_direct_wait_expired(&direct_timeouts, r))
        ss_stop("ss_futex_wait32", "a guest wait of a direct host entry (the page's call of an engine export) timed out again and again: the thread it waits for cannot run during the entry");
    return r;
}

int ss_futex_notify(uint32_t *addr, uint32_t count)
{
    return (int)__builtin_wasm_memory_atomic_notify((int *)addr, count);
}

void ss_os_wake_main(void)
{
    ss_wasm_os_wake_main();
}

int ss_xmod_sync(void)
{
    /* Issue #3202: a direct host entry cannot wait for the plugin (ss_js_xmod_wait suspends); the modules still missing are compiled by the sync below, as without JSPI */
    if (ss_js_xmod_pending() && !ss_direct_host_entry()) {
        ss_thread_js_enter();
        ss_js_xmod_wait();
        ss_thread_js_leave();
    }
    return ss_js_xmod_sync();
}

#define CANARY UINT64_C(0x7468726561645F73) /* "thread_s" */
#define CANARY_BYTES 32u

static uint8_t *region[SS_THREAD_MAX];   /* aligned start of the region of thread idx */
static size_t region_bytes[SS_THREAD_MAX]; /* its size: SS_THREAD_WASM_CSTACK_BYTES, or SS_THREAD_WASM_OS_CSTACK_BYTES once the thread has a dedicated OS worker */
static void *raw_ptr[SS_THREAD_MAX];     /* what malloc returned (for free) */
static void *os_tls_raw[SS_THREAD_MAX];
static void *os_pthread_raw[SS_THREAD_MAX];
static size_t hiwater[SS_THREAD_MAX];    /* the most bytes of the region any past or present user of the slot has used (measured at the end of the thread) */
#define FILL 0xA5u
/* SS_THREAD_WASM_HIWATER (a measurement build): the region is filled at creation so that the end of the thread can tell how deep it went. Off by default: the fill touches the whole region. */
static int js_ready;

static uintptr_t top_of(unsigned idx)
{
    return ((uintptr_t)region[idx] + region_bytes[idx]) & ~(uintptr_t)15;
}

static void check_region(unsigned idx, uintptr_t sp_now, const char *what)
{
    uint64_t c;
    char why[200];

    if (idx == 0 || !region[idx]) return;
    memcpy(&c, region[idx], 8);
    if (c != CANARY) {
        snprintf(why, sizeof why, "the canary at the low end of the shadow stack of thread %u was overwritten (%s): the C frames of the thread are deeper than %u bytes", idx, what,
                 (unsigned)region_bytes[idx]);
        ss_stop("scheduler", why);
    }
    if (sp_now && (sp_now < (uintptr_t)region[idx] + CANARY_BYTES || sp_now > top_of(idx))) {
        snprintf(why, sizeof why, "the shadow stack pointer of thread %u (%#" PRIxPTR ") is outside its region [%#" PRIxPTR ", %#" PRIxPTR "] (%s)", idx, sp_now, (uintptr_t)region[idx], top_of(idx), what);
        ss_stop("scheduler", why);
    }
}

int ss_thread_wasm_stack_alloc(unsigned idx)
{
    uint8_t *p;

    if (!js_ready) {
        ss_wasm_thread_init();
        js_ready = 1;
    }
    p = (uint8_t *)malloc(SS_THREAD_WASM_CSTACK_BYTES + 16u);
    if (!p) return 0;
    ss_wasm_thread_slot_new(idx);
    raw_ptr[idx] = p;
    p = (uint8_t *)(((uintptr_t)p + 15) & ~(uintptr_t)15);
    region[idx] = p;
    region_bytes[idx] = SS_THREAD_WASM_CSTACK_BYTES;
    {
        uint64_t c = CANARY;
        unsigned i;

        for (i = 0; i < CANARY_BYTES; i += 8) memcpy(p + i, &c, 8);
    }
    return 1;
}

void ss_thread_wasm_stack_free(unsigned idx)
{
    if (idx == 0 || !region[idx]) return;
    check_region(idx, 0, "at the end of the thread");
    free(raw_ptr[idx]);
    raw_ptr[idx] = NULL;
    region[idx] = NULL;
    region_bytes[idx] = 0;
}

/* ss_seh.c's probe of a guest address outside the images (its stop record reads a Delphi object's class): the linear memory holds the address's 8 bytes. */
int ss_guest_readable(uint64_t a)
{
    return a + 8 <= (uint64_t)__builtin_wasm_memory_size(0) * 65536u;
}

size_t ss_cstack_left(void)
{
    uintptr_t sp = (uintptr_t)emscripten_stack_get_current();
    unsigned idx = ss_thread_current ? ss_thread_current() : 0u;

    if (idx == 0 || idx >= SS_THREAD_MAX || !region[idx]) return (size_t)emscripten_stack_get_free();
    return sp > (uintptr_t)region[idx] + CANARY_BYTES ? (size_t)(sp - ((uintptr_t)region[idx] + CANARY_BYTES)) : 0u;
}

size_t ss_thread_wasm_hiwater(unsigned idx)
{
    return idx < SS_THREAD_MAX ? hiwater[idx] : 0;
}

void ss_thread_wasm_transfer(unsigned from, unsigned to, int from_done)
{
    uintptr_t sp_now = (uintptr_t)emscripten_stack_get_current();

    if (!js_ready) {
        ss_wasm_thread_init();
        js_ready = 1;
    }
    check_region(from, from_done ? 0 : sp_now, "at a switch away from the thread");
    if (to && !region[to]) {
        char why[200];

        snprintf(why, sizeof why, "a switch to a thread that has no shadow stack region (from thread %u to thread %u, from_done %d)", from, to, from_done);
        ss_stop("scheduler", why);
    }
    if (from_done) ss_wasm_thread_exit(to, to ? top_of(to) : 0);
    ss_wasm_thread_switch(from, to, sp_now, to ? top_of(to) : 0);
    /* The JS scheduler set __stack_pointer to the value saved above before it resumed this thread: a different value means a lost restore (the frames of the code that runs next would be
     * allocated on another thread's region). SS_THREAD_WASM_NO_SPCHECK exists only to measure what the scenarios alone detect (mutation checks of decision 0124). */
    if ((uintptr_t)emscripten_stack_get_current() != sp_now) {
        char why[160];

        snprintf(why, sizeof why, "thread %u resumed with __stack_pointer %#" PRIxPTR " instead of the %#" PRIxPTR " it had when it switched away", from,
                 (uintptr_t)emscripten_stack_get_current(), sp_now);
        ss_stop("scheduler", why);
    }
}

/* The body of a thread: started by the JS scheduler with WebAssembly.promising on a new JSPI stack, after __stack_pointer was set to the top of the thread's region. */
EMSCRIPTEN_KEEPALIVE void ss_wasm_thread_entry(unsigned idx)
{
    ss_thread_wasm_entry_cur(idx);
}

/* Gives thread idx a dedicated OS Web Worker: a shadow stack region of SS_THREAD_WASM_OS_CSTACK_BYTES (with the canary at its low end) replaces the cooperative one (the thread has not
 * started, so no frame is on it), with the TLS block and the initialized musl struct pthread, then the worker is spawned. When the spawn fails, the cooperative region is kept and the
 * thread stays on Worker #1. */
int ss_thread_wasm_os_spawn(unsigned idx, uint32_t *done_futex)
{
    uint8_t *stk_raw, *stk_aligned, *tls_raw, *pb, *old_raw, *old_aligned;
    size_t old_bytes, tls_sz, tls_al;
    uintptr_t cstack_top, tls_ptr;
    uint32_t u32;
    int32_t i32;
    uint64_t c = CANARY;
    unsigned i;

    if (idx == 0 || idx >= SS_THREAD_MAX) return 0;
    if (os_tls_raw[idx]) {
        free(os_tls_raw[idx]);
        os_tls_raw[idx] = NULL;
    }
    if (os_pthread_raw[idx]) {
        free(os_pthread_raw[idx]);
        os_pthread_raw[idx] = NULL;
    }
    stk_raw = (uint8_t *)malloc(SS_THREAD_WASM_OS_CSTACK_BYTES + 16u);
    if (!stk_raw) return 0;
    stk_aligned = (uint8_t *)(((uintptr_t)stk_raw + 15u) & ~(uintptr_t)15u);
    for (i = 0; i < CANARY_BYTES; i += 8u) memcpy(stk_aligned + i, &c, 8u);
    cstack_top = ((uintptr_t)stk_aligned + SS_THREAD_WASM_OS_CSTACK_BYTES) & ~(uintptr_t)15u;

    tls_sz = __builtin_wasm_tls_size();
    tls_al = __builtin_wasm_tls_align();
    if (tls_al < 64u) tls_al = 64u;
    tls_raw = (uint8_t *)calloc(1u, tls_sz + tls_al);
    if (!tls_raw) {
        free(stk_raw);
        return 0;
    }
    tls_ptr = ((uintptr_t)tls_raw + tls_al - 1u) & ~(tls_al - 1u);

    pb = (uint8_t *)calloc(1u, 256u);
    if (!pb) {
        free(tls_raw);
        free(stk_raw);
        return 0;
    }
    /* Emscripten musl wasm32 struct pthread ABI offsets: self=+0, tid=+24, stack=+48, stack_size=+52, robust_list.head=+72. */
    u32 = (uint32_t)(uintptr_t)pb;
    memcpy(pb + 0, &u32, 4u);
    i32 = (int32_t)(1000u + idx);
    memcpy(pb + 24, &i32, 4u);
    u32 = (uint32_t)cstack_top;
    memcpy(pb + 48, &u32, 4u);
    u32 = (uint32_t)SS_THREAD_WASM_OS_CSTACK_BYTES;
    memcpy(pb + 52, &u32, 4u);
    u32 = (uint32_t)((uintptr_t)pb + 72u);
    memcpy(pb + 72, &u32, 4u);

    old_raw = raw_ptr[idx];
    old_aligned = region[idx];
    old_bytes = region_bytes[idx];
    raw_ptr[idx] = stk_raw;
    region[idx] = stk_aligned;
    region_bytes[idx] = SS_THREAD_WASM_OS_CSTACK_BYTES;
    os_tls_raw[idx] = tls_raw;
    os_pthread_raw[idx] = pb;

    if (!ss_wasm_os_thread_spawn(idx, (uint32_t)cstack_top, (uint32_t)tls_ptr, (uint32_t)(uintptr_t)pb, (uint32_t)(uintptr_t)done_futex)) {
        free(os_tls_raw[idx]);
        os_tls_raw[idx] = NULL;
        free(os_pthread_raw[idx]);
        os_pthread_raw[idx] = NULL;
        free(stk_raw);
        raw_ptr[idx] = old_raw;
        region[idx] = old_aligned;
        region_bytes[idx] = old_bytes;
        return 0;
    }
    free(old_raw);
    return 1;
}

/* Called when the OS worker of thread idx has returned (ss_thread.c reap_os_threads): the region is no longer in use, so its canary (the low end, where an overflow of the worker's C stack ends)
 * is checked here. The worker runs no switch that would check it. */
void ss_thread_wasm_os_free(unsigned idx)
{
    if (idx == 0 || idx >= SS_THREAD_MAX) return;
    if (raw_ptr[idx]) {
        check_region(idx, 0, "at the end of the thread on its OS worker");
        free(raw_ptr[idx]);
        raw_ptr[idx] = NULL;
        region[idx] = NULL;
        region_bytes[idx] = 0;
    }
    if (os_tls_raw[idx]) {
        free(os_tls_raw[idx]);
        os_tls_raw[idx] = NULL;
    }
    if (os_pthread_raw[idx]) {
        free(os_pthread_raw[idx]);
        os_pthread_raw[idx] = NULL;
    }
}

/* Entry point called directly by app/src/engine/pthread-worker.ts on a dedicated OS Web Worker. */
EMSCRIPTEN_KEEPALIVE void ss_os_thread_entry(unsigned idx)
{
    ss_thread_os_entry_cur(idx);
}
#endif
