/* The path rule of ss_realmod_find_path (ss_realmod.c) as functions of their own, so that the native harness of ss-build (vfs_family_compliance_harness.c)
 * can test them with its own path table. The path is normalized by the volume's normalizer (ss_rt_path_parse: "/", "\\?\", ".", "..", repeated separators,
 * drive-relative), and the suffix of a table entry is compared with the last components of the path, ASCII case folded. A non-ASCII unit in a directory
 * above the suffix does not stop the match. A path that the normalizer does not accept (a drive other than C, a UNC path, a name it rejects, more components
 * than SEG_MAX) matches no entry. A path that ends with a separator names no file and matches no entry. */
#pragma once

#include <stddef.h>
#include <stdint.h>
#include <string.h>

#include "ss_realmod.h"

#define SS_REALMOD_PATH_SEG_MAX 64

typedef struct {
    const uint16_t *ptr;
    size_t len;
} ss_rt_wslice;

/* Weak, as the virtual module names of ss_imports.c: a unit that links ss_realmod.c without the Rust runtime (ss-rt-rust) has no normalizer, and then no path matches
 * (ss_realmod_path_index). */
extern int32_t ss_rt_path_parse(const uint16_t *s, size_t len, int32_t wild, const ss_rt_wslice *cwd, size_t cwd_n,
                                ss_rt_wslice *out, size_t out_cap, size_t *out_n, int32_t *out_trail, int32_t *out_wild) __attribute__((weak));

static inline int ss_realmod_seg_is(const ss_rt_wslice *w, const char *s, size_t sl)
{
    size_t i;
    if (w->len != sl) return 0;
    for (i = 0; i < sl; i++) {
        uint16_t c = w->ptr[i], d = (uint8_t)s[i];
        if (c >= 'A' && c <= 'Z') c = (uint16_t)(c - 'A' + 'a');
        if (d >= 'A' && d <= 'Z') d = (uint16_t)(d - 'A' + 'a');
        if (c != d) return 0;
    }
    return 1;
}

/* The components of suf (separators '\' or '/'; an empty component is skipped) are the last components of the path out[0..on). */
static inline int ss_realmod_suffix_matches(const ss_rt_wslice *out, size_t on, const char *suf)
{
    size_t sl = strlen(suf), end = sl, idx = on;
    if (sl == 0) return 0;
    for (;;) {
        size_t beg = end, len;
        while (beg > 0 && suf[beg - 1] != '\\' && suf[beg - 1] != '/') beg--;
        len = end - beg;
        if (len > 0) {
            if (idx == 0 || !ss_realmod_seg_is(&out[idx - 1], suf + beg, len)) return 0;
            idx--;
        }
        if (beg == 0) return 1;
        end = beg - 1;
    }
}

/* The index of the table entry whose suffix the path u[0..n) ends with, or -1 (no entry matches, or the normalizer does not accept the path: a drive other than C,
 * a UNC path, a name it rejects). A link without the normalizer (ss_rt_path_parse is weak) matches no entry. A path that ends with a separator matches no entry. */
static inline int ss_realmod_path_index(const uint16_t *u, size_t n, const ss_realmod_path_entry *tab, uint64_t count)
{
    ss_rt_wslice out[SS_REALMOD_PATH_SEG_MAX];
    size_t on = 0;
    int32_t trail = 0, wild = 0;
    uint64_t e;
    if (n == 0 || u[n - 1] == '\\' || u[n - 1] == '/') return -1;
    if (!ss_rt_path_parse || ss_rt_path_parse(u, n, 0, NULL, 0, out, SS_REALMOD_PATH_SEG_MAX, &on, &trail, &wild) != 0) return -1;
    for (e = 0; e < count; e++)
        if (ss_realmod_suffix_matches(out, on, tab[e].suffix)) return (int)e;
    return -1;
}

