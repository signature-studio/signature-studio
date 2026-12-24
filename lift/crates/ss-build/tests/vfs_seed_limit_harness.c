/* The seeding of the volume (vfs_seed.h) with the list of SS_VFS_SEED, run alone: the exit code is the result of vfs_seed_from_env() (0 done, 1 refused; the message is on stderr).
 * vfs_seed_limit.rs compiles this file with the runtime's ss_vfs.c and writes the list and the host files. The Rust side of the path rules (ss_rt_path_parse)
 * is reduced to what the paths of this test need, as in ss_ucrt_stdio_harness.c; the functions the seeding does not call stop by name. */
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "vfs_seed.h"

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
    if (!out) ss_stop(api, "out of memory");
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

int32_t ss_rt_wild_match(const uint16_t *pat, size_t plen, const uint16_t *name, size_t nlen)
{
    (void)pat;
    (void)plen;
    (void)name;
    (void)nlen;
    ss_stop("ss_rt_wild_match", "not used by this test");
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

/* With a path argument (ASCII), the last write time of that path on the volume is printed after a good seeding (Issue #3077). */
int main(int argc, char **argv)
{
    uint16_t w[256];
    uint32_t attrs;
    uint64_t ct, at, wt, size;
    size_t n;
    if (vfs_seed_from_env() != 0) return 1;
    if (argc < 2) return 0;
    for (n = 0; argv[1][n] && n < 255; n++) w[n] = (uint16_t)(unsigned char)argv[1][n];
    w[n] = 0;
    if (ss_vfs_path_stat("GetFileAttributesExW", w, n, &attrs, &ct, &at, &wt, &size) != 0) return 1;
    printf("wt %llu\n", (unsigned long long)wt);
    return 0;
}
