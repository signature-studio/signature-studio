/* Run-time dispatch for an indirect call whose target is not known statically.
 * fe-lift emits fle_dispatch_table (all function entries, sorted by VA) and
 * fle_dispatch_count into the generated translation unit. */
#ifndef FLE_DISPATCH_H
#define FLE_DISPATCH_H

#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "fle_runtime.h"

typedef struct {
    uint64_t va;
    void (*fn)(void);
} fle_fn_entry;

extern const fle_fn_entry fle_dispatch_table[];
extern const uint64_t fle_dispatch_count;
extern _Thread_local int fle_is_os_worker __attribute__((weak));

/* Census hook (docs/decisions/0097-census-diagnostic.md). A diagnostic harness may set it to take over the call of a function that
 * fle_dispatch found: the hook gets the target VA and the function and must call the function itself. NULL (the default, and the
 * only value outside the census harness, lift/harness/census) means fn() is called directly, as before. The definition is weak in
 * every translation unit that includes this header, so that no .c file has to provide it (the same way as fle_teb in fle_vex.h). */
typedef void (*fle_dispatch_hook_fn)(uint64_t va, void (*fn)(void));
__attribute__((weak)) fle_dispatch_hook_fn fle_dispatch_hook = 0;

/* Decision 0123 (PROVISIONAL), wall 31: code that the guest wrote itself at run time (the thunk of Delphi's MakeObjectInstance in a VirtualAlloc block) is called by the guest's own `call [reg+disp]`. fle_win.c defines
 * fle_win_try_thunk (a weak reference here: a link without fle_win.c has none): it answers 1 and runs the thunk when `va` is exactly the `E8 rel32` slot of such a block (the same strict shape check as call_wndproc,
 * decision 0119), and 0 for anything else, which still stops below. The generated code is not changed: the hook is in the one function that every unresolved indirect call already ends in. */
int fle_win_try_thunk(uint64_t va) __attribute__((weak));

/* Decision 0147 (PROVISIONAL): fle_progress_count and fle_progress_limit live in fle_ctx (+0x348 / +0x350) on wasm32 (fle_lowregs.h) and fle_runtime.h natively. */
void fle_progress_slice(void) __attribute__((weak));

/* #1352: a back edge of the lifted code (a goto back, which fe-lift puts in front of fle_loop_tick()) is a switch point too, for the loops that make no indirect call. It is counted in
 * fle_loop_count, not in fle_progress_count: no virtual time passes for it (the clock moves with the indirect calls only). At fle_loop_limit fle_loop_slice() (fle_thread.c) is the scheduler's point:
 * a ready thread may run and the audio device is refilled. Unarmed (the limit is UINT64_MAX) the only effect is the increment. */
__attribute__((weak)) uint64_t fle_loop_count = 0;
__attribute__((weak)) uint64_t fle_loop_limit = UINT64_MAX;
void fle_loop_slice(void) __attribute__((weak));

/* A jump through an annotated table (fe-decode jumptab) with a selector outside the table. */
static inline void fle_jumptab_miss(uint64_t jmp_va, uint64_t sel) {
    fprintf(stderr, "fle: jump table at %#llx: selector %#llx is outside the table\n", (unsigned long long)jmp_va,
            (unsigned long long)sel);
    abort();
}

/* Landing of a setjmp of the guest (docs/decisions/0100-wall-lift-gaps.md). The guest's longjmp ends in `jmp [buf]`, which fe-lift emits as
 * fle_dispatch(<the saved return address>): the instruction after the call of setjmp, in the middle of the calling function. fe-lift makes that
 * address a function entry f_L (the code after the call) and emits the tail into f_L as
 *   { fle_landing lj; fle_landing_push(&lj, L, R[4]); if (FLE_LANDING_SETJMP(&lj) == 0) { f_L(); } else { f_L(); } fle_landing_pop(&lj); return; }
 * so that the C frame of the caller is live, registered by (L, rsp after the setjmp call returned), while f_L and everything below runs.
 * fle_dispatch(L) finds that registration (the guest's longjmp has restored rsp to the value registered), drops the registrations above it and
 * longjmps to it: the frames in between are discarded, as the guest's frames are, and f_L runs again from the restored state. The guest state is
 * all in R, FL, X and the guest memory, so nothing in a discarded C frame is needed. A function-entry hook (-finstrument-functions) does not see
 * the exits of the discarded frames, and nothing in a discarded frame is undone (the callback depth of fle_call_guest, host locks).
 *
 * Under emscripten the jump needs -sSUPPORT_LONGJMP=wasm (the build sets it, decision 0124). */
#include <setjmp.h>

/* Decision 0132: the newest registration of a function with an except landing (fle_seh.h); a decision-0100 landing remembers it, so that its longjmp drops the
 * registrations of the C frames it discards. */
struct fle_seh_reg;
_Thread_local __attribute__((weak)) struct fle_seh_reg *fle_seh_top = 0;

typedef struct fle_landing {
    struct fle_landing *prev;
    uint64_t va;
    uint64_t sp;
    struct fle_seh_reg *seh;
    jmp_buf jb;
} fle_landing;

#define FLE_LANDING_SETJMP(l) _setjmp((l)->jb)

/* Global non-TLS atomic count of active setjmp landings across all workers. */
__attribute__((weak)) uint32_t fle_landing_active = 0;
static inline void fle_landing_push(fle_landing *l, uint64_t va, uint64_t sp) {
    l->prev = fle_landing_top;
    l->va = va;
    l->sp = sp;
    l->seh = fle_seh_top;
    fle_landing_top = l;
    __atomic_fetch_add(&fle_landing_active, 1u, __ATOMIC_RELEASE);
}

static inline void fle_landing_pop(fle_landing *l) {
    fle_landing_top = l->prev;
    __atomic_fetch_sub(&fle_landing_active, 1u, __ATOMIC_RELEASE);
}

/* Returns when no live landing is registered at `va`; jumps to the newest one whose rsp is R[4]; stops when there is one at `va` but none with
 * that rsp (a longjmp to a frame whose stack is not the one restored). */
static inline void fle_landing_try(uint64_t va) {
    fle_landing *l;
    uint32_t dropped = 0;
    int seen = 0;
    for (l = fle_landing_top; l; l = l->prev, dropped++) {
        if (l->va != va) continue;
        if (l->sp == R[4]) {
            if (dropped) __atomic_fetch_sub(&fle_landing_active, dropped, __ATOMIC_RELEASE);
            fle_landing_top = l;
            fle_seh_top = l->seh;
            _longjmp(l->jb, 1);
        }
        seen = 1;
    }
    if (seen) {
        fprintf(stderr, "fle: jump to %#llx, the landing of a setjmp of the guest, with rsp %#llx, which no live setjmp frame has\n",
                (unsigned long long)va, (unsigned long long)R[4]);
        abort();
    }
}

/* Whether the 8 bytes at a guest address can be read without a fault (fle_thread_wasm.c defines it in a wasm build; a native build has no probe and reads the address). */
int fle_guest_readable(uint64_t a) __attribute__((weak));

/* #1416: the stop of a value that is not a known function entry. The caller is the return address that the guest's call pushed (the word at R[4]: fe-lift's
 * dispatch.rs stores the next VA there before fle_dispatch). The near name is the row of fle_dispatch_table with the largest VA at or below the caller, the lifted
 * name f_<VA> of the function that holds the caller, with the offset. "caller ?" when R[4] is 0 or cannot be read; "near ?" when no row is at or below the caller.
 * The registers go to stderr first, so the message stays the last line. Out of line and cold: it is reached only on a stop. */
static inline __attribute__((noinline, cold, noreturn)) void fle_dispatch_stop(uint64_t va) {
    char caller[24] = "?", nearname[64] = "?";
    uint64_t sp = R[4];

    if (sp != 0 && (!fle_guest_readable || fle_guest_readable(sp))) {
        uint64_t ra, lo = 0, hi = fle_dispatch_count;

        memcpy(&ra, (const void *)(uintptr_t)sp, 8);
        snprintf(caller, sizeof caller, "0x%llx", (unsigned long long)ra);
        while (lo < hi) {
            uint64_t mid = lo + (hi - lo) / 2;

            if (fle_dispatch_table[mid].va <= ra) {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        if (lo > 0) {
            uint64_t e = fle_dispatch_table[lo - 1].va;

            snprintf(nearname, sizeof nearname, "f_%llx+0x%llx", (unsigned long long)e, (unsigned long long)(ra - e));
        }
    }
    fprintf(stderr,
            "fle: regs R[0]=0x%llx R[1]=0x%llx R[2]=0x%llx R[3]=0x%llx R[4]=0x%llx R[5]=0x%llx R[6]=0x%llx R[7]=0x%llx "
            "R[8]=0x%llx R[9]=0x%llx R[10]=0x%llx R[11]=0x%llx R[12]=0x%llx R[13]=0x%llx R[14]=0x%llx R[15]=0x%llx\n",
            (unsigned long long)R[0], (unsigned long long)R[1], (unsigned long long)R[2], (unsigned long long)R[3],
            (unsigned long long)R[4], (unsigned long long)R[5], (unsigned long long)R[6], (unsigned long long)R[7],
            (unsigned long long)R[8], (unsigned long long)R[9], (unsigned long long)R[10], (unsigned long long)R[11],
            (unsigned long long)R[12], (unsigned long long)R[13], (unsigned long long)R[14], (unsigned long long)R[15]);
    fprintf(stderr, "fle: indirect call to %#llx is not a known function entry (caller %s, near %s)\n", (unsigned long long)va, caller, nearname);
    abort();
}

/* A value that is not a known function entry. Stop instead of guessing (except the thunk above). */
void fle_interp_call(uint64_t va) __attribute__((weak));
int fle_vmap_is_exec_image(uint64_t va) __attribute__((weak));

static inline void fle_dispatch_miss(uint64_t va) {
    if (fle_win_try_thunk && fle_win_try_thunk(va)) return;
    if (fle_interp_call && fle_vmap_is_exec_image && fle_vmap_is_exec_image(va)) {
        fle_interp_call(va);
        return;
    }
    fle_dispatch_stop(va);
}

/* Calls the function whose entry VA is `va`. Any other value aborts.
 *
 * Decision 0163 (PROVISIONAL): the lookup of the function is a direct-mapped cache in front of the binary search. The result for every `va` is the one of the binary search alone (the same function, or the same
 * stop through fle_dispatch_miss): fle_dispatch_table is const, so a cache line is only ever a copy of a row of it. A hit is one index computation, two loads and a compare; a miss (the first call of a target, a
 * conflict, a `va` that is not an entry) runs fle_dispatch_find, the old binary search, out of line (one copy per translation unit), and fills the line. Only rows with a
 * non-null function are copied, so an all-zero line (the initial state) never hits, even for va == 0. The cache is shared by all guest threads of decision 0147/0122: they are cooperative (ucontext, or JSPI stacks
 * in the wasm build) and switch only inside the runtime's waiting/yielding calls and fle_progress_slice(), never between the two stores of a fill, so no lock is needed; real parallel threads would need one cache each.
 * FLE_DISPATCH_CACHE_BITS (12): log2 of the number of lines of 16 bytes (wasm32: also 16, the va is 64-bit).
 * The line is chosen by bits 4.. of the VA (va & 0xFFF0 is the byte offset of the line: one AND); measured on the real engine (docs/decisions/0163-dispatch-speedup.md): 84 distinct targets in the steady main window, 3,763 until the first idle, simulated miss rate of this index with 4096 lines 0.002% and 0.077%. */
#define FLE_DISPATCH_CACHE_BITS 12
#define FLE_DISPATCH_CACHE_HASH(va) (((va) >> 4) & ((1u << FLE_DISPATCH_CACHE_BITS) - 1u))
typedef struct {
    uint64_t va;
    void (*fn)(void);
} fle_dispatch_line;
_Thread_local __attribute__((weak)) fle_dispatch_line fle_dispatch_cache[1u << FLE_DISPATCH_CACHE_BITS];

/* The binary search of the old fle_dispatch: the row whose va is exactly `va`, or NULL. Fills the cache line of a found row that has a function. */
static inline __attribute__((noinline)) const fle_fn_entry *fle_dispatch_find(uint64_t va) {
    uint64_t lo = 0, hi = fle_dispatch_count;
    while (lo < hi) {
        uint64_t mid = lo + (hi - lo) / 2;
        if (fle_dispatch_table[mid].va < va) {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    if (lo >= fle_dispatch_count || fle_dispatch_table[lo].va != va) return 0;
    if (fle_dispatch_table[lo].fn) {
        fle_dispatch_line *e = &fle_dispatch_cache[FLE_DISPATCH_CACHE_HASH(va)];
        e->fn = fle_dispatch_table[lo].fn;
        e->va = va;
    }
    return &fle_dispatch_table[lo];
}


/* Pure-WASM core-module and separate-plugin dispatch: returns 1 if a module owns `va` (and executed it when count_progress is 0 or 1;
 * count_progress == 2 is a query-only presence check that returns 1 without executing). Weak so native builds need not define them. */
int fle_direct_call(uint32_t va, int count_progress) __attribute__((weak));
int fle_xmod_dispatch(uint32_t va, int count_progress) __attribute__((weak));
int fle_xmod_sync(void) __attribute__((weak));
void fle_interp_call(uint64_t va) __attribute__((weak));

static inline void fle_xmod_call_direct(uint64_t va) {
    if ((va >> 32) == 0 && fle_xmod_dispatch) {
        if (fle_xmod_dispatch((uint32_t)va, 0)) return;
        if (fle_xmod_sync && fle_xmod_sync() && fle_xmod_dispatch((uint32_t)va, 0)) return;
    }
    fle_dispatch_stop(va);
}

static inline int fle_dispatch_has(uint64_t va) {
    if ((va >> 32) == 0 && fle_direct_call && fle_direct_call((uint32_t)va, 2)) return 1;
    if ((va >> 32) == 0 && fle_xmod_dispatch && fle_xmod_dispatch((uint32_t)va, 2)) return 1;
    return fle_dispatch_find(va) != 0;
}

/* The one place where every indirect call of the guest ends (the progress counter and the slice call below are counted by wall_fr20): landing, lookup of the function (cache + O(1) direct wasm / xmod / binary search), progress counter, hook, call. */
static inline void fle_dispatch_core(uint64_t va, int check_landing, int count_progress) {
    void (*fn)(void);
    if (check_landing && __builtin_expect(fle_landing_top != 0, 0)) fle_landing_try(va);
    if ((va >> 32) == 0) {
        if (fle_direct_call && fle_direct_call((uint32_t)va, count_progress)) return;
        if (fle_xmod_dispatch && fle_xmod_dispatch((uint32_t)va, count_progress)) return;
    }
    {
        const fle_dispatch_line *e = &fle_dispatch_cache[FLE_DISPATCH_CACHE_HASH(va)];
        if (__builtin_expect(e->va == va && e->fn != 0, 1)) {
            fn = e->fn;
        } else {
            const fle_fn_entry *row = fle_dispatch_find(va);
            if (!row) {
                if ((va >> 32) == 0 && fle_xmod_dispatch && fle_xmod_sync && fle_xmod_sync() && fle_xmod_dispatch((uint32_t)va, count_progress)) return;
                fle_dispatch_miss(va);
                return;
            }
            fn = row->fn;
        }
    }
    if (count_progress && __builtin_expect(!fle_is_os_worker && ++fle_progress_count >= fle_progress_limit, 0) && fle_progress_slice) fle_progress_slice();
    if (fle_dispatch_hook) {
        fle_dispatch_hook(va, fn);
        return;
    }
    fn();
}

static inline void fle_dispatch(uint64_t va) {
    fle_dispatch_core(va, 1, 1);
}

static inline void fle_dispatch_nolanding(uint64_t va) {
    fle_dispatch_core(va, 0, 0);
}

static inline void fle_loop_tick(void) {
    if (__builtin_expect(!fle_is_os_worker && ++fle_loop_count >= fle_loop_limit, 0) && fle_loop_slice) fle_loop_slice();
}

/* #1393: the back edge of a spin-wait (a loop with a pause, fe-lift). A spinning thread waits for another thread to release what it holds: inside a callback it gives the processor after a long spin
 * (fle_spin_slice, FLE_SPIN_DEEP_BACKEDGES); fle_loop_slice keeps the depth rule for every other loop. Counted in fle_loop_count like fle_loop_tick. */
void fle_spin_slice(void) __attribute__((weak));
static inline void fle_spin_tick(void) {
    if (__builtin_expect(!fle_is_os_worker && ++fle_loop_count >= fle_loop_limit, 0) && fle_spin_slice) fle_spin_slice();
}

#endif
