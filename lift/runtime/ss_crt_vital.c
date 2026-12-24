/* Issue #2915 (Vital.vst3, IMP-01): the api-ms-win-crt-{convert,heap,locale,runtime,time,utility} and vcruntime140 imports that no earlier row answered.
 * The rows are the end of harness/seeds/ship6-imports.txt. Arguments are in R[1] (rcx), R[2] (rdx), R[8] (r8), R[9] (r9), the result in R[0].
 * In this runtime a guest pointer is a host pointer (ss_addr is the identity on the native build), so a block that malloc returns is the guest's block too.
 * What the runtime does not model stops the run by name (ss_stop): C++ exception objects, the SEH filter, the invalid
 * parameter handler and the end of the process (exit, abort, terminate). */
#define _GNU_SOURCE
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_host.h"
#include "ss_imports.h"
#include "ss_env.h"
#include "ss_callback.h"
#include "ss_thread.h"
#include "ss_time.h"
#include "ss_ucrt_stdio.h"
#include "ss_x87ctl.h"
#include "ss_xmm.h"
#include "ss_dispatch.h"
#include "ss_crt_vital.h"

#define CRT_EINVAL 22
#define CRT_ENOMEM 12
#define CRT_EILSEQ 42

/* The last second that _gmtime64_s and _localtime64_s accept (23:59:59 on December 31, 3000). */
#define CRT_TIME_MAX INT64_C(32535215999)

/* ---- heap (api-ms-win-crt-heap) ----
 * malloc, calloc, realloc and free are the C library's own: their blocks are host blocks, as the LocalAlloc blocks of ss_sys.c are. A zero size gives a
 * block of one byte (malloc); realloc with a zero size and a block frees it and returns NULL. A failure sets errno to ENOMEM and returns NULL. A guest size
 * that size_t cannot hold (ss_host_size_fits, ss_host.h) is such a failure, not a truncated request; a guest pointer goes through ss_addr_opt, which stops
 * on an address above 4 GiB in the wasm build. */

void ss_imp_malloc(void)
{
    void *p = NULL;

    if (ss_host_size_fits(R[1])) p = malloc(R[1] ? (size_t)R[1] : 1);
    if (!p) ss_ucrt_set_errno(CRT_ENOMEM);
    R[0] = (uint64_t)(uintptr_t)p;
}

void ss_imp_calloc(void)
{
    void *p = NULL;

    if (ss_host_size_fits(R[1]) && ss_host_size_fits(R[2])) p = calloc(R[1] ? (size_t)R[1] : 1, R[2] ? (size_t)R[2] : 1);
    if (!p) ss_ucrt_set_errno(CRT_ENOMEM);
    R[0] = (uint64_t)(uintptr_t)p;
}

void ss_imp_realloc(void)
{
    void *old = (void *)ss_addr_opt(R[1], 1, 0);
    void *p = NULL;

    if (R[2] == 0 && old) {
        free(old);
        R[0] = 0;
        return;
    }
    if (ss_host_size_fits(R[2])) p = realloc(old, R[2] ? (size_t)R[2] : 1);
    if (!p) ss_ucrt_set_errno(CRT_ENOMEM);
    R[0] = (uint64_t)(uintptr_t)p;
}

void ss_imp_free(void)
{
    free((void *)ss_addr_opt(R[1], 1, 0));
}

/* _aligned_malloc and _aligned_realloc keep the size and the raw block in the 16 bytes before the aligned address, so that _aligned_realloc can copy the
 * old contents and _aligned_free can free the raw block. The alignment must be a power of two (EINVAL otherwise); a size or an alignment that size_t cannot
 * hold, or whose sum with the header wraps, is ENOMEM. */
#define CRT_ALIGN_HDR 16u

static void *aligned_new(uint64_t n64, uint64_t align64)
{
    size_t n, align;
    char *raw, *p;
    uint64_t h[2];

    if (align64 == 0 || (align64 & (align64 - 1)) != 0) {
        ss_ucrt_set_errno(CRT_EINVAL);
        return NULL;
    }
    if (!ss_host_size_fits(n64) || !ss_host_size_fits(align64)) {
        ss_ucrt_set_errno(CRT_ENOMEM);
        return NULL;
    }
    n = (size_t)n64;
    align = (size_t)align64;
    if (n == 0) n = 1;
    if (align > SIZE_MAX - CRT_ALIGN_HDR || n > SIZE_MAX - CRT_ALIGN_HDR - align) {
        ss_ucrt_set_errno(CRT_ENOMEM);
        return NULL;
    }
    raw = malloc(n + align + CRT_ALIGN_HDR);
    if (!raw) {
        ss_ucrt_set_errno(CRT_ENOMEM);
        return NULL;
    }
    p = (char *)(((uintptr_t)raw + CRT_ALIGN_HDR + align - 1) & ~((uintptr_t)align - 1));
    h[0] = n;
    h[1] = (uint64_t)(uintptr_t)raw;
    memcpy(p - CRT_ALIGN_HDR, h, sizeof h);
    return p;
}

static char *aligned_raw(char *p, size_t *n)
{
    uint64_t h[2];

    memcpy(h, p - CRT_ALIGN_HDR, sizeof h);
    *n = (size_t)h[0];
    return (char *)(uintptr_t)h[1];
}

void ss_imp__aligned_malloc(void)
{
    R[0] = (uint64_t)(uintptr_t)aligned_new(R[1], R[2]);
}

void ss_imp__aligned_realloc(void)
{
    char *old = (char *)ss_addr_opt(R[1], 1, 0);
    uint64_t n = R[2];
    size_t on = 0;
    char *p, *raw;

    if (old == NULL) {
        R[0] = (uint64_t)(uintptr_t)aligned_new(n, R[8]);
        return;
    }
    raw = aligned_raw(old, &on);
    if (n == 0) {
        free(raw);
        R[0] = 0;
        return;
    }
    p = aligned_new(n, R[8]);
    if (p) {
        memcpy(p, old, on < n ? on : (size_t)n);
        free(raw);
    }
    R[0] = (uint64_t)(uintptr_t)p;
}

void ss_imp__aligned_free(void)
{
    size_t n;
    char *p = (char *)ss_addr_opt(R[1], 1, 0);

    if (p) free(aligned_raw(p, &n));
}

/* vcruntime140!_callnewh (the C++ new handler): no handler is installed, so the answer is "do not retry" and operator new fails. */
void ss_imp__callnewh(void)
{
    R[0] = 0;
}

/* ---- runtime (api-ms-win-crt-runtime) ---- */

/* _beginthreadex takes the arguments of CreateThread in the same registers and stack slots (security, stack size, start address, argument, flags, thread id)
 * and returns the same handle, so it is CreateThread (ss_thread.c). _endthreadex is ExitThread. */
void ss_imp__beginthreadex(void)
{
    ss_imp_CreateThread();
}

void ss_imp__endthreadex(void)
{
    ss_imp_ExitThread();
}

/* The onexit tables (_onexit_table_t: three 8-byte words, first, last and end, in the guest's memory). The functions are kept in an array of 8-byte function
 * addresses; the words hold the array's first, end-of-used and end-of-capacity addresses (host addresses: only this runtime reads them). The table runs its
 * functions last in first out, each one taken off the table before its call, so a function that registers another one has it run as well. _crt_atexit uses
 * the process table; _cexit runs it. exit and abort end the process, which is not modelled. */
static int onexit_add(uint64_t tp, uint64_t fn)
{
    uint64_t first = ss_ld(tp, 8), last = ss_ld(tp + 8, 8), end = ss_ld(tp + 16, 8);
    size_t used = (size_t)(last - first) / 8u, cap;
    uint64_t *a;

    if (fn == 0) return -1;
    if (first == 0 || last == end) {
        cap = first ? (size_t)(end - first) / 8u * 2u : 32u;
        if (cap > SIZE_MAX / sizeof *a) return -1;
        a = realloc((void *)(uintptr_t)first, cap * sizeof *a);
        if (!a) return -1;
        first = (uint64_t)(uintptr_t)a;
        last = first + 8u * used;
        end = first + 8u * cap;
    }
    memcpy((void *)(uintptr_t)last, &fn, sizeof fn);
    ss_st(tp, 8, first);
    ss_st(tp + 8, 8, last + 8u);
    ss_st(tp + 16, 8, end);
    return 0;
}

static void onexit_run(uint64_t tp)
{
    for (;;) {
        uint64_t first = ss_ld(tp, 8), last = ss_ld(tp + 8, 8), fn;

        if (last <= first) break;
        last -= 8;
        ss_st(tp + 8, 8, last);
        fn = ss_ld(last, 8);
        ss_call_guest(fn, 0, 0, 0, 0);
    }
    free((void *)(uintptr_t)ss_ld(tp, 8));
    ss_st(tp, 8, 0);
    ss_st(tp + 8, 8, 0);
    ss_st(tp + 16, 8, 0);
}

static uint64_t crt_process_onexit[3];

void ss_imp__initialize_onexit_table(void)
{
    if (R[1] == 0) {
        R[0] = (uint32_t)-1;
        return;
    }
    ss_st(R[1], 8, 0);
    ss_st(R[1] + 8, 8, 0);
    ss_st(R[1] + 16, 8, 0);
    R[0] = 0;
}

void ss_imp__register_onexit_function(void)
{
    R[0] = (uint32_t)(int32_t)onexit_add(R[1], R[2]);
}

void ss_imp__execute_onexit_table(void)
{
    if (R[1] == 0) {
        R[0] = (uint32_t)-1;
        return;
    }
    onexit_run(R[1]);
    R[0] = 0;
}

void ss_imp__crt_atexit(void)
{
    R[0] = (uint32_t)(int32_t)onexit_add((uint64_t)(uintptr_t)crt_process_onexit, R[1]);
}

void ss_imp__cexit(void)
{
    onexit_run((uint64_t)(uintptr_t)crt_process_onexit);
}

/* _initterm and _initterm_e call each non-NULL function pointer of the table [first, last) (8 bytes each), in order. _initterm_e stops at the first one that
 * returns nonzero and returns that value; otherwise it returns 0. The end is read before the first call: a guest function may leave any volatile register
 * (rdx among them) changed, and ss_call_guest does not restore R[2]. */
void ss_imp__initterm(void)
{
    uint64_t p, end = R[2];

    for (p = R[1]; p < end; p += 8) {
        uint64_t fn = ss_ld(p, 8);
        if (fn) ss_call_guest(fn, 0, 0, 0, 0);
    }
}

void ss_imp__initterm_e(void)
{
    uint64_t p, end = R[2];

    for (p = R[1]; p < end; p += 8) {
        uint64_t fn = ss_ld(p, 8);
        uint32_t r;

        if (!fn) continue;
        r = (uint32_t)ss_call_guest(fn, 0, 0, 0, 0);
        if (r != 0) {
            R[0] = r;
            return;
        }
    }
    R[0] = 0;
}

/* _configure_narrow_argv and _initialize_narrow_environment: the argument vector and the environment are the runtime's own (ss_env.c, GetCommandLineA):
 * both answer 0, success. */
void ss_imp__configure_narrow_argv(void) { R[0] = 0; }
void ss_imp__initialize_narrow_environment(void) { R[0] = 0; }

/* _fpreset: the x87 control, status and tag words take the reset state (ss_x87_init, FNINIT), so a control word that the guest changed with FLDCW is restored. */
void ss_imp__fpreset(void)
{
    ss_x87_init();
}

void ss_imp__seh_filter_dll(void)
{
    ss_stop("_seh_filter_dll", "the SEH filter of a DLL is not modelled: ss_seh.c answers the tables only, the run stops here");
}

void ss_imp__invoke_watson(void)
{
    ss_stop_process_end("_invoke_watson", "the invalid parameter handler ends the process (not modelled)");
}

void ss_imp_exit(void)
{
    ss_stop_process_end("exit", "the process ends (not modelled)");
}

void ss_imp_abort(void)
{
    ss_stop_process_end("abort", "the process ends (not modelled)");
}

void ss_imp_terminate(void)
{
    ss_stop_process_end("terminate", "std::terminate is called: the process ends (not modelled)");
}

/* ---- convert (api-ms-win-crt-convert): the multibyte conversions in the C locale, which is ASCII here. A byte or unit of 0x80 or over is not
 * convertible: EILSEQ and (size_t)-1. With a NULL destination only the count is returned. */

void ss_imp_mbstowcs(void)
{
    uint64_t dst = R[1], src = R[2];
    uint64_t n = R[8];
    size_t i;

    for (i = 0;; i++) {
        uint8_t c = (uint8_t)ss_ld(src + i, 1);

        if (c >= 0x80) {
            ss_ucrt_set_errno(CRT_EILSEQ);
            R[0] = (uint64_t)-1;
            return;
        }
        if (c == 0) break;
        if (dst) {
            if (i >= n) {
                R[0] = i;
                return;
            }
            ss_st(dst + 2u * i, 2, c);
        }
    }
    if (dst && i < n) ss_st(dst + 2u * i, 2, 0);
    R[0] = i;
}

void ss_imp_wcstombs(void)
{
    uint64_t dst = R[1], src = R[2];
    uint64_t n = R[8];
    size_t i;

    for (i = 0;; i++) {
        uint16_t c = (uint16_t)ss_ld(src + 2u * i, 2);

        if (c >= 0x80) {
            ss_ucrt_set_errno(CRT_EILSEQ);
            R[0] = (uint64_t)-1;
            return;
        }
        if (c == 0) break;
        if (dst) {
            if (i >= n) {
                R[0] = i;
                return;
            }
            ss_st(dst + i, 1, c);
        }
    }
    if (dst && i < n) ss_st(dst + i, 1, 0);
    R[0] = i;
}

/* ---- locale (api-ms-win-crt-locale) ---- */

/* _create_locale(category, locale): only the C locale ("C") exists in this environment; any other name is not installed, and the page's answer for that is
 * NULL. The token is not read again: _strtod_l ignores its locale (the C locale is the only one answered). */
static char crt_c_locale_token[8];

void ss_imp__create_locale(void)
{
    uint64_t name = R[2];
    int is_c;

    if (name == 0) ss_stop("_create_locale", "the locale name is NULL: the page does not define it");
    is_c = ss_ld(name, 1) == 'C' && ss_ld(name + 1, 1) == 0;
    R[0] = is_c ? (uint64_t)(uintptr_t)crt_c_locale_token : 0;
}

/* localeconv: a struct lconv in the x64 layout of the UCRT header (<locale.h>): ten char* fields (decimal_point to negative_sign), eight char fields
 * (int_frac_digits to n_sign_posn), then eight wchar_t* fields (_W_decimal_point to _W_negative_sign): 152 bytes. The C locale gives "." for the decimal
 * point, "" for the others, and CHAR_MAX (127) for the digit and sign positions that the C locale does not set. */
#define CRT_LCONV_SIZE 152u

static void lconv_put_ptr(uint8_t *lc, size_t off, const void *p)
{
    uint64_t v = (uint64_t)(uintptr_t)p;
    memcpy(lc + off, &v, sizeof v);
}

void ss_imp_localeconv(void)
{
    static const char dot[] = ".";
    static const char empty[] = "";
    static const uint16_t wdot[] = { '.', 0 };
    static const uint16_t wempty[] = { 0 };
    static uint8_t lc[CRT_LCONV_SIZE];
    static int built;
    size_t i;

    if (!built) {
        memset(lc, 0, sizeof lc);
        lconv_put_ptr(lc, 0, dot);
        for (i = 1; i < 10; i++) lconv_put_ptr(lc, 8 * i, empty);
        for (i = 80; i < 88; i++) lc[i] = 127;
        lconv_put_ptr(lc, 88, wdot);
        for (i = 96; i < CRT_LCONV_SIZE; i += 8) lconv_put_ptr(lc, i, wempty);
        built = 1;
    }
    R[0] = (uint64_t)(uintptr_t)lc;
}

/* ---- utility (api-ms-win-crt-utility): qsort calls the guest's comparison function through ss_call_guest; the elements are sorted in place by the
 * host's qsort. The function address is kept in a static for the call (the comparator takes no context), and restored after, so a comparison that sorts
 * another array still works. */
static uint64_t crt_qsort_cmp_fn;

static int crt_qsort_cmp(const void *a, const void *b)
{
    return (int)(int32_t)(uint32_t)ss_call_guest(crt_qsort_cmp_fn, (uint64_t)(uintptr_t)a, (uint64_t)(uintptr_t)b, 0, 0);
}

void ss_imp_qsort(void)
{
    uint64_t base = R[1], fn = R[9], num = R[2], size = R[8];
    uint64_t saved = crt_qsort_cmp_fn;

    if (num < 2 || size == 0) return;
    if (fn == 0) ss_stop("qsort", "the comparison function is NULL");
    if (num > UINT32_MAX / size) ss_stop("qsort", "the array is longer than the supported limit");
    crt_qsort_cmp_fn = fn;
    qsort((void *)ss_addr(base, (unsigned)(num * size), 1), (size_t)num, (size_t)size, crt_qsort_cmp);
    crt_qsort_cmp_fn = saved;
}

/* ---- time (api-ms-win-crt-time) ----
 * The broken-down time is the struct tm of the UCRT: nine 4-byte ints (sec, min, hour, mday, mon, year - 1900, wday, yday, isdst), 36 bytes. The civil
 * calendar is the proleptic Gregorian one, computed here (no host time zone or C library time is read): a local time is UTC minus the bias of the
 * time zone (ss_time.h, SS_TZ_BIAS_MINUTES), which is the time zone the runtime reports. */

static int64_t floor_div(int64_t a, int64_t b)
{
    int64_t q = a / b;
    if ((a % b != 0) && ((a < 0) != (b < 0))) q--;
    return q;
}

static int64_t floor_mod(int64_t a, int64_t b)
{
    return a - floor_div(a, b) * b;
}

static int64_t days_from_civil(int64_t y, int64_t m, int64_t d)
{
    int64_t era, yoe, doy, doe;

    y -= m <= 2;
    era = (y >= 0 ? y : y - 399) / 400;
    yoe = y - era * 400;
    doy = (153 * (m > 2 ? m - 3 : m + 9) + 2) / 5 + d - 1;
    doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    return era * 146097 + doe - 719468;
}

static void civil_from_days(int64_t z, int64_t *y, int64_t *m, int64_t *d)
{
    int64_t era, doe, yoe, doy, mp;

    z += 719468;
    era = (z >= 0 ? z : z - 146096) / 146097;
    doe = z - era * 146097;
    yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    mp = (5 * doy + 2) / 153;
    *d = doy - (153 * mp + 2) / 5 + 1;
    *m = mp < 10 ? mp + 3 : mp - 9;
    *y = yoe + era * 400 + (*m <= 2);
}

/* Writes the struct tm of the local time that is `secs` seconds after 1970-01-01 00:00 (local). */
static void tm_put(uint64_t p, int64_t secs)
{
    int64_t days = floor_div(secs, 86400), rest = secs - days * 86400, y, mo, d;
    int64_t f[9];
    size_t i;

    civil_from_days(days, &y, &mo, &d);
    f[0] = rest % 60;
    f[1] = rest / 60 % 60;
    f[2] = rest / 3600;
    f[3] = d;
    f[4] = mo - 1;
    f[5] = y - 1900;
    f[6] = floor_mod(days + 4, 7);
    f[7] = days - days_from_civil(y, 1, 1);
    f[8] = 0;
    for (i = 0; i < 9; i++) ss_st(p + 4u * i, 4, (uint32_t)(int32_t)f[i]);
}

/* The local seconds of a struct tm. The fields are normalised the way mktime does it: a month past 12 or a day past the month's end carries into the next. */
static int64_t tm_local_secs(uint64_t p)
{
    int64_t f[6], y, mo, days;
    size_t i;

    for (i = 0; i < 6; i++) f[i] = (int32_t)(uint32_t)ss_ld(p + 4u * i, 4);
    y = f[5] + 1900 + floor_div(f[4], 12);
    mo = floor_mod(f[4], 12);
    days = days_from_civil(y, mo + 1, 1) + (f[3] - 1);
    return days * 86400 + f[2] * 3600 + f[1] * 60 + f[0];
}

static int time_in_range(int64_t t)
{
    return t >= 0 && t <= CRT_TIME_MAX;
}

/* _gmtime64_s(struct tm *out rcx, const __time64_t *time rdx): the UTC broken-down time. A NULL pointer is not defined by the page (stop); a time outside
 * the accepted range fills nothing and returns EINVAL. */
void ss_imp__gmtime64_s(void)
{
    int64_t t;

    if (R[1] == 0 || R[2] == 0) ss_stop("_gmtime64_s", "a NULL argument is not defined by the page");
    t = (int64_t)ss_ld(R[2], 8);
    if (!time_in_range(t)) {
        R[0] = CRT_EINVAL;
        return;
    }
    tm_put(R[1], t);
    R[0] = 0;
}

/* _localtime64_s: the same, in the local time (UTC minus the bias of the time zone). */
void ss_imp__localtime64_s(void)
{
    int64_t t;

    if (R[1] == 0 || R[2] == 0) ss_stop("_localtime64_s", "a NULL argument is not defined by the page");
    t = (int64_t)ss_ld(R[2], 8);
    if (!time_in_range(t)) {
        R[0] = CRT_EINVAL;
        return;
    }
    tm_put(R[1], t - (int64_t)SS_TZ_BIAS_MINUTES * 60);
    R[0] = 0;
}

/* _mktime64(struct tm *rcx): the time that the local struct tm names, as __time64_t (-1 when it is not representable). The struct is normalised in place. */
void ss_imp__mktime64(void)
{
    int64_t local, utc;

    if (R[1] == 0) ss_stop("_mktime64", "a NULL tm is not defined by the page");
    local = tm_local_secs(R[1]);
    utc = local + (int64_t)SS_TZ_BIAS_MINUTES * 60;
    if (!time_in_range(utc)) {
        R[0] = (uint64_t)-1;
        return;
    }
    tm_put(R[1], local);
    R[0] = (uint64_t)utc;
}

/* _ftime64_s(struct __timeb64 *rcx): time (8 bytes), millitm (unsigned short at 8), timezone (short at 10, minutes west of UTC), dstflag (short at 12).
 * The time is the runtime's clock (GetSystemTimeAsFileTime, ss_time.c). */
void ss_imp__ftime64_s(void)
{
    uint64_t out = R[1], ft = 0, unix_secs, millis;

    if (out == 0) ss_stop("_ftime64_s", "a NULL __timeb64 is not defined by the page");
    R[1] = (uint64_t)(uintptr_t)&ft;
    ss_imp_GetSystemTimeAsFileTime();
    unix_secs = ft / 10000000u - 11644473600u;
    millis = ft / 10000u % 1000u;
    ss_st(out, 8, unix_secs);
    ss_st(out + 8, 2, millis);
    ss_st(out + 10, 2, (uint16_t)(int16_t)SS_TZ_BIAS_MINUTES);
    ss_st(out + 12, 2, 0);
    R[0] = 0;
}

/* One numeric conversion at s + *on (the buffer holds cap bytes). The number is formatted into a local buffer that holds any int, and is copied only when
 * it fits in the rest of the buffer; a conversion that does not fit stops the run (the buffer is sized for the format, so this does not happen). */
static void wcsftime_num(char *s, size_t cap, size_t *on, const char *conv, int v)
{
    char num[16];
    int n = snprintf(num, sizeof num, conv, v);

    if (n < 0 || (size_t)n >= sizeof num || (size_t)n >= cap - *on) ss_stop("wcsftime", "formatted time overflow");
    memcpy(s + *on, num, (size_t)n);
    *on += (size_t)n;
}

/* wcsftime(wchar_t *buf rcx, size_t max rdx, const wchar_t *format r8, const struct tm *tm r9): the conversions Y y m d H M S j and %%, in the C locale.
 * Any other conversion stops the run (not modelled); a non-ASCII format unit stops it too. The result is the count without the NUL, or 0 when the text
 * (with its NUL) does not fit in max units. */
void ss_imp_wcsftime(void)
{
    static const char api[] = "wcsftime";
    uint64_t out = R[1], fmt = R[8], tmp = R[9], max = R[2];
    size_t len = 0, i, on = 0, cap;
    int64_t f[9];
    char *s;

    if (tmp == 0 || fmt == 0) ss_stop(api, "a NULL format or tm is not defined by the page");
    for (i = 0; i < 9; i++) f[i] = (int32_t)(uint32_t)ss_ld(tmp + 4u * i, 4);
    while (ss_ld(fmt + 2u * len, 2)) {
        if (len >= 4096) ss_stop(api, "format longer than the supported limit");
        len++;
    }
    cap = len * 16u + 1u;
    s = malloc(cap);
    if (!s) ss_stop(api, "out of memory");
    for (i = 0; i < len; i++) {
        uint16_t c = (uint16_t)ss_ld(fmt + 2u * i, 2);

        if (c >= 0x80) ss_stop(api, "a format unit that is not ASCII is not modelled");
        if (c != '%') {
            s[on++] = (char)c;
            continue;
        }
        if (++i >= len) ss_stop(api, "a format that ends with '%' is not defined");
        c = (uint16_t)ss_ld(fmt + 2u * i, 2);
        switch (c) {
        case 'Y': wcsftime_num(s, cap, &on, "%d", (int)(f[5] + 1900)); break;
        case 'y': wcsftime_num(s, cap, &on, "%02d", (int)floor_mod(f[5] + 1900, 100)); break;
        case 'm': wcsftime_num(s, cap, &on, "%02d", (int)(f[4] + 1)); break;
        case 'd': wcsftime_num(s, cap, &on, "%02d", (int)f[3]); break;
        case 'H': wcsftime_num(s, cap, &on, "%02d", (int)f[2]); break;
        case 'M': wcsftime_num(s, cap, &on, "%02d", (int)f[1]); break;
        case 'S': wcsftime_num(s, cap, &on, "%02d", (int)f[0]); break;
        case 'j': wcsftime_num(s, cap, &on, "%03d", (int)(f[7] + 1)); break;
        case '%': s[on++] = '%'; break;
        default: ss_stop(api, "a conversion other than Y y m d H M S j % is not modelled");
        }
    }
    s[on] = 0;
    if ((uint64_t)on + 1u > max) {
        free(s);
        R[0] = 0;
        return;
    }
    for (i = 0; i < on; i++) ss_st(out + 2u * i, 2, (uint8_t)s[i]);
    ss_st(out + 2u * on, 2, 0);
    free(s);
    R[0] = on;
}

/* ---- vcruntime140 (C++ runtime and setjmp) ----
 * A C++ exception object and the exception_ptr copies are not modelled (a throw stops the run, see ss_env.c). The setjmp/longjmp pair is below (Issue #3087).
 * __std_type_info_destroy_list frees the list that __std_type_info_name builds. The import
 * table of Vital.vst3 (Issue #2915, checked on the extracted file) has no __std_type_info_name and no type_info::name entry, so the list is never built and
 * this call frees nothing. */

void ss_imp___C_specific_handler(void)
{
    ss_stop("__C_specific_handler", "an SEH scope table is answered by ss_seh.c only: this entry is not called here");
}

/* ---- x64 run-time type information (__RTDynamicCast, Issue #3034) ----
 * The vtable of the source object holds the Complete Object Locator (COL) at vtable[-1]. Its 32-bit fields are RVAs from the image base, and pSelf (the COL's
 * own RVA) gives that base. The Class Hierarchy Descriptor lists the complete object and each of its bases, and a base's PMD (mdisp, pdisp, vdisp) places it.
 * A target that matches one entry gives the adjusted pointer; no match, or two (an ambiguous base), gives NULL. SrcType (R8) is not read: the target is searched
 * among all bases of the complete object. A failing reference cast (std::bad_cast) is not modelled and stops the run, as does a COL that is not x64 (signature 0). */
static int64_t rtti_i32(uint64_t a)
{
    return (int32_t)ss_ld(a, 4);
}

void ss_imp___RTDynamicCast(void)
{
    uint64_t vfptr_at = R[1] + (uint64_t)(int64_t)(int32_t)R[2];
    uint64_t target = R[9];
    uint64_t col, base, chd, bca, complete, hit = 0;
    uint32_t n, i, matches = 0;

    R[0] = 0;
    if (R[1] != 0) {
        col = ss_ld(ss_ld(vfptr_at, 8) - 8u, 8);
        if (ss_ld(col, 4) != 1) ss_stop("__RTDynamicCast", "a Complete Object Locator that is not the x64 layout (signature 0) is not modelled: the run stops here");
        base = col - ss_ld(col + 20, 4);
        complete = vfptr_at - ss_ld(col + 4, 4);
        chd = base + ss_ld(col + 16, 4);
        n = (uint32_t)ss_ld(chd + 8, 4);
        bca = base + ss_ld(chd + 12, 4);
        for (i = 0; i < n; i++) {
            uint64_t bcd = base + ss_ld(bca + 4u * i, 4);

            if (base + ss_ld(bcd, 4) == target) {
                hit = bcd;
                matches++;
            }
        }
        if (matches == 1) {
            uint64_t p = complete + (uint64_t)rtti_i32(hit + 8);
            int64_t pdisp = rtti_i32(hit + 12);

            if (pdisp >= 0) {
                uint64_t vbptr = p + (uint64_t)pdisp;

                p = vbptr + (uint64_t)rtti_i32(ss_ld(vbptr, 8) + (uint64_t)rtti_i32(hit + 16));
            }
            R[0] = p;
            return;
        }
    }
    if ((uint32_t)ss_arg(5) != 0) ss_stop("__RTDynamicCast", "a reference cast that fails (std::bad_cast) is not modelled: the run stops here");
}

void ss_imp___current_exception(void)
{
    ss_stop("__current_exception", "a C++ exception object is not modelled (a throw stops the run): the run stops here");
}

void ss_imp___current_exception_context(void)
{
    ss_stop("__current_exception_context", "a C++ exception context is not modelled (a throw stops the run): the run stops here");
}

/* ---- setjmp and longjmp (Issue #3087) ----
 * The x64 _JUMP_BUFFER of MSVC <setjmp.h>: Frame (0x00, the second argument of _setjmp), Rbx, Rsp, Rbp, Rsi, Rdi, R12..R15 and Rip at 0x08..0x50,
 * MxCsr (0x58), the x87 control word (0x5c), a spare word (0x5e) and Xmm6..Xmm15 (0x60..0xf0). A call of setjmp is a landing of the lifted caller
 * (ss-decode setjmp::landings): the call stores its return address at [rsp-8], which is Rip, and the rest of the caller runs under ss_landing_run, whose
 * C frame is registered at (Rip, Rsp). longjmp restores the state, sets RAX to the value (1 for 0) and ss_landing_try jumps to that registration, the
 * way the guest's own longjmp does (decision 0100). */
static const struct { uint32_t off; int reg; } ss_jb_gpr[] = {
    { 0x08, 3 }, { 0x18, 5 }, { 0x20, 6 }, { 0x28, 7 }, { 0x30, 12 }, { 0x38, 13 }, { 0x40, 14 }, { 0x48, 15 },
};

static void ss_setjmp_save(void)
{
    uint64_t jb = R[1];
    uint64_t ret = ss_ld(R[4], 8);
    uint32_t i;

    ss_st(jb + 0x00, 8, R[2]);
    ss_st(jb + 0x10, 8, R[4] + 8u);
    for (i = 0; i < sizeof ss_jb_gpr / sizeof ss_jb_gpr[0]; i++) ss_st(jb + ss_jb_gpr[i].off, 8, R[ss_jb_gpr[i].reg]);
    ss_st(jb + 0x50, 8, ret);
    ss_st(jb + 0x58, 4, ss_mxcsr);
    ss_st(jb + 0x5c, 2, ss_x87.cw);
    ss_st(jb + 0x5e, 2, 0);
    for (i = 0; i < 10; i++) {
        ss_st(jb + 0x60u + 16u * i, 8, X[6 + i].u64[0]);
        ss_st(jb + 0x68u + 16u * i, 8, X[6 + i].u64[1]);
    }
    R[0] = 0;
}

void ss_imp___intrinsic_setjmp(void)
{
    ss_setjmp_save();
}

void ss_imp__setjmp(void)
{
    ss_setjmp_save();
}

void ss_imp__setjmpex(void)
{
    ss_setjmp_save();
}

void ss_imp_longjmp(void)
{
    uint64_t jb = R[1];
    uint32_t v = (uint32_t)R[2];
    uint32_t i;

    for (i = 0; i < sizeof ss_jb_gpr / sizeof ss_jb_gpr[0]; i++) R[ss_jb_gpr[i].reg] = ss_ld(jb + ss_jb_gpr[i].off, 8);
    R[4] = ss_ld(jb + 0x10, 8);
    ss_mxcsr = (uint32_t)ss_ld(jb + 0x58, 4);
    ss_x87.cw = (uint16_t)ss_ld(jb + 0x5c, 2);
    for (i = 0; i < 10; i++) {
        X[6 + i].u64[0] = ss_ld(jb + 0x60u + 16u * i, 8);
        X[6 + i].u64[1] = ss_ld(jb + 0x68u + 16u * i, 8);
    }
    R[0] = v ? v : 1u;
    ss_landing_try(ss_ld(jb + 0x50, 8));
    ss_stop("longjmp", "a longjmp whose setjmp frame is not live (no landing is registered at its return address): the run stops here");
}

/* std::exception_ptr (Issue #3123): a __std_exception_data is { char *_What (8 B), bool _DoFree (1 B) }. A _What that the data owns (_DoFree) is copied with
 * malloc and the copy is owned by the new data; any other _What is shared as it is. The result is the bool of the copy: false when malloc fails. */
void ss_imp___std_exception_copy(void)
{
    uint64_t from = R[1], to = R[2], what = ss_ld(from, 8), len = 0;
    char *copy;

    if (!ss_ld(from + 8, 1)) {
        ss_st(to, 8, what);
        ss_st(to + 8, 1, 0);
        R[0] = 1;
        return;
    }
    while (ss_ld(what + len, 1)) len++;
    copy = malloc((size_t)len + 1);
    if (!copy) {
        R[0] = 0;
        return;
    }
    memcpy(copy, (const void *)ss_addr(what, (unsigned)(len + 1), 0), (size_t)len + 1);
    ss_st(to, 8, (uint64_t)(uintptr_t)copy);
    ss_st(to + 8, 1, 1);
    R[0] = 1;
}

void ss_imp___std_exception_destroy(void)
{
    uint64_t data = R[1];

    if (!ss_ld(data + 8, 1)) return;
    free((void *)ss_addr_opt(ss_ld(data, 8), 1, 0));
    ss_st(data, 8, 0);
    ss_st(data + 8, 1, 0);
}

void ss_imp___std_type_info_destroy_list(void)
{
}
