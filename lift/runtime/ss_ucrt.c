/* The api-ms-win-crt answers that Shared\Python\python312.dll imports and that no other runtime file gives (Issue #2743): the narrow and UTF-16
 * string functions, ctype, strtol, setlocale, the heap's _heapmin,
 * the start-up's _set_abort_behavior and _set_thread_local_invalid_parameter_handler, the time (_time64, _tzset, clock), the signal
 * table (signal, raise), the process id and the current directory, the environment (_wgetenv, _wputenv, _wputenv_s, __p__wenviron), the console
 * (_getch family, _putch family, _ungetch family), the processes (_cwait, _wexecv, _wexecve, _wspawnv, _wspawnve, _wsystem), strerror and the
 * errno messages (__sys_errlist, __sys_nerr), and the cells of __daylight, __timezone (zero) and __doserrno (the OS error). The rows are in
 * lift/harness/seeds/ship6-imports.txt (Issue #2743); TABLE in ss-wasmgen imports_table.rs is not changed for them.
 *
 * Each function is answered here by the rule of its page, over the runtime that exists: the errno is the one of ss_ucrt_stdio.c (ss_ucrt_set_errno),
 * the environment is ss_env.c's table, the process functions follow ss_proc.c, and the time is UTC. ss_ucrt_stdio.c answers the stdio, file and
 * _kbhit functions, and ss_crt_vital.c answers the start-up, the heap and memory functions, the localeconv and the thread end.
 *
 * Convention (as in ss_env.c): arguments in R[1] (rcx), R[2] (rdx), R[8] (r8), R[9] (r9), from the fifth on the guest stack (ss_arg); the result in R[0].
 * A 32-bit int result is written as (uint32_t) so that it reads as eax does. Guest pointers are the host addresses in the wasm build (ss_addr is the identity there), so the strings and cells that a function
 * answers are guest pointers, as HeapAlloc's block is. Strings are read a unit at a time with ss_ld, so a bad pointer stops in ss_addr. The C locale and
 * code page 1252 are assumed: ctype and case folding are ASCII only (ss_locale.c's tables are not used).
 *
 * The errno_t functions (the _s family) return 0 on success, EINVAL (22) or ERANGE (34) on failure, and set the first unit of the destination to 0 on
 * failure (the page's rule for wcscat_s and wcscpy_s). The functions of this file that fail with EINVAL, ERANGE, ENOMEM, ENOSYS or ECHILD set the
 * errno of ss_ucrt_stdio.c, as the CRT does; the _s functions return the code as well. getenv is ss_env.c's and is not in this file. */
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_callback.h"
#include "ss_host.h"
#include "ss_imports.h"
#include "ss_proc.h"
#include "ss_thread.h"
#include "ss_time.h"
#include "ss_ucrt_stdio.h"
#include "ss_vfs.h"



#define UCRT_EINVAL 22u

#define UCRT_ERANGE 34u

#define UCRT_ENOMEM 12u

#define UCRT_STRUNCATE 80u

#define UCRT_TRUNCATE ((uint64_t)-1)

static void ucrt_ret_int(int v) { R[0] = (uint32_t)(int32_t)v; }

static int ucrt_arg_int(uint64_t v) { return (int32_t)(uint32_t)v; }

static uint8_t ucrt_b(uint64_t a) { return (uint8_t)ss_ld(a, 1); }

static uint16_t ucrt_w(uint64_t a) { return (uint16_t)ss_ld(a, 2); }

static int ucrt_b_in(uint64_t set, uint8_t u)
{
    uint64_t k;

    for (k = 0;; k++) {
        uint8_t d = ucrt_b(set + k);
        if (d == 0) return 0;
        if (d == u) return 1;
    }
}

static int ucrt_w_in(uint64_t set, uint16_t u)
{
    uint64_t k;

    for (k = 0;; k++) {
        uint16_t d = ucrt_w(set + 2 * k);
        if (d == 0) return 0;
        if (d == u) return 1;
    }
}

static int ucrt_lower(int c) { return c >= 'A' && c <= 'Z' ? c + ('a' - 'A') : c; }

static int ucrt_upper(int c) { return c >= 'a' && c <= 'z' ? c - ('a' - 'A') : c; }

static int ucrt_isspace(uint32_t c) { return c == ' ' || (c >= '\t' && c <= '\r'); }

void ss_imp__set_abort_behavior(void)
{
    static uint32_t behavior = 0x3u;
    uint32_t flags = (uint32_t)R[1], mask = (uint32_t)R[2], old = behavior;

    behavior = (behavior & ~mask) | (flags & mask);
    R[0] = old;
}

void ss_imp__set_thread_local_invalid_parameter_handler(void)
{
    static _Thread_local uint64_t handler;
    uint64_t old = handler;

    handler = R[1];
    R[0] = old;
}

void ss_imp__heapmin(void)
{
    R[0] = 0;
}

void ss_imp_strrchr(void)
{
    uint64_t p = R[1], hit = 0;
    uint8_t c = (uint8_t)R[2], b;

    for (;; p++) {
        b = ucrt_b(p);
        if (b == c) hit = p;
        if (b == 0) break;
    }
    R[0] = hit;
}

void ss_imp_wcschr(void)
{
    uint64_t p = R[1];
    uint16_t c = (uint16_t)R[2], u;

    for (;; p += 2) {
        u = ucrt_w(p);
        if (u == c) {
            R[0] = p;
            return;
        }
        if (u == 0) break;
    }
    R[0] = 0;
}

void ss_imp_wcsrchr(void)
{
    uint64_t p = R[1], hit = 0;
    uint16_t c = (uint16_t)R[2], u;

    for (;; p += 2) {
        u = ucrt_w(p);
        if (u == c) hit = p;
        if (u == 0) break;
    }
    R[0] = hit;
}

void ss_imp__stricmp(void)
{
    uint64_t a = R[1], b = R[2];
    int x, y;

    for (;; a++, b++) {
        x = ucrt_lower(ucrt_b(a));
        y = ucrt_lower(ucrt_b(b));
        if (x != y || x == 0) break;
    }
    ucrt_ret_int(x - y);
}

void ss_imp__wcsicmp(void)
{
    uint64_t a = R[1], b = R[2];
    int x, y;

    for (;; a += 2, b += 2) {
        x = ucrt_lower(ucrt_w(a));
        y = ucrt_lower(ucrt_w(b));
        if (x != y || x == 0) break;
    }
    ucrt_ret_int(x - y);
}

void ss_imp_wcscmp(void)
{
    uint64_t a = R[1], b = R[2];
    int x, y;

    for (;; a += 2, b += 2) {
        x = ucrt_w(a);
        y = ucrt_w(b);
        if (x != y || x == 0) break;
    }
    ucrt_ret_int(x - y);
}

void ss_imp_wcscoll(void)
{
    ss_imp_wcscmp();
}

void ss_imp_wcsncmp(void)
{
    uint64_t a = R[1], b = R[2], n = R[8], i;
    int x = 0, y = 0;

    for (i = 0; i < n; i++, a += 2, b += 2) {
        x = ucrt_w(a);
        y = ucrt_w(b);
        if (x != y || x == 0) break;
    }
    ucrt_ret_int(n ? x - y : 0);
}

void ss_imp_strcspn(void)
{
    uint64_t s = R[1], reject = R[2], i;
    uint8_t b;

    for (i = 0;; i++) {
        b = ucrt_b(s + i);
        if (b == 0 || ucrt_b_in(reject, b)) break;
    }
    R[0] = i;
}

void ss_imp_strpbrk(void)
{
    uint64_t s = R[1], accept = R[2], p;
    uint8_t b;

    for (p = s;; p++) {
        b = ucrt_b(p);
        if (b == 0) break;
        if (ucrt_b_in(accept, b)) {
            R[0] = p;
            return;
        }
    }
    R[0] = 0;
}

void ss_imp_strncpy(void)
{
    uint64_t dst = R[1], src = R[2], n = R[8], i;
    uint8_t b = 0;
    int done = 0;

    for (i = 0; i < n; i++) {
        if (!done) {
            b = ucrt_b(src + i);
            if (b == 0) done = 1;
        }
        ss_st(dst + i, 1, done ? 0u : b);
    }
    R[0] = dst;
}

void ss_imp_wcsnlen(void)
{
    uint64_t s = R[1], maxlen = R[2], i = 0;

    while (i < maxlen && ucrt_w(s + 2 * i) != 0) i++;
    R[0] = i;
}

void ss_imp_wcsxfrm(void)
{
    uint64_t dst = R[1], src = R[2], n = R[8], len = 0, i;

    while (ucrt_w(src + 2 * len) != 0) len++;
    if (dst != 0 && n > len) {
        for (i = 0; i <= len; i++) ss_st(dst + 2 * i, 2, ucrt_w(src + 2 * i));
    }
    R[0] = len;
}

void ss_imp_wcstok_s(void)
{
    uint64_t str = R[1], delim = R[2], ctx = R[8], p, tok;

    if (delim == 0 || ctx == 0) {
        R[0] = 0;
        return;
    }
    p = str ? str : ss_ld(ctx, 8);
    if (p == 0) {
        R[0] = 0;
        return;
    }
    while (ucrt_w(p) != 0 && ucrt_w_in(delim, ucrt_w(p))) p += 2;
    if (ucrt_w(p) == 0) {
        ss_st(ctx, 8, p);
        R[0] = 0;
        return;
    }
    tok = p;
    while (ucrt_w(p) != 0 && !ucrt_w_in(delim, ucrt_w(p))) p += 2;
    if (ucrt_w(p) != 0) {
        ss_st(p, 2, 0);
        p += 2;
    }
    ss_st(ctx, 8, p);
    R[0] = tok;
}

void ss_imp_wcscat_s(void)
{
    uint64_t dst = R[1], n = R[2], src = R[8], dl = 0, sl = 0, i;

    if (dst == 0 || src == 0 || n == 0) {
        if (dst != 0 && n != 0) ss_st(dst, 2, 0);
        R[0] = UCRT_EINVAL;
        return;
    }
    while (dl < n && ucrt_w(dst + 2 * dl) != 0) dl++;
    if (dl == n) {
        ss_st(dst, 2, 0);
        R[0] = UCRT_EINVAL;
        return;
    }
    while (ucrt_w(src + 2 * sl) != 0) sl++;
    if (dl + sl + 1 > n) {
        ss_st(dst, 2, 0);
        R[0] = UCRT_ERANGE;
        return;
    }
    for (i = 0; i <= sl; i++) ss_st(dst + 2 * (dl + i), 2, ucrt_w(src + 2 * i));
    R[0] = 0;
}

void ss_imp_wcscpy_s(void)
{
    uint64_t dst = R[1], n = R[2], src = R[8], sl = 0, i;

    if (dst == 0 || src == 0 || n == 0) {
        if (dst != 0 && n != 0) ss_st(dst, 2, 0);
        R[0] = UCRT_EINVAL;
        return;
    }
    while (ucrt_w(src + 2 * sl) != 0) sl++;
    if (sl + 1 > n) {
        ss_st(dst, 2, 0);
        R[0] = UCRT_ERANGE;
        return;
    }
    for (i = 0; i <= sl; i++) ss_st(dst + 2 * i, 2, ucrt_w(src + 2 * i));
    R[0] = 0;
}

void ss_imp_wcsncpy_s(void)
{
    uint64_t dst = R[1], n = R[2], src = R[8], count = R[9], sl = 0, c, i;
    int truncated = 0;

    if (dst == 0 || src == 0 || n == 0) {
        if (dst != 0 && n != 0) ss_st(dst, 2, 0);
        R[0] = UCRT_EINVAL;
        return;
    }
    while (sl < count && ucrt_w(src + 2 * sl) != 0) sl++;
    c = sl;
    if (count == UCRT_TRUNCATE) {
        if (c + 1 > n) {
            c = n - 1;
            truncated = 1;
        }
    } else if (c + 1 > n) {
        ss_st(dst, 2, 0);
        R[0] = UCRT_ERANGE;
        return;
    }
    for (i = 0; i < c; i++) ss_st(dst + 2 * i, 2, ucrt_w(src + 2 * i));
    ss_st(dst + 2 * c, 2, 0);
    R[0] = truncated ? UCRT_STRUNCATE : 0;
}

static int ucrt_class(uint32_t c, int kind)
{
    int digit = c >= '0' && c <= '9';
    int alpha = (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z');
    int hex = digit || (c >= 'A' && c <= 'F') || (c >= 'a' && c <= 'f');

    if (c > 255u) return 0;
    return kind == 0 ? (digit || alpha) : kind == 1 ? digit : hex;
}

void ss_imp_isalnum(void)
{
    ucrt_ret_int(ucrt_class((uint32_t)R[1], 0));
}

void ss_imp_isdigit(void)
{
    ucrt_ret_int(ucrt_class((uint32_t)R[1], 1));
}

void ss_imp_isxdigit(void)
{
    ucrt_ret_int(ucrt_class((uint32_t)R[1], 2));
}

void ss_imp_tolower(void)
{
    ucrt_ret_int(ucrt_lower(ucrt_arg_int(R[1])));
}

void ss_imp_toupper(void)
{
    ucrt_ret_int(ucrt_upper(ucrt_arg_int(R[1])));
}

static uint32_t ucrt_strto(uint64_t s, uint64_t endp, int base, int wide, int is_signed)
{
    uint64_t step = wide ? 2u : 1u, p = s, val = 0, end;
    uint32_t c;
    int neg = 0, any = 0, over = 0, d;

#define UCRT_UNIT(at) (wide ? (uint32_t)ucrt_w(at) : (uint32_t)ucrt_b(at))
    while (ucrt_isspace(c = UCRT_UNIT(p))) p += step;
    if (c == '+' || c == '-') {
        neg = c == '-';
        p += step;
    }
    c = UCRT_UNIT(p);
    if ((base == 0 || base == 16) && c == '0' && (UCRT_UNIT(p + step) | 0x20u) == 'x') {
        uint32_t h = UCRT_UNIT(p + 2 * step);
        if ((h >= '0' && h <= '9') || ((h | 0x20u) >= 'a' && (h | 0x20u) <= 'f')) {
            p += 2 * step;
            base = 16;
        }
    }
    if (base == 0) base = c == '0' ? 8 : 10;
    if (base < 2 || base > 36) {
        if (endp) ss_st(endp, 8, s);
        return 0;
    }
    for (;;) {
        c = UCRT_UNIT(p);
        if (c >= '0' && c <= '9') d = (int)(c - '0');
        else if ((c | 0x20u) >= 'a' && (c | 0x20u) <= 'z') d = (int)((c | 0x20u) - 'a') + 10;
        else break;
        if (d >= base) break;
        any = 1;
        if (val > (UINT64_MAX - (uint64_t)d) / (uint64_t)base) over = 1;
        else val = val * (uint64_t)base + (uint64_t)d;
        p += step;
    }
#undef UCRT_UNIT
    end = any ? p : s;
    if (endp) ss_st(endp, 8, end);
    if (is_signed) {
        uint64_t lim = neg ? 0x80000000u : 0x7FFFFFFFu;
        if (over || val > lim) {
            ss_ucrt_set_errno(UCRT_ERANGE);
            return neg ? 0x80000000u : 0x7FFFFFFFu;
        }
        return (uint32_t)(neg ? (uint64_t)0 - val : val);
    }
    if (over || val > 0xFFFFFFFFu) {
        ss_ucrt_set_errno(UCRT_ERANGE);
        return 0xFFFFFFFFu;
    }
    return (uint32_t)(neg ? (uint64_t)0 - val : val);
}

void ss_imp_strtol(void)
{
    R[0] = ucrt_strto(R[1], R[2], ucrt_arg_int(R[8]), 0, 1);
}

void ss_imp_strtoul(void)
{
    R[0] = ucrt_strto(R[1], R[2], ucrt_arg_int(R[8]), 0, 0);
}

void ss_imp_wcstol(void)
{
    R[0] = ucrt_strto(R[1], R[2], ucrt_arg_int(R[8]), 1, 1);
}

static void ucrt_exit_stop(const char *api, uint32_t status)
{
    char why[160];

    snprintf(why, sizeof why, "the program called %s (status %u); stopped here, not exited", api, (unsigned)status);
    ss_stop_process_end(api, why);
}

void ss_imp__exit(void)
{
    ucrt_exit_stop("_exit", (uint32_t)R[1]);
}

void ss_imp_setlocale(void)
{
    static const char c_locale[] = "C";
    uint64_t name = R[2];

    R[0] = name == 0 || (ucrt_b(name) == 'C' && ucrt_b(name + 1) == 0) ? (uint64_t)(uintptr_t)c_locale : 0;
}

void ss_imp__wgetenv(void)
{
    uint64_t p = R[1];
    uint16_t *name;
    size_t n = 0, i;
    int bad = 0;

    if (p == 0) {
        R[0] = 0;
        return;
    }
    while (ucrt_w(p + 2 * n) != 0) n++;
    name = malloc((n + 1) * sizeof *name);
    if (name == NULL || n == 0) {
        free(name);
        R[0] = 0;
        return;
    }
    for (i = 0; i < n; i++) {
        name[i] = ucrt_w(p + 2 * i);
        if (name[i] == '=') bad = 1;
    }
    name[n] = 0;
    R[0] = bad ? 0 : (uint64_t)(uintptr_t)ss_env_get(name);
    free(name);
}

#define UCRT_ENV_VALUE_MAX 32767u

static size_t ucrt_wlen_below(uint64_t p, size_t max)
{
    size_t n = 0;

    while (n <= max && ucrt_w(p + 2 * n) != 0) n++;
    return n > max ? (size_t)-1 : n;
}

static uint16_t *ucrt_w_copy(uint64_t p, size_t n)
{
    uint16_t *s = malloc((n + 1) * sizeof *s);
    size_t i;

    if (s == NULL) return NULL;
    for (i = 0; i < n; i++) s[i] = ucrt_w(p + 2 * i);
    s[n] = 0;
    return s;
}

static int ucrt_env_name_ok(const uint16_t *s, size_t n)
{
    size_t i;

    if (n == 0) return 0;
    for (i = 0; i < n; i++)
        if (s[i] == '=') return 0;
    return 1;
}

static void ucrt_env_put(const uint16_t *name, const uint16_t *value)
{
    if (value == NULL && ss_env_get(name) == NULL) return;
    R[1] = (uint64_t)(uintptr_t)name;
    R[2] = (uint64_t)(uintptr_t)value;
    ss_imp_SetEnvironmentVariableW();
}

void ss_imp__wputenv(void)
{
    uint64_t p = R[1];
    size_t n = 0, vl;
    uint16_t *name, *value = NULL;

    if (p == 0 || ucrt_wlen_below(p, UCRT_ENV_VALUE_MAX) == (size_t)-1) {
        ss_ucrt_set_errno(UCRT_EINVAL);
        ucrt_ret_int(-1);
        return;
    }
    while (ucrt_w(p + 2 * n) != 0 && ucrt_w(p + 2 * n) != '=') n++;
    if (ucrt_w(p + 2 * n) != '=') {
        ss_ucrt_set_errno(UCRT_EINVAL);
        ucrt_ret_int(-1);
        return;
    }
    vl = ucrt_wlen_below(p + 2 * (n + 1), UCRT_ENV_VALUE_MAX);
    name = ucrt_w_copy(p, n);
    if (name == NULL || !ucrt_env_name_ok(name, n)) {
        free(name);
        ss_ucrt_set_errno(name == NULL ? UCRT_ENOMEM : UCRT_EINVAL);
        ucrt_ret_int(-1);
        return;
    }
    if (vl == (size_t)-1) {
        free(name);
        ss_ucrt_set_errno(UCRT_EINVAL);
        ucrt_ret_int(-1);
        return;
    }
    if (vl != 0) {
        value = ucrt_w_copy(p + 2 * (n + 1), vl);
        if (value == NULL) {
            free(name);
            ss_ucrt_set_errno(UCRT_ENOMEM);
            ucrt_ret_int(-1);
            return;
        }
    }
    ucrt_env_put(name, value);
    free(name);
    free(value);
    ucrt_ret_int(0);
}

void ss_imp__wputenv_s(void)
{
    uint64_t p = R[1], v = R[2];
    size_t n = 0, vl = 0;
    uint16_t *name = NULL, *value = NULL;

    if (p != 0) n = ucrt_wlen_below(p, UCRT_ENV_VALUE_MAX);
    if (p == 0 || n == (size_t)-1 || (name = ucrt_w_copy(p, n)) == NULL || !ucrt_env_name_ok(name, n)) {
        free(name);
        ss_ucrt_set_errno(UCRT_EINVAL);
        R[0] = UCRT_EINVAL;
        return;
    }
    if (v != 0) vl = ucrt_wlen_below(v, UCRT_ENV_VALUE_MAX);
    if (vl == (size_t)-1) {
        free(name);
        ss_ucrt_set_errno(UCRT_EINVAL);
        R[0] = UCRT_EINVAL;
        return;
    }
    if (vl != 0) {
        value = ucrt_w_copy(v, vl);
        if (value == NULL) {
            free(name);
            ss_ucrt_set_errno(UCRT_ENOMEM);
            R[0] = UCRT_ENOMEM;
            return;
        }
    }
    ucrt_env_put(name, value);
    free(name);
    free(value);
    R[0] = 0;
}

void ss_imp__wgetcwd(void)
{
    uint64_t buf = R[1];
    int maxlen = ucrt_arg_int(R[2]);
    uint32_t need, size, got;
    uint16_t *p;

    R[1] = 0;
    R[2] = 0;
    ss_imp_GetCurrentDirectoryW();
    need = (uint32_t)R[0];
    if (buf == 0) {
        size = maxlen > 0 ? (uint32_t)maxlen : need;
        if (size < need) {
            ss_ucrt_set_errno(UCRT_ERANGE);
            R[0] = 0;
            return;
        }
        p = malloc((size_t)size * sizeof *p);
        if (p == NULL) {
            ss_ucrt_set_errno(UCRT_ENOMEM);
            R[0] = 0;
            return;
        }
        R[1] = size;
        R[2] = (uint64_t)(uintptr_t)p;
        ss_imp_GetCurrentDirectoryW();
        got = (uint32_t)R[0];
        if (got == 0 || got >= size) {
            free(p);
            ss_ucrt_set_errno(UCRT_ERANGE);
            R[0] = 0;
            return;
        }
        R[0] = (uint64_t)(uintptr_t)p;
        return;
    }
    if (maxlen <= 0) {
        ss_ucrt_set_errno(UCRT_ERANGE);
        R[0] = 0;
        return;
    }
    R[1] = (uint32_t)maxlen;
    R[2] = buf;
    ss_imp_GetCurrentDirectoryW();
    got = (uint32_t)R[0];
    if (got == 0 || got >= (uint32_t)maxlen) {
        ss_ucrt_set_errno(UCRT_ERANGE);
        R[0] = 0;
        return;
    }
    R[0] = buf;
}

void ss_imp__getpid(void)
{
    ucrt_ret_int(SS_EMULATED_PID);
}

/* The seconds from 1601-01-01 (the FILETIME epoch of ss_time_now_filetime) to 1970-01-01 (the epoch of __time64_t). */

#define UCRT_EPOCH_SECONDS 11644473600LL

void ss_imp__time64(void)
{
    int64_t t = (int64_t)(ss_time_now_filetime() / 10000000u) - UCRT_EPOCH_SECONDS;

    if (R[1]) ss_st(R[1], 8, (uint64_t)t);
    R[0] = (uint64_t)t;
}

void ss_imp__tzset(void)
{
}

#define UCRT_SIG_DFL 0u

#define UCRT_SIG_IGN 1u

#define UCRT_SIG_ERR UINT64_MAX

static uint64_t ucrt_sig_handler[23];

static int ucrt_sig_valid(uint32_t sig)
{
    return sig == 2 || sig == 4 || sig == 8 || sig == 11 || sig == 15 || sig == 21 || sig == 22;
}

void ss_imp_signal(void)
{
    uint32_t sig = (uint32_t)R[1];
    uint64_t func = R[2];

    if (!ucrt_sig_valid(sig) || func == UCRT_SIG_ERR) {
        ss_ucrt_set_errno(UCRT_EINVAL);
        R[0] = UCRT_SIG_ERR;
        return;
    }
    R[0] = ucrt_sig_handler[sig];
    ucrt_sig_handler[sig] = func;
}

void ss_imp_raise(void)
{
    uint32_t sig = (uint32_t)R[1];
    uint64_t h;
    char why[160];

    if (!ucrt_sig_valid(sig)) {
        ss_ucrt_set_errno(UCRT_EINVAL);
        ucrt_ret_int(-1);
        return;
    }
    h = ucrt_sig_handler[sig];
    if (h == UCRT_SIG_IGN) {
        ucrt_ret_int(0);
        return;
    }
    if (h == UCRT_SIG_DFL) {
        snprintf(why, sizeof why, "raise(%u) has no handler and its default action ends the program; stopped here, not exited", (unsigned)sig);
        ss_stop_process_end("raise", why);
    }
    ss_call_guest(h, sig, 0, 0, 0);
    ucrt_ret_int(0);
}

/* clock_t is a 32-bit long in the UCRT, so the count (milliseconds since the first call, not since the process start) wraps after about 49.7
 * days, as it does there. */
void ss_imp_clock(void)
{
    static uint64_t start;
    static int started;
    uint64_t now = ss_time_now_filetime();

    if (!started) {
        start = now;
        started = 1;
    }
    R[0] = (uint32_t)((now - start) / 10000u);
}

/* ---- console (api-ms-win-crt-conio) ----
 * The engine has no keyboard: _kbhit answers 0 (ss_ucrt_stdio.c). A key exists only when _ungetch or _ungetwch pushed one back, so _getch
 * and _getche answer the pushed-back key (or EOF, -1, when there is none) and _getwch and _getwche answer it (or WEOF, 0xFFFF). The echoing
 * functions echo the key they return. _putch and _putwch write to the engine's stderr, as stdout does (ss_ucrt_stdio.c): _putwch writes the UTF-8 of
 * the character. A page that waits for a key answers at once here (EOF or WEOF): the engine has no keyboard to wait for, and the runtime does not
 * stop in _getch, as it does for the open forms (ss_win.h, ss_time.h). */
static int32_t ucrt_key = -1;

static void ucrt_put_unit(uint32_t c, int wide)
{
    if (!wide || c < 0x80) {
        fputc((int)(c & 0xFF), stderr);
        return;
    }
    if (c < 0x800) {
        fputc((int)(0xC0 | (c >> 6)), stderr);
        fputc((int)(0x80 | (c & 0x3F)), stderr);
        return;
    }
    fputc((int)(0xE0 | (c >> 12)), stderr);
    fputc((int)(0x80 | ((c >> 6) & 0x3F)), stderr);
    fputc((int)(0x80 | (c & 0x3F)), stderr);
}

static uint32_t ucrt_get_key(int echo, int wide)
{
    uint32_t c;

    if (ucrt_key < 0) return wide ? 0xFFFFu : (uint32_t)-1;
    c = (uint32_t)ucrt_key;
    ucrt_key = -1;
    if (echo) ucrt_put_unit(c, wide);
    return c;
}

static void ucrt_unget_key(int32_t c, int wide)
{
    if (ucrt_key >= 0 || c == -1 || (wide && c == 0xFFFF)) {
        ucrt_ret_int(-1);
        return;
    }
    ucrt_key = wide ? (c & 0xFFFF) : (c & 0xFF);
    ucrt_ret_int(c);
}

void ss_imp__getch(void) { ucrt_ret_int((int32_t)ucrt_get_key(0, 0)); }
void ss_imp__getche(void) { ucrt_ret_int((int32_t)ucrt_get_key(1, 0)); }
void ss_imp__getwch(void) { ucrt_ret_int((int32_t)ucrt_get_key(0, 1)); }
void ss_imp__getwche(void) { ucrt_ret_int((int32_t)ucrt_get_key(1, 1)); }
void ss_imp__putch(void)
{
    int c = ucrt_arg_int(R[1]);

    ucrt_put_unit((uint32_t)(uint8_t)c, 0);
    ucrt_ret_int(c);
}
void ss_imp__putwch(void)
{
    uint32_t c = (uint32_t)ucrt_arg_int(R[1]) & 0xFFFFu;

    ucrt_put_unit(c, 1);
    ucrt_ret_int((int32_t)c);
}
void ss_imp__ungetch(void) { ucrt_unget_key(ucrt_arg_int(R[1]), 0); }
void ss_imp__ungetwch(void) { ucrt_unget_key(ucrt_arg_int(R[1]) & 0xFFFF, 1); }

/* ---- the wide environment (api-ms-win-crt-environment): __p__wenviron answers the address of a wchar_t** that names the
 * block of GetEnvironmentStringsW, split at its NULs. The array is taken at the first call and again when the environment has changed since the
 * take (ss_env_generation: _wputenv, _wputenv_s and SetEnvironmentVariableW all change it), so it lists what _wgetenv reads. A new take frees the
 * array and the block of the one before. */
static uint64_t ucrt_wenviron_var;
static uint64_t ucrt_wenviron_blk;
static uint64_t ucrt_wenviron_gen;

static void ucrt_wenviron_take(void)
{
    uint16_t *blk, *p;
    uint64_t *arr;
    size_t n = 0, i = 0;

    if (ucrt_wenviron_var) {
        free((void *)(uintptr_t)ucrt_wenviron_var);
        if (ucrt_wenviron_blk) {
            R[1] = ucrt_wenviron_blk;
            ss_imp_FreeEnvironmentStringsW();
        }
    }
    ss_imp_GetEnvironmentStringsW();
    blk = (uint16_t *)(uintptr_t)R[0];
    for (p = blk; p && *p; p += ss_w_len(p) + 1) n++;
    arr = malloc((n + 1) * sizeof *arr);
    if (!arr) ss_stop("__p__wenviron", "the array of the environment strings cannot be allocated");
    for (p = blk; p && *p; p += ss_w_len(p) + 1) arr[i++] = (uint64_t)(uintptr_t)p;
    arr[n] = 0;
    ucrt_wenviron_var = (uint64_t)(uintptr_t)arr;
    ucrt_wenviron_blk = (uint64_t)(uintptr_t)blk;
    ucrt_wenviron_gen = ss_env_generation();
}

void ss_imp___p__wenviron(void)
{
    if (!ucrt_wenviron_var || ucrt_wenviron_gen != ss_env_generation()) ucrt_wenviron_take();
    R[0] = (uint64_t)(uintptr_t)&ucrt_wenviron_var;
}

/* ---- processes (api-ms-win-crt-process): the engine creates no process (CreateProcessW answers ERROR_NOT_SUPPORTED, ss_proc.c), and a
 * child that was never started cannot be waited for. The exec and spawn functions fail with ENOSYS (the CRT's mapping of
 * ERROR_NOT_SUPPORTED); _cwait fails with ECHILD; _wsystem(NULL) answers 0 (no command processor), and any other command fails with ENOSYS. */
#define UCRT_ENOSYS 40u
#define UCRT_ECHILD 10u

void ss_imp__cwait(void) { ss_ucrt_set_errno(UCRT_ECHILD); ucrt_ret_int(-1); }
void ss_imp__wexecv(void) { ss_ucrt_set_errno(UCRT_ENOSYS); ucrt_ret_int(-1); }
void ss_imp__wexecve(void) { ss_ucrt_set_errno(UCRT_ENOSYS); ucrt_ret_int(-1); }
void ss_imp__wspawnv(void) { ss_ucrt_set_errno(UCRT_ENOSYS); ucrt_ret_int(-1); }
void ss_imp__wspawnve(void) { ss_ucrt_set_errno(UCRT_ENOSYS); ucrt_ret_int(-1); }
void ss_imp__wsystem(void)
{
    if (R[1] == 0) {
        ucrt_ret_int(0);
        return;
    }
    ss_ucrt_set_errno(UCRT_ENOSYS);
    ucrt_ret_int(-1);
}

/* ---- strerror, __sys_errlist and __sys_nerr (api-ms-win-crt-runtime): the messages of the UCRT's errno values 0 to 42 */
static const char *const ucrt_sys_errmsg[43] = {
    "No error", "Operation not permitted", "No such file or directory", "No such process", "Interrupted function call",
    "Input/output error", "No such device or address", "Arg list too long", "Exec format error", "Bad file descriptor",
    "No child processes", "Resource temporarily unavailable", "Not enough space", "Permission denied", "Bad address",
    "Unknown error", "Resource device", "File exists", "Improper link", "No such device",
    "Not a directory", "Is a directory", "Invalid argument", "Too many open files in system", "Too many open files",
    "Inappropriate I/O control operation", "Unknown error", "File too large", "No space left on device", "Invalid seek",
    "Read-only file system", "Too many links", "Broken pipe", "Domain error", "Result too large",
    "Unknown error", "Resource deadlock avoided", "Unknown error", "Filename too long", "No locks available",
    "Function not implemented", "Directory not empty", "Illegal byte sequence",
};
#define UCRT_SYS_NERR 43u
static uint64_t ucrt_sys_errlist[UCRT_SYS_NERR];
static uint32_t ucrt_sys_nerr_cell = UCRT_SYS_NERR;

void ss_imp_strerror(void)
{
    int e = ucrt_arg_int(R[1]);

    R[0] = (uint64_t)(uintptr_t)(e >= 0 && e < (int)UCRT_SYS_NERR ? ucrt_sys_errmsg[e] : "Unknown error");
}

void ss_imp___sys_errlist(void)
{
    size_t i;

    for (i = 0; i < UCRT_SYS_NERR; i++) ucrt_sys_errlist[i] = (uint64_t)(uintptr_t)ucrt_sys_errmsg[i];
    R[0] = (uint64_t)(uintptr_t)ucrt_sys_errlist;
}

void ss_imp___sys_nerr(void) { R[0] = (uint64_t)(uintptr_t)&ucrt_sys_nerr_cell; }

/* ---- the time zone and the C runtime's cells (api-ms-win-crt-time, -runtime): the time is UTC (SS_TZ_BIAS_MINUTES is 0), so __timezone
 * is 0 and __daylight is 0. The FP environment rounds to nearest (FLT_ROUNDS 1). */
static int32_t ucrt_daylight_cell, ucrt_timezone_cell;

void ss_imp___daylight(void) { R[0] = (uint64_t)(uintptr_t)&ucrt_daylight_cell; }
void ss_imp___timezone(void) { R[0] = (uint64_t)(uintptr_t)&ucrt_timezone_cell; }

/* __doserrno (the OS error, the value of kernel32!GetLastError): the cell is written at each call from ss_get_last_error, so the guest that
 * calls __doserrno reads the code of the last failure before that call (the same accessor pattern as _errno). */
static uint32_t ucrt_doserrno_cell;

void ss_imp___doserrno(void)
{
    ucrt_doserrno_cell = ss_get_last_error();
    R[0] = (uint64_t)(uintptr_t)&ucrt_doserrno_cell;
}

void ss_imp___fpe_flt_rounds(void) { ucrt_ret_int(1); }
