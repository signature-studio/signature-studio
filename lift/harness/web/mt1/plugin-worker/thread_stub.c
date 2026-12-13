/* The JSPI / OS-worker thread switching of the runtime (runtime/ss_thread_wasm.c) requires -matomics and a JS scheduler
 * that the single-threaded plugin worker does not have. The plugin's own threads are run by the harness (vst3a_thread_entry,
 * wraps.txt: CreateThread), so ss_thread_wasm.c is excluded from plugin-worker builds and stubbed here. */
#include <stddef.h>
#include <stdint.h>

#include "ss_env.h"

/* weak: a plug-in build may give its own definition (thread_stub_maim.c, Issue #1806); the other plug-ins keep this stop */
__attribute__((weak)) int ss_thread_wasm_stack_alloc(unsigned idx)
{
    (void)idx;
    ss_stop("thread", "JSPI thread switching is not in the plugin worker");
    return 0;
}
void ss_thread_wasm_stack_free(unsigned idx) { (void)idx; }
size_t ss_thread_wasm_hiwater(unsigned idx) { (void)idx; return 0; }
void ss_thread_wasm_transfer(unsigned from, unsigned to, int from_done)
{
    (void)from; (void)to; (void)from_done;
    ss_stop("thread", "JSPI thread switching is not in the plugin worker");
}
int ss_thread_wasm_os_spawn(unsigned idx, uint32_t *done_futex) { (void)idx; (void)done_futex; return 0; }
void ss_thread_wasm_os_free(unsigned idx) { (void)idx; }

void ss_wasm_thread_init(void) { ss_stop("thread", "JSPI thread switching is not in the plugin worker"); }
void ss_wasm_thread_switch(unsigned from, unsigned to, uintptr_t sp_now, uintptr_t sp_new)
{
    (void)from; (void)to; (void)sp_now; (void)sp_new;
    ss_stop("thread", "JSPI thread switching is not in the plugin worker");
}
void ss_wasm_thread_exit(unsigned to, uintptr_t sp_new)
{
    (void)to; (void)sp_new;
    ss_stop("thread", "JSPI thread switching is not in the plugin worker");
}
void ss_wasm_thread_slot_new(unsigned idx) { (void)idx; ss_stop("thread", "JSPI thread switching is not in the plugin worker"); }

/* the trace of a raised exception (to the log only: the frame handlers of the runtime, ss_seh_raise, run after this) */
void __real_ss_imp_RaiseException(void);
#include <stdio.h>
#include "ss_runtime.h"
void __wrap_ss_imp_RaiseException(void)
{
    uint64_t args = R[9];
    printf("vst: RaiseException code %#x flags %#x nargs %u args %#llx ret %#llx\n", (unsigned)(uint32_t)R[1], (unsigned)(uint32_t)R[2], (unsigned)(uint32_t)R[8], (unsigned long long)args,
           (unsigned long long)ss_ld(R[4], 8));
    if (args && (uint32_t)R[8] >= 4) printf("vst:   info0 %#llx info1 %#llx info2 %#llx info3 %#llx\n", (unsigned long long)ss_ld(args, 8), (unsigned long long)ss_ld(args + 8, 8),
           (unsigned long long)ss_ld(args + 16, 8), (unsigned long long)ss_ld(args + 24, 8));
    __real_ss_imp_RaiseException();
}

