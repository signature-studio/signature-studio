/* The C run-time functions that the lifted Python 3.12 DLL (Shared\Python\python312.dll, Issue #1386 stage 1) imports from the
 * VC run-time and the Universal CRT (api-ms-win-crt-*, VCRUNTIME140.dll). Only the functions of that DLL's start-up, its strings,
 * its heap and its math are answered here; every other import of the DLL keeps the unsupported path (fle_imports.c's table has no
 * row for it, so the first call of one stops the run by name).
 *
 * Conventions (as fle_imports.h): the arguments are in R[1] (rcx), R[2] (rdx), R[8] (r8), R[9] (r9), the floating-point arguments
 * in X[0..3] (xmm0..xmm3, by position), the result in R[0] or X[0]. A guest pointer is a host pointer (fle_addr). A C call of a guest
 * function is fle_call_guest. The rows that name these functions are in harness/seeds/ship7-imports.txt. */
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include "fle_runtime.h"
#include "fle_callback.h"
#include "fle_env.h"
#include "fle_host.h"
#include "fle_sse.h"
#include "fle_time.h"
#include "fle_vfs.h"

static void ret_i(int64_t v)
{
    R[0] = (uint64_t)v;
}

static unsigned lower_c(unsigned c)
{
    return c >= 'A' && c <= 'Z' ? c - 'A' + 'a' : c;
}

static unsigned upper_c(unsigned c)
{
    return c >= 'a' && c <= 'z' ? c - 'a' + 'A' : c;
}

/* ---- VCRUNTIME140.dll ---- */

__attribute__((weak))
void fle_imp_memcpy(void)
{
    uint64_t n = R[8];
    if (n) memcpy((void *)fle_addr(R[1], n, 1), (const void *)fle_addr(R[2], n, 0), (size_t)n);
    R[0] = R[1];
}

__attribute__((weak))
void fle_imp_memmove(void)
{
    uint64_t n = R[8];
    if (n) memmove((void *)fle_addr(R[1], n, 1), (const void *)fle_addr(R[2], n, 0), (size_t)n);
    R[0] = R[1];
}

__attribute__((weak))
void fle_imp_memcmp(void)
{
    uint64_t n = R[8], i;
    int64_t r = 0;
    for (i = 0; i < n && r == 0; i++) r = (int64_t)fle_ld(R[1] + i, 1) - (int64_t)fle_ld(R[2] + i, 1);
    ret_i(r);
}

__attribute__((weak))
void fle_imp_memchr(void)
{
    uint64_t n = R[8], i;
    uint8_t c = (uint8_t)R[2];
    R[0] = 0;
    for (i = 0; i < n; i++)
        if (fle_ld(R[1] + i, 1) == c) {
            R[0] = R[1] + i;
            return;
        }
}

__attribute__((weak))
void fle_imp_strchr(void)
{
    uint64_t p = R[1];
    uint8_t c = (uint8_t)R[2];
    R[0] = 0;
    for (;; p++) {
        uint8_t ch = (uint8_t)fle_ld(p, 1);
        if (ch == c) {
            R[0] = p;
            return;
        }
        if (ch == 0) return;
    }
}

void fle_imp_strrchr(void)
{
    uint64_t p = R[1];
    uint8_t c = (uint8_t)R[2];
    R[0] = 0;
    for (;; p++) {
        uint8_t ch = (uint8_t)fle_ld(p, 1);
        if (ch == c) R[0] = p;
        if (ch == 0) return;
    }
}

void fle_imp_wcschr(void)
{
    uint64_t p = R[1];
    uint16_t c = (uint16_t)R[2];
    R[0] = 0;
    for (;; p += 2) {
        uint16_t ch = (uint16_t)fle_ld(p, 2);
        if (ch == c) {
            R[0] = p;
            return;
        }
        if (ch == 0) return;
    }
}

void fle_imp_wcsrchr(void)
{
    uint64_t p = R[1];
    uint16_t c = (uint16_t)R[2];
    R[0] = 0;
    for (;; p += 2) {
        uint16_t ch = (uint16_t)fle_ld(p, 2);
        if (ch == c) R[0] = p;
        if (ch == 0) return;
    }
}

/* ---- api-ms-win-crt-string-l1-1-0.dll (the C locale: ASCII folding only) ---- */

__attribute__((weak))
void fle_imp_strcmp(void)
{
    uint64_t a = R[1], b = R[2];
    int64_t r;
    for (;; a++, b++) {
        r = (int64_t)fle_ld(a, 1) - (int64_t)fle_ld(b, 1);
        if (r != 0 || fle_ld(a, 1) == 0) break;
    }
    ret_i(r);
}

__attribute__((weak))
void fle_imp_strncmp(void)
{
    uint64_t a = R[1], b = R[2], n = R[8], i;
    int64_t r = 0;
    for (i = 0; i < n; i++, a++, b++) {
        r = (int64_t)fle_ld(a, 1) - (int64_t)fle_ld(b, 1);
        if (r != 0 || fle_ld(a, 1) == 0) break;
    }
    ret_i(r);
}

void fle_imp__stricmp(void)
{
    uint64_t a = R[1], b = R[2];
    int64_t r;
    for (;; a++, b++) {
        r = (int64_t)lower_c((unsigned)fle_ld(a, 1)) - (int64_t)lower_c((unsigned)fle_ld(b, 1));
        if (r != 0 || fle_ld(a, 1) == 0) break;
    }
    ret_i(r);
}

void fle_imp_wcscmp(void)
{
    uint64_t a = R[1], b = R[2];
    int64_t r;
    for (;; a += 2, b += 2) {
        r = (int64_t)fle_ld(a, 2) - (int64_t)fle_ld(b, 2);
        if (r != 0 || fle_ld(a, 2) == 0) break;
    }
    ret_i(r);
}

void fle_imp_wcscoll(void)
{
    fle_imp_wcscmp();
}

void fle_imp_wcsncmp(void)
{
    uint64_t a = R[1], b = R[2], n = R[8], i;
    int64_t r = 0;
    for (i = 0; i < n; i++, a += 2, b += 2) {
        r = (int64_t)fle_ld(a, 2) - (int64_t)fle_ld(b, 2);
        if (r != 0 || fle_ld(a, 2) == 0) break;
    }
    ret_i(r);
}

void fle_imp__wcsicmp(void)
{
    uint64_t a = R[1], b = R[2];
    int64_t r;
    for (;; a += 2, b += 2) {
        r = (int64_t)lower_c((unsigned)fle_ld(a, 2)) - (int64_t)lower_c((unsigned)fle_ld(b, 2));
        if (r != 0 || fle_ld(a, 2) == 0) break;
    }
    ret_i(r);
}

void fle_imp_wcsnlen(void)
{
    uint64_t n = R[8], i;
    for (i = 0; i < n; i++)
        if (fle_ld(R[1] + 2 * i, 2) == 0) break;
    ret_i((int64_t)i);
}

void fle_imp_strncpy(void)
{
    uint64_t dst = R[1], src = R[2], n = R[8], i;
    int end = 0;
    if (n == 0) {
        R[0] = dst;
        return;
    }
    for (i = 0; i < n; i++) {
        uint8_t ch = end ? 0 : (uint8_t)fle_ld(src + i, 1);
        if (ch == 0) end = 1;
        fle_st(dst + i, 1, ch);
    }
    R[0] = dst;
}

void fle_imp_strpbrk(void)
{
    uint64_t p;
    R[0] = 0;
    for (p = R[1];; p++) {
        uint8_t ch = (uint8_t)fle_ld(p, 1), k;
        if (ch == 0) return;
        for (k = 0;; k++) {
            uint8_t a = (uint8_t)fle_ld(R[2] + k, 1);
            if (a == 0) break;
            if (a == ch) {
                R[0] = p;
                return;
            }
        }
    }
}

void fle_imp_strcspn(void)
{
    uint64_t p, n = 0;
    for (p = R[1];; p++, n++) {
        uint8_t ch = (uint8_t)fle_ld(p, 1), k;
        if (ch == 0) break;
        for (k = 0;; k++) {
            uint8_t a = (uint8_t)fle_ld(R[2] + k, 1);
            if (a == 0) break;
            if (a == ch) {
                ret_i((int64_t)n);
                return;
            }
        }
    }
    ret_i((int64_t)n);
}

void fle_imp_wcscpy_s(void)
{
    uint64_t dst = R[1], n = R[2], src = R[8], i;
    for (i = 0;; i++) {
        uint16_t ch;
        if (i >= n) fle_stop("wcscpy_s", "the buffer is too small: the CRT calls the invalid parameter handler (not modelled)");
        ch = (uint16_t)fle_ld(src + 2 * i, 2);
        fle_st(dst + 2 * i, 2, ch);
        if (ch == 0) break;
    }
    ret_i(0);
}

void fle_imp_wcscat_s(void)
{
    uint64_t dst = R[1], n = R[2], src = R[8], i = 0, j;
    while (i < n && fle_ld(dst + 2 * i, 2) != 0) i++;
    if (i >= n) fle_stop("wcscat_s", "the buffer has no NUL: the CRT calls the invalid parameter handler (not modelled)");
    for (j = 0;; j++, i++) {
        uint16_t ch;
        if (i >= n) fle_stop("wcscat_s", "the buffer is too small: the CRT calls the invalid parameter handler (not modelled)");
        ch = (uint16_t)fle_ld(src + 2 * j, 2);
        fle_st(dst + 2 * i, 2, ch);
        if (ch == 0) break;
    }
    ret_i(0);
}

void fle_imp_toupper(void)
{
    int c = (int)R[1];
    ret_i(c >= 0 && c < 256 ? (int64_t)upper_c((unsigned)c) : c);
}

void fle_imp_tolower(void)
{
    int c = (int)R[1];
    ret_i(c >= 0 && c < 256 ? (int64_t)lower_c((unsigned)c) : c);
}

void fle_imp_isalnum(void)
{
    unsigned c = (unsigned)R[1];
    ret_i(c < 128 && (c >= '0' && c <= '9' ? 1 : (lower_c(c) >= 'a' && lower_c(c) <= 'z')));
}

void fle_imp_isdigit(void)
{
    unsigned c = (unsigned)R[1];
    ret_i(c >= '0' && c <= '9');
}

void fle_imp_isxdigit(void)
{
    unsigned c = (unsigned)R[1];
    ret_i((c >= '0' && c <= '9') || (lower_c(c) >= 'a' && lower_c(c) <= 'f'));
}

/* ---- api-ms-win-crt-heap-l1-1-0.dll (the C heap of the host: a guest pointer is a host pointer, as HeapAlloc's) ---- */

__attribute__((weak))
void fle_imp_malloc(void)
{
    uint64_t n = R[1];
    void *p = fle_host_size_fits(n ? n : 1) ? malloc((size_t)(n ? n : 1)) : NULL;
    R[0] = (uint64_t)(uintptr_t)p;
}

__attribute__((weak))
void fle_imp_calloc(void)
{
    uint64_t a = R[1], b = R[2], n;
    void *p;
    n = a * b;
    if (a && n / a != b) p = NULL;
    else p = fle_host_size_fits(n ? n : 1) ? calloc(1, (size_t)(n ? n : 1)) : NULL;
    R[0] = (uint64_t)(uintptr_t)p;
}

__attribute__((weak))
void fle_imp_realloc(void)
{
    uint64_t p = R[1], n = R[2];
    void *q;
    if (n == 0) {
        free((void *)(uintptr_t)p);
        R[0] = 0;
        return;
    }
    q = fle_host_size_fits(n) ? realloc((void *)(uintptr_t)p, (size_t)n) : NULL;
    R[0] = (uint64_t)(uintptr_t)q;
}

__attribute__((weak))
void fle_imp_free(void)
{
    if (R[1]) free((void *)(uintptr_t)R[1]);
    R[0] = 0;
}

void fle_imp__heapmin(void)
{
    ret_i(0);
}

/* ---- api-ms-win-crt-runtime-l1-1-0.dll: the start-up and shut-down tables of a DLL ---- */

/* The one table of the at-exit functions of the DLL (a DLL is not unloaded in this environment: the table runs at DLL_PROCESS_DETACH only). */
#define CRT_ONEXIT_MAX 64
static uint64_t onexit_fn[CRT_ONEXIT_MAX];
static unsigned onexit_n;

__attribute__((weak))
void fle_imp__initialize_onexit_table(void)
{
    ret_i(R[1] ? 0 : -1);
}

__attribute__((weak))
void fle_imp__register_onexit_function(void)
{
    if (onexit_n == CRT_ONEXIT_MAX) fle_stop("_register_onexit_function", "more at-exit functions than this run holds (a limit of this runtime)");
    onexit_fn[onexit_n++] = R[2];
    ret_i(0);
}

__attribute__((weak))
void fle_imp__execute_onexit_table(void)
{
    while (onexit_n) {
        uint64_t fn = onexit_fn[--onexit_n];
        (void)fle_call_guest(fn, 0, 0, 0, 0);
    }
    ret_i(0);
}

__attribute__((weak))
void fle_imp__initterm(void)
{
    uint64_t p;
    for (p = R[1]; p < R[2]; p += 8) {
        uint64_t fn = fle_ld(p, 8);
        if (fn) (void)fle_call_guest(fn, 0, 0, 0, 0);
    }
}

__attribute__((weak))
void fle_imp__initterm_e(void)
{
    uint64_t p;
    ret_i(0);
    for (p = R[1]; p < R[2]; p += 8) {
        uint64_t fn = fle_ld(p, 8);
        if (fn) {
            int64_t r = (int32_t)fle_call_guest(fn, 0, 0, 0, 0);
            if (r != 0) {
                ret_i(r);
                return;
            }
        }
    }
}

__attribute__((weak))
void fle_imp__configure_narrow_argv(void)
{
    ret_i(0);
}

__attribute__((weak))
void fle_imp__initialize_narrow_environment(void)
{
    ret_i(0);
}

void fle_imp__set_thread_local_invalid_parameter_handler(void)
{
    ret_i(0);
}

/* _set_abort_behavior returns the previous behaviour; the default is _WRITE_ABORT_MSG | _CALL_REPORTFAULT (Microsoft, _set_abort_behavior). */
void fle_imp__set_abort_behavior(void)
{
    ret_i(0x3);
}

static int crt_errno_v;

__attribute__((weak))
void fle_imp__errno(void)
{
    R[0] = (uint64_t)(uintptr_t)&crt_errno_v;
}

/* ---- api-ms-win-crt-locale-l1-1-0.dll: the C locale only ---- */

static const char crt_c_locale[] = "C";

void fle_imp_setlocale(void)
{
    uint64_t name = R[2];
    if (name == 0 || fle_ld(name, 1) == 0 || (fle_ld(name, 1) == 'C' && fle_ld(name + 1, 1) == 0)) {
        R[0] = (uint64_t)(uintptr_t)crt_c_locale;
        return;
    }
    R[0] = 0;
}

/* ---- api-ms-win-crt-math-l1-1-0.dll (the floating-point arguments in X[0], X[1], X[2] by position; the result in X[0]) ---- */

#define CRT_MATH1(NAME, EXPR)                                  \
    void fle_imp_##NAME(void)                                  \
    {                                                          \
        double x = X[0].f64[0];                                \
        X[0].f64[0] = (EXPR);                                  \
    }

#define CRT_MATH2(NAME, EXPR)                                  \
    void fle_imp_##NAME(void)                                  \
    {                                                          \
        double x = X[0].f64[0], y = X[1].f64[0];               \
        X[0].f64[0] = (EXPR);                                  \
    }

CRT_MATH1(sin, sin(x))
CRT_MATH1(cos, cos(x))
CRT_MATH1(tan, tan(x))
CRT_MATH1(asin, asin(x))
CRT_MATH1(acos, acos(x))
CRT_MATH1(atan, atan(x))
CRT_MATH1(sinh, sinh(x))
CRT_MATH1(cosh, cosh(x))
CRT_MATH1(tanh, tanh(x))
CRT_MATH1(asinh, asinh(x))
CRT_MATH1(acosh, acosh(x))
CRT_MATH1(atanh, atanh(x))
CRT_MATH1(exp, exp(x))
CRT_MATH1(exp2, exp2(x))
CRT_MATH1(expm1, expm1(x))
CRT_MATH1(log, log(x))
CRT_MATH1(log10, log10(x))
CRT_MATH1(log2, log2(x))
CRT_MATH1(log1p, log1p(x))
CRT_MATH1(sqrt, sqrt(x))
CRT_MATH1(cbrt, cbrt(x))
CRT_MATH1(fabs, fabs(x))
CRT_MATH1(floor, floor(x))
CRT_MATH1(ceil, ceil(x))
CRT_MATH1(round, round(x))
CRT_MATH1(erf, erf(x))
CRT_MATH1(erfc, erfc(x))
CRT_MATH2(pow, pow(x, y))
CRT_MATH2(atan2, atan2(x, y))
CRT_MATH2(fmod, fmod(x, y))
CRT_MATH2(hypot, hypot(x, y))
CRT_MATH2(copysign, copysign(x, y))
CRT_MATH2(nextafter, nextafter(x, y))

/* api-ms-win-crt-runtime-l1-1-0.dll: __fpe_flt_rounds() gives the rounding mode of float to int (the FLT_ROUNDS of float.h): 1, round to nearest, the mode the x64 FPU starts in
 * (#1386: python312.dll reads it in Py_InitializeFromConfig). */
void fle_imp___fpe_flt_rounds(void)
{
    R[0] = 1;
}

void fle_imp_fma(void)
{
    double x = X[0].f64[0], y = X[1].f64[0], z = X[2].f64[0];
    X[0].f64[0] = fma(x, y, z);
}

/* ldexp(double x, int exp): the exponent in R[2] (edx). */
__attribute__((weak))
void fle_imp_ldexp(void)
{
    X[0].f64[0] = ldexp(X[0].f64[0], (int)(int32_t)R[2]);
}

/* frexp(double x, int *exp) and modf(double x, double *ip): the pointer in R[2] (rdx). */
__attribute__((weak))
void fle_imp_frexp(void)
{
    int e = 0;
    double m = frexp(X[0].f64[0], &e);
    fle_st(R[2], 4, (uint32_t)e);
    X[0].f64[0] = m;
}

void fle_imp_modf(void)
{
    double ip = 0, f = modf(X[0].f64[0], &ip);
    uint64_t bits;
    memcpy(&bits, &ip, sizeof bits);
    fle_st(R[2], 8, bits);
    X[0].f64[0] = f;
}

/* ---- the calls of a kernel32 stub from the C library: arguments 1-4 in the registers, 5-7 in a fake stack (as fle_wall_ia2v.c).
 * R is saved and put back; the stub's result is returned. ---- */

static uint64_t crt_k(void (*fn)(void), uint64_t a1, uint64_t a2, uint64_t a3, uint64_t a4, uint64_t a5, uint64_t a6, uint64_t a7)
{
    uint64_t saved[16], st[8] = { 0, 0, 0, 0, 0, 0, 0, 0 }, r;

    memcpy(saved, R, sizeof saved);
    st[5] = a5;
    st[6] = a6;
    st[7] = a7;
    R[1] = a1;
    R[2] = a2;
    R[8] = a3;
    R[9] = a4;
    R[4] = (uint64_t)(uintptr_t)st;
    R[0] = 0;
    fn();
    r = R[0];
    memcpy(R, saved, sizeof saved);
    return r;
}

void fle_imp_GetEnvironmentStringsW(void);
void fle_imp_GetCurrentProcessId(void);
void fle_imp_ExitProcess(void);

/* A guest string of narrow characters (bytes) as a malloc'd string of UTF-16 units (each byte is one unit). */
static uint16_t *crt_wide_of(uint64_t p)
{
    size_t n = 0, i;
    uint16_t *w;
    while (fle_ld(p + n, 1)) n++;
    w = malloc((n + 1) * sizeof *w);
    if (!w) fle_stop("crt", "out of memory");
    for (i = 0; i < n; i++) w[i] = (uint16_t)fle_ld(p + i, 1);
    w[n] = 0;
    return w;
}

/* #1386 (ⓒ, a record of the Python start's reads, always printed): a wide text as ASCII (a unit above 0x7F is '?'), at most n - 1 units. */
static void crt_ascii(char *dst, size_t n, const uint16_t *s)
{
    size_t i;
    for (i = 0; i + 1 < n && s[i]; i++) dst[i] = s[i] < 0x80 ? (char)s[i] : '?';
    dst[i] = 0;
}

static void crt_trace(const char *api, const uint16_t *s, const char *res)
{
    char a[121];
    crt_ascii(a, sizeof a, s);
    fprintf(stderr, "fle: crt: %s \"%s\" -> %s\n", api, a, res);
}

static size_t crt_wlen(uint64_t p)
{
    size_t n = 0;
    while (fle_ld(p + 2 * n, 2)) n++;
    return n;
}

/* ---- api-ms-win-crt-stdio-l1-1-0.dll: a FILE is a crt_file. A file is a kernel32 handle of the virtual file system (fle_vfs.c);
 * the standard streams are the host's stdout and stderr and a stdin that holds no data (end of file). No console exists (_isatty answers
 * 0). A descriptor is an index of crt_fdt; 0, 1 and 2 are the standard streams. _setmode only records the mode: a file is read and
 * written as bytes either way. Nothing is buffered. ---- */

#define CRT_FD_MAX 256
#define CRT_O_ACCMODE 3
#define CRT_O_WRONLY 1
#define CRT_O_RDWR 2
#define CRT_O_APPEND 0x0008
#define CRT_O_CREAT 0x0100
#define CRT_O_TRUNC 0x0200
#define CRT_O_EXCL 0x0400
#define CRT_O_TEXT 0x4000
#define CRT_O_BINARY 0x8000
#define CRT_ENOENT 2
#define CRT_EBADF 9
#define CRT_EACCES 13
#define CRT_EINVAL 22
#define CRT_EMFILE 24
#define CRT_ESPIPE 29
#define CRT_ERANGE 34

typedef struct crt_file {
    uint64_t h;
    int std;
    int fd;
    int err, eof;
    int ungot;
    int mode;
    int refs;   /* the descriptors that name this file object (_dup, _dup2 add one; a close takes one away) */
} crt_file;

static crt_file crt_std[3] = {
    { 0, 3, 0, 0, 0, -1, CRT_O_TEXT, 1 },
    { 0, 1, 1, 0, 0, -1, CRT_O_TEXT, 1 },
    { 0, 2, 2, 0, 0, -1, CRT_O_TEXT, 1 },
};
static crt_file *crt_fdt[CRT_FD_MAX] = { &crt_std[0], &crt_std[1], &crt_std[2] };

static crt_file *crt_fd_get(int fd)
{
    if (fd < 0 || fd >= CRT_FD_MAX || !crt_fdt[fd]) {
        crt_errno_v = CRT_EBADF;
        return NULL;
    }
    return crt_fdt[fd];
}

/* A new file object with the lowest free descriptor; NULL (errno EMFILE) when none is free. The caller closes the handle on NULL. */
static crt_file *crt_file_new(uint64_t h, int mode)
{
    crt_file *f;
    int i;
    for (i = 3; i < CRT_FD_MAX && crt_fdt[i]; i++) {}
    if (i == CRT_FD_MAX) {
        crt_errno_v = CRT_EMFILE;
        return NULL;
    }
    f = calloc(1, sizeof *f);
    if (!f) fle_stop("crt", "out of memory");
    f->h = h;
    f->fd = i;
    f->ungot = -1;
    f->mode = mode;
    f->refs = 1;
    crt_fdt[i] = f;
    return f;
}

/* One descriptor `fd` of f goes away (_close, _dup2's old descriptor, fclose). The handle is closed, and the object freed, with its last
 * descriptor; the descriptor's slot is cleared only when it still names f. A standard stream's object is static and is never freed. */
static void crt_file_unlink(crt_file *f, int fd)
{
    if (crt_fdt[fd] == f) crt_fdt[fd] = NULL;
    if (f->std) return;
    if (--f->refs > 0) return;
    crt_k(fle_imp_CloseHandle, f->h, 0, 0, 0, 0, 0, 0);
    free(f);
}

static size_t crt_read_raw(crt_file *f, void *buf, size_t n)
{
    uint32_t got = 0;
    if (f->std == 3) {
        f->eof = 1;
        return 0;
    }
    if (f->std) {
        f->err = 1;
        crt_errno_v = CRT_EBADF;
        return 0;
    }
    if (n == 0) return 0;
    if (!crt_k(fle_imp_ReadFile, f->h, (uint64_t)(uintptr_t)buf, n, (uint64_t)(uintptr_t)&got, 0, 0, 0) || got == 0) {
        f->eof = 1;
        return 0;
    }
    return got;
}

/* Text mode (the default: _wfopen "r", _open without _O_BINARY) reads "\r\n" as "\n", as the C library does; a "\r" that is not followed by
 * "\n" stays. A "\r" at the end of the bytes read looks one byte ahead (that byte goes to ungot). Binary mode and the standard streams read the bytes as they are. */
static size_t crt_read(crt_file *f, void *buf, size_t n)
{
    unsigned char *p = buf;
    size_t k = 0, m = 0, i;
    if (f->std || f->mode == CRT_O_BINARY) {
        if (n && f->ungot >= 0) {
            p[0] = (unsigned char)f->ungot;
            f->ungot = -1;
            k = 1;
        }
        if (k < n) k += crt_read_raw(f, p + k, n - k);
        return k;
    }
    if (n == 0) return 0;
    if (f->ungot >= 0) {
        p[k++] = (unsigned char)f->ungot;
        f->ungot = -1;
    }
    if (k < n) k += crt_read_raw(f, p + k, n - k);
    if (k && p[k - 1] == '\r') {
        unsigned char d;
        if (crt_read_raw(f, &d, 1) == 1) {
            if (d == '\n') p[k - 1] = '\n';
            else f->ungot = d;
        }
    }
    for (i = 0; i < k; i++) {
        if (p[i] == '\r' && i + 1 < k && p[i + 1] == '\n') continue;
        p[m++] = p[i];
    }
    return m;
}

static size_t crt_write(crt_file *f, const void *buf, size_t n)
{
    uint32_t put = 0;
    if (f->std == 1 || f->std == 2) return fwrite(buf, 1, n, f->std == 1 ? stdout : stderr);
    if (f->std) {
        f->err = 1;
        crt_errno_v = CRT_EBADF;
        return 0;
    }
    if (n == 0) return 0;
    if (!crt_k(fle_imp_WriteFile, f->h, (uint64_t)(uintptr_t)buf, n, (uint64_t)(uintptr_t)&put, 0, 0, 0)) {
        f->err = 1;
        return 0;
    }
    return put;
}

/* The position after the move (SetFilePointerEx), or -1 with errno ESPIPE for a standard stream. method: 0 begin, 1 current, 2 end. */
static int64_t crt_seek(crt_file *f, int64_t off, uint32_t method)
{
    uint64_t np = 0;
    if (f->std) {
        crt_errno_v = CRT_ESPIPE;
        return -1;
    }
    if (!crt_k(fle_imp_SetFilePointerEx, f->h, (uint64_t)off, (uint64_t)(uintptr_t)&np, method, 0, 0, 0)) {
        crt_errno_v = CRT_EINVAL;
        return -1;
    }
    f->ungot = -1;
    f->eof = 0;
    return (int64_t)np;
}

/* CreateFileW with FILE_SHARE_READ | FILE_SHARE_WRITE and FILE_ATTRIBUTE_NORMAL. disp: 1 CREATE_NEW, 2 CREATE_ALWAYS, 3 OPEN_EXISTING,
 * 4 OPEN_ALWAYS, 5 TRUNCATE_EXISTING. A failure is ENOENT (the code is not kept: the stub's last error is not mapped). */
static crt_file *crt_open_path(const uint16_t *wpath, uint32_t access, uint32_t disp, int mode, int append)
{
    uint64_t h = crt_k(fle_imp_CreateFileW, (uint64_t)(uintptr_t)wpath, access, 3, 0, disp, 0x80, 0);
    crt_file *f;
    if (h == FLE_INVALID_HANDLE_VALUE) {
        crt_errno_v = CRT_ENOENT;
        return NULL;
    }
    f = crt_file_new(h, mode);
    if (!f) {
        crt_k(fle_imp_CloseHandle, h, 0, 0, 0, 0, 0, 0);
        return NULL;
    }
    if (append) crt_seek(f, 0, 2);
    return f;
}

static int crt_open_flags(const uint16_t *w, int oflag)
{
    int acc = oflag & CRT_O_ACCMODE;
    uint32_t access, disp;
    crt_file *f;
    access = ((acc == 0 || acc == CRT_O_RDWR) ? 0x80000000u : 0) | ((acc == CRT_O_WRONLY || acc == CRT_O_RDWR) ? 0x40000000u : 0);
    if (oflag & CRT_O_CREAT) disp = (oflag & CRT_O_EXCL) ? 1 : (oflag & CRT_O_TRUNC) ? 2 : 4;
    else disp = (oflag & CRT_O_TRUNC) ? 5 : 3;
    f = crt_open_path(w, access, disp, (oflag & CRT_O_BINARY) ? CRT_O_BINARY : CRT_O_TEXT, (oflag & CRT_O_APPEND) != 0);
    return f ? f->fd : -1;
}

/* _wfopen modes: r, w, a, each with + and b / t. Anything else is EINVAL (NULL). */
static crt_file *crt_fopen_w(const uint16_t *wpath, uint64_t wmode)
{
    uint32_t access = 0, disp = 0;
    int kind = 0, plus = 0, binary = 0;
    size_t i;
    for (i = 0;; i++) {
        uint16_t c = (uint16_t)fle_ld(wmode + 2 * i, 2);
        if (!c) break;
        if (c == 'r' || c == 'w' || c == 'a') kind = c;
        else if (c == '+') plus = 1;
        else if (c == 'b') binary = 1;
    }
    if (kind == 'r') {
        access = 0x80000000u;
        disp = 3;
    } else if (kind == 'w') {
        access = 0x40000000u;
        disp = 2;
    } else if (kind == 'a') {
        access = 0x40000000u;
        disp = 4;
    } else {
        crt_errno_v = CRT_EINVAL;
        return NULL;
    }
    if (plus) access = 0xC0000000u;
    return crt_open_path(wpath, access, disp, binary ? CRT_O_BINARY : CRT_O_TEXT, kind == 'a');
}

void fle_imp___acrt_iob_func(void)
{
    uint64_t i = (uint32_t)R[1];
    if (i >= 3) fle_stop("__acrt_iob_func", "a stream other than stdin, stdout and stderr (not implemented)");
    R[0] = (uint64_t)(uintptr_t)&crt_std[i];
}

void fle_imp__wfopen(void)
{
    crt_file *f = crt_fopen_w((const uint16_t *)(uintptr_t)R[1], R[2]);
    crt_trace("_wfopen", (const uint16_t *)(uintptr_t)R[1], f ? "opened" : "NULL");
    R[0] = f ? (uint64_t)(uintptr_t)f : 0;
}

void fle_imp__open(void)
{
    uint16_t *w = crt_wide_of(R[1]);
    ret_i(crt_open_flags(w, (int)(int32_t)R[2]));
    free(w);
}

void fle_imp__wopen(void)
{
    ret_i(crt_open_flags((const uint16_t *)(uintptr_t)R[1], (int)(int32_t)R[2]));
}

void fle_imp__open_osfhandle(void)
{
    crt_file *f = crt_file_new(R[1], ((int)(int32_t)R[2] & CRT_O_BINARY) ? CRT_O_BINARY : CRT_O_TEXT);
    ret_i(f ? f->fd : -1);
}

void fle_imp__close(void)
{
    crt_file *f = crt_fd_get((int)(int32_t)R[1]);
    if (!f) {
        ret_i(-1);
        return;
    }
    if (f->std) fle_stop("_close", "closing a standard stream (not implemented)");
    crt_file_unlink(f, (int)(int32_t)R[1]);
    ret_i(0);
}

void fle_imp__commit(void)
{
    crt_file *f = crt_fd_get((int)(int32_t)R[1]);
    if (!f) {
        ret_i(-1);
        return;
    }
    if (f->std) {
        ret_i(0);
        return;
    }
    ret_i(crt_k(fle_imp_FlushFileBuffers, f->h, 0, 0, 0, 0, 0, 0) ? 0 : -1);
}

void fle_imp__fileno(void)
{
    crt_file *f = (crt_file *)(uintptr_t)R[1];
    ret_i(f->fd);
}

void fle_imp__get_osfhandle(void)
{
    crt_file *f = crt_fd_get((int)(int32_t)R[1]);
    if (!f) {
        ret_i(-1);
        return;
    }
    if (f->std) {
        crt_errno_v = CRT_EBADF;
        ret_i(-1);
        return;
    }
    R[0] = f->h;
}

/* api-ms-win-crt-stdio: _dup (MSDN: _dup) and _dup2 (MSDN: _dup2). The new descriptor names the same file object as fd, so the two share
 * the file position and the handle (the page's "the same file" is kept: the object is shared, not copied). _dup returns the lowest free
 * descriptor from 3 on; _dup2 closes the descriptor it is given when that one is open, and returns 0. A descriptor that is not open: EBADF
 * and -1. The same descriptor for both: _dup2 returns 0 and changes nothing (the page). */
void fle_imp__dup(void)
{
    crt_file *f = crt_fd_get((int)(int32_t)R[1]);
    int i;

    if (!f) {
        ret_i(-1);
        return;
    }
    for (i = 3; i < CRT_FD_MAX && crt_fdt[i]; i++) {}
    if (i == CRT_FD_MAX) {
        crt_errno_v = CRT_EMFILE;
        ret_i(-1);
        return;
    }
    crt_fdt[i] = f;
    f->refs++;
    ret_i(i);
}

void fle_imp__dup2(void)
{
    int fd1 = (int)(int32_t)R[1], fd2 = (int)(int32_t)R[2];
    crt_file *f = crt_fd_get(fd1);

    if (!f) {
        ret_i(-1);
        return;
    }
    if (fd2 < 0 || fd2 >= CRT_FD_MAX) {
        crt_errno_v = CRT_EBADF;
        ret_i(-1);
        return;
    }
    if (fd1 == fd2) {
        ret_i(0);
        return;
    }
    if (crt_fdt[fd2]) crt_file_unlink(crt_fdt[fd2], fd2);
    crt_fdt[fd2] = f;
    f->refs++;
    ret_i(0);
}

/* No console and no terminal exists in this environment: no descriptor is a terminal. */
void fle_imp__isatty(void)
{
    ret_i(0);
}

void fle_imp__lseek(void)
{
    crt_file *f = crt_fd_get((int)(int32_t)R[1]);
    int64_t p;
    if (!f) {
        ret_i(-1);
        return;
    }
    p = crt_seek(f, (int64_t)(int32_t)R[2], (uint32_t)R[8]);
    ret_i(p < 0 ? -1 : (int64_t)(int32_t)p);
}

void fle_imp__lseeki64(void)
{
    crt_file *f = crt_fd_get((int)(int32_t)R[1]);
    if (!f) {
        ret_i(-1);
        return;
    }
    ret_i(crt_seek(f, (int64_t)R[2], (uint32_t)R[8]));
}

void fle_imp__read(void)
{
    crt_file *f = crt_fd_get((int)(int32_t)R[1]);
    size_t n = (size_t)(uint32_t)R[8];
    if (!f) {
        ret_i(-1);
        return;
    }
    ret_i((int64_t)crt_read(f, (void *)fle_addr(R[2], n, 1), n));
}

void fle_imp__write(void)
{
    crt_file *f = crt_fd_get((int)(int32_t)R[1]);
    size_t n = (size_t)(uint32_t)R[8];
    size_t k;
    if (!f) {
        ret_i(-1);
        return;
    }
    k = crt_write(f, (const void *)fle_addr(R[2], n, 0), n);
    ret_i(k == n ? (int64_t)k : -1);
}

void fle_imp__setmode(void)
{
    crt_file *f = crt_fd_get((int)(int32_t)R[1]);
    int old;
    if (!f) {
        ret_i(-1);
        return;
    }
    old = f->mode;
    f->mode = ((int)(int32_t)R[2] & CRT_O_BINARY) ? CRT_O_BINARY : CRT_O_TEXT;
    ret_i(old);
}

void fle_imp__fdopen(void)
{
    crt_file *f = crt_fd_get((int)(int32_t)R[1]);
    R[0] = f ? (uint64_t)(uintptr_t)f : 0;
}

void fle_imp_clearerr(void)
{
    crt_file *f = (crt_file *)(uintptr_t)R[1];
    f->err = 0;
    f->eof = 0;
}

void fle_imp_feof(void)
{
    ret_i(((crt_file *)(uintptr_t)R[1])->eof ? 1 : 0);
}

void fle_imp_ferror(void)
{
    ret_i(((crt_file *)(uintptr_t)R[1])->err ? 1 : 0);
}

void fle_imp_fflush(void)
{
    crt_file *f = (crt_file *)(uintptr_t)R[1];
    if (f && f->std == 1) fflush(stdout);
    if (f && f->std == 2) fflush(stderr);
    ret_i(0);
}

void fle_imp_setvbuf(void)
{
    ret_i(0);
}

void fle_imp_fclose(void)
{
    crt_file *f = (crt_file *)(uintptr_t)R[1];
    if (f->std) {
        fflush(f->std == 1 ? stdout : stderr);
        ret_i(0);
        return;
    }
    crt_file_unlink(f, f->fd);
    ret_i(0);
}

void fle_imp_fread(void)
{
    crt_file *f = (crt_file *)(uintptr_t)R[9];
    size_t size = (size_t)R[2], total = size * (size_t)R[8], got;
    if (!f || total == 0) {
        R[0] = 0;
        return;
    }
    got = crt_read(f, (void *)fle_addr(R[1], total, 1), total);
    R[0] = got / size;
}

void fle_imp_fwrite(void)
{
    crt_file *f = (crt_file *)(uintptr_t)R[9];
    size_t size = (size_t)R[2], total = size * (size_t)R[8], put;
    if (!f || total == 0) {
        R[0] = 0;
        return;
    }
    put = crt_write(f, (const void *)fle_addr(R[1], total, 0), total);
    R[0] = put / size;
}

void fle_imp_fgets(void)
{
    uint64_t dst = R[1];
    int n = (int)(int32_t)R[2], k = 0;
    crt_file *f = (crt_file *)(uintptr_t)R[8];
    unsigned char c;
    if (n <= 0 || !f) {
        R[0] = 0;
        return;
    }
    while (k < n - 1) {
        if (crt_read(f, &c, 1) != 1) break;
        fle_st(dst + (uint64_t)k, 1, c);
        k++;
        if (c == '\n') break;
    }
    if (k == 0) {
        R[0] = 0;
        return;
    }
    fle_st(dst + (uint64_t)k, 1, 0);
    R[0] = dst;
}

void fle_imp_fputc(void)
{
    crt_file *f = (crt_file *)(uintptr_t)R[2];
    unsigned char c = (unsigned char)R[1];
    ret_i(crt_write(f, &c, 1) == 1 ? (int64_t)c : -1);
}

void fle_imp_fputs(void)
{
    crt_file *f = (crt_file *)(uintptr_t)R[2];
    const char *s = (const char *)fle_addr(R[1], 1, 0);
    size_t n = strlen(s);
    ret_i(crt_write(f, s, n) == n ? 0 : -1);
}

void fle_imp_puts(void)
{
    const char *s = (const char *)fle_addr(R[1], 1, 0);
    size_t n = strlen(s);
    ret_i(crt_write(&crt_std[1], s, n) == n && crt_write(&crt_std[1], "\n", 1) == 1 ? 0 : -1);
}

void fle_imp_getc(void)
{
    crt_file *f = (crt_file *)(uintptr_t)R[1];
    unsigned char c = 0;
    ret_i(crt_read(f, &c, 1) == 1 ? (int64_t)c : -1);
}

void fle_imp_ungetc(void)
{
    crt_file *f = (crt_file *)(uintptr_t)R[2];
    int c = (int)(int32_t)R[1];
    if (c == -1) {
        ret_i(-1);
        return;
    }
    f->ungot = c & 0xff;
    f->eof = 0;
    ret_i(c & 0xff);
}

void fle_imp_ftell(void)
{
    crt_file *f = (crt_file *)(uintptr_t)R[1];
    ret_i(crt_seek(f, 0, 1));
}

void fle_imp_rewind(void)
{
    crt_file *f = (crt_file *)(uintptr_t)R[1];
    crt_seek(f, 0, 0);
    f->err = 0;
}

/* ---- the formatted output of the stdio (__stdio_common_v*printf). The text is built as code units (a narrow argument is a byte, a
 * wide one a UTF-16 unit), then written: a narrow output keeps the units below 0x100 and writes '?' for the others (the C locale); a
 * wide output widens the bytes. The conversions are those of the C library: %d %i %u %o %x %X %c %C %s %S %p %n %f %F %e %E %g %G %a %A,
 * the flags - + space # 0, the width and the precision (a * takes the argument), the sizes hh h l ll I32 I64 I j z t L w. ---- */

typedef struct crt_out {
    uint32_t *s;
    size_t n, cap;
} crt_out;

static void crt_out_put(crt_out *o, uint32_t u)
{
    if (o->n + 2 > o->cap) {
        size_t cap = o->cap ? o->cap * 2 : 256;
        uint32_t *s = realloc(o->s, cap * sizeof *s);
        if (!s) fle_stop("stdio", "out of memory while formatting");
        o->s = s;
        o->cap = cap;
    }
    o->s[o->n++] = u;
}

static void crt_out_text(crt_out *o, const char *s, size_t len)
{
    size_t i;
    for (i = 0; i < len; i++) crt_out_put(o, (unsigned char)s[i]);
}

static void crt_out_pad(crt_out *o, size_t k)
{
    while (k--) crt_out_put(o, ' ');
}

static uint64_t crt_va(uint64_t *ap)
{
    uint64_t v = fle_ld(*ap, 8);
    *ap += 8;
    return v;
}

/* The format as code units, with its NUL. */
static uint32_t *crt_units(uint64_t p, int wide)
{
    size_t n = 0, cap = 0;
    uint32_t *s = NULL, *t;
    for (;;) {
        uint32_t u = wide ? (uint32_t)fle_ld(p + 2 * n, 2) : (uint32_t)fle_ld(p + n, 1);
        if (n + 1 >= cap) {
            cap = cap ? cap * 2 : 128;
            t = realloc(s, cap * sizeof *s);
            if (!t) fle_stop("stdio", "out of memory while formatting");
            s = t;
        }
        s[n++] = u;
        if (!u) break;
    }
    return s;
}

static void crt_emit_str(crt_out *o, uint64_t p, int wide, int prec, int width, int left)
{
    size_t len = 0, i;
    if (!p) {
        crt_out_text(o, "(null)", 6);
        return;
    }
    while ((prec < 0 || len < (size_t)prec) && (wide ? fle_ld(p + 2 * len, 2) : fle_ld(p + len, 1))) len++;
    if (!left && width > (int)len) crt_out_pad(o, (size_t)width - len);
    for (i = 0; i < len; i++) crt_out_put(o, wide ? (uint32_t)fle_ld(p + 2 * i, 2) : (uint32_t)fle_ld(p + i, 1));
    if (left && width > (int)len) crt_out_pad(o, (size_t)width - len);
}

/* kind: 0 signed (bits is the value, sign-extended to 64), 1 unsigned, 2 double (bits is the IEEE 754 pattern). The host formats it
 * with the same flags, width and precision; the length modifier is "ll" for the integers. */
static void crt_emit_host(crt_out *o, const char *flags, int width, int prec, const char *len, char conv, int kind, uint64_t bits)
{
    char spec[64], *buf;
    int k = 0, n;
    const char *q;
    spec[k++] = '%';
    for (q = flags; *q && k < 16; q++) spec[k++] = *q;
    if (width >= 0) k += snprintf(spec + k, sizeof spec - (size_t)k, "%d", width);
    if (prec >= 0) k += snprintf(spec + k, sizeof spec - (size_t)k, ".%d", prec);
    snprintf(spec + k, sizeof spec - (size_t)k, "%s%c", len, conv);
    if (kind == 2) {
        double d;
        memcpy(&d, &bits, sizeof d);
        n = snprintf(NULL, 0, spec, d);
        buf = malloc((size_t)n + 1);
        if (!buf) fle_stop("stdio", "out of memory while formatting");
        snprintf(buf, (size_t)n + 1, spec, d);
    } else if (kind == 0) {
        long long v = (long long)bits;
        n = snprintf(NULL, 0, spec, v);
        buf = malloc((size_t)n + 1);
        if (!buf) fle_stop("stdio", "out of memory while formatting");
        snprintf(buf, (size_t)n + 1, spec, v);
    } else {
        unsigned long long v = (unsigned long long)bits;
        n = snprintf(NULL, 0, spec, v);
        buf = malloc((size_t)n + 1);
        if (!buf) fle_stop("stdio", "out of memory while formatting");
        snprintf(buf, (size_t)n + 1, spec, v);
    }
    crt_out_text(o, buf, (size_t)n);
    free(buf);
}

static void crt_format(crt_out *o, int wide, uint64_t fp, uint64_t ap)
{
    uint32_t *f = crt_units(fp, wide);
    size_t i = 0;
    while (f[i]) {
        uint32_t c = f[i++];
        char flags[16];
        int nf = 0, width = -1, prec = -1, left = 0, sz = 0, bits;
        int wa;
        uint64_t raw;
        if (c != '%') {
            crt_out_put(o, c);
            continue;
        }
        if (f[i] == '%') {
            crt_out_put(o, '%');
            i++;
            continue;
        }
        while (f[i] == '-' || f[i] == '+' || f[i] == ' ' || f[i] == '#' || f[i] == '0') {
            if (nf < 8) flags[nf++] = (char)f[i];
            i++;
        }
        flags[nf] = 0;
        left = strchr(flags, '-') != NULL;
        if (f[i] == '*') {
            int w = (int)(int32_t)crt_va(&ap);
            i++;
            if (w < 0) {
                w = -w;
                if (nf < 8) {
                    flags[nf++] = '-';
                    flags[nf] = 0;
                }
                left = 1;
            }
            width = w;
        } else if (f[i] >= '0' && f[i] <= '9') {
            width = 0;
            while (f[i] >= '0' && f[i] <= '9') width = width * 10 + (int)(f[i++] - '0');
        }
        if (f[i] == '.') {
            i++;
            prec = 0;
            if (f[i] == '*') {
                prec = (int)(int32_t)crt_va(&ap);
                i++;
            } else {
                while (f[i] >= '0' && f[i] <= '9') prec = prec * 10 + (int)(f[i++] - '0');
            }
        }
        if (f[i] == 'h') {
            i++;
            if (f[i] == 'h') {
                i++;
                sz = 1;
            } else {
                sz = 2;
            }
        } else if (f[i] == 'l') {
            i++;
            if (f[i] == 'l') {
                i++;
                sz = 4;
            } else {
                sz = 3;
            }
        } else if (f[i] == 'I') {
            i++;
            if (f[i] == '6' && f[i + 1] == '4') {
                i += 2;
                sz = 4;
            } else if (f[i] == '3' && f[i + 1] == '2') {
                i += 2;
                sz = 5;
            } else {
                sz = 7;
            }
        } else if (f[i] == 'j' || f[i] == 'z' || f[i] == 't') {
            i++;
            sz = 4;
        } else if (f[i] == 'L') {
            i++;
            sz = 8;
        } else if (f[i] == 'w') {
            i++;
        }
        if (!f[i]) break;
        c = f[i++];
        bits = (sz == 1) ? 8 : (sz == 2) ? 16 : (sz == 4 || sz == 7 || sz == 8) ? 64 : 32;
        switch (c) {
        case 'd':
        case 'i': {
            int64_t sv;
            raw = crt_va(&ap);
            sv = (int64_t)(raw << (64 - bits)) >> (64 - bits);
            crt_emit_host(o, flags, width, prec, "ll", 'd', 0, (uint64_t)sv);
            break;
        }
        case 'u':
        case 'x':
        case 'X':
        case 'o': {
            uint64_t mask = bits == 64 ? UINT64_MAX : ((uint64_t)1 << bits) - 1;
            raw = crt_va(&ap) & mask;
            crt_emit_host(o, flags, width, prec, "ll", (char)c, 1, raw);
            break;
        }
        case 'p':
            raw = crt_va(&ap);
            crt_emit_host(o, "0", 16, -1, "ll", 'X', 1, raw);
            break;
        case 'c':
        case 'C': {
            uint64_t v;
            wa = sz == 3 ? 1 : (sz == 1 || sz == 2) ? 0 : (c == 'c' ? wide : !wide);
            v = crt_va(&ap);
            if (!left && width > 1) crt_out_pad(o, (size_t)width - 1);
            crt_out_put(o, wa ? (uint32_t)(v & 0xffff) : (uint32_t)(v & 0xff));
            if (left && width > 1) crt_out_pad(o, (size_t)width - 1);
            break;
        }
        case 's':
        case 'S':
            wa = sz == 3 ? 1 : (sz == 1 || sz == 2) ? 0 : (c == 's' ? wide : !wide);
            crt_emit_str(o, crt_va(&ap), wa, prec, width, left);
            break;
        case 'n':
            raw = crt_va(&ap);
            if (raw) fle_st(raw, sz == 4 || sz == 7 ? 8 : 4, (uint64_t)o->n);
            break;
        case 'f':
        case 'F':
        case 'e':
        case 'E':
        case 'g':
        case 'G':
        case 'a':
        case 'A':
            raw = crt_va(&ap);
            crt_emit_host(o, flags, width, prec, "", (char)c, 2, raw);
            break;
        default:
            fle_stop("stdio", "a printf conversion that is not implemented");
        }
    }
    free(f);
}

void fle_imp___stdio_common_vfprintf(void)
{
    crt_file *f = (crt_file *)(uintptr_t)R[2];
    crt_out o = { NULL, 0, 0 };
    char *b;
    size_t i;
    if (!f) {
        ret_i(-1);
        return;
    }
    crt_format(&o, 0, R[8], fle_arg(5));
    b = malloc(o.n + 1);
    if (!b) fle_stop("stdio", "out of memory while formatting");
    for (i = 0; i < o.n; i++) b[i] = (char)(o.s[i] < 0x100 ? o.s[i] : '?');
    ret_i(crt_write(f, b, o.n) == o.n ? (int64_t)o.n : -1);
    free(b);
    free(o.s);
}

/* The output to a buffer of `count` units: a NULL buffer counts; a result that does not fit is truncated, NUL-terminated and -1. */
static void crt_to_buffer(uint64_t buf, size_t count, uint64_t fmt, uint64_t ap, int wide_fmt, int wide_out)
{
    crt_out o = { NULL, 0, 0 };
    size_t i, k;
    int64_t r;
    crt_format(&o, wide_fmt, fmt, ap);
    if (buf && count) {
        k = o.n < count - 1 ? o.n : count - 1;
        for (i = 0; i < k; i++) {
            uint32_t u = o.s[i];
            if (wide_out) fle_st(buf + 2 * i, 2, u & 0xffff);
            else fle_st(buf + i, 1, u < 0x100 ? u : '?');
        }
        if (wide_out) fle_st(buf + 2 * k, 2, 0);
        else fle_st(buf + k, 1, 0);
    }
    r = (buf && o.n >= count) ? -1 : (int64_t)o.n;
    free(o.s);
    ret_i(r);
}

__attribute__((weak))
void fle_imp___stdio_common_vsprintf(void)
{
    crt_to_buffer(R[2], (size_t)R[8], R[9], fle_arg(6), 0, 0);
}

__attribute__((weak))
void fle_imp___stdio_common_vswprintf(void)
{
    crt_to_buffer(R[2], (size_t)R[8], R[9], fle_arg(6), 1, 1);
}

/* ---- api-ms-win-crt-runtime-l1-1-0.dll: the process ends and the aborts. A signal is never delivered in this environment, so signal
 * installs nothing (it answers SIG_DFL, the previous handler) and raise does nothing. ---- */

void fle_imp_exit(void)
{
    fle_imp_ExitProcess();
}

void fle_imp__exit(void)
{
    fle_imp_ExitProcess();
}

/* api-ms-win-crt-runtime: _cexit (MSDN: _cexit) does the cleanup of exit (the streams are flushed) and does not terminate the process: it
 * returns to the caller. Weak: the plugin worker's vst_crt.c defines the same name (the two links are separate). */
__attribute__((weak))
void fle_imp__cexit(void)
{
    fflush(NULL);
}

void fle_imp_abort(void)
{
    fle_stop("abort", "the C library's abort (a fatal error of the program) stops the run");
}

void fle_imp__getpid(void)
{
    ret_i((int64_t)(int32_t)crt_k(fle_imp_GetCurrentProcessId, 0, 0, 0, 0, 0, 0, 0));
}

void fle_imp_strerror(void)
{
    R[0] = (uint64_t)(uintptr_t)strerror((int)(int32_t)R[1]);
}

void fle_imp_raise(void)
{
    ret_i(0);
}

void fle_imp_signal(void)
{
    ret_i(0);
}

/* ---- api-ms-win-crt-time-l1-1-0.dll: the clock of the virtual environment (fle_time.c). The tm of the guest is the VC layout: nine
 * int fields, 36 bytes. ---- */

static int64_t crt_unix_now(void)
{
    return (int64_t)(fle_time_now_filetime() / 10000000u) - 11644473600LL;
}

static void crt_tm_store(uint64_t p, const struct tm *t)
{
    fle_st(p + 0, 4, (uint32_t)t->tm_sec);
    fle_st(p + 4, 4, (uint32_t)t->tm_min);
    fle_st(p + 8, 4, (uint32_t)t->tm_hour);
    fle_st(p + 12, 4, (uint32_t)t->tm_mday);
    fle_st(p + 16, 4, (uint32_t)t->tm_mon);
    fle_st(p + 20, 4, (uint32_t)t->tm_year);
    fle_st(p + 24, 4, (uint32_t)t->tm_wday);
    fle_st(p + 28, 4, (uint32_t)t->tm_yday);
    fle_st(p + 32, 4, (uint32_t)t->tm_isdst);
}

static void crt_tm_load(uint64_t p, struct tm *t)
{
    memset(t, 0, sizeof *t);
    t->tm_sec = (int)(int32_t)fle_ld(p + 0, 4);
    t->tm_min = (int)(int32_t)fle_ld(p + 4, 4);
    t->tm_hour = (int)(int32_t)fle_ld(p + 8, 4);
    t->tm_mday = (int)(int32_t)fle_ld(p + 12, 4);
    t->tm_mon = (int)(int32_t)fle_ld(p + 16, 4);
    t->tm_year = (int)(int32_t)fle_ld(p + 20, 4);
    t->tm_wday = (int)(int32_t)fle_ld(p + 24, 4);
    t->tm_yday = (int)(int32_t)fle_ld(p + 28, 4);
    t->tm_isdst = (int)(int32_t)fle_ld(p + 32, 4);
}

void fle_imp__time64(void)
{
    int64_t t = crt_unix_now();
    if (R[1]) fle_st(R[1], 8, (uint64_t)t);
    R[0] = (uint64_t)t;
}

__attribute__((weak))
void fle_imp__gmtime64_s(void)
{
    time_t tt = (time_t)(int64_t)fle_ld(R[2], 8);
    struct tm t;
    if (!gmtime_r(&tt, &t)) {
        ret_i(CRT_EINVAL);
        return;
    }
    crt_tm_store(R[1], &t);
    ret_i(0);
}

__attribute__((weak))
void fle_imp__localtime64_s(void)
{
    time_t tt = (time_t)(int64_t)fle_ld(R[2], 8);
    struct tm t;
    if (!localtime_r(&tt, &t)) {
        ret_i(CRT_EINVAL);
        return;
    }
    crt_tm_store(R[1], &t);
    ret_i(0);
}

__attribute__((weak))
void fle_imp__mktime64(void)
{
    struct tm t;
    time_t r;
    crt_tm_load(R[1], &t);
    r = mktime(&t);
    if (r != (time_t)-1) crt_tm_store(R[1], &t);
    R[0] = (uint64_t)(int64_t)r;
}

void fle_imp__tzset(void)
{
}

/* ---- api-ms-win-crt-environment-l1-1-0.dll: the variables are those of the virtual environment (fle_env.c). ---- */

static char crt_getenv_buf[32768];
static uint64_t crt_wenviron_var;

void fle_imp_crt_env_lookup(void)
{
    uint16_t *w = crt_wide_of(R[1]);
    const uint16_t *v = fle_env_get(w);
    size_t i;
    char r[121] = "NULL";

    if (v) crt_ascii(r, sizeof r, v);
    crt_trace("getenv", w, r);
    free(w);
    if (!v) {
        R[0] = 0;
        return;
    }
    for (i = 0; v[i] && i + 1 < sizeof crt_getenv_buf; i++) crt_getenv_buf[i] = v[i] < 0x80 ? (char)v[i] : '?';
    crt_getenv_buf[i] = 0;
    R[0] = (uint64_t)(uintptr_t)crt_getenv_buf;
}

void fle_imp_crt_wenv_lookup(void)
{
    const uint16_t *v = fle_env_get((const uint16_t *)(uintptr_t)R[1]);
    char r[121] = "NULL";

    if (v) crt_ascii(r, sizeof r, v);
    crt_trace("_wgetenv", (const uint16_t *)(uintptr_t)R[1], r);
    if (R[1] != 0 && fle_ld(R[1], 2) == 0) fprintf(stderr, "fle: crt: _wgetenv \"\" the caller %#llx\n", (unsigned long long)fle_ld(R[4], 8));
    R[0] = (uint64_t)(uintptr_t)v;
}

/* _wenviron: the environment block of GetEnvironmentStringsW as an array of pointers, NULL-terminated. */
void fle_imp___p__wenviron(void)
{
    uint64_t blk = crt_k(fle_imp_GetEnvironmentStringsW, 0, 0, 0, 0, 0, 0, 0);
    size_t n = 0, i = 0, k;
    uint64_t *arr;
    if (!blk) fle_stop("__p__wenviron", "GetEnvironmentStringsW gave no block");
    for (;;) {
        size_t len = crt_wlen(blk + 2 * i);
        if (!len) break;
        n++;
        i += len + 1;
    }
    arr = calloc(n + 1, sizeof *arr);
    if (!arr) fle_stop("__p__wenviron", "out of memory");
    i = 0;
    for (k = 0; k < n; k++) {
        arr[k] = blk + 2 * i;
        i += crt_wlen(blk + 2 * i) + 1;
    }
    crt_wenviron_var = (uint64_t)(uintptr_t)arr;
    R[0] = (uint64_t)(uintptr_t)&crt_wenviron_var;
}

/* _wgetcwd(buffer, maxlen): the current directory (GetCurrentDirectoryW). A NULL buffer gets a malloc'd one, as the C library does. */
void fle_imp__wgetcwd(void)
{
    uint64_t buf = R[1], n = R[2], r;
    uint16_t *own = NULL;
    if (!buf) {
        n = 32768;
        own = malloc(n * sizeof *own);
        if (!own) fle_stop("_wgetcwd", "out of memory");
        buf = (uint64_t)(uintptr_t)own;
    }
    r = crt_k(fle_imp_GetCurrentDirectoryW, n, buf, 0, 0, 0, 0, 0);
    if (r == 0 || r + 1 > n) {
        crt_errno_v = r == 0 ? CRT_ENOENT : CRT_ERANGE;
        free(own);
        R[0] = 0;
        return;
    }
    R[0] = buf;
}

/* ---- api-ms-win-crt-convert-l1-1-0.dll and the string functions of the C locale (a unit above 0xFF does not convert). ---- */

static long long crt_clamp(long long v, long long lo, long long hi, int *range)
{
    if (v < lo) {
        *range = 1;
        return lo;
    }
    if (v > hi) {
        *range = 1;
        return hi;
    }
    return v;
}

void fle_imp_strtol(void)
{
    char *e = NULL;
    long long v = strtoll((const char *)fle_addr(R[1], 1, 0), &e, (int)(int32_t)R[8]);
    int range = 0;
    if (R[2]) fle_st(R[2], 8, (uint64_t)(uintptr_t)(e ? e : (char *)(uintptr_t)R[1]));
    v = crt_clamp(v, INT32_MIN, INT32_MAX, &range);
    if (range) crt_errno_v = CRT_ERANGE;
    R[0] = (uint64_t)(int64_t)v;
}

void fle_imp_strtoul(void)
{
    char *e = NULL;
    unsigned long long v = strtoull((const char *)fle_addr(R[1], 1, 0), &e, (int)(int32_t)R[8]);
    if (R[2]) fle_st(R[2], 8, (uint64_t)(uintptr_t)(e ? e : (char *)(uintptr_t)R[1]));
    if (v > UINT32_MAX) {
        crt_errno_v = CRT_ERANGE;
        v = UINT32_MAX;
    }
    R[0] = (uint64_t)v;
}

void fle_imp_wcstol(void)
{
    size_t n = crt_wlen(R[1]), i;
    char *tmp = malloc(n + 1), *e = NULL;
    long long v;
    int range = 0;
    if (!tmp) fle_stop("wcstol", "out of memory");
    for (i = 0; i < n; i++) tmp[i] = fle_ld(R[1] + 2 * i, 2) < 0x80 ? (char)fle_ld(R[1] + 2 * i, 2) : '?';
    tmp[n] = 0;
    v = strtoll(tmp, &e, (int)(int32_t)R[8]);
    if (R[2]) fle_st(R[2], 8, R[1] + 2 * (uint64_t)(e ? e - tmp : 0));
    free(tmp);
    v = crt_clamp(v, INT32_MIN, INT32_MAX, &range);
    if (range) crt_errno_v = CRT_ERANGE;
    R[0] = (uint64_t)(int64_t)v;
}

/* wcstombs(char *dst, const wchar_t *src, size_t n): the units below 0x100 as bytes; a larger unit is EILSEQ (-1). */
void fle_imp_wcstombs(void)
{
    uint64_t dst = R[1], src = R[2];
    size_t n = (size_t)R[8], i = 0;
    for (;;) {
        uint64_t u = fle_ld(src + 2 * i, 2);
        if (u >= 0x100) {
            R[0] = (uint64_t)-1;
            return;
        }
        if (dst && i < n) fle_st(dst + i, 1, u);
        if (!u) break;
        i++;
    }
    R[0] = i;
}

void fle_imp_mbstowcs(void)
{
    uint64_t dst = R[1], src = R[2];
    size_t n = (size_t)R[8], i = 0;
    for (;;) {
        uint64_t u = fle_ld(src + i, 1);
        if (dst && i < n) fle_st(dst + 2 * i, 2, u);
        if (!u) break;
        i++;
    }
    R[0] = i;
}

/* wcsncpy_s(dst, size, src, count): errno_t. count is _TRUNCATE (all ones) or a count below size. */
void fle_imp_wcsncpy_s(void)
{
    uint64_t d = R[1], size = R[2], s = R[8], count = R[9], i = 0, limit;
    if (!d || size == 0) {
        ret_i(CRT_EINVAL);
        return;
    }
    if (!s) {
        fle_st(d, 2, 0);
        ret_i(CRT_EINVAL);
        return;
    }
    if (count == UINT64_MAX) limit = size - 1;
    else if (count >= size) {
        fle_st(d, 2, 0);
        ret_i(CRT_ERANGE);
        return;
    } else limit = count;
    while (i < limit && fle_ld(s + 2 * i, 2)) {
        fle_st(d + 2 * i, 2, fle_ld(s + 2 * i, 2));
        i++;
    }
    fle_st(d + 2 * i, 2, 0);
    ret_i(count == UINT64_MAX && i == limit && fle_ld(s + 2 * i, 2) ? 80 : 0);
}

static int crt_in_set(uint64_t set, uint64_t c)
{
    size_t k;
    for (k = 0; fle_ld(set + 2 * k, 2); k++)
        if (fle_ld(set + 2 * k, 2) == c) return 1;
    return 0;
}

/* wcstok_s(str, delim, context): strtok_r on UTF-16 units. */
void fle_imp_wcstok_s(void)
{
    uint64_t s = R[1], d = R[2], ctx = R[8], tok;
    if (!s) s = fle_ld(ctx, 8);
    if (!s) {
        R[0] = 0;
        return;
    }
    while (fle_ld(s, 2) && crt_in_set(d, fle_ld(s, 2))) s += 2;
    if (!fle_ld(s, 2)) {
        fle_st(ctx, 8, s);
        R[0] = 0;
        return;
    }
    tok = s;
    while (fle_ld(s, 2) && !crt_in_set(d, fle_ld(s, 2))) s += 2;
    if (fle_ld(s, 2)) {
        fle_st(s, 2, 0);
        s += 2;
    }
    fle_st(ctx, 8, s);
    R[0] = tok;
}

void fle_imp_wcsxfrm(void)
{
    uint64_t dst = R[1], src = R[2];
    size_t n = (size_t)R[8], len = crt_wlen(src), i;
    if (dst && n > len)
        for (i = 0; i <= len; i++) fle_st(dst + 2 * i, 2, fle_ld(src + 2 * i, 2));
    R[0] = len;
}

/* ---- api-ms-win-crt-math-l1-1-0.dll: _dclass and _fdclass (the _FPCLASS_ values). _fdopen is in the stdio above. ---- */

static int crt_fpclass(uint64_t bits, int ebits, int mbits)
{
    int sign = (int)((bits >> (ebits + mbits)) & 1);
    uint64_t expo = (bits >> mbits) & ((UINT64_C(1) << ebits) - 1);
    uint64_t mant = bits & ((UINT64_C(1) << mbits) - 1);
    uint64_t quiet = UINT64_C(1) << (mbits - 1);
    if (expo == ((UINT64_C(1) << ebits) - 1)) {
        if (mant == 0) return sign ? 0x004 : 0x200;
        return (mant & quiet) ? 0x002 : 0x001;
    }
    if (expo == 0) {
        if (mant == 0) return sign ? 0x020 : 0x040;
        return sign ? 0x010 : 0x080;
    }
    return sign ? 0x008 : 0x100;
}

void fle_imp__dclass(void)
{
    ret_i(crt_fpclass(X[0].u64[0], 11, 52));
}

void fle_imp__fdclass(void)
{
    ret_i(crt_fpclass(X[0].u64[0] & 0xffffffffu, 8, 23));
}

/* ---- api-ms-win-crt-filesystem-l1-1-0.dll: _wstat64i32 from GetFileAttributesExW (the _stat32 of the VC layout, 36 bytes). ---- */

void fle_imp__wstat64i32(void)
{
    uint8_t fa[36];
    uint32_t attr, size;
    uint64_t mode, p = R[2], ft;
    int64_t t_write, t_access, t_create;
    memset(fa, 0, sizeof fa);
    if (!crt_k(fle_imp_GetFileAttributesExW, R[1], 0, (uint64_t)(uintptr_t)fa, 0, 0, 0, 0)) {
        crt_errno_v = CRT_ENOENT;
        ret_i(-1);
        return;
    }
    memcpy(&attr, fa + 0, 4);
    memcpy(&size, fa + 32, 4);
    memcpy(&ft, fa + 4, 8);
    t_create = (int64_t)(ft / 10000000u) - 11644473600LL;
    memcpy(&ft, fa + 12, 8);
    t_access = (int64_t)(ft / 10000000u) - 11644473600LL;
    memcpy(&ft, fa + 20, 8);
    t_write = (int64_t)(ft / 10000000u) - 11644473600LL;
    if (attr & 0x10) mode = 0x4000 | 0777;
    else mode = 0x8000 | ((attr & 0x1) ? 0444 : 0666);
    fle_st(p + 0, 4, 0);
    fle_st(p + 4, 2, 0);
    fle_st(p + 6, 2, mode);
    fle_st(p + 8, 2, 1);
    fle_st(p + 10, 2, 0);
    fle_st(p + 12, 2, 0);
    fle_st(p + 16, 4, 0);
    fle_st(p + 20, 4, size);
    fle_st(p + 24, 4, (uint64_t)t_access);
    fle_st(p + 28, 4, (uint64_t)t_write);
    fle_st(p + 32, 4, (uint64_t)t_create);
    ret_i(0);
}

/* ---- localeconv: the C locale, in the guest's layout of struct lconv (the pointers are 8 bytes). ---- */

static struct {
    uint64_t dp, ts, grp, ics, cs, mdp, mts, mgrp, ps, ns;
    char ifd, fd, pcs, psb, ncs, nsb, psp, nsp;
    uint64_t wdp, wts, wics, wcs, wmdp, wmts, wps, wns;
} crt_lconv;

static const char crt_empty_s[] = "";
static const char crt_dot_s[] = ".";
static const uint16_t crt_empty_w[] = { 0 };
static const uint16_t crt_dot_w[] = { '.', 0 };

__attribute__((weak))
void fle_imp_localeconv(void)
{
    char none = 127;
    crt_lconv.dp = (uint64_t)(uintptr_t)crt_dot_s;
    crt_lconv.ts = (uint64_t)(uintptr_t)crt_empty_s;
    crt_lconv.grp = (uint64_t)(uintptr_t)crt_empty_s;
    crt_lconv.ics = (uint64_t)(uintptr_t)crt_empty_s;
    crt_lconv.cs = (uint64_t)(uintptr_t)crt_empty_s;
    crt_lconv.mdp = (uint64_t)(uintptr_t)crt_empty_s;
    crt_lconv.mts = (uint64_t)(uintptr_t)crt_empty_s;
    crt_lconv.mgrp = (uint64_t)(uintptr_t)crt_empty_s;
    crt_lconv.ps = (uint64_t)(uintptr_t)crt_empty_s;
    crt_lconv.ns = (uint64_t)(uintptr_t)crt_empty_s;
    crt_lconv.ifd = none;
    crt_lconv.fd = none;
    crt_lconv.pcs = none;
    crt_lconv.psb = none;
    crt_lconv.ncs = none;
    crt_lconv.nsb = none;
    crt_lconv.psp = none;
    crt_lconv.nsp = none;
    crt_lconv.wdp = (uint64_t)(uintptr_t)crt_dot_w;
    crt_lconv.wts = (uint64_t)(uintptr_t)crt_empty_w;
    crt_lconv.wics = (uint64_t)(uintptr_t)crt_empty_w;
    crt_lconv.wcs = (uint64_t)(uintptr_t)crt_empty_w;
    crt_lconv.wmdp = (uint64_t)(uintptr_t)crt_empty_w;
    crt_lconv.wmts = (uint64_t)(uintptr_t)crt_empty_w;
    crt_lconv.wps = (uint64_t)(uintptr_t)crt_empty_w;
    crt_lconv.wns = (uint64_t)(uintptr_t)crt_empty_w;
    R[0] = (uint64_t)(uintptr_t)&crt_lconv;
}

/* ---- api-ms-win-core-path-l1-1-0.dll: PathCchSkipRoot and PathCchCombineEx (the drive, UNC and rooted forms; the rest is the
 * documented join). HRESULT: S_OK 0, E_INVALIDARG 0x80070057, ERROR_INSUFFICIENT_BUFFER 0x8007007A. ---- */

static uint32_t crt_u(uint64_t p, size_t i)
{
    return (uint32_t)fle_ld(p + 2 * i, 2);
}

static int crt_is_abs(uint64_t p, size_t n)
{
    return n >= 1 && (crt_u(p, 0) == '\\' || (n >= 2 && crt_u(p, 1) == ':'));
}

/* PathCchSkipRoot as the kernelbase does it (the rules of Wine's dlls/kernelbase/path.c, which follow the Windows pages). A name
 * with no root (a relative name, "encodings\__init__.pyc") is E_INVALIDARG, not an empty root: os._path_splitroot then returns
 * ("", name), and _path_join keeps the name as a tail. An empty name, a "\\?\" name that is not a volume, a UNC or a drive is
 * E_INVALIDARG too. */

static int crt_is_drive_at(uint64_t p, size_t i)
{
    uint32_t c = crt_u(p, i);
    return ((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z')) && crt_u(p, i + 1) == ':';
}

/* The first characters of p are lit (case-insensitively when nocase). A NUL in p ends the match. */
static int crt_prefix_is(uint64_t p, const char *lit, int nocase)
{
    size_t i;
    for (i = 0; lit[i]; i++) {
        uint32_t c = crt_u(p, i), l = (unsigned char)lit[i];
        if (nocase) {
            if (c >= 'A' && c <= 'Z') c += 32;
            if (l >= 'A' && l <= 'Z') l += 32;
        }
        if (c != l) return 0;
    }
    return 1;
}

static int crt_is_prefixed_unc(uint64_t p)
{
    return crt_prefix_is(p, "\\\\?\\UNC\\", 1);
}

static int crt_is_prefixed_disk(uint64_t p)
{
    return crt_prefix_is(p, "\\\\?\\", 0) && crt_is_drive_at(p, 4);
}

static int crt_is_prefixed_volume(uint64_t p)
{
    size_t i;
    if (!crt_prefix_is(p, "\\\\?\\Volume", 1)) return 0;
    for (i = 0; i <= 37; i++) {
        uint32_t c = crt_u(p, 10 + i);
        switch (i) {
        case 0:
            if (c != '{') return 0;
            break;
        case 9:
        case 14:
        case 19:
        case 24:
            if (c != '-') return 0;
            break;
        case 37:
            if (c != '}') return 0;
            break;
        default:
            if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F'))) return 0;
            break;
        }
    }
    return 1;
}

/* The index of the last character of the root (Wine's get_root_end), or -1 when the name has no root. */
static long crt_root_end(uint64_t p)
{
    if (crt_is_prefixed_volume(p)) return crt_u(p, 48) == '\\' ? 48 : 47;
    if (crt_is_prefixed_unc(p)) return 7;
    if (crt_is_prefixed_disk(p)) return crt_u(p, 6) == '\\' ? 6 : 5;
    if (crt_u(p, 0) == '\\' && crt_u(p, 1) == '\\') return 1;
    if (crt_u(p, 0) == '\\') return 0;
    if (crt_is_drive_at(p, 0)) return crt_u(p, 2) == '\\' ? 2 : 1;
    return -1;
}

/* The index after the next segment: past its backslash, or the end of the name (Wine's get_next_segment). */
static size_t crt_next_segment(uint64_t p, size_t i)
{
    while (crt_u(p, i) && crt_u(p, i) != '\\') i++;
    return crt_u(p, i) == '\\' ? i + 1 : i;
}

void fle_imp_PathCchSkipRoot(void)
{
    uint64_t p = R[1], out = R[2];
    long e = -1;
    size_t r = 0;
    if (p && out && crt_u(p, 0) && !(crt_prefix_is(p, "\\\\?", 1) && !crt_is_prefixed_volume(p) && !crt_is_prefixed_unc(p) && !crt_is_prefixed_disk(p)))
        e = crt_root_end(p);
    if (e >= 0) {
        r = (size_t)e + 1;
        if (crt_is_prefixed_unc(p)) {
            r = crt_next_segment(p, r);
            r = crt_next_segment(p, r);
        } else if (crt_u(p, 0) == '\\' && crt_u(p, 1) == '\\' && crt_u(p, 2) != '?') {
            r = crt_next_segment(p, r);
            if (crt_u(p, r) != '\\') r = crt_next_segment(p, r);
        }
    }
    {
        /* #1386: the inputs of os._path_splitroot (the stat walk of the zip archive's names): the text and the length of the root */
        static unsigned traced;
        char a[121];
        size_t k;
        if (p && traced < 200u) {
            for (k = 0; k + 1 < sizeof a; k++) {
                uint32_t c = crt_u(p, k);
                if (c == 0) break;
                a[k] = c >= 0x20 && c < 0x7f ? (char)c : '?';
            }
            a[k] = 0;
            if (fle_vfs_python_walk_name(a)) {
                traced++;
                if (e >= 0) fprintf(stderr, "fle: PathCchSkipRoot \"%s\" -> S_OK, root units %u\n", a, (unsigned)r);
                else fprintf(stderr, "fle: PathCchSkipRoot \"%s\" -> E_INVALIDARG\n", a);
            }
        }
    }
    if (e < 0) {
        if (out) fle_st(out, 8, 0);
        ret_i(0x80070057);
        return;
    }
    if (out) fle_st(out, 8, p + 2 * r);
    R[0] = 0;
}

void fle_imp_PathCchCombineEx(void)
{
    uint64_t out = R[1];
    size_t cch = (size_t)R[2], nin = R[8] ? crt_wlen(R[8]) : 0, nmore = R[9] ? crt_wlen(R[9]) : 0, n = 0, i;
    uint16_t *b;
    int needsep;
    if (!out) {
        ret_i(0x80070057);
        return;
    }
    if (nmore == 0) n = nin;
    else if (crt_is_abs(R[9], nmore) || nin == 0) n = nmore;
    else n = nin + 1 + nmore;
    if (n + 1 > cch) {
        ret_i(0x8007007A);
        return;
    }
    b = malloc((n + 1) * sizeof *b);
    if (!b) fle_stop("PathCchCombineEx", "out of memory");
    if (nmore == 0) {
        for (i = 0; i < nin; i++) b[i] = (uint16_t)crt_u(R[8], i);
    } else if (crt_is_abs(R[9], nmore) || nin == 0) {
        for (i = 0; i < nmore; i++) b[i] = (uint16_t)crt_u(R[9], i);
    } else {
        needsep = crt_u(R[8], nin - 1) != '\\';
        for (i = 0; i < nin; i++) b[i] = (uint16_t)crt_u(R[8], i);
        if (needsep) b[nin++] = '\\';
        for (i = 0; i < nmore; i++) b[nin + i] = (uint16_t)crt_u(R[9], i);
        n = nin + nmore;
    }
    b[n] = 0;
    for (i = 0; i <= n; i++) fle_st(out + 2 * i, 2, b[i]);
    free(b);
    R[0] = 0;
}

/* ---- bcrypt.dll: BCryptGenRandom. A xorshift64* generator with a fixed seed; the guest sees a stream of bytes, as the C library's
 * random source gives. No host randomness is read. ---- */

static uint64_t crt_rng_state = UINT64_C(0x9E3779B97F4A7C15);

void fle_imp_BCryptGenRandom(void)
{
    uint64_t p = R[2], n = R[8], i;
    for (i = 0; i < n; i++) {
        uint64_t x = crt_rng_state;
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        crt_rng_state = x;
        fle_st(p + i, 1, (x * UINT64_C(0x2545F4914F6CDD1D)) >> 56);
    }
    ret_i(0);
}

/* ---- The rest of the python312.dll imports that have a value here (Issue #1386, the 6th attempt; the table of all 96 is in
 * pm-work/findings/python312-imports.md, section 0). The others are named stops in fle_unmodelled.c. ---- */

/* api-ms-win-crt-runtime-l1-1-0.dll: __sys_nerr() and __sys_errlist() return the address of the count of the errno texts (43:
 * errno 0..42) and of their table. The texts are the Microsoft C run-time's (the page of strerror, for the errno values that have one;
 * the others are "Unknown error"). Not checked against a Windows machine. */
static int crt_sys_nerr_v = 43;
static const char *crt_sys_errlist_v[43] = {
    "No error", "Operation not permitted", "No such file or directory", "No such process", "Interrupted function call",
    "Input/output error", "No such device or address", "Arg list too long", "Exec format error", "Bad file descriptor",
    "No child processes", "Resource temporarily unavailable", "Not enough space", "Permission denied", "Bad address",
    "Unknown error", "Resource device", "File exists", "Improper link", "No such device", "Not a directory", "Is a directory",
    "Invalid argument", "Too many files open in system", "Too many open files", "Inappropriate I/O control operation",
    "Unknown error", "File too large", "No space left on device", "Invalid seek", "Read-only file system", "Too many links",
    "Broken pipe", "Domain error", "Result too large", "Unknown error", "Resource deadlock avoided", "Unknown error",
    "Filename too long", "No locks available", "Function not implemented", "Directory not empty", "Illegal byte sequence",
};

void fle_imp___sys_nerr(void)
{
    R[0] = (uint64_t)(uintptr_t)&crt_sys_nerr_v;
}

/* The guest reads the table as 8-byte pointers (python312's strerror: `mov rcx,[rax+rdi*8]`). A pointer of this runtime is 4 bytes (wasm32), so the
 * table is copied to 8-byte slots before its address is returned. */
static uint64_t crt_sys_errlist_64[43];

void fle_imp___sys_errlist(void)
{
    for (int i = 0; i < 43; i++)
        crt_sys_errlist_64[i] = (uint64_t)(uintptr_t)crt_sys_errlist_v[i];
    R[0] = (uint64_t)(uintptr_t)crt_sys_errlist_64;
}

/* api-ms-win-crt-runtime-l1-1-0.dll: __doserrno(): the address of the OS error word (no OS call sets it here: it stays 0). */
static unsigned long crt_doserrno_v;

void fle_imp___doserrno(void)
{
    R[0] = (uint64_t)(uintptr_t)&crt_doserrno_v;
}

/* api-ms-win-crt-time-l1-1-0.dll: __timezone() and __daylight() are the host's values after tzset (the same zone the localtime
 * conversions above use: localtime_r reads it too). */
static long crt_timezone_v;
static int crt_daylight_v;

void fle_imp___timezone(void)
{
    tzset();
    crt_timezone_v = timezone;
    R[0] = (uint64_t)(uintptr_t)&crt_timezone_v;
}

void fle_imp___daylight(void)
{
    tzset();
    crt_daylight_v = daylight;
    R[0] = (uint64_t)(uintptr_t)&crt_daylight_v;
}

/* api-ms-win-crt-time-l1-1-0.dll: clock() is the processor time of the run in milliseconds (the UCRT's CLOCKS_PER_SEC is 1000). */
void fle_imp_clock(void)
{
    ret_i((int64_t)clock() / (CLOCKS_PER_SEC / 1000));
}

/* api-ms-win-crt-time-l1-1-0.dll: strftime(buf, max, format, tm). The format is narrow and read to its NUL (255 bytes at most here). The
 * result is the count of the bytes written without the NUL; 0 when the text does not fit in max (the NUL included) or is empty. */
void fle_imp_strftime(void)
{
    char fmt[256], out[512];
    struct tm t;
    size_t i, n;
    uint64_t buf = R[1], max = R[2];

    for (i = 0;; i++) {
        if (i == sizeof fmt - 1) fle_stop("strftime", "the format is longer than 255 bytes");
        fmt[i] = (char)fle_ld(R[8] + i, 1);
        if (!fmt[i]) break;
    }
    crt_tm_load(R[9], &t);
    n = strftime(out, sizeof out, fmt, &t);
    if (n == 0 || n >= max) {
        R[0] = 0;
        return;
    }
    memcpy((void *)fle_addr(buf, (unsigned)n + 1, 1), out, n + 1);
    ret_i((int64_t)n);
}

/* api-ms-win-crt-filesystem-l1-1-0.dll: _umask(pmode): the previous mask is the result. The virtual files have no modes of their own, so the
 * mask is only recorded (the start value is 0, as the UCRT's). */
static int crt_umask_v;

void fle_imp__umask(void)
{
    ret_i(crt_umask_v);
    crt_umask_v = (int)(R[1] & 0x180);
}

/* api-ms-win-crt-stdio-l1-1-0.dll: _locking(fd, mode, nbytes): 0 for an open descriptor (one process has the files; a region lock has
 * nothing to exclude). EBADF otherwise, with -1. */
void fle_imp__locking(void)
{
    ret_i(crt_fd_get((int)R[1]) ? 0 : -1);
}

/* _kbhit (the import table of python312.dll names it with the stdio set): no console exists, so no key is waiting. */
void fle_imp__kbhit(void)
{
    ret_i(0);
}

/* kernel32.dll: GetActiveProcessorCount(group): the processors of the virtual machine, the same count as GetSystemInfo's
 * dwNumberOfProcessors (fle_sys.c) and NUMBER_OF_PROCESSORS (fle_env.h). */
void fle_imp_GetActiveProcessorCount(void)
{
    ret_i(1);
}
