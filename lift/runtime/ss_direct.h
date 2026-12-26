/* Issue #3202: the synchronous guest waits of a direct host entry (the page's call of an engine export, app/src/engine/jspi.ts directEntry). Such an entry is not a
 * WebAssembly.promising frame, so it cannot suspend: its guest waits block the Worker (ss_futex_wait32). The thread a wait needs runs only between entries, never
 * during one, so a wait that nobody ends would freeze the page: the consecutive timed-out waits are counted here, and the entry stops once the limit is reached. */
#pragma once

#include <stdint.h>

/* consecutive timed-out waits of one direct entry (each 1 s to 2 s): the wait can only end when another thread runs, which it cannot during the entry */
#define SS_DIRECT_WAIT_TIMEOUT_LIMIT 5u

/* Records the result of one synchronous wait (0 woken, 1 value changed, 2 timed out, as memory.atomic.wait32 returns it). Returns 1 when the limit is reached. */
static inline int ss_direct_wait_expired(unsigned *timeouts, int wait_result)
{
    if (wait_result != 2) {
        *timeouts = 0;
        return 0;
    }
    return ++*timeouts >= SS_DIRECT_WAIT_TIMEOUT_LIMIT;
}
