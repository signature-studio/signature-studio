/* Run-time dispatch for an indirect call whose target is not known statically.
 * fe-lift emits ss_dispatch_table (all function entries, sorted by VA) and
 * ss_dispatch_count into the generated translation unit. */
#ifndef SS_DISPATCH_H
#define SS_DISPATCH_H

#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "ss_runtime.h"

typedef struct {
    uint64_t va;
    void (*fn)(void);
} ss_fn_entry;

extern const ss_fn_entry ss_dispatch_table[];
extern const uint64_t ss_dispatch_count;
extern _Thread_local int ss_is_os_worker __attribute__((weak));

/* Census hook (docs/decisions/0097-census-diagnostic.md). A diagnostic harness may set it to take over the call of a function that
 * ss_dispatch found: the hook gets the target VA and the function and must call the function itself. NULL (the default, and the
 * only value outside the census harness, lift/harness/census) means fn() is called directly, as before. The definition is weak in
 * every translation unit that includes this header, so that no .c file has to provide it (the same way as ss_teb in ss_vex.h). */
typedef void (*ss_dispatch_hook_fn)(uint64_t va, void (*fn)(void));
__attribute__((weak)) ss_dispatch_hook_fn ss_dispatch_hook = 0;

/* Decision 0123 (PROVISIONAL), wall 31: code that the guest wrote itself at run time (the thunk of Delphi's MakeObjectInstance in a VirtualAlloc block) is called by the guest's own `call [reg+disp]`. ss_win.c defines
 * ss_win_try_thunk (a weak reference here: a link without ss_win.c has none): it answers 1 and runs the thunk when `va` is exactly the `E8 rel32` slot of such a block (the same strict shape check as call_wndproc,
 * decision 0119), and 0 for anything else, which still stops below. The generated code is not changed: the hook is in the one function that every unresolved indirect call already ends in. */
int ss_win_try_thunk(uint64_t va) __attribute__((weak));

/* Decision 0147 (PROVISIONAL): ss_progress_count and ss_progress_limit live in ss_ctx (+0x348 / +0x350) on wasm32 (ss_lowregs.h) and ss_runtime.h natively. */
void ss_progress_slice(void) __attribute__((weak));

/* #1352: a back edge of the lifted code (a goto back, which fe-lift puts in front of ss_loop_tick()) is a switch point too, for the loops that make no indirect call. It is counted in
 * ss_loop_count, not in ss_progress_count: no virtual time passes for it (the clock moves with the indirect calls only). At ss_loop_limit ss_loop_slice() (ss_thread.c) is the scheduler's point:
 * a ready thread may run and the audio device is refilled. Unarmed (the limit is UINT64_MAX) the only effect is the increment. */
__attribute__((weak)) uint64_t ss_loop_count = 0;
__attribute__((weak)) uint64_t ss_loop_limit = UINT64_MAX;
void ss_loop_slice(void) __attribute__((weak));

/* A jump through an annotated table (ss-decode jumptab) with a selector outside the table. */
static inline void ss_jumptab_miss(uint64_t jmp_va, uint64_t sel) {
    fprintf(stderr, "fle: jump table at %#llx: selector %#llx is outside the table\n", (unsigned long long)jmp_va,
            (unsigned long long)sel);
    ss_fatal_stop("ss_jumptab_miss");
}

/* Landing of a setjmp of the guest (docs/decisions/0100-wall-lift-gaps.md). The guest's longjmp ends in `jmp [buf]`, which fe-lift emits as
 * ss_dispatch(<the saved return address>): the instruction after the call of setjmp, in the middle of the calling function. fe-lift makes that
 * address a function entry f_L (the code after the call) and emits the tail into f_L as
 *   { ss_landing lj; ss_landing_push(&lj, L, R[4]); if (SS_LANDING_SETJMP(&lj) == 0) { f_L(); } else { f_L(); } ss_landing_pop(&lj); return; }
 * so that the C frame of the caller is live, registered by (L, rsp after the setjmp call returned), while f_L and everything below runs.
 * ss_dispatch(L) finds that registration (the guest's longjmp has restored rsp to the value registered), drops the registrations above it and
 * longjmps to it: the frames in between are discarded, as the guest's frames are, and f_L runs again from the restored state. The guest state is
 * all in R, FL, X and the guest memory, so nothing in a discarded C frame is needed. A function-entry hook (-finstrument-functions) does not see
 * the exits of the discarded frames, and nothing in a discarded frame is undone (the callback depth of ss_call_guest, host locks).
 *
 * Under emscripten the jump needs -sSUPPORT_LONGJMP=wasm (the build sets it, decision 0124). */
#include <setjmp.h>

/* Decision 0132: the newest registration of a function with an except landing (ss_seh.h); a decision-0100 landing remembers it, so that its longjmp drops the
 * registrations of the C frames it discards. */
struct ss_seh_reg;
_Thread_local __attribute__((weak)) struct ss_seh_reg *ss_seh_top = 0;

/* Issue #2515: the newest guard of a plugin call (ss_realmod.c); its state is switched with the thread (ss_thread.c). */
struct ss_plugin_guard;
_Thread_local __attribute__((weak)) struct ss_plugin_guard *ss_plugin_top = 0;

/* Issue #2515: the span [lo, hi) of the images of the loaded DLLs (ss_realmod.c keeps it; a program is not in it). It is a coarse pre-filter: the code of a real module is
 * decided by its sections (ss_realmod_code_contains). Weak, as ss_loop_count: a link without ss_realmod.c has an empty span. */
__attribute__((weak)) uint64_t ss_realmod_span_lo = UINT64_MAX;
__attribute__((weak)) uint64_t ss_realmod_span_hi = 0;
/* Issue #2515: the plugin boundary of an indirect call (ss_realmod.c). Returns 1 when it made the call. Called when a guard runs or the target lies in the span. */
int ss_plugin_boundary(uint64_t va, int count_progress) __attribute__((weak));

typedef struct ss_landing {
    struct ss_landing *prev;
    uint64_t va;
    uint64_t sp;
    struct ss_seh_reg *seh;
    struct ss_plugin_guard *plugin; /* ss_plugin_top at the push (Issue #2515): a landing restores the plugin call it belongs to */
    jmp_buf jb;
} ss_landing;

#define SS_LANDING_SETJMP(l) _setjmp((l)->jb)

/* Global non-TLS atomic count of active setjmp landings across all workers. */
__attribute__((weak)) uint32_t ss_landing_active = 0;
static inline void ss_landing_push(ss_landing *l, uint64_t va, uint64_t sp) {
    l->prev = ss_landing_top;
    l->va = va;
    l->sp = sp;
    l->seh = ss_seh_top;
    l->plugin = ss_plugin_top;
    ss_landing_top = l;
    __atomic_fetch_add(&ss_landing_active, 1u, __ATOMIC_RELEASE);
}

static inline void ss_landing_pop(ss_landing *l) {
    ss_landing_top = l->prev;
    __atomic_fetch_sub(&ss_landing_active, 1u, __ATOMIC_RELEASE);
}

/* Returns when no live landing is registered at `va`; jumps to the newest one whose rsp is R[4]; stops when there is one at `va` but none with
 * that rsp (a longjmp to a frame whose stack is not the one restored). */
static inline void ss_landing_try(uint64_t va) {
    ss_landing *l;
    uint32_t dropped = 0;
    int seen = 0;
    for (l = ss_landing_top; l; l = l->prev, dropped++) {
        if (l->va != va) continue;
        if (l->sp == R[4]) {
            if (dropped) __atomic_fetch_sub(&ss_landing_active, dropped, __ATOMIC_RELEASE);
            ss_landing_top = l;
            ss_seh_top = l->seh;
            ss_plugin_top = l->plugin;
            _longjmp(l->jb, 1);
        }
        seen = 1;
    }
    if (seen) {
        fprintf(stderr, "fle: jump to %#llx, the landing of a setjmp of the guest, with rsp %#llx, which no live setjmp frame has\n",
                (unsigned long long)va, (unsigned long long)R[4]);
        ss_fatal_stop("ss_landing_try");
    }
}

/* Whether the 8 bytes at a guest address can be read without a fault (ss_thread_wasm.c defines it in a wasm build; a native build has no probe and reads the address). */
int ss_guest_readable(uint64_t a) __attribute__((weak));

/* Issue #2884: the real module that holds the caller (ss_realmod.c; weak: a link without it has no real module, and the caller is "host"). */
int ss_realmod_image_at(uint64_t a) __attribute__((weak));
const char *ss_realmod_name(int idx) __attribute__((weak));
uint64_t ss_realmod_base(int idx) __attribute__((weak));

/* Issue #2884: the lines after the stop line for the caller ra: its module and offset, the 8 bytes before it, and, when they hold a `call [rip+disp32]` (FF 15 disp32,
 * 6 bytes that end at the caller), the slot that the call reads and the slot's 8 bytes. So FF 15 is at window offset 2, not at offset 0. The bytes are read only through the probe (ss_guest_readable) when there is one.
 * The lines start with "stop caller: ", not "fle: ": the readers of the stop (the newest "fle: " line is the stop's reason: app/src/perf/exit-message.ts, tools/plugin-run/run.mjs, tools/crash-hunt/hunt.mjs,
 * pm-work/project-bridge/src/client-error.ts) must keep the stop line, so that the same stop has the same key whatever the caller's bytes are (the same rule as the "hz: " line, app/src/engine/hz.ts). */
static inline __attribute__((noinline, cold)) void ss_dispatch_stop_caller(uint64_t ra) {
    uint8_t b[8], s[8];
    int idx = ss_realmod_image_at ? ss_realmod_image_at(ra) : -1;
    int i;

    if (idx >= 0)
        fprintf(stderr, "stop caller: %#llx is in module %s at offset %#llx\n", (unsigned long long)ra, ss_realmod_name(idx),
                (unsigned long long)(ra - ss_realmod_base(idx)));
    else
        fprintf(stderr, "stop caller: %#llx is in module host\n", (unsigned long long)ra);
    if (ra < 8 || (ss_guest_readable && !ss_guest_readable(ra - 8))) {
        fprintf(stderr, "stop caller: bytes before %#llx: unreadable\n", (unsigned long long)ra);
        return;
    }
    memcpy(b, (const void *)(uintptr_t)(ra - 8), 8);
    fprintf(stderr, "stop caller: bytes before %#llx:", (unsigned long long)ra);
    for (i = 0; i < 8; i++) fprintf(stderr, " %02x", b[i]);
    fprintf(stderr, "\n");
    if (b[2] != 0xff || b[3] != 0x15) return;
    {
        int32_t disp;
        uint64_t slot;

        memcpy(&disp, b + 4, 4);
        slot = ra + (uint64_t)(int64_t)disp;
        if (ss_guest_readable && !ss_guest_readable(slot)) {
            fprintf(stderr, "stop caller: call [rip+disp32] through the slot %#llx, which is unreadable\n", (unsigned long long)slot);
            return;
        }
        memcpy(s, (const void *)(uintptr_t)slot, 8);
        fprintf(stderr, "stop caller: call [rip+disp32] through the slot %#llx, which holds", (unsigned long long)slot);
        for (i = 0; i < 8; i++) fprintf(stderr, " %02x", s[i]);
        fprintf(stderr, "\n");
    }
}

/* #1416: the stop of a value that is not a known function entry. The caller is the return address that the guest's call pushed (the word at R[4]: fe-lift's
 * dispatch.rs stores the next VA there before ss_dispatch). The near name is the row of ss_dispatch_table with the largest VA at or below the caller, the lifted
 * name f_<VA> of the function that holds the caller, with the offset. "caller ?" when R[4] is 0 or cannot be read; "near ?" when no row is at or below the caller.
 * The registers go to stderr first; the message is followed by the caller's lines (ss_dispatch_stop_caller, Issue #2884). Out of line and cold: it is reached only on a stop. */
static inline __attribute__((noinline, cold, noreturn)) void ss_dispatch_stop(uint64_t va) {
    char caller[24] = "?", nearname[64] = "?";
    uint64_t sp = R[4], ra = 0;
    int have_ra = 0;

    if (sp != 0 && (!ss_guest_readable || ss_guest_readable(sp))) {
        uint64_t lo = 0, hi = ss_dispatch_count;

        memcpy(&ra, (const void *)(uintptr_t)sp, 8);
        have_ra = 1;
        snprintf(caller, sizeof caller, "0x%llx", (unsigned long long)ra);
        while (lo < hi) {
            uint64_t mid = lo + (hi - lo) / 2;

            if (ss_dispatch_table[mid].va <= ra) {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        if (lo > 0) {
            uint64_t e = ss_dispatch_table[lo - 1].va;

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
    if (have_ra) ss_dispatch_stop_caller(ra);
    ss_fatal_stop("ss_dispatch_stop");
}

/* A value that is not a known function entry. Stop instead of guessing (except the thunk above). */
void ss_interp_call(uint64_t va) __attribute__((weak));
int ss_vmap_is_exec_image(uint64_t va) __attribute__((weak));

static inline void ss_dispatch_miss(uint64_t va) {
    if (ss_win_try_thunk && ss_win_try_thunk(va)) return;
    if (ss_interp_call && ss_vmap_is_exec_image && ss_vmap_is_exec_image(va)) {
        ss_interp_call(va);
        return;
    }
    ss_dispatch_stop(va);
}

/* Calls the function whose entry VA is `va`. Any other value aborts.
 *
 * Decision 0163 (PROVISIONAL): the lookup of the function is a direct-mapped cache in front of the binary search. The result for every `va` is the one of the binary search alone (the same function, or the same
 * stop through ss_dispatch_miss): ss_dispatch_table is const, so a cache line is only ever a copy of a row of it. A hit is one index computation, two loads and a compare; a miss (the first call of a target, a
 * conflict, a `va` that is not an entry) runs ss_dispatch_find, the old binary search, out of line (one copy per translation unit), and fills the line. Only rows with a
 * non-null function are copied, so an all-zero line (the initial state) never hits, even for va == 0. The cache is shared by all guest threads of decision 0147/0122: they are cooperative (ucontext, or JSPI stacks
 * in the wasm build) and switch only inside the runtime's waiting/yielding calls and ss_progress_slice(), never between the two stores of a fill, so no lock is needed; real parallel threads would need one cache each.
 * SS_DISPATCH_CACHE_BITS (12): log2 of the number of lines of 16 bytes (wasm32: also 16, the va is 64-bit).
 * The line is chosen by bits 4.. of the VA (va & 0xFFF0 is the byte offset of the line: one AND); measured on the real engine (docs/decisions/0163-dispatch-speedup.md): 84 distinct targets in the steady main window, 3,763 until the first idle, simulated miss rate of this index with 4096 lines 0.002% and 0.077%. */
#define SS_DISPATCH_CACHE_BITS 12
#define SS_DISPATCH_CACHE_HASH(va) (((va) >> 4) & ((1u << SS_DISPATCH_CACHE_BITS) - 1u))
typedef struct {
    uint64_t va;
    void (*fn)(void);
} ss_dispatch_line;
_Thread_local __attribute__((weak)) ss_dispatch_line ss_dispatch_cache[1u << SS_DISPATCH_CACHE_BITS];

/* The binary search of the old ss_dispatch: the row whose va is exactly `va`, or NULL. Fills the cache line of a found row that has a function. */
static inline __attribute__((noinline)) const ss_fn_entry *ss_dispatch_find(uint64_t va) {
    uint64_t lo = 0, hi = ss_dispatch_count;
    while (lo < hi) {
        uint64_t mid = lo + (hi - lo) / 2;
        if (ss_dispatch_table[mid].va < va) {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    if (lo >= ss_dispatch_count || ss_dispatch_table[lo].va != va) return 0;
    if (ss_dispatch_table[lo].fn) {
        ss_dispatch_line *e = &ss_dispatch_cache[SS_DISPATCH_CACHE_HASH(va)];
        e->fn = ss_dispatch_table[lo].fn;
        e->va = va;
    }
    return &ss_dispatch_table[lo];
}


/* Pure-WASM core-module and separate-plugin dispatch: returns 1 if a module owns `va` (and executed it when count_progress is 0 or 1;
 * count_progress == 2 is a query-only presence check that returns 1 without executing). Weak so native builds need not define them. */
int ss_direct_call(uint32_t va, int count_progress) __attribute__((weak));
int ss_xmod_dispatch(uint32_t va, int count_progress) __attribute__((weak));
int ss_xmod_sync(void) __attribute__((weak));
void ss_interp_call(uint64_t va) __attribute__((weak));

static inline void ss_xmod_call_direct(uint64_t va) {
    if ((va >> 32) == 0 && ss_xmod_dispatch) {
        if (ss_xmod_dispatch((uint32_t)va, 0)) return;
        if (ss_xmod_sync && ss_xmod_sync() && ss_xmod_dispatch((uint32_t)va, 0)) return;
    }
    ss_dispatch_stop(va);
}

static inline int ss_dispatch_has(uint64_t va) {
    if ((va >> 32) == 0 && ss_direct_call && ss_direct_call((uint32_t)va, 2)) return 1;
    if ((va >> 32) == 0 && ss_xmod_dispatch && ss_xmod_dispatch((uint32_t)va, 2)) return 1;
    return ss_dispatch_find(va) != 0;
}

/* The one place where every indirect call of the guest ends (the progress counter and the slice call below are counted by wall_fr20): landing, lookup of the function (cache + O(1) direct wasm / xmod / binary search), progress counter, hook, call. */
static inline void ss_dispatch_core(uint64_t va, int check_landing, int count_progress) {
    void (*fn)(void);
    if (check_landing && __builtin_expect(ss_landing_top != 0, 0)) ss_landing_try(va);
    if (__builtin_expect(ss_plugin_top != 0 || (va >= ss_realmod_span_lo && va < ss_realmod_span_hi), 0) && ss_plugin_boundary && ss_plugin_boundary(va, count_progress)) return;
    if ((va >> 32) == 0) {
        if (ss_direct_call && ss_direct_call((uint32_t)va, count_progress)) return;
        if (ss_xmod_dispatch && ss_xmod_dispatch((uint32_t)va, count_progress)) return;
    }
    {
        const ss_dispatch_line *e = &ss_dispatch_cache[SS_DISPATCH_CACHE_HASH(va)];
        if (__builtin_expect(e->va == va && e->fn != 0, 1)) {
            fn = e->fn;
        } else {
            const ss_fn_entry *row = ss_dispatch_find(va);
            if (!row) {
                if ((va >> 32) == 0 && ss_xmod_dispatch && ss_xmod_sync && ss_xmod_sync() && ss_xmod_dispatch((uint32_t)va, count_progress)) return;
                ss_dispatch_miss(va);
                return;
            }
            fn = row->fn;
        }
    }
    if (count_progress && __builtin_expect(!ss_is_os_worker && ++ss_progress_count >= ss_progress_limit, 0) && ss_progress_slice) ss_progress_slice();
    if (ss_dispatch_hook) {
        ss_dispatch_hook(va, fn);
        return;
    }
    fn();
}

static inline void ss_dispatch(uint64_t va) {
    ss_dispatch_core(va, 1, 1);
}

static inline void ss_dispatch_nolanding(uint64_t va) {
    ss_dispatch_core(va, 0, 0);
}

static inline void ss_loop_tick(void) {
    if (__builtin_expect(!ss_is_os_worker && ++ss_loop_count >= ss_loop_limit, 0) && ss_loop_slice) ss_loop_slice();
}

/* #1393: the back edge of a spin-wait (a loop with a pause, fe-lift). A spinning thread waits for another thread to release what it holds: inside a callback it gives the processor after a long spin
 * (ss_spin_slice, SS_SPIN_DEEP_BACKEDGES); ss_loop_slice keeps the depth rule for every other loop. Counted in ss_loop_count like ss_loop_tick. */
void ss_spin_slice(void) __attribute__((weak));
static inline void ss_spin_tick(void) {
    if (__builtin_expect(!ss_is_os_worker && ++ss_loop_count >= ss_loop_limit, 0) && ss_spin_slice) ss_spin_slice();
}

#endif
