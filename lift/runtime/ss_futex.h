/* Atomic futex spinlock and wait/notify primitives for multi-worker shared WASM linear memory.
 * On wasm32 (ss_thread_wasm.c) OS workers use hardware wait/notify; the cooperative
 * worker may suspend its wait to serve a pthread's OPFS request. Native builds leave them weak NULL.
 * ss_futex_wait32_sync is the contended wait of an internal lock (ss_spin_lock): it never suspends the JSPI stack. */
#pragma once

#include <stdint.h>

int ss_futex_wait32(uint32_t *addr, uint32_t expected, int64_t timeout_ns) __attribute__((weak));
int ss_futex_wait32_sync(uint32_t *addr, uint32_t expected, int64_t timeout_ns) __attribute__((weak));
int ss_direct_host_entry(void) __attribute__((weak));
int ss_futex_notify(uint32_t *addr, uint32_t count) __attribute__((weak));
void ss_os_wake_main(void) __attribute__((weak));
int ss_xmod_sync(void) __attribute__((weak));

/* 3-state futex mutex: 0 = unlocked, 1 = locked (uncontended), 2 = locked (waiters present).
 * Invariant (internal locks): the lock guards a short table access (ss_class.c, ss_glob.c and ss_sys.c hold it only around the table). Its holder never waits for
 * the event loop of Worker #1 (an OPFS reply, for example) and never makes a guest wait (ss_futex_wait32) while holding it: a guest wait runs after the unlock.
 * So a contended waiter blocks synchronously (ss_futex_wait32_sync). A direct host entry (ss_g3_mouse, ss_desk_scene) is not a WebAssembly.promising entry: a JSPI
 * suspend reached from here throws "trying to suspend without WebAssembly.promising". */
static inline void ss_spin_lock(uint32_t *lk)
{
    uint32_t c = 0u;
    unsigned spins;

    if (__builtin_expect(__atomic_compare_exchange_n(lk, &c, 1u, 0, __ATOMIC_ACQUIRE, __ATOMIC_RELAXED), 1)) return;
    for (;;) {
        for (spins = 0; spins < 64u; spins++) {
            c = 0u;
            if (__atomic_compare_exchange_n(lk, &c, 2u, 0, __ATOMIC_ACQUIRE, __ATOMIC_RELAXED)) return;
        }
        c = 1u;
        (void)__atomic_compare_exchange_n(lk, &c, 2u, 0, __ATOMIC_RELAXED, __ATOMIC_RELAXED);
        if (ss_futex_wait32_sync) {
            (void)ss_futex_wait32_sync(lk, 2u, INT64_C(1000000));
        }
    }
}

static inline void ss_spin_unlock(uint32_t *lk)
{
    if (__atomic_exchange_n(lk, 0u, __ATOMIC_RELEASE) == 2u) {
        if (ss_futex_notify) (void)ss_futex_notify(lk, 1u);
    }
}
