/* Calling a guest function from the runtime (docs/decisions/0064-guest-callback.md). Stateless except the nesting counter.
 * Nothing here reads the host: no thread, no clock, no file, no signal. */
#include <inttypes.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "fle_runtime.h"
#include "fle_dispatch.h"
#include "fle_env.h"
#include "fle_futex.h"
#include "fle_callback.h"

/* Decision 0319: the TEB of the running guest thread (fle_vex.h; weak, so that a link without it still links: no guest stack is registered then and that check is skipped) */
extern uint8_t fle_teb[] __attribute__((weak));
extern unsigned fle_thread_current(void) __attribute__((weak));
extern void fle_win_cb_unwind(unsigned new_depth) __attribute__((weak));

static _Thread_local unsigned depth;

/* Per-thread callback frame stack so SEH unwinding (fle_seh.c) can step cleanly across FLE_CB_RETURN_ADDRESS (0xCB000000)
 * back into the outer guest caller frame (e.g. DispatchMessageW / SendMessageW -> Application.HandleException). */
#define FLE_CB_MAX_THREADS 256u
#define FLE_CB_MAX_BORROWS (FLE_CB_MAX_DEPTH * 4u)

typedef struct {
    uint64_t lo;
    uint64_t hi;
    unsigned cbdepth;
} fle_cb_borrow;

typedef struct {
    uint64_t call_sp;
    uint64_t outer_sp;
    uint64_t keep[8];
    unsigned char keep_x[10 * 16];
    uint32_t keep_mxcsr;
    int has_mxcsr;
} fle_cb_frame;

typedef struct {
    fle_cb_borrow borrows[FLE_CB_MAX_BORROWS];
    unsigned borrow_n;
    fle_cb_frame frames[FLE_CB_MAX_DEPTH];
} fle_cb_thread_state;

static fle_cb_thread_state cb_thread0;
static fle_cb_thread_state *cb_threads[FLE_CB_MAX_THREADS];
static uint32_t cb_threads_lock;

static fle_cb_thread_state *cb_state(void)
{
    unsigned tid = fle_thread_current ? fle_thread_current() : 0u;
    fle_cb_thread_state *st;
    if (tid == 0u) return &cb_thread0;
    if (tid >= FLE_CB_MAX_THREADS) return NULL;
    st = __atomic_load_n(&cb_threads[tid], __ATOMIC_ACQUIRE);
    if (!st) {
        fle_spin_lock(&cb_threads_lock);
        st = cb_threads[tid];
        if (!st) {
            st = (fle_cb_thread_state *)calloc(1, sizeof(fle_cb_thread_state));
            __atomic_store_n(&cb_threads[tid], st, __ATOMIC_RELEASE);
        }
        fle_spin_unlock(&cb_threads_lock);
    }
    return st;
}

void fle_callback_borrow_push(uint64_t lo, uint64_t hi, uint64_t *prev_lo, uint64_t *prev_hi)
{
    fle_cb_thread_state *ts = cb_state();
    if (!ts) {
        *prev_lo = 0;
        *prev_hi = 0;
        return;
    }
    *prev_lo = (uint64_t)ts->borrow_n;
    *prev_hi = 0;
    if (ts->borrow_n > 0) {
        const fle_cb_borrow *top = &ts->borrows[ts->borrow_n - 1u];
        if (hi >= top->lo && hi < top->hi) hi = top->hi;
    }
    if (ts->borrow_n < FLE_CB_MAX_BORROWS) {
        fle_cb_borrow *b = &ts->borrows[ts->borrow_n++];
        b->lo = lo;
        b->hi = hi;
        b->cbdepth = depth;
    }
}

void fle_callback_borrow_pop(uint64_t prev_lo, uint64_t prev_hi)
{
    fle_cb_thread_state *ts = cb_state();
    (void)prev_hi;
    if (!ts) return;
    if (prev_lo < (uint64_t)ts->borrow_n) ts->borrow_n = (unsigned)prev_lo;
}

int fle_callback_unwind_frame(uint64_t call_sp, uint64_t *outer_sp, uint64_t keep_g[8], unsigned char keep_x[160])
{
    fle_cb_thread_state *ts = cb_state();
    unsigned d;
    if (!ts) return 0;
    for (d = depth; d > 0; d--) {
        const fle_cb_frame *fr = &ts->frames[d - 1u];
        if (fr->call_sp == call_sp) {
            *outer_sp = fr->outer_sp;
            memcpy(keep_g, fr->keep, 8u * sizeof(uint64_t));
            memcpy(keep_x, fr->keep_x, 10u * 16u);
            return 1;
        }
    }
    return 0;
}

void fle_callback_unwind_to(unsigned new_depth)
{
    fle_cb_thread_state *ts = cb_state();
    if (ts) {
        while (ts->borrow_n > 0 && ts->borrows[ts->borrow_n - 1u].cbdepth >= new_depth)
            ts->borrow_n--;
        if (new_depth < depth && new_depth < FLE_CB_MAX_DEPTH) {
            const fle_cb_frame *fr = &ts->frames[new_depth];
            if (fr->has_mxcsr) fle_mxcsr = fr->keep_mxcsr;
        }
    }
    if (fle_win_cb_unwind) fle_win_cb_unwind(new_depth);
    depth = new_depth;
}

unsigned fle_callback_depth(void)
{
    return depth;
}

/* Decision 0122: the nesting depth belongs to the guest thread; fle_thread.c saves and loads it at every switch. */
void fle_callback_depth_set(unsigned d)
{
    depth = d;
}

/* The guest registers that a Win64 callee must preserve and that live in R[]: rbx 3, rbp 5, rsi 6, rdi 7, r12-r15 12..15 (rsp is
 * R[4], checked separately). */
static const unsigned preserved[] = { 3, 5, 6, 7, 12, 13, 14, 15 };
static const char *const preserved_name[] = { "rbx", "rbp", "rsi", "rdi", "r12", "r13", "r14", "r15" };

uint64_t fle_call_guest_args(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9,
                             const uint64_t *extra, unsigned n_extra)
{
    static const char api[] = "fle_call_guest";
    const unsigned n = (unsigned)(sizeof preserved / sizeof preserved[0]);
    uint64_t keep[sizeof preserved / sizeof preserved[0]];
    unsigned char keep_x[10 * 16];
    unsigned char *xmm_state = (unsigned char *)fle_xmm_state_ptr();
    uint32_t keep_mxcsr = 0;
    uint64_t entry_sp = R[4];
    uint64_t frame_bytes = (uint64_t)FLE_CB_SHADOW_BYTES + (uint64_t)n_extra * 8u;
    uint64_t call_sp;
    uint64_t result;
    unsigned i;
    char why[160];

    if (va == 0) fle_stop(api, "the callback address is 0");
    {   /* Decision 0319: Windows limits the nesting by the stack only (see fle_callback.h) */
        const uint8_t *cur = NULL, *teb;
        uint64_t limit = 0, base = 0, reserve = FLE_CB_GUEST_RESERVE;

        cur = fle_teb_cur;
        teb = cur ? cur : fle_teb;
        if (teb) {
            memcpy(&base, teb + 0x8, sizeof base);     /* NT_TIB.StackBase / StackLimit (fle_vex.h FLE_TEB_STACKBASE, FLE_TEB_STACKLIMIT) */
            memcpy(&limit, teb + 0x10, sizeof limit);
        }
        if (limit != 0 && base > limit && (base - limit) / 4u < reserve) reserve = (base - limit) / 4u;   /* a small stack (the tests use 64 KiB): a quarter of it */
        if (limit != 0 && entry_sp < limit + reserve) {
            snprintf(why, sizeof why, "callback nesting %u: the guest stack is used up (rsp %#" PRIx64 ", StackLimit %#" PRIx64 ", reserve %" PRIu64 "): Windows limits the nesting by the stack size only, decision 0319", depth + 1u,
                     (uint64_t)entry_sp, (uint64_t)limit, (uint64_t)reserve);
            fle_stop(api, why);
        }
    }
    if (fle_cstack_left) {   /* defined by the file that knows the host (fle_thread_wasm.c in a wasm build); not linked = unknown */
        size_t host_free = fle_cstack_left();

        if (host_free < FLE_CB_HOST_RESERVE) {
            snprintf(why, sizeof why, "callback nesting %u: the host (C) stack of the thread is used up (%" PRIu64 " bytes free, reserve %u): Windows limits the nesting by the stack size only, decision 0319", depth + 1u,
                     (uint64_t)host_free, (unsigned)FLE_CB_HOST_RESERVE);
            fle_stop(api, why);
        }
    }
    if (depth >= FLE_CB_MAX_DEPTH) {
        snprintf(why, sizeof why, "callback nesting is deeper than FLE_CB_MAX_DEPTH (%u), the backstop against a runaway recursion: decision 0319", (unsigned)FLE_CB_MAX_DEPTH);
        fle_stop(api, why);
    }

    /* The value of rsp at the call instruction: 16-byte aligned, with the shadow space (and any stack args above it)
     * between it and the caller's stack pointer. Rounding down keeps everything at and above entry_sp untouched. */
    call_sp = (entry_sp - frame_bytes) & ~UINT64_C(15);

    for (i = 0; i < n; i++) keep[i] = R[preserved[i]];
    if (xmm_state) memcpy(keep_x, xmm_state + 6u * 16u, sizeof keep_x);
    keep_mxcsr = fle_mxcsr;

    {
        fle_cb_thread_state *ts = cb_state();
        if (ts && depth < FLE_CB_MAX_DEPTH) {
            fle_cb_frame *fr = &ts->frames[depth];
            uint64_t outer_sp = entry_sp;
            if (ts->borrow_n > 0) {
                const fle_cb_borrow *top = &ts->borrows[ts->borrow_n - 1u];
                if (entry_sp >= top->lo && entry_sp < top->hi)
                    outer_sp = top->hi;
            }
            fr->call_sp = call_sp;
            fr->outer_sp = outer_sp;
            for (i = 0; i < n; i++) fr->keep[i] = keep[i];
            if (xmm_state) memcpy(fr->keep_x, keep_x, sizeof fr->keep_x);
            else memset(fr->keep_x, 0, sizeof fr->keep_x);
            fr->keep_mxcsr = keep_mxcsr;
            fr->has_mxcsr = 1;
        }
    }

    for (i = 0; i < n_extra; i++)
        fle_st(call_sp + (uint64_t)FLE_CB_SHADOW_BYTES + (uint64_t)i * 8u, 8, extra[i]);

    R[1] = rcx;
    R[2] = rdx;
    R[8] = r8;
    R[9] = r9;
    R[4] = call_sp - 8;
    fle_st(R[4], 8, FLE_CB_RETURN_ADDRESS);

    depth++;
    fle_dispatch(va);
    depth--;

    /* Preserve Win64 callee-saved XMM6..XMM15 and MXCSR across every guest callback. */
    if (xmm_state) memcpy(xmm_state + 6u * 16u, keep_x, sizeof keep_x);
    fle_mxcsr = keep_mxcsr;

    /* The lifted `ret` is a C return and leaves R[4] at the return address slot; the caller (here) pops it, and with it the shadow
     * space and the alignment padding: R[4] goes back to the entry value below. */
    if (R[4] != call_sp - 8) fle_stop(api, "the callback returned with R[4] not at its return address: the stack is unbalanced");
    if (fle_ld(R[4], 8) != FLE_CB_RETURN_ADDRESS) fle_stop(api, "the callback changed its return address slot");
    for (i = 0; i < n; i++) {
        if (R[preserved[i]] != keep[i]) {
            snprintf(why, sizeof why, "the callback changed the callee-saved register %s", preserved_name[i]);
            fle_stop(api, why);
        }
    }
    R[4] = entry_sp;
    result = R[0];
    return result;
}

uint64_t fle_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9)
{
    return fle_call_guest_args(va, rcx, rdx, r8, r9, NULL, 0);
}
