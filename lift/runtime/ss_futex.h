/* Atomic futex spinlock and wait/notify primitives for multi-worker shared WASM linear memory.
 * Internal locks protect short, non-yielding runtime critical sections, including
 * those reached by synchronous host calls. Guest waits are separate: on the
 * cooperative Worker they may suspend to serve a pthread's OPFS request. */
#pragma once

#include <stdint.h>

int ss_futex_wait32(uint32_t *addr, uint32_t expected, int64_t timeout_ns) __attribute__((weak));
int ss_futex_wait32_sync(uint32_t *addr, uint32_t expected, int64_t timeout_ns) __attribute__((weak));
int ss_futex_notify(uint32_t *addr, uint32_t count) __attribute__((weak));
void ss_os_wake_main(void) __attribute__((weak));
int ss_xmod_sync(void) __attribute__((weak));

/* 3-state futex mutex: 0 = unlocked, 1 = locked (uncontended), 2 = locked (waiters present). */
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
