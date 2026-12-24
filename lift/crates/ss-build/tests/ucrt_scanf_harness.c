/* The scanf engine (ss_ucrt_stdio.c: __stdio_common_vsscanf and __stdio_common_vswscanf) run natively. The guest memory is the host memory here (ss_addr is the
 * identity), so the buffers and the destinations are host pointers. ucrt_scanf.rs compiles this file with ss_ucrt_stdio.c.
 * Each check prints nothing on success; a failure exits 1 and names the check. An ss_stop aborts the run, so a conversion that stops the run fails the test. */
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_imports.h"
#include "ss_vfs.h"
#include "ss_ucrt_stdio.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

#define A(p) ((uint64_t)(uintptr_t)(p))
#define ALL UINT64_MAX

uint64_t R[16];

void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "UNEXPECTED ss_stop(%s): %s\n", api ? api : "", why ? why : "");
    abort();
}

void ss_set_last_error(uint32_t code)
{
    (void)code;
}

uint16_t ss_w_fold(uint16_t c)
{
    return (c >= 'A' && c <= 'Z') ? (uint16_t)(c + ('a' - 'A')) : c;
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

size_t ss_w_len(const uint16_t *s)
{
    size_t n = 0;
    while (s[n]) n++;
    return n;
}

uint16_t *ss_w_read_alloc(const char *api, uint64_t guest, size_t maxlen, size_t *len)
{
    const uint16_t *s = (const uint16_t *)(uintptr_t)guest;
    size_t n = ss_w_len(s);
    uint16_t *out;
    if (n > maxlen) ss_stop(api, "too long");
    out = malloc((n + 1u) * sizeof *out);
    if (!out) ss_stop(api, "out of memory");
    memcpy(out, s, n * sizeof *out);
    out[n] = 0;
    *len = n;
    return out;
}

void ss_w_write(uint64_t dst, const uint16_t *src, size_t units)
{
    memcpy((void *)(uintptr_t)dst, src, units * sizeof *src);
}

/* ss_ucrt_stdio.c links the volume (ss_vfs.c) for its file streams, which the scanf engine never reaches: the volume is not linked here, and a call
 * to any of these entries is a defect of the test. */
static void volume_not_linked(const char *api)
{
    fprintf(stderr, "UNEXPECTED %s: the scanf harness links no volume\n", api);
    abort();
}

uint64_t ss_vfs_crt_open(const uint16_t *w, size_t n, unsigned rd, unsigned wr, unsigned app, unsigned disp, unsigned temp, uint32_t *err)
{
    (void)w; (void)n; (void)rd; (void)wr; (void)app; (void)disp; (void)temp; (void)err;
    volume_not_linked("ss_vfs_crt_open");
    return 0;
}

size_t ss_vfs_crt_read(uint64_t h, void *dst, size_t n, uint32_t *err)
{
    (void)h; (void)dst; (void)n; (void)err;
    volume_not_linked("ss_vfs_crt_read");
    return 0;
}

size_t ss_vfs_crt_write(uint64_t h, const void *src, size_t n, uint32_t *err)
{
    (void)h; (void)src; (void)n; (void)err;
    volume_not_linked("ss_vfs_crt_write");
    return 0;
}

int64_t ss_vfs_crt_seek(uint64_t h, int64_t off, int whence)
{
    (void)h; (void)off; (void)whence;
    volume_not_linked("ss_vfs_crt_seek");
    return 0;
}

uint64_t ss_vfs_crt_dup(uint64_t h)
{
    (void)h;
    volume_not_linked("ss_vfs_crt_dup");
    return 0;
}

uint64_t ss_vfs_crt_handle(uint64_t h)
{
    (void)h;
    volume_not_linked("ss_vfs_crt_handle");
    return 0;
}

uint32_t ss_vfs_crt_resize(uint64_t h, uint64_t size)
{
    (void)h; (void)size;
    volume_not_linked("ss_vfs_crt_resize");
    return 0;
}

uint32_t ss_vfs_crt_lock(uint64_t h, uint32_t count, int unlock)
{
    (void)h; (void)count; (void)unlock;
    volume_not_linked("ss_vfs_crt_lock");
    return 0;
}

int ss_vfs_crt_flush(uint64_t h)
{
    (void)h;
    volume_not_linked("ss_vfs_crt_flush");
    return 0;
}

int ss_vfs_crt_close(uint64_t h)
{
    (void)h;
    volume_not_linked("ss_vfs_crt_close");
    return 0;
}

uint32_t ss_vfs_path_stat(const char *api, const uint16_t *w, size_t n, uint32_t *attrs, uint64_t *ct, uint64_t *at, uint64_t *wt, uint64_t *size)
{
    (void)api; (void)w; (void)n; (void)attrs; (void)ct; (void)at; (void)wt; (void)size;
    volume_not_linked("ss_vfs_path_stat");
    return 0;
}

/* __stdio_common_vsscanf(options R[1], buffer R[2], count R[8], format R[9], locale and arglist on the stack: slots 5 and 6). */
static uint64_t run_opts(void (*fn)(void), uint64_t opts, uint64_t buf, uint64_t count, uint64_t fmt, uint64_t locale, uint64_t args)
{
    uint64_t stack[7] = { 0 };

    R[4] = A(stack);
    stack[5] = locale;
    stack[6] = args;
    R[1] = opts;
    R[2] = buf;
    R[8] = count;
    R[9] = fmt;
    fn();
    R[4] = 0;
    return R[0];
}

static uint64_t run(void (*fn)(void), uint64_t buf, uint64_t count, uint64_t fmt, uint64_t locale, uint64_t args)
{
    return run_opts(fn, 0, buf, count, fmt, locale, args);
}

static uint64_t sscan(const char *in, const char *fmt, void *args)
{
    return run(ss_imp___stdio_common_vsscanf, A(in), ALL, A(fmt), 0, A(args));
}

static uint64_t wscan(const uint16_t *in, uint64_t count, const uint16_t *fmt, void *args)
{
    return run(ss_imp___stdio_common_vswscanf, A(in), count, A(fmt), 0, A(args));
}

/* A wide copy of an ASCII string of under 64 units: the copies rotate through a fixed pool of 16 (the checks use them one at a time). */
static uint16_t *W(const char *s)
{
    static uint16_t pool[16][64];
    static size_t next;
    uint16_t *w = pool[next++ % 16];
    size_t i, n = strlen(s);
    CHECK(n < 64);
    for (i = 0; i <= n; i++) w[i] = (uint16_t)(unsigned char)s[i];
    return w;
}

static int weq(const uint16_t *w, const char *s)
{
    size_t i, n = strlen(s);
    for (i = 0; i <= n; i++) {
        if (w[i] != (uint16_t)(unsigned char)s[i]) return 0;
    }
    return 1;
}

static void check_narrow_integers(void)
{
    int32_t a = 0, b = 0, c = 0, n = 0;
    uint32_t u = 0;
    uint64_t p = 0;
    struct { int32_t v; int32_t guard; } s32 = { 0, 0x5555 };
    struct { int64_t v; int64_t guard; } s64 = { 0, 0x5555 };
    unsigned char hh[2] = { 0x55, 0x55 };
    short hs[2] = { 0x55, 0x55 };
    uint64_t args[4];

    args[0] = A(&a); args[1] = A(&b); args[2] = A(&c);
    CHECK(sscan("  42 -7 +9", "%d %d %d", args) == 3);
    CHECK(a == 42 && b == -7 && c == 9);

    args[0] = A(hh);
    CHECK(sscan("-1", "%hhd", args) == 1 && hh[0] == 0xFF && hh[1] == 0x55);
    args[0] = A(hs);
    CHECK(sscan("-2", "%hd", args) == 1 && hs[0] == -2 && hs[1] == 0x55);

    args[0] = A(&s32);
    CHECK(sscan("-3", "%ld", args) == 1 && s32.v == -3 && s32.guard == 0x5555);
    args[0] = A(&s32);
    CHECK(sscan("7", "%I32d", args) == 1 && s32.v == 7 && s32.guard == 0x5555);
    args[0] = A(&s64);
    CHECK(sscan("1234567890123", "%lld", args) == 1 && s64.v == INT64_C(1234567890123) && s64.guard == 0x5555);
    args[0] = A(&s64);
    CHECK(sscan("-5", "%I64d", args) == 1 && s64.v == -5 && s64.guard == 0x5555);
    args[0] = A(&s64);
    CHECK(sscan("-6", "%Id", args) == 1 && s64.v == -6 && s64.guard == 0x5555);
    args[0] = A(&s64);
    CHECK(sscan("-7", "%Zd", args) == 1 && s64.v == -7 && s64.guard == 0x5555);

    args[0] = A(&u);
    CHECK(sscan("-1", "%u", args) == 1 && u == 0xFFFFFFFFu);

    args[0] = A(&a); args[1] = A(&b); args[2] = A(&c); args[3] = A(&n);
    CHECK(sscan("ff 0XFF 0x10 0777", "%x %X %i %o", args) == 4);
    CHECK(a == 255 && b == 255 && c == 16 && n == 511);

    args[0] = A(&a); args[1] = A(&b);
    CHECK(sscan("08", "%i%d", args) == 2 && a == 0 && b == 8);

    args[0] = A(&p);
    CHECK(sscan("0x1000", "%p", args) == 1 && p == 0x1000);

    args[0] = A(&a); args[1] = A(&b);
    CHECK(sscan("12345 678", "%2d%*3d%d", args) == 2 && a == 12 && b == 678);
    args[0] = A(&a);
    CHECK(sscan("-12", "%3d", args) == 1 && a == -12);
    CHECK(sscan("-12", "%2d", args) == 1 && a == -1);
    CHECK(sscan("5 6", "%*d%d", args) == 1 && a == 6);

    args[0] = A(&a); args[1] = A(&n);
    CHECK(sscan("42xyz", "%d%n", args) == 1 && a == 42 && n == 2);

    args[0] = A(&a);
    CHECK(sscan("1\n\t 2", "%d", args) == 1 && a == 1);
    args[0] = A(&a); args[1] = A(&b);
    CHECK(sscan("1\n\t 2", "%d %d", args) == 2 && a == 1 && b == 2);
    CHECK(sscan("x", "%x", args) == 0);
}

static void check_narrow_strings(void)
{
    char s1[16], s2[16], s3[16], two[2], c1 = 0;
    uint64_t args[3];

    memset(s1, 0, sizeof s1);
    memset(s2, 0, sizeof s2);
    memset(s3, 0, sizeof s3);
    args[0] = A(s1); args[1] = A(s2);
    CHECK(sscan("hello world", "%5s%s", args) == 2);
    CHECK(strcmp(s1, "hello") == 0 && strcmp(s2, "world") == 0);

    args[0] = A(s1); args[1] = A(s2);
    CHECK(sscan("abcdef", "%3s%s", args) == 2 && strcmp(s1, "abc") == 0 && strcmp(s2, "def") == 0);

    args[0] = A(&c1); args[1] = A(two);
    CHECK(sscan("xyz", "%c%2c", args) == 2 && c1 == 'x' && two[0] == 'y' && two[1] == 'z');

    args[0] = A(&c1);
    CHECK(sscan("ab", "%*c%c", args) == 1 && c1 == 'b');
    args[0] = A(&c1);
    CHECK(sscan("ab cd", "%*s%c", args) == 1 && c1 == ' ');

    {
        char c3[4] = { 0 };
        args[0] = A(c3);
        CHECK(sscan("xy", "%3c", args) == (uint64_t)-1);
        CHECK(sscan("xyz", "%3c", args) == 1 && c3[0] == 'x' && c3[2] == 'z');
        args[0] = A(&c1); args[1] = A(c3);
        CHECK(sscan("x", "%c%3c", args) == 1 && c1 == 'x');
    }

    args[0] = A(s1); args[1] = A(s2); args[2] = A(s3);
    CHECK(sscan("abc123,xyz", "%[a-c]%[0-9]%[^,]", args) == 2 && strcmp(s1, "abc") == 0 && strcmp(s2, "123") == 0);
    CHECK(s3[0] == 0);
    args[0] = A(s1);
    CHECK(sscan("]a]b", "%[]a]", args) == 1 && strcmp(s1, "]a]") == 0);
    args[0] = A(s1); args[1] = A(s2);
    CHECK(sscan("hello world", "%[^ ]%s", args) == 2 && strcmp(s1, "hello") == 0 && strcmp(s2, "world") == 0);
    args[0] = A(s1);
    CHECK(sscan("abc", "%[^x]", args) == 1 && strcmp(s1, "abc") == 0);
}

static void check_narrow_floats(void)
{
    float f = 0;
    double d1 = 0, d2 = 0, d3 = 0;
    uint64_t args[4];

    args[0] = A(&f); args[1] = A(&d1); args[2] = A(&d2); args[3] = A(&d3);
    CHECK(sscan("3.5 -1e3 0x1p3 inf", "%f %lf %la %lf", args) == 4);
    CHECK(f == 3.5f && d1 == -1000.0 && d2 == 8.0 && d3 > 1e308);

    args[0] = A(&f);
    CHECK(sscan("1.25e-2", "%g", args) == 1 && f == strtof("1.25e-2", NULL));

    args[0] = A(&d1);
    CHECK(sscan("-2.5", "%Lf", args) == 1 && d1 == -2.5);

    args[0] = A(&d1);
    CHECK(sscan("nan(abc)x", "%lf", args) == 1 && d1 != d1);

    args[0] = A(&d1);
    CHECK(sscan(".", "%f", args) == 0);

    args[0] = A(&d1); args[1] = A(&f);
    CHECK(sscan("1e", "%lf%c", args) == 2 && d1 == 1.0);
    CHECK(sscan("0x", "%lf%c", args) == 2 && d1 == 0.0);
}

static void check_narrow_misc(void)
{
    int32_t a = 0, b = 0;
    uint64_t args[2];

    args[0] = A(&a);
    CHECK(sscan("%5", "%%%d", args) == 1 && a == 5);
    CHECK(sscan("b=5", "a=%d", args) == 0);
    CHECK(sscan("a=5", "a=%d", args) == 1 && a == 5);
    CHECK(sscan("a=", "a=%d", args) == (uint64_t)-1);
    CHECK(sscan("", "%d", args) == (uint64_t)-1);
    CHECK(sscan("   ", "%d", args) == (uint64_t)-1);
    CHECK(sscan("", "", args) == 0);
    CHECK(sscan("5 x", "%d %q", args) == 1 && a == 5);
    CHECK(sscan("1;2", "%d,%d", args) == 1);

    args[0] = A(&a); args[1] = A(&b);
    CHECK(sscan("12", "%d%d", args) == 1 && a == 12);

    {
        int32_t n = -1;
        args[0] = A(&n); args[1] = A(&a);
        CHECK(sscan("", "%n%d", args) == 0 && n == 0);
    }

    {
        char c3[4] = { 0 };
        args[0] = A(&a); args[1] = A(c3);
        CHECK(sscan("12xy", "%d%3c", args) == 1 && a == 12);
    }

    args[0] = A(&a);
    CHECK(run(ss_imp___stdio_common_vsscanf, A("12345"), 3, A("%d%d"), 0, A(args)) == 1 && a == 123);
    CHECK(run(ss_imp___stdio_common_vsscanf, A("1"), 0, A("%d"), 0, A(args)) == (uint64_t)-1);

    CHECK(run(ss_imp___stdio_common_vsscanf, 0, ALL, A("%d"), 0, A(args)) == (uint64_t)-1);
    CHECK(run(ss_imp___stdio_common_vsscanf, A("1"), ALL, 0, 0, A(args)) == (uint64_t)-1);
    CHECK(run(ss_imp___stdio_common_vsscanf, A("1"), ALL, A("%d"), 0, 0) == (uint64_t)-1);
    CHECK(ss_ucrt_errno() == 22);
    CHECK(run(ss_imp___stdio_common_vsscanf, A("1"), ALL, A("%d"), A(args), A(args)) == (uint64_t)-1);
}

static void check_narrow_to_wide_destinations(void)
{
    uint16_t w[8], wc = 0;
    char n[8];
    uint64_t args[1];

    memset(w, 0, sizeof w);
    args[0] = A(w);
    CHECK(sscan("ab", "%ls", args) == 1 && w[0] == 'a' && w[1] == 'b' && w[2] == 0);

    memset(w, 0, sizeof w);
    args[0] = A(w);
    CHECK(sscan("ab", "%S", args) == 1 && w[0] == 'a' && w[1] == 'b' && w[2] == 0);

    args[0] = A(&wc);
    CHECK(sscan("x", "%C", args) == 1 && wc == 'x');

    memset(w, 0, sizeof w);
    args[0] = A(w);
    CHECK(sscan("\xe3\x81\x82", "%ls", args) == 0 && w[0] == 0);

    memset(n, 0, sizeof n);
    args[0] = A(n);
    CHECK(sscan("hi", "%hs", args) == 1 && strcmp(n, "hi") == 0);
}

/* The secure form (options 0x4): %c, %s and %[ take the buffer size after the pointer, except under the assignment suppression. A field that does not fit is -1
 * with EINVAL, and the stores stay inside the buffer. */
static void check_secure(void)
{
    char s1[8], s2[8], c[2];
    uint16_t w1[8];
    int32_t a = 0;
    uint64_t args[4];

    memset(s1, 0, sizeof s1);
    memset(s2, 0, sizeof s2);
    args[0] = A(s1); args[1] = 8; args[2] = A(s2); args[3] = 8;
    CHECK(run_opts(ss_imp___stdio_common_vsscanf, 4, A("hello world"), ALL, A("%s %s"), 0, A(args)) == 2);
    CHECK(strcmp(s1, "hello") == 0 && strcmp(s2, "world") == 0);

    memset(s1, 0x55, sizeof s1);
    args[0] = A(s1); args[1] = 3;
    CHECK(run_opts(ss_imp___stdio_common_vsscanf, 4, A("abcdef"), ALL, A("%s"), 0, A(args)) == (uint64_t)-1);
    CHECK(ss_ucrt_errno() == 22);
    CHECK(s1[3] == 0x55 && s1[7] == 0x55);

    memset(s1, 0x55, sizeof s1);
    args[0] = A(s1); args[1] = 4;
    CHECK(run_opts(ss_imp___stdio_common_vsscanf, 4, A("abc"), ALL, A("%s"), 0, A(args)) == 1 && strcmp(s1, "abc") == 0);
    memset(s1, 0x55, sizeof s1);
    args[0] = A(s1); args[1] = 4;
    CHECK(run_opts(ss_imp___stdio_common_vsscanf, 4, A("abcd"), ALL, A("%[a-z]"), 0, A(args)) == (uint64_t)-1);
    CHECK(ss_ucrt_errno() == 22 && s1[3] == 0x55);

    c[0] = 0x55;
    args[0] = A(c); args[1] = 0;
    CHECK(run_opts(ss_imp___stdio_common_vsscanf, 4, A("x"), ALL, A("%c"), 0, A(args)) == (uint64_t)-1);
    CHECK(c[0] == 0x55);
    args[0] = A(c); args[1] = 1;
    CHECK(run_opts(ss_imp___stdio_common_vsscanf, 4, A("x"), ALL, A("%c"), 0, A(args)) == 1 && c[0] == 'x');
    c[0] = 0x55;
    args[0] = A(c); args[1] = 1;
    CHECK(run_opts(ss_imp___stdio_common_vsscanf, 4, A("xy"), ALL, A("%2c"), 0, A(args)) == (uint64_t)-1);
    CHECK(c[0] == 0x55);

    a = 0;
    args[0] = A(&a);
    CHECK(run_opts(ss_imp___stdio_common_vsscanf, 4, A("ab 7"), ALL, A("%*s%d"), 0, A(args)) == 1 && a == 7);

    a = 0;
    args[0] = A(&a);
    CHECK(run_opts(ss_imp___stdio_common_vsscanf, 0x8, A("1"), ALL, A("%d"), 0, A(args)) == 1 && a == 1);
    CHECK(run_opts(ss_imp___stdio_common_vsscanf, 3, A("5"), ALL, A("%d"), 0, A(args)) == 1 && a == 5);

    memset(w1, 0x55, sizeof w1);
    args[0] = A(w1); args[1] = 8;
    CHECK(run_opts(ss_imp___stdio_common_vswscanf, 4, A(W("abc")), ALL, A(W("%ls")), 0, A(args)) == 1 && weq(w1, "abc"));
    memset(w1, 0x55, sizeof w1);
    args[0] = A(w1); args[1] = 3;
    CHECK(run_opts(ss_imp___stdio_common_vswscanf, 4, A(W("abcdef")), ALL, A(W("%ls")), 0, A(args)) == (uint64_t)-1);
    CHECK(ss_ucrt_errno() == 22 && w1[3] == 0x5555);
}

static void check_wide(void)
{
    static const uint16_t kana_b[] = { 0x3042, 'b', 0 };
    static const uint16_t cab[] = { 'c', 'a', 'b', '!', 0 };
    uint16_t s1[16], s2[16], ch[4];
    char narrow[8], nc = 0;
    int32_t a = 0, b = 0, n = 0;
    float f = 0;
    double d = 0;
    uint64_t args[3];

    args[0] = A(&a);
    CHECK(wscan(W("  -42"), ALL, W("%d"), args) == 1 && a == -42);
    CHECK(wscan(W(""), ALL, W("%d"), args) == (uint64_t)-1);
    CHECK(wscan(0, ALL, W("%d"), args) == (uint64_t)-1);
    CHECK(wscan(W("1"), ALL, 0, args) == (uint64_t)-1);
    CHECK(wscan(W("12345"), 2, W("%d%d"), args) == 1 && a == 12);
    CHECK(wscan(W("x"), ALL, W("%d"), args) == 0);

    memset(s1, 0, sizeof s1);
    memset(s2, 0, sizeof s2);
    args[0] = A(s1); args[1] = A(s2);
    CHECK(wscan(W("abc def"), ALL, W("%ls%ls"), args) == 2);
    CHECK(weq(s1, "abc") && weq(s2, "def"));

    memset(narrow, 0, sizeof narrow);
    args[0] = A(narrow);
    CHECK(wscan(W("hi"), ALL, W("%hs"), args) == 1 && strcmp(narrow, "hi") == 0);

    args[0] = A(ch); args[1] = A(&nc);
    CHECK(wscan(kana_b, ALL, W("%lc%c"), args) == 2 && ch[0] == 0x3042 && nc == 'b');

    memset(s1, 0, sizeof s1);
    args[0] = A(s1);
    CHECK(wscan(kana_b, ALL, W("%ls"), args) == 1 && s1[0] == 0x3042 && s1[1] == 'b' && s1[2] == 0);

    args[0] = A(&d);
    CHECK(wscan(W("3.25"), ALL, W("%lf"), args) == 1 && d == 3.25);
    args[0] = A(&f);
    CHECK(wscan(W("1.5"), ALL, W("%f"), args) == 1 && f == 1.5f);

    memset(s1, 0, sizeof s1);
    args[0] = A(s1); args[1] = A(&n);
    CHECK(wscan(cab, ALL, W("%l[a-c]%n"), args) == 1 && weq(s1, "cab") && n == 3);

    memset(narrow, 0, sizeof narrow);
    args[0] = A(narrow); args[1] = A(&n);
    CHECK(wscan(cab, ALL, W("%[a-c]%n"), args) == 1 && strcmp(narrow, "cab") == 0 && n == 3);

    args[0] = A(&a); args[1] = A(&b);
    CHECK(wscan(W("1 2 "), ALL, W("%d%d"), args) == 2 && a == 1 && b == 2);
    args[0] = A(&a);
    CHECK(wscan(W("7"), ALL, W("%d%c"), args) == 1 && a == 7);
}

/* The wide scanf stores narrow units for %s, %c and %[ without the l modifier (C99 fwscanf), and wide units with the legacy wide option (1), as the wide print
 * does. %ls %lc %l[ are wide either way, and %hs is narrow either way. */
static void check_wide_specifiers(void)
{
    static const uint16_t kana[] = { 0x3042, 0 };
    uint16_t w1[8], w2[8], wc[2];
    char n1[8], n2[8], c1 = 0, c2 = 0;
    uint64_t args[2];

    memset(n1, 0, sizeof n1);
    memset(n2, 0, sizeof n2);
    args[0] = A(n1); args[1] = A(n2);
    CHECK(wscan(W("abc def"), ALL, W("%s%s"), args) == 2 && strcmp(n1, "abc") == 0 && strcmp(n2, "def") == 0);

    args[0] = A(&c1); args[1] = A(&c2);
    CHECK(wscan(W("xy"), ALL, W("%c%c"), args) == 2 && c1 == 'x' && c2 == 'y');

    memset(n1, 0, sizeof n1);
    args[0] = A(n1);
    CHECK(wscan(W("abc1"), ALL, W("%[a-c]"), args) == 1 && strcmp(n1, "abc") == 0);

    memset(n1, 0, sizeof n1);
    args[0] = A(n1);
    CHECK(wscan(kana, ALL, W("%s"), args) == 0 && n1[0] == 0);
    args[0] = A(&c1);
    CHECK(wscan(kana, ALL, W("%c"), args) == 0);

    memset(w1, 0, sizeof w1);
    memset(w2, 0, sizeof w2);
    args[0] = A(w1); args[1] = A(w2);
    CHECK(run_opts(ss_imp___stdio_common_vswscanf, 1, A(W("abc def")), ALL, A(W("%s%s")), 0, A(args)) == 2 && weq(w1, "abc") && weq(w2, "def"));

    args[0] = A(wc);
    CHECK(run_opts(ss_imp___stdio_common_vswscanf, 1, A(kana), ALL, A(W("%c")), 0, A(args)) == 1 && wc[0] == 0x3042);

    memset(w1, 0, sizeof w1);
    args[0] = A(w1);
    CHECK(run_opts(ss_imp___stdio_common_vswscanf, 1, A(W("abc1")), ALL, A(W("%[a-c]")), 0, A(args)) == 1 && weq(w1, "abc"));

    memset(n1, 0, sizeof n1);
    args[0] = A(n1);
    CHECK(wscan(W("ab"), ALL, W("%S"), args) == 1 && strcmp(n1, "ab") == 0);
    args[0] = A(&c1);
    CHECK(wscan(W("z"), ALL, W("%C"), args) == 1 && c1 == 'z');

    memset(n1, 0x55, sizeof n1);
    args[0] = A(n1); args[1] = 8;
    CHECK(run_opts(ss_imp___stdio_common_vswscanf, 4, A(W("abc")), ALL, A(W("%s")), 0, A(args)) == 1 && strcmp(n1, "abc") == 0);

    memset(w1, 0x55, sizeof w1);
    args[0] = A(w1); args[1] = 8;
    CHECK(run_opts(ss_imp___stdio_common_vswscanf, 5, A(W("abc")), ALL, A(W("%s")), 0, A(args)) == 1 && weq(w1, "abc"));
}

int main(void)
{
    check_narrow_integers();
    check_narrow_strings();
    check_narrow_floats();
    check_narrow_misc();
    check_narrow_to_wide_destinations();
    check_wide();
    check_wide_specifiers();
    check_secure();
    return 0;
}
