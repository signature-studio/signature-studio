#include <math.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_proc.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

uint64_t R[16];
static uint64_t stack_words[16];
static uint8_t xmm_file[16 * 16];

void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "ss_stop %s %s\n", api, why);
    exit(2);
}

void ss_stop_process_end(const char *api, const char *why)
{
    fprintf(stderr, "ss_stop_process_end %s %s\n", api, why);
    exit(2);
}

void ss_warn(const char *api, uint64_t value)
{
    (void)api;
    (void)value;
}

/* The errno cell of ss_ucrt_stdio.c (the harness links ss_ucrt.c alone, so the cell is a stand-in with the same rule). */
static int harness_errno;

void ss_ucrt_set_errno(int e)
{
    harness_errno = e;
}

int ss_ucrt_errno(void)
{
    return harness_errno;
}

void ss_imp__errno(void)
{
    R[0] = (uint64_t)(uintptr_t)&harness_errno;
}

/* The GetLastError cell of ss_imports.c (ss_set_last_error and ss_get_last_error): a failing Win32 call sets it, and __doserrno reads it. */
static uint32_t harness_last_error;

void ss_set_last_error(uint32_t code)
{
    harness_last_error = code;
}

uint32_t ss_get_last_error(void)
{
    return harness_last_error;
}

size_t ss_w_len(const uint16_t *s)
{
    size_t n = 0;

    while (s[n]) n++;
    return n;
}

void *ss_xmm_native_ptr(void)
{
    return xmm_file;
}

/* The environment table starts with SS_TEST = "val". ss_imp_SetEnvironmentVariableW (the stand-in of ss_env.c's, which stops on a deletion of a variable that
 * is not there, as ss_env.c does) changes it; names are compared without case, as ss_env.c compares them. */
#define HARNESS_ENV_SLOTS 8
#define HARNESS_ENV_UNITS 40
struct harness_env {
    int used;
    uint16_t name[HARNESS_ENV_UNITS];
    uint16_t value[HARNESS_ENV_UNITS];
};
static struct harness_env env_table[HARNESS_ENV_SLOTS] = {
    { 1, { 'S', 'S', '_', 'T', 'E', 'S', 'T', 0 }, { 'v', 'a', 'l', 0 } },
};

static uint16_t harness_fold(uint16_t c)
{
    return c >= 'A' && c <= 'Z' ? (uint16_t)(c + ('a' - 'A')) : c;
}

static struct harness_env *harness_env_find(const uint16_t *name)
{
    size_t i, k;

    for (i = 0; i < HARNESS_ENV_SLOTS; i++) {
        struct harness_env *e = &env_table[i];

        if (!e->used) continue;
        for (k = 0; harness_fold(e->name[k]) == harness_fold(name[k]); k++) {
            if (name[k] == 0) return e;
        }
    }
    return NULL;
}

const uint16_t *ss_env_get(const uint16_t *name)
{
    struct harness_env *e = harness_env_find(name);

    return e ? e->value : NULL;
}

/* The generation of the table counts each store and each deletion, as the generation of ss_env.c does. */
static uint64_t harness_env_gen;

uint64_t ss_env_generation(void)
{
    return harness_env_gen;
}

void ss_imp_SetEnvironmentVariableW(void)
{
    const uint16_t *name = (const uint16_t *)(uintptr_t)R[1];
    const uint16_t *value = (const uint16_t *)(uintptr_t)R[2];
    struct harness_env *e = harness_env_find(name);
    size_t i;

    if (value == NULL) {
        if (e == NULL) ss_stop("SetEnvironmentVariableW", "deleting a variable that is not there");
        e->used = 0;
        harness_env_gen++;
        R[0] = 1;
        return;
    }
    if (e == NULL) {
        for (i = 0; i < HARNESS_ENV_SLOTS && env_table[i].used; i++) ;
        if (i == HARNESS_ENV_SLOTS) ss_stop("SetEnvironmentVariableW", "the harness table is full");
        e = &env_table[i];
    }
    for (i = 0; name[i] != 0; i++) {
        if (i == HARNESS_ENV_UNITS - 1) ss_stop("SetEnvironmentVariableW", "name too long for the harness table");
        e->name[i] = name[i];
    }
    e->name[i] = 0;
    for (i = 0; value[i] != 0; i++) {
        if (i == HARNESS_ENV_UNITS - 1) ss_stop("SetEnvironmentVariableW", "value too long for the harness table");
        e->value[i] = value[i];
    }
    e->value[i] = 0;
    e->used = 1;
    harness_env_gen++;
    R[0] = 1;
}

/* GetEnvironmentStringsW builds the block of the table, as ss_env.c builds its block: "name=value" of each used variable, each NUL-terminated, then the
 * NUL that ends the block. The block is malloc'd, and FreeEnvironmentStringsW frees it. Only one block is live at a time: the runtime frees a block
 * before it takes another. */
static uint16_t *harness_block;

void ss_imp_GetEnvironmentStringsW(void)
{
    size_t i, k, total = 1, at = 0;

    if (harness_block) ss_stop("GetEnvironmentStringsW", "the block of an earlier call is still live");
    for (i = 0; i < HARNESS_ENV_SLOTS; i++) {
        if (env_table[i].used) total += ss_w_len(env_table[i].name) + 1 + ss_w_len(env_table[i].value) + 1;
    }
    harness_block = malloc(total * sizeof *harness_block);
    if (!harness_block) ss_stop("GetEnvironmentStringsW", "out of memory");
    for (i = 0; i < HARNESS_ENV_SLOTS; i++) {
        struct harness_env *e = &env_table[i];

        if (!e->used) continue;
        for (k = 0; e->name[k]; k++) harness_block[at++] = e->name[k];
        harness_block[at++] = '=';
        for (k = 0; e->value[k]; k++) harness_block[at++] = e->value[k];
        harness_block[at++] = 0;
    }
    harness_block[at] = 0;
    R[0] = (uint64_t)(uintptr_t)harness_block;
}

void ss_imp_FreeEnvironmentStringsW(void)
{
    if (R[1] == 0 || R[1] != (uint64_t)(uintptr_t)harness_block) {
        ss_stop("FreeEnvironmentStringsW", "a pointer that GetEnvironmentStringsW did not return (or that was already freed)");
    }
    free(harness_block);
    harness_block = NULL;
    R[0] = 1;
}

/* The current directory is "C:\" (3 units). The answers are those of the page: the length without the NUL when the buffer holds it, else the size needed
 * with the NUL, and the buffer is then left alone. */
void ss_imp_GetCurrentDirectoryW(void)
{
    static const uint16_t cwd[] = { 'C', ':', '\\' };
    uint32_t size = (uint32_t)R[1];
    uint16_t *buf = (uint16_t *)(uintptr_t)R[2];
    size_t i;

    if (size > 3) {
        for (i = 0; i < 3; i++) buf[i] = cwd[i];
        buf[3] = 0;
        R[0] = 3;
        return;
    }
    R[0] = 4;
}

/* The clock starts at 2000-01-01T00:00:05Z (946684805 seconds from 1970). A test moves it on by changing harness_now (100-ns units, as FILETIME). */
static uint64_t harness_now = UINT64_C(125911584000000000) + UINT64_C(50000000);

uint64_t ss_time_now_filetime(void)
{
    return harness_now;
}

/* ss_call_guest records each guest call by its VA and by rcx (the first argument), and answers 0. */
#define CALLS_MAX 128
static uint64_t calls[CALLS_MAX];
static unsigned ncalls;
static uint64_t last_rcx;

uint64_t ss_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9)
{
    (void)rdx;
    (void)r8;
    (void)r9;
    if (ncalls < CALLS_MAX) calls[ncalls] = va;
    ncalls++;
    last_rcx = rcx;
    return 0;
}

void ss_imp__set_abort_behavior(void);
void ss_imp__set_thread_local_invalid_parameter_handler(void);
void ss_imp_wcschr(void);
void ss_imp_wcsrchr(void);
void ss_imp__wcsicmp(void);
void ss_imp_wcscmp(void);
void ss_imp_wcscoll(void);
void ss_imp_wcsncmp(void);
void ss_imp_wcsnlen(void);
void ss_imp_wcsxfrm(void);
void ss_imp_wcstok_s(void);
void ss_imp_wcscat_s(void);
void ss_imp_wcscpy_s(void);
void ss_imp_wcsncpy_s(void);
void ss_imp_strtol(void);
void ss_imp_strtoul(void);
void ss_imp_wcstol(void);
void ss_imp__errno(void);
void ss_imp__getch(void);
void ss_imp__getwch(void);
void ss_imp__getche(void);
void ss_imp__ungetch(void);
void ss_imp__ungetwch(void);
void ss_imp__putch(void);
void ss_imp__putwch(void);
void ss_imp___p__wenviron(void);
void ss_imp__cwait(void);
void ss_imp__wexecv(void);
void ss_imp__wexecve(void);
void ss_imp__wspawnv(void);
void ss_imp__wspawnve(void);
void ss_imp__wsystem(void);
void ss_imp__getpid(void);
void ss_imp__getwche(void);
void ss_imp___daylight(void);
void ss_imp_strerror(void);
void ss_imp___sys_errlist(void);
void ss_imp___sys_nerr(void);
void ss_imp___doserrno(void);
void ss_imp___timezone(void);
void ss_imp___fpe_flt_rounds(void);
void ss_imp__wputenv(void);
void ss_imp__wputenv_s(void);
void ss_imp__wgetenv(void);
void ss_imp__wgetcwd(void);
void ss_imp__stricmp(void);
void ss_imp_strrchr(void);
void ss_imp_strcspn(void);
void ss_imp_strpbrk(void);
void ss_imp_strncpy(void);
void ss_imp__heapmin(void);
void ss_imp_setlocale(void);
void ss_imp_isalnum(void);
void ss_imp_isdigit(void);
void ss_imp_isxdigit(void);
void ss_imp_tolower(void);
void ss_imp_toupper(void);
void ss_imp_signal(void);
void ss_imp_raise(void);
void ss_imp_clock(void);
void ss_imp__time64(void);
void ss_imp__tzset(void);
void ss_imp__exit(void);

static uint64_t ptr(const void *p) { return (uint64_t)(uintptr_t)p; }

static int32_t ret_int(void)
{
    return (int32_t)(uint32_t)R[0];
}

static void run(void (*f)(void), uint64_t a, uint64_t b, uint64_t c, uint64_t d)
{
    R[1] = a;
    R[2] = b;
    R[8] = c;
    R[9] = d;
    f();
}

/* A UTF-16 copy of the ASCII string s, for an argument of a wide function. The copies rotate through a few static buffers, so that the two arguments of
 * one call do not share a buffer. */
static uint16_t *wz(const char *s)
{
    static uint16_t bufs[4][64];
    static unsigned next;
    uint16_t *b = bufs[next++ % 4];
    size_t i;

    for (i = 0; s[i]; i++) b[i] = (uint8_t)s[i];
    b[i] = 0;
    return b;
}

/* Whether the UTF-16 string at the guest address p is the ASCII string s (a NULL p is not). */
static int wide_is(uint64_t p, const char *s)
{
    const uint16_t *w = (const uint16_t *)(uintptr_t)p;
    size_t i;

    if (p == 0) return 0;
    for (i = 0; s[i]; i++) {
        if (w[i] != (uint8_t)s[i]) return 0;
    }
    return w[i] == 0;
}

static void *test_worker_invalid_parameter_handler(void *unused)
{
    (void)unused;
    run(ss_imp__set_thread_local_invalid_parameter_handler, 0x66, 0, 0, 0);
    CHECK(R[0] == 0);
    run(ss_imp__set_thread_local_invalid_parameter_handler, 0, 0, 0, 0);
    CHECK(R[0] == 0x66);
    return NULL;
}

static void test_runtime_state(void)
{
    pthread_t worker;
    run(ss_imp__set_abort_behavior, 0, 2, 0, 0);
    CHECK(R[0] == 3);
    run(ss_imp__set_abort_behavior, 0, 2, 0, 0);
    CHECK(R[0] == 1);
    run(ss_imp__set_abort_behavior, 2, 2, 0, 0);
    CHECK(R[0] == 1);
    run(ss_imp__set_abort_behavior, 0, 0xFFFFFFFFu, 0, 0);
    CHECK(R[0] == 3);

    run(ss_imp__set_thread_local_invalid_parameter_handler, 0x55, 0, 0, 0);
    CHECK(R[0] == 0);
    CHECK(pthread_create(&worker, NULL, test_worker_invalid_parameter_handler, NULL) == 0);
    CHECK(pthread_join(worker, NULL) == 0);
    run(ss_imp__set_thread_local_invalid_parameter_handler, 0, 0, 0, 0);
    CHECK(R[0] == 0x55);
}

static void test_wide_strings(void)
{
    static const uint16_t abc[] = { 'a', 'b', 'c', 0 };
    static const uint16_t abd[] = { 'a', 'b', 'd', 0 };
    static const uint16_t upper[] = { 'A', 'B', 'C', 0 };
    static uint16_t csv[] = { 'a', ',', 'b', ',', ',', 'c', 0 };
    static const uint16_t comma[] = { ',', 0 };
    static const uint16_t cat[] = { 'a', 'b', 'c', 'a', 'b', 'd', 0 };
    uint16_t buf[8], work[16];
    uint64_t ctx = 0;

    memset(work, 0, sizeof work);
    memset(buf, 0, sizeof buf);
    run(ss_imp_wcscmp, ptr(abc), ptr(abd), 0, 0);
    CHECK(ret_int() < 0);
    run(ss_imp_wcscoll, ptr(abd), ptr(abc), 0, 0);
    CHECK(ret_int() > 0);
    run(ss_imp_wcsncmp, ptr(abc), ptr(abd), 2, 0);
    CHECK(ret_int() == 0);
    run(ss_imp__wcsicmp, ptr(abc), ptr(upper), 0, 0);
    CHECK(ret_int() == 0);

    run(ss_imp_wcschr, ptr(abc), 'b', 0, 0);
    CHECK(R[0] == ptr(abc) + 2);
    run(ss_imp_wcsrchr, ptr(csv), ',', 0, 0);
    CHECK(R[0] == ptr(csv) + 8);
    run(ss_imp_wcschr, ptr(abc), 'z', 0, 0);
    CHECK(R[0] == 0);

    run(ss_imp_wcsnlen, ptr(abc), 10, 0, 0);
    CHECK(R[0] == 3);
    run(ss_imp_wcsnlen, ptr(abc), 2, 0, 0);
    CHECK(R[0] == 2);

    run(ss_imp_wcsxfrm, ptr(buf), ptr(abc), 8, 0);
    CHECK(R[0] == 3 && memcmp(buf, abc, sizeof abc) == 0);

    run(ss_imp_wcstok_s, ptr(csv), ptr(comma), ptr(&ctx), 0);
    CHECK(R[0] == ptr(csv) && csv[1] == 0);
    run(ss_imp_wcstok_s, 0, ptr(comma), ptr(&ctx), 0);
    CHECK(R[0] == ptr(csv) + 4 && csv[3] == 0);
    run(ss_imp_wcstok_s, 0, ptr(comma), ptr(&ctx), 0);
    CHECK(R[0] == ptr(csv) + 10);
    run(ss_imp_wcstok_s, 0, ptr(comma), ptr(&ctx), 0);
    CHECK(R[0] == 0);

    run(ss_imp_wcscat_s, ptr(work), 16, ptr(abc), 0);
    CHECK(R[0] == 0);
    run(ss_imp_wcscat_s, ptr(work), 16, ptr(abd), 0);
    CHECK(R[0] == 0 && memcmp(work, cat, sizeof cat) == 0);
    run(ss_imp_wcscpy_s, ptr(buf), 3, ptr(abc), 0);
    CHECK(R[0] == 34 && buf[0] == 0);
    run(ss_imp_wcscpy_s, ptr(buf), 4, ptr(abc), 0);
    CHECK(R[0] == 0 && memcmp(buf, abc, sizeof abc) == 0);

    run(ss_imp_wcsncpy_s, ptr(buf), 8, ptr(abc), 2);
    CHECK(R[0] == 0 && buf[0] == 'a' && buf[1] == 'b' && buf[2] == 0);
    run(ss_imp_wcsncpy_s, ptr(buf), 3, ptr(abc), (uint64_t)-1);
    CHECK(R[0] == 80 && buf[0] == 'a' && buf[1] == 'b' && buf[2] == 0);
    run(ss_imp_wcsncpy_s, ptr(buf), 8, ptr(abc), (uint64_t)-1);
    CHECK(R[0] == 0 && memcmp(buf, abc, sizeof abc) == 0);
    run(ss_imp_wcsncpy_s, ptr(buf), 2, ptr(abc), 2);
    CHECK(R[0] == 34);

    buf[0] = 'z';
    run(ss_imp_wcscpy_s, ptr(buf), 4, 0, 0);
    CHECK(R[0] == 22 && buf[0] == 0);
    buf[0] = 'z';
    run(ss_imp_wcsncpy_s, ptr(buf), 4, 0, 2);
    CHECK(R[0] == 22 && buf[0] == 0);
    buf[0] = 'z';
    run(ss_imp_wcscat_s, ptr(buf), 4, 0, 0);
    CHECK(R[0] == 22 && buf[0] == 0);
}

static int *errno_cell(void)
{
    run(ss_imp__errno, 0, 0, 0, 0);
    return (int *)(uintptr_t)R[0];
}

static int errno_value(void)
{
    return *errno_cell();
}

static void test_convert(void)
{
    char *end = NULL;
    uint16_t *wend = NULL;
    static const uint16_t num[] = { '1', '2', '3', 'x', 0 };
    static const uint16_t neg[] = { '-', '1', '0', 0 };
    static const uint16_t big[] = { '9', '9', '9', '9', '9', '9', '9', '9', '9', '9', '9', 0 };
    static const char spaced[] = "  -0x1F rest";
    static const char word[] = "abc";
    static const char digits[] = "12";

    run(ss_imp_strtol, ptr(spaced), ptr(&end), 0, 0);
    CHECK(R[0] == (uint32_t)-31);
    CHECK(end == spaced + 7);
    run(ss_imp_strtol, ptr("077"), 0, 0, 0);
    CHECK(R[0] == 63);
    run(ss_imp_strtoul, ptr("4294967295"), 0, 10, 0);
    CHECK(R[0] == 0xFFFFFFFFu);
    *errno_cell() = 0;
    run(ss_imp_strtol, ptr("99999999999"), 0, 10, 0);
    CHECK(R[0] == 0x7FFFFFFFu);
    CHECK(errno_value() == 34);
    *errno_cell() = 0;
    run(ss_imp_strtol, ptr("-99999999999"), 0, 10, 0);
    CHECK(R[0] == 0x80000000u);
    CHECK(errno_value() == 34);
    *errno_cell() = 0;
    run(ss_imp_strtoul, ptr("4294967296"), 0, 10, 0);
    CHECK(R[0] == 0xFFFFFFFFu);
    CHECK(errno_value() == 34);
    *errno_cell() = 0;
    run(ss_imp_wcstol, ptr(big), 0, 10, 0);
    CHECK(R[0] == 0x7FFFFFFFu);
    CHECK(errno_value() == 34);
    *errno_cell() = 0;
    run(ss_imp_strtol, ptr("-2147483648"), 0, 10, 0);
    CHECK(R[0] == 0x80000000u);
    CHECK(errno_value() == 0);
    run(ss_imp_strtoul, ptr("-1"), 0, 10, 0);
    CHECK(R[0] == 0xFFFFFFFFu);
    CHECK(errno_value() == 0);
    run(ss_imp_strtol, ptr(word), ptr(&end), 10, 0);
    CHECK(R[0] == 0 && end == word);
    run(ss_imp_strtol, ptr(digits), ptr(&end), 37, 0);
    CHECK(R[0] == 0 && end == digits);
    run(ss_imp_strtol, ptr("zz"), 0, 36, 0);
    CHECK(R[0] == (uint32_t)(35 * 36 + 35));
    run(ss_imp_wcstol, ptr(num), ptr(&wend), 10, 0);
    CHECK(R[0] == 123 && wend == num + 3);
    run(ss_imp_wcstol, ptr(neg), 0, 10, 0);
    CHECK(R[0] == (uint32_t)-10);
}

static void test_ctype(void)
{
    run(ss_imp_isalnum, 'a', 0, 0, 0);
    CHECK(ret_int() == 1);
    run(ss_imp_isalnum, '_', 0, 0, 0);
    CHECK(ret_int() == 0);
    run(ss_imp_isalnum, 0x100, 0, 0, 0);
    CHECK(ret_int() == 0);
    run(ss_imp_isdigit, '7', 0, 0, 0);
    CHECK(ret_int() == 1);
    run(ss_imp_isdigit, 'a', 0, 0, 0);
    CHECK(ret_int() == 0);
    run(ss_imp_isxdigit, 'F', 0, 0, 0);
    CHECK(ret_int() == 1);
    run(ss_imp_isxdigit, 'g', 0, 0, 0);
    CHECK(ret_int() == 0);
    run(ss_imp_tolower, 'A', 0, 0, 0);
    CHECK(R[0] == 'a');
    run(ss_imp_tolower, '1', 0, 0, 0);
    CHECK(R[0] == '1');
    run(ss_imp_toupper, 'z', 0, 0, 0);
    CHECK(R[0] == 'Z');
    run(ss_imp_toupper, 0xFFFFFFFFu, 0, 0, 0);
    CHECK(R[0] == 0xFFFFFFFFu);
}

static void test_narrow_strings(void)
{
    static const char path[] = "a/b/c";
    static const char word[] = "hello, world";
    char buf[8];

    run(ss_imp_strrchr, ptr(path), '/', 0, 0);
    CHECK(R[0] == ptr(path) + 3);
    run(ss_imp_strrchr, ptr(path), 'z', 0, 0);
    CHECK(R[0] == 0);
    run(ss_imp_strrchr, ptr(path), 0, 0, 0);
    CHECK(R[0] == ptr(path) + 5);

    run(ss_imp_strcspn, ptr(word), ptr(",."), 0, 0);
    CHECK(R[0] == 5);
    run(ss_imp_strcspn, ptr(word), ptr(""), 0, 0);
    CHECK(R[0] == 12);

    run(ss_imp_strpbrk, ptr(word), ptr("wd"), 0, 0);
    CHECK(R[0] == ptr(word) + 7);
    run(ss_imp_strpbrk, ptr(word), ptr("xyz"), 0, 0);
    CHECK(R[0] == 0);

    memset(buf, 'x', sizeof buf);
    run(ss_imp_strncpy, ptr(buf), ptr("ab"), 5, 0);
    CHECK(R[0] == ptr(buf) && memcmp(buf, "ab\0\0\0xxx", 8) == 0);
    memset(buf, 'x', sizeof buf);
    run(ss_imp_strncpy, ptr(buf), ptr("abcdef"), 3, 0);
    CHECK(memcmp(buf, "abcxxxxx", 8) == 0);

    run(ss_imp__stricmp, ptr("ABC"), ptr("abc"), 0, 0);
    CHECK(ret_int() == 0);
    run(ss_imp__stricmp, ptr("abc"), ptr("ABD"), 0, 0);
    CHECK(ret_int() < 0);
    run(ss_imp__stricmp, ptr("b"), ptr("ABA"), 0, 0);
    CHECK(ret_int() > 0);
}

static void test_locale_and_heap(void)
{
    run(ss_imp_setlocale, 0, 0, 0, 0);
    CHECK(strcmp((const char *)(uintptr_t)R[0], "C") == 0);
    run(ss_imp_setlocale, 0, ptr("C"), 0, 0);
    CHECK(strcmp((const char *)(uintptr_t)R[0], "C") == 0);
    run(ss_imp_setlocale, 0, ptr("ja-JP"), 0, 0);
    CHECK(R[0] == 0);
    run(ss_imp__heapmin, 0, 0, 0, 0);
    CHECK(R[0] == 0);
}

static void test_environment(void)
{
    run(ss_imp__wgetenv, ptr(wz("SS_TEST")), 0, 0, 0);
    CHECK(wide_is(R[0], "val"));
    run(ss_imp__wgetenv, ptr(wz("ss_test")), 0, 0, 0);
    CHECK(wide_is(R[0], "val"));
    run(ss_imp__wgetenv, ptr(wz("SS_NONE")), 0, 0, 0);
    CHECK(R[0] == 0);
    run(ss_imp__wgetenv, ptr(wz("A=B")), 0, 0, 0);
    CHECK(R[0] == 0);
    run(ss_imp__wgetenv, 0, 0, 0, 0);
    CHECK(R[0] == 0);

    ss_ucrt_set_errno(0);
    run(ss_imp__wputenv, ptr(wz("SS_NEW=hi")), 0, 0, 0);
    CHECK(ret_int() == 0);
    run(ss_imp__wgetenv, ptr(wz("SS_NEW")), 0, 0, 0);
    CHECK(wide_is(R[0], "hi"));
    run(ss_imp__wputenv, ptr(wz("SS_EQ=a=b")), 0, 0, 0);
    CHECK(ret_int() == 0);
    run(ss_imp__wgetenv, ptr(wz("SS_EQ")), 0, 0, 0);
    CHECK(wide_is(R[0], "a=b"));
    run(ss_imp__wputenv, ptr(wz("ss_new=")), 0, 0, 0);
    CHECK(ret_int() == 0);
    run(ss_imp__wgetenv, ptr(wz("SS_NEW")), 0, 0, 0);
    CHECK(R[0] == 0);
    run(ss_imp__wputenv, ptr(wz("SS_MISSING=")), 0, 0, 0);
    CHECK(ret_int() == 0);
    ss_ucrt_set_errno(0);
    run(ss_imp__wputenv, ptr(wz("SS_NOEQ")), 0, 0, 0);
    CHECK(ret_int() == -1 && ss_ucrt_errno() == 22);
    ss_ucrt_set_errno(0);
    run(ss_imp__wputenv, ptr(wz("=x")), 0, 0, 0);
    CHECK(ret_int() == -1 && ss_ucrt_errno() == 22);
    ss_ucrt_set_errno(0);
    run(ss_imp__wputenv, 0, 0, 0, 0);
    CHECK(ret_int() == -1 && ss_ucrt_errno() == 22);

    run(ss_imp__wputenv_s, ptr(wz("SS_S")), ptr(wz("1")), 0, 0);
    CHECK(R[0] == 0);
    run(ss_imp__wgetenv, ptr(wz("SS_S")), 0, 0, 0);
    CHECK(wide_is(R[0], "1"));
    run(ss_imp__wputenv_s, ptr(wz("SS_S")), 0, 0, 0);
    CHECK(R[0] == 0);
    run(ss_imp__wgetenv, ptr(wz("SS_S")), 0, 0, 0);
    CHECK(R[0] == 0);
    run(ss_imp__wputenv_s, ptr(wz("SS_S")), ptr(wz("")), 0, 0);
    CHECK(R[0] == 0);
    run(ss_imp__wputenv_s, ptr(wz("A=B")), ptr(wz("x")), 0, 0);
    CHECK(R[0] == 22);
    run(ss_imp__wputenv_s, 0, ptr(wz("x")), 0, 0);
    CHECK(R[0] == 22);
}

/* __p__wenviron answers the array of the block (each entry a "name=value" string, then a NULL). */
static const uint64_t *wenviron_take(void)
{
    run(ss_imp___p__wenviron, 0, 0, 0, 0);
    return *(const uint64_t *const *)(uintptr_t)R[0];
}

static int wide_equals(const uint16_t *w, const char *s)
{
    size_t i;

    for (i = 0; s[i]; i++) {
        if (w[i] != (uint8_t)s[i]) return 0;
    }
    return w[i] == 0;
}

static int wenviron_has(const uint64_t *env, const char *s)
{
    size_t n;

    for (n = 0; env[n]; n++) {
        if (wide_equals((const uint16_t *)(uintptr_t)env[n], s)) return 1;
    }
    return 0;
}

static size_t harness_used(void)
{
    size_t i, n = 0;

    for (i = 0; i < HARNESS_ENV_SLOTS; i++) n += env_table[i].used ? 1 : 0;
    return n;
}

/* The array lists each used variable once, and the value after '=' is the one _wgetenv gives for the name. */
static void check_wenviron_agrees(const uint64_t *env)
{
    size_t n, k;

    for (n = 0; env[n]; n++) {
        const uint16_t *entry = (const uint16_t *)(uintptr_t)env[n];
        uint16_t name[HARNESS_ENV_UNITS];
        const uint16_t *value;

        for (k = 0; entry[k] != '=' && entry[k] != 0; k++) name[k] = entry[k];
        CHECK(entry[k] == '=');
        name[k] = 0;
        value = ss_env_get(name);
        CHECK(value != NULL && ss_w_len(value) == ss_w_len(entry + k + 1));
        CHECK(memcmp(value, entry + k + 1, ss_w_len(value) * sizeof *value) == 0);
    }
    CHECK(n == harness_used());
}

/* Issue #2743: _wputenv and _wputenv_s change the environment that __p__wenviron's array lists. An array taken after a put has the change, and the
 * array taken after a put that changes nothing is the same array. A change by SetEnvironmentVariableW (the guest's own call) is listed too. */
static void test_wide_environment(void)
{
    const uint64_t *env, *same;

    env = wenviron_take();
    check_wenviron_agrees(env);
    CHECK(wenviron_has(env, "SS_EQ=a=b") && !wenviron_has(env, "SS_NEW=hi"));

    run(ss_imp__wputenv, ptr(wz("SS_AFTER=put")), 0, 0, 0);
    CHECK(ret_int() == 0);
    env = wenviron_take();
    CHECK(wenviron_has(env, "SS_AFTER=put"));
    check_wenviron_agrees(env);

    run(ss_imp__wputenv_s, ptr(wz("SS_S2")), ptr(wz("9")), 0, 0);
    CHECK(R[0] == 0);
    env = wenviron_take();
    CHECK(wenviron_has(env, "SS_S2=9") && wenviron_has(env, "SS_AFTER=put"));
    check_wenviron_agrees(env);

    run(ss_imp__wputenv, ptr(wz("SS_AFTER=")), 0, 0, 0);
    CHECK(ret_int() == 0);
    env = wenviron_take();
    CHECK(!wenviron_has(env, "SS_AFTER=put") && wenviron_has(env, "SS_S2=9"));
    check_wenviron_agrees(env);

    run(ss_imp__wputenv, ptr(wz("SS_AFTER=")), 0, 0, 0);
    CHECK(ret_int() == 0);
    same = wenviron_take();
    CHECK(same == env);
    check_wenviron_agrees(same);

    run(ss_imp_SetEnvironmentVariableW, ptr(wz("SS_SETW")), ptr(wz("api")), 0, 0);
    CHECK(R[0] == 1);
    env = wenviron_take();
    CHECK(wenviron_has(env, "SS_SETW=api") && wenviron_has(env, "SS_S2=9"));
    check_wenviron_agrees(env);

    run(ss_imp_SetEnvironmentVariableW, ptr(wz("SS_SETW")), ptr(wz("changed")), 0, 0);
    CHECK(R[0] == 1);
    env = wenviron_take();
    CHECK(wenviron_has(env, "SS_SETW=changed") && !wenviron_has(env, "SS_SETW=api"));
    check_wenviron_agrees(env);

    run(ss_imp_SetEnvironmentVariableW, ptr(wz("SS_SETW")), 0, 0, 0);
    CHECK(R[0] == 1);
    env = wenviron_take();
    CHECK(!wenviron_has(env, "SS_SETW=changed") && wenviron_has(env, "SS_S2=9"));
    check_wenviron_agrees(env);
}

static void test_cwd(void)
{
    uint16_t buf[8];

    memset(buf, 0xFF, sizeof buf);
    run(ss_imp__wgetcwd, ptr(buf), 4, 0, 0);
    CHECK(R[0] == ptr(buf) && wide_is(ptr(buf), "C:\\"));
    ss_ucrt_set_errno(0);
    run(ss_imp__wgetcwd, ptr(buf), 3, 0, 0);
    CHECK(R[0] == 0 && ss_ucrt_errno() == 34);
    ss_ucrt_set_errno(0);
    run(ss_imp__wgetcwd, ptr(buf), 0, 0, 0);
    CHECK(R[0] == 0 && ss_ucrt_errno() == 34);
    ss_ucrt_set_errno(0);
    run(ss_imp__wgetcwd, 0, 2, 0, 0);
    CHECK(R[0] == 0 && ss_ucrt_errno() == 34);
    run(ss_imp__wgetcwd, 0, 0, 0, 0);
    CHECK(R[0] != 0 && wide_is(R[0], "C:\\"));
    free((void *)(uintptr_t)R[0]);
}

/* Runs f(a) in a child process and returns its exit status, or -1 when the child did not exit. The stand-ins of ss_stop and ss_stop_process_end end the
 * child with status 2, so 2 means that the run was stopped; a call that returns makes the child exit with 0. */
static int stopped_in_child(void (*f)(void), uint64_t a)
{
    int status = 0;
    pid_t pid;

    fflush(NULL);
    pid = fork();
    CHECK(pid >= 0);
    if (pid == 0) {
        run(f, a, 0, 0, 0);
        _exit(0);
    }
    CHECK(waitpid(pid, &status, 0) == pid);
    return WIFEXITED(status) ? WEXITSTATUS(status) : -1;
}

static void test_clock_and_time(void)
{
    int64_t t = 0;

    run(ss_imp_clock, 0, 0, 0, 0);
    CHECK(R[0] == 0);
    harness_now += 25000000;
    run(ss_imp_clock, 0, 0, 0, 0);
    CHECK(R[0] == 2500);
    run(ss_imp__time64, ptr(&t), 0, 0, 0);
    CHECK(R[0] == 946684807 && t == 946684807);
    run(ss_imp__time64, 0, 0, 0, 0);
    CHECK(R[0] == 946684807);
    run(ss_imp__tzset, 0, 0, 0, 0);
    run(ss_imp___timezone, 0, 0, 0, 0);
    CHECK(*(const int32_t *)(uintptr_t)R[0] == 0);
}

static void test_signals_and_exit(void)
{
    uint64_t before;

    run(ss_imp_signal, 2, 0x1234, 0, 0);
    CHECK(R[0] == 0);
    run(ss_imp_signal, 2, 0x5678, 0, 0);
    CHECK(R[0] == 0x1234);
    run(ss_imp_signal, 2, 1, 0, 0);
    CHECK(R[0] == 0x5678);
    ss_ucrt_set_errno(0);
    run(ss_imp_signal, 99, 0x1234, 0, 0);
    CHECK(R[0] == UINT64_MAX && ss_ucrt_errno() == 22);
    ss_ucrt_set_errno(0);
    run(ss_imp_signal, 2, UINT64_MAX, 0, 0);
    CHECK(R[0] == UINT64_MAX && ss_ucrt_errno() == 22);

    before = ncalls;
    run(ss_imp_raise, 2, 0, 0, 0);
    CHECK(R[0] == 0 && ncalls == before);
    run(ss_imp_signal, 4, 0x9000, 0, 0);
    run(ss_imp_raise, 4, 0, 0, 0);
    CHECK(R[0] == 0 && ncalls == before + 1 && calls[ncalls - 1] == 0x9000 && last_rcx == 4);
    ss_ucrt_set_errno(0);
    run(ss_imp_raise, 0, 0, 0, 0);
    CHECK(ret_int() == -1 && ss_ucrt_errno() == 22);

    CHECK(stopped_in_child(ss_imp_raise, 8) == 2);
    CHECK(stopped_in_child(ss_imp__exit, 3) == 2);
}

/* The console (one key pushed back at a time; no key waits), the processes (none is created: ENOSYS, or ECHILD for a wait), strerror and
 * __sys_errlist (the errno messages), __sys_nerr, __p__wenviron (the environment block split at its NULs) and the zero cells. */
static void test_console_processes_messages_and_cells(void)
{
    static const char cmd[] = "cmd";
    const uint64_t *list;

    run(ss_imp__ungetch, 0x41, 0, 0, 0);
    CHECK(R[0] == 0x41);
    run(ss_imp__getch, 0, 0, 0, 0);
    CHECK(R[0] == 0x41);
    run(ss_imp__getch, 0, 0, 0, 0);
    CHECK(R[0] == 0xFFFFFFFFu);
    run(ss_imp__ungetch, 0xFFFFFFFFu, 0, 0, 0);
    CHECK(R[0] == 0xFFFFFFFFu);
    run(ss_imp__ungetch, 0x78, 0, 0, 0);
    CHECK(R[0] == 0x78);
    run(ss_imp__ungetch, 0x79, 0, 0, 0);
    CHECK(R[0] == 0xFFFFFFFFu);
    run(ss_imp__getche, 0, 0, 0, 0);
    CHECK(R[0] == 0x78);
    run(ss_imp__ungetwch, 0x3042, 0, 0, 0);
    CHECK(R[0] == 0x3042);
    run(ss_imp__getwch, 0, 0, 0, 0);
    CHECK(R[0] == 0x3042);
    run(ss_imp__getwch, 0, 0, 0, 0);
    CHECK(R[0] == 0xFFFF);
    run(ss_imp__ungetwch, 0x3043, 0, 0, 0);
    CHECK(R[0] == 0x3043);
    run(ss_imp__getwche, 0, 0, 0, 0);
    CHECK(R[0] == 0x3043);
    run(ss_imp__putch, 'A', 0, 0, 0);
    CHECK(R[0] == 'A');
    run(ss_imp__putwch, 0x3042, 0, 0, 0);
    CHECK(R[0] == 0x3042);

    run(ss_imp__wsystem, 0, 0, 0, 0);
    CHECK(R[0] == 0);
    run(ss_imp__wsystem, ptr(cmd), 0, 0, 0);
    CHECK(R[0] == 0xFFFFFFFFu && ss_ucrt_errno() == 40);
    run(ss_imp__cwait, 0, 0, 0, 0);
    CHECK(R[0] == 0xFFFFFFFFu && ss_ucrt_errno() == 10);
    run(ss_imp__wexecv, ptr(cmd), 0, 0, 0);
    CHECK(R[0] == 0xFFFFFFFFu && ss_ucrt_errno() == 40);
    run(ss_imp__wexecve, ptr(cmd), 0, 0, 0);
    CHECK(R[0] == 0xFFFFFFFFu && ss_ucrt_errno() == 40);
    run(ss_imp__wspawnv, ptr(cmd), 0, 0, 0);
    CHECK(R[0] == 0xFFFFFFFFu && ss_ucrt_errno() == 40);
    run(ss_imp__wspawnve, ptr(cmd), 0, 0, 0);
    CHECK(R[0] == 0xFFFFFFFFu && ss_ucrt_errno() == 40);
    run(ss_imp__getpid, 0, 0, 0, 0);
    CHECK(R[0] == SS_EMULATED_PID);

    run(ss_imp_strerror, 2, 0, 0, 0);
    CHECK(strcmp((const char *)(uintptr_t)R[0], "No such file or directory") == 0);
    run(ss_imp_strerror, 40, 0, 0, 0);
    CHECK(strcmp((const char *)(uintptr_t)R[0], "Function not implemented") == 0);
    run(ss_imp_strerror, 43, 0, 0, 0);
    CHECK(strcmp((const char *)(uintptr_t)R[0], "Unknown error") == 0);
    run(ss_imp___sys_errlist, 0, 0, 0, 0);
    list = (const uint64_t *)(uintptr_t)R[0];
    CHECK(strcmp((const char *)(uintptr_t)list[9], "Bad file descriptor") == 0);
    run(ss_imp___sys_nerr, 0, 0, 0, 0);
    CHECK(*(const int32_t *)(uintptr_t)R[0] == 43);
    run(ss_imp___doserrno, 0, 0, 0, 0);
    CHECK(*(const uint32_t *)(uintptr_t)R[0] == 0);
    ss_set_last_error(2);
    run(ss_imp___doserrno, 0, 0, 0, 0);
    CHECK(*(const uint32_t *)(uintptr_t)R[0] == 2);
    ss_set_last_error(5);
    run(ss_imp___doserrno, 0, 0, 0, 0);
    CHECK(*(const uint32_t *)(uintptr_t)R[0] == 5);
    ss_set_last_error(0);
    run(ss_imp___doserrno, 0, 0, 0, 0);
    CHECK(*(const uint32_t *)(uintptr_t)R[0] == 0);
    run(ss_imp___timezone, 0, 0, 0, 0);
    CHECK(*(const int32_t *)(uintptr_t)R[0] == 0);
    run(ss_imp___daylight, 0, 0, 0, 0);
    CHECK(*(const int32_t *)(uintptr_t)R[0] == 0);
    run(ss_imp___fpe_flt_rounds, 0, 0, 0, 0);
    CHECK(R[0] == 1);

}

int main(void)
{
    R[4] = ptr(stack_words);
    test_runtime_state();
    test_wide_strings();
    test_convert();
    test_ctype();
    test_narrow_strings();
    test_locale_and_heap();
    test_environment();
    test_wide_environment();
    test_cwd();
    test_clock_and_time();
    test_console_processes_messages_and_cells();
    test_signals_and_exit();
    printf("ok\n");
    return 0;
}
