/* External URL bridge for shell32!ShellExecuteW / ShellExecuteA / ShellExecuteExW:
 * Accepts direct http:// and https:// URIs as well as .url [InternetShortcut] files in the virtual volume (VFS),
 * validates the scheme and characters strictly, emits one single-line `ss-open-url: <url>\n` marker on stderr,
 * and signals the caller to return HINSTANCE 42 (> 32). */
#pragma once

#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"

/* Weak reference to ss_vfs.c: standalone unit tests that do not link ss_vfs.c still link cleanly. */
extern int ss_vfs_peek_file(const uint16_t *wpath, const uint8_t **data, uint64_t *size) __attribute__((weak));
extern int ss_vfs_path_read(const uint16_t *wpath, uint64_t off, void *dst, size_t len, uint64_t *size) __attribute__((weak));

#define SS_OPEN_URL_MAX 2048u
#define SS_OPEN_URL_HINST 42u

static inline char ss_url_ascii_lower(uint32_t c)
{
    if (c >= 'A' && c <= 'Z') return (char)(c + ('a' - 'A'));
    return (char)c;
}

static inline int ss_url_verb_allows_open_w(uint64_t lpOp)
{
    static const char want[] = "open";
    size_t i = 0;

    if (lpOp == 0) return 1;
    for (; i < 8; i++) {
        uint16_t c = (uint16_t)ss_ld(lpOp + 2u * i, 2);
        if (c == 0) return i == 0 || i == 4;
        if (i >= 4 || ss_url_ascii_lower(c) != want[i]) return 0;
    }
    return 0;
}

static inline int ss_url_verb_allows_open_a(uint64_t lpOp)
{
    static const char want[] = "open";
    size_t i = 0;

    if (lpOp == 0) return 1;
    for (; i < 8; i++) {
        uint8_t c = (uint8_t)ss_ld(lpOp + i, 1);
        if (c == 0) return i == 0 || i == 4;
        if (i >= 4 || ss_url_ascii_lower(c) != want[i]) return 0;
    }
    return 0;
}

/* Validates an ASCII/UTF-8 candidate URL in-place into `out` (normalized lowercase scheme, no control chars/whitespace/quotes).
 * Returns 1 if valid http:// or https:// URL with non-empty authority, else 0. */
static inline int ss_url_validate_bytes(const uint8_t *src, size_t len, char *out, size_t cap)
{
    size_t s = 0, e = len, o = 0, prefix = 0;
    unsigned char h0;

    while (s < e && (src[s] == ' ' || src[s] == '\t' || src[s] == '\r' || src[s] == '\n')) s++;
    while (e > s && (src[e - 1] == ' ' || src[e - 1] == '\t' || src[e - 1] == '\r' || src[e - 1] == '\n')) e--;
    if (e - s >= 2 && src[s] == '"' && src[e - 1] == '"') {
        s++;
        e--;
    }
    if (e <= s) return 0;
    len = e - s;
    if (len >= 8 && ss_url_ascii_lower(src[s]) == 'h' && ss_url_ascii_lower(src[s + 1]) == 't' &&
        ss_url_ascii_lower(src[s + 2]) == 't' && ss_url_ascii_lower(src[s + 3]) == 'p' &&
        ss_url_ascii_lower(src[s + 4]) == 's' && src[s + 5] == ':' && src[s + 6] == '/' && src[s + 7] == '/') {
        prefix = 8;
        if (cap <= prefix + 1) return 0;
        memcpy(out, "https://", 8);
    } else if (len >= 7 && ss_url_ascii_lower(src[s]) == 'h' && ss_url_ascii_lower(src[s + 1]) == 't' &&
               ss_url_ascii_lower(src[s + 2]) == 't' && ss_url_ascii_lower(src[s + 3]) == 'p' &&
               src[s + 4] == ':' && src[s + 5] == '/' && src[s + 6] == '/') {
        prefix = 7;
        if (cap <= prefix + 1) return 0;
        memcpy(out, "http://", 7);
    } else {
        return 0;
    }
    if (len <= prefix || len >= cap) return 0;
    h0 = src[s + prefix];
    if (h0 <= 0x20u || h0 == 0x7fu || h0 == '/' || h0 == '\\' || h0 == '?' || h0 == '#') return 0;
    o = prefix;
    for (size_t i = prefix; i < len; i++) {
        unsigned char c = src[s + i];
        if (c <= 0x20u || c == 0x7fu || c == '"' || c == '<' || c == '>' || c == '`') return 0;
        if (o + 1 >= cap) return 0;
        out[o++] = (char)c;
    }
    out[o] = 0;
    return 1;
}

/* Extracts URL=... from an INI [InternetShortcut] file (UTF-8 / ASCII or UTF-16LE with BOM). */
static inline int ss_url_extract_shortcut(const uint8_t *data, uint64_t size, char *out, size_t cap)
{
    uint8_t utf8_buf[8192];
    const uint8_t *buf = data;
    size_t n = 0;
    int in_section = 1; /* allow URL= before any section or under [InternetShortcut] */

    if (data == NULL || size == 0 || size > 65536u) return 0;
    if (size >= 2 && data[0] == 0xFFu && data[1] == 0xFEu) {
        size_t o = 0;
        for (uint64_t i = 2; i + 1 < size && o + 4 < sizeof utf8_buf; i += 2) {
            uint16_t u = (uint16_t)((uint16_t)data[i] | ((uint16_t)data[i + 1] << 8));
            if (u == 0) break;
            if (u < 0x80u) {
                utf8_buf[o++] = (uint8_t)u;
            } else if (u < 0x800u) {
                utf8_buf[o++] = (uint8_t)(0xC0u | (u >> 6));
                utf8_buf[o++] = (uint8_t)(0x80u | (u & 0x3Fu));
            } else {
                utf8_buf[o++] = (uint8_t)(0xE0u | (u >> 12));
                utf8_buf[o++] = (uint8_t)(0x80u | ((u >> 6) & 0x3Fu));
                utf8_buf[o++] = (uint8_t)(0x80u | (u & 0x3Fu));
            }
        }
        buf = utf8_buf;
        n = o;
    } else {
        size_t off = (size >= 3 && data[0] == 0xEFu && data[1] == 0xBBu && data[2] == 0xBFu) ? 3u : 0u;
        buf = data + off;
        n = (size_t)(size - off);
        if (n > sizeof utf8_buf) n = sizeof utf8_buf;
    }

    size_t pos = 0;
    while (pos < n) {
        size_t line_start = pos;
        while (pos < n && buf[pos] != '\n' && buf[pos] != '\r') pos++;
        size_t line_end = pos;
        while (pos < n && (buf[pos] == '\n' || buf[pos] == '\r')) pos++;
        while (line_start < line_end && (buf[line_start] == ' ' || buf[line_start] == '\t')) line_start++;
        while (line_end > line_start && (buf[line_end - 1] == ' ' || buf[line_end - 1] == '\t')) line_end--;
        if (line_start >= line_end || buf[line_start] == ';' || buf[line_start] == '#') continue;
        if (buf[line_start] == '[' && buf[line_end - 1] == ']') {
            static const char want[] = "[internetshortcut]";
            size_t slen = line_end - line_start;
            in_section = (slen == 18u);
            for (size_t k = 0; in_section && k < 18u; k++) {
                if (ss_url_ascii_lower(buf[line_start + k]) != want[k]) in_section = 0;
            }
            continue;
        }
        if (!in_section) continue;
        if (line_end - line_start >= 4 &&
            ss_url_ascii_lower(buf[line_start]) == 'u' &&
            ss_url_ascii_lower(buf[line_start + 1]) == 'r' &&
            ss_url_ascii_lower(buf[line_start + 2]) == 'l') {
            size_t p = line_start + 3;
            while (p < line_end && (buf[p] == ' ' || buf[p] == '\t')) p++;
            if (p < line_end && buf[p] == '=') {
                p++;
                if (ss_url_validate_bytes(buf + p, line_end - p, out, cap)) return 1;
            }
        }
    }
    return 0;
}

static inline int ss_url_from_path(const uint16_t *path, char *out, size_t cap)
{
    const uint8_t *data = NULL;
    uint64_t size = 0;
    uint8_t *bytes;
    size_t n;
    int ok;
    if (ss_vfs_peek_file && ss_vfs_peek_file(path, &data, &size)) return ss_url_extract_shortcut(data, size, out, cap);
    if (!ss_vfs_path_read || !ss_vfs_path_read(path, 0, NULL, 0, &size) || !size || size > 65536u) return 0;
    n = (size_t)size;
    bytes = malloc(n);
    if (!bytes) return 0;
    ok = ss_vfs_path_read(path, 0, bytes, n, &size) && size == n && ss_url_extract_shortcut(bytes, size, out, cap);
    free(bytes);
    return ok;
}

static inline int ss_url_ends_with_dot_url(const uint16_t *w, size_t n)
{
    if (n < 4) return 0;
    return w[n - 4] == '.' && ss_url_ascii_lower(w[n - 3]) == 'u' &&
           ss_url_ascii_lower(w[n - 2]) == 'r' && ss_url_ascii_lower(w[n - 1]) == 'l';
}

static inline int ss_url_emit(const char *api, const char *url)
{
    (void)api;
    fprintf(stderr, "ss-open-url: %s\n", url);
    fflush(stderr);
    return 1;
}

static inline int ss_shell_try_open_url_w(const char *api, uint64_t lpOp, uint64_t lpFile)
{
    uint8_t utf8[SS_OPEN_URL_MAX];
    uint16_t wpath[1024];
    char url[SS_OPEN_URL_MAX];
    size_t ulen = 0, wlen = 0;

    if (lpFile == 0 || !ss_url_verb_allows_open_w(lpOp)) return 0;
    for (size_t i = 0; i < 1023u; i++) {
        uint16_t c = (uint16_t)ss_ld(lpFile + 2u * i, 2);
        if (c == 0) break;
        wpath[wlen++] = c;
        if (c < 0x80u) {
            if (ulen + 1 < sizeof utf8) utf8[ulen++] = (uint8_t)c;
        } else if (c < 0x800u) {
            if (ulen + 2 < sizeof utf8) {
                utf8[ulen++] = (uint8_t)(0xC0u | (c >> 6));
                utf8[ulen++] = (uint8_t)(0x80u | (c & 0x3Fu));
            }
        } else {
            if (ulen + 3 < sizeof utf8) {
                utf8[ulen++] = (uint8_t)(0xE0u | (c >> 12));
                utf8[ulen++] = (uint8_t)(0x80u | ((c >> 6) & 0x3Fu));
                utf8[ulen++] = (uint8_t)(0x80u | (c & 0x3Fu));
            }
        }
    }
    wpath[wlen] = 0;
    if (ss_url_validate_bytes(utf8, ulen, url, sizeof url)) return ss_url_emit(api, url);

    /* Strip optional surrounding quotes before checking .url path in VFS. */
    size_t ws = 0, we = wlen;
    while (ws < we && (wpath[ws] == ' ' || wpath[ws] == '\t')) ws++;
    while (we > ws && (wpath[we - 1] == ' ' || wpath[we - 1] == '\t')) we--;
    if (we - ws >= 2 && wpath[ws] == '"' && wpath[we - 1] == '"') {
        ws++;
        we--;
    }
    wpath[we] = 0;
    if (ss_url_ends_with_dot_url(wpath + ws, we - ws) && ss_url_from_path(wpath + ws, url, sizeof url)) return ss_url_emit(api, url);
    return 0;
}

static inline int ss_shell_try_open_url_a(const char *api, uint64_t lpOp, uint64_t lpFile)
{
    uint8_t raw[SS_OPEN_URL_MAX];
    uint16_t wpath[1024];
    char url[SS_OPEN_URL_MAX];
    size_t rlen = 0, wlen = 0;

    if (lpFile == 0 || !ss_url_verb_allows_open_a(lpOp)) return 0;
    for (size_t i = 0; i + 1 < sizeof raw; i++) {
        uint8_t c = (uint8_t)ss_ld(lpFile + i, 1);
        if (c == 0) break;
        raw[rlen++] = c;
        if (wlen + 1 < 1024u) wpath[wlen++] = (uint16_t)c;
    }
    wpath[wlen] = 0;
    if (ss_url_validate_bytes(raw, rlen, url, sizeof url)) return ss_url_emit(api, url);

    size_t ws = 0, we = wlen;
    while (ws < we && (wpath[ws] == ' ' || wpath[ws] == '\t')) ws++;
    while (we > ws && (wpath[we - 1] == ' ' || wpath[we - 1] == '\t')) we--;
    if (we - ws >= 2 && wpath[ws] == '"' && wpath[we - 1] == '"') {
        ws++;
        we--;
    }
    wpath[we] = 0;
    if (ss_url_ends_with_dot_url(wpath + ws, we - ws) && ss_url_from_path(wpath + ws, url, sizeof url)) return ss_url_emit(api, url);
    return 0;
}
