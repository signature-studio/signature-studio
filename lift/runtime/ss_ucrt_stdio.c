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
#include "ss_bestfit_1252.inc"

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
#define O_WTEXT_ 0x10000
#define O_U16TEXT_ 0x20000
#define O_U8TEXT_ 0x40000
#define O_WIDE_TEXT_ 0x70000

#define PATH_MAX_UNITS 32767u

enum { S_NONE, S_STDIN, S_STDOUT, S_STDERR, S_FILE };

typedef struct {
    int kind;
    uint64_t h;      /* S_FILE: the handle of ss_vfs.c */
    int mode;        /* _O_TEXT, _O_BINARY or a wide text mode (_O_WTEXT, _O_U16TEXT, _O_U8TEXT), as _open, _setmode and fopen set it */
    int eof;
    int err;
    unsigned pbn;    /* the bytes pushed back, pb[0] first; a read returns them before the file's bytes */
    uint8_t pb[4];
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

/* The byte order mark of a Unicode file (fopen with ccs=UNICODE, UTF-16LE or UTF-8; mode is O_U16TEXT_ or O_U8TEXT_). A file that is empty when it is opened
 * gets the mark as its first bytes, and a file that starts with the mark is read after it. Other files are left as they are. 0 with *err set on a failed write. */
static int bom_apply(uint64_t h, int mode, unsigned rd, unsigned wr, unsigned app, uint32_t *err)
{
    static const uint8_t bom16[2] = { 0xFF, 0xFE }, bom8[3] = { 0xEF, 0xBB, 0xBF };
    const uint8_t *bom = mode == O_U16TEXT_ ? bom16 : bom8;
    size_t len = mode == O_U16TEXT_ ? 2u : 3u, got;
    uint8_t head[3];
    int64_t size = ss_vfs_crt_seek(h, 0, 2);

    if (size < 0) return 0;
    if (size == 0) {
        if (!wr) return 1;
        if (ss_vfs_crt_write(h, bom, len, err) != len) {
            if (!*err) *err = 29;
            return 0;
        }
        return 1;
    }
    if (rd) {
        ss_vfs_crt_seek(h, 0, 0);
        got = ss_vfs_crt_read(h, head, len, err);
        if (got != len || memcmp(head, bom, len) != 0) ss_vfs_crt_seek(h, 0, 0);
    }
    if (app) ss_vfs_crt_seek(h, 0, 2);
    return 1;
}

/* Opens a file of the volume into a new stream and returns its index, or -1 with the errno set. bom is 1 for a fopen ccs= encoding (bom_apply). */
static int open_file(const uint16_t *w, size_t n, unsigned rd, unsigned wr, unsigned app, unsigned disp, unsigned temp, int mode, int bom)
{
    uint32_t err = 0;
    uint64_t h;
    int i = stream_alloc();

    if (i < 0) {
        last_errno = E_MFILE;
        return -1;
    }
    h = ss_vfs_crt_open(w, n, rd, wr, app, disp, temp, &err);
    if (h == 0) {
        last_errno = errno_of(err);
        return -1;
    }
    if (bom && !bom_apply(h, mode, rd, wr, app, &err)) {
        ss_vfs_crt_close(h);
        last_errno = errno_of(err);
        return -1;
    }
    streams[i] = (ucrt_stream){ .kind = S_FILE, .h = h, .mode = mode };
    return i;
}

/* The access of an _open flag word (_O_RDONLY, _O_WRONLY, _O_RDWR, _O_APPEND, _O_CREAT, _O_TRUNC, _O_EXCL) as open_file takes it. 0 for an invalid combination.
 * _O_TEMPORARY sets *temp (the file is removed at its last close). A wide text mode is one of _O_WTEXT, _O_U16TEXT and _O_U8TEXT, and it is not combined with
 * _O_TEXT or _O_BINARY: 0 otherwise. The mode of the stream is oflag_mode. */
static int oflag_access(int oflag, unsigned *rd, unsigned *wr, unsigned *app, unsigned *disp, unsigned *temp)
{
    unsigned acc = (unsigned)oflag & 3u, wide = (unsigned)oflag & O_WIDE_TEXT_;

    if (wide & (wide - 1)) return 0;
    if (wide && (oflag & (O_TEXT_ | O_BINARY_))) return 0;
    *temp = (oflag & O_TEMPORARY_) != 0;
    if (acc == 3u) return 0;
    *rd = acc != O_WRONLY_;
    *wr = acc != 0;
    *app = (oflag & O_APPEND_) != 0 && *wr;
    if (oflag & O_CREAT_) *disp = (oflag & O_EXCL_) ? 1u : (oflag & O_TRUNC_) ? 2u : 4u;
    else *disp = (oflag & O_TRUNC_) ? 5u : 3u;
    if (*disp == 5u && !*wr) return 0;
    return 1;
}

/* Whether the n units of s spell the ASCII word lit, ignoring the case of its letters. It stops at the first difference, so it never reads past a NUL. */
static int w_is_ci(const uint16_t *s, size_t n, const char *lit)
{
    size_t k;

    if (n != strlen(lit)) return 0;
    for (k = 0; k < n; k++) {
        unsigned c = s[k];

        if (c >= 'a' && c <= 'z') c -= 'a' - 'A';
        if (c != (unsigned char)lit[k]) return 0;
    }
    return 1;
}

/* The mode of fopen ("r", "w", "a", with "+", the text letter "t", the binary letter "b", and the commit letters "c" and "n", which change nothing here: the writes
 * reach the volume at once; the access hints "N", "R", "S" and "T" change nothing either). "x" after "w" creates the file and fails when it exists. "D" sets *temp
 * (the file is removed at its last close). After a comma, "ccs=" names the encoding of the file: UNICODE or UTF-16LE (*mode is O_U16TEXT_), or UTF-8 (O_U8TEXT_), and
 * the file has a byte order mark (*bom is 1, see bom_apply). Another encoding name is an error. *mode is O_BINARY_ with "b", and O_TEXT_ otherwise (the CRT's default).
 * 0 (EINVAL) for a mode that begins with another letter, another letter, "b" with "t" or with ccs=, "x" in another mode, and an unknown encoding name. */
static int fopen_access(const uint16_t *m, unsigned *rd, unsigned *wr, unsigned *app, unsigned *disp, int *mode, unsigned *temp, int *bom)
{
    unsigned plus = 0, bin = 0, text = 0;
    size_t i, k, e;

    *temp = 0;
    *bom = 0;
    if (m[0] == 'r') *disp = 3u;
    else if (m[0] == 'w') *disp = 2u;
    else if (m[0] == 'a') *disp = 4u;
    else return 0;
    for (i = 1; m[i] && m[i] != ','; i++) {
        if (m[i] == '+') plus = 1u;
        else if (m[i] == 'b') bin = 1u;
        else if (m[i] == 't') text = 1u;
        else if (m[i] == 'c' || m[i] == 'n' || m[i] == 'N' || m[i] == 'R' || m[i] == 'S' || m[i] == 'T') continue;
        else if (m[i] == 'D') *temp = 1u;
        else if (m[i] == 'x' && m[0] == 'w') *disp = 1u;
        else return 0;
    }
    if (bin && text) return 0;
    *mode = bin ? O_BINARY_ : O_TEXT_;
    if (m[i] == ',') {
        for (k = i + 1; m[k] == ' '; k++) ;
        if (!w_is_ci(m + k, 3, "CCS") || m[k + 3] != '=' || bin) return 0;
        k += 4;
        for (e = k; m[e]; e++) ;
        while (e > k && m[e - 1] == ' ') e--;
        if (w_is_ci(m + k, e - k, "UNICODE") || w_is_ci(m + k, e - k, "UTF-16LE")) *mode = O_U16TEXT_;
        else if (w_is_ci(m + k, e - k, "UTF-8")) *mode = O_U8TEXT_;
        else return 0;
        *bom = 1;
    }
    *rd = m[0] == 'r' || plus;
    *wr = m[0] != 'r' || plus;
    *app = m[0] == 'a';
    return 1;
}

/* A wide string of the guest (NUL-terminated) as a malloc'd copy, or NULL for a string longer than PATH_MAX_UNITS units: the caller reports it as an errno (EINVAL),
 * as guest_narrow does. The length is found first, so the copy never stops by the limit (ss_w_read_alloc would). */
static uint16_t *guest_wide(const char *api, uint64_t g, size_t *n)
{
    size_t len = 0;

    if (g == 0) ss_stop(api, "NULL string pointer");
    while (len <= PATH_MAX_UNITS && ss_ld(g + 2u * len, 2) != 0) len++;
    if (len > PATH_MAX_UNITS) return NULL;
    return ss_w_read_alloc(api, g, PATH_MAX_UNITS, n);
}

/* A narrow string of the guest (NUL-terminated) as a malloc'd copy, or NULL for a string longer than maxlen bytes: the caller reports it as an errno (EINVAL), as the CRT
 * does for a name it cannot hold. The bytes are read one at a time, so a string that ends at the edge of a mapping is read to its NUL only. */
static char *guest_narrow(const char *api, uint64_t g, size_t maxlen, size_t *len)
{
    size_t n = 0;
    char *out;

    while (*(const uint8_t *)ss_addr(g + n, 1, 0)) {
        n++;
        if (n > maxlen) return NULL;
    }
    out = malloc(n + 1u);
    if (!out) ss_stop(api, "out of memory");
    if (n) memcpy(out, (const void *)ss_addr(g, (unsigned)n, 0), n);
    out[n] = 0;
    *len = n;
    return out;
}

/* Code page 1252 for 0x80 to 0x9F (the five bytes that the code page leaves undefined map to the C1 control of the same value, as MultiByteToWideChar does).
 * The bytes 0x00 to 0x7F and 0xA0 to 0xFF are the units of the same value. */
static const uint16_t cp1252_high[32] = {
    0x20AC, 0x0081, 0x201A, 0x0192, 0x201E, 0x2026, 0x2020, 0x2021, 0x02C6, 0x2030, 0x0160, 0x2039, 0x0152, 0x008D, 0x017D, 0x008F,
    0x0090, 0x2018, 0x2019, 0x201C, 0x201D, 0x2022, 0x2013, 0x2014, 0x02DC, 0x2122, 0x0161, 0x203A, 0x0153, 0x009D, 0x017E, 0x0178,
};

static uint16_t cp1252_unit(uint8_t b)
{
    return (b >= 0x80 && b < 0xA0) ? cp1252_high[b - 0x80] : b;
}

/* The code page 1252 byte of a UTF-16 unit, or -1 when the code page has none. A unit the code page has is its byte; a unit of the best-fit table
 * (ss_bestfit_1252.inc, WideCharToMultiByte) is the byte that the table names. */
static int cp1252_byte_of(unsigned w)
{
    size_t lo = 0, hi = sizeof ss_bestfit_1252 / sizeof ss_bestfit_1252[0], k;

    if (w < 0x80 || (w >= 0xA0 && w <= 0xFF)) return (int)w;
    for (k = 0; k < 32; k++) {
        if (cp1252_high[k] == w) return (int)(0x80u + (unsigned)k);
    }
    while (lo < hi) {
        size_t mid = lo + (hi - lo) / 2;

        if (ss_bestfit_1252[mid][0] == w) return ss_bestfit_1252[mid][1];
        if (ss_bestfit_1252[mid][0] < w) lo = mid + 1;
        else hi = mid;
    }
    return -1;
}

/* The code page 1252 byte of a UTF-16 unit, for a narrow string that a wide unit fills: '?' when the code page has no byte for it. */
static unsigned cp1252_of_unit(unsigned w)
{
    int b = cp1252_byte_of(w);

    return b < 0 ? '?' : (unsigned)b;
}

/* The bytes of one narrow byte (code page 1252, cp1252_unit) in the text of a wide mode: its UTF-8 sequence for O_U8TEXT_, and otherwise a UTF-16 unit, low byte
 * first. out takes up to 3 bytes, and the length is returned. */
static unsigned encode_narrow(int mode, uint8_t b, uint8_t *out)
{
    uint16_t w = cp1252_unit(b);

    if (mode & O_U8TEXT_) {
        if (w < 0x80) {
            out[0] = (uint8_t)w;
            return 1;
        }
        if (w < 0x800) {
            out[0] = (uint8_t)(0xC0 | (w >> 6));
            out[1] = (uint8_t)(0x80 | (w & 0x3F));
            return 2;
        }
        out[0] = (uint8_t)(0xE0 | (w >> 12));
        out[1] = (uint8_t)(0x80 | ((w >> 6) & 0x3F));
        out[2] = (uint8_t)(0x80 | (w & 0x3F));
        return 3;
    }
    out[0] = (uint8_t)w;
    out[1] = (uint8_t)(w >> 8);
    return 2;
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

/* Report a partial failure separately from a short read at EOF. The bytes are read as they are (no text translation). */
static size_t get_raw_bytes(ucrt_stream *s, void *p, size_t n, int *partial_error)
{
    size_t got = 0, pushed = 0;
    if (s->pbn) {
        pushed = n < s->pbn ? n : s->pbn;
        memcpy(p, s->pb, pushed);
        memmove(s->pb, s->pb + pushed, s->pbn - pushed);
        s->pbn -= (unsigned)pushed;
    }
    if (pushed < n) got = get_bytes(s, (uint8_t *)p + pushed, n - pushed);
    if (got == (size_t)-1 && pushed) {
        s->err = 1;
        if (partial_error) *partial_error = 1;
        return pushed;
    }
    return got == (size_t)-1 ? got : pushed + got;
}

/* Pushes n bytes back in front of the pushed-back bytes, so that the next reads return them first. The caller has read them, so at most 2 are pushed back at a time. */
static void unread_bytes(ucrt_stream *s, const uint8_t *p, unsigned n)
{
    memmove(s->pb + n, s->pb, s->pbn);
    memcpy(s->pb, p, n);
    s->pbn += n;
}

/* The width of a text unit: 2 for the UTF-16 modes (_O_WTEXT, _O_U16TEXT), and 1 for the others (_O_TEXT, _O_U8TEXT, whose bytes are the text). */
static unsigned unit_width(int mode)
{
    return (mode & (O_WTEXT_ | O_U16TEXT_)) ? 2u : 1u;
}

/* A text-mode read of a narrow stream (no _O_BINARY, an fopen mode without b): a CR LF pair reads as LF. The bytes come in chunks through get_raw_bytes. A CR at
 * the end of a chunk waits for the byte after it: an LF takes the CR's place, and any other byte is pushed back for the next read. */
static size_t get_text8_bytes(ucrt_stream *s, uint8_t *p, size_t n, int *partial_error)
{
    uint8_t raw[256];
    size_t got = 0;

    while (got < n) {
        size_t want = n - got < sizeof raw ? n - got : sizeof raw, r, k;
        int pe = 0;

        r = get_raw_bytes(s, raw, want, &pe);
        if (r == (size_t)-1) {
            if (got == 0) return (size_t)-1;
            s->err = 1;
            if (partial_error) *partial_error = 1;
            return got;
        }
        if (r == 0) break;
        for (k = 0; k < r; k++) {
            if (raw[k] != '\r') {
                p[got++] = raw[k];
            } else if (k + 1 < r) {
                if (raw[k + 1] != '\n') p[got++] = '\r';
            } else {
                uint8_t d;
                size_t e = get_raw_bytes(s, &d, 1, NULL);

                if (e == 1 && d == '\n') {
                    p[got++] = '\n';
                } else {
                    p[got++] = '\r';
                    if (e == 1) unread_bytes(s, &d, 1);
                }
            }
        }
        if (pe) {
            if (partial_error) *partial_error = 1;
            return got;
        }
    }
    return got;
}

/* A text-mode read of a UTF-16 stream (_O_WTEXT, _O_U16TEXT): a unit of CR (0D 00) followed by a unit of LF (0A 00) reads as LF (0A 00). The units are read two
 * bytes at a time; the unit after a CR is read to decide, and is pushed back when it is not an LF. A single byte left at the end of the request is read as it is. */
static size_t get_text16_bytes(ucrt_stream *s, uint8_t *p, size_t n, int *partial_error)
{
    size_t got = 0;

    while (got + 2 <= n) {
        uint8_t u[2], v[2];
        size_t r = get_raw_bytes(s, u, 2, partial_error), e;

        if (r == (size_t)-1) {
            if (got == 0) return (size_t)-1;
            s->err = 1;
            if (partial_error) *partial_error = 1;
            return got;
        }
        if (r < 2) {
            if (r == 1) p[got++] = u[0];
            return got;
        }
        if (u[0] != '\r' || u[1] != 0) {
            p[got++] = u[0];
            p[got++] = u[1];
            continue;
        }
        e = get_raw_bytes(s, v, 2, NULL);
        if (e == 2 && v[0] == '\n' && v[1] == 0) {
            p[got++] = '\n';
            p[got++] = 0;
            continue;
        }
        p[got++] = u[0];
        p[got++] = u[1];
        if (e != (size_t)-1 && e > 0) unread_bytes(s, v, (unsigned)e);
    }
    if (got < n) {
        size_t r = get_raw_bytes(s, p + got, n - got, partial_error);

        if (r == (size_t)-1) {
            if (got == 0) return (size_t)-1;
            s->err = 1;
            if (partial_error) *partial_error = 1;
            return got;
        }
        got += r;
    }
    return got;
}

/* One narrow byte of a stream of a wide mode, read from its text: the UTF-16 unit or the UTF-8 sequence is mapped to code page 1252 (cp1252_of_unit). A character that
 * the code page lacks is '?', and so is a malformed UTF-8 sequence (its byte that is not a continuation is pushed back). Returns 1 for a byte, 0 at the end of the
 * stream, or -1 for an error. */
static int read_char(ucrt_stream *s, uint8_t *ch, int *partial_error)
{
    uint8_t u[2], lead;
    unsigned extra = 0, k;
    uint32_t cp = 0;
    size_t r;
    int bad = 0;

    if (unit_width(s->mode) == 2) {
        r = get_text16_bytes(s, u, 2, partial_error);
        if (r == (size_t)-1) return -1;
        if (r < 2) {
            /* A lone byte is not a whole unit: it is pushed back, so the stream keeps it and the position counts from the unit before it. */
            if (r == 1) unread_bytes(s, u, 1);
            return 0;
        }
        *ch = (uint8_t)cp1252_of_unit(u[0] | ((unsigned)u[1] << 8));
        return 1;
    }
    r = get_text8_bytes(s, &lead, 1, partial_error);
    if (r == (size_t)-1) return -1;
    if (r == 0) return 0;
    if (lead < 0x80) {
        *ch = lead;
        return 1;
    }
    if (lead >= 0xC2 && lead <= 0xDF) {
        extra = 1;
        cp = lead & 0x1F;
    } else if (lead >= 0xE0 && lead <= 0xEF) {
        extra = 2;
        cp = lead & 0x0F;
    } else if (lead >= 0xF0 && lead <= 0xF4) {
        extra = 3;
        cp = lead & 0x07;
    } else {
        bad = 1;
    }
    for (k = 0; !bad && k < extra; k++) {
        uint8_t c;

        r = get_text8_bytes(s, &c, 1, partial_error);
        if (r == (size_t)-1) return -1;
        if (r == 0 || (c & 0xC0) != 0x80) {
            if (r == 1) unread_bytes(s, &c, 1);
            bad = 1;
        } else {
            cp = (cp << 6) | (c & 0x3F);
        }
    }
    *ch = (bad || cp > 0xFFFF) ? '?' : (uint8_t)cp1252_of_unit(cp);
    return 1;
}

/* A narrow read of a stream of a wide mode: n narrow bytes (read_char), or fewer at the end of the stream. */
static size_t get_wide_bytes(ucrt_stream *s, uint8_t *p, size_t n, int *partial_error)
{
    size_t got = 0;

    while (got < n) {
        int r = read_char(s, &p[got], partial_error);

        if (r < 0) {
            if (got == 0) return (size_t)-1;
            s->err = 1;
            if (partial_error) *partial_error = 1;
            return got;
        }
        if (r == 0) break;
        got++;
    }
    return got;
}

/* The bytes of a read: as they are for O_BINARY_, decoded to narrow bytes for a wide mode, and CR LF as LF for a text mode (get_text8_bytes). */
static size_t get_file_bytes(ucrt_stream *s, void *p, size_t n, int *partial_error)
{
    if (s->mode & O_BINARY_) return get_raw_bytes(s, p, n, partial_error);
    if (s->mode & O_WIDE_TEXT_) return get_wide_bytes(s, p, n, partial_error);
    return get_text8_bytes(s, p, n, partial_error);
}

/* stdout and stderr go to the engine's stderr (the run's log), not into the void. stdin cannot be written. */
static size_t put_raw_bytes(ucrt_stream *s, const void *p, size_t n)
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
    s->pbn = 0; /* the write moves the file pointer: the bytes that ungetc pushed back are no longer before it */
    if (s->mode & O_APPEND_) ss_vfs_crt_seek(s->h, 0, 2);
    put = ss_vfs_crt_write(s->h, p, n, &err);
    if (err) last_errno = errno_of(err);
    return put;
}

/* A text-mode write: each LF unit is written as a CR LF pair of units (CR LF in narrow text, 0D 00 0A 00 in UTF-16). The bytes go in chunks; the count is the number
 * of bytes of p written, so a CR LF pair that is cut between its CR and its LF counts as not written. In UTF-16 a trailing byte that is not a whole unit is
 * written as it is. */
static size_t put_text_bytes(ucrt_stream *s, const uint8_t *p, size_t n)
{
    static const uint8_t crlf8[2] = { '\r', '\n' }, crlf16[4] = { '\r', 0, '\n', 0 };
    unsigned w = unit_width(s->mode);
    const uint8_t *crlf = w == 2 ? crlf16 : crlf8;
    uint8_t out[512];
    size_t done = 0;

    while (done < n) {
        size_t lim = 0, k = 0, src = 0, t = 0, put;

        while (done + lim < n && lim < 256) {
            size_t ul = n - done - lim < w ? n - done - lim : w;
            const uint8_t *u = p + done + lim;

            if (ul == w && u[0] == '\n' && (w == 1 || u[1] == 0)) {
                memcpy(out + k, crlf, 2u * w);
                k += 2u * w;
            } else {
                memcpy(out + k, u, ul);
                k += ul;
            }
            lim += ul;
        }
        put = put_raw_bytes(s, out, k);
        if (put == (size_t)-1) return done ? done : (size_t)-1;
        while (src < lim) {
            size_t ul = lim - src < w ? lim - src : w, cost;
            int is_lf = ul == w && p[done + src] == '\n' && (w == 1 || p[done + src + 1] == 0);

            cost = is_lf ? 2u * w : ul;
            if (t + cost > put) {
                /* The CR of this LF is written and the LF is not: the LF goes out now, so the pair counts as written whole. If that LF write is short too, the CR stays written and a retry from the LF writes the CR again. */
                if (is_lf && t + w == put && put_raw_bytes(s, crlf + w, w) == w) src += ul;
                break;
            }
            t += cost;
            src += ul;
        }
        done += src;
        if (src < lim) break;
    }
    return done;
}

/* A narrow write to a stream of a wide mode: each narrow byte is encoded (encode_narrow) and the text goes through put_text_bytes, so an LF is written as the CR LF of
 * the mode. The count is of narrow bytes: a byte whose encoding is not wholly written counts as not written. */
static size_t put_wide_bytes(ucrt_stream *s, const uint8_t *p, size_t n)
{
    uint8_t out[3 * 128];
    size_t done = 0;

    while (done < n) {
        size_t lim = n - done < 128 ? n - done : 128, k = 0, at = 0, c = 0, put, j;

        for (j = 0; j < lim; j++) k += encode_narrow(s->mode, p[done + j], out + k);
        put = put_text_bytes(s, out, k);
        if (put == (size_t)-1) return done ? done : (size_t)-1;
        for (j = 0; j < lim; j++) {
            uint8_t enc[3];
            size_t e = encode_narrow(s->mode, p[done + j], enc);

            if (at + e > put) break;
            at += e;
            c++;
        }
        done += c;
        if (c < lim) break;
    }
    return done;
}

static size_t put_bytes(ucrt_stream *s, const void *p, size_t n)
{
    if (s->mode & O_BINARY_) return put_raw_bytes(s, p, n);
    if (s->mode & O_WIDE_TEXT_) return put_wide_bytes(s, p, n);
    return put_text_bytes(s, p, n);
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
    size_t n = 0, m = 0;
    uint16_t *name = guest_wide(api, R[1], &n);
    uint16_t *spec = guest_wide(api, R[2], &m);
    unsigned rd, wr, app, disp, temp;
    int i = -1, mode = O_TEXT_, bom = 0;

    if (!name || !spec) last_errno = E_INVAL;
    else if (!fopen_access(spec, &rd, &wr, &app, &disp, &mode, &temp, &bom)) last_errno = E_INVAL;
    else i = open_file(name, n, rd, wr, app, disp, temp, mode, bom);
    free(name);
    free(spec);
    R[0] = i < 0 ? 0 : file_token(i);
}

/* The stream of an _open flag word is a wide text mode when the word has one (oflag_access), binary with _O_BINARY, and text (the CRLF translation) without
 * either. */
static void open_oflag(const uint16_t *w, size_t n, int oflag)
{
    unsigned rd, wr, app, disp, temp;
    int i = -1, mode = (oflag & O_WIDE_TEXT_) ? (oflag & O_WIDE_TEXT_) : (oflag & O_BINARY_) ? O_BINARY_ : O_TEXT_;

    if (!oflag_access(oflag, &rd, &wr, &app, &disp, &temp)) last_errno = E_INVAL;
    else i = open_file(w, n, rd, wr, app, disp, temp, mode, 0);
    R[0] = i < 0 ? (uint64_t)-1 : (uint64_t)i;
}

/* _open takes a narrow name: each byte is one unit of code page 1252 (cp1252_unit). The pmode argument has no effect (no attributes are set). */
void ss_imp__open(void)
{
    size_t n, k;
    char *s = guest_narrow("_open", R[1], PATH_MAX_UNITS, &n);
    uint16_t *w;

    if (!s) {
        last_errno = E_INVAL;
        R[0] = (uint64_t)-1;
        return;
    }
    w = malloc((n + 1u) * sizeof *w);
    if (!w) ss_stop("_open", "out of memory");
    for (k = 0; k < n; k++) w[k] = cp1252_unit((uint8_t)s[k]);
    free(s);
    open_oflag(w, n, (int32_t)R[2]);
    free(w);
}

/* As _open, the pmode argument has no effect: a file created here is writable whatever pmode says (UCRT makes a _S_IREAD-only file read-only). */
void ss_imp__wopen(void)
{
    static const char api[] = "_wopen";
    size_t n = 0;
    uint16_t *w = guest_wide(api, R[1], &n);

    if (!w) {
        last_errno = E_INVAL;
        R[0] = (uint64_t)-1;
        return;
    }
    open_oflag(w, n, (int32_t)R[2]);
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
    /* The bytes that ungetc pushed back are before the file pointer, so a relative seek counts from them (as ftell does); a successful seek drops them. */
    if (whence == 1 && streams[i].pbn && off >= INT64_MIN + 4) off -= (int64_t)streams[i].pbn;
    p = ss_vfs_crt_seek(streams[i].h, off, whence);
    if (p < 0) {
        last_errno = E_INVAL;
        return -1;
    }
    streams[i].pbn = 0;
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
    size_t n = 0;
    uint16_t *w = guest_wide(api, R[1], &n);
    uint32_t attrs = 0, err;
    uint64_t ct = 0, at = 0, wt = 0, size = 0, buf = R[2], mode;

    if (!w) {
        last_errno = E_INVAL;
        R[0] = (uint64_t)-1;
        return;
    }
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
    if (mode != O_TEXT_ && mode != O_BINARY_ && mode != O_WTEXT_ && mode != O_U16TEXT_ && mode != O_U8TEXT_) {
        last_errno = E_INVAL;
        R[0] = (uint64_t)-1;
        return;
    }
    old = streams[i].mode & (O_TEXT_ | O_BINARY_ | O_WIDE_TEXT_);
    streams[i].mode = (streams[i].mode & ~(O_TEXT_ | O_BINARY_ | O_WIDE_TEXT_)) | mode;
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

/* The byte pushed back is the stream's bytes of the narrow byte (encode_narrow for a wide mode). The pushed-back bytes are read first, so up to the capacity of pb
 * can be pushed back, and the last pushed byte is the first read. */
void ss_imp_ungetc(void)
{
    int i = index_of_file(R[2]);
    int32_t c = (int32_t)R[1];
    uint8_t enc[3] = { (uint8_t)c };
    unsigned len = 1;

    R[0] = (uint64_t)-1;
    if (i < 0) { last_errno = E_BADF; return; }
    if (c == -1) return;
    if (streams[i].mode & O_WIDE_TEXT_) len = encode_narrow(streams[i].mode, (uint8_t)c, enc);
    if (streams[i].pbn + len > sizeof streams[i].pb) return;
    if (streams[i].kind != S_STDIN) {
        uint32_t err;
        if (streams[i].kind != S_FILE || ss_vfs_crt_read(streams[i].h, NULL, 0, &err) == (size_t)-1) {
            last_errno = E_BADF;
            return;
        }
    }
    unread_bytes(&streams[i], enc, len);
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
    streams[i].pbn = 0;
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
    if (p >= (int64_t)streams[i].pbn) p -= (int64_t)streams[i].pbn;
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

/* A narrow name or mode as a wide string: each byte is one unit of code page 1252 (cp1252_unit). */
static uint16_t *narrow_to_wide(const char *api, const char *s, size_t n)
{
    uint16_t *w = malloc((n + 1u) * sizeof *w);
    size_t i;

    if (!w) ss_stop(api, "out of memory");
    for (i = 0; i < n; i++) w[i] = cp1252_unit((uint8_t)s[i]);
    w[n] = 0;
    return w;
}

/* fopen(const char *name rcx, const char *mode rdx): the narrow form of _wfopen. The same access rules and the same stream table. */
void ss_imp_fopen(void)
{
    static const char api[] = "fopen";
    size_t nl = 0, ml = 0;
    char *name = guest_narrow(api, R[1], PATH_MAX_UNITS, &nl);
    char *spec = name ? guest_narrow(api, R[2], PATH_MAX_UNITS, &ml) : NULL;
    uint16_t *wn, *wm;
    unsigned rd, wr, app, disp, temp;
    int i = -1, mode = O_TEXT_, bom = 0;

    if (!name || !spec) {
        free(name);
        free(spec);
        last_errno = E_INVAL;
        R[0] = 0;
        return;
    }
    wn = narrow_to_wide(api, name, nl);
    wm = narrow_to_wide(api, spec, ml);
    if (!fopen_access(wm, &rd, &wr, &app, &disp, &mode, &temp, &bom)) last_errno = E_INVAL;
    else i = open_file(wn, nl, rd, wr, app, disp, temp, mode, bom);
    free(name);
    free(spec);
    free(wn);
    free(wm);
    R[0] = i < 0 ? 0 : file_token(i);
}

/* _fdopen(int fd rcx, const char *mode rdx) (python312.dll imports it from api-ms-win-crt-math-l1-1-0.dll): the FILE of a descriptor is its
 * stream, the token that _fileno reads back. The page gives EBADF for a descriptor that is not open and EINVAL for a null mode; a mode that
 * fopen rejects is EINVAL too. The page states no rule that the mode's access must match the one the descriptor was opened with, so none is
 * checked. The stream is shared, so fclose on the FILE closes the descriptor, as the page says. */
void ss_imp__fdopen(void)
{
    static const char api[] = "_fdopen";
    int i = index_of_fd((int32_t)R[1]);
    size_t ml = 0;
    char *mode;
    uint16_t *wm;
    unsigned rd, wr, app, disp, temp;
    int fmode, bom;

    if (i < 0) {
        last_errno = E_BADF;
        R[0] = 0;
        return;
    }
    if (R[2] == 0) {
        last_errno = E_INVAL;
        R[0] = 0;
        return;
    }
    mode = guest_narrow(api, R[2], PATH_MAX_UNITS, &ml);
    if (!mode) {
        last_errno = E_INVAL;
        i = -1;
    } else {
        wm = narrow_to_wide(api, mode, ml);
        if (!fopen_access(wm, &rd, &wr, &app, &disp, &fmode, &temp, &bom)) {
            last_errno = E_INVAL;
            i = -1;
        }
        free(wm);
        free(mode);
    }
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

/* The scanf engine (__stdio_common_vsscanf and __stdio_common_vswscanf): the C99 conversions over a guest string. A narrow unit is a byte and a wide
 * unit a UTF-16 unit (wchar_t), and the format has the width of the input. A unit of the other width keeps its value only below 0x80 (the default C
 * locale, as print_string), so any other unit has no match. A failed match ends the scan with the assignments so far; an unknown conversion is one
 * such failure, and nothing here stops the run. The result is the number of assignments, or -1 when the input ends before the first conversion completes
 * (C99 7.19.6.4), or when the arguments are missing. */
enum { SCAN_MATCH, SCAN_INPUT, SCAN_BAD };

typedef struct {
    uint64_t buf;   /* the guest address of the first unit */
    uint64_t count; /* the units that may be read (UINT64_MAX: up to the NUL) */
    uint64_t pos;   /* the units read so far: the value %n stores */
    unsigned unit;  /* 1 (narrow) or 2 (wide) */
} scan_input;

typedef struct {
    char *s; /* the text of a floating-point field, NUL-terminated */
    size_t n, cap;
    int oom;
} scan_text;

typedef struct {
    scan_input in;
    uint64_t fmt;  /* the guest address of the format, in units of in.unit */
    uint64_t args; /* the va_list: the next pointer argument */
    uint64_t assigned;
    size_t k;      /* the index of the next format unit */
    int conv;      /* a conversion that reads the input has completed */
    int err;       /* the errno of a failure that is not a match (E_INVAL, E_NOMEM), or 0 */
    int secure;    /* the secure form: %c, %s and %[ take the buffer size after the pointer */
    int legacy;    /* the legacy wide specifiers (wide scanf only): %s, %c and %[ without the l modifier store wide units */
    scan_text text;
} scan_state;

/* 1 when the unit `at` ahead of the position exists within `left` (the width left in the field), the count and before the NUL. */
static int scan_look(const scan_input *in, uint64_t left, uint64_t at, unsigned *c)
{
    uint64_t i = in->pos + at;
    unsigned v;

    if (at >= left || i >= in->count) return 0;
    v = (unsigned)ss_ld(in->buf + i * in->unit, in->unit);
    if (!v) return 0;
    *c = v;
    return 1;
}

static unsigned scan_next(scan_input *in, uint64_t *left)
{
    unsigned c = (unsigned)ss_ld(in->buf + in->pos * in->unit, in->unit);

    in->pos++;
    (*left)--;
    return c;
}

/* A field that takes no unit: an input failure at the end of the input, else a match failure. */
static int scan_fail(const scan_input *in)
{
    unsigned c;
    return scan_look(in, UINT64_MAX, 0, &c) ? SCAN_BAD : SCAN_INPUT;
}

static int scan_is_space(unsigned c)
{
    return c == ' ' || (c >= '\t' && c <= '\r');
}

static void scan_skip_space(scan_input *in)
{
    unsigned c;
    while (scan_look(in, UINT64_MAX, 0, &c) && scan_is_space(c)) in->pos++;
}

/* The value of a digit of base 2 to 16, or -1. */
static int scan_digit(unsigned c, unsigned base)
{
    unsigned d;
    if (c >= '0' && c <= '9') d = c - '0';
    else if (c >= 'a' && c <= 'f') d = c - 'a' + 10;
    else if (c >= 'A' && c <= 'F') d = c - 'A' + 10;
    else return -1;
    return d < base ? (int)d : -1;
}

/* 1 when the input unit c is stored at the width dest: the same width, an ASCII unit, or a wide unit of a narrow store that code page 1252 (or its best fit)
 * has a byte for. A narrow unit of 0x80 or over has no wide unit in the default C locale. */
static int scan_fits(unsigned c, unsigned unit, unsigned dest)
{
    return unit == dest || c < 0x80 || (unit == 2 && cp1252_byte_of(c) >= 0);
}

/* The unit that the input unit c stores as at the width dest (the code page 1252 byte of a wide unit in a narrow store, else c itself). */
static unsigned scan_store(unsigned c, unsigned unit, unsigned dest)
{
    return unit == 2 && dest == 1 ? (unsigned)cp1252_byte_of(c) : c;
}

/* The width of the units that %c, %s and %[ store (conv is the conversion character). %S and %C are the other width of the function (the MSVC forms): wide in a
 * narrow scanf, narrow in a wide one. The l modifier is wide and the h modifier narrow. Without a modifier, a wide scanf stores narrow units (C99 fwscanf)
 * unless the legacy wide specifiers are on, and a narrow scanf stores narrow units. */
static unsigned scan_dest_unit(unsigned unit, unsigned conv, unsigned length, int legacy)
{
    if (conv == 'S' || conv == 'C') return unit == 2 ? 1u : 2u;
    if (length == 'l') return 2u;
    if (length == 'h' || length == 'b') return 1u;
    return unit == 2 && legacy ? 2u : 1u;
}

/* The length modifiers as codes: 'b' hh, 'h' h, 'l' l, 'q' ll, L, I64, j, z and t, 'w' I32, 0 none. An integer is 4 bytes unless hh, h or the 8-byte codes. */
static unsigned scan_int_size(unsigned length)
{
    return length == 'b' ? 1u : length == 'h' ? 2u : length == 'q' ? 8u : 4u;
}

/* 1 when a 0x or 0X prefix and a hexadecimal digit follow (with `point`, also a point and a digit: a hexadecimal floating-point field). */
static int scan_hex_prefix(const scan_input *in, uint64_t left, int point)
{
    unsigned c, x;
    uint64_t at = 2;

    if (!scan_look(in, left, 0, &c) || c != '0' || !scan_look(in, left, 1, &x) || (x | 0x20) != 'x') return 0;
    if (point && scan_look(in, left, 2, &c) && c == '.') at = 3;
    return scan_look(in, left, at, &c) && scan_digit(c, 16) >= 0;
}

static void text_push(scan_text *t, unsigned c)
{
    if (t->oom) return;
    if (t->n + 2 > t->cap) {
        size_t cap = t->cap ? 2 * t->cap : 64;
        char *p = realloc(t->s, cap);
        if (!p) {
            t->oom = 1;
            return;
        }
        t->s = p;
        t->cap = cap;
    }
    t->s[t->n++] = (char)c;
    t->s[t->n] = 0;
}

/* Takes the next units when they spell `word` (ASCII, in any case), or takes none. */
static int scan_word(scan_input *in, uint64_t *left, scan_text *t, const char *word)
{
    size_t k, n = strlen(word);
    unsigned c;

    for (k = 0; k < n; k++) {
        if (!scan_look(in, *left, k, &c) || (c | 0x20) != (unsigned)(unsigned char)word[k]) return 0;
    }
    for (k = 0; k < n; k++) text_push(t, scan_next(in, left));
    return 1;
}

/* The n-char-sequence of nan(...) is taken when it closes with ')'; otherwise only nan is taken. */
static void scan_nan_tail(scan_input *in, uint64_t *left, scan_text *t)
{
    uint64_t k = 1, j;
    unsigned c;

    if (!scan_look(in, *left, 0, &c) || c != '(') return;
    while (scan_look(in, *left, k, &c) && (c == '_' || (c >= '0' && c <= '9') || ((c | 0x20) >= 'a' && (c | 0x20) <= 'z'))) k++;
    if (!scan_look(in, *left, k, &c) || c != ')') return;
    for (j = 0; j <= k; j++) text_push(t, scan_next(in, left));
}

/* An integer field (%d %i %u %o %x %X %p) within the width: the sign, the prefix (0x for %i and the hexadecimal conversions, 0 for an octal %i) and the digits.
 * The value wraps, and a minus sign negates it (as strtoul does). */
static int scan_integer(scan_input *in, uint64_t *left, unsigned conv, uint64_t *value)
{
    unsigned c, base = conv == 'o' ? 8u : conv == 'x' || conv == 'X' || conv == 'p' ? 16u : 10u;
    int neg = 0, any = 0;
    uint64_t v = 0;

    if (!scan_look(in, *left, 0, &c)) return scan_fail(in);
    if (c == '+' || c == '-') {
        neg = c == '-';
        scan_next(in, left);
    }
    if (scan_hex_prefix(in, *left, 0) && (conv == 'i' || base == 16u)) {
        scan_next(in, left);
        scan_next(in, left);
        base = 16u;
    } else if (conv == 'i') {
        base = scan_look(in, *left, 0, &c) && c == '0' ? 8u : 10u;
    }
    while (scan_look(in, *left, 0, &c) && scan_digit(c, base) >= 0) {
        v = v * base + (uint64_t)scan_digit(c, base);
        scan_next(in, left);
        any = 1;
    }
    if (!any) return SCAN_BAD;
    *value = neg ? (uint64_t)0 - v : v;
    return SCAN_MATCH;
}

/* A floating-point field (%e %f %g %a and the upper-case forms): an optional sign, then inf or infinity, nan or nan(...), or the decimal or hexadecimal
 * digits with an optional point and exponent. The text goes to t, for strtod or strtof. */
static int scan_float_text(scan_input *in, uint64_t *left, scan_text *t)
{
    unsigned c, expo;
    int hex, digits = 0;

    t->n = 0;
    if (t->s) t->s[0] = 0;
    if (!scan_look(in, *left, 0, &c)) return scan_fail(in);
    if (c == '+' || c == '-') text_push(t, scan_next(in, left));
    if (scan_word(in, left, t, "inf")) {
        scan_word(in, left, t, "inity");
        return SCAN_MATCH;
    }
    if (scan_word(in, left, t, "nan")) {
        scan_nan_tail(in, left, t);
        return SCAN_MATCH;
    }
    hex = scan_hex_prefix(in, *left, 1);
    expo = hex ? 'p' : 'e';
    if (hex) {
        text_push(t, scan_next(in, left));
        text_push(t, scan_next(in, left));
    }
    while (scan_look(in, *left, 0, &c) && scan_digit(c, hex ? 16u : 10u) >= 0) {
        text_push(t, scan_next(in, left));
        digits++;
    }
    if (scan_look(in, *left, 0, &c) && c == '.') {
        text_push(t, scan_next(in, left));
        while (scan_look(in, *left, 0, &c) && scan_digit(c, hex ? 16u : 10u) >= 0) {
            text_push(t, scan_next(in, left));
            digits++;
        }
    }
    if (!digits) return SCAN_BAD;
    if (scan_look(in, *left, 0, &c) && (c | 0x20) == expo) {
        uint64_t head = 1;
        if (scan_look(in, *left, 1, &c) && (c == '+' || c == '-')) head = 2;
        if (scan_look(in, *left, head, &c) && scan_digit(c, 10) >= 0) {
            for (; head > 0; head--) text_push(t, scan_next(in, left));
            while (scan_look(in, *left, 0, &c) && scan_digit(c, 10) >= 0) text_push(t, scan_next(in, left));
        }
    }
    return SCAN_MATCH;
}

/* Whether the unit `c` is in the set of a %[ field: the format units from..to, with the ranges a-z (a '-' at either end is a character). */
static int scan_set_has(uint64_t fmt, unsigned unit, size_t from, size_t to, unsigned c)
{
    size_t k = from;

    while (k < to) {
        unsigned lo = print_get(fmt, k, unit);
        if (k + 2 < to && print_get(fmt, k + 1, unit) == '-') {
            if (c >= lo && c <= print_get(fmt, k + 2, unit)) return 1;
            k += 3;
        } else {
            if (c == lo) return 1;
            k++;
        }
    }
    return 0;
}

static int scan_take(scan_state *s, uint64_t *dst)
{
    if (!s->args) {
        s->err = E_INVAL;
        return 0;
    }
    *dst = print_arg(&s->args);
    return 1;
}

/* The buffer size of the secure form, in units. Its slot is eight bytes wide, and the low 32 bits are the size. */
static int scan_take_room(scan_state *s, uint64_t *room)
{
    uint64_t v;
    if (!scan_take(s, &v)) return 0;
    *room = (uint32_t)v;
    return 1;
}

/* A field that does not fit its buffer (or a buffer of no size): EINVAL, with the stores so far inside the buffer. */
static int scan_bad_size(scan_state *s)
{
    s->err = E_INVAL;
    return SCAN_BAD;
}

static int scan_done(scan_state *s, int suppress)
{
    s->conv = 1;
    if (!suppress) s->assigned++;
    return SCAN_MATCH;
}

/* One conversion, from the character after its %: the assignment suppression, the width, the length and the conversion character. */
static int scan_directive(scan_state *s)
{
    scan_input *in = &s->in;
    unsigned unit = in->unit, c, length = 0, dest, u = 0;
    uint64_t width = 0, left, dst = 0, value = 0, n, room = 0, cap = UINT64_MAX;
    size_t from = 0, to = 0;
    int suppress = 0, negate = 0, r;

    if (print_get(s->fmt, s->k, unit) == '*') {
        suppress = 1;
        s->k++;
    }
    while ((c = print_get(s->fmt, s->k, unit)) >= '0' && c <= '9') {
        if (width < 0x7fffffff) width = width * 10 + (c - '0');
        s->k++;
    }
    c = print_get(s->fmt, s->k, unit);
    if (c == 'h') {
        length = 'h';
        s->k++;
        if (print_get(s->fmt, s->k, unit) == 'h') {
            length = 'b';
            s->k++;
        }
    } else if (c == 'l') {
        length = 'l';
        s->k++;
        if (print_get(s->fmt, s->k, unit) == 'l') {
            length = 'q';
            s->k++;
        }
    } else if (c == 'L' || c == 'j' || c == 'z' || c == 'Z' || c == 't') {
        length = 'q';
        s->k++;
    } else if (c == 'I' && print_get(s->fmt, s->k + 1, unit) == '6' && print_get(s->fmt, s->k + 2, unit) == '4') {
        length = 'q';
        s->k += 3;
    } else if (c == 'I' && print_get(s->fmt, s->k + 1, unit) == '3' && print_get(s->fmt, s->k + 2, unit) == '2') {
        length = 'w';
        s->k += 3;
    } else if (c == 'I') {
        length = 'q';
        s->k++;
    }
    c = print_get(s->fmt, s->k, unit);
    if (c) s->k++;
    if (c != 'c' && c != 'C' && c != '[' && c != 'n') scan_skip_space(in);
    left = width ? width : UINT64_MAX;
    if ((c == 'c' || c == 'C') && !width) left = 1;

    switch (c) {
    case '%':
        if (!scan_look(in, left, 0, &u)) return scan_fail(in);
        if (u != '%') return SCAN_BAD;
        scan_next(in, &left);
        return SCAN_MATCH;
    case 'n':
        if (!suppress) {
            if (!scan_take(s, &dst)) return SCAN_BAD;
            ss_st(dst, scan_int_size(length), in->pos);
        }
        s->conv = 1;
        return SCAN_MATCH;
    case 'c': case 'C':
        dest = scan_dest_unit(unit, c, length, s->legacy);
        if (!suppress && !scan_take(s, &dst)) return SCAN_BAD;
        if (!suppress && s->secure) {
            if (!scan_take_room(s, &room)) return SCAN_BAD;
            if (room < left) return scan_bad_size(s);
        }
        for (n = 0; left > 0 && scan_look(in, left, 0, &u) && scan_fits(u, unit, dest); n++) {
            u = scan_next(in, &left);
            if (!suppress) ss_st(dst + n * dest, dest, scan_store(u, unit, dest));
        }
        if (left) return scan_fail(in);
        return scan_done(s, suppress);
    case 's': case 'S':
        dest = scan_dest_unit(unit, c, length, s->legacy);
        if (!suppress && !scan_take(s, &dst)) return SCAN_BAD;
        if (!suppress && s->secure) {
            if (!scan_take_room(s, &room)) return SCAN_BAD;
            if (!room) return scan_bad_size(s);
            cap = room - 1;
        }
        for (n = 0; left > 0 && scan_look(in, left, 0, &u) && !scan_is_space(u) && scan_fits(u, unit, dest); n++) {
            if (n == cap) return scan_bad_size(s);
            u = scan_next(in, &left);
            if (!suppress) ss_st(dst + n * dest, dest, scan_store(u, unit, dest));
        }
        if (!n) return scan_fail(in);
        if (!suppress) ss_st(dst + n * dest, dest, 0);
        return scan_done(s, suppress);
    case '[':
        from = s->k;
        if (print_get(s->fmt, from, unit) == '^') {
            negate = 1;
            from++;
        }
        to = from;
        if (print_get(s->fmt, to, unit) == ']') to++;
        while ((u = print_get(s->fmt, to, unit)) != ']') {
            if (!u) return SCAN_BAD;
            to++;
        }
        s->k = to + 1;
        dest = scan_dest_unit(unit, c, length, s->legacy);
        if (!suppress && !scan_take(s, &dst)) return SCAN_BAD;
        if (!suppress && s->secure) {
            if (!scan_take_room(s, &room)) return SCAN_BAD;
            if (!room) return scan_bad_size(s);
            cap = room - 1;
        }
        for (n = 0; left > 0 && scan_look(in, left, 0, &u) && scan_fits(u, unit, dest) && (scan_set_has(s->fmt, unit, from, to, u) != negate); n++) {
            if (n == cap) return scan_bad_size(s);
            u = scan_next(in, &left);
            if (!suppress) ss_st(dst + n * dest, dest, scan_store(u, unit, dest));
        }
        if (!n) return scan_fail(in);
        if (!suppress) ss_st(dst + n * dest, dest, 0);
        return scan_done(s, suppress);
    case 'd': case 'i': case 'u': case 'o': case 'x': case 'X': case 'p':
        r = scan_integer(in, &left, c, &value);
        if (r != SCAN_MATCH) return r;
        if (!suppress) {
            if (!scan_take(s, &dst)) return SCAN_BAD;
            ss_st(dst, c == 'p' ? 8u : scan_int_size(length), value);
        }
        return scan_done(s, suppress);
    case 'e': case 'E': case 'f': case 'F': case 'g': case 'G': case 'a': case 'A':
        r = scan_float_text(in, &left, &s->text);
        if (r != SCAN_MATCH) return r;
        if (s->text.oom) {
            s->err = E_NOMEM;
            return SCAN_BAD;
        }
        if (!suppress) {
            if (!scan_take(s, &dst)) return SCAN_BAD;
            if (length == 'l' || length == 'q') {
                double v = strtod(s->text.s, NULL);
                uint64_t bits;
                memcpy(&bits, &v, sizeof bits);
                ss_st(dst, 8, bits);
            } else {
                float v = strtof(s->text.s, NULL);
                uint32_t bits;
                memcpy(&bits, &v, sizeof bits);
                ss_st(dst, 4, bits);
            }
        }
        return scan_done(s, suppress);
    default:
        return SCAN_BAD;
    }
}

/* The options (R[1]) are the UCRT's internal _CRT_INTERNAL_SCANF_* values. They come from corecrt_internal_stdio.h of the UCRT, which is not in this repository, and
 * they are not checked against a copy of that header here. 0x1 (legacy wide specifiers): a wide scanf stores wide units for %s, %c and %[ without the l modifier,
 * as guest_printf does for the wide print (PRINT_LEGACY_WIDE); without it they store narrow units, as C99 fwscanf does. A narrow scanf is not changed by it.
 * 0x2 (MSVCRT compatibility) changes no argument of this engine. 0x4 (SECURECRT): the secure form, which takes the buffer size after the pointer of %c, %s and
 * %[. Any other bit is ignored, as the print functions ignore theirs. */
enum { SCANF_LEGACY_WIDE = 1, SCANF_LEGACY_MSVCRT = 2, SCANF_SECURECRT = 4 };

static uint64_t scan_engine(unsigned unit, uint64_t buf, uint64_t count, uint64_t fmt, uint64_t args, uint64_t opts)
{
    scan_state s;
    int r = SCAN_MATCH;

    memset(&s, 0, sizeof s);
    s.in.buf = buf;
    s.in.count = count;
    s.in.unit = unit;
    s.fmt = fmt;
    s.args = args;
    s.secure = (opts & SCANF_SECURECRT) != 0;
    s.legacy = (opts & SCANF_LEGACY_WIDE) != 0;
    for (;;) {
        unsigned c = print_get(fmt, s.k, unit), u = 0;
        if (!c) break;
        if (scan_is_space(c)) {
            scan_skip_space(&s.in);
            s.k++;
            continue;
        }
        if (c != '%') {
            if (!scan_look(&s.in, UINT64_MAX, 0, &u)) r = SCAN_INPUT;
            else if (u != c) r = SCAN_BAD;
            else {
                s.in.pos++;
                s.k++;
                continue;
            }
            break;
        }
        s.k++;
        r = scan_directive(&s);
        if (r != SCAN_MATCH) break;
    }
    free(s.text.s);
    if (s.err) return minus_one(s.err);
    if (r == SCAN_INPUT && !s.conv) return (uint64_t)-1;
    return s.assigned;
}

/* The arguments as vsprintf takes them (R[1] options, R[2] buffer, R[8] count, R[9] format, then the locale and the arglist on the stack). A NULL buffer or format
 * and a locale other than the default one are -1 with EINVAL, as for the print functions. */
static void scanf_to_guest(unsigned unit)
{
    uint64_t opts = R[1], buf = R[2], fmt = R[9];

    if (!buf || !fmt || ss_arg(5)) {
        R[0] = minus_one(E_INVAL);
        return;
    }
    R[0] = scan_engine(unit, buf, R[8], fmt, ss_arg(6), opts);
}

void ss_imp___stdio_common_vsscanf(void) { scanf_to_guest(1); }
void ss_imp___stdio_common_vswscanf(void) { scanf_to_guest(2); }
