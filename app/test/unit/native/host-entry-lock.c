/* The internal lock of the class table on the direct host entry (ss_g3_mouse and ss_desk_scene are not WebAssembly.promising entries, Issue #3202), run natively by
 * app/test/unit/host-entry-lock.test.ts. ss_class.c is included, so ss_class_style_of takes ss_class_lk as it does on the host. The lock is held by a stand-in for
 * another thread: a contended wait must be the synchronous one (ss_futex_wait32_sync). ss_futex_wait32 is the guest wait that suspends the cooperative Worker through
 * JSPI (ss_js_coop_futex_wait); reaching it from an internal lock throws "trying to suspend without WebAssembly.promising", so this driver aborts when it is called. */
#include "ss_class.c"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

#define TEST_ATOM ((uint16_t)SS_CLASS_ATOM_FIRST)
#define TEST_STYLE UINT32_C(0x0008)

uint64_t R[16];
static int sync_waits;

void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "UNEXPECTED ss_stop(%s): %s\n", api ? api : "", why ? why : "");
    abort();
}

void ss_warn(const char *api, uint64_t value)
{
    (void)api;
    (void)value;
}

void ss_warn_once(const char *api, const char *why)
{
    (void)api;
    (void)why;
}

int ss_futex_wait32(uint32_t *addr, uint32_t expected, int64_t timeout_ns)
{
    (void)addr;
    (void)expected;
    (void)timeout_ns;
    fprintf(stderr, "FAIL: ss_futex_wait32 (a JSPI suspending wait) was reached from the internal lock ss_class_lk\n");
    abort();
}

/* the stand-in for the holder: it releases the lock while the waiter sleeps, as the holder on another thread does */
int ss_futex_wait32_sync(uint32_t *addr, uint32_t expected, int64_t timeout_ns)
{
    CHECK(addr == &ss_class_lk);
    CHECK(expected == 2u);
    CHECK(timeout_ns > 0);
    sync_waits++;
    __atomic_store_n(&ss_class_lk, 0u, __ATOMIC_RELEASE);
    return 0;
}

void ss_set_last_error(uint32_t code)
{
    (void)code;
}

int ss_w_icmp(const uint16_t *a, size_t an, const uint16_t *b, size_t bn)
{
    size_t i, n = an < bn ? an : bn;

    for (i = 0; i < n; i++) {
        uint16_t x = ss_w_fold(a[i]), y = ss_w_fold(b[i]);

        if (x != y) return x < y ? -1 : 1;
    }
    return an < bn ? -1 : (an > bn ? 1 : 0);
}

uint16_t ss_w_fold(uint16_t c)
{
    return (c >= 'A' && c <= 'Z') ? (uint16_t)(c + ('a' - 'A')) : c;
}

static void add_class(uint16_t atom, uint32_t style)
{
    cls *c;

    tab = calloc(1, sizeof *tab);
    CHECK(tab != NULL);
    tab_cap = 1;
    tab_n = 1;
    c = &tab[0];
    c->atom = atom;
    memcpy(c->wc, &style, 4);
}

int main(void)
{
    uint32_t style = 0;

    add_class(TEST_ATOM, TEST_STYLE);

    __atomic_store_n(&ss_class_lk, 1u, __ATOMIC_RELEASE);
    CHECK(ss_class_style_of(TEST_ATOM, &style));
    CHECK(style == TEST_STYLE);
    CHECK(sync_waits == 1);
    CHECK(__atomic_load_n(&ss_class_lk, __ATOMIC_ACQUIRE) == 0u);

    style = 0;
    CHECK(ss_class_style_of(TEST_ATOM, &style));
    CHECK(style == TEST_STYLE);
    CHECK(sync_waits == 1);
    CHECK(!ss_class_style_of((uint16_t)(TEST_ATOM + 1u), &style));
    printf("ok\n");
    return 0;
}
