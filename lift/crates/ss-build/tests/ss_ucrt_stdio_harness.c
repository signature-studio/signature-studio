/* The CRT fd and FILE layer (ss_ucrt_stdio.c) run natively, on the volume of ss_vfs.c. ss_ucrt_stdio.rs compiles this file with ss_vfs.c and ss_ucrt_stdio.c.
 * The guest memory is the host memory here (ss_addr is the identity), so the arguments are host pointers. The path rules of ss_rt_path_parse are reduced to what
 * the paths of this test need (a drive, separators, names). Each check prints nothing on success; a failure exits 1 and names the check. */
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_imports.h"
#include "ss_vfs.h"
#include "ss_ucrt_stdio.h"
#include "ss_wall_dlg1.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

#define ATTR_ARCHIVE_ 0x20u
#define ATTR_READONLY_ 0x1u
#define O_RDONLY_ 0x0000
#define O_WRONLY_ 0x0001
#define O_RDWR_ 0x0002
#define O_APPEND_ 0x0008
#define O_CREAT_ 0x0100
#define O_TRUNC_ 0x0200
#define O_EXCL_ 0x0400
#define O_TEMPORARY_ 0x0040
#define O_BINARY_ 0x8000
#define SEEK_SET_ 0
#define SEEK_CUR_ 1
#define SEEK_END_ 2

uint64_t R[16];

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

static uint64_t A(const char *s)
{
    return (uint64_t)(uintptr_t)s;
}

static int64_t fopen_guest(const char *path, const char *mode)
{
    return (int64_t)call4(ss_imp__wfopen, W(path), W(mode), 0, 0);
}

/* Every open of this harness is binary, so the bytes on the volume are the bytes written (the text mode is checked by ucrt_musl_abi_harness.c). */
static int64_t wopen(const char *path, int oflag)
{
    return (int64_t)call4(ss_imp__wopen, W(path), (uint64_t)(oflag | O_BINARY_), 0, 0x180);
}

/* The lazy file reader: the bytes of a stream are "hello world"; a read of the stream copies its range. */
static const char lazy_bytes[] = "hello world";
static unsigned lazy_reads;

static int lazy_read(void *ctx, unsigned stream, uint64_t off, void *dst, size_t n)
{
    (void)ctx;
    CHECK(stream == 0);
    CHECK(off + n <= sizeof lazy_bytes - 1);
    memcpy(dst, lazy_bytes + off, n);
    lazy_reads++;
    return 1;
}

static void check_fopen_round_trip(void)
{
    uint64_t f, buf;
    char line[32];

    f = call4(ss_imp__wfopen, W("C:\\a.txt"), W("wb"), 0, 0);
    CHECK(f != 0);
    CHECK(call4(ss_imp_fputs, A("one\n"), f, 0, 0) == 0);
    CHECK(call4(ss_imp_fwrite, A("two"), 1, 3, f) == 3);
    CHECK(call4(ss_imp_fputc, '3', f, 0, 0) == '3');
    CHECK(call4(ss_imp_fclose, f, 0, 0, 0) == 0);
    CHECK(call4(ss_imp_fclose, f, 0, 0, 0) == (uint64_t)-1);

    f = call4(ss_imp__wfopen, W("C:\\a.txt"), W("rb"), 0, 0);
    CHECK(f != 0);
    buf = call4(ss_imp_fgets, (uint64_t)(uintptr_t)line, sizeof line, f, 0);
    CHECK(buf == (uint64_t)(uintptr_t)line);
    CHECK(strcmp(line, "one\n") == 0);
    CHECK(call4(ss_imp_fread, (uint64_t)(uintptr_t)line, 1, 4, f) == 4);
    CHECK(memcmp(line, "two3", 4) == 0);
    CHECK(call4(ss_imp_feof, f, 0, 0, 0) == 0);
    CHECK(call4(ss_imp_getc, f, 0, 0, 0) == (uint64_t)-1);
    CHECK(call4(ss_imp_feof, f, 0, 0, 0) == 1);
    (void)call4(ss_imp_rewind, f, 0, 0, 0);
    CHECK(call4(ss_imp_feof, f, 0, 0, 0) == 0);
    CHECK(call4(ss_imp_getc, f, 0, 0, 0) == 'o');
    CHECK(call4(ss_imp_ftell, f, 0, 0, 0) == 1);
    CHECK(call4(ss_imp_fclose, f, 0, 0, 0) == 0);
}

/* The append modes of fopen: "ab" and "a+b" are writable and write at the end whatever the position; "ab" creates a missing file. */
static void check_fopen_append_round_trip(void)
{
    uint64_t f;
    char got[16] = { 0 };

    f = call4(ss_imp__wfopen, W("C:\\ap.txt"), W("wb"), 0, 0);
    CHECK(f != 0 && call4(ss_imp_fputs, A("base"), f, 0, 0) == 0);
    CHECK(call4(ss_imp_fclose, f, 0, 0, 0) == 0);

    f = call4(ss_imp__wfopen, W("C:\\ap.txt"), W("ab"), 0, 0);
    CHECK(f != 0 && call4(ss_imp_fputs, A("+1"), f, 0, 0) == 0);
    CHECK(call4(ss_imp_fclose, f, 0, 0, 0) == 0);

    f = call4(ss_imp__wfopen, W("C:\\ap.txt"), W("a+b"), 0, 0);
    CHECK(f != 0 && call4(ss_imp_fputs, A("+2"), f, 0, 0) == 0);
    CHECK(call4(ss_imp_fclose, f, 0, 0, 0) == 0);

    f = call4(ss_imp__wfopen, W("C:\\ap.txt"), W("rb"), 0, 0);
    CHECK(f != 0);
    CHECK(call4(ss_imp_fread, (uint64_t)(uintptr_t)got, 1, 8, f) == 8);
    CHECK(memcmp(got, "base+1+2", 8) == 0);
    CHECK(call4(ss_imp_fclose, f, 0, 0, 0) == 0);

    f = call4(ss_imp__wfopen, W("C:\\ap-new.txt"), W("ab"), 0, 0);
    CHECK(f != 0 && call4(ss_imp_fputs, A("new"), f, 0, 0) == 0);
    CHECK(call4(ss_imp_fclose, f, 0, 0, 0) == 0);

    f = call4(ss_imp__wfopen, W("C:\\ap-new.txt"), W("rb"), 0, 0);
    CHECK(f != 0);
    CHECK(call4(ss_imp_fread, (uint64_t)(uintptr_t)got, 1, 8, f) == 3);
    CHECK(memcmp(got, "new", 3) == 0);
    CHECK(call4(ss_imp_fclose, f, 0, 0, 0) == 0);
}

static void check_fd_round_trip(void)
{
    int64_t fd;
    char got[4] = { 0 };

    fd = wopen("C:\\b.bin", O_WRONLY_ | O_CREAT_ | O_TRUNC_);
    CHECK(fd >= 3);
    CHECK(call4(ss_imp__write, (uint64_t)fd, A("xyz"), 3, 0) == 3);
    CHECK(call4(ss_imp__lseek, (uint64_t)fd, 0, SEEK_SET_, 0) == 0);
    CHECK(call4(ss_imp__commit, (uint64_t)fd, 0, 0, 0) == 0);
    CHECK(call4(ss_imp__close, (uint64_t)fd, 0, 0, 0) == 0);
    CHECK(call4(ss_imp__close, (uint64_t)fd, 0, 0, 0) == (uint64_t)-1);

    fd = wopen("C:\\b.bin", O_RDONLY_);
    CHECK(fd >= 3);
    CHECK(call4(ss_imp__read, (uint64_t)fd, (uint64_t)(uintptr_t)got, 3, 0) == 3);
    CHECK(memcmp(got, "xyz", 3) == 0);
    CHECK(call4(ss_imp__lseeki64, (uint64_t)fd, 1, SEEK_SET_, 0) == 1);
    CHECK(call4(ss_imp__read, (uint64_t)fd, (uint64_t)(uintptr_t)got, 2, 0) == 2);
    CHECK(memcmp(got, "yz", 2) == 0);
    CHECK(call4(ss_imp__read, (uint64_t)fd, (uint64_t)(uintptr_t)got, 2, 0) == 0);
    CHECK(call4(ss_imp__lseek, (uint64_t)fd, -2, SEEK_END_, 0) == 1);
    CHECK(call4(ss_imp__write, (uint64_t)fd, A("q"), 1, 0) == (uint64_t)-1);
    CHECK(call4(ss_imp__close, (uint64_t)fd, 0, 0, 0) == 0);

    fd = wopen("C:\\b.bin", O_WRONLY_ | O_APPEND_);
    CHECK(fd >= 3);
    CHECK(call4(ss_imp__write, (uint64_t)fd, A("!!"), 2, 0) == 2);
    CHECK(call4(ss_imp__close, (uint64_t)fd, 0, 0, 0) == 0);
    fd = wopen("C:\\b.bin", O_RDONLY_);
    CHECK(call4(ss_imp__lseek, (uint64_t)fd, 0, SEEK_END_, 0) == 5);
    CHECK(call4(ss_imp__lseeki64, (uint64_t)fd, INT64_MAX, SEEK_SET_, 0) == (uint64_t)INT64_MAX);
    CHECK(call4(ss_imp__lseeki64, (uint64_t)fd, 1, SEEK_CUR_, 0) == (uint64_t)-1);
    CHECK(ss_ucrt_errno() == 22);
    CHECK(call4(ss_imp__lseeki64, (uint64_t)fd, INT64_MIN, SEEK_SET_, 0) == (uint64_t)-1);
    CHECK(call4(ss_imp__close, (uint64_t)fd, 0, 0, 0) == 0);
}

static void check_missing_and_errno(void)
{
    CHECK(fopen_guest("C:\\missing.txt", "rb") == 0);
    CHECK(ss_ucrt_errno() == 2);
    CHECK(wopen("C:\\missing.txt", O_RDONLY_) == -1);
    CHECK(ss_ucrt_errno() == 2);
    CHECK(wopen("C:\\missing.txt", O_RDWR_ | O_CREAT_ | O_EXCL_) >= 3);
    CHECK(O_EXCL_ == 0x0400);
    CHECK(wopen("C:\\missing.txt", O_RDWR_ | O_CREAT_ | O_EXCL_) == -1);
    CHECK(ss_ucrt_errno() == 17);
    CHECK(wopen("C:\\missing.txt", 0x0100 | 0x0400 | 0x0002) == -1);
    CHECK(ss_ucrt_errno() == 17);
    CHECK(fopen_guest("C:\\a.txt", "x") == 0);
    CHECK(ss_ucrt_errno() == 22);
}

static void check_standard_streams(void)
{
    uint64_t in, out, err;
    char line[16];

    in = call4(ss_imp___acrt_iob_func, 0, 0, 0, 0);
    out = call4(ss_imp___acrt_iob_func, 1, 0, 0, 0);
    err = call4(ss_imp___acrt_iob_func, 2, 0, 0, 0);
    CHECK(in != 0 && out != 0 && err != 0 && in != out && out != err);
    CHECK(call4(ss_imp___acrt_iob_func, 3, 0, 0, 0) == 0);
    CHECK(call4(ss_imp__fileno, out, 0, 0, 0) == 1);
    CHECK(call4(ss_imp__fileno, err, 0, 0, 0) == 2);
    CHECK(call4(ss_imp__fileno, in, 0, 0, 0) == 0);

    CHECK(call4(ss_imp_puts, A("hello stdout"), 0, 0, 0) == 0);
    CHECK(call4(ss_imp_fputs, A("hello stderr\n"), err, 0, 0) == 0);
    CHECK(call4(ss_imp__write, 2, A("fd two\n"), 7, 0) == 7);

    CHECK(call4(ss_imp_fgets, (uint64_t)(uintptr_t)line, sizeof line, in, 0) == 0);
    CHECK(call4(ss_imp_feof, in, 0, 0, 0) == 1);
    CHECK(call4(ss_imp_ferror, in, 0, 0, 0) == 0);
    CHECK(call4(ss_imp_getc, in, 0, 0, 0) == (uint64_t)-1);
    CHECK(call4(ss_imp__read, 0, (uint64_t)(uintptr_t)line, 4, 0) == 0);
    CHECK(call4(ss_imp_ftell, out, 0, 0, 0) == (uint64_t)-1);
    CHECK(call4(ss_imp__lseek, 1, 0, SEEK_SET_, 0) == (uint64_t)-1);
    CHECK(call4(ss_imp_fflush, 0, 0, 0, 0) == 0);
    CHECK(call4(ss_imp__isatty, 1, 0, 0, 0) == 0);
    CHECK(call4(ss_imp__setmode, 1, O_BINARY_, 0, 0) == O_BINARY_);
    CHECK(call4(ss_imp__get_osfhandle, 1, 0, 0, 0) == (uint64_t)-1);
    CHECK(ss_ucrt_errno() == 9);
    CHECK(call4(ss_imp__kbhit, 0, 0, 0, 0) == 0);
}

static void check_umask_and_stat(void)
{
    uint8_t st[48];
    uint16_t mode;
    uint32_t size;
    uint64_t f;

    CHECK(call4(ss_imp__umask, 0x80, 0, 0, 0) == 0);
    CHECK(call4(ss_imp__umask, 0x180, 0, 0, 0) == 0x80);
    CHECK(call4(ss_imp__umask, 0x1000, 0, 0, 0) == (uint64_t)-1);
    CHECK(ss_ucrt_errno() == 22);
    CHECK(call4(ss_imp__umask, 0, 0, 0, 0) == 0x180);

    f = call4(ss_imp__wfopen, W("C:\\st.txt"), W("wb"), 0, 0);
    CHECK(f != 0);
    CHECK(call4(ss_imp_fputs, A("12345"), f, 0, 0) == 0);
    CHECK(call4(ss_imp_fclose, f, 0, 0, 0) == 0);
    CHECK(call4(ss_imp__wstat64i32, W("C:\\st.txt"), (uint64_t)(uintptr_t)st, 0, 0) == 0);
    memcpy(&mode, st + 6, 2);
    memcpy(&size, st + 20, 4);
    CHECK(mode == 0x8180);
    CHECK(size == 5);

    CHECK(call4(ss_imp__wstat64i32, W("C:\\nope.txt"), (uint64_t)(uintptr_t)st, 0, 0) == (uint64_t)-1);
    CHECK(ss_ucrt_errno() == 2);

    /* A trailing separator on an existing file: -1 with EINVAL (123 invalid name), and the engine goes on (no stop). */
    CHECK(call4(ss_imp__wstat64i32, W("C:\\st.txt\\"), (uint64_t)(uintptr_t)st, 0, 0) == (uint64_t)-1);
    CHECK(ss_ucrt_errno() == 22);

    /* A trailing separator on an existing directory is valid: 0, the directory mode (S_IFDIR | S_IEXEC | S_IREAD | S_IWRITE) and size 0. */
    CHECK(ss_vfs_make_dirs((const uint16_t *)(uintptr_t)W("C:\\wdir")) == 0);
    CHECK(call4(ss_imp__wstat64i32, W("C:\\wdir\\"), (uint64_t)(uintptr_t)st, 0, 0) == 0);
    memcpy(&mode, st + 6, 2);
    memcpy(&size, st + 20, 4);
    CHECK(mode == 0x41C0);
    CHECK(size == 0);

    CHECK(call4(ss_imp__wstat64i32, W("C:\\nodir\\"), (uint64_t)(uintptr_t)st, 0, 0) == (uint64_t)-1);
    CHECK(ss_ucrt_errno() == 2);
}

static void check_lazy_file(void)
{
    uint64_t f;
    int stream;
    char got[8] = { 0 };
    uint64_t filetime = 132539328000000000ull;

    ss_vfs_lazy_set_reader(lazy_read, NULL);
    stream = ss_vfs_lazy_add_stream(sizeof lazy_bytes - 1);
    CHECK(stream == 0);
    CHECK(ss_vfs_put_lazy_file((const uint16_t *)(uintptr_t)W("C:\\lazy.txt"), 0, 0, 5, ATTR_ARCHIVE_, filetime) == 0);
    f = call4(ss_imp__wfopen, W("C:\\lazy.txt"), W("rb"), 0, 0);
    CHECK(f != 0);
    CHECK(lazy_reads == 0);
    CHECK(call4(ss_imp_fread, (uint64_t)(uintptr_t)got, 1, 8, f) == 5);
    CHECK(memcmp(got, "hello", 5) == 0);
    CHECK(lazy_reads == 1);
    CHECK(call4(ss_imp_feof, f, 0, 0, 0) == 1);
    CHECK(call4(ss_imp_fclose, f, 0, 0, 0) == 0);
}

/* A read-only file (stream 0 of check_lazy_file, "hello"): the write, truncating and appending opens fail with EACCES (5 by CreateFileW); CREATE_NEW fails
 * with EEXIST; OPEN_ALWAYS for reading opens it and keeps its bytes. */
static void check_read_only_file(void)
{
    int64_t fd;
    char got[8] = { 0 };

    CHECK(ss_vfs_put_lazy_file((const uint16_t *)(uintptr_t)W("C:\\ro.txt"), 0, 0, 5, ATTR_READONLY_, 132539328000000000ull) == 0);
    CHECK(wopen("C:\\ro.txt", O_WRONLY_ | O_CREAT_ | O_TRUNC_) == -1);
    CHECK(ss_ucrt_errno() == 13);
    CHECK(wopen("C:\\ro.txt", O_RDONLY_ | O_CREAT_ | O_TRUNC_) == -1);
    CHECK(ss_ucrt_errno() == 13);
    CHECK(fopen_guest("C:\\ro.txt", "wb") == 0);
    CHECK(ss_ucrt_errno() == 13);
    CHECK(fopen_guest("C:\\ro.txt", "ab") == 0);
    CHECK(ss_ucrt_errno() == 13);
    CHECK(wopen("C:\\ro.txt", O_RDWR_ | O_CREAT_ | O_EXCL_) == -1);
    CHECK(ss_ucrt_errno() == 17);
    fd = (int64_t)wopen("C:\\ro.txt", O_RDONLY_ | O_CREAT_);
    CHECK(fd >= 3);
    CHECK(call4(ss_imp__read, (uint64_t)fd, (uint64_t)(uintptr_t)got, 5, 0) == 5);
    CHECK(memcmp(got, "hello", 5) == 0);
    CHECK(call4(ss_imp__close, (uint64_t)fd, 0, 0, 0) == 0);
}

static unsigned kept_count;
static char kept_bytes[8];
static uint64_t kept_size;

void ss_kept_file_put(const uint16_t *w, size_t n, const uint8_t *data, uint64_t size)
{
    const uint16_t *path = (const uint16_t *)(uintptr_t)W(SS_VIRTUAL_USER_PROFILE_DIR "\\crt.bin");
    CHECK(ss_w_len(path) == n && memcmp(path, w, n * sizeof *w) == 0);
    free((void *)path);
    CHECK(size <= sizeof kept_bytes);
    if (size) memcpy(kept_bytes, data, (size_t)size);
    kept_size = size;
    kept_count++;
}

void ss_kept_file_del(const uint16_t *w, size_t n)
{
    (void)w;
    (void)n;
    CHECK(0);
}

static void check_profile_journal(void)
{
    const char *path = SS_VIRTUAL_USER_PROFILE_DIR "\\crt.bin";
    uint64_t f;
    int64_t fd;

    CHECK(ss_vfs_make_dirs((const uint16_t *)(uintptr_t)W(SS_VIRTUAL_USER_PROFILE_DIR)) == 0);
    f = (uint64_t)fopen_guest(path, "wb");
    CHECK(f != 0);
    CHECK(call4(ss_imp_fwrite, A("one"), 1, 3, f) == 3 && kept_count == 0);
    CHECK(call4(ss_imp_fflush, f, 0, 0, 0) == 0);
    CHECK(kept_count == 1 && kept_size == 3 && memcmp(kept_bytes, "one", 3) == 0);
    CHECK(call4(ss_imp_fwrite, A("!"), 1, 1, f) == 1);
    CHECK(call4(ss_imp_fclose, f, 0, 0, 0) == 0);
    CHECK(kept_count == 2 && kept_size == 4 && memcmp(kept_bytes, "one!", 4) == 0);

    fd = wopen(path, O_WRONLY_ | O_TRUNC_);
    CHECK(fd >= 3 && call4(ss_imp__commit, fd, 0, 0, 0) == 0);
    CHECK(kept_count == 3 && kept_size == 0);
    CHECK(call4(ss_imp__write, fd, A("two"), 3, 0) == 3);
    CHECK(call4(ss_imp__close, fd, 0, 0, 0) == 0);
    CHECK(kept_count == 4 && kept_size == 3 && memcmp(kept_bytes, "two", 3) == 0);
}

static void check_descriptor_interop(void)
{
    const char *path = "C:\\descriptor.bin";
    uint64_t fd = (uint64_t)wopen(path, O_RDWR_ | O_CREAT_);
    uint64_t other = (uint64_t)wopen(path, O_RDWR_);
    uint64_t dup, borrowed, adopted;
    uint32_t err;
    char buf[8];

    CHECK((int64_t)fd >= 3 && (int64_t)other >= 3);
    CHECK(call4(ss_imp__write, fd, A("abc"), 3, 0) == 3);
    dup = call4(ss_imp__dup, fd, 0, 0, 0);
    CHECK((int64_t)dup >= 3 && dup != fd);
    CHECK(call4(ss_imp__lseek, dup, 1, SEEK_SET_, 0) == 1);
    CHECK(call4(ss_imp__lseek, fd, 0, SEEK_CUR_, 0) == 1);
    CHECK(call4(ss_imp__locking, fd, 2, 2, 0) == 0);
    CHECK(call4(ss_imp__lseek, other, 2, SEEK_SET_, 0) == 2);
    CHECK(call4(ss_imp__locking, other, 2, 1, 0) == (uint64_t)-1 && ss_ucrt_errno() == 13);
    CHECK(call4(ss_imp__read, other, A(buf), 1, 0) == (uint64_t)-1 && ss_ucrt_errno() == 13);
    CHECK(call4(ss_imp__locking, dup, 0, 2, 0) == 0);
    CHECK(call4(ss_imp__read, other, A(buf), 1, 0) == 1 && buf[0] == 'c');

    CHECK(call4(ss_imp__chsize_s, fd, 2, 0, 0) == 0);
    CHECK(call4(ss_imp__chsize_s, fd, 5, 0, 0) == 0);
    CHECK(call4(ss_imp__lseek, dup, 0, SEEK_CUR_, 0) == 1);
    CHECK(call4(ss_imp__read, dup, A(buf), 4, 0) == 4 && memcmp(buf, "b\0\0\0", 4) == 0);
    CHECK(call4(ss_imp__chsize_s, fd, -1, 0, 0) == 22 && ss_ucrt_errno() == 22);

    CHECK(call4(ss_imp__dup2, fd, other, 0, 0) == 0);
    CHECK(call4(ss_imp__close, fd, 0, 0, 0) == 0);
    CHECK(call4(ss_imp__lseek, other, 0, SEEK_CUR_, 0) == 5);
    borrowed = call4(ss_imp__get_osfhandle, other, 0, 0, 0);
    CHECK(borrowed && borrowed != (uint64_t)-1);
    CHECK(call4(ss_imp__open_osfhandle, borrowed, O_BINARY_, 0, 0) == (uint64_t)-1);
    CHECK(ss_vfs_crt_handle(borrowed) == borrowed);
    CHECK(call4(ss_imp__close, other, 0, 0, 0) == 0 && !ss_vfs_crt_handle(borrowed));
    CHECK(call4(ss_imp__close, dup, 0, 0, 0) == 0);

    borrowed = ss_vfs_crt_open((const uint16_t *)(uintptr_t)W(path), strlen(path), 1, 0, 0, 3, 0, &err);
    CHECK(borrowed && err == 0);
    adopted = call4(ss_imp__open_osfhandle, borrowed, O_BINARY_, 0, 0);
    CHECK((int64_t)adopted >= 3);
    CHECK(call4(ss_imp__get_osfhandle, adopted, 0, 0, 0) == borrowed);
    CHECK(call4(ss_imp__read, adopted, A(buf), 2, 0) == 2 && memcmp(buf, "ab", 2) == 0);
    CHECK(call4(ss_imp__close, adopted, 0, 0, 0) == 0 && !ss_vfs_crt_handle(borrowed));

    fd = (uint64_t)wopen(path, O_RDWR_ | O_TRUNC_);
    CHECK((int64_t)fd >= 3);
    dup = call4(ss_imp__dup, 1, 0, 0, 0);
    CHECK((int64_t)dup >= 3);
    CHECK(call4(ss_imp__dup2, fd, 1, 0, 0) == 0);
    CHECK(call4(ss_imp_puts, A("redirect"), 0, 0, 0) == 0);
    CHECK(call4(ss_imp__dup2, dup, 1, 0, 0) == 0);
    CHECK(call4(ss_imp__close, dup, 0, 0, 0) == 0);
    CHECK(call4(ss_imp__lseek, fd, 0, SEEK_SET_, 0) == 0);
    CHECK(call4(ss_imp__read, fd, A(buf), sizeof buf, 0) == 8 && memcmp(buf, "redirect", 8) == 0);
    CHECK(call4(ss_imp__close, fd, 0, 0, 0) == 0);
}

static void check_resize_lazy_file(void)
{
    uint64_t fd;
    unsigned before = lazy_reads;
    char buf[8];
    CHECK(ss_vfs_put_lazy_file((const uint16_t *)(uintptr_t)W("C:\\resize.txt"), 0, 6, 5, ATTR_ARCHIVE_, 0) == 0);
    fd = (uint64_t)wopen("C:\\resize.txt", O_RDWR_);
    CHECK((int64_t)fd >= 3 && lazy_reads == before);
    CHECK(call4(ss_imp__chsize_s, fd, 7, 0, 0) == 0 && lazy_reads == before + 1);
    CHECK(call4(ss_imp__read, fd, A(buf), 7, 0) == 7 && memcmp(buf, "world\0\0", 7) == 0);
    CHECK(lazy_reads == before + 1);
    CHECK(call4(ss_imp__close, fd, 0, 0, 0) == 0);
}

static void check_pushback_and_format(void)
{
    uint64_t f = (uint64_t)fopen_guest("C:\\formatted.txt", "w+b");
    uint64_t args[5] = { A("hello"), 7, (uint64_t)-1, UINT64_C(0x3ff8000000000000), A("abcd") };
    uint64_t stack[7] = {0};
    uint16_t wide[32];
    static const uint16_t wide_expected[] = { 0x3042, '/', '7', 0 };
    char out[64];

    CHECK(f);
    R[4] = (uintptr_t)stack;
    stack[5] = (uintptr_t)args;
    CHECK(call4(ss_imp___stdio_common_vfprintf, 0, f, A("%s %03d\n"), 0) == 10);
    call4(ss_imp_rewind, f, 0, 0, 0);
    CHECK(call4(ss_imp_fgets, A(out), sizeof out, f, 0) == A(out) && strcmp(out, "hello 007\n") == 0);
    CHECK(call4(ss_imp_getc, f, 0, 0, 0) == (uint64_t)-1 && call4(ss_imp_feof, f, 0, 0, 0) == 1);
    CHECK(call4(ss_imp_ungetc, 0xff, f, 0, 0) == 0xff && call4(ss_imp_feof, f, 0, 0, 0) == 0);
    CHECK(call4(ss_imp_ftell, f, 0, 0, 0) == 9);
    CHECK(call4(ss_imp_fread, A(out), 1, 1, f) == 1 && (unsigned char)out[0] == 0xff);
    CHECK(call4(ss_imp_ftell, f, 0, 0, 0) == 10);
    CHECK(call4(ss_imp_fclose, f, 0, 0, 0) == 0);

    args[0] = 42;
    f = call4(ss_imp___acrt_iob_func, 2, 0, 0, 0);
    CHECK(call4(ss_imp___stdio_common_vfprintf, 0, f, A("printf stderr: %d\n"), 0) == 18);
    stack[5] = 0;
    stack[6] = (uintptr_t)args;
    CHECK(call4(ss_imp___stdio_common_vsprintf, 2, A(out), 4, A("%dabc")) == 5 && strcmp(out, "42a") == 0);
    CHECK(call4(ss_imp___stdio_common_vsprintf, 2, 0, 0, A("%dabc")) == 5);
    CHECK(call4(ss_imp___stdio_common_vsprintf_s, 0, A(out), 4, A("%dabc")) == (uint64_t)-1);
    CHECK(!out[0] && ss_ucrt_errno() == 34);
    CHECK(call4(ss_imp___stdio_common_vsprintf_s, 0, A(out), sizeof out, A("%dabc")) == 5 && strcmp(out, "42abc") == 0);
    stack[6] = (uintptr_t)&args[2];
    CHECK(call4(ss_imp___stdio_common_vsprintf, 2, A(out), sizeof out, A("%I64d %.2f %.2s")) == 10);
    CHECK(strcmp(out, "-1 1.50 ab") == 0);
    {
        static const uint16_t text[] = { 0x3042, 0 };
        args[0] = (uintptr_t)text;
        stack[6] = (uintptr_t)args;
        CHECK(call4(ss_imp___stdio_common_vswprintf, 4, (uintptr_t)wide, 32, W("%s/%d")) == 3);
        CHECK(memcmp(wide, wide_expected, sizeof wide_expected) == 0);
    }
    R[4] = 0;
}

/* A byte that ungetc pushes back is the one before the file pointer: _read takes it first, and a SEEK_CUR seek counts it as read back (the position is the one
 * ftell gives). A successful _lseek or _lseeki64 drops it, and so does a write. stdin takes a pushed byte through _read too. */
static void check_pushback_through_fd(void)
{
    uint64_t f, fd, in;
    char got[8] = { 0 };

    f = call4(ss_imp__wfopen, W("C:\\pb.txt"), W("w+b"), 0, 0);
    CHECK(f != 0);
    CHECK(call4(ss_imp_fputs, A("abcdef"), f, 0, 0) == 0);
    (void)call4(ss_imp_rewind, f, 0, 0, 0);
    CHECK(call4(ss_imp_getc, f, 0, 0, 0) == 'a');
    CHECK(call4(ss_imp_ungetc, 'Z', f, 0, 0) == 'Z');
    CHECK(call4(ss_imp_ftell, f, 0, 0, 0) == 0);
    fd = call4(ss_imp__fileno, f, 0, 0, 0);
    CHECK(call4(ss_imp__read, fd, A(got), 2, 0) == 2 && memcmp(got, "Zb", 2) == 0);
    CHECK(call4(ss_imp_getc, f, 0, 0, 0) == 'c');

    CHECK(call4(ss_imp_ungetc, 'Q', f, 0, 0) == 'Q');
    CHECK(call4(ss_imp__lseek, fd, 0, SEEK_CUR_, 0) == 2);
    CHECK(call4(ss_imp_getc, f, 0, 0, 0) == 'c');

    CHECK(call4(ss_imp_ungetc, 'R', f, 0, 0) == 'R');
    CHECK(call4(ss_imp__lseeki64, fd, 4, SEEK_SET_, 0) == 4);
    CHECK(call4(ss_imp_getc, f, 0, 0, 0) == 'e');
    CHECK(call4(ss_imp_ftell, f, 0, 0, 0) == 5);

    CHECK(call4(ss_imp_ungetc, 'S', f, 0, 0) == 'S');
    CHECK(call4(ss_imp_fputc, 'X', f, 0, 0) == 'X');
    CHECK(call4(ss_imp_ftell, f, 0, 0, 0) == 6);
    CHECK(call4(ss_imp_getc, f, 0, 0, 0) == (uint64_t)-1);
    CHECK(call4(ss_imp_fclose, f, 0, 0, 0) == 0);

    f = call4(ss_imp__wfopen, W("C:\\pb.txt"), W("rb"), 0, 0);
    CHECK(f != 0);
    CHECK(call4(ss_imp_fread, A(got), 1, 6, f) == 6 && memcmp(got, "abcdeX", 6) == 0);
    CHECK(call4(ss_imp_fclose, f, 0, 0, 0) == 0);

    in = call4(ss_imp___acrt_iob_func, 0, 0, 0, 0);
    CHECK(call4(ss_imp_ungetc, 'k', in, 0, 0) == 'k');
    CHECK(call4(ss_imp__read, 0, A(got), 4, 0) == 1 && got[0] == 'k');
    CHECK(call4(ss_imp__read, 0, A(got), 4, 0) == 0);
}

/* _open takes a narrow name (each byte is a unit of code page 1252: an ASCII byte is its own unit); setvbuf answers 0 for a stream and -1 for a token
 * that is not one; clearerr clears the end-of-file flag that a short fread set. */
static void check_narrow_open_and_stream_calls(void)
{
    int64_t fd;
    uint64_t f;
    char got[8] = { 0 };

    fd = (int64_t)call4(ss_imp__open, A("C:\\n.txt"), O_WRONLY_ | O_CREAT_ | O_TRUNC_ | O_BINARY_, 0x180, 0);
    CHECK(fd >= 3);
    CHECK(call4(ss_imp__write, (uint64_t)fd, A("nar"), 3, 0) == 3);
    CHECK(call4(ss_imp__close, (uint64_t)fd, 0, 0, 0) == 0);
    fd = (int64_t)call4(ss_imp__open, A("C:\\n.txt"), O_RDONLY_ | O_BINARY_, 0, 0);
    CHECK(fd >= 3);
    CHECK(call4(ss_imp__read, (uint64_t)fd, (uint64_t)(uintptr_t)got, 3, 0) == 3);
    CHECK(memcmp(got, "nar", 3) == 0);
    CHECK(call4(ss_imp__close, (uint64_t)fd, 0, 0, 0) == 0);

    f = call4(ss_imp__wfopen, W("C:\\v.txt"), W("wb"), 0, 0);
    CHECK(f != 0);
    CHECK(call4(ss_imp_setvbuf, f, 0, 2, 4096) == 0);
    CHECK(call4(ss_imp_setvbuf, 0x1234, 0, 2, 4096) == (uint64_t)-1);
    CHECK(call4(ss_imp_fputs, A("abc"), f, 0, 0) == 0);
    CHECK(call4(ss_imp_fclose, f, 0, 0, 0) == 0);

    f = call4(ss_imp__wfopen, W("C:\\v.txt"), W("rb"), 0, 0);
    CHECK(f != 0);
    CHECK(call4(ss_imp_fread, (uint64_t)(uintptr_t)got, 1, 8, f) == 3);
    CHECK(call4(ss_imp_feof, f, 0, 0, 0) == 1);
    (void)call4(ss_imp_clearerr, f, 0, 0, 0);
    CHECK(call4(ss_imp_feof, f, 0, 0, 0) == 0);
    CHECK(call4(ss_imp_fclose, f, 0, 0, 0) == 0);
}

/* _O_TEMPORARY and the fopen letter D remove the file at its last close (the name is missing after it: errno 2); the letter T is an access hint, and the file stays. */
static void check_temporary_removed_at_close(void)
{
    int64_t fd;
    uint64_t f;
    char got[8] = { 0 };

    fd = (int64_t)call4(ss_imp__open, A("C:\\temp.txt"), O_WRONLY_ | O_CREAT_ | O_TRUNC_ | O_BINARY_ | O_TEMPORARY_, 0x180, 0);
    CHECK(fd >= 3);
    CHECK(call4(ss_imp__write, (uint64_t)fd, A("tmp"), 3, 0) == 3);
    CHECK(call4(ss_imp__close, (uint64_t)fd, 0, 0, 0) == 0);
    CHECK(call4(ss_imp__open, A("C:\\temp.txt"), O_RDONLY_ | O_BINARY_, 0, 0) == (uint64_t)-1);
    CHECK(ss_ucrt_errno() == 2);

    f = call4(ss_imp__wfopen, W("C:\\del.txt"), W("wbD"), 0, 0);
    CHECK(f != 0);
    CHECK(call4(ss_imp_fputs, A("del"), f, 0, 0) == 0);
    CHECK(call4(ss_imp_fclose, f, 0, 0, 0) == 0);
    CHECK(call4(ss_imp__wfopen, W("C:\\del.txt"), W("rb"), 0, 0) == 0);
    CHECK(ss_ucrt_errno() == 2);

    f = call4(ss_imp__wfopen, W("C:\\hint.txt"), W("wTb"), 0, 0);
    CHECK(f != 0);
    CHECK(call4(ss_imp_fputs, A("kept"), f, 0, 0) == 0);
    CHECK(call4(ss_imp_fclose, f, 0, 0, 0) == 0);
    f = call4(ss_imp__wfopen, W("C:\\hint.txt"), W("rb"), 0, 0);
    CHECK(f != 0);
    CHECK(call4(ss_imp_fread, (uint64_t)(uintptr_t)got, 1, 8, f) == 4);
    CHECK(memcmp(got, "kept", 4) == 0);
    CHECK(call4(ss_imp_fclose, f, 0, 0, 0) == 0);
}

/* fseek, _fseeki64 and _ftelli64 move the file pointer (SEEK_SET, SEEK_CUR, SEEK_END); a successful seek clears the end-of-file flag. A whence that is not
 * 0 to 2 and a position before the start are -1 with errno 22, and a stream that is not open is -1 with errno 9. fopen takes a narrow name and mode, and
 * _errno is the address of the errno of this layer. */
static void check_seek_and_narrow_fopen(void)
{
    uint64_t f, e;
    char got[8] = { 0 };

    f = call4(ss_imp_fopen, A("C:\\sk.txt"), A("wb"), 0, 0);
    CHECK(f != 0);
    CHECK(call4(ss_imp_fwrite, A("0123456789"), 1, 10, f) == 10);
    CHECK(call4(ss_imp_fclose, f, 0, 0, 0) == 0);

    f = call4(ss_imp_fopen, A("C:\\sk.txt"), A("rb"), 0, 0);
    CHECK(f != 0);
    CHECK(call4(ss_imp_fseek, f, 3, 0, 0) == 0);
    CHECK(call4(ss_imp_ftell, f, 0, 0, 0) == 3);
    CHECK(call4(ss_imp_fread, (uint64_t)(uintptr_t)got, 1, 2, f) == 2 && memcmp(got, "34", 2) == 0);
    CHECK(call4(ss_imp__fseeki64, f, (uint64_t)(int64_t)-2, 2, 0) == 0);
    CHECK(call4(ss_imp__ftelli64, f, 0, 0, 0) == 8);
    CHECK(call4(ss_imp_fread, (uint64_t)(uintptr_t)got, 1, 8, f) == 2 && memcmp(got, "89", 2) == 0);
    CHECK(call4(ss_imp_feof, f, 0, 0, 0) == 1);
    CHECK(call4(ss_imp_fseek, f, 0, 0, 0) == 0);
    CHECK(call4(ss_imp_feof, f, 0, 0, 0) == 0);
    CHECK(call4(ss_imp__fseeki64, f, 5, 0, 0) == 0);
    CHECK(call4(ss_imp__fseeki64, f, (uint64_t)(int64_t)-2, 1, 0) == 0);
    CHECK(call4(ss_imp__ftelli64, f, 0, 0, 0) == 3);

    CHECK(call4(ss_imp_fseek, f, (uint64_t)(int64_t)-1, 0, 0) == (uint64_t)-1);
    CHECK(ss_ucrt_errno() == 22);
    CHECK(call4(ss_imp_fseek, f, 0, 3, 0) == (uint64_t)-1);
    CHECK(ss_ucrt_errno() == 22);
    CHECK(call4(ss_imp_fclose, f, 0, 0, 0) == 0);

    CHECK(call4(ss_imp_fseek, 0x1234, 0, 0, 0) == (uint64_t)-1);
    CHECK(ss_ucrt_errno() == 9);

    e = call4(ss_imp__errno, 0, 0, 0, 0);
    CHECK(e != 0 && *(int *)(uintptr_t)e == ss_ucrt_errno());
    *(int *)(uintptr_t)e = 0;
    CHECK(ss_ucrt_errno() == 0);
}

/* _fdopen (python312.dll imports it from api-ms-win-crt-math-l1-1-0.dll): the FILE of a descriptor is its stream, so the FILE of the descriptor of an
 * open file is that file. A descriptor that is not open is EBADF (9); a null mode and a mode that fopen rejects are EINVAL (22). */
static void check_fdopen(void)
{
    uint64_t f, g;
    int fd;

    f = call4(ss_imp_fopen, A("C:\\fd.txt"), A("wb"), 0, 0);
    CHECK(f != 0);
    fd = (int)call4(ss_imp__fileno, f, 0, 0, 0);
    g = call4(ss_imp__fdopen, (uint64_t)fd, A("wb"), 0, 0);
    CHECK(g == f);
    CHECK(call4(ss_imp__fdopen, 0x7f, A("rb"), 0, 0) == 0 && ss_ucrt_errno() == 9);
    CHECK(call4(ss_imp__fdopen, (uint64_t)fd, 0, 0, 0) == 0 && ss_ucrt_errno() == 22);
    CHECK(call4(ss_imp__fdopen, (uint64_t)fd, A("x"), 0, 0) == 0 && ss_ucrt_errno() == 22);
    CHECK(call4(ss_imp_fclose, f, 0, 0, 0) == 0);
}

/* A file handle opened through the volume (the handle kernel32 and the CRT layer share). */
static uint64_t open_handle(const char *path, unsigned rd, unsigned wr, unsigned disp)
{
    uint32_t err = 0;
    uint64_t h = ss_vfs_crt_open((const uint16_t *)(uintptr_t)W(path), strlen(path), rd, wr, 0, disp, 0, &err);
    CHECK(h != 0 && err == 0);
    return h;
}

static uint64_t path_size(const char *path)
{
    uint32_t attrs = 0;
    uint64_t ct = 0, at = 0, wt = 0, size = 0;
    CHECK(ss_vfs_path_stat("SetEndOfFile", (const uint16_t *)(uintptr_t)W(path), strlen(path), &attrs, &ct, &at, &wt, &size) == 0);
    return size;
}

/* kernel32!SetEndOfFile at a position whose tail another handle has locked (the range lock of _locking, ss_vfs_crt_lock): the cut fails with ERROR_LOCK_VIOLATION (33) and the size stays;
 * the same cut through the CRT (_chsize_s, ss_vfs_crt_resize) answers 33 too. Once the lock is released the cut is done. */
static void check_set_end_of_file_locked_range(void)
{
    uint32_t err = 0;
    uint64_t owner = open_handle("C:\\lock.txt", 1, 1, 2);
    uint64_t cutter = open_handle("C:\\lock.txt", 1, 1, 3);

    CHECK(ss_vfs_crt_write(owner, "0123456789", 10, &err) == 10 && err == 0);
    CHECK(ss_vfs_crt_seek(owner, 4, SEEK_SET_) == 4);
    CHECK(ss_vfs_crt_lock(owner, 6, 0) == 0);
    CHECK(ss_vfs_crt_seek(cutter, 4, SEEK_SET_) == 4);

    last_error = 0;
    R[1] = cutter;
    ss_imp_SetEndOfFile();
    CHECK(R[0] == 0);
    CHECK(last_error == 33);
    CHECK(path_size("C:\\lock.txt") == 10);
    CHECK(ss_vfs_crt_resize(cutter, 4) == 33);

    CHECK(ss_vfs_crt_lock(owner, 6, 1) == 0);
    last_error = 0;
    R[1] = cutter;
    ss_imp_SetEndOfFile();
    CHECK(R[0] == 1);
    CHECK(path_size("C:\\lock.txt") == 4);
    CHECK(ss_vfs_crt_close(owner) == 1 && ss_vfs_crt_close(cutter) == 1);
}

/* kernel32!ReadFile at a position another handle has locked: a zero-byte read succeeds with 0 bytes read
 * (it returns before the lock check), at the start of the lock and strictly inside it (position 6 of the range [4, 10)), and a one-byte read fails with ERROR_LOCK_VIOLATION (33) and reads nothing.
 * The lpOverlapped argument (the fifth) is read at [rsp + 0x28]; here a frame of zeros, so NULL. */
static void check_zero_byte_read_under_lock(void)
{
    uint32_t err = 0, got = 0xFFFFFFFFu;
    uint64_t owner = open_handle("C:\\zread.txt", 1, 1, 2);
    uint64_t reader = open_handle("C:\\zread.txt", 1, 1, 3);
    uint64_t frame[8] = { 0 };
    char buf[4] = { 0 };

    CHECK(ss_vfs_crt_write(owner, "0123456789", 10, &err) == 10 && err == 0);
    CHECK(ss_vfs_crt_seek(owner, 4, SEEK_SET_) == 4);
    CHECK(ss_vfs_crt_lock(owner, 6, 0) == 0);
    CHECK(ss_vfs_crt_seek(reader, 4, SEEK_SET_) == 4);

    R[4] = (uint64_t)(uintptr_t)frame;
    last_error = 0;
    CHECK(call4(ss_imp_ReadFile, reader, (uint64_t)(uintptr_t)buf, 0, (uint64_t)(uintptr_t)&got) == 1);
    CHECK(got == 0);
    CHECK(ss_vfs_crt_seek(reader, 6, SEEK_SET_) == 6);
    got = 0xFFFFFFFFu;
    CHECK(call4(ss_imp_ReadFile, reader, (uint64_t)(uintptr_t)buf, 0, (uint64_t)(uintptr_t)&got) == 1);
    CHECK(got == 0);
    CHECK(ss_vfs_crt_seek(reader, 4, SEEK_SET_) == 4);

    last_error = 0;
    CHECK(call4(ss_imp_ReadFile, reader, (uint64_t)(uintptr_t)buf, 1, (uint64_t)(uintptr_t)&got) == 0);
    CHECK(last_error == 33);
    CHECK(got == 0);

    CHECK(ss_vfs_crt_lock(owner, 6, 1) == 0);
    CHECK(ss_vfs_crt_seek(reader, 4, SEEK_SET_) == 4);
    CHECK(call4(ss_imp_ReadFile, reader, (uint64_t)(uintptr_t)buf, 2, (uint64_t)(uintptr_t)&got) == 1);
    CHECK(got == 2 && buf[0] == '4' && buf[1] == '5');
    CHECK(ss_vfs_crt_close(owner) == 1 && ss_vfs_crt_close(reader) == 1);
}

/* A read error after a pushed-back byte is a short read, not EOF. */
static void check_fread_pushback_under_lock(void)
{
    const char *path = "C:\\pushback-lock.txt";
    uint32_t err = 0;
    uint64_t owner = open_handle(path, 1, 1, 2);
    uint64_t f;
    char buf[2] = { 0 };

    CHECK(ss_vfs_crt_write(owner, "abc", 3, &err) == 3 && err == 0);
    f = fopen_guest(path, "rb");
    CHECK(f != 0);
    CHECK(call4(ss_imp_getc, f, 0, 0, 0) == 'a');
    CHECK(call4(ss_imp_ungetc, 'x', f, 0, 0) == 'x');
    CHECK(ss_vfs_crt_seek(owner, 1, SEEK_SET_) == 1);
    CHECK(ss_vfs_crt_lock(owner, 2, 0) == 0);

    CHECK(call4(ss_imp_fread, A(buf), 1, sizeof buf, f) == 1 && buf[0] == 'x');
    CHECK(ss_ucrt_errno() == 13);
    CHECK(call4(ss_imp_ferror, f, 0, 0, 0) != 0);
    CHECK(call4(ss_imp_feof, f, 0, 0, 0) == 0);

    CHECK(ss_vfs_crt_lock(owner, 2, 1) == 0);
    call4(ss_imp_clearerr, f, 0, 0, 0);
    CHECK(call4(ss_imp_fread, A(buf), 1, sizeof buf, f) == 2 && memcmp(buf, "bc", 2) == 0);
    CHECK(call4(ss_imp_ferror, f, 0, 0, 0) == 0);
    CHECK(call4(ss_imp_fclose, f, 0, 0, 0) == 0 && ss_vfs_crt_close(owner) == 1);
}

int main(void)
{
    check_set_end_of_file_locked_range();
    check_zero_byte_read_under_lock();
    check_fread_pushback_under_lock();
    check_fopen_round_trip();
    check_fopen_append_round_trip();
    check_fd_round_trip();
    check_missing_and_errno();
    check_standard_streams();
    check_lazy_file();
    check_read_only_file();
    check_narrow_open_and_stream_calls();
    check_temporary_removed_at_close();
    check_seek_and_narrow_fopen();
    check_fdopen();
    check_umask_and_stat();
    check_profile_journal();
    check_descriptor_interop();
    check_resize_lazy_file();
    check_pushback_and_format();
    check_pushback_through_fd();
    return 0;
}
