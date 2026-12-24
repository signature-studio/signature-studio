/* Issue #2742 (python312.dll, Shared\Python\python312.dll): api-ms-win-core-path-l1-1-0.dll, PathCchSkipRoot and PathCchCombineEx. The rows are the section of
 * harness/seeds/ship6-imports.txt for this issue. Arguments in R[1] (rcx), R[2] (rdx), R[8] (r8), R[9] (r9), the fifth at [R[4] + 0x28]; the HRESULT in R[0].
 * Learn (PathCchSkipRoot): the pointer to the first character after the drive letter or the UNC server/share elements; a path that is only a root points to its
 * terminating null; the prefixes "\\", "\\?\" and "\\?\UNC\" are accepted.
 * Choices where the page says nothing: a path with no root gives ppszRootEnd = pszPath and S_OK; "\\server" with no share, and "\\" with no server, are
 * E_INVALIDARG; a string longer than PATHCCH_MAX_CCH is PATHCCH_E_FILENAME_TOO_LONG.
 * Learn (PathCchCombineEx): the result is canonicalized ("." and ".." removed); PATHCCH_DO_NOT_NORMALIZE_SEGMENTS (0x8) turns that off. Not modelled: the
 * removal of trailing dots and spaces of the normalization (the flag's text), so a segment is kept as it is; PATHCCH_ENSURE_IS_EXTENDED_LENGTH_PATH (0x10)
 * answers E_NOTIMPL; the MAX_PATH rule of PATHCCH_NONE is not applied (the buffer size alone limits the result). A buffer that is too small gives
 * STRSAFE_E_INSUFFICIENT_BUFFER (a choice: the page gives E_INVALIDARG for a bad cchPathOut and does not name the short buffer case). */
#include <stdint.h>

#include "ss_runtime.h"
#include "ss_imports.h"

#define S_OK 0u
#define E_INVALIDARG 0x80070057u
#define E_NOTIMPL 0x80004001u
#define STRSAFE_E_INSUFFICIENT_BUFFER 0x8007007Au
#define PATHCCH_E_FILENAME_TOO_LONG 0x800700CEu
#define PATHCCH_MAX_CCH 0x8000u
#define PATHCCH_DO_NOT_NORMALIZE_SEGMENTS 0x8u
#define PATHCCH_ENSURE_IS_EXTENDED_LENGTH_PATH 0x10u
#define PATHCCH_FLAGS_KNOWN 0x1Fu

/* The strings are copied here, with a terminating 0. Static, as the buffers of ss_asio.c. A call does not yield (no schedule() in these functions, ss_thread.c),
 * so the guest thread that makes a call uses the buffers alone until it returns. An OS worker (ss_thread.c) that calls them at the same time would share them: no such call is known. */
static uint16_t pc_in[PATHCCH_MAX_CCH + 1], pc_more[PATHCCH_MAX_CCH + 1];
static uint16_t pc_raw[2 * PATHCCH_MAX_CCH + 2], pc_norm[2 * PATHCCH_MAX_CCH + 2];

static int is_sep(uint16_t c) { return c == '\\' || c == '/'; }
static int is_alpha(uint16_t c) { return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z'); }

/* Copies the wide string at guest address p into dst (a terminating 0 is written). Returns its length, or cap + 1 when it has no 0 within cap characters. */
static uint64_t read_wide(uint64_t p, uint16_t *dst, uint64_t cap)
{
    uint64_t n = 0;

    if (p == 0) {
        dst[0] = 0;
        return 0;
    }
    while (n <= cap) {
        dst[n] = (uint16_t)ss_ld(p + 2 * n, 2);
        if (dst[n] == 0) return n;
        n++;
    }
    dst[cap] = 0;
    return cap + 1;
}

/* The root of the path s (zero-terminated): the index of the first character after it. 0 when the path has no root. *bad is set for a malformed root. */
static uint64_t root_of(const uint16_t *s, int *bad)
{
    uint64_t i = 2, st;

    *bad = 0;
    if (is_alpha(s[0]) && s[1] == ':') return is_sep(s[2]) ? 3 : 2;
    if (!is_sep(s[0])) return 0;
    if (!is_sep(s[1])) return 1;
    if (s[2] == '?' && is_sep(s[3])) {
        i = 4;
        if (is_alpha(s[4]) && s[5] == ':') return is_sep(s[6]) ? 7 : 6;
        if ((s[4] | 0x20) == 'u' && (s[5] | 0x20) == 'n' && (s[6] | 0x20) == 'c' && is_sep(s[7])) i = 8;
    }
    st = i;
    while (s[i] && !is_sep(s[i])) i++;
    if (i == st || !is_sep(s[i])) {
        *bad = 1;
        return 0;
    }
    i++;
    st = i;
    while (s[i] && !is_sep(s[i])) i++;
    if (i == st) {
        *bad = 1;
        return 0;
    }
    return is_sep(s[i]) ? i + 1 : i;
}

static int fully_qualified(const uint16_t *s)
{
    return (is_sep(s[0]) && is_sep(s[1])) || (is_alpha(s[0]) && s[1] == ':' && is_sep(s[2]));
}

/* HRESULT PathCchSkipRoot(PCWSTR pszPath rcx, PCWSTR *ppszRootEnd rdx). */
void ss_imp_PathCchSkipRoot(void)
{
    uint64_t p = R[1], out = R[2], n;
    int bad;
    uint64_t e;

    if (p == 0 || out == 0) {
        R[0] = E_INVALIDARG;
        return;
    }
    n = read_wide(p, pc_in, PATHCCH_MAX_CCH);
    if (n > PATHCCH_MAX_CCH) {
        R[0] = PATHCCH_E_FILENAME_TOO_LONG;
        return;
    }
    e = root_of(pc_in, &bad);
    if (bad) {
        R[0] = E_INVALIDARG;
        return;
    }
    ss_st(out, 8, p + 2 * e);
    R[0] = S_OK;
}

/* Writes the path s (length n) and its terminating 0 to the guest buffer out of cch characters. */
static uint32_t put_path(uint64_t out, uint64_t cch, const uint16_t *s, uint64_t n)
{
    uint64_t i;

    if (n + 1 > cch) return STRSAFE_E_INSUFFICIENT_BUFFER;
    for (i = 0; i <= n; i++) ss_st(out + 2 * i, 2, s[i]);
    return S_OK;
}

/* Canonicalization of pc_raw (length n) into pc_norm: "." is dropped, ".." removes the segment before it, a ".." that has no segment to remove is kept
 * for a relative path and dropped at the root of an absolute one. Returns the length of the result. */
static uint64_t normalize(uint64_t n, uint64_t rl)
{
    uint64_t i, w = 0;

    for (i = 0; i < rl; i++) pc_norm[w++] = pc_raw[i];
    i = rl;
    while (i < n) {
        uint64_t st, len;

        while (i < n && is_sep(pc_raw[i])) i++;
        st = i;
        while (i < n && !is_sep(pc_raw[i])) i++;
        len = i - st;
        if (len == 0) continue;
        if (len == 1 && pc_raw[st] == '.') continue;
        if (len == 2 && pc_raw[st] == '.' && pc_raw[st + 1] == '.') {
            uint64_t j = w;

            while (j > rl && !is_sep(pc_norm[j - 1])) j--;
            if (w > rl && !(w - j == 2 && pc_norm[j] == '.' && pc_norm[j + 1] == '.')) {
                w = j > rl ? j - 1 : rl;
                continue;
            }
            if (rl == 0) {
                if (w != 0) pc_norm[w++] = '\\';
                pc_norm[w++] = '.';
                pc_norm[w++] = '.';
            }
            continue;
        }
        if (w > rl) pc_norm[w++] = '\\';
        for (; st < i; st++) pc_norm[w++] = pc_raw[st];
    }
    if (w > rl && n > 0 && is_sep(pc_raw[n - 1])) pc_norm[w++] = '\\';
    pc_norm[w] = 0;
    return w;
}

/* HRESULT PathCchCombineEx(PWSTR pszPathOut rcx, size_t cchPathOut rdx, PCWSTR pszPathIn r8, PCWSTR pszMore r9, ULONG dwFlags [rsp+0x28]). */
void ss_imp_PathCchCombineEx(void)
{
    uint64_t out = R[1], cch = R[2], na, nb, n, rl;
    uint32_t flags = (uint32_t)ss_ld(R[4] + 0x28u, 4);
    int bad;

    if (out == 0 || cch == 0 || cch > PATHCCH_MAX_CCH) {
        R[0] = E_INVALIDARG;
        return;
    }
    if (flags & ~PATHCCH_FLAGS_KNOWN) {
        R[0] = E_INVALIDARG;
        return;
    }
    if (flags & PATHCCH_ENSURE_IS_EXTENDED_LENGTH_PATH) {
        R[0] = E_NOTIMPL;
        return;
    }
    na = read_wide(R[8], pc_in, PATHCCH_MAX_CCH);
    nb = read_wide(R[9], pc_more, PATHCCH_MAX_CCH);
    if (na > PATHCCH_MAX_CCH || nb > PATHCCH_MAX_CCH) {
        R[0] = PATHCCH_E_FILENAME_TOO_LONG;
        return;
    }
    if (na == 0 && nb == 0) {
        pc_raw[0] = '\\';
        pc_raw[1] = 0;
        n = 1;
    } else if (nb > 0 && fully_qualified(pc_more)) {
        for (n = 0; n <= nb; n++) pc_raw[n] = pc_more[n];
        n = nb;
    } else if (nb > 0 && is_sep(pc_more[0]) && !is_sep(pc_more[1])) {
        uint64_t e = root_of(pc_in, &bad), k = 0;

        if (bad) {
            R[0] = E_INVALIDARG;
            return;
        }
        for (k = 0; k < e; k++) pc_raw[k] = pc_in[k];
        if (e == 0 || !is_sep(pc_raw[e - 1])) pc_raw[k++] = '\\';
        for (n = 1; n < nb; n++) pc_raw[k++] = pc_more[n];
        n = k;
    } else if (na == 0) {
        for (n = 0; n <= nb; n++) pc_raw[n] = pc_more[n];
        n = nb;
    } else if (nb == 0) {
        for (n = 0; n <= na; n++) pc_raw[n] = pc_in[n];
        n = na;
    } else {
        uint64_t k = 0;

        for (k = 0; k < na; k++) pc_raw[k] = pc_in[k];
        if (!is_sep(pc_raw[k - 1])) pc_raw[k++] = '\\';
        for (n = 0; n < nb; n++) pc_raw[k++] = pc_more[n];
        n = k;
    }
    pc_raw[n] = 0;
    if (n > PATHCCH_MAX_CCH) {
        R[0] = PATHCCH_E_FILENAME_TOO_LONG;
        return;
    }
    if (flags & PATHCCH_DO_NOT_NORMALIZE_SEGMENTS) {
        R[0] = put_path(out, cch, pc_raw, n);
        return;
    }
    rl = root_of(pc_raw, &bad);
    if (bad) {
        R[0] = E_INVALIDARG;
        return;
    }
    n = normalize(n, rl);
    R[0] = put_path(out, cch, pc_norm, n);
}
