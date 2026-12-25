/* The guest's structured exception handling (docs/decisions/0132-seh-s1.md, PROVISIONAL). Native; the wasm build compiles it and needs SJLJ=wasm + SS_LANDING_FORCE.
 *
 * What runs: the guest's own language-specific handler (FLEngine's Delphi handler, RVA 0x112c0), called by this file as the operating system calls it (S1a):
 * RaiseException builds an EXCEPTION_RECORD, walks the guest frames with the UNWIND_INFO of the image's .pdata (virtual unwind), and calls the handler of each
 * frame that has UNW_FLAG_EHANDLER (pass 1); the handler, on a match, calls RtlUnwindEx, which walks the frames again and calls the handler of each frame that has
 * UNW_FLAG_UHANDLER with EXCEPTION_UNWINDING (pass 2; the guest's finally funclets run there), and then continues at TargetIp in the TargetFrame with the registers of
 * that frame (callee-saved ones unwound) and rax = ReturnValue. What is not modelled: the operating system's dispatcher frames (KiUserExceptionDispatcher), vectored
 * handlers, the debugger notification, hardware exceptions, an exception that crosses a host callback (ss_call_guest), a second exception while one is dispatched.
 *
 * The C side of "continue in the frame": ss-wasmgen emits, for every function of a direct module that has an except landing (found in the image's .pdata by ss_decode::seh), an entry wrapper
 *   void f_P(void) { ss_seh_reg sr; ss_seh_enter(&sr, P); if (SS_SEH_SETJMP(&sr) == 0) { fb_P(); } else { ss_seh_land(&sr); } ss_seh_leave(&sr); }
 * (fb_P is the body) and makes each landing L a function f_L. RtlUnwindEx finds the registration of the TargetFrame by (function, the stack address of its return
 * address), drops the registrations above it, and longjmps to it; ss_seh_land loads the registers and runs f_L inside the wrapper's C frame. */
#ifndef SS_SEH_H
#define SS_SEH_H

#include <stddef.h>
#include <stdint.h>

#include "ss_dispatch.h"

typedef struct ss_seh_reg {
    struct ss_seh_reg *prev;
    uint64_t func;      /* BeginAddress of the function's RUNTIME_FUNCTION as a VA = the entry VA */
    uint64_t entry_sp;  /* R[4] at the entry: the address of the return address */
    ss_landing *landing; /* ss_landing_top at the entry (decision 0100) */
    unsigned cbdepth;   /* ss_callback_depth() at the entry */
    size_t tdepth;      /* trace_depth() at the entry (the harness's shadow stack; 0 without one) */
    unsigned thread;    /* ss_thread_current() at the entry */
    struct ss_plugin_guard *plugin; /* ss_plugin_top at the entry (Issue #2515): a landing restores the plugin call that the frame belongs to, also after a host callback in between */
    uint64_t land_ip;   /* set by RtlUnwindEx before the jump */
    jmp_buf jb;
} ss_seh_reg;

#define SS_SEH_SETJMP(r) _setjmp((r)->jb)

/* Registers the running function (entry VA `func`, the guest's R[4] at its entry). */
void ss_seh_enter(ss_seh_reg *r, uint64_t func);
static inline void ss_seh_leave(ss_seh_reg *r) { ss_seh_top = r->prev; }
/* Loads the registers of the landing (the unwound ones of the TargetFrame, rax = ReturnValue). */
void ss_seh_restore(ss_seh_reg *r);
static inline void ss_seh_land(ss_seh_reg *r) {
    ss_seh_restore(r);
    ss_dispatch(r->land_ip);
}

/* The state of the exception being dispatched on a thread (a pointer to a local of RaiseException's frame; NULL when none). Switched with the thread (ss_thread.c). */
struct ss_seh_disp;
_Thread_local __attribute__((weak)) struct ss_seh_disp *ss_seh_cur = 0;

/* kernel32!RaiseException / ntdll!RtlUnwindEx, reached through ss_proc.c (weak references there: a program that does not link ss_seh.c keeps the named stops of
 * decisions 0020 and 0078). Neither returns. */
void ss_seh_raise(void) __attribute__((noreturn));
void ss_seh_unwind_ex(void) __attribute__((noreturn));
/* ntdll!RtlPcToFileHeader, also reached through ss_proc.c (a weak reference there; without ss_seh.c it keeps the stop by name). It returns: R[0] and *R[2] hold the base of the image that contains R[1]. */
void ss_seh_pc_to_file_header(void);

/* For tests: the number of frames the last dispatch walked in pass 1, and the number of handler calls of the last pass 2. */
unsigned ss_seh_stat_frames(void);
unsigned ss_seh_stat_unwind_calls(void);
/* For tests: replaces the image table by the bases of n PE images (any number: the table grows). */
void ss_seh_set_images(const uint64_t *bases, unsigned n);

/* Pure-WASM entry wrappers for SEH-guarded functions and setjmp landings (native Wasm EH _setjmp in C). */
void ss_seh_run(uint64_t func_va);
void ss_landing_run(uint64_t land_va);

#endif
