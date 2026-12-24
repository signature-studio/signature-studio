/* The CRT fd and FILE layer for the Python runtime, over the virtual volume. */
#include <limits.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_vfs.h"
#include "ss_ucrt_stdio.h"

#define E_NOENT 2
#define E_IO 5
#define E_BADF 9
#define E_NOMEM 12
#define E_ACCES 13
#define E_EXIST 17
#define E_INVAL 22
#define E_MFILE 24
#define E_NOSPC 28
#define E_SPIPE 29
#define E_RANGE 34
#define E_DEADLK 36
#define E_ILSEQ 42

#define S_IFDIR_ 0x4000
#define S_IFREG_ 0x8000
#define S_IEXEC_ 0x40
#define S_IREAD_ 0x100
#define S_IWRITE_ 0x80
#define FILE_ATTRIBUTE_READONLY_ 0x1u
#define FILE_ATTRIBUTE_DIRECTORY_ 0x10u
#define FILETIME_UNIX_EPOCH UINT64_C(116444736000000000)

#define O_WRONLY_ 0x0001
#define O_APPEND_ 0x0008
#define O_CREAT_ 0x0100
#define O_TRUNC_ 0x0200
#define O_EXCL_ 0x0400
#define O_BINARY_ 0x8000
#define O_TEXT_ 0x4000
#define O_TEMPORARY_ 0x0040
#define O_WIDE_TEXT_ 0x70000

#define PATH_MAX_UNITS 32767u

enum { S_NONE, S_STDIN, S_STDOUT, S_STDERR, S_FILE };

typedef struct {
    int kind;
    uint64_t h;      /* S_FILE: the handle of ss_vfs.c */
    int mode;        /* _O_TEXT or _O_BINARY, as _open and _setmode set it */
    int eof;
    int err;
    unsigned pushback; /* zero if empty; otherwise one unsigned byte plus one */
} ucrt_stream;

/* The standard streams start binary: their bytes go to the engine's stderr as they are (no CRLF translation). */
static ucrt_stream streams[SS_UCRT_STREAMS] = {
    { .kind = S_STDIN, .mode = O_BINARY_ },
    { .kind = S_STDOUT, .mode = O_BINARY_ },
    { .kind = S_STDERR, .mode = O_BINARY_ },
};
static int last_errno;
static int umask_mode;

int ss_ucrt_errno(void)
{
    return last_errno;
}

void ss_ucrt_set_errno(int e)
{
    last_errno = e;
}

static uint64_t file_token(int i)
{
    return SS_UCRT_FILE_BASE + 8u * ((uint64_t)i + 1u);
}

static int index_of_fd(int64_t fd)
{
    if (fd < 0 || fd >= SS_UCRT_STREAMS || streams[fd].kind == S_NONE) return -1;
    return (int)fd;
}

static int index_of_file(uint64_t f)
{
    uint64_t off;

    if (f < SS_UCRT_FILE_BASE + 8u) return -1;
    off = f - SS_UCRT_FILE_BASE;
    if (off % 8u) return -1;
    off = off / 8u - 1u;
    if (off >= SS_UCRT_STREAMS || streams[off].kind == S_NONE) return -1;
    return (int)off;
}

/* 0 to 2 start occupied by the standard streams; a closed descriptor can be reused. */
static int stream_alloc(void)
{
    int i;

    for (i = 0; i < SS_UCRT_STREAMS; i++) {
        if (streams[i].kind == S_NONE) return i;
    }
    return -1;
}

/* A Win32 error of the file rules (ss_vfs_crt_open) as the errno the CRT reports. */
static int errno_of(uint32_t werr)
{
    switch (werr) {
    case 2:
    case 3:
        return E_NOENT;
    case 80:
        return E_EXIST;
    case 6:
        return E_BADF;
    case 8:
        return E_NOMEM;
    case 5:
    case 32:
    case 33:
    case 158:
        return E_ACCES;
    case 112:
        return E_NOSPC;
    case 29:
        return E_IO;
    default:
        return E_INVAL;
    }
}

/* Opens a file of the volume into a new stream and returns its index, or -1 with the errno set. */
static int open_file(const uint16_t *w, size_t n, unsigned rd, unsigned wr, unsigned app, unsigned disp, int mode)
{
    uint32_t err = 0;
    uint64_t h;
    int i = stream_alloc();

    if (i < 0) {
        last_errno = E_MFILE;
        return -1;
    }
    h = ss_vfs_crt_open(w, n, rd, wr, app, disp, &err);
    if (h == 0) {
        last_errno = errno_of(err);
        return -1;
    }
    streams[i] = (ucrt_stream){ .kind = S_FILE, .h = h, .mode = mode };
    return i;
}

/* The access of an _open flag word (_O_RDONLY, _O_WRONLY, _O_RDWR, _O_APPEND, _O_CREAT, _O_TRUNC, _O_EXCL) as open_file takes it. 0 for an invalid combination.
 * _O_TEMPORARY (the file is deleted on close), the wide text modes and the text mode (no _O_BINARY: the CRT would turn LF into CRLF) are not implemented:
 * ignoring them would keep the file or change its bytes, so they stop the engine. */
static int oflag_access(const char *api, int oflag, unsigned *rd, unsigned *wr, unsigned *app, unsigned *disp)
{
    unsigned acc = (unsigned)oflag & 3u;

    if (oflag & (O_TEMPORARY_ | O_WIDE_TEXT_)) ss_stop(api, "_O_TEMPORARY and the wide text modes are not implemented");
    if (!(oflag & O_BINARY_)) ss_stop(api, "the text mode (no _O_BINARY) is not implemented: the CRLF translation");
    if (acc == 3u) return 0;
    *rd = acc != O_WRONLY_;
    *wr = acc != 0;
    *app = (oflag & O_APPEND_) != 0 && *wr;
    if (oflag & O_CREAT_) *disp = (oflag & O_EXCL_) ? 1u : (oflag & O_TRUNC_) ? 2u : 4u;
    else *disp = (oflag & O_TRUNC_) ? 5u : 3u;
    if (*disp == 5u && !*wr) return 0;
    return 1;
}

/* The mode of fopen ("r", "w", "a", with "+" and the binary letter "b"). 0 for a mode that begins with another letter. Any other letter (t, x, c, n, ccs=, ...)
 * is not implemented and stops the engine: ignoring "x" would truncate an existing file, and a text mode ("r" without "b") would change the bytes. */
static int fopen_access(const uint16_t *m, unsigned *rd, unsigned *wr, unsigned *app, unsigned *disp)
{
    unsigned plus = 0, bin = 0;
    size_t i;

    if (m[0] == 'r') *disp = 3u;
    else if (m[0] == 'w') *disp = 2u;
    else if (m[0] == 'a') *disp = 4u;
    else return 0;
    for (i = 1; m[i]; i++) {
        if (m[i] == '+') plus = 1u;
        else if (m[i] == 'b') bin = 1u;
        else ss_stop("_wfopen", "a fopen mode letter that is not implemented (t, x, c, n, ccs=, ...)");
    }
    if (!bin) ss_stop("_wfopen", "the text mode (no b in the mode) is not implemented: the CRLF translation");
    *rd = m[0] == 'r' || plus;
    *wr = m[0] != 'r' || plus;
    *app = m[0] == 'a';
    return 1;
}

static uint16_t *guest_wide(const char *api, uint64_t g, size_t *n)
{
    return ss_w_read_alloc(api, g, PATH_MAX_UNITS, n);
}

/* A narrow string of the guest (NUL-terminated), at most maxlen bytes (the engine stops past it, as guest_wide does). The copy is malloc'd; the bytes are read one at a time, so a string that ends at the edge of a mapping is read to its NUL only. */
static char *guest_narrow(const char *api, uint64_t g, size_t maxlen, size_t *len)
{
    size_t n = 0;
    char *out;

    while (*(const uint8_t *)ss_addr(g + n, 1, 0)) {
        n++;
        if (n > maxlen) ss_stop(api, "string longer than the supported limit");
    }
    out = malloc(n + 1u);
    if (!out) ss_stop(api, "out of memory");
    if (n) memcpy(out, (const void *)ss_addr(g, (unsigned)n, 0), n);
    out[n] = 0;
    *len = n;
    return out;
}

/* The bytes of a stream, or (size_t)-1 for a stream that cannot be read (stdout, stderr, a handle that cannot read). stdin is at its end: 0. */
static size_t get_bytes(ucrt_stream *s, void *p, size_t n)
{
    uint32_t err;
    size_t got;
    if (s->kind == S_STDIN) return 0;
    if (s->kind != S_FILE) {
        last_errno = E_BADF;
        return (size_t)-1;
    }
    got = ss_vfs_crt_read(s->h, p, n, &err);
    if (err) last_errno = errno_of(err);
    return got;
}

/* Report a partial failure separately from a short read at EOF. */
static size_t get_file_bytes(ucrt_stream *s, void *p, size_t n, int *partial_error)
{
    size_t got = 0, pushed = 0;
    if (n && s->pushback) {
        *(uint8_t *)p = (uint8_t)(s->pushback - 1);
        s->pushback = 0;
        pushed = 1;
    }
    if (pushed < n) got = get_bytes(s, (uint8_t *)p + pushed, n - pushed);
    if (got == (size_t)-1 && pushed) {
        s->err = 1;
        if (partial_error) *partial_error = 1;
        return pushed;
    }
    return got == (size_t)-1 ? got : pushed + got;
}

/* stdout and stderr go to the engine's stderr (the run's log), not into the void. stdin cannot be written. */
static size_t put_bytes(ucrt_stream *s, const void *p, size_t n)
{
    uint32_t err;
    size_t put;
    if (s->kind == S_STDOUT || s->kind == S_STDERR) {
        put = fwrite(p, 1, n, stderr);
        if (put < n) last_errno = E_NOSPC;
        return put;
    }
    if (s->kind != S_FILE) {
        last_errno = E_BADF;
        return (size_t)-1;
    }
    s->pushback = 0; /* the write moves the file pointer: a byte that ungetc pushed back is no longer before it */
    if (s->mode & O_APPEND_) ss_vfs_crt_seek(s->h, 0, 2);
    put = ss_vfs_crt_write(s->h, p, n, &err);
    if (err) last_errno = errno_of(err);
    return put;
}

static int write_all(int i, const void *p, size_t n)
{
    if (put_bytes(&streams[i], p, n) != n) {
        streams[i].err = 1;
        return 0;
    }
    return 1;
}

/* The byte count of an item count times a size, or 0 with E_INVAL when it is over the 32-bit range (the guest buffer is read as one range). */
static int total_of(uint64_t size, uint64_t count, uint64_t *total)
{
    if (size != 0 && count > 0xFFFFFFFFu / size) {
        last_errno = E_INVAL;
        return 0;
    }
    *total = size * count;
    return 1;
}

void ss_imp___acrt_iob_func(void)
{
    uint64_t idx = (uint32_t)R[1];

    R[0] = idx < 3 ? file_token((int)idx) : 0;
}

void ss_imp__fileno(void)
{
    int i = index_of_file(R[1]);

    if (i < 0) {
        last_errno = E_BADF;
        R[0] = (uint64_t)-1;
        return;
    }
    R[0] = (uint64_t)i;
}

void ss_imp__wfopen(void)
{
    static const char api[] = "_wfopen";
    size_t n, m;
    uint16_t *name = guest_wide(api, R[1], &n);
    uint16_t *mode = guest_wide(api, R[2], &m);
    unsigned rd, wr, app, disp;
    int i = -1;

    if (!fopen_access(mode, &rd, &wr, &app, &disp)) last_errno = E_INVAL;
    else i = open_file(name, n, rd, wr, app, disp, O_BINARY_);
    free(name);
    free(mode);
    R[0] = i < 0 ? 0 : file_token(i);
}

static void open_oflag(const char *api, const uint16_t *w, size_t n, int oflag)
{
    unsigned rd, wr, app, disp;
    int i = -1;

    if (!oflag_access(api, oflag, &rd, &wr, &app, &disp)) last_errno = E_INVAL;
    else i = open_file(w, n, rd, wr, app, disp, O_BINARY_);
    R[0] = i < 0 ? (uint64_t)-1 : (uint64_t)i;
}

/* _open takes a narrow name: an ASCII name maps one unit to a byte. Any other byte stops the engine (the code page is not implemented), as the other unimplemented
 * forms do. The pmode argument has no effect (no attributes are set). */
void ss_imp__open(void)
{
    size_t n, k;
    char *s = guest_narrow("_open", R[1], PATH_MAX_UNITS, &n);
    uint16_t *w = malloc((n + 1u) * sizeof *w);

    if (!w) ss_stop("_open", "out of memory");
    for (k = 0; k < n; k++) {
        if ((uint8_t)s[k] >= 0x80) ss_stop("_open", "a narrow name with a byte of 0x80 or over: the code page is not implemented");
        w[k] = (uint8_t)s[k];
    }
    free(s);
    open_oflag("_open", w, n, (int32_t)R[2]);
    free(w);
}

/* As _open, the pmode argument has no effect: a file created here is writable whatever pmode says (UCRT makes a _S_IREAD-only file read-only). */
void ss_imp__wopen(void)
{
    static const char api[] = "_wopen";
    size_t n;
    uint16_t *w = guest_wide(api, R[1], &n);

    open_oflag(api, w, n, (int32_t)R[2]);
    free(w);
}

static int close_stream(int i)
{
    int kind = streams[i].kind;
    uint64_t h = streams[i].h;
    streams[i] = (ucrt_stream){0};
    return kind != S_FILE || ss_vfs_crt_close(h);
}

static uint64_t minus_one(int err)
{
    last_errno = err;
    return (uint64_t)-1;
}

static uint64_t dup_fd(int from, int to)
{
    ucrt_stream copy = { .kind = streams[from].kind, .mode = streams[from].mode };
    if (copy.kind == S_FILE) {
        copy.h = ss_vfs_crt_dup(streams[from].h);
        if (!copy.h) return minus_one(E_BADF);
    }
    if (streams[to].kind != S_NONE) close_stream(to);
    streams[to] = copy;
    return 0;
}

void ss_imp__dup(void)
{
    int i = index_of_fd((int32_t)R[1]), to = stream_alloc();
    if (i < 0) R[0] = minus_one(E_BADF);
    else if (to < 0) R[0] = minus_one(E_MFILE);
    else R[0] = dup_fd(i, to) == 0 ? (uint64_t)to : (uint64_t)-1;
}

void ss_imp__dup2(void)
{
    int from = index_of_fd((int32_t)R[1]), to = (int32_t)R[2];
    if (from < 0 || to < 0 || to >= SS_UCRT_STREAMS) R[0] = minus_one(E_BADF);
    else R[0] = from == to ? 0 : dup_fd(from, to);
}

void ss_imp__open_osfhandle(void)
{
    int flags = (int32_t)R[2], i = stream_alloc(), k;
    uint64_t h = ss_vfs_crt_handle(R[1]);
    if (!h) { R[0] = minus_one(E_BADF); return; }
    for (k = 0; k < SS_UCRT_STREAMS; k++) {
        if (streams[k].kind == S_FILE && streams[k].h == h) {
            R[0] = minus_one(E_BADF); /* ownership was already transferred */
            return;
        }
    }
    if (flags & ~(O_APPEND_ | O_BINARY_)) { R[0] = minus_one(E_INVAL); return; }
    if (i < 0) { R[0] = minus_one(E_MFILE); return; }
    streams[i] = (ucrt_stream){ .kind = S_FILE, .h = h, .mode = O_BINARY_ | flags };
    R[0] = (uint64_t)i;
}

void ss_imp__get_osfhandle(void)
{
    int i = index_of_fd((int32_t)R[1]);
    if (i < 0) R[0] = minus_one(E_BADF);
    else if (streams[i].kind != S_FILE) R[0] = minus_one(E_BADF); /* the standard streams have no Win32 handle here */
    else if (!ss_vfs_crt_handle(streams[i].h)) R[0] = minus_one(E_BADF);
    else R[0] = streams[i].h;
}

void ss_imp__chsize_s(void)
{
    int i = index_of_fd((int32_t)R[1]);
    int64_t size = (int64_t)R[2];
    int err;
    if (size < 0) err = E_INVAL;
    else if (i < 0 || streams[i].kind != S_FILE) err = E_BADF;
    else {
        uint32_t werr = ss_vfs_crt_resize(streams[i].h, (uint64_t)size);
        err = werr ? errno_of(werr) : 0;
    }
    if (err) last_errno = err;
    R[0] = (uint64_t)err;
}

void ss_imp__locking(void)
{
    int i = index_of_fd((int32_t)R[1]);
    int32_t mode = (int32_t)R[2], count = (int32_t)R[8];
    uint32_t err;

    if (i < 0 || streams[i].kind != S_FILE) { R[0] = minus_one(E_BADF); return; }
    if (mode < 0 || mode > 4 || count < 0) { R[0] = minus_one(E_INVAL); return; }
    err = ss_vfs_crt_lock(streams[i].h, (uint32_t)count, mode == 0);
    /* A synchronous import cannot let another guest release the conflicting lock here. */
    R[0] = !err ? 0 : minus_one(err == 33 && (mode == 1 || mode == 3) ? E_DEADLK : errno_of(err));
}

/* A refused publish of a file (the volume fails the close) is an I/O error; the descriptor is released all the same. */
void ss_imp__close(void)
{
    int i = index_of_fd((int32_t)R[1]);
    if (i < 0) R[0] = minus_one(E_BADF);
    else R[0] = close_stream(i) ? 0 : minus_one(E_IO);
}

void ss_imp__read(void)
{
    int i = index_of_fd((int32_t)R[1]);
    uint32_t count = (uint32_t)R[8];
    size_t got;

    if (i < 0) {
        last_errno = E_BADF;
        R[0] = (uint64_t)-1;
        return;
    }
    if (count == 0) {
        R[0] = 0;
        return;
    }
    got = get_file_bytes(&streams[i], (void *)ss_addr(R[2], count, 1), count, NULL);
    R[0] = got == (size_t)-1 ? (uint64_t)-1 : got;
}

void ss_imp__write(void)
{
    int i = index_of_fd((int32_t)R[1]);
    uint32_t count = (uint32_t)R[8];
    size_t put;

    if (i < 0 || streams[i].kind == S_STDIN) {
        last_errno = E_BADF;
        R[0] = (uint64_t)-1;
        return;
    }
    if (count == 0) {
        R[0] = 0;
        return;
    }
    put = put_bytes(&streams[i], (const void *)ss_addr(R[2], count, 0), count);
    R[0] = put == (size_t)-1 ? (uint64_t)-1 : put;
}

/* whence: SEEK_SET 0, SEEK_CUR 1, SEEK_END 2. The standard streams cannot seek (ESPIPE). Returns the new position, or -1 with errno set. */
static int64_t seek_index(int i, int64_t off, int32_t whence)
{
    int64_t p;

    if (streams[i].kind != S_FILE) {
        last_errno = E_SPIPE;
        return -1;
    }
    if (whence < 0 || whence > 2) {
        last_errno = E_INVAL;
        return -1;
    }
    /* A byte that ungetc pushed back is before the file pointer, so a relative seek counts from one byte back (as ftell does); a successful seek drops the byte. */
    if (whence == 1 && streams[i].pushback && off != INT64_MIN) off--;
    p = ss_vfs_crt_seek(streams[i].h, off, whence);
    if (p < 0) {
        last_errno = E_INVAL;
        return -1;
    }
    streams[i].pushback = 0;
    return p;
}

static void seek_fd(int64_t off, int32_t whence)
{
    int i = index_of_fd((int32_t)R[1]);
    int64_t p;

    if (i < 0) {
        last_errno = E_BADF;
        R[0] = (uint64_t)-1;
        return;
    }
    p = seek_index(i, off, whence);
    R[0] = p < 0 ? (uint64_t)-1 : (uint64_t)p;
}

void ss_imp__lseek(void)
{
    seek_fd((int32_t)R[2], (int32_t)R[8]);
}

void ss_imp__lseeki64(void)
{
    seek_fd((int64_t)R[2], (int32_t)R[8]);
}

static int flush_stream(int i)
{
    return streams[i].kind != S_FILE || ss_vfs_crt_flush(streams[i].h);
}

void ss_imp__commit(void)
{
    int i = index_of_fd((int32_t)R[1]);

    R[0] = i >= 0 && flush_stream(i) ? 0 : minus_one(E_BADF);
}

/* The runtime has no console device, so no stream is a terminal. */
void ss_imp__isatty(void)
{
    if (index_of_fd((int32_t)R[1]) < 0) last_errno = E_BADF;
    R[0] = 0;
}

/* _umask (api-ms-win-crt-filesystem-l1-1-0.dll): the previous mask, which is kept. The mask has no effect on the volume (it has no permission bits, and _open
 * ignores pmode). Only _S_IREAD and _S_IWRITE are valid: any other bit is EINVAL (-1). */
void ss_imp__umask(void)
{
    int32_t pmode = (int32_t)R[1];

    if (pmode & ~(S_IREAD_ | S_IWRITE_)) {
        last_errno = E_INVAL;
        R[0] = (uint64_t)-1;
        return;
    }
    R[0] = (uint64_t)umask_mode;
    umask_mode = pmode;
}

/* The time_t (seconds since 1970) of a FILETIME tick count; 0 for a time before 1970. */
static uint64_t time_of(uint64_t ft)
{
    return ft > FILETIME_UNIX_EPOCH ? (ft - FILETIME_UNIX_EPOCH) / 10000000u : 0;
}

/* _wstat64i32(path, buffer) (api-ms-win-crt-filesystem-l1-1-0.dll): fills struct _stat64i32 and returns 0, or returns -1 with the errno. The fields are placed as
 * MSVC's natural layout of sys/stat.h (48 bytes: st_dev 0, st_ino 4, st_mode 6, st_nlink 8, st_uid 10, st_gid 12, st_rdev 16, st_size 20 (32 bits), and the three
 * __time64_t times at 24, 32, 40). That layout is not checked against the SDK header here. The volume has no file index, owner or device (those are 0), one link,
 * and the mode is S_IREAD, plus S_IWRITE unless the file is read-only, plus S_IFDIR with S_IEXEC or S_IFREG. */
void ss_imp__wstat64i32(void)
{
    static const char api[] = "_wstat64i32";
    size_t n;
    uint16_t *w = guest_wide(api, R[1], &n);
    uint32_t attrs = 0, err;
    uint64_t ct = 0, at = 0, wt = 0, size = 0, buf = R[2], mode;

    err = ss_vfs_path_stat(api, w, n, &attrs, &ct, &at, &wt, &size);
    free(w);
    if (err) {
        last_errno = errno_of(err);
        R[0] = (uint64_t)-1;
        return;
    }
    mode = S_IREAD_;
    if (!(attrs & FILE_ATTRIBUTE_READONLY_)) mode |= S_IWRITE_;
    mode |= (attrs & FILE_ATTRIBUTE_DIRECTORY_) ? (S_IFDIR_ | S_IEXEC_) : S_IFREG_;
    ss_st(buf + 0, 4, 0);
    ss_st(buf + 4, 2, 0);
    ss_st(buf + 6, 2, mode);
    ss_st(buf + 8, 2, 1);
    ss_st(buf + 10, 2, 0);
    ss_st(buf + 12, 2, 0);
    ss_st(buf + 16, 4, 0);
    ss_st(buf + 20, 4, size);
    ss_st(buf + 24, 8, time_of(at));
    ss_st(buf + 32, 8, time_of(wt));
    ss_st(buf + 40, 8, time_of(ct));
    R[0] = 0;
}

void ss_imp__setmode(void)
{
    int i = index_of_fd((int32_t)R[1]);
    int32_t mode = (int32_t)R[2];
    int old;

    if (i < 0) {
        last_errno = E_BADF;
        R[0] = (uint64_t)-1;
        return;
    }
    if (mode != O_TEXT_ && mode != O_BINARY_) {
        last_errno = E_INVAL;
        R[0] = (uint64_t)-1;
        return;
    }
    if (mode == O_TEXT_) ss_stop("_setmode", "the text mode is not implemented: the CRLF translation (the standard streams and the files are binary)");
    old = streams[i].mode & (O_TEXT_ | O_BINARY_);
    streams[i].mode = (streams[i].mode & ~(O_TEXT_ | O_BINARY_)) | mode;
    R[0] = (uint64_t)old;
}

/* _kbhit (api-ms-win-crt-stdio-l1-1-0.dll): stdin is at its end and there is no console input, so no key is waiting and the answer is 0. */
void ss_imp__kbhit(void)
{
    R[0] = 0;
}

void ss_imp_fclose(void)
{
    int i = index_of_file(R[1]);
    if (i < 0) R[0] = minus_one(E_BADF);
    else R[0] = close_stream(i) ? 0 : minus_one(E_IO);
}

void ss_imp_fflush(void)
{
    int i;
    R[0] = 0;
    if (R[1]) {
        i = index_of_file(R[1]);
        if (i < 0 || !flush_stream(i)) R[0] = minus_one(E_BADF);
    } else {
        for (i = 0; i < SS_UCRT_STREAMS; i++)
            if (streams[i].kind != S_NONE && !flush_stream(i)) R[0] = minus_one(E_BADF);
    }
}

void ss_imp_feof(void)
{
    int i = index_of_file(R[1]);

    R[0] = i >= 0 ? (uint64_t)streams[i].eof : 0;
}

void ss_imp_ferror(void)
{
    int i = index_of_file(R[1]);

    R[0] = i >= 0 ? (uint64_t)streams[i].err : 0;
}

void ss_imp_clearerr(void)
{
    int i = index_of_file(R[1]);

    if (i >= 0) {
        streams[i].eof = 0;
        streams[i].err = 0;
    }
}

/* Reads n bytes into the guest at dst, keeping EOF distinct from a partial or complete I/O failure. */
static size_t read_into(ucrt_stream *s, uint64_t dst, uint64_t n)
{
    size_t got;
    int partial_error = 0;

    got = get_file_bytes(s, (void *)ss_addr(dst, (unsigned)n, 1), (size_t)n, &partial_error);
    if (got == (size_t)-1) {
        s->err = 1;
        return 0;
    }
    if (got < n && !partial_error) s->eof = 1;
    return got;
}

void ss_imp_fread(void)
{
    int i = index_of_file(R[9]);
    uint64_t size = R[2], count = R[8], total;
    size_t got;

    R[0] = 0;
    if (i < 0) {
        last_errno = E_BADF;
        return;
    }
    if (size == 0 || count == 0 || !total_of(size, count, &total)) return;
    got = read_into(&streams[i], R[1], total);
    R[0] = got / size;
}

void ss_imp_fwrite(void)
{
    int i = index_of_file(R[9]);
    uint64_t size = R[2], count = R[8], total;
    size_t put;

    R[0] = 0;
    if (i < 0) {
        last_errno = E_BADF;
        return;
    }
    if (size == 0 || count == 0 || !total_of(size, count, &total)) return;
    put = put_bytes(&streams[i], (const void *)ss_addr(R[1], (unsigned)total, 0), (size_t)total);
    if (put != total) {
        streams[i].err = 1;
        if (put == (size_t)-1) return;
    }
    R[0] = put / size;
}

void ss_imp_fputs(void)
{
    int i = index_of_file(R[2]);
    size_t n;
    char *s;

    if (i < 0) {
        last_errno = E_BADF;
        R[0] = (uint64_t)-1;
        return;
    }
    s = guest_narrow("fputs", R[1], SIZE_MAX, &n);
    R[0] = write_all(i, s, n) ? 0 : (uint64_t)-1;
    free(s);
}

void ss_imp_fputc(void)
{
    int i = index_of_file(R[2]);
    unsigned char c = (unsigned char)R[1];

    if (i < 0) {
        last_errno = E_BADF;
        R[0] = (uint64_t)-1;
        return;
    }
    R[0] = write_all(i, &c, 1) ? c : (uint64_t)-1;
}

/* puts writes the string and a newline to stdout (the engine's stderr). */
void ss_imp_puts(void)
{
    size_t n;
    char *s = guest_narrow("puts", R[1], SIZE_MAX, &n);
    int ok = write_all(1, s, n) && write_all(1, "\n", 1);

    free(s);
    R[0] = ok ? 0 : (uint64_t)-1;
}

/* At most n - 1 bytes, up to and including a newline, then a NUL. NULL when nothing could be read (the end of the stream, or an error) for n > 1. */
void ss_imp_fgets(void)
{
    int i = index_of_file(R[8]);
    int32_t n = (int32_t)R[2];
    uint8_t *p;
    int k = 0;

    R[0] = 0;
    if (i < 0) {
        last_errno = E_BADF;
        return;
    }
    if (n <= 0) return;
    p = (uint8_t *)ss_addr(R[1], (unsigned)n, 1);
    while (k < n - 1) {
        uint8_t c;
        size_t got = get_file_bytes(&streams[i], &c, 1, NULL);

        if (got == (size_t)-1) {
            streams[i].err = 1;
            break;
        }
        if (got == 0) {
            streams[i].eof = 1;
            break;
        }
        p[k++] = c;
        if (c == '\n') break;
    }
    if (k == 0 && n > 1) return;
    p[k] = 0;
    R[0] = R[1];
}

void ss_imp_getc(void)
{
    int i = index_of_file(R[1]);
    uint8_t c;
    size_t got;

    if (i < 0) {
        last_errno = E_BADF;
        R[0] = (uint64_t)-1;
        return;
    }
    got = get_file_bytes(&streams[i], &c, 1, NULL);
    if (got == (size_t)-1) {
        streams[i].err = 1;
        R[0] = (uint64_t)-1;
        return;
    }
    if (got == 0) {
        streams[i].eof = 1;
        R[0] = (uint64_t)-1;
        return;
    }
    R[0] = c;
}

void ss_imp_ungetc(void)
{
    int i = index_of_file(R[2]);
    int32_t c = (int32_t)R[1];

    R[0] = (uint64_t)-1;
    if (i < 0) { last_errno = E_BADF; return; }
    if (c == -1 || streams[i].pushback) return;
    if (streams[i].kind != S_STDIN) {
        uint32_t err;
        if (streams[i].kind != S_FILE || ss_vfs_crt_read(streams[i].h, NULL, 0, &err) == (size_t)-1) {
            last_errno = E_BADF;
            return;
        }
    }
    streams[i].pushback = (unsigned char)c + 1u;
    streams[i].eof = 0;
    R[0] = (unsigned char)c;
}

void ss_imp_rewind(void)
{
    int i = index_of_file(R[1]);

    if (i < 0) {
        last_errno = E_BADF;
        return;
    }
    if (streams[i].kind == S_FILE) ss_vfs_crt_seek(streams[i].h, 0, 0);
    streams[i].pushback = 0;
    streams[i].eof = 0;
    streams[i].err = 0;
}

void ss_imp_ftell(void)
{
    int i = index_of_file(R[1]);
    int64_t p;

    if (i < 0) {
        last_errno = E_BADF;
        R[0] = (uint64_t)-1;
        return;
    }
    if (streams[i].kind != S_FILE) {
        last_errno = E_SPIPE;
        R[0] = (uint64_t)-1;
        return;
    }
    p = ss_vfs_crt_seek(streams[i].h, 0, 1);
    if (p > 0 && streams[i].pushback) p--;
    R[0] = (uint64_t)p;
}

/* _errno (Issue #2915): the address of this layer's errno, so the guest reads and writes the value the other answers set. One thread, so one errno. */
void ss_imp__errno(void)
{
    R[0] = (uint64_t)(uintptr_t)&last_errno;
}

/* fseek(FILE *rcx, long offset rdx, int whence r8) and _fseeki64 (the offset is 64 bits): 0 on success, -1 on failure. A successful seek clears the end-of-file flag. */
static void fseek_stream(int64_t off, int32_t whence)
{
    int i = index_of_file(R[1]);
    int64_t p;

    if (i < 0) {
        last_errno = E_BADF;
        R[0] = (uint64_t)-1;
        return;
    }
    p = seek_index(i, off, whence);
    if (p < 0) {
        R[0] = (uint64_t)-1;
        return;
    }
    streams[i].eof = 0;
    R[0] = 0;
}

void ss_imp_fseek(void)
{
    fseek_stream((int32_t)R[2], (int32_t)R[8]);
}

void ss_imp__fseeki64(void)
{
    fseek_stream((int64_t)R[2], (int32_t)R[8]);
}

/* _ftelli64 is ftell with a 64-bit result, which ss_imp_ftell already gives. */
void ss_imp__ftelli64(void)
{
    ss_imp_ftell();
}

/* A narrow name or mode as a wide string (the ASCII units only): a byte of 0x80 or over has no code page here, so it stops the run (see the header). */
static uint16_t *narrow_to_wide(const char *api, const char *s, size_t n)
{
    uint16_t *w = malloc((n + 1u) * sizeof *w);
    size_t i;

    if (!w) ss_stop(api, "out of memory");
    for (i = 0; i < n; i++) {
        if ((uint8_t)s[i] >= 0x80) ss_stop(api, "a narrow name or mode with a byte of 0x80 or over is not modelled (no code page)");
        w[i] = (uint16_t)(uint8_t)s[i];
    }
    w[n] = 0;
    return w;
}

/* fopen(const char *name rcx, const char *mode rdx): the narrow form of _wfopen. The same access rules and the same stream table. */
void ss_imp_fopen(void)
{
    static const char api[] = "fopen";
    size_t nl, ml;
    char *name = guest_narrow(api, R[1], PATH_MAX_UNITS, &nl);
    char *mode = guest_narrow(api, R[2], 16u, &ml);
    uint16_t *wn = narrow_to_wide(api, name, nl);
    uint16_t *wm = narrow_to_wide(api, mode, ml);
    unsigned rd, wr, app, disp;
    int i = -1;

    if (!fopen_access(wm, &rd, &wr, &app, &disp)) last_errno = E_INVAL;
    else i = open_file(wn, nl, rd, wr, app, disp, O_BINARY_);
    free(name);
    free(mode);
    free(wn);
    free(wm);
    R[0] = i < 0 ? 0 : file_token(i);
}

/* setvbuf answers 0 and keeps no buffer: the writes reach the volume (or the engine's stderr) at once. */
void ss_imp_setvbuf(void)
{
    int i = index_of_file(R[1]);

    if (i < 0) {
        last_errno = E_BADF;
        R[0] = (uint64_t)-1;
        return;
    }
    R[0] = 0;
}

/* Win64 va_list points to eight-byte guest slots. Never pass it (or the guest format) to a host variadic function. */
enum { PRINT_LEGACY_NUL = 1, PRINT_SNPRINTF = 2, PRINT_LEGACY_WIDE = 4 };

typedef struct {
    uint8_t *bytes;
    size_t len, cap, limit;
    unsigned unit;
    int error;
} print_buffer;

static size_t print_reserve(print_buffer *b, size_t count)
{
    size_t n, need, cap;
    uint8_t *p;
    if (b->error) return 0;
    if (count > (size_t)INT_MAX - b->len) { b->error = E_RANGE; return 0; }
    if (b->len >= b->limit) return 0;
    n = count < b->limit - b->len ? count : b->limit - b->len;
    need = b->len + n;
    if (need > b->cap) {
        cap = b->cap * 2 + 64;
        if (cap < need) cap = need;
        if (cap > b->limit) cap = b->limit;
        p = realloc(b->bytes, cap * b->unit);
        if (!p) { b->error = E_NOMEM; return 0; }
        b->bytes = p;
        b->cap = cap;
    }
    return n;
}

static unsigned print_get(uint64_t p, size_t i, unsigned unit)
{
    return (unsigned)ss_ld(p + (uint64_t)i * unit, unit);
}

static void print_put(print_buffer *b, uint64_t src, size_t n, unsigned unit, unsigned fill)
{
    size_t i, keep = print_reserve(b, n);
    for (i = 0; i < keep; i++) {
        unsigned c = src ? print_get(src, i, unit) : fill;
        size_t at = (b->len + i) * b->unit;
        b->bytes[at] = (uint8_t)c;
        if (b->unit == 2) b->bytes[at + 1] = (uint8_t)(c >> 8);
    }
    b->len += n;
}

static uint64_t print_arg(uint64_t *args)
{
    uint64_t val = ss_ld(*args, 8);
    *args += 8;
    return val;
}

static int print_decimal(uint64_t *fmt, unsigned unit)
{
    int value = 0;
    unsigned c = print_get(*fmt, 0, unit);
    while (c >= '0' && c <= '9') {
        int digit = (int)(c - '0');
        if (value > (INT_MAX - digit) / 10) return -1;
        value = value * 10 + digit;
        *fmt += unit;
        c = print_get(*fmt, 0, unit);
    }
    return value;
}

/* Only numbers enter host snprintf, with a locally built directive and a correctly typed value. */
static void print_number(print_buffer *b, const char *spec, int width, int precision, unsigned type, uint64_t val)
{
    char local[128], *text = local;
    size_t keep, i;
    int n;
    double fp;
    memcpy(&fp, &val, sizeof fp);
    if (type == 'd') n = snprintf(local, sizeof local, spec, width, precision, (long long)(int64_t)val);
    else if (type == 'u') n = snprintf(local, sizeof local, spec, width, precision, (unsigned long long)val);
    else n = snprintf(local, sizeof local, spec, width, precision, fp);
    if (n < 0) { b->error = E_RANGE; return; }
    keep = print_reserve(b, (size_t)n);
    if (keep >= sizeof local) {
        text = malloc(keep + 1);
        if (!text) { b->error = E_NOMEM; return; }
        if (type == 'd') snprintf(text, keep + 1, spec, width, precision, (long long)(int64_t)val);
        else if (type == 'u') snprintf(text, keep + 1, spec, width, precision, (unsigned long long)val);
        else snprintf(text, keep + 1, spec, width, precision, fp);
    }
    for (i = 0; i < keep; i++) {
        size_t at = (b->len + i) * b->unit;
        b->bytes[at] = (uint8_t)text[i];
        if (b->unit == 2) b->bytes[at + 1] = 0;
    }
    if (text != local) free(text);
    b->len += (size_t)n;
}

static void print_string(print_buffer *b, uint64_t val, unsigned unit, int character, int width, int precision, int left)
{
    static const char null_string[] = "(null)";
    size_t n, pad, max = precision >= 0 ? (size_t)precision : (size_t)INT_MAX;
    unsigned ch = unit == 2 ? (uint16_t)val : (uint8_t)val;

    if (character) {
        n = 1;
        if (unit != b->unit && ch >= 128) { b->error = E_ILSEQ; return; }
    } else if (!val) n = max < sizeof null_string - 1 ? max : sizeof null_string - 1;
    else {
        for (n = 0; n < max; n++) {
            unsigned c = print_get(val, n, unit);
            if (!c) break;
            /* Cross-width conversions use the default C locale, not the host's multibyte locale. */
            if (unit != b->unit && c >= 128) { b->error = E_ILSEQ; return; }
        }
    }
    pad = (size_t)width > n ? (size_t)width - n : 0;
    if (!left) print_put(b, 0, pad, 1, ' ');
    if (character) print_put(b, 0, 1, 1, ch);
    else if (val) print_put(b, val, n, unit, 0);
    else {
        size_t i;
        for (i = 0; i < n; i++) print_put(b, 0, 1, 1, (unsigned char)null_string[i]);
    }
    if (left) print_put(b, 0, pad, 1, ' ');
}

static void guest_printf(print_buffer *b, uint64_t opts, uint64_t fmt, uint64_t args)
{
    unsigned u = b->unit, c;
    if (!fmt) { b->error = E_INVAL; return; }
    while (!b->error && (c = print_get(fmt, 0, u))) {
        char spec[20] = "%";
        size_t at = 1;
        int left = 0, width = 0, precision = -1, length = 0;
        uint64_t val;

        fmt += u;
        if (c != '%') { print_put(b, 0, 1, 1, c); continue; }
        c = print_get(fmt, 0, u);
        if (c == '%') { fmt += u; print_put(b, 0, 1, 1, '%'); continue; }
        while (c && c < 128 && strchr("-+ #0", (int)c)) {
            if (!strchr(spec, (int)c)) spec[at++] = (char)c;
            if (c == '-') left = 1;
            fmt += u;
            c = print_get(fmt, 0, u);
        }
        if (c == '*') {
            width = (int32_t)print_arg(&args);
            fmt += u;
            if (width == INT_MIN) { b->error = E_RANGE; break; }
            if (width < 0) {
                if (!left) spec[at++] = '-';
                left = 1;
                width = -width;
            }
        } else if ((width = print_decimal(&fmt, u)) < 0) { b->error = E_RANGE; break; }
        if (print_get(fmt, 0, u) == '.') {
            fmt += u;
            if (print_get(fmt, 0, u) == '*') { precision = (int32_t)print_arg(&args); fmt += u; }
            else if ((precision = print_decimal(&fmt, u)) < 0) { b->error = E_RANGE; break; }
        }
        c = print_get(fmt, 0, u);
        if (c && c < 128 && strchr("hlLjztwI", (int)c)) {
            length = (int)c;
            fmt += u;
            c = print_get(fmt, 0, u);
            if ((length == 'l' || length == 'h') && c == (unsigned)length) {
                length = c == 'l' ? 'q' : 'b';
                fmt += u;
            } else if (length == 'I' && (c == '3' || c == '6')) {
                unsigned next = print_get(fmt, 1, u);
                if ((c == '3' && next == '2') || (c == '6' && next == '4')) {
                    length = c == '3' ? 0 : 'q';
                    fmt += 2 * u;
                }
            }
            c = print_get(fmt, 0, u);
        }
        fmt += u;
        if (!c || c >= 128 || !strchr("sScCdiuoxXpAaEeFfGg", (int)c) || !args) {
            b->error = E_INVAL; /* includes %n, disabled by the UCRT by default */
            break;
        }
        val = print_arg(&args);
        if (c == 's' || c == 'S' || c == 'c' || c == 'C') {
            unsigned unit = (c == 'S' || c == 'C') ? 2u : 1u;
            if (u == 2 && (opts & PRINT_LEGACY_WIDE)) unit = 3 - unit;
            if (length == 'w' || length == 'l') unit = 2;
            else if (length == 'h') unit = 1;
            print_string(b, val, unit, c == 'c' || c == 'C', width, precision, left);
            continue;
        }
        memcpy(spec + at, "*.*", 3);
        at += 3;
        if (strchr("diuoxXp", (int)c)) {
            int sign = c == 'd' || c == 'i';
            if (c == 'p') { c = 'X'; precision = 16; }
            else if (length == 'h') val = sign ? (uint64_t)(int64_t)(int16_t)val : (uint16_t)val;
            else if (length == 'b') val = sign ? (uint64_t)(int64_t)(int8_t)val : (uint8_t)val;
            else if (!length || length == 'l') val = sign ? (uint64_t)(int64_t)(int32_t)val : (uint32_t)val;
            spec[at++] = 'l';
            spec[at++] = 'l';
            spec[at] = (char)c;
            print_number(b, spec, width, precision, sign ? 'd' : 'u', val);
        } else {
            spec[at] = (char)c;
            print_number(b, spec, width, precision, 'f', val);
        }
    }
}

void ss_imp___stdio_common_vfprintf(void)
{
    print_buffer b = { .limit = INT_MAX, .unit = 1 };
    int i = index_of_file(R[2]);

    if (i < 0) { R[0] = minus_one(E_BADF); return; }
    if (R[9]) b.error = E_INVAL; /* only the default locale is installed */
    guest_printf(&b, R[1], R[8], ss_arg(5));
    if (b.error) R[0] = minus_one(b.error);
    else if (b.len && !write_all(i, b.bytes, b.len)) R[0] = (uint64_t)-1;
    else R[0] = b.len;
    free(b.bytes);
}

static void print_to_guest(unsigned unit, int secure)
{
    uint64_t opts = R[1], dst = R[2], count = R[8];
    int legacy = !secure && (opts & PRINT_LEGACY_NUL) && !(opts & PRINT_SNPRINTF);
    print_buffer b = { .unit = unit };
    size_t keep;

    if ((!dst && count) || (secure && (!dst || !count))) { R[0] = minus_one(E_INVAL); return; }
    if (count > (uint64_t)INT_MAX) count = INT_MAX;
    b.limit = (size_t)(count && !legacy ? count - 1 : count);
    if (ss_arg(5)) b.error = E_INVAL;
    guest_printf(&b, opts, R[9], ss_arg(6));
    if (secure && !b.error && b.len >= count) b.error = E_RANGE;
    keep = b.len < b.limit ? b.len : b.limit;
    if (b.error) keep = 0;
    if (keep) memcpy((void *)ss_addr(dst, (unsigned)(keep * unit), 1), b.bytes, keep * unit);
    if (count > keep) ss_st(dst + keep * unit, unit, 0);
    if (b.error) R[0] = minus_one(b.error);
    else if (dst && (legacy ? b.len > count : !(opts & PRINT_SNPRINTF) && b.len >= count)) R[0] = (uint64_t)-1;
    else R[0] = b.len;
    free(b.bytes);
}

void ss_imp___stdio_common_vsprintf(void) { print_to_guest(1, 0); }
void ss_imp___stdio_common_vsprintf_s(void) { print_to_guest(1, 1); }
void ss_imp___stdio_common_vswprintf(void) { print_to_guest(2, 0); }

/* ---- the scanf engine (__stdio_common_vsscanf, Issue #3123) ----
 * The input is the narrow text at R[2], of R[8] bytes or up to its NUL (SIZE_MAX), and the format is narrow. A non-NULL locale is EINVAL, as in print_to_guest.
 * The conversions are %d %i %u %o %x %X %p (the integers), %e %E %f %g %G %a %A (the decimal and hexadecimal floats), %s %c %[ (and %ls %lc %S %C as wide
 * units), %n and %%. A * suppresses the store, a field width limits the input, and the length modifiers hh h l ll j z t I I32 I64 L give the size (the long
 * of the x64 Windows ABI is 32 bits). The _s variants (the SECURECRT option) take the buffer size after each string and character pointer; a text that
 * does not fit its buffer is the invalid parameter handler, which is not modelled, so the run stops by name. */
#define SCAN_SECURECRT 0x4u /* _CRT_INTERNAL_SCANF_SECURECRT */
#define SCAN_FLOAT_MAX 256u

enum { SCAN_OK, SCAN_MATCH, SCAN_INPUT };

typedef struct {
    uint64_t text;  /* the guest input */
    size_t pos;     /* the bytes read */
    size_t limit;   /* SIZE_MAX: the input ends at its NUL only */
    size_t left;    /* the characters the current field can still take */
} scan_text;

/* A %s field takes the characters that are not spaces (set NULL); a %[ field takes the members of its set, or the others when negate is 1. */
typedef struct {
    const unsigned char *set;
    int negate;
} scan_class;

static void scan_stop_fit(void)
{
    ss_stop("__stdio_common_vsscanf", "a secure conversion whose text does not fit its buffer (the invalid parameter handler) is not modelled: the run stops here");
}

static int scan_space(int c)
{
    return c == ' ' || (c >= '\t' && c <= '\r');
}

/* The byte ahead of the input by ahead bytes, or -1 at the end of the text or of the field. */
static int scan_peek(const scan_text *t, size_t ahead)
{
    unsigned c;
    if (ahead >= t->left || t->pos + ahead >= t->limit) return -1;
    c = (unsigned)ss_ld(t->text + t->pos + ahead, 1);
    return c ? (int)c : -1;
}

static void scan_take(scan_text *t)
{
    t->pos++;
    t->left--;
}

static void scan_skip_space(scan_text *t)
{
    size_t left = t->left;

    t->left = SIZE_MAX;
    while (scan_space(scan_peek(t, 0))) scan_take(t);
    t->left = left;
}

static int scan_digit(int c, int base)
{
    int d = -1;

    if (c >= '0' && c <= '9') d = c - '0';
    else if (c >= 'a' && c <= 'f') d = c - 'a' + 10;
    else if (c >= 'A' && c <= 'F') d = c - 'A' + 10;
    return d < base ? d : -1;
}

/* base 0 (%i) takes the base of the prefix: 0x is hexadecimal, 0 is octal. A 0x that is not followed by a hexadecimal digit is the 0 alone. */
static int scan_integer(scan_text *t, unsigned conv, uint64_t *val)
{
    int c = scan_peek(t, 0), neg = 0, base = 10;
    uint64_t v = 0;
    size_t digits = 0;

    if (c < 0) return SCAN_INPUT;
    if (c == '+' || c == '-') {
        neg = c == '-';
        scan_take(t);
        c = scan_peek(t, 0);
    }
    if (conv == 'o') base = 8;
    else if (conv == 'x' || conv == 'X' || conv == 'p') base = 16;
    else if (conv == 'i') base = 0;
    if ((base == 16 || base == 0) && c == '0' && (scan_peek(t, 1) == 'x' || scan_peek(t, 1) == 'X') && scan_digit(scan_peek(t, 2), 16) >= 0) {
        scan_take(t);
        scan_take(t);
        base = 16;
        c = scan_peek(t, 0);
    }
    if (base == 0) base = c == '0' ? 8 : 10;
    while (scan_digit(c, base) >= 0) {
        v = v * (uint64_t)base + (uint64_t)scan_digit(c, base);
        digits++;
        scan_take(t);
        c = scan_peek(t, 0);
    }
    if (!digits) return SCAN_MATCH;
    *val = neg ? 0 - v : v;
    return SCAN_OK;
}

static void scan_put(scan_text *t, char *buf, size_t *n)
{
    if (*n + 1 >= SCAN_FLOAT_MAX) ss_stop("__stdio_common_vsscanf", "a floating-point field of 255 characters or more is not modelled: the run stops here");
    buf[(*n)++] = (char)scan_peek(t, 0);
    scan_take(t);
}

/* The longest prefix that is a decimal or hexadecimal floating-point number (sign, digits, point, exponent), copied to buf with its NUL. */
static int scan_float_text(scan_text *t, char *buf)
{
    size_t n = 0, digits = 0, k;
    int c = scan_peek(t, 0), hex = 0, e = 'e', upper = 'E', sign;

    if (c < 0) return SCAN_INPUT;
    if (c == '+' || c == '-') {
        scan_put(t, buf, &n);
        c = scan_peek(t, 0);
    }
    if (c == '0' && (scan_peek(t, 1) == 'x' || scan_peek(t, 1) == 'X') && (scan_digit(scan_peek(t, 2), 16) >= 0 || scan_peek(t, 2) == '.')) {
        scan_put(t, buf, &n);
        scan_put(t, buf, &n);
        hex = 1;
        e = 'p';
        upper = 'P';
        c = scan_peek(t, 0);
    }
    while (scan_digit(c, hex ? 16 : 10) >= 0) {
        scan_put(t, buf, &n);
        digits++;
        c = scan_peek(t, 0);
    }
    if (c == '.') {
        scan_put(t, buf, &n);
        c = scan_peek(t, 0);
        while (scan_digit(c, hex ? 16 : 10) >= 0) {
            scan_put(t, buf, &n);
            digits++;
            c = scan_peek(t, 0);
        }
    }
    if (!digits) return SCAN_MATCH;
    if (c == e || c == upper) {
        sign = scan_peek(t, 1);
        k = sign == '+' || sign == '-' ? 2 : 1;
        if (scan_digit(scan_peek(t, k), 10) >= 0) {
            scan_put(t, buf, &n);
            if (k == 2) scan_put(t, buf, &n);
            while (scan_digit(scan_peek(t, 0), 10) >= 0) scan_put(t, buf, &n);
        }
    }
    buf[n] = 0;
    return SCAN_OK;
}

static size_t scan_field(const scan_text *t, const scan_class *k)
{
    size_t n = 0;

    for (;;) {
        int c = scan_peek(t, n);
        int in = c >= 0 && (k->set ? (k->set[c] != 0) != k->negate : !scan_space(c));

        if (!in) return n;
        n++;
    }
}

static int scan_string(scan_text *t, const scan_class *k, int store, uint64_t dst, unsigned unit, int secure, uint64_t bufsize)
{
    size_t n = scan_field(t, k), i;

    if (!n) return scan_peek(t, 0) < 0 ? SCAN_INPUT : SCAN_MATCH;
    if (store && secure && (uint64_t)n + 1 > bufsize) scan_stop_fit();
    for (i = 0; store && i < n; i++) ss_st(dst + i * unit, unit, (uint64_t)scan_peek(t, i));
    if (store) ss_st(dst + n * unit, unit, 0);
    t->pos += n;
    t->left -= n;
    return SCAN_OK;
}

static int scan_chars(scan_text *t, size_t n, int store, uint64_t dst, unsigned unit, int secure, uint64_t bufsize)
{
    size_t i;

    if (store && secure && bufsize < n) scan_stop_fit();
    for (i = 0; i < n; i++) {
        if (scan_peek(t, i) < 0) return SCAN_INPUT;
    }
    for (i = 0; store && i < n; i++) ss_st(dst + i * unit, unit, (uint64_t)scan_peek(t, i));
    t->pos += n;
    t->left -= n;
    return SCAN_OK;
}

/* The set of a %[ directive, from the format at *fp (after the [): a ] first is a member, a - between two members is a range, and the ] that ends it. */
static void scan_set(uint64_t *fp, unsigned char set[256], scan_class *k)
{
    int prev = -1;
    unsigned c;

    memset(set, 0, 256);
    k->set = set;
    k->negate = 0;
    if (ss_ld(*fp, 1) == '^') {
        k->negate = 1;
        (*fp)++;
    }
    if (ss_ld(*fp, 1) == ']') {
        set[']'] = 1;
        prev = ']';
        (*fp)++;
    }
    for (;;) {
        c = (unsigned)ss_ld(*fp, 1);
        if (!c) return;
        (*fp)++;
        if (c == ']') return;
        if (c == '-' && prev >= 0 && ss_ld(*fp, 1) != ']' && ss_ld(*fp, 1) != 0) {
            unsigned hi = (unsigned)ss_ld(*fp, 1), lo;

            (*fp)++;
            for (lo = (unsigned)prev; lo <= hi; lo++) set[lo] = 1;
            prev = -1;
            continue;
        }
        set[c] = 1;
        prev = (int)c;
    }
}

/* The directives of the format, in order. EOF when the input ends before the first conversion completes, else the count of the stores so far. */
static int scan_run(scan_text *t, unsigned opts, uint64_t fp, uint64_t args)
{
    int assigned = 0, completed = 0;

    for (;;) {
        unsigned c = (unsigned)ss_ld(fp, 1), conv, size = 4;
        size_t width = 0, n = 0;
        int suppress = 0, lflag = 0, wide, secure = (opts & SCAN_SECURECRT) != 0, status;
        uint64_t dst = 0, bufsize = 0, val = 0;
        unsigned char set[256];
        scan_class k = { NULL, 0 };

        t->left = SIZE_MAX;
        if (!c) return assigned;
        if (scan_space((int)c)) {
            scan_skip_space(t);
            fp++;
            continue;
        }
        if (c != '%') {
            if (scan_peek(t, 0) < 0) return completed ? assigned : -1;
            if (scan_peek(t, 0) != (int)c) return assigned;
            scan_take(t);
            fp++;
            continue;
        }
        fp++;
        if (ss_ld(fp, 1) == '%') {
            scan_skip_space(t);
            if (scan_peek(t, 0) < 0) return completed ? assigned : -1;
            if (scan_peek(t, 0) != '%') return assigned;
            scan_take(t);
            fp++;
            continue;
        }
        if (ss_ld(fp, 1) == '*') {
            suppress = 1;
            fp++;
        }
        for (c = (unsigned)ss_ld(fp, 1); c >= '0' && c <= '9'; c = (unsigned)ss_ld(fp, 1)) {
            width = width > (SIZE_MAX - (c - '0')) / 10 ? SIZE_MAX : width * 10 + (c - '0');
            fp++;
        }
        switch (ss_ld(fp, 1)) {
        case 'h':
            fp++;
            size = 2;
            if (ss_ld(fp, 1) == 'h') {
                fp++;
                size = 1;
            }
            break;
        case 'l':
            fp++;
            lflag = 1;
            if (ss_ld(fp, 1) == 'l') {
                fp++;
                lflag = 0;
                size = 8;
            }
            break;
        case 'L':
        case 'j':
        case 'z':
        case 'Z':
        case 't':
            size = 8;
            fp++;
            break;
        case 'I':
            fp++;
            size = 8;
            if (ss_ld(fp, 1) == '3' && ss_ld(fp + 1, 1) == '2') {
                fp += 2;
                size = 4;
            } else if (ss_ld(fp, 1) == '6' && ss_ld(fp + 1, 1) == '4') {
                fp += 2;
            }
            break;
        default:
            break;
        }
        conv = (unsigned)ss_ld(fp, 1);
        if (!conv) return assigned;
        fp++;
        switch (conv) {
        case 'n':
            if (!suppress) ss_st(print_arg(&args), size, (uint64_t)t->pos);
            completed++;
            continue;
        case 'd': case 'i': case 'u': case 'o': case 'x': case 'X': case 'p':
        case 'e': case 'E': case 'f': case 'g': case 'G': case 'a': case 'A':
        case 's': case 'S': case 'c': case 'C': case '[':
            break;
        default:
            ss_stop("__stdio_common_vsscanf", "an unknown scanf conversion (the invalid parameter handler) is not modelled: the run stops here");
        }
        if (conv == 'p') size = 8;
        wide = conv == 'S' || conv == 'C' || (lflag && (conv == 's' || conv == 'c' || conv == '['));
        if (!suppress) dst = print_arg(&args);
        if (secure && !suppress && (conv == 's' || conv == 'S' || conv == 'c' || conv == 'C' || conv == '[')) bufsize = print_arg(&args);
        if (conv == '[') scan_set(&fp, set, &k);
        if (conv == 'c' || conv == 'C') {
            n = width ? width : 1;
            t->left = n;
        } else {
            if (conv != '[') scan_skip_space(t);
            t->left = width ? width : SIZE_MAX;
        }
        if (conv == 'c' || conv == 'C') status = scan_chars(t, n, !suppress, dst, wide ? 2 : 1, secure, bufsize);
        else if (conv == 's' || conv == 'S' || conv == '[') status = scan_string(t, &k, !suppress, dst, wide ? 2 : 1, secure, bufsize);
        else if (conv == 'e' || conv == 'E' || conv == 'f' || conv == 'g' || conv == 'G' || conv == 'a' || conv == 'A') {
            char buf[SCAN_FLOAT_MAX];

            status = scan_float_text(t, buf);
            if (status == SCAN_OK && !suppress) {
                if (lflag || size == 8) {
                    double d = strtod(buf, NULL);
                    uint64_t bits;

                    memcpy(&bits, &d, sizeof bits);
                    ss_st(dst, 8, bits);
                } else {
                    float f = strtof(buf, NULL);
                    uint32_t bits;

                    memcpy(&bits, &f, sizeof bits);
                    ss_st(dst, 4, bits);
                }
            }
        } else {
            status = scan_integer(t, conv, &val);
            if (status == SCAN_OK && !suppress) ss_st(dst, size, val);
        }
        if (status == SCAN_INPUT) return completed ? assigned : -1;
        if (status == SCAN_MATCH) return assigned;
        completed++;
        if (!suppress) assigned++;
    }
}

void ss_imp___stdio_common_vsscanf(void)
{
    scan_text t;

    if (ss_arg(5)) { R[0] = minus_one(E_INVAL); return; }
    if (!R[9] || (!R[2] && R[8])) { R[0] = minus_one(E_INVAL); return; }
    t.text = R[2];
    t.pos = 0;
    t.limit = R[8] < (uint64_t)SIZE_MAX ? (size_t)R[8] : SIZE_MAX;
    t.left = SIZE_MAX;
    R[0] = (uint64_t)(int64_t)scan_run(&t, (unsigned)R[1], R[9], ss_arg(6));
}

void ss_imp___stdio_common_vswscanf(void)
{
    ss_stop("__stdio_common_vswscanf", "the wide scanf engine is not modelled: the run stops here");
}
