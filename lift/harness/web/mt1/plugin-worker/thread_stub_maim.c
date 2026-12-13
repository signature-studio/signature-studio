/* MAIM (Issue #1806) starts a thread when its class is made. The plugin Worker has no thread switching, so the stack of that thread is refused:
 * CreateThread fails (create_thread_core: ERROR_NOT_ENOUGH_MEMORY), and MAIM goes on without the thread. The rest of thread_stub.c is used as it is. */
#include <stddef.h>

int ss_thread_wasm_stack_alloc(unsigned idx)
{
    (void)idx;
    return 0;
}
