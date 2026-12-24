/* Issue #3041 (Type-B B1-2): the CRT layer over musl, run natively (ucrt_musl_abi.rs compiles this file with runtime/ss_crt_vital.c, ss_ucrt_stdio.c, ss_vfs.c and
 * ss_wall_dlg1.c, and links -lm). The guest memory is the host memory here (ss_addr is the identity), so the arguments are host pointers. The checks cover the
 * scanf engine (vsscanf and vswscanf, with the secure form), the text mode (CRLF on read and write), the narrow names of code page 1252, wcsftime (every C99
 * conversion and the invalid ones), the convert functions (mbstowcs, wcstombs, strtof, _strtoi64, _strtoui64, _wtoi, _wtol, wcstod), the _mbs functions,
 * qsort_s and bsearch_s (the comparator is a host function called through ss_call_guest), and the math functions (a round trip for each family).
 * A check that fails prints its line and exits 1; a passing run prints "ok". */
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_imports.h"
#include "ss_vfs.h"
#include "ss_ucrt_stdio.h"
#include "ss_crt_vital.h"
#include "ss_wall_dlg1.h"
#include "ss_xmm.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

#define ATTR_ARCHIVE_ 0x20u
#define ATTR_READONLY_ 0x1u
#define O_TEXT_ 0x4000
#define O_WTEXT_ 0x10000
#define O_U16TEXT_ 0x20000
#define O_U8TEXT_ 0x40000
#define O_RDONLY_ 0x0000
#define O_WRONLY_ 0x0001
#define O_RDWR_ 0x0002
#define O_APPEND_ 0x0008
#define O_CREAT_ 0x0100
#define O_TRUNC_ 0x0200
#define O_EXCL_ 0x0400
#define O_BINARY_ 0x8000
#define SEEK_SET_ 0
#define SEEK_CUR_ 1
#define SEEK_END_ 2

uint64_t R[16];
ss_xmm X[16];

void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "UNEXPECTED ss_stop(%s): %s\n", api ? api : "", why ? why : "");
    abort();
}

static uint32_t last_error;

void ss_set_last_error(uint32_t code)
{
    last_error = code;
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
    CHECK(out != NULL);
    memcpy(out, s, (n + 1u) * sizeof *out);
    if (len) *len = n;
    return out;
}

void ss_w_write(uint64_t dst, const uint16_t *src, size_t units)
{
    (void)dst;
    (void)src;
    (void)units;
    ss_stop("ss_w_write", "not used by this test");
}

uint16_t *ss_w_from_ascii(const char *s)
{
    (void)s;
    ss_stop("ss_w_from_ascii", "not used by this test");
    return NULL;
}

const uint16_t *ss_env_get(const uint16_t *name)
{
    (void)name;
    ss_stop("ss_env_get", "not used by this test");
    return NULL;
}

typedef struct {
    const uint16_t *ptr;
    size_t len;
} ss_rt_wslice;

static int is_sep16(uint16_t c)
{
    return c == '\\' || c == '/';
}

int32_t ss_rt_is_windows_device(const uint16_t *c, size_t cl)
{
    static const char *const names[] = { "CON", "PRN", "AUX", "NUL" };
    size_t k, i;
    for (k = 0; k < sizeof names / sizeof names[0]; k++) {
        size_t nl = strlen(names[k]);
        if (cl != nl) continue;
        for (i = 0; i < nl && ss_w_fold(c[i]) == ss_w_fold((uint16_t)(unsigned char)names[k][i]); i++) {
        }
        if (i == nl) return 1;
    }
    return 0;
}

int32_t ss_rt_path_parse(const uint16_t *s, size_t len, int32_t wild, const ss_rt_wslice *cwd, size_t cwd_n,
                         ss_rt_wslice *out, size_t out_cap, size_t *out_n, int32_t *out_trail, int32_t *out_wild)
{
    size_t n = 0, i = 0, k;
    *out_n = 0;
    *out_trail = 0;
    *out_wild = 0;
    if (len == 0) return 1;
    if (len >= 2 && s[1] == ':') {
        if (len < 3 || ss_w_fold(s[0]) != 'c' || !is_sep16(s[2])) return 1;
        i = 2;
    } else if (is_sep16(s[0])) {
        if (len >= 2 && is_sep16(s[1])) return 1;
    } else {
        for (k = 0; k < cwd_n; k++) {
            if (n >= out_cap) return -1;
            out[n++] = cwd[k];
        }
    }
    while (i < len) {
        size_t j = i, cl;
        while (j < len && !is_sep16(s[j])) j++;
        cl = j - i;
        if (cl == 1 && s[i] == '.') {
        } else if (cl == 2 && s[i] == '.' && s[i + 1] == '.') {
            if (n > 0) n--;
        } else if (cl > 0) {
            size_t c;
            if (cl > 255u) return 1;
            for (c = 0; c < cl; c++) {
                uint16_t ch = s[i + c];
                if (ch < 32 || ch == '<' || ch == '>' || ch == '"' || ch == '|' || ch == ':') return 1;
                if (ch == '*' || ch == '?') {
                    if (!wild || j != len) return 1;
                    *out_wild = 1;
                }
            }
            if (ss_rt_is_windows_device(s + i, cl)) return 1;
            if (n >= out_cap) return -1;
            out[n].ptr = s + i;
            out[n].len = cl;
            n++;
        }
        i = j + 1;
    }
    *out_n = n;
    *out_trail = is_sep16(s[len - 1]) ? 1 : 0;
    return 0;
}

static int wild_match16(const uint16_t *p, size_t pl, const uint16_t *s, size_t sl)
{
    while (pl > 0) {
        if (p[0] == '*') {
            size_t k;
            for (k = 0; k <= sl; k++)
                if (wild_match16(p + 1, pl - 1, s + k, sl - k)) return 1;
            return 0;
        }
        if (sl == 0) return 0;
        if (p[0] != '?' && ss_w_fold(p[0]) != ss_w_fold(s[0])) return 0;
        p++;
        pl--;
        s++;
        sl--;
    }
    return sl == 0;
}

int32_t ss_rt_wild_match(const uint16_t *pat, size_t plen, const uint16_t *name, size_t nlen)
{
    return wild_match16(pat, plen, name, nlen);
}

/* The guest's view of a call: the four register arguments of the Win64 ABI (rcx, rdx, r8, r9) and the result in R[0]. */
static uint64_t call4(void (*fn)(void), uint64_t a1, uint64_t a2, uint64_t a8, uint64_t a9)
{
    R[1] = a1;
    R[2] = a2;
    R[8] = a8;
    R[9] = a9;
    fn();
    return R[0];
}

/* A UTF-16 string of the test as a guest pointer (the buffer is kept; the test is short). */
static uint64_t W(const char *s)
{
    size_t n = strlen(s), k;
    uint16_t *w = malloc((n + 1u) * sizeof *w);
    CHECK(w != NULL);
    for (k = 0; k < n; k++) w[k] = (uint8_t)s[k];
    w[n] = 0;
    return (uint64_t)(uintptr_t)w;
}


/* The guest stack of a call: argument 5 is at [rsp + 0x28], so stack_slots[5] is the locale and stack_slots[6] the va_list (ss_arg). */
static uint64_t stack_slots[16];

static uint64_t call6(void (*fn)(void), uint64_t a1, uint64_t a2, uint64_t a8, uint64_t a9, uint64_t a5, uint64_t a6)
{
    R[1] = a1;
    R[2] = a2;
    R[8] = a8;
    R[9] = a9;
    R[4] = (uint64_t)(uintptr_t)stack_slots;
    stack_slots[5] = a5;
    stack_slots[6] = a6;
    fn();
    return R[0];
}

static uint64_t A(const char *s)
{
    return (uint64_t)(uintptr_t)s;
}

static uint64_t P(const void *p)
{
    return (uint64_t)(uintptr_t)p;
}

/* vsscanf over a NUL-terminated narrow input; slots is the va_list (one 8-byte pointer per conversion). */
static int32_t vsscanf_n(const char *in, const char *fmt, uint64_t options, const uint64_t *slots)
{
    return (int32_t)(uint32_t)call6(ss_imp___stdio_common_vsscanf, options, A(in), UINT64_MAX, A(fmt), 0, P(slots));
}

static int32_t vswscanf_w(const uint16_t *in, const uint16_t *fmt, const uint64_t *slots)
{
    return (int32_t)(uint32_t)call6(ss_imp___stdio_common_vswscanf, 0, P(in), UINT64_MAX, P(fmt), 0, P(slots));
}

static void check_scanf_narrow(void)
{
    int d = 0, x = 0, d2 = 0, n = -1, b = 0;
    char s[16] = "", c = 0, set[16] = "";
    double f = 0;
    float fv = 0;
    unsigned long long big = 0;
    uint64_t ptr = 0;
    unsigned char hh = 0;
    uint64_t slots[8];
    char secure[8] = "";
    int32_t r;

    memset(slots, 0, sizeof slots);
    slots[0] = P(&d);
    slots[1] = P(&x);
    slots[2] = P(&d2);
    slots[3] = P(s);
    slots[4] = P(&f);
    slots[5] = P(&c);
    slots[6] = P(set);
    r = vsscanf_n("42 0x1f -7 hello 2.5 Z abcab", "%d %i %d %5s %lf %c %[abc]", 0, slots);
    CHECK(r == 7);
    CHECK(d == 42 && x == 31 && d2 == -7);
    CHECK(strcmp(s, "hello") == 0 && f == 2.5 && c == 'Z' && strcmp(set, "abcab") == 0);

    memset(slots, 0, sizeof slots);
    slots[0] = P(&b);
    r = vsscanf_n("1 2", "%*d %d", 0, slots);
    CHECK(r == 1 && b == 2);

    memset(slots, 0, sizeof slots);
    slots[0] = P(s);
    slots[1] = P(&n);
    r = vsscanf_n("ab cd", "%s%n", 0, slots);
    CHECK(r == 1 && strcmp(s, "ab") == 0 && n == 2);

    memset(slots, 0, sizeof slots);
    slots[0] = P(&b);
    CHECK(vsscanf_n("", "%d", 0, slots) == -1);
    CHECK(vsscanf_n("   ", "%d", 0, slots) == -1);
    CHECK(vsscanf_n("abc", "%d", 0, slots) == 0);

    memset(slots, 0, sizeof slots);
    slots[0] = P(&d);
    slots[1] = P(&d2);
    r = vsscanf_n("12345", "%2d%3d", 0, slots);
    CHECK(r == 2 && d == 12 && d2 == 345);

    memset(slots, 0, sizeof slots);
    slots[0] = P(&hh);
    r = vsscanf_n("300", "%hhd", 0, slots);
    CHECK(r == 1 && hh == 44);

    memset(slots, 0, sizeof slots);
    slots[0] = P(&ptr);
    r = vsscanf_n("0x1234", "%p", 0, slots);
    CHECK(r == 1 && ptr == 0x1234);

    memset(slots, 0, sizeof slots);
    slots[0] = P(&big);
    r = vsscanf_n("9000000000", "%llu", 0, slots);
    CHECK(r == 1 && big == 9000000000ull);

    memset(slots, 0, sizeof slots);
    slots[0] = P(&b);
    r = vsscanf_n("17", "%o", 0, slots);
    CHECK(r == 1 && b == 15);

    memset(slots, 0, sizeof slots);
    slots[0] = P(&fv);
    r = vsscanf_n("1e3", "%f", 0, slots);
    CHECK(r == 1 && fv == 1000.0f);

    memset(slots, 0, sizeof slots);
    slots[0] = P(&f);
    r = vsscanf_n("-2.5E-1", "%le", 0, slots);
    CHECK(r == 1 && f == -0.25);

    memset(slots, 0, sizeof slots);
    slots[0] = P(secure);
    slots[1] = 3;
    r = vsscanf_n("hi there", "%s", 4 /* _CRT_INTERNAL_SCANF_SECURECRT */, slots);
    CHECK(r == 1 && strcmp(secure, "hi") == 0);

    memset(slots, 0, sizeof slots);
    slots[0] = P(set);
    r = vsscanf_n("abc,def", "%[^,]", 0, slots);
    CHECK(r == 1 && strcmp(set, "abc") == 0);
}

static void check_scanf_wide(void)
{
    static const uint16_t in[] = { '-', '1', '2', ' ', 'w', 'i', 'd', 'e', ' ', '3', '.', '5', 'e', '1', 0 };
    static const uint16_t fmt[] = { '%', 'd', ' ', '%', 'l', 's', ' ', '%', 'f', 0 };
    static const uint16_t bestfit_in[] = { 0x0101, 0 };
    static const uint16_t cfmt[] = { '%', 'C', 0 };
    static const uint16_t sfmt[] = { '%', 's', 0 };
    static const uint16_t big_sfmt[] = { '%', 'S', 0 };
    uint16_t word[8] = { 0 };
    uint16_t wide_out[2] = { 0 };
    char narrow_out[4] = { 0 };
    int d = 0;
    float f = 0;
    char c = 0;
    uint64_t slots[4];
    int32_t r;

    memset(slots, 0, sizeof slots);
    slots[0] = P(&d);
    slots[1] = P(word);
    slots[2] = P(&f);
    r = vswscanf_w(in, fmt, slots);
    CHECK(r == 3 && d == -12 && word[0] == 'w' && word[3] == 'e' && word[4] == 0 && f == 35.0f);

    /* MS type fields for wscanf: %C is a single-byte character (the best-fit byte of U+0101, 'a'); %S is narrow. %s stores narrow units unless the legacy
     * wide specifiers are on (option 1, SCANF_LEGACY_WIDE), so the wide store is called with it. */
    memset(slots, 0, sizeof slots);
    slots[0] = P(&c);
    r = vswscanf_w(bestfit_in, cfmt, slots);
    CHECK(r == 1 && c == 'a');

    memset(slots, 0, sizeof slots);
    slots[0] = P(wide_out);
    r = (int32_t)(uint32_t)call6(ss_imp___stdio_common_vswscanf, 1, P(bestfit_in), UINT64_MAX, P(sfmt), 0, P(slots));
    CHECK(r == 1 && wide_out[0] == 0x0101 && wide_out[1] == 0);

    memset(slots, 0, sizeof slots);
    slots[0] = P(narrow_out);
    r = vswscanf_w(bestfit_in, big_sfmt, slots);
    CHECK(r == 1 && strcmp(narrow_out, "a") == 0);
}

/* A floating-point token longer than 127 units is read whole (a double "2", 150 zeros, "5" is 2e150, and the next conversion sees the space after it). A float token
 * of 136 units ("1", 130 zeros, "e-130") is 1.0f. */
static void check_scanf_long_token(void)
{
    char in[256], zeros[160];
    double f = 0;
    float fv = 0;
    char c = 0;
    uint64_t slots[4];

    in[0] = '2';
    memset(in + 1, '0', 150);
    in[151] = '5';
    strcpy(in + 152, " Z");
    memset(slots, 0, sizeof slots);
    slots[0] = P(&f);
    slots[1] = P(&c);
    CHECK(vsscanf_n(in, "%lf %c", 0, slots) == 2);
    CHECK(f == strtod(in, NULL) && f > 1e149 && c == 'Z');

    strcpy(zeros, "1");
    memset(zeros + 1, '0', 130);
    strcpy(zeros + 131, "e-130 Z");
    memset(slots, 0, sizeof slots);
    slots[0] = P(&fv);
    slots[1] = P(&c);
    c = 0;
    CHECK(vsscanf_n(zeros, "%f %c", 0, slots) == 2);
    CHECK(fv == 1.0f && c == 'Z');
}

static void check_text_mode_volume(void)
{
    static const char crlf_bytes[] = "a\r\nb\r\n";
    char buf[32];
    uint64_t fd, out;
    int32_t n;

    /* A file written in text mode: the LF of each line is written as CR LF. */
    fd = call4(ss_imp__wopen, W("C:\\text.txt"), O_WRONLY_ | O_CREAT_ | O_TRUNC_, 0x180, 0);
    CHECK((int64_t)fd >= 0);
    out = A("a\nb\n");
    CHECK(call4(ss_imp__write, fd, out, 4, 0) == 4);
    CHECK(call4(ss_imp__close, fd, 0, 0, 0) == 0);

    fd = call4(ss_imp__wopen, W("C:\\text.txt"), O_RDONLY_ | O_BINARY_, 0, 0);
    n = (int32_t)call4(ss_imp__read, fd, P(buf), 32, 0);
    CHECK(n == (int32_t)strlen(crlf_bytes) && memcmp(buf, crlf_bytes, (size_t)n) == 0);
    CHECK(call4(ss_imp__close, fd, 0, 0, 0) == 0);

    /* Read in text mode: CR LF reads as LF, and a lone CR is kept. */
    fd = call4(ss_imp__wopen, W("C:\\text.txt"), O_RDONLY_, 0, 0);
    n = (int32_t)call4(ss_imp__read, fd, P(buf), 32, 0);
    CHECK(n == 4 && memcmp(buf, "a\nb\n", 4) == 0);
    CHECK(call4(ss_imp__close, fd, 0, 0, 0) == 0);

    /* _setmode to _O_TEXT turns a binary descriptor into a text one (it answers the old mode). */
    fd = call4(ss_imp__wopen, W("C:\\mode.txt"), O_WRONLY_ | O_CREAT_ | O_TRUNC_ | O_BINARY_, 0x180, 0);
    CHECK(call4(ss_imp__setmode, fd, O_TEXT_, 0, 0) == O_BINARY_);
    CHECK(call4(ss_imp__write, fd, A("a\n"), 2, 0) == 2);
    CHECK(call4(ss_imp__close, fd, 0, 0, 0) == 0);
    fd = call4(ss_imp__wopen, W("C:\\mode.txt"), O_RDONLY_ | O_BINARY_, 0, 0);
    n = (int32_t)call4(ss_imp__read, fd, P(buf), 32, 0);
    CHECK(n == 3 && memcmp(buf, "a\r\n", 3) == 0);
    CHECK(call4(ss_imp__close, fd, 0, 0, 0) == 0);

    fd = call4(ss_imp__wopen, W("C:\\raw.txt"), O_WRONLY_ | O_CREAT_ | O_TRUNC_ | O_BINARY_, 0x180, 0);
    CHECK(call4(ss_imp__write, fd, A("p\r\nq\rz"), 6, 0) == 6);
    CHECK(call4(ss_imp__close, fd, 0, 0, 0) == 0);
    fd = call4(ss_imp__wopen, W("C:\\raw.txt"), O_RDONLY_, 0, 0);
    n = (int32_t)call4(ss_imp__read, fd, P(buf), 32, 0);
    CHECK(n == 5 && memcmp(buf, "p\nq\rz", 5) == 0);
    CHECK(call4(ss_imp__close, fd, 0, 0, 0) == 0);

    /* getc: a CR that is not followed by LF is returned, and the byte after it is read next (the pushback of the translation). */
    out = call4(ss_imp__wfopen, W("C:\\raw.txt"), W("r"), 0, 0);
    CHECK(out != 0);
    CHECK(call4(ss_imp_getc, out, 0, 0, 0) == 'p');
    CHECK(call4(ss_imp_getc, out, 0, 0, 0) == '\n');
    CHECK(call4(ss_imp_getc, out, 0, 0, 0) == 'q');
    CHECK(call4(ss_imp_getc, out, 0, 0, 0) == '\r');
    CHECK(call4(ss_imp_getc, out, 0, 0, 0) == 'z');
    CHECK(call4(ss_imp_getc, out, 0, 0, 0) == (uint64_t)-1);
    CHECK(call4(ss_imp_fclose, out, 0, 0, 0) == 0);

    /* fopen in text mode ("w" writes CR LF, "r" reads LF) with fputs, fgets and getc. */
    out = call4(ss_imp_fopen, A("C:\\t2.txt"), A("w"), 0, 0);
    CHECK(out != 0);
    CHECK(call4(ss_imp_fputs, A("x\ny"), out, 0, 0) == 0);
    CHECK(call4(ss_imp_fclose, out, 0, 0, 0) == 0);
    fd = call4(ss_imp__wopen, W("C:\\t2.txt"), O_RDONLY_ | O_BINARY_, 0, 0);
    n = (int32_t)call4(ss_imp__read, fd, P(buf), 32, 0);
    CHECK(n == 4 && memcmp(buf, "x\r\ny", 4) == 0);
    CHECK(call4(ss_imp__close, fd, 0, 0, 0) == 0);

    out = call4(ss_imp_fopen, A("C:\\t2.txt"), A("r"), 0, 0);
    CHECK(out != 0);
    CHECK(call4(ss_imp_fgets, P(buf), 16, out, 0) == P(buf));
    CHECK(strcmp(buf, "x\n") == 0);
    CHECK(call4(ss_imp_getc, out, 0, 0, 0) == 'y');
    CHECK(call4(ss_imp_getc, out, 0, 0, 0) == (uint64_t)-1);
    CHECK(call4(ss_imp_feof, out, 0, 0, 0) == 1);
    CHECK(call4(ss_imp_fclose, out, 0, 0, 0) == 0);

    /* The text mode of an fopen "w": the bytes are CR LF on the volume, and "wx" fails on an existing file (errno 80). */
    out = call4(ss_imp_fopen, A("C:\\t2.txt"), A("wx"), 0, 0);
    CHECK(out == 0 && ss_ucrt_errno() == 17);

    /* The access hints R and S change nothing: the file reads and writes as it does without them. */
    out = call4(ss_imp_fopen, A("C:\\hint.txt"), A("wRS"), 0, 0);
    CHECK(out != 0);
    CHECK(call4(ss_imp_fputs, A("h\n"), out, 0, 0) == 0);
    CHECK(call4(ss_imp_fclose, out, 0, 0, 0) == 0);
    out = call4(ss_imp_fopen, A("C:\\hint.txt"), A("rS"), 0, 0);
    CHECK(out != 0 && call4(ss_imp_fgets, P(buf), 16, out, 0) == P(buf) && strcmp(buf, "h\n") == 0);
    CHECK(call4(ss_imp_fclose, out, 0, 0, 0) == 0);

    /* A name past the limit (PATH_MAX_UNITS) is EINVAL, not a stop: _open returns -1 and fopen returns NULL. */
    {
        char *long_name = malloc(32768u + 1u);

        CHECK(long_name != NULL);
        memset(long_name, 'a', 32768u);
        long_name[32768u] = 0;
        CHECK(call4(ss_imp__open, P(long_name), O_RDONLY_, 0, 0) == (uint64_t)-1 && ss_ucrt_errno() == 22);
        out = call4(ss_imp_fopen, P(long_name), A("r"), 0, 0);
        CHECK(out == 0 && ss_ucrt_errno() == 22);
        free(long_name);
    }

    /* The wide names past the limit are EINVAL too: _wopen, _wfopen and _wstat64i32 return their failure values. */
    {
        uint16_t *long_wide = malloc((32768u + 1u) * sizeof *long_wide);
        uint8_t stat_buf[48];

        CHECK(long_wide != NULL);
        for (size_t i = 0; i < 32768u; i++) long_wide[i] = 'a';
        long_wide[32768u] = 0;
        CHECK(call4(ss_imp__wopen, P(long_wide), O_RDONLY_, 0, 0) == (uint64_t)-1 && ss_ucrt_errno() == 22);
        out = call4(ss_imp__wfopen, P(long_wide), W("r"), 0, 0);
        CHECK(out == 0 && ss_ucrt_errno() == 22);
        CHECK(call4(ss_imp__wstat64i32, P(long_wide), P(stat_buf), 0, 0) == (uint64_t)-1 && ss_ucrt_errno() == 22);
        free(long_wide);
    }
}

static void check_narrow_names(void)
{
    static const char eacute_name[] = "C:\\\xE9.bin";
    static const uint16_t eacute_wide[] = { 'C', ':', '\\', 0x00E9, '.', 'b', 'i', 'n', 0 };
    static const char euro_name[] = "C:\\\x80.bin";
    static const uint16_t euro_wide[] = { 'C', ':', '\\', 0x20AC, '.', 'b', 'i', 'n', 0 };
    char buf[8] = "";
    uint64_t fd;
    int32_t n;

    fd = call4(ss_imp__open, A(eacute_name), O_WRONLY_ | O_CREAT_ | O_TRUNC_ | O_BINARY_, 0x180, 0);
    CHECK((int64_t)fd >= 0);
    CHECK(call4(ss_imp__write, fd, A("ok"), 2, 0) == 2);
    CHECK(call4(ss_imp__close, fd, 0, 0, 0) == 0);
    fd = call4(ss_imp__wopen, P(eacute_wide), O_RDONLY_ | O_BINARY_, 0, 0);
    n = (int32_t)call4(ss_imp__read, fd, P(buf), 8, 0);
    CHECK(n == 2 && memcmp(buf, "ok", 2) == 0);
    CHECK(call4(ss_imp__close, fd, 0, 0, 0) == 0);


    fd = call4(ss_imp_fopen, A(euro_name), A("wb"), 0, 0);
    CHECK(fd != 0);
    CHECK(call4(ss_imp_fputs, A("eu"), fd, 0, 0) == 0);
    CHECK(call4(ss_imp_fclose, fd, 0, 0, 0) == 0);
    fd = call4(ss_imp__wopen, P(euro_wide), O_RDONLY_ | O_BINARY_, 0, 0);
    n = (int32_t)call4(ss_imp__read, fd, P(buf), 8, 0);
    CHECK(n == 2 && memcmp(buf, "eu", 2) == 0);
    CHECK(call4(ss_imp__close, fd, 0, 0, 0) == 0);
}

static void check_wcsftime(void)
{
    static const int32_t tmv[9] = { 9, 8, 7, 5, 2, 124, 2, 64, 0 };
    uint16_t out[160];
    char ascii[160];
    size_t k;
    uint64_t n;

    /* 2024-03-05 07:08:09, a Tuesday, the 65th day of the year: every C99 conversion of the table. */
    n = call4(ss_imp_wcsftime, P(out), 160, W("%Y-%m-%d %H:%M:%S %a %A %b %B %j %e %p %I %y %C %u %w %D %T %R %F %h %%"), P(tmv));
    CHECK(n == strlen("2024-03-05 07:08:09 Tue Tuesday Mar March 065  5 AM 07 24 20 2 2 03/05/24 07:08:09 07:08 2024-03-05 Mar %"));
    for (k = 0; k < n; k++) ascii[k] = (char)out[k];
    ascii[n] = 0;
    CHECK(strcmp(ascii, "2024-03-05 07:08:09 Tue Tuesday Mar March 065  5 AM 07 24 20 2 2 03/05/24 07:08:09 07:08 2024-03-05 Mar %") == 0);

    n = call4(ss_imp_wcsftime, P(out), 160, W("%U %W %V %G %g %z %Z|%c|%x|%X|%r|%Ey|%n%t"), P(tmv));
    for (k = 0; k < n; k++) ascii[k] = (char)out[k];
    ascii[n] = 0;
    CHECK(strcmp(ascii, "09 10 10 2024 24 +0000 UTC|Tue Mar  5 07:08:09 2024|03/05/24|07:08:09|07:08:09 AM|24|\n\t") == 0);

    /* A unit of the format that is not a conversion is copied as it is, and a conversion that C99 does not define gives 0. */
    static const uint16_t eacute_fmt[] = { 0x00E9, '%', 'Y', 0 };
    n = call4(ss_imp_wcsftime, P(out), 160, P(eacute_fmt), P(tmv));
    CHECK(n == 5 && out[0] == 0x00E9 && out[1] == '2' && out[4] == '4');
    CHECK(call4(ss_imp_wcsftime, P(out), 160, W("%Q"), P(tmv)) == 0);
    CHECK(call4(ss_imp_wcsftime, P(out), 160, W("%P"), P(tmv)) == 0);

    /* The buffer must hold the text and its NUL: "2024" needs 5 units. */
    CHECK(call4(ss_imp_wcsftime, P(out), 4, W("%Y"), P(tmv)) == 0);
    CHECK(call4(ss_imp_wcsftime, P(out), 5, W("%Y"), P(tmv)) == 4);

    /* A trailing '%' is an invalid format (0), and a format of any length is formatted (the NUL is found by reading it). */
    CHECK(call4(ss_imp_wcsftime, P(out), 160, W("%Y%"), P(tmv)) == 0);
    static uint16_t long_fmt[4103];
    static uint16_t long_out[4200];
    for (k = 0; k < 4100; k++) long_fmt[k] = 'x';
    long_fmt[4100] = '%';
    long_fmt[4101] = 'Y';
    long_fmt[4102] = 0;
    n = call4(ss_imp_wcsftime, P(long_out), 4200, P(long_fmt), P(tmv));
    CHECK(n == 4104 && long_out[0] == 'x' && long_out[4099] == 'x' && long_out[4100] == '2' && long_out[4103] == '4');
}

/* strftime: the same conversions on bytes, a byte that is not ASCII is copied as it is, and the invalid conversions and a trailing '%' give 0. */
static void check_strftime_narrow(void)
{
    static const int32_t tmv[9] = { 9, 8, 7, 5, 2, 124, 2, 64, 0 };
    char out[160];
    uint64_t n;

    n = call4(ss_imp_strftime, P(out), 160, A("%Y-%m-%d %H:%M:%S %a %A %b %B %j %e %p %I %y %C %u %w %D %T %R %F %h %%"), P(tmv));
    CHECK(n == strlen("2024-03-05 07:08:09 Tue Tuesday Mar March 065  5 AM 07 24 20 2 2 03/05/24 07:08:09 07:08 2024-03-05 Mar %"));
    out[n] = 0;
    CHECK(strcmp(out, "2024-03-05 07:08:09 Tue Tuesday Mar March 065  5 AM 07 24 20 2 2 03/05/24 07:08:09 07:08 2024-03-05 Mar %") == 0);

    n = call4(ss_imp_strftime, P(out), 160, A("%U %W %V %G %g %z %Z|%c|%x|%X|%r|%Ey|%n%t"), P(tmv));
    out[n] = 0;
    CHECK(strcmp(out, "09 10 10 2024 24 +0000 UTC|Tue Mar  5 07:08:09 2024|03/05/24|07:08:09|07:08:09 AM|24|\n\t") == 0);

    n = call4(ss_imp_strftime, P(out), 160, A("\xE9%Y"), P(tmv));
    CHECK(n == 5 && (unsigned char)out[0] == 0xE9 && out[1] == '2' && out[4] == '4');
    CHECK(call4(ss_imp_strftime, P(out), 160, A("%Q"), P(tmv)) == 0);
    CHECK(call4(ss_imp_strftime, P(out), 160, A("%Y%"), P(tmv)) == 0);
    CHECK(call4(ss_imp_strftime, P(out), 4, A("%Y"), P(tmv)) == 0);
    CHECK(call4(ss_imp_strftime, P(out), 5, A("%Y"), P(tmv)) == 4);
}

/* The UTF-16 text modes: a narrow write in _O_WTEXT encodes each byte as a UTF-16 unit (code page 1252) and turns each LF unit into the CR LF pair of units, a narrow
 * read in _O_U16TEXT maps the units back to bytes and turns the pair back into LF, a wide mode is EINVAL with _O_BINARY or with another wide mode, and _setmode
 * answers the mode it replaces (EINVAL for a mode that is not one of the text modes). */
static void check_wide_text_mode(void)
{
    static const uint8_t utf16_crlf[8] = { 'a', 0, 0x0D, 0, 0x0A, 0, 'b', 0 };
    uint8_t buf[32];
    uint64_t fd;
    int32_t n;

    fd = call4(ss_imp__wopen, W("C:\\wide.txt"), O_WRONLY_ | O_CREAT_ | O_TRUNC_ | O_WTEXT_, 0x180, 0);
    CHECK((int64_t)fd >= 0);
    CHECK(call4(ss_imp__write, fd, A("a\nb"), 3, 0) == 3);
    CHECK(call4(ss_imp__close, fd, 0, 0, 0) == 0);

    fd = call4(ss_imp__wopen, W("C:\\wide.txt"), O_RDONLY_ | O_BINARY_, 0, 0);
    n = (int32_t)call4(ss_imp__read, fd, P(buf), 32, 0);
    CHECK(n == 8 && memcmp(buf, utf16_crlf, 8) == 0);
    CHECK(call4(ss_imp__close, fd, 0, 0, 0) == 0);

    fd = call4(ss_imp__wopen, W("C:\\wide.txt"), O_RDONLY_ | O_U16TEXT_, 0, 0);
    n = (int32_t)call4(ss_imp__read, fd, P(buf), 32, 0);
    CHECK(n == 3 && memcmp(buf, "a\nb", 3) == 0);
    CHECK(call4(ss_imp__close, fd, 0, 0, 0) == 0);

    static const uint8_t lone_byte[3] = { 'a', 0, 0x41 };
    fd = call4(ss_imp__wopen, W("C:\\wide3.txt"), O_WRONLY_ | O_CREAT_ | O_TRUNC_ | O_BINARY_, 0x180, 0);
    CHECK((int64_t)fd >= 0);
    CHECK(call4(ss_imp__write, fd, P(lone_byte), 3, 0) == 3);
    CHECK(call4(ss_imp__close, fd, 0, 0, 0) == 0);
    fd = call4(ss_imp__wopen, W("C:\\wide3.txt"), O_RDONLY_ | O_U16TEXT_, 0, 0);
    n = (int32_t)call4(ss_imp__read, fd, P(buf), 32, 0);
    CHECK(n == 1 && buf[0] == 'a');
    CHECK(call4(ss_imp__lseek, fd, 0, SEEK_CUR_, 0) == 2);
    CHECK(call4(ss_imp__close, fd, 0, 0, 0) == 0);

    CHECK(call4(ss_imp__wopen, W("C:\\wide.txt"), O_RDONLY_ | O_WTEXT_ | O_BINARY_, 0, 0) == (uint64_t)-1);
    CHECK(ss_ucrt_errno() == 22);
    CHECK(call4(ss_imp__wopen, W("C:\\wide.txt"), O_RDONLY_ | O_WTEXT_ | O_U8TEXT_, 0, 0) == (uint64_t)-1);
    CHECK(ss_ucrt_errno() == 22);

    fd = call4(ss_imp__wopen, W("C:\\wide2.txt"), O_WRONLY_ | O_CREAT_ | O_TRUNC_, 0x180, 0);
    CHECK((int64_t)fd >= 0);
    CHECK(call4(ss_imp__setmode, fd, O_U8TEXT_, 0, 0) == O_TEXT_);
    CHECK(call4(ss_imp__setmode, fd, O_WTEXT_, 0, 0) == O_U8TEXT_);
    CHECK(call4(ss_imp__setmode, fd, 0x1000, 0, 0) == (uint64_t)-1);
    CHECK(ss_ucrt_errno() == 22);
    CHECK(call4(ss_imp__close, fd, 0, 0, 0) == 0);
}

/* fopen with the encoding option: ccs=UTF-8 writes the byte order mark and reads after it, ccs=UNICODE writes FF FE and UTF-16 units. A narrow write is text in code
 * page 1252: "a\n" to ccs=UNICODE is the unit a and the CR LF pair of units, and the bytes 0xE9 and 0x80 to ccs=UTF-8 are U+00E9 and U+20AC (C3 A9 and E2 82 AC).
 * A narrow read maps the text back to code page 1252, and ungetc pushes back up to two units. An unknown encoding name or mode letter is EINVAL and no file is made. */
static void check_fopen_ccs(void)
{
    static const uint8_t utf8_bom[6] = { 0xEF, 0xBB, 0xBF, 'a', 0x0D, 0x0A };
    static const uint8_t utf8_narrow[11] = { 0xEF, 0xBB, 0xBF, 0xC3, 0xA9, 0xE2, 0x82, 0xAC, 'x', 0x0D, 0x0A };
    static const uint8_t uni_bom[8] = { 0xFF, 0xFE, 'a', 0, 0x0D, 0, 0x0A, 0 };
    uint8_t buf[16];
    uint64_t fp, fd;
    int32_t n;

    fp = call4(ss_imp_fopen, A("C:\\utf8.txt"), A("w, ccs=UTF-8"), 0, 0);
    CHECK(fp != 0);
    CHECK(call4(ss_imp_fputs, A("a\n"), fp, 0, 0) == 0);
    CHECK(call4(ss_imp_fclose, fp, 0, 0, 0) == 0);
    fd = call4(ss_imp__wopen, W("C:\\utf8.txt"), O_RDONLY_ | O_BINARY_, 0, 0);
    n = (int32_t)call4(ss_imp__read, fd, P(buf), 16, 0);
    CHECK(n == 6 && memcmp(buf, utf8_bom, 6) == 0);
    CHECK(call4(ss_imp__close, fd, 0, 0, 0) == 0);

    fp = call4(ss_imp_fopen, A("C:\\utf8.txt"), A("r, ccs=UTF-8"), 0, 0);
    CHECK(fp != 0);
    n = (int32_t)call4(ss_imp_fread, P(buf), 1, 16, fp);
    CHECK(n == 2 && buf[0] == 'a' && buf[1] == '\n');
    CHECK(call4(ss_imp_fclose, fp, 0, 0, 0) == 0);

    fp = call4(ss_imp_fopen, A("C:\\uni.txt"), A("w, ccs=UNICODE"), 0, 0);
    CHECK(fp != 0);
    CHECK(call4(ss_imp_fwrite, A("a\n"), 1, 2, fp) == 2);
    CHECK(call4(ss_imp_fclose, fp, 0, 0, 0) == 0);
    fd = call4(ss_imp__wopen, W("C:\\uni.txt"), O_RDONLY_ | O_BINARY_, 0, 0);
    n = (int32_t)call4(ss_imp__read, fd, P(buf), 16, 0);
    CHECK(n == 8 && memcmp(buf, uni_bom, 8) == 0);
    CHECK(call4(ss_imp__close, fd, 0, 0, 0) == 0);

    fp = call4(ss_imp_fopen, A("C:\\uni.txt"), A("r, ccs=UNICODE"), 0, 0);
    CHECK(fp != 0);
    CHECK(call4(ss_imp_fgets, P(buf), 16, fp, 0) == P(buf));
    CHECK(buf[0] == 'a' && buf[1] == '\n' && buf[2] == 0);
    CHECK(call4(ss_imp_fgets, P(buf), 16, fp, 0) == 0);
    CHECK(call4(ss_imp_ungetc, 'z', fp, 0, 0) == 'z');
    CHECK(call4(ss_imp_ungetc, 'y', fp, 0, 0) == 'y');
    CHECK(call4(ss_imp_getc, fp, 0, 0, 0) == 'y');
    CHECK(call4(ss_imp_getc, fp, 0, 0, 0) == 'z');
    CHECK(call4(ss_imp_fclose, fp, 0, 0, 0) == 0);

    fp = call4(ss_imp_fopen, A("C:\\nar8.txt"), A("w, ccs=UTF-8"), 0, 0);
    CHECK(fp != 0);
    CHECK(call4(ss_imp_fputs, A("\xE9\x80x\n"), fp, 0, 0) == 0);
    CHECK(call4(ss_imp_fclose, fp, 0, 0, 0) == 0);
    fd = call4(ss_imp__wopen, W("C:\\nar8.txt"), O_RDONLY_ | O_BINARY_, 0, 0);
    n = (int32_t)call4(ss_imp__read, fd, P(buf), 16, 0);
    CHECK(n == 11 && memcmp(buf, utf8_narrow, 11) == 0);
    CHECK(call4(ss_imp__close, fd, 0, 0, 0) == 0);
    fp = call4(ss_imp_fopen, A("C:\\nar8.txt"), A("r, ccs=UTF-8"), 0, 0);
    CHECK(fp != 0);
    CHECK(call4(ss_imp_fgets, P(buf), 16, fp, 0) == P(buf));
    CHECK(buf[0] == 0xE9 && buf[1] == 0x80 && buf[2] == 'x' && buf[3] == '\n' && buf[4] == 0);
    CHECK(call4(ss_imp_fclose, fp, 0, 0, 0) == 0);

    CHECK(call4(ss_imp_fopen, A("C:\\bad.txt"), A("w, ccs=ANSI"), 0, 0) == 0);
    CHECK(ss_ucrt_errno() == 22);
    CHECK(call4(ss_imp_fopen, A("C:\\bad.txt"), A("wq"), 0, 0) == 0);
    CHECK(ss_ucrt_errno() == 22);
    CHECK(call4(ss_imp_fopen, A("C:\\bad.txt"), A("wb, ccs=UTF-8"), 0, 0) == 0);
    CHECK(ss_ucrt_errno() == 22);
    CHECK(call4(ss_imp__wopen, W("C:\\bad.txt"), O_RDONLY_ | O_BINARY_, 0, 0) == (uint64_t)-1);
    CHECK(ss_ucrt_errno() == 2);
}

static void check_convert_round_trip(void)
{
    uint16_t wide[8];
    char back[8];
    uint64_t n;

    n = call4(ss_imp_mbstowcs, P(wide), A("Hi!"), 8, 0);
    CHECK(n == 3 && wide[0] == 'H' && wide[1] == 'i' && wide[2] == '!' && wide[3] == 0);
    n = call4(ss_imp_wcstombs, P(back), P(wide), 8, 0);
    CHECK(n == 3 && memcmp(back, "Hi!", 4) == 0);
    n = call4(ss_imp_mbstowcs, P(wide), A("\x80"), 8, 0);
    CHECK((int64_t)n == -1 && ss_ucrt_errno() == 42);
}

/* The stubs of the runtime that ss_crt_vital.c and ss_vfs.c reach: the threads, the clock and the x87 state are not used by these checks. */
void ss_stop_process_end(const char *api, const char *why)
{
    ss_stop(api, why);
}

/* The guest function is a host function here: va is its address (the comparators of qsort_s and bsearch_s). */
uint64_t ss_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9)
{
    uint64_t (*fn)(uint64_t, uint64_t, uint64_t, uint64_t) = (uint64_t (*)(uint64_t, uint64_t, uint64_t, uint64_t))(uintptr_t)va;

    if (va == 0) {
        fprintf(stderr, "UNEXPECTED ss_call_guest\n");
        abort();
    }
    return fn(rcx, rdx, r8, r9);
}

void ss_imp_CreateThread(void) { fprintf(stderr, "UNEXPECTED CreateThread\n"); abort(); }
void ss_imp_ExitThread(void) { fprintf(stderr, "UNEXPECTED ExitThread\n"); abort(); }
void ss_imp_GetSystemTimeAsFileTime(void) { fprintf(stderr, "UNEXPECTED GetSystemTimeAsFileTime\n"); abort(); }
void ss_kept_file_put(const uint16_t *w, size_t n, const uint8_t *data, uint64_t size)
{
    (void)w; (void)n; (void)data; (void)size;
    fprintf(stderr, "UNEXPECTED ss_kept_file_put\n");
    abort();
}
void ss_kept_file_del(const uint16_t *w, size_t n)
{
    (void)w; (void)n;
    fprintf(stderr, "UNEXPECTED ss_kept_file_del\n");
    abort();
}

/* The comparator of qsort_s and bsearch_s as a host function (cmp(context, a, b) as ss_call_guest passes rcx, rdx, r8): the context is the direction, -1 for
 * descending and 1 for ascending, and the elements are int32. */
static uint64_t host_cmp_s(uint64_t ctx, uint64_t a, uint64_t b, uint64_t r9)
{
    int32_t x = *(const int32_t *)(uintptr_t)a, y = *(const int32_t *)(uintptr_t)b, dir = *(const int32_t *)(uintptr_t)ctx;

    (void)r9;
    return (uint64_t)(uint32_t)(dir * (x > y ? 1 : x < y ? -1 : 0));
}

static void check_qsort_s_and_bsearch_s(void)
{
    int32_t v[5] = { 4, 1, 3, 5, 2 }, w[5] = { 1, 2, 3, 4, 5 };
    int32_t desc = -1, asc = 1, key = 3, miss = 6;
    uint64_t r;

    r = call6(ss_imp_qsort_s, P(v), 5, 4, P(host_cmp_s), P(&desc), 0);
    CHECK(r == 0 && v[0] == 5 && v[1] == 4 && v[2] == 3 && v[3] == 2 && v[4] == 1);
    r = call6(ss_imp_qsort_s, P(v), 5, 4, 0, 0, 0);
    CHECK(r == 22 && ss_ucrt_errno() == 22);
    r = call6(ss_imp_qsort_s, P(v), 1, 4, 0, 0, 0);
    CHECK(r == 0);

    r = call6(ss_imp_bsearch_s, P(&key), P(w), 5, 4, P(host_cmp_s), P(&asc));
    CHECK(r == P(&w[2]));
    r = call6(ss_imp_bsearch_s, P(&miss), P(w), 5, 4, P(host_cmp_s), P(&asc));
    CHECK(r == 0);
    r = call6(ss_imp_bsearch_s, P(&key), P(w), 0, 4, P(host_cmp_s), P(&asc));
    CHECK(r == 0);
}

static void check_strto_and_wide_convert(void)
{
    char text[] = "  -1.5e2xyz", i64[] = "  -9000000000 x", hex[] = "ff", *end = NULL;
    uint16_t wd[] = { '4', '2', 'z', 0 }, wf[] = { '-', '2', '.', '5', 0 }, wbig[] = { '2', '1', '4', '7', '4', '8', '3', '6', '4', '8', 0 };
    uint16_t wnum[] = { 0x663, '7', 0 }, *wend = NULL;
    uint64_t r;

    r = call4(ss_imp_strtof, A(text), P(&end), 0, 0);
    CHECK(X[0].f32[0] == -150.0f && end == text + 8);
    r = call4(ss_imp__strtoi64, A(i64), P(&end), 10, 0);
    CHECK((int64_t)r == -9000000000LL && end == i64 + 13);
    r = call4(ss_imp__strtoui64, A(hex), 0, 16, 0);
    CHECK(r == 255);
    r = call4(ss_imp__wtoi, P(wd), 0, 0, 0);
    CHECK((uint32_t)r == 42);
    r = call4(ss_imp__wtol, P(wbig), 0, 0, 0);
    CHECK((uint32_t)r == 0x7fffffffu);
    r = call4(ss_imp__wtoi64, P(wbig), 0, 0, 0);
    CHECK(r == 2147483648ULL);
    r = call4(ss_imp_wcstod, P(wf), P(&wend), 0, 0);
    CHECK(X[0].f64[0] == -2.5 && wend == wf + 4);
    r = call4(ss_imp_wcstod, P(wnum), P(&wend), 0, 0);
    CHECK(X[0].f64[0] == 0.0 && wend == wnum);
}

static void check_mbs_functions(void)
{
    char s[] = "abcabc";
    uint64_t r;

    r = call4(ss_imp__mbslen, A(s), 0, 0, 0);
    CHECK(r == 6);
    r = call4(ss_imp__mbscmp, A("abc"), A("abd"), 0, 0);
    CHECK((int32_t)(uint32_t)r < 0);
    r = call4(ss_imp__mbsicmp, A("ABC"), A("abc"), 0, 0);
    CHECK(r == 0);
    r = call4(ss_imp__mbschr, A(s), 'c', 0, 0);
    CHECK(r == A(s) + 2);
    r = call4(ss_imp__mbsrchr, A(s), 'c', 0, 0);
    CHECK(r == A(s) + 5);
    r = call4(ss_imp__mbsstr, A(s), A("ca"), 0, 0);
    CHECK(r == A(s) + 2);
    r = call4(ss_imp__mbschr, A(s), 'z', 0, 0);
    CHECK(r == 0);
}

static double call_d1(void (*fn)(void), double x)
{
    X[0].f64[0] = x;
    call4(fn, 0, 0, 0, 0);
    return X[0].f64[0];
}

static double call_d2(void (*fn)(void), double x, double y)
{
    X[0].f64[0] = x;
    X[1].f64[0] = y;
    call4(fn, 0, 0, 0, 0);
    return X[0].f64[0];
}

static float call_f1(void (*fn)(void), float x)
{
    X[0].f32[0] = x;
    call4(fn, 0, 0, 0, 0);
    return X[0].f32[0];
}

static float call_f2(void (*fn)(void), float x, float y)
{
    X[0].f32[0] = x;
    X[1].f32[0] = y;
    call4(fn, 0, 0, 0, 0);
    return X[0].f32[0];
}

#define NEAR(a, b, tol) (fabs((double)(a) - (double)(b)) <= (tol))

/* The math functions as round trips (x through f and its inverse, or a value with a known answer). The tolerance is 1e-12 for a double and 1e-6 for a float. */
static void check_math_round_trip(void)
{
    double ip = 0;
    float fl = 0;
    int32_t e = 0;
    uint64_t r;

    CHECK(NEAR(call_d1(ss_imp_cbrt, -2.5 * -2.5 * -2.5), -2.5, 1e-12));
    CHECK(NEAR(call_d1(ss_imp_asinh, call_d1(ss_imp_sinh, 0.5)), 0.5, 1e-12));
    CHECK(NEAR(call_d1(ss_imp_atanh, call_d1(ss_imp_tanh, 0.25)), 0.25, 1e-12));
    CHECK(NEAR(call_d1(ss_imp_acosh, call_d1(ss_imp_cosh, 1.5)), 1.5, 1e-12));
    CHECK(NEAR(call_d1(ss_imp_log2, call_d1(ss_imp_exp2, 10.0)), 10.0, 1e-12));
    CHECK(NEAR(call_d1(ss_imp_log1p, call_d1(ss_imp_expm1, 0.5)), 0.5, 1e-12));
    CHECK(NEAR(call_d1(ss_imp_sqrt, 2.0) * call_d1(ss_imp_sqrt, 2.0), 2.0, 1e-12));
    CHECK(NEAR(call_d1(ss_imp_erf, 0.5) + call_d1(ss_imp_erfc, 0.5), 1.0, 1e-15));
    CHECK(call_d1(ss_imp_erfc, 0.0) == 1.0 && call_d1(ss_imp_lgamma, 1.0) == 0.0);
    CHECK(NEAR(call_d1(ss_imp_tgamma, 5.0), 24.0, 1e-12));
    CHECK(NEAR(call_d1(ss_imp_atan, 1.0) * 4.0, 3.14159265358979323846, 1e-12));
    CHECK(NEAR(call_d1(ss_imp_asin, 1.0) * 2.0, 3.14159265358979323846, 1e-12));
    CHECK(call_d1(ss_imp_trunc, -2.7) == -2.0 && call_d1(ss_imp_floor, -2.5) == -3.0 && call_d1(ss_imp_ceil, -2.5) == -2.0);
    CHECK(call_d1(ss_imp_rint, 2.5) == 2.0 && call_d1(ss_imp_nearbyint, 3.5) == 4.0 && call_d1(ss_imp_fabs, -3.5) == 3.5);
    CHECK(call_d2(ss_imp_hypot, 3.0, 4.0) == 5.0);
    CHECK(call_d2(ss_imp_fmin, 2.0, 3.0) == 2.0 && call_d2(ss_imp_fmax, 2.0, 3.0) == 3.0);
    CHECK(call_d2(ss_imp_remainder, 5.0, 3.0) == -1.0 && call_d2(ss_imp_fdim, 5.0, 3.0) == 2.0);
    CHECK(call_d2(ss_imp_copysign, 3.0, -1.0) == -3.0);
    CHECK(call_d2(ss_imp_nextafter, 1.0, 2.0) - 1.0 == 2.220446049250313e-16);

    X[0].f64[0] = 3.25;
    call4(ss_imp_modf, 0, P(&ip), 0, 0);
    CHECK(X[0].f64[0] == 0.25 && ip == 3.0);
    X[0].f64[0] = 1.5;
    call4(ss_imp_scalbn, 0, 3, 0, 0);
    CHECK(X[0].f64[0] == 12.0);
    X[0].f64[0] = 8.0;
    r = call4(ss_imp_ilogb, 0, 0, 0, 0);
    CHECK((int32_t)(uint32_t)r == 3);
    X[0].f64[0] = 2.5;
    r = call4(ss_imp_llround, 0, 0, 0, 0);
    CHECK(r == 3);
    X[0].f64[0] = -2.5;
    r = call4(ss_imp_lround, 0, 0, 0, 0);
    CHECK((int32_t)(uint32_t)r == -3);
    X[0].f64[0] = 2.5;
    r = call4(ss_imp_lrint, 0, 0, 0, 0);
    CHECK((int32_t)(uint32_t)r == 2);

    CHECK(NEAR(call_f1(ss_imp_sqrtf, 9.0f), 3.0f, 1e-6));
    CHECK(NEAR(call_f1(ss_imp_cbrtf, 27.0f), 3.0f, 1e-6));
    CHECK(NEAR(call_f1(ss_imp_asinhf, call_f1(ss_imp_sinhf, 0.5f)), 0.5f, 1e-6));
    CHECK(NEAR(call_f1(ss_imp_atanhf, call_f1(ss_imp_tanhf, 0.25f)), 0.25f, 1e-6));
    CHECK(NEAR(call_f1(ss_imp_acoshf, call_f1(ss_imp_coshf, 1.5f)), 1.5f, 1e-6));
    CHECK(NEAR(call_f1(ss_imp_exp2f, 3.0f), 8.0f, 1e-6) && call_f1(ss_imp_expm1f, 0.0f) == 0.0f);
    CHECK(call_f1(ss_imp_log1pf, 0.0f) == 0.0f && call_f1(ss_imp_erfcf, 0.0f) == 1.0f && call_f1(ss_imp_lgammaf, 1.0f) == 0.0f);
    CHECK(NEAR(call_f1(ss_imp_tgammaf, 5.0f), 24.0f, 1e-5));
    CHECK(call_f1(ss_imp_floorf, -2.5f) == -3.0f && call_f1(ss_imp_ceilf, -2.5f) == -2.0f && call_f1(ss_imp_truncf, -2.7f) == -2.0f);
    CHECK(call_f1(ss_imp_rintf, 2.5f) == 2.0f && call_f1(ss_imp_nearbyintf, 3.5f) == 4.0f && call_f1(ss_imp_fabsf, -1.25f) == 1.25f);
    CHECK(NEAR(call_f2(ss_imp_fmodf, 7.5f, 2.0f), 1.5f, 1e-6));
    CHECK(NEAR(call_f2(ss_imp_hypotf, 3.0f, 4.0f), 5.0f, 1e-6));
    CHECK(call_f2(ss_imp_remainderf, 5.0f, 3.0f) == -1.0f && call_f2(ss_imp_fdimf, 5.0f, 3.0f) == 2.0f);
    CHECK(call_f2(ss_imp_nextafterf, 1.0f, 2.0f) - 1.0f == 1.1920928955078125e-07f);

    X[0].f32[0] = 3.5f;
    call4(ss_imp_modff, 0, P(&fl), 0, 0);
    CHECK(X[0].f32[0] == 0.5f && fl == 3.0f);
    X[0].f32[0] = 8.0f;
    call4(ss_imp_frexpf, 0, P(&e), 0, 0);
    CHECK(X[0].f32[0] == 0.5f && e == 4);
    X[0].f32[0] = 0.5f;
    call4(ss_imp_ldexpf, 0, 4, 0, 0);
    CHECK(X[0].f32[0] == 8.0f);

    /* The C99 functions: fma is fused (the product is not rounded: (1 + 2^-27)^2 - 1 keeps the 2^-54 term), the logb family, scalbn with a 32-bit exponent
     * (-2 is a negative exponent), the long results of lrint and lround, remquo (the quotient's low bits), nan with a tag, and nexttoward. */
    X[0].f64[0] = 3.0;
    X[1].f64[0] = 4.0;
    X[2].f64[0] = 5.0;
    call4(ss_imp_fma, 0, 0, 0, 0);
    CHECK(X[0].f64[0] == 17.0);
    X[0].f64[0] = 1.0 + 0x1p-27;
    X[1].f64[0] = 1.0 + 0x1p-27;
    X[2].f64[0] = -1.0;
    call4(ss_imp_fma, 0, 0, 0, 0);
    CHECK(X[0].f64[0] - 0x1p-26 == 0x1p-54);
    X[0].f32[0] = 2.0f;
    X[1].f32[0] = 3.0f;
    X[2].f32[0] = 4.0f;
    call4(ss_imp_fmaf, 0, 0, 0, 0);
    CHECK(X[0].f32[0] == 10.0f);

    CHECK(call_d1(ss_imp_logb, 8.0) == 3.0);
    CHECK(call_f1(ss_imp_logbf, 0.75f) == -1.0f);
    X[0].f32[0] = 8.0f;
    r = call4(ss_imp_ilogbf, 0, 0, 0, 0);
    CHECK((int32_t)(uint32_t)r == 3);

    X[0].f32[0] = 1.5f;
    call4(ss_imp_scalbnf, 0, 3, 0, 0);
    CHECK(X[0].f32[0] == 12.0f);
    X[0].f64[0] = 1.5;
    call4(ss_imp_scalbln, 0, (uint32_t)-2, 0, 0);
    CHECK(X[0].f64[0] == 0.375);
    X[0].f32[0] = 1.5f;
    call4(ss_imp_scalblnf, 0, 3, 0, 0);
    CHECK(X[0].f32[0] == 12.0f);

    X[0].f32[0] = 2.5f;
    r = call4(ss_imp_lrintf, 0, 0, 0, 0);
    CHECK((int32_t)(uint32_t)r == 2);
    X[0].f32[0] = 3.5f;
    r = call4(ss_imp_llrintf, 0, 0, 0, 0);
    CHECK(r == 4);
    X[0].f32[0] = -2.5f;
    r = call4(ss_imp_lroundf, 0, 0, 0, 0);
    CHECK((int32_t)(uint32_t)r == -3);
    X[0].f32[0] = 2.5f;
    r = call4(ss_imp_llroundf, 0, 0, 0, 0);
    CHECK(r == 3);

    {
        int32_t q = 0;

        X[0].f64[0] = 5.0;
        X[1].f64[0] = 3.0;
        call4(ss_imp_remquo, 0, 0, P(&q), 0);
        CHECK(X[0].f64[0] == -1.0 && q == 2);
        X[0].f32[0] = 5.0f;
        X[1].f32[0] = 3.0f;
        q = 0;
        call4(ss_imp_remquof, 0, 0, P(&q), 0);
        CHECK(X[0].f32[0] == -1.0f && q == 2);
    }

    call4(ss_imp_nan, 0, 0, 0, 0);
    CHECK(isnan(X[0].f64[0]));
    call4(ss_imp_nan, A("0x7"), 0, 0, 0);
    CHECK(isnan(X[0].f64[0]));
    call4(ss_imp_nanf, A("1"), 0, 0, 0);
    CHECK(isnan(X[0].f32[0]));

    X[0].f64[0] = 1.0;
    X[1].f64[0] = 2.0;
    call4(ss_imp_nexttoward, 0, 0, 0, 0);
    CHECK(X[0].f64[0] - 1.0 == 2.220446049250313e-16);
    X[0].f32[0] = 1.0f;
    X[1].f64[0] = 2.0;
    call4(ss_imp_nexttowardf, 0, 0, 0, 0);
    CHECK(X[0].f32[0] - 1.0f == 1.1920928955078125e-07f);
}

int main(void)
{
    check_scanf_narrow();
    check_scanf_wide();
    check_scanf_long_token();
    check_text_mode_volume();
    check_narrow_names();
    check_wcsftime();
    check_strftime_narrow();
    check_wide_text_mode();
    check_fopen_ccs();
    check_convert_round_trip();
    check_qsort_s_and_bsearch_s();
    check_strto_and_wide_convert();
    check_mbs_functions();
    check_math_round_trip();
    printf("ok\n");
    return 0;
}
