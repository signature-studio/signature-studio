/* Atomic futex spinlock and wait/notify primitives for multi-worker shared WASM linear memory.
 * On wasm32 (fle_thread_wasm.c), fle_futex_wait32 and fle_futex_notify execute hardware
 * memory.atomic.wait32 / memory.atomic.notify instructions. Native builds leave them weak NULL. */
#pragma once

#include <stdint.h>

int fle_futex_wait32(uint32_t *addr, uint32_t expected, int64_t timeout_ns) __attribute__((weak));
int fle_futex_notify(uint32_t *addr, uint32_t count) __attribute__((weak));
void fle_os_wake_main(void) __attribute__((weak));
int fle_xmod_sync(void) __attribute__((weak));

/* 3-state futex mutex: 0 = unlocked, 1 = locked (uncontended), 2 = locked (waiters present). */
static inline void fle_spin_lock(uint32_t *lk)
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
        if (fle_futex_wait32) {
            (void)fle_futex_wait32(lk, 2u, INT64_C(1000000));
        }
    }
}

static inline void fle_spin_unlock(uint32_t *lk)
{
    if (__atomic_exchange_n(lk, 0u, __ATOMIC_RELEASE) == 2u) {
        if (fle_futex_notify) (void)fle_futex_notify(lk, 1u);
    }
}
