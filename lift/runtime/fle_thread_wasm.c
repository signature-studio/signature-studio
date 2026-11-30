/* Thread switching by JSPI: the C side (docs/decisions/0124-wasm-thread-switching.md, PROVISIONAL; see fle_thread_wasm.h). The scheduling decision is made in fle_thread.c before
 * anything here is called; this file only moves the processor: it saves the shadow stack pointer, asks the JS scheduler (harness/web/threads/fle_thread_lib.js) to run thread `to`, and
 * the import suspends the calling JSPI stack. Nothing here reads the host: no clock, no real thread. Empty on native (the file is part of the glob fle_*.c of the build scripts). */
#ifdef __EMSCRIPTEN__
#include <emscripten.h>
#include <emscripten/stack.h>
#include <inttypes.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "fle_runtime.h"
#include "fle_env.h"
#include "fle_thread.h"
#include "fle_thread_wasm.h"
#include "fle_callback.h"

/* The JS library (harness/web/threads/fle_thread_lib.js). `fle_wasm_thread_switch` is an async import (WebAssembly.Suspending under -sJSPI): it returns when another thread has
 * switched back to `from`. `fle_wasm_thread_exit` throws a JS exception that ends the calling JSPI stack and hands over to `to`; it never returns. */
void fle_wasm_thread_init(void);
void fle_wasm_thread_switch(unsigned from, unsigned to, uintptr_t sp_now, uintptr_t sp_new);
void fle_wasm_thread_exit(unsigned to, uintptr_t sp_new) __attribute__((noreturn));
/* decision 0196: the table place `idx` is given to a new thread (a finished thread's place is used again once the table is full): the JS scheduler forgets that a thread was started there. */
void fle_wasm_thread_slot_new(unsigned idx);
/* Dedicated OS Web Worker pthread host imports (wasm-runtime.ts / pthread-worker.ts). */
int fle_wasm_os_thread_spawn(unsigned idx, uint32_t cstack_top, uint32_t tls_ptr, uint32_t pthread_ptr, uint32_t done_futex_ptr);
void fle_wasm_os_wake_main(void);
int fle_js_xmod_sync(void);

int fle_futex_wait32(uint32_t *addr, uint32_t expected, int64_t timeout_ns)
{
    return __builtin_wasm_memory_atomic_wait32((int *)addr, (int)expected, timeout_ns);
}

int fle_futex_notify(uint32_t *addr, uint32_t count)
{
    return (int)__builtin_wasm_memory_atomic_notify((int *)addr, count);
}

void fle_os_wake_main(void)
{
    fle_wasm_os_wake_main();
}

int fle_xmod_sync(void)
{
    return fle_js_xmod_sync();
}

#define CANARY UINT64_C(0x7468726561645F73) /* "thread_s" */
#define CANARY_BYTES 32u

static uint8_t *region[FLE_THREAD_MAX];   /* aligned start of the region of thread idx */
static void *raw_ptr[FLE_THREAD_MAX];     /* what malloc returned (for free) */
static void *os_tls_raw[FLE_THREAD_MAX];
static void *os_pthread_raw[FLE_THREAD_MAX];
static size_t hiwater[FLE_THREAD_MAX];    /* the most bytes of the region any past or present user of the slot has used (measured at the end of the thread) */
#define FILL 0xA5u
/* FLE_THREAD_WASM_HIWATER (a measurement build): the region is filled at creation so that the end of the thread can tell how deep it went. Off by default: the fill touches the whole region. */
static int js_ready;

static uintptr_t top_of(unsigned idx)
{
    return ((uintptr_t)region[idx] + FLE_THREAD_WASM_CSTACK_BYTES) & ~(uintptr_t)15;
}

static void check_region(unsigned idx, uintptr_t sp_now, const char *what)
{
    uint64_t c;
    char why[200];

    if (idx == 0 || !region[idx]) return;
    memcpy(&c, region[idx], 8);
    if (c != CANARY) {
        snprintf(why, sizeof why, "the canary at the low end of the shadow stack of thread %u was overwritten (%s): the C frames of the thread are deeper than %u bytes", idx, what,
                 (unsigned)FLE_THREAD_WASM_CSTACK_BYTES);
        fle_stop("scheduler", why);
    }
    if (sp_now && (sp_now < (uintptr_t)region[idx] + CANARY_BYTES || sp_now > top_of(idx))) {
        snprintf(why, sizeof why, "the shadow stack pointer of thread %u (%#" PRIxPTR ") is outside its region [%#" PRIxPTR ", %#" PRIxPTR "] (%s)", idx, sp_now, (uintptr_t)region[idx], top_of(idx), what);
        fle_stop("scheduler", why);
    }
}

int fle_thread_wasm_stack_alloc(unsigned idx)
{
    uint8_t *p;

    if (!js_ready) {
        fle_wasm_thread_init();
        js_ready = 1;
    }
    p = (uint8_t *)malloc(FLE_THREAD_WASM_CSTACK_BYTES + 16u);
    if (!p) return 0;
    fle_wasm_thread_slot_new(idx);
    raw_ptr[idx] = p;
    p = (uint8_t *)(((uintptr_t)p + 15) & ~(uintptr_t)15);
    region[idx] = p;
    {
        uint64_t c = CANARY;
        unsigned i;

        for (i = 0; i < CANARY_BYTES; i += 8) memcpy(p + i, &c, 8);
    }
    return 1;
}

void fle_thread_wasm_stack_free(unsigned idx)
{
    if (idx == 0 || !region[idx]) return;
    check_region(idx, 0, "at the end of the thread");
    free(raw_ptr[idx]);
    raw_ptr[idx] = NULL;
    region[idx] = NULL;
}

/* fle_seh.c's probe of a guest address outside the images (its stop record reads a Delphi object's class): the linear memory holds the address's 8 bytes. */
int fle_guest_readable(uint64_t a)
{
    return a + 8 <= (uint64_t)__builtin_wasm_memory_size(0) * 65536u;
}

size_t fle_cstack_left(void)
{
    uintptr_t sp = (uintptr_t)emscripten_stack_get_current();
    unsigned idx = fle_thread_current ? fle_thread_current() : 0u;

    if (idx == 0 || idx >= FLE_THREAD_MAX || !region[idx]) return (size_t)emscripten_stack_get_free();
    return sp > (uintptr_t)region[idx] + CANARY_BYTES ? (size_t)(sp - ((uintptr_t)region[idx] + CANARY_BYTES)) : 0u;
}

size_t fle_thread_wasm_hiwater(unsigned idx)
{
    return idx < FLE_THREAD_MAX ? hiwater[idx] : 0;
}

void fle_thread_wasm_transfer(unsigned from, unsigned to, int from_done)
{
    uintptr_t sp_now = (uintptr_t)emscripten_stack_get_current();

    if (!js_ready) {
        fle_wasm_thread_init();
        js_ready = 1;
    }
    check_region(from, from_done ? 0 : sp_now, "at a switch away from the thread");
    if (to && !region[to]) fle_stop("scheduler", "a switch to a thread that has no shadow stack region");
    if (from_done) fle_wasm_thread_exit(to, to ? top_of(to) : 0);
    fle_wasm_thread_switch(from, to, sp_now, to ? top_of(to) : 0);
    /* The JS scheduler set __stack_pointer to the value saved above before it resumed this thread: a different value means a lost restore (the frames of the code that runs next would be
     * allocated on another thread's region). FLE_THREAD_WASM_NO_SPCHECK exists only to measure what the scenarios alone detect (mutation checks of decision 0124). */
    if ((uintptr_t)emscripten_stack_get_current() != sp_now) {
        char why[160];

        snprintf(why, sizeof why, "thread %u resumed with __stack_pointer %#" PRIxPTR " instead of the %#" PRIxPTR " it had when it switched away", from,
                 (uintptr_t)emscripten_stack_get_current(), sp_now);
        fle_stop("scheduler", why);
    }
}

/* The body of a thread: started by the JS scheduler with WebAssembly.promising on a new JSPI stack, after __stack_pointer was set to the top of the thread's region. */
EMSCRIPTEN_KEEPALIVE void fle_wasm_thread_entry(unsigned idx)
{
    fle_thread_wasm_entry_cur(idx);
}

/* Allocates (or reuses existing) 8 MiB C shadow stack + aligned TLS block + initialized musl struct pthread, then spawns an OS Web Worker. */
int fle_thread_wasm_os_spawn(unsigned idx, uint32_t *done_futex)
{
    uint8_t *stk_raw, *stk_aligned, *tls_raw, *pb;
    size_t tls_sz, tls_al;
    uintptr_t cstack_top, tls_ptr;
    uint32_t u32;
    int32_t i32;
    uint64_t c = CANARY;
    unsigned i;
    int reused = 0;

    if (idx == 0 || idx >= FLE_THREAD_MAX) return 0;
    if (os_tls_raw[idx]) {
        free(os_tls_raw[idx]);
        os_tls_raw[idx] = NULL;
    }
    if (os_pthread_raw[idx]) {
        free(os_pthread_raw[idx]);
        os_pthread_raw[idx] = NULL;
    }
    if (raw_ptr[idx] && region[idx]) {
        stk_raw = raw_ptr[idx];
        stk_aligned = region[idx];
        reused = 1;
    } else {
        stk_raw = (uint8_t *)malloc(FLE_THREAD_WASM_CSTACK_BYTES + 16u);
        if (!stk_raw) return 0;
        stk_aligned = (uint8_t *)(((uintptr_t)stk_raw + 15u) & ~(uintptr_t)15u);
        for (i = 0; i < CANARY_BYTES; i += 8u) memcpy(stk_aligned + i, &c, 8u);
    }
    cstack_top = ((uintptr_t)stk_aligned + FLE_THREAD_WASM_CSTACK_BYTES) & ~(uintptr_t)15u;

    tls_sz = __builtin_wasm_tls_size();
    tls_al = __builtin_wasm_tls_align();
    if (tls_al < 64u) tls_al = 64u;
    tls_raw = (uint8_t *)calloc(1u, tls_sz + tls_al);
    if (!tls_raw) {
        if (!reused) free(stk_raw);
        return 0;
    }
    tls_ptr = ((uintptr_t)tls_raw + tls_al - 1u) & ~(tls_al - 1u);

    pb = (uint8_t *)calloc(1u, 256u);
    if (!pb) {
        free(tls_raw);
        if (!reused) free(stk_raw);
        return 0;
    }
    /* Emscripten musl wasm32 struct pthread ABI offsets: self=+0, tid=+24, stack=+48, stack_size=+52, robust_list.head=+72. */
    u32 = (uint32_t)(uintptr_t)pb;
    memcpy(pb + 0, &u32, 4u);
    i32 = (int32_t)(1000u + idx);
    memcpy(pb + 24, &i32, 4u);
    u32 = (uint32_t)cstack_top;
    memcpy(pb + 48, &u32, 4u);
    u32 = (uint32_t)FLE_THREAD_WASM_CSTACK_BYTES;
    memcpy(pb + 52, &u32, 4u);
    u32 = (uint32_t)((uintptr_t)pb + 72u);
    memcpy(pb + 72, &u32, 4u);

    raw_ptr[idx] = stk_raw;
    region[idx] = stk_aligned;
    os_tls_raw[idx] = tls_raw;
    os_pthread_raw[idx] = pb;

    if (!fle_wasm_os_thread_spawn(idx, (uint32_t)cstack_top, (uint32_t)tls_ptr, (uint32_t)(uintptr_t)pb, (uint32_t)(uintptr_t)done_futex)) {
        free(os_tls_raw[idx]);
        os_tls_raw[idx] = NULL;
        free(os_pthread_raw[idx]);
        os_pthread_raw[idx] = NULL;
        if (!reused) {
            free(raw_ptr[idx]);
            raw_ptr[idx] = NULL;
            region[idx] = NULL;
        }
        return 0;
    }
    return 1;
}

void fle_thread_wasm_os_free(unsigned idx)
{
    if (idx == 0 || idx >= FLE_THREAD_MAX) return;
    if (raw_ptr[idx]) {
        free(raw_ptr[idx]);
        raw_ptr[idx] = NULL;
        region[idx] = NULL;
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
EMSCRIPTEN_KEEPALIVE void fle_os_thread_entry(unsigned idx)
{
    fle_thread_os_entry_cur(idx);
}
#endif
