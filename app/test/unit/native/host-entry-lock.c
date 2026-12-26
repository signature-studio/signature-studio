/* Exercise the actual window-class lookup used by ss_win_input_view, with a
 * deterministic lock owner and no scheduler or worker timing dependency. */
#include <assert.h>
#include <stdlib.h>

#include "ss_class.c"

static unsigned waits;

int ss_futex_wait32(uint32_t *addr, uint32_t expected, int64_t ns)
{
    (void)addr;
    (void)expected;
    (void)ns;
    abort(); /* the cooperative JSPI import was selected for an internal lock */
}

int ss_futex_wait32_sync(uint32_t *addr, uint32_t expected, int64_t ns)
{
    assert(addr == &ss_class_lk && expected == 2u && ns > 0);
    assert(__atomic_load_n(addr, __ATOMIC_ACQUIRE) == expected);
    if (++waits == 1) return 2; /* a timed-out slice does not acquire the lock */
    __atomic_store_n(addr, 0, __ATOMIC_RELEASE); /* the owner has released it */
    return 0;
}

int main(void)
{
    static cls c = { .atom = SS_CLASS_ATOM_FIRST };
    uint32_t style = 0;
    const uint32_t want = 3;

    tab = &c;
    tab_n = 1;
    memcpy(c.wc, &want, sizeof want);
    __atomic_store_n(&ss_class_lk, 1, __ATOMIC_RELEASE);
    assert(ss_class_style_of(c.atom, &style) && style == want);
    assert(waits == 2 && ss_class_lk == 0);
    return 0;
}
