/* kernel32!GetPrivateProfileStringW (wall ia2-W17 of decision 0171, met again by Help > FL Studio tutorials; decision 0191, PROVISIONAL). See ss_wall_ia2.h.
 * Separate from ss_wall_ia2.c: it reads a file of the virtual volume (CreateFileW, ss_vfs_file_info, CloseHandle), which the other file's tests do not link.
 *
 * Learn (winbase.h, "GetPrivateProfileStringW function"): "Retrieves a string from the specified section in an initialization file"; lpAppName NULL: "copies all section names in the file to the supplied buffer"; lpKeyName NULL: "all key
 * names in the section specified by the lpAppName parameter are copied"; lpDefault: "If the lpKeyName key cannot be found ... copies the default string"; NULL default = ""; "The function inserts a null character in the
 * lpReturnedString buffer to strip any trailing blanks" of the default; nSize in characters; lpFileName without a full path: "the system searches for the file in the Windows directory"; the return value is "the number of characters
 * copied to the buffer, not including the terminating null character"; with both names given and a buffer that is too small "the string is truncated and followed by a null character, and the return value is equal to nSize minus
 * one"; with a NULL name and a too small buffer "the last string is truncated and followed by two null characters ... equal to nSize minus two"; "In the event the initialization file specified by lpFileName is not found, or
 * contains invalid values, this function will set errorno with a value of '0x2' (File Not Found)"; "If the string associated with lpKeyName is enclosed in single or double quotation marks, the marks are discarded";
 * "not case-sensitive"; the file form is "[section]" lines and "key=string" lines. The registry's IniFileMapping (the page's lookup step 1) maps nothing in the virtual registry, so the file on the volume is read.
 * Choices without a source (S-ia2-ini-*): (1) a line is a section header when its first non-blank character is '[' and it has a ']' (the name is the text between, trimmed); a key line has an '=' (the name is the text before the first
 * '=' trimmed, the value the text after it trimmed of blanks and tabs); a line whose first non-blank character is ';' is a comment; the FIRST matching key of the FIRST matching section answers; (2) the text of the file is UTF-8 (a byte-order mark EF BB BF, or bytes that are valid UTF-8), UTF-16LE or UTF-16BE (a byte-order mark FF FE or FE FF), else CP1252 (the ANSI code page of the
 * product; S-ia2-ini-codepage, a choice: the page does not name the code page of a file without a byte-order mark). A file is read into memory whatever its size that size_t holds (a larger one is a read error,
 * the default answers). A NULL buffer or nSize below 3 stops by name (the page gives no behaviour for them). */
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_imports.h"
#include "ss_env.h"
#include "ss_host.h"
#include "ss_vfs.h"
#include "ss_wall_ia2.h"

/* weak: a link without ss_win.c has no window-API trace (ss_win.c) */
int ss_win_api_trace_on(void) __attribute__((weak));

static int lc(int c) { return c >= 'A' && c <= 'Z' ? c + 32 : c; }
static int is_blank(int c) { return c == ' ' || c == '\t'; }

/* count elements of sz bytes and extra bytes, or NULL when that does not fit size_t (32 bits on wasm32, ss_host.h) or the host has no memory */
static void *ini_malloc(size_t count, size_t sz, size_t extra)
{
    if (count > (SIZE_MAX - extra) / sz) return NULL;
    return malloc(count * sz + extra);
}

/* The text of a file is UTF-16 inside this module (see the header comment, (2)): a file is UTF-8, UTF-16LE, UTF-16BE or CP1252, and ini_encode writes the
 * same kind back. A UTF-8 byte-order mark whose bytes are not UTF-8 makes the file CP1252, its bytes as characters (the same bytes come back). */
enum { INI_UTF8, INI_CP1252, INI_U16LE, INI_U16BE };
typedef struct { int mode; int bom; } ini_enc;
typedef struct { uint16_t *p; size_t n, cap; } ini_buf;

static const uint16_t cp1252_hi[32] = {
    0x20AC, 0x0081, 0x201A, 0x0192, 0x201E, 0x2026, 0x2020, 0x2021, 0x02C6, 0x2030, 0x0160, 0x2039, 0x0152, 0x008D, 0x017D, 0x008F,
    0x0090, 0x2018, 0x2019, 0x201C, 0x201D, 0x2022, 0x2013, 0x2014, 0x02DC, 0x2122, 0x0161, 0x203A, 0x0153, 0x009D, 0x017E, 0x0178,
};

static uint16_t cp1252_unit(uint8_t b) { return b >= 0x80 && b < 0xA0 ? cp1252_hi[b - 0x80] : b; }

static uint8_t cp1252_byte(uint16_t c)
{
    size_t k;

    if (c < 0x80 || (c >= 0xA0 && c <= 0xFF)) return (uint8_t)c;
    for (k = 0; k < 32; k++) if (cp1252_hi[k] == c) return (uint8_t)(0x80 + k);
    return '?';
}

/* the UTF-8 bytes s[0..n) as units into o (a four-byte sequence is two units); 0 when they are not UTF-8 (the overlong forms, the surrogates and the values above U+10FFFF are refused) */
static int utf8_units(const uint8_t *s, size_t n, uint16_t *o, size_t *k)
{
    size_t i = 0;

    while (i < n) {
        uint32_t c = s[i], cp;
        size_t len, j;

        if (c < 0x80) {
            o[(*k)++] = (uint16_t)c;
            i++;
            continue;
        }
        if (c >= 0xC2 && c <= 0xDF) { len = 2; cp = c & 0x1Fu; }
        else if (c >= 0xE0 && c <= 0xEF) { len = 3; cp = c & 0x0Fu; }
        else if (c >= 0xF0 && c <= 0xF4) { len = 4; cp = c & 0x07u; }
        else return 0;
        if (n - i < len) return 0;
        for (j = 1; j < len; j++) {
            if ((s[i + j] & 0xC0) != 0x80) return 0;
            cp = (cp << 6) | (s[i + j] & 0x3Fu);
        }
        if ((len == 3 && (cp < 0x800 || (cp >= 0xD800 && cp <= 0xDFFF))) || (len == 4 && (cp < 0x10000 || cp > 0x10FFFF))) return 0;
        if (cp >= 0x10000) {
            o[(*k)++] = (uint16_t)(0xD800 + ((cp - 0x10000) >> 10));
            o[(*k)++] = (uint16_t)(0xDC00 + ((cp - 0x10000) & 0x3FFu));
        } else {
            o[(*k)++] = (uint16_t)cp;
        }
        i += len;
    }
    return 1;
}

/* the units of the file bytes in (a byte-order mark is not a unit); tn is their count; e tells how the file is written */
static uint16_t *ini_decode(const uint8_t *in, size_t n, size_t *tn, ini_enc *e)
{
    uint16_t *t = ini_malloc(n, sizeof *t, sizeof *t);
    size_t i = 0, k = 0;

    if (t == NULL) ss_stop("GetPrivateProfileStringW", "out of memory for the text of an initialization file");
    e->mode = INI_CP1252;
    e->bom = 0;
    if (n >= 2 && in[0] == 0xFF && in[1] == 0xFE) { e->mode = INI_U16LE; e->bom = 1; i = 2; }
    else if (n >= 2 && in[0] == 0xFE && in[1] == 0xFF) { e->mode = INI_U16BE; e->bom = 1; i = 2; }
    else if (n >= 3 && in[0] == 0xEF && in[1] == 0xBB && in[2] == 0xBF) { e->mode = INI_UTF8; e->bom = 1; i = 3; }
    if (e->mode == INI_U16LE || e->mode == INI_U16BE) {
        /* a malformed file with an odd trailing byte: that byte is not a unit, so it is dropped (a rewrite does not keep it) */
        for (; i + 1 < n; i += 2) t[k++] = e->mode == INI_U16LE ? (uint16_t)(in[i] | in[i + 1] << 8) : (uint16_t)(in[i] << 8 | in[i + 1]);
    } else if (utf8_units(in + i, n - i, t, &k)) {
        e->mode = INI_UTF8;
    } else {
        e->mode = INI_CP1252;
        e->bom = 0;
        for (k = 0; k < n; k++) t[k] = cp1252_unit(in[k]);
    }
    *tn = k;
    return t;
}

/* the file bytes of the units t[0..tn) in the mode of e (with its byte-order mark); *outn is the count */
static uint8_t *ini_encode(const uint16_t *t, size_t tn, ini_enc e, size_t *outn)
{
    uint8_t *o = ini_malloc(tn, 3, 4), *p = o;
    size_t i;

    if (o == NULL) return NULL;
    if (e.bom && e.mode == INI_UTF8) { *p++ = 0xEF; *p++ = 0xBB; *p++ = 0xBF; }
    else if (e.bom && e.mode == INI_U16LE) { *p++ = 0xFF; *p++ = 0xFE; }
    else if (e.bom && e.mode == INI_U16BE) { *p++ = 0xFE; *p++ = 0xFF; }
    for (i = 0; i < tn; i++) {
        uint16_t c = t[i];
        uint32_t cp = c;

        if (e.mode == INI_U16LE) { *p++ = c & 0xFF; *p++ = c >> 8; }
        else if (e.mode == INI_U16BE) { *p++ = c >> 8; *p++ = c & 0xFF; }
        else if (e.mode == INI_CP1252) { *p++ = cp1252_byte(c); }
        else {
            if (c >= 0xD800 && c <= 0xDBFF && i + 1 < tn && t[i + 1] >= 0xDC00 && t[i + 1] <= 0xDFFF) cp = 0x10000 + ((c - 0xD800u) << 10) + (t[++i] - 0xDC00u);
            else if (c >= 0xD800 && c <= 0xDFFF) cp = 0xFFFD;
            if (cp < 0x80) { *p++ = (uint8_t)cp; }
            else if (cp < 0x800) { *p++ = (uint8_t)(0xC0 | cp >> 6); *p++ = (uint8_t)(0x80 | (cp & 0x3F)); }
            else if (cp < 0x10000) { *p++ = (uint8_t)(0xE0 | cp >> 12); *p++ = (uint8_t)(0x80 | ((cp >> 6) & 0x3F)); *p++ = (uint8_t)(0x80 | (cp & 0x3F)); }
            else { *p++ = (uint8_t)(0xF0 | cp >> 18); *p++ = (uint8_t)(0x80 | ((cp >> 12) & 0x3F)); *p++ = (uint8_t)(0x80 | ((cp >> 6) & 0x3F)); *p++ = (uint8_t)(0x80 | (cp & 0x3F)); }
        }
    }
    *outn = (size_t)(p - o);
    return o;
}

/* does the UTF-16 string w (NUL-terminated) equal the units [s, s+n) ignoring the case of ASCII letters? */
static int name_eq(const uint16_t *w, const uint16_t *s, size_t n)
{
    size_t i;

    for (i = 0; i < n; i++) if (w[i] == 0 || lc(w[i]) != lc(s[i])) return 0;
    return w[n] == 0;
}

typedef struct { uint16_t *out; uint32_t cap; uint32_t len; int trunc; } outbuf;

/* append the units [s, s+n) and a NUL (a multi-string element) */
static void put_elem(outbuf *o, const uint16_t *s, size_t n)
{
    size_t i;

    for (i = 0; i < n; i++) {
        if (o->len + 3u > o->cap) { o->trunc = 1; return; }
        o->out[o->len++] = s[i];
    }
    if (o->len + 2u > o->cap) { o->trunc = 1; return; }
    o->out[o->len++] = 0;
}

static size_t ini_get_units(const uint16_t *data, size_t n, const uint16_t *app, const uint16_t *key, const uint16_t *def, uint16_t *out, uint32_t nsize)
{
    size_t pos = 0;
    int in_sec = 0;                 /* inside a section that matches lpAppName */
    int sec_done = 0;               /* the key listing of the first matching section is finished */
    const uint16_t *val = NULL;
    size_t vlen = 0;
    int found = 0;
    outbuf o = { out, nsize, 0, 0 };

    while (pos < n) {
        size_t ls = pos, le, a, b;
        while (pos < n && data[pos] != '\n') pos++;
        le = pos;
        if (pos < n) pos++;
        if (le > ls && data[le - 1] == '\r') le--;
        while (ls < le && is_blank(data[ls])) ls++;
        if (ls >= le || data[ls] == ';') continue;
        if (data[ls] == '[') {
            for (a = ls + 1; a < le && data[a] != ']'; a++) {}
            if (a < le) {
                const uint16_t *s = data + ls + 1;
                size_t sn = a - ls - 1;
                while (sn && is_blank(s[0])) { s++; sn--; }
                while (sn && is_blank(s[sn - 1])) sn--;
                if (app == NULL) put_elem(&o, s, sn);
                if (in_sec) sec_done = 1;
                in_sec = app != NULL && !sec_done && name_eq(app, s, sn);
                continue;
            }
        }
        if (!in_sec || app == NULL) continue;
        for (a = ls; a < le && data[a] != '='; a++) {}
        if (a >= le) continue;
        b = a;
        while (b > ls && is_blank(data[b - 1])) b--;
        if (key == NULL) {
            put_elem(&o, data + ls, b - ls);
            continue;
        }
        if (!found && name_eq(key, data + ls, b - ls)) {
            size_t vs = a + 1, ve = le;
            while (vs < ve && is_blank(data[vs])) vs++;
            while (ve > vs && is_blank(data[ve - 1])) ve--;
            if (ve - vs >= 2 && (data[vs] == '"' || data[vs] == '\'') && data[ve - 1] == data[vs]) { vs++; ve--; }
            val = data + vs;
            vlen = ve - vs;
            found = 1;
        }
    }
    if (app == NULL || key == NULL) {
        if (o.len == 0 && !o.trunc) { out[0] = 0; out[1] = 0; return 0; }   /* nothing listed: two NULs (the page is silent; an empty multi-string) */
        if (o.trunc) {
            /* the last string is truncated and followed by two NULs: nsize - 2 characters are the content */
            out[nsize - 2] = 0; out[nsize - 1] = 0;
            return nsize - 2u;
        }
        out[o.len] = 0;
        return o.len;
    }
    if (found) {
        size_t k;
        if (vlen > nsize - 1u) vlen = nsize - 1u;
        for (k = 0; k < vlen; k++) out[k] = val[k];
        out[vlen] = 0;
        return vlen;
    }
    {
        size_t dl = 0, k;
        if (def != NULL) { while (def[dl]) dl++; while (dl && (def[dl - 1] == ' ' || def[dl - 1] == '\t')) dl--; }
        if (dl > nsize - 1u) dl = nsize - 1u;
        for (k = 0; k < dl; k++) out[k] = def[k];
        out[dl] = 0;
        return dl;
    }
}

size_t ss_ia2_ini_get(const uint8_t *bytes, size_t bn, const uint16_t *app, const uint16_t *key, const uint16_t *def, uint16_t *out, uint32_t nsize)
{
    ini_enc e;
    size_t n, r;
    uint16_t *text = ini_decode(bytes, bn, &n, &e);

    r = ini_get_units(text, n, app, key, def, out, nsize);
    free(text);
    return r;
}

static uint64_t va_of(const void *p) { return (uint64_t)(uintptr_t)p; }

void ss_imp_GetPrivateProfileStringW(void)
{
    static const char api[] = "GetPrivateProfileStringW";
    uint64_t app_g = R[1], key_g = R[2], def_g = R[8], out_g = R[9], file_g;
    uint32_t nsize;
    uint16_t *app = NULL, *key = NULL, *def = NULL, *file = NULL, *buf;
    size_t n, fl = 0, k;
    const uint8_t *data = NULL;
    uint64_t size = 0, h, saved[16], st[8] = { 0 };
    unsigned cr = 0, cw = 0;
    int have = 0;
    uint8_t *loaded = NULL;
    size_t ret = 0;
    int readfail = 0;

    {
        uint64_t sp = R[4];
        nsize = (uint32_t)ss_ld(sp + 8u + 8u * 4u, 8);
        file_g = ss_ld(sp + 8u + 8u * 5u, 8);
    }
    if (out_g == 0 || nsize < 3u) ss_stop(api, "lpReturnedString is NULL or nSize is below 3: the page gives no behaviour");
    if (file_g == 0) ss_stop(api, "lpFileName is NULL: the page gives no behaviour");
    {   /* read the UTF-16 strings of the guest */
        #define RD(g, dst) do { if ((g) != 0) { size_t m = 0; while (ss_ld((g) + 2u * m, 2) != 0) { if (++m > 600u) ss_stop(api, "a string longer than 600 characters is not modelled"); } \
            (dst) = malloc((m + 1) * 2); for (k = 0; k <= m; k++) (dst)[k] = (uint16_t)ss_ld((g) + 2u * k, 2); } } while (0)
        RD(app_g, app); RD(key_g, key); RD(def_g, def);
        RD(file_g, file);
        #undef RD
    }
    if (ss_win_api_trace_on && ss_win_api_trace_on()) {
        fprintf(stderr, "window-api: GetPrivateProfileStringW [");
        for (k = 0; app && app[k]; k++) fputc(app[k] >= 0x20 && app[k] < 0x7f && app[k] != '"' ? (int)app[k] : '?', stderr);
        fprintf(stderr, "] ");
        for (k = 0; key && key[k]; k++) fputc(key[k] >= 0x20 && key[k] < 0x7f && key[k] != '"' ? (int)key[k] : '?', stderr);
        fprintf(stderr, " file=");
        for (k = 0; file[k]; k++) fputc(file[k] >= 0x20 && file[k] < 0x7f && file[k] != '"' ? (int)file[k] : '?', stderr);
        fputc('\n', stderr);
    }
    /* the Windows directory for a name with no path (the page) */
    for (fl = 0; file[fl]; fl++) {}
    {
        int has_path = 0;
        for (k = 0; k < fl; k++) if (file[k] == '\\' || file[k] == '/' || file[k] == ':') has_path = 1;
        n = fl + (has_path ? 0u : 11u);
        buf = malloc((n + 1) * 2);
        if (!has_path) { static const char pre[] = "C:\\Windows\\"; for (k = 0; k < 11; k++) buf[k] = (uint16_t)pre[k]; memcpy(buf + 11, file, (fl + 1) * 2); }
        else memcpy(buf, file, (fl + 1) * 2);
    }
    memcpy(saved, R, sizeof saved);
    R[1] = va_of(buf); R[2] = 0x80000000u; R[8] = 3; R[9] = 0; st[5] = 3; st[6] = 0x80; st[7] = 0; R[4] = va_of(st); R[0] = 0;
    ss_imp_CreateFileW();
    h = R[0];
    memcpy(R, saved, sizeof saved);
    if (h != UINT64_MAX && h != 0) {
        if (!ss_vfs_file_info(api, h, &data, &size, &cr, &cw) || !(cr) || !ss_host_size_fits(size)) readfail = 1;   /* a handle opened for reading that the volume will not read, or a file size that size_t does not hold: a read error, the default text answers (L-106, ADR-010: no stop) */
        else {
            if (size && !data) {
                loaded = malloc((size_t)size);
                if (loaded && ss_vfs_file_read_at(api, h, 0, loaded, (size_t)size)) data = loaded;
                else readfail = 1;   /* a host read error: the file counts as not read, the default text answers (L-106, ADR-010: no stop) */
            }
            have = !readfail;
        }
    }
    {
        uint16_t *tmp = (uint64_t)nsize + 2u <= SIZE_MAX / sizeof(uint16_t) ? calloc((size_t)nsize + 2u, sizeof(uint16_t)) : NULL;
        size_t r2;

        if (tmp == NULL) ss_stop(api, "out of memory");
        r2 = ss_ia2_ini_get(have ? data : (const uint8_t *)"", have ? (size_t)size : 0u, app, key, def, tmp, nsize);
        size_t total = (app == NULL || key == NULL) ? r2 + 2u : r2 + 1u;
        if (total > nsize) total = nsize;
        for (k = 0; k < total; k++) ss_st(out_g + 2u * k, 2, tmp[k]);
        free(tmp);
        ret = r2;
    }
    if (h != UINT64_MAX && h != 0) {
        memcpy(saved, R, sizeof saved);
        R[1] = h;
        ss_imp_CloseHandle();
        memcpy(R, saved, sizeof saved);
    }
    if (!have) ss_set_last_error(readfail ? 30 : 2);   /* the page: not found -> 0x2; a read that the host failed -> ERROR_READ_FAULT */
    R[0] = ret;
    free(app); free(key); free(def); free(file); free(buf); free(loaded);
}

/* ---- kernel32!GetPrivateProfileIntA (Issue #1512: LAMEenc_x64.dll's beInitStream reads Debug / WriteLogFile of lame_enc.ini, a file that the volume does not have) ----
 * UINT f(LPCSTR lpAppName rcx, LPCSTR lpKeyName rdx, INT nDefault r8d, LPCSTR lpFileName r9). Learn (winbase.h, "GetPrivateProfileIntA function"): "Retrieves an integer associated with a key in the specified section of an initialization file";
 * the return value is "the integer equivalent of the string following the specified key name in the specified initialization file. If the key is not found, the return value is the specified default value"; lpFileName: "If this parameter does not contain a full path to the file, the system searches for the file in the Windows directory".
 * Choices without a source (S-ia2-profile-int): the file, the lookup and the error code are GetPrivateProfileStringW's (the same code runs), and the default text of the call is nDefault in decimal, so a key that is not found answers nDefault as the page says;
 * the text found is read as a decimal integer (blanks, an optional sign, then digits; no digit gives 0, as atoi does; the value wraps to 32 bits). The names are ANSI: a byte of 0x80 or above is its CP1252 character (S-ia2-ini-codepage). */
static uint16_t *ansi_name(const char *api, uint64_t p)
{
    size_t m = 0, k;
    uint16_t *d;

    if (p == 0) ss_stop(api, "a name is NULL: the page gives no behaviour");
    while (ss_ld(p + m, 1) != 0) {
        if (++m > 600u) ss_stop(api, "a name longer than 600 characters is not modelled");
    }
    d = malloc((m + 1) * 2);
    for (k = 0; k <= m; k++) d[k] = cp1252_unit((uint8_t)ss_ld(p + k, 1));
    return d;
}

void ss_imp_GetPrivateProfileIntA(void)
{
    static const char api[] = "GetPrivateProfileIntA";
    uint16_t *app = ansi_name(api, R[1]), *key = ansi_name(api, R[2]), *file = ansi_name(api, R[9]);
    uint16_t dtext[16], out[32] = { 0 };
    uint64_t saved[16], st[8] = { 0 };
    char dbuf[16];
    size_t k = 0, cap = sizeof out / sizeof out[0];
    uint32_t v = 0;
    int neg = 0;

    snprintf(dbuf, sizeof dbuf, "%d", (int)(int32_t)R[8]);
    for (k = 0; dbuf[k]; k++) dtext[k] = (uint16_t)dbuf[k];
    dtext[k] = 0;
    st[5] = cap;
    st[6] = va_of(file);
    memcpy(saved, R, sizeof saved);
    R[1] = va_of(app); R[2] = va_of(key); R[8] = va_of(dtext); R[9] = va_of(out); R[4] = va_of(st);
    ss_imp_GetPrivateProfileStringW();
    memcpy(R, saved, sizeof saved);
    k = 0;
    while (k + 1 < cap && (out[k] == ' ' || out[k] == '\t')) k++;
    if (k + 1 < cap && (out[k] == '+' || out[k] == '-')) neg = out[k++] == '-';
    while (k + 1 < cap && out[k] >= '0' && out[k] <= '9') v = v * 10u + (uint32_t)(out[k++] - '0');
    R[0] = neg ? 0u - v : v;
    free(app); free(key); free(file);
}

/* ---- kernel32!WritePrivateProfileStringW (wall ia2-W30: the Help "Internet links" write after they read) ----
 * BOOL f(LPCWSTR lpAppName rcx, LPCWSTR lpKeyName rdx, LPCWSTR lpString r8, LPCWSTR lpFileName r9). Learn (winbase.h, "WritePrivateProfileStringW function"): "Copies a string into the specified section of an initialization file";
 * lpAppName "the name of the section to which the string will be copied. If the section does not exist, it is created"; lpKeyName "the name of the key to be associated with a string. If the key does not exist in the specified
 * section, it is created. If this parameter is NULL, the entire section, including all entries within the section, is deleted"; lpString "A null-terminated string to be written to the file. If this parameter is NULL, the key
 * pointed to by the lpKeyName parameter is deleted"; lpFileName: a name without a full path is the Windows directory's; "If the file was created using Unicode characters, the function writes Unicode characters to the file.
 * Otherwise, the function writes ANSI characters"; a nonzero return value means success. The file is created when it does not exist (the page: "If the file does not exist, the function creates it", read from the Remarks).
 * Choices without a source (S-ia2-ini-write): the text is ASCII with CR LF line ends; a key that exists is rewritten as `key=string` in the first section of that name (the key's spelling of THIS call); a new key is appended after
 * the last line of its section; a new section is appended at the end of the file after one empty line; the other lines are kept byte for byte. The file keeps its encoding (ini_decode); a NULL lpAppName stops by name. */
typedef struct { size_t s, e, t; int kind; size_t ns, ne; } ini_line;   /* [s, e) the text, [e, t) its line end; kind 1 = [section] header (name [ns, ne)), 2 = key line (name [ns, ne)), 0 = other */

static void ini_push(ini_buf *b, uint16_t c)
{
    if (b->n == b->cap) {
        size_t cap = b->cap ? b->cap * 2 : 256;
        uint16_t *p = b->cap > SIZE_MAX / (2 * sizeof(uint16_t)) ? NULL : realloc(b->p, cap * sizeof(uint16_t));

        if (p == NULL) ss_stop("WritePrivateProfileStringW", "out of memory for the new initialization file");
        b->p = p;
        b->cap = cap;
    }
    b->p[b->n++] = c;
}

/* the new text of the units in[0..n) in ob (the lines are the units; a new line is CR LF) */
static void ini_put_units(const uint16_t *in, size_t n, const uint16_t *app, const uint16_t *key, const uint16_t *str, ini_buf *ob)
{
    ini_line *L = ini_malloc(n, sizeof *L, 2 * sizeof *L);
    size_t nl = 0, pos = 0, i, hs = (size_t)-1, he, kl = 0, sl = 0, al = 0, kidx = (size_t)-1, ins = (size_t)-1;

    if (L == NULL) ss_stop("WritePrivateProfileStringW", "out of memory for the lines of the initialization file");
    for (i = 0; app[i]; i++) al++;
    if (key) for (i = 0; key[i]; i++) kl++;
    if (str) for (i = 0; str[i]; i++) sl++;
    while (pos < n) {
        ini_line *l = &L[nl++];
        size_t b, a;
        l->s = pos;
        while (pos < n && in[pos] != '\n') pos++;
        l->e = pos;
        if (pos < n) pos++;
        l->t = pos;
        if (l->e > l->s && in[l->e - 1] == '\r') l->e--;
        l->kind = 0; l->ns = l->ne = 0;
        b = l->s;
        while (b < l->e && is_blank(in[b])) b++;
        if (b < l->e && in[b] == '[') {
            for (a = b + 1; a < l->e && in[a] != ']'; a++) {}
            if (a < l->e) {
                l->ns = b + 1; l->ne = a;
                while (l->ns < l->ne && is_blank(in[l->ns])) l->ns++;
                while (l->ne > l->ns && is_blank(in[l->ne - 1])) l->ne--;
                l->kind = 1;
            }
        } else if (b < l->e && in[b] != ';') {
            for (a = b; a < l->e && in[a] != '='; a++) {}
            if (a < l->e) { l->ns = b; l->ne = a; while (l->ne > l->ns && is_blank(in[l->ne - 1])) l->ne--; l->kind = 2; }
        }
    }
    for (i = 0; i < nl; i++) if (L[i].kind == 1 && name_eq(app, in + L[i].ns, L[i].ne - L[i].ns)) { hs = i; break; }
    he = nl;
    if (hs != (size_t)-1) {
        for (i = hs + 1; i < nl; i++) if (L[i].kind == 1) { he = i; break; }
        if (key != NULL) {
            ins = hs;
            for (i = hs + 1; i < he; i++) {
                if (L[i].kind == 2 && kidx == (size_t)-1 && name_eq(key, in + L[i].ns, L[i].ne - L[i].ns)) kidx = i;
                if (L[i].e > L[i].s) ins = i;           /* the last non-empty line of the section */
            }
        }
    }
    #define EMIT(c) ini_push(ob, (uint16_t)(c))
    #define EMIT_KV() do { for (i = 0; i < kl; i++) EMIT(key[i]); EMIT('='); for (i = 0; i < sl; i++) EMIT(str[i]); EMIT('\r'); EMIT('\n'); } while (0)
    {
        size_t li;
        for (li = 0; li < nl; li++) {
            if (hs != (size_t)-1 && key == NULL && li >= hs && li < he) continue;          /* lpKeyName NULL: the whole section goes */
            if (li == kidx) {
                if (str != NULL) EMIT_KV();                                                  /* replaced (lpString NULL: deleted) */
            } else {
                for (i = L[li].s; i < L[li].e; i++) EMIT(in[i]);
                if (L[li].t > L[li].e) { EMIT('\r'); EMIT('\n'); }
                else if (li + 1 < nl || (key != NULL && str != NULL && kidx == (size_t)-1 && li == ins)) { EMIT('\r'); EMIT('\n'); }   /* the last line had no line end: give it one before something follows */
            }
            if (li == ins && kidx == (size_t)-1 && key != NULL && str != NULL) EMIT_KV();     /* a new key after the last non-empty line of its section */
        }
        if (hs == (size_t)-1 && key != NULL && str != NULL) {                               /* a new section at the end, after one empty line */
            if (nl > 0) { EMIT('\r'); EMIT('\n'); }
            EMIT('['); for (i = 0; i < al; i++) EMIT(app[i]); EMIT(']'); EMIT('\r'); EMIT('\n');
            EMIT_KV();
        }
    }
    #undef EMIT_KV
    #undef EMIT
    free(L);
}

/* the new file for the write: its bytes in the encoding of the old file (an empty file or one whose bytes are UTF-8 is UTF-8, see ini_decode); *outn is the count */
uint8_t *ss_ia2_ini_put(const uint8_t *in, size_t n, const uint16_t *app, const uint16_t *key, const uint16_t *str, size_t *outn)
{
    ini_enc e;
    size_t tn;
    uint16_t *text = ini_decode(in, n, &tn, &e);
    ini_buf ob = { NULL, 0, 0 };
    uint8_t *bytes;

    ini_put_units(text, tn, app, key, str, &ob);
    bytes = ini_encode(ob.p, ob.n, e, outn);
    free(text);
    free(ob.p);
    return bytes;
}

void ss_imp_WritePrivateProfileStringW(void)
{
    static const char api[] = "WritePrivateProfileStringW";
    uint64_t app_g = R[1], key_g = R[2], str_g = R[8], file_g = R[9], h, saved[16], st[8] = { 0 };
    uint16_t *app = NULL, *key = NULL, *str = NULL, *file = NULL, *buf;
    uint8_t *old = NULL, *out;
    size_t n, fl = 0, k, oldn = 0, outn;
    const uint8_t *data = NULL;
    uint64_t size = 0;
    unsigned cr = 0, cw = 0;
    int ok = 1, readfail = 0;

    /* The page: "If all parameters are NULL, the function flushes the cache" and the setup recipe calls it with the first three NULL and the file name; "if it flushes the cached version of the most recently accessed initialization file,
     * the return value is zero". This runtime keeps no cache (every call reads the file), so a flush has nothing to do: 0, nothing written, the last error left alone (the page gives none for the flush: S-ia2-ini-flush-lasterror). */
    if (app_g == 0 && key_g == 0 && str_g == 0) { R[0] = 0; return; }
    if (app_g == 0) ss_stop(api, "lpAppName is NULL but lpKeyName or lpString is not: the page defines a NULL lpAppName only for the flush of the cache (all of them NULL)");   /* decision 0209: soft: zero ("If the function fails, the return value is zero") and ERROR_INVALID_PARAMETER; the page is silent about this input, the failure value is its general one (S-crash1-9) */
    if (file_g == 0) ss_stop(api, "lpFileName is NULL for a write: the page gives no behaviour");   /* decision 0209: soft, as above */
    #define RD(g, dst) do { if ((g) != 0) { size_t m = 0; while (ss_ld((g) + 2u * m, 2) != 0) { if (++m > 600u) ss_stop(api, "a string longer than 600 characters is not modelled"); } \
        (dst) = malloc((m + 1) * 2); for (k = 0; k <= m; k++) (dst)[k] = (uint16_t)ss_ld((g) + 2u * k, 2); } } while (0)
    RD(app_g, app); RD(key_g, key); RD(str_g, str); RD(file_g, file);
    #undef RD
    for (fl = 0; file[fl]; fl++) {}
    {
        int has_path = 0;
        for (k = 0; k < fl; k++) if (file[k] == '\\' || file[k] == '/' || file[k] == ':') has_path = 1;
        n = fl + (has_path ? 0u : 11u);
        buf = malloc((n + 1) * 2);
        if (!has_path) { static const char pre[] = "C:\\Windows\\"; for (k = 0; k < 11; k++) buf[k] = (uint16_t)pre[k]; memcpy(buf + 11, file, (fl + 1) * 2); }
        else memcpy(buf, file, (fl + 1) * 2);
    }
    /* read the file, when it exists */
    memcpy(saved, R, sizeof saved);
    R[1] = va_of(buf); R[2] = 0x80000000u; R[8] = 3; R[9] = 0; st[5] = 3; st[6] = 0x80; st[7] = 0; R[4] = va_of(st); R[0] = 0;
    ss_imp_CreateFileW();
    h = R[0];
    memcpy(R, saved, sizeof saved);
    if (h != UINT64_MAX && h != 0) {
        if (!ss_vfs_file_info(api, h, &data, &size, &cr, &cw) || !cr || !ss_host_size_fits(size)) readfail = 1;   /* a handle opened for reading that the volume will not read, or a file that size_t does not hold: a read error (L-106, ADR-010: no stop) */
        else {
            oldn = (size_t)size;
            old = ini_malloc(oldn, 1, 1);
            if (!old) ss_stop(api, "out of memory");
            readfail = oldn && !ss_vfs_file_read_at(api, h, 0, old, oldn);
        }
        memcpy(saved, R, sizeof saved);
        R[1] = h;
        ss_imp_CloseHandle();
        memcpy(R, saved, sizeof saved);
        if (readfail) {   /* a host read error: the file is not rewritten (its other lines would be lost); the call fails with ERROR_READ_FAULT (L-106, ADR-010: no stop) */
            free(app); free(key); free(str); free(file); free(buf); free(old);
            ss_set_last_error(30);
            R[0] = 0;
            return;
        }
    }
    out = ss_ia2_ini_put(old ? old : (const uint8_t *)"", oldn, app, key, str, &outn);
    if (out == NULL) ss_stop(api, "out of memory");
    /* write it back (CREATE_ALWAYS) */
    memcpy(saved, R, sizeof saved);
    R[1] = va_of(buf); R[2] = 0x40000000u; R[8] = 0; R[9] = 0; st[5] = 2; st[6] = 0x80; st[7] = 0; R[4] = va_of(st); R[0] = 0;
    ss_imp_CreateFileW();
    h = R[0];
    memcpy(R, saved, sizeof saved);
    if (h == UINT64_MAX || h == 0) {
        ok = 0;            /* the error code was set by CreateFileW */
    } else {
        uint32_t wr = 0;
        memcpy(saved, R, sizeof saved);
        R[1] = h; R[2] = va_of(out); R[8] = outn; R[9] = va_of(&wr); st[5] = 0; R[4] = va_of(st); R[0] = 0;
        ss_imp_WriteFile();
        if (R[0] == 0 || wr != outn) ok = 0;
        R[1] = h;
        ss_imp_CloseHandle();
        if (R[0] == 0) ok = 0;   /* the close commits the file: a failed commit (Issue #2250, the OPFS flush) is not a written file */
        memcpy(R, saved, sizeof saved);
    }
    free(app); free(key); free(str); free(file); free(buf); free(old); free(out);
    R[0] = ok ? 1u : 0u;
}
