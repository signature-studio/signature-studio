/* Virtual environment block, command line and startup info (docs/decisions/0018-virtual-fs-reg-env.md,
 * docs/investigations/import-vfs-spec.md for the sources). The host environment is never read. */
#include <math.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <wctype.h>

#include "ss_runtime.h"
#include "ss_imports.h"
#include "ss_sse.h"
#include "ss_env.h"
#include "ss_com.h"
#include "ss_callback.h"
#include "ss_realmod.h"

/* ---- calls that are answered without a model (Issue #1418) ----
 * The table holds the APIs in the order they were first warned about; a name beyond SS_WARN_NAMES_MAX is counted in warn_total only. */
#define SS_WARN_NAMES_MAX 64u
#define SS_WARN_IDLE_EVERY 64u

typedef struct {
    const char *api;
    uint64_t calls;
    int printed;
} warn_ent;

static warn_ent warn_tab[SS_WARN_NAMES_MAX];
static unsigned warn_n, warn_idles;
static uint64_t warn_total, warn_reported_total;

static void warn_counts_print(void)
{
    unsigned i;
    if (warn_total == warn_reported_total) return;
    warn_reported_total = warn_total;
    fprintf(stderr, "fle-warns: {");
    for (i = 0; i < warn_n; i++)
        fprintf(stderr, "%s\"%s\":%llu", i ? "," : "", warn_tab[i].api, (unsigned long long)warn_tab[i].calls);
    fprintf(stderr, "}\n");
}

void ss_warn(const char *api, uint64_t value)
{
    unsigned i;
    warn_ent *e = NULL;
    uint64_t ra = ss_ld(R[4], 8);

    warn_total++;
    for (i = 0; i < warn_n && !e; i++)
        if (strcmp(warn_tab[i].api, api) == 0) e = &warn_tab[i];
    if (!e && warn_n < SS_WARN_NAMES_MAX) {
        e = &warn_tab[warn_n++];
        e->api = api;
    }
    if (e) e->calls++;
    if (e && e->printed) return;
    if (e) e->printed = 1;
    fprintf(stderr, "fle: warn: %s: not modelled, returned %llu (caller ", api, (unsigned long long)value);
    if (ra == SS_CB_RETURN_ADDRESS) fprintf(stderr, "ss_call_guest)\n");
    else fprintf(stderr, "0x%llx)\n", (unsigned long long)ra);
}

void ss_warn_idle(void)
{
    if (++warn_idles < SS_WARN_IDLE_EVERY) return;
    warn_idles = 0;
    warn_counts_print();
}

#define SS_WARN_ONCE_MAX 64u
static const char *warn_once_api[SS_WARN_ONCE_MAX];
static unsigned warn_once_n;
static int warn_once_full_printed;

void ss_warn_once(const char *api, const char *why)
{
    unsigned i;

    for (i = 0; i < warn_once_n; i++)
        if (strcmp(warn_once_api[i], api) == 0) return;
    if (warn_once_n == SS_WARN_ONCE_MAX) {
        if (!warn_once_full_printed) {
            warn_once_full_printed = 1;
            fprintf(stderr, "fle-warn: ss_warn_once: more than %u APIs have a first warning; the warnings of the others are not printed\n", SS_WARN_ONCE_MAX);
        }
        return;
    }
    warn_once_api[warn_once_n++] = api;
    fprintf(stderr, "fle-warn: %s: %s\n", api, why);
}

static void stop_line(const char *api, const char *why)
{
    warn_counts_print();
    fprintf(stderr, "fle: %s: %s\n", api, why);
}

void ss_stop(const char *api, const char *why)
{
    stop_line(api, why);
    if (ss_plugin_guard_fault) ss_plugin_guard_fault(api);
    abort();
}

void ss_stop_process_end(const char *api, const char *why)
{
    stop_line(api, why);
    abort();
}

size_t ss_w_len(const uint16_t *s)
{
    size_t n = 0;
    while (s[n]) n++;
    return n;
}

uint16_t ss_w_fold(uint16_t c)
{
    return (c >= 'A' && c <= 'Z') ? (uint16_t)(c + 32) : c;
}

int ss_w_icmp(const uint16_t *a, size_t an, const uint16_t *b, size_t bn)
{
    size_t i, n = an < bn ? an : bn;
    for (i = 0; i < n; i++) {
        uint16_t x = ss_w_fold(a[i]), y = ss_w_fold(b[i]);
        if (x != y) return x < y ? -1 : 1;
    }
    if (an == bn) return 0;
    return an < bn ? -1 : 1;
}

size_t ss_w_read(const char *api, uint64_t guest, uint16_t *buf, size_t cap)
{
    size_t n;
    if (guest == 0) ss_stop(api, "NULL string pointer");
    for (n = 0;; n++) {
        if (n >= cap) ss_stop(api, "string longer than the supported limit");
        buf[n] = (uint16_t)ss_ld(guest + 2u * n, 2);
        if (buf[n] == 0) return n;
    }
}

uint16_t *ss_w_read_alloc(const char *api, uint64_t guest, size_t maxlen, size_t *len)
{
    size_t n = 0, i;
    uint16_t *p;
    if (guest == 0) ss_stop(api, "NULL string pointer");
    while (ss_ld(guest + 2u * n, 2) != 0) {
        n++;
        if (n > maxlen) ss_stop(api, "string longer than the supported limit");
    }
    p = malloc((n + 1) * sizeof *p);
    if (!p) ss_stop(api, "out of memory");
    for (i = 0; i <= n; i++) p[i] = (uint16_t)ss_ld(guest + 2u * i, 2);
    *len = n;
    return p;
}

void ss_w_write(uint64_t dst, const uint16_t *src, size_t units)
{
    memcpy((void *)ss_addr(dst, (unsigned)(units * sizeof *src), 1), src, units * sizeof *src);
}

uint16_t *ss_w_from_ascii(const char *s)
{
    size_t n = strlen(s), i;
    uint16_t *p = malloc((n + 1) * sizeof *p);
    if (!p) ss_stop("runtime", "out of memory");
    for (i = 0; i <= n; i++) p[i] = (uint8_t)s[i];
    return p;
}

/* ---- environment block ---- */

#define SS_ENV_VALUE_MAX 32767u
#define SS_ENV_LOG_MAX 200u
#define SS_EXPAND_MAX 0x100000u

/* Issue #1412: one block for the process. Get, Set, Expand and GetEnvironmentStrings (W and A) read and write it through the functions
 * below (the UCRT environment functions of #1386 are to use it too). It is built at its first use, as Windows builds a process's block
 * when the process starts, from the Windows session's standard variables (env_std). The FL variables (FLStudioFactoryData and the others)
 * are not in it at the start: the guest's own SetEnvironmentVariableW adds them when FL starts. */
typedef struct {
    uint16_t *name;
    size_t nlen;
    uint16_t *value;
} ss_env_entry;

static ss_env_entry *env_v;
static size_t env_n, env_cap;
static int env_booted;

/* The standard variables of the session (the names of the Windows environment). The values are the virtual paths and the SHGetFolderPathW
 * answers of ss_env.h; the Windows values of OS, PATHEXT, NUMBER_OF_PROCESSORS and PROCESSOR_ARCHITECTURE are written here. */
static const struct {
    const char *name;
    const char *value;
} env_std[] = {
    { "SystemRoot", SS_VIRTUAL_WINDOWS_DIR },
    { "SystemDrive", SS_VIRTUAL_DRIVE },
    { "windir", SS_VIRTUAL_WINDOWS_DIR },
    { "USERNAME", SS_VIRTUAL_USER_NAME },
    { "USERPROFILE", SS_VIRTUAL_USER_PROFILE_DIR },
    { "APPDATA", SS_VIRTUAL_APPDATA_DIR },
    { "LOCALAPPDATA", SS_VIRTUAL_LOCALAPPDATA_DIR },
    { "ProgramData", SS_VIRTUAL_COMMON_APPDATA_DIR },
    { "ProgramFiles", SS_VIRTUAL_PROGRAM_FILES_DIR },
    { "ProgramFiles(x86)", SS_VIRTUAL_PROGRAM_FILES_DIR },
    { "CommonProgramFiles", SS_VIRTUAL_COMMON_FILES_DIR },
    { "TEMP", SS_VIRTUAL_TEMP_DIR },
    { "TMP", SS_VIRTUAL_TEMP_DIR },
    { "COMPUTERNAME", SS_VIRTUAL_COMPUTER_NAME },
    { "OS", "Windows_NT" },
    { "PATH", SS_VIRTUAL_SYSTEM_DIR ";" SS_VIRTUAL_WINDOWS_DIR },
    { "PATHEXT", ".COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC" },
    { "NUMBER_OF_PROCESSORS", SS_VIRTUAL_NUMBER_OF_PROCESSORS },
    { "PROCESSOR_ARCHITECTURE", SS_VIRTUAL_PROCESSOR_ARCHITECTURE },
    { "HOMEDRIVE", SS_VIRTUAL_DRIVE },
    { "HOMEPATH", &SS_VIRTUAL_USER_PROFILE_DIR[2] },
    { "USERDOMAIN", SS_VIRTUAL_COMPUTER_NAME },
};

/* Issue #1412 (observation, always on): the first SS_ENV_LOG_MAX lines of each API are written to stderr, as "env: <API> "<name>" <what> <n>":
 * the name (for Expand, the source text), what happened (found, absent, set, deleted, expanded, block) and the length. Units that are not
 * printable ASCII, and the quote, are written as '?'. The counters are one per API (the callers' `seen`). */
static void env_log(unsigned *seen, const char *api, const uint16_t *name, size_t nl, const char *what, size_t n)
{
    size_t i;
    if (*seen >= SS_ENV_LOG_MAX) return;
    (*seen)++;
    fprintf(stderr, "env: %s \"", api);
    for (i = 0; i < nl; i++) fputc(name[i] >= 0x20 && name[i] < 0x7f && name[i] != '"' ? (int)name[i] : '?', stderr);
    fprintf(stderr, "\" %s %zu\n", what, n);
}

/* Issue #3046: a request the page defines as a failure returns `ret` with the last error `err`; `why` (with the code named) is the one warning line of its API. */
static void env_fail(const char *api, const char *why, uint32_t err, uint64_t ret)
{
    ss_warn_once(api, why);
    ss_set_last_error(err);
    R[0] = ret;
}

static void env_boot(void);

static long env_find(const uint16_t *name, size_t nlen)
{
    size_t i;
    if (!env_booted) env_boot();
    for (i = 0; i < env_n; i++)
        if (ss_w_icmp(env_v[i].name, env_v[i].nlen, name, nlen) == 0) return (long)i;
    return -1;
}

/* Puts name = value into the block, taking both (malloc'd). A name that is there (case ignored) keeps its first spelling and gets the value. */
static void env_store(uint16_t *name, size_t nl, uint16_t *value)
{
    long i = env_find(name, nl);
    if (i >= 0) {
        free(env_v[i].value);
        env_v[i].value = value;
        free(name);
        return;
    }
    if (env_n == env_cap) {
        size_t nc = env_cap ? env_cap * 2 : 16;
        ss_env_entry *nv = realloc(env_v, nc * sizeof *nv);
        if (!nv) ss_stop("environment", "out of memory");
        env_v = nv;
        env_cap = nc;
    }
    env_v[env_n].name = name;
    env_v[env_n].nlen = nl;
    env_v[env_n].value = value;
    env_n++;
}

/* The expansion of ExpandEnvironmentStringsW (the rules are on its stub below). Returns a malloc'd NUL-terminated copy; *len is its length without the NUL.
 * Returns NULL, with *bad set to the warning, when the source has a '%' that the page does not define (no closing '%', or "%%"). */
static uint16_t *expand_units(const char *api, const uint16_t *s, size_t sl, size_t *len, const char **bad)
{
    size_t i = 0, on = 0, ocap = 256;
    uint16_t *out = malloc(ocap * sizeof *out);
    if (!out) ss_stop(api, "out of memory");
    while (i < sl) {
        size_t j, span, add;
        const uint16_t *piece;
        long e = -1;
        if (s[i] != '%') {
            span = 1;
            piece = &s[i];
            add = 1;
        } else {
            for (j = i + 1; j < sl && s[j] != '%'; j++) {}
            if (j >= sl || j == i + 1) {
                *bad = j >= sl ? "'%' without a closing '%' is not defined: 0, ERROR_INVALID_PARAMETER (assumption)"
                               : "empty %% is not defined: 0, ERROR_INVALID_PARAMETER (assumption)";
                free(out);
                return NULL;
            }
            e = env_find(&s[i + 1], j - i - 1);
            span = j - i + 1;
            if (e >= 0) {
                piece = env_v[e].value;
                add = ss_w_len(piece);
            } else {
                piece = &s[i];
                add = span;
            }
        }
        if (on + add + 1 > SS_EXPAND_MAX) ss_stop(api, "expansion longer than the supported limit");
        while (on + add + 1 > ocap) {
            uint16_t *no;
            ocap *= 2;
            no = realloc(out, ocap * sizeof *out);
            if (!no) ss_stop(api, "out of memory");
            out = no;
        }
        memcpy(out + on, piece, add * sizeof *out);
        on += add;
        i += span;
    }
    out[on] = 0;
    *len = on;
    return out;
}

extern uint32_t ss_sys_nproc(void) __attribute__((weak));

static void env_boot(void)
{
    size_t i;
    char nproc_buf[16];
    env_booted = 1;
    for (i = 0; i < sizeof env_std / sizeof env_std[0]; i++) {
        const char *val = env_std[i].value;
        size_t nl = strlen(env_std[i].name);
        uint16_t *n = ss_w_from_ascii(env_std[i].name);
        if (ss_sys_nproc && strcmp(env_std[i].name, "NUMBER_OF_PROCESSORS") == 0) {
            snprintf(nproc_buf, sizeof nproc_buf, "%u", (unsigned)ss_sys_nproc());
            val = nproc_buf;
        }
        env_store(n, nl, ss_w_from_ascii(val));
    }
}

const uint16_t *ss_env_get(const uint16_t *name)
{
    long i = env_find(name, ss_w_len(name));
    return i < 0 ? NULL : env_v[i].value;
}

/* The name rules come from MSDN (Environment Variables: the name cannot include '='). An empty or '='-containing name is not
 * defined by the GetEnvironmentVariableW / SetEnvironmentVariable pages: it names no variable, and the callers fail with a warning. */
static int env_name_ok(const uint16_t *n, size_t len)
{
    size_t i;
    if (len == 0) return 0;
    for (i = 0; i < len; i++)
        if (n[i] == '=') return 0;
    return 1;
}

/* kernel32!GetEnvironmentVariableW (MSDN: GetEnvironmentVariableW). lpName rcx, lpBuffer rdx, nSize r8.
 * Not found: return 0 and last error ERROR_ENVVAR_NOT_FOUND (203). Found: when nSize is larger than the length
 * (room for the NUL) the value and NUL are stored and the length without NUL is returned; otherwise the
 * required size including the NUL is returned and the buffer is left alone (the page calls it undefined).
 * A found variable with an empty value returns 0 and does not touch the last error (the page is silent). */
void ss_imp_GetEnvironmentVariableW(void)
{
    static const char api[] = "GetEnvironmentVariableW";
    static unsigned seen;
    uint64_t pb = R[2];
    uint32_t nsize = (uint32_t)R[8];
    size_t nl, vl;
    uint16_t *name;
    long i;

    if (R[1] == 0) {
        env_fail(api, "lpName is NULL: 0, ERROR_INVALID_PARAMETER (assumption)", SS_W32_ERR_INVALID_PARAMETER, 0);
        return;
    }
    name = ss_w_read_alloc(api, R[1], SS_ENV_VALUE_MAX, &nl);
    if (!env_name_ok(name, nl)) {
        free(name);
        env_fail(api, "lpName is empty or contains '=': it names no variable: 0, ERROR_ENVVAR_NOT_FOUND (assumption)", SS_W32_ERR_ENVVAR_NOT_FOUND, 0);
        return;
    }
    i = env_find(name, nl);

    if (i < 0) env_log(&seen, api, name, nl, "absent", 0);
    else env_log(&seen, api, name, nl, "found", ss_w_len(env_v[i].value));
    free(name);
    if (i < 0) {
        ss_set_last_error(SS_W32_ERR_ENVVAR_NOT_FOUND);
        R[0] = 0;
        return;
    }
    vl = ss_w_len(env_v[i].value);
    if (nsize > vl) {
        if (pb == 0) {
            env_fail(api, "lpBuffer is NULL but nSize leaves room for the value: 0, ERROR_INVALID_PARAMETER (assumption)", SS_W32_ERR_INVALID_PARAMETER, 0);
            return;
        }
        ss_w_write(pb, env_v[i].value, vl + 1);
        R[0] = (uint32_t)vl;
        return;
    }
    R[0] = (uint32_t)(vl + 1);
}

/* kernel32!SetEnvironmentVariableW (MSDN: SetEnvironmentVariable). lpName rcx, lpValue rdx. A NULL value deletes
 * the variable. Deleting a variable that is not there is not defined by the page: nothing is removed and the call succeeds
 * (inference, one warning line). An empty or '='-containing name fails with ERROR_INVALID_PARAMETER (an assumption). A value
 * above 32,767 characters (the documented maximum) stops. Success returns 1. */
void ss_imp_SetEnvironmentVariableW(void)
{
    static const char api[] = "SetEnvironmentVariableW";
    static unsigned seen;
    size_t nl, vl = 0;
    uint16_t *name;
    uint16_t *val = NULL;
    long i;

    if (R[1] == 0) {
        env_fail(api, "lpName is NULL: 0, ERROR_INVALID_PARAMETER (assumption)", SS_W32_ERR_INVALID_PARAMETER, 0);
        return;
    }
    name = ss_w_read_alloc(api, R[1], SS_ENV_VALUE_MAX, &nl);
    if (!env_name_ok(name, nl)) {
        free(name);
        env_fail(api, "lpName is empty or contains '=': it names no variable: 0, ERROR_INVALID_PARAMETER (assumption)", SS_W32_ERR_INVALID_PARAMETER, 0);
        return;
    }
    i = env_find(name, nl);
    if (R[2] != 0) {
        val = ss_w_read_alloc(api, R[2], SS_ENV_VALUE_MAX, &vl);
    }
    if (val == NULL) {
        if (i < 0) {
            free(name);
            ss_warn_once(api, "deleting a variable that does not exist: the page does not define it; nothing is removed and the call succeeds (inference)");
            R[0] = 1;
            return;
        }
        env_log(&seen, api, name, nl, "deleted", 0);
        free(env_v[i].name);
        free(env_v[i].value);
        memmove(&env_v[i], &env_v[i + 1], (env_n - (size_t)i - 1) * sizeof env_v[0]);
        env_n--;
        free(name);
        R[0] = 1;
        return;
    }
    env_log(&seen, api, name, nl, "set", vl);
    env_store(name, nl, val);
    R[0] = 1;
}

/* kernel32!ExpandEnvironmentStringsW (MSDN: ExpandEnvironmentStringsW). lpSrc rcx, lpDst rdx, nSize r8.
 * %name% is replaced by the value (case ignored); a name that is not found stays as written (page). The page
 * does not define: a '%' without a closing '%', an empty %%, lpSrc == lpDst (the page forbids it), a NULL lpSrc or lpDst
 * with nSize > 0. Those return 0 with ERROR_INVALID_PARAMETER (an assumption; Issue #3046) and one warning line. After a name
 * that is not found, scanning continues after its closing '%' (inference; the page is silent). Return: the size including
 * the NUL; when nSize is smaller than that, the required size is returned and lpDst is left alone. */
void ss_imp_ExpandEnvironmentStringsW(void)
{
    static const char api[] = "ExpandEnvironmentStringsW";
    static unsigned seen;
    uint64_t src = R[1], dst = R[2];
    uint32_t nsize = (uint32_t)R[8];
    size_t sl, on;
    uint16_t *s, *out;
    const char *bad = NULL;

    if (src == 0) {
        env_fail(api, "lpSrc is NULL: 0, ERROR_INVALID_PARAMETER (assumption)", SS_W32_ERR_INVALID_PARAMETER, 0);
        return;
    }
    if (dst != 0 && dst == src) {
        env_fail(api, "lpDst equals lpSrc (the page forbids it): 0, ERROR_INVALID_PARAMETER (assumption)", SS_W32_ERR_INVALID_PARAMETER, 0);
        return;
    }
    if (dst == 0 && nsize > 0) {
        env_fail(api, "lpDst is NULL with nSize > 0: 0, ERROR_INVALID_PARAMETER (assumption)", SS_W32_ERR_INVALID_PARAMETER, 0);
        return;
    }
    s = ss_w_read_alloc(api, src, SS_ENV_VALUE_MAX * 2, &sl);
    out = expand_units(api, s, sl, &on, &bad);
    if (out == NULL) {
        free(s);
        env_fail(api, bad, SS_W32_ERR_INVALID_PARAMETER, 0);
        return;
    }
    env_log(&seen, api, s, sl, "expanded", on);
    if (dst != 0 && nsize >= on + 1) ss_w_write(dst, out, on + 1);
    R[0] = (uint32_t)(on + 1);
    free(out);
    free(s);
}

/* ---- command line and startup info ---- */

/* Decision 0144 (PROVISIONAL): SS_CMDLINE (ss_appfile.c, weak: a program that does not link it is as before) replaces the value of GetCommandLineW / GetCommandLineA; unset or empty = the value below. */
const uint16_t *ss_appfile_cmdline_w(void) __attribute__((weak));
const char *ss_appfile_cmdline_a(void) __attribute__((weak));

/* ucrtbase / api-ms-win-crt-string!memset (Issue #1501, Phase B: the Plugin Manager's own code calls it through the import). void *memset(void *dest rcx, int c rdx, size_t count r8):
 * fills count bytes at dest with the byte (c as unsigned char) and returns dest. The C standard gives it; no Windows page is needed. A count of 0 changes nothing. */
void ss_imp_memset(void)
{
    uint64_t dst = R[1], n = R[8];
    uint8_t c = (uint8_t)R[2];

    if (n != 0) memset((void *)ss_addr(dst, (unsigned)n, 1), c, (size_t)n);
    R[0] = dst;
}

/* vcruntime140!memcpy and memmove (the C standard): void *f(void *dest rcx, const void *src rdx, size_t count r8). memmove is the copy for overlapping regions. Returns dest;
 * a count of 0 changes nothing. */
void ss_imp_memcpy(void)
{
    uint64_t dst = R[1], src = R[2], n = R[8];

    if (n != 0) memcpy((void *)ss_addr(dst, (unsigned)n, 1), (const void *)ss_addr(src, (unsigned)n, 0), (size_t)n);
    R[0] = dst;
}

void ss_imp_memmove(void)
{
    uint64_t dst = R[1], src = R[2], n = R[8];

    if (n != 0) memmove((void *)ss_addr(dst, (unsigned)n, 1), (const void *)ss_addr(src, (unsigned)n, 0), (size_t)n);
    R[0] = dst;
}

/* vcruntime140!memcmp (the C standard): int f(const void *lhs rcx, const void *rhs rdx, size_t count r8). The sign of the first differing byte of the two runs; the int is in eax. */
void ss_imp_memcmp(void)
{
    uint64_t a = R[1], b = R[2], n = R[8];
    int r = 0;

    if (n != 0) r = memcmp((const void *)ss_addr(a, (unsigned)n, 0), (const void *)ss_addr(b, (unsigned)n, 0), (size_t)n);
    R[0] = (uint32_t)r;
}

/* vcruntime140!memchr (the C standard): void *f(const void *s rcx, int c rdx, size_t count r8). The first of the count bytes equal to (unsigned char)c, or NULL. */
void ss_imp_memchr(void)
{
    uint64_t s = R[1], n = R[8];
    uintptr_t hp = 0;
    const void *p = NULL;

    if (n != 0) {
        hp = ss_addr(s, (unsigned)n, 0);
        p = memchr((const void *)hp, (int)(uint8_t)R[2], (size_t)n);
    }
    R[0] = p ? s + ((uintptr_t)p - hp) : 0;
}

/* The host address of the guest C string at s, for a C library call: the bytes up to its NUL, at most count of them, with the NUL when it is within count.
 * Every byte is checked by ss_addr, so a walk that runs past the mapped memory stops the run by name, as memcmp's does. */
static uintptr_t ss_guest_cstr(uint64_t s, size_t count)
{
    size_t len = 0;

    while (len < count && *(const uint8_t *)ss_addr(s + len, 1, 0) != 0) len++;
    return ss_addr(s, (unsigned)(len < count ? len + 1 : len), 0);
}

/* vcruntime140!strchr (the C standard): char *f(const char *s rcx, int c rdx). The first byte equal to (char)c, the terminating NUL included, or NULL. */
void ss_imp_strchr(void)
{
    uint64_t s = R[1];
    uintptr_t hp = ss_guest_cstr(s, SIZE_MAX);
    const char *p = strchr((const char *)hp, (int)(uint8_t)R[2]);

    R[0] = p ? s + ((uintptr_t)p - hp) : 0;
}

/* api-ms-win-crt-string!strcmp, strncmp and strlen (the C standard): the int results in eax, the length in rax. */
void ss_imp_strcmp(void)
{
    R[0] = (uint32_t)strcmp((const char *)ss_guest_cstr(R[1], SIZE_MAX), (const char *)ss_guest_cstr(R[2], SIZE_MAX));
}

void ss_imp_strncmp(void)
{
    uint64_t a = R[1], b = R[2], n = R[8];
    int r = 0;

    if (n != 0) r = strncmp((const char *)ss_guest_cstr(a, (size_t)n), (const char *)ss_guest_cstr(b, (size_t)n), (size_t)n);
    R[0] = (uint32_t)r;
}

void ss_imp_strlen(void)
{
    R[0] = strlen((const char *)ss_guest_cstr(R[1], SIZE_MAX));
}

/* api-ms-win-crt-string (Issue #2915): the wide character classes and the case mapping of the C library, under the C locale. A wint_t is in rcx, the answer in eax. */
void ss_imp_iswalnum(void) { R[0] = (uint32_t)iswalnum((wint_t)(uint32_t)R[1]); }
void ss_imp_iswalpha(void) { R[0] = (uint32_t)iswalpha((wint_t)(uint32_t)R[1]); }
void ss_imp_iswdigit(void) { R[0] = (uint32_t)iswdigit((wint_t)(uint32_t)R[1]); }
void ss_imp_iswlower(void) { R[0] = (uint32_t)iswlower((wint_t)(uint32_t)R[1]); }
void ss_imp_iswspace(void) { R[0] = (uint32_t)iswspace((wint_t)(uint32_t)R[1]); }
void ss_imp_iswupper(void) { R[0] = (uint32_t)iswupper((wint_t)(uint32_t)R[1]); }
void ss_imp_towlower(void) { R[0] = (uint32_t)towlower((wint_t)(uint32_t)R[1]); }
void ss_imp_towupper(void) { R[0] = (uint32_t)towupper((wint_t)(uint32_t)R[1]); }

/* api-ms-win-crt-utility!rand (Issue #2915): the Microsoft C run-time's sequence (the seed is 1 until srand, which is not answered), so the guest sees the
 * same 15-bit values that the run-time gives. */
static uint32_t crt_rand_state = 1;

void ss_imp_rand(void)
{
    crt_rand_state = crt_rand_state * 214013u + 2531011u;
    R[0] = (crt_rand_state >> 16) & 0x7fffu;
}

/* api-ms-win-crt-convert (Issue #2915): strtoll(nptr rcx, endptr rdx, base r8) and strtoull, the same arguments. When endptr is not NULL it gets the guest
 * address of the first byte that was not converted. atoi and _atoi64 read base 10 and no end pointer; atoi returns an int. */
static void crt_strto_int(int is_unsigned)
{
    uintptr_t hp = ss_guest_cstr(R[1], SIZE_MAX);
    char *end = NULL;
    uint64_t v;

    v = is_unsigned ? (uint64_t)strtoull((const char *)hp, &end, (int)R[8]) : (uint64_t)strtoll((const char *)hp, &end, (int)R[8]);
    if (R[2]) ss_st(R[2], 8, R[1] + ((uintptr_t)end - hp));
    R[0] = v;
}

void ss_imp_strtoll(void) { crt_strto_int(0); }
void ss_imp_strtoull(void) { crt_strto_int(1); }
void ss_imp_atoi(void) { R[0] = (uint32_t)(int32_t)strtoll((const char *)ss_guest_cstr(R[1], SIZE_MAX), NULL, 10); }
void ss_imp__atoi64(void) { R[0] = (uint64_t)strtoll((const char *)ss_guest_cstr(R[1], SIZE_MAX), NULL, 10); }

/* api-ms-win-crt-convert: double strtod(nptr rcx, endptr rdx), the result in xmm0. _strtod_l takes a locale in r8; the C locale is the only one answered,
 * so it is ignored. The decimal point is '.', as in the C locale. */
static void crt_strto_double(void)
{
    uintptr_t hp = ss_guest_cstr(R[1], SIZE_MAX);
    char *end = NULL;

    X[0].f64[0] = strtod((const char *)hp, &end);
    if (R[2]) ss_st(R[2], 8, R[1] + ((uintptr_t)end - hp));
}

void ss_imp_strtod(void) { crt_strto_double(); }
void ss_imp__strtod_l(void) { crt_strto_double(); }

/* api-ms-win-crt-math (the C standard, and the MS names _copysign and _finite): a double argument is in xmm0 (the second in xmm1), a float is the low lane
 * of xmm0, and the result is in xmm0 (an int result in eax). The answer is the C library's own function on the same arguments. */
static void crt_math_d1(double (*f)(double))
{
    X[0].f64[0] = f(X[0].f64[0]);
}

static void crt_math_d2(double (*f)(double, double))
{
    X[0].f64[0] = f(X[0].f64[0], X[1].f64[0]);
}

static void crt_math_f1(float (*f)(float))
{
    X[0].f32[0] = f(X[0].f32[0]);
}

static void crt_math_f2(float (*f)(float, float))
{
    X[0].f32[0] = f(X[0].f32[0], X[1].f32[0]);
}

void ss_imp_sin(void) { crt_math_d1(sin); }
void ss_imp_cos(void) { crt_math_d1(cos); }
void ss_imp_tan(void) { crt_math_d1(tan); }
void ss_imp_acos(void) { crt_math_d1(acos); }
void ss_imp_exp(void) { crt_math_d1(exp); }
void ss_imp_log(void) { crt_math_d1(log); }
void ss_imp_round(void) { crt_math_d1(round); }
void ss_imp_atan2(void) { crt_math_d2(atan2); }
void ss_imp_pow(void) { crt_math_d2(pow); }
void ss_imp_fmod(void) { crt_math_d2(fmod); }
void ss_imp__copysign(void) { crt_math_d2(copysign); }

void ss_imp_sinf(void) { crt_math_f1(sinf); }
void ss_imp_cosf(void) { crt_math_f1(cosf); }
void ss_imp_tanf(void) { crt_math_f1(tanf); }
void ss_imp_asinf(void) { crt_math_f1(asinf); }
void ss_imp_atanf(void) { crt_math_f1(atanf); }
void ss_imp_expf(void) { crt_math_f1(expf); }
void ss_imp_logf(void) { crt_math_f1(logf); }
void ss_imp_log10f(void) { crt_math_f1(log10f); }
void ss_imp_log2f(void) { crt_math_f1(log2f); }
void ss_imp_roundf(void) { crt_math_f1(roundf); }
void ss_imp_atan2f(void) { crt_math_f2(atan2f); }
void ss_imp_powf(void) { crt_math_f2(powf); }
void ss_imp_fmaxf(void) { crt_math_f2(fmaxf); }
void ss_imp_fminf(void) { crt_math_f2(fminf); }
void ss_imp_copysignf(void) { crt_math_f2(copysignf); }

/* api-ms-win-crt-math!frexp: double frexp(double value xmm0, int *exp rdx): the mantissa in xmm0, the exponent written to the guest's int. */
void ss_imp_frexp(void)
{
    int e = 0;

    X[0].f64[0] = frexp(X[0].f64[0], &e);
    if (R[2] != 0) *(int32_t *)ss_addr(R[2], sizeof e, 1) = e;
}

/* api-ms-win-crt-math!ldexp: double ldexp(double value xmm0, int exp edx): value * 2^exp. */
void ss_imp_ldexp(void)
{
    X[0].f64[0] = ldexp(X[0].f64[0], (int)(int32_t)(uint32_t)R[2]);
}

/* api-ms-win-crt-math!_finite: int _finite(double x xmm0): nonzero when x is neither infinite nor NaN. */
void ss_imp__finite(void)
{
    R[0] = isfinite(X[0].f64[0]) ? 1u : 0u;
}

/* api-ms-win-crt-math!_dclass, _fdclass (Issue #2894): short f(double x xmm0) and short f(float x xmm0): the class of x as <float.h> names it
 * (_FPCLASS_SNAN 0x1, _FPCLASS_QNAN 0x2, _FPCLASS_NINF 0x4, _FPCLASS_NN 0x8, _FPCLASS_ND 0x10, _FPCLASS_NZ 0x20, _FPCLASS_PZ 0x40,
 * _FPCLASS_PD 0x80, _FPCLASS_PN 0x100, _FPCLASS_PINF 0x200). A NaN is quiet when the top mantissa bit is set. */
#define SS_FPCLASS_SNAN 0x0001u
#define SS_FPCLASS_QNAN 0x0002u
#define SS_FPCLASS_NINF 0x0004u
#define SS_FPCLASS_NN   0x0008u
#define SS_FPCLASS_ND   0x0010u
#define SS_FPCLASS_NZ   0x0020u
#define SS_FPCLASS_PZ   0x0040u
#define SS_FPCLASS_PD   0x0080u
#define SS_FPCLASS_PN   0x0100u
#define SS_FPCLASS_PINF 0x0200u

static uint32_t fp_class(int neg, int nan, int quiet, int inf, int zero, int sub)
{
    if (nan) return quiet ? SS_FPCLASS_QNAN : SS_FPCLASS_SNAN;
    if (inf) return neg ? SS_FPCLASS_NINF : SS_FPCLASS_PINF;
    if (zero) return neg ? SS_FPCLASS_NZ : SS_FPCLASS_PZ;
    if (sub) return neg ? SS_FPCLASS_ND : SS_FPCLASS_PD;
    return neg ? SS_FPCLASS_NN : SS_FPCLASS_PN;
}

void ss_imp__dclass(void)
{
    double x = X[0].f64[0];
    uint64_t b;

    memcpy(&b, &x, sizeof b);
    R[0] = fp_class((int)(b >> 63), isnan(x), (int)((b >> 51) & 1u), isinf(x), x == 0.0, fpclassify(x) == FP_SUBNORMAL);
}

void ss_imp__fdclass(void)
{
    float x = X[0].f32[0];
    uint32_t b;

    memcpy(&b, &x, sizeof b);
    R[0] = fp_class((int)(b >> 31), isnan(x), (int)((b >> 22) & 1u), isinf(x), x == 0.0f, fpclassify(x) == FP_SUBNORMAL);
}

/* api-ms-win-crt-math!_dsign, _fdsign (Issue #2894): int f(double x xmm0) and int f(float x xmm0): 1 when the sign bit of x is set, else 0 (so -0.0 gives 1). */
void ss_imp__dsign(void)
{
    uint64_t b;
    double x = X[0].f64[0];

    memcpy(&b, &x, sizeof b);
    R[0] = b >> 63;
}

void ss_imp__fdsign(void)
{
    uint32_t b;
    float x = X[0].f32[0];

    memcpy(&b, &x, sizeof b);
    R[0] = b >> 31;
}

/* dbghelp!MiniDumpWriteDump: BOOL f(HANDLE hProcess, DWORD ProcessId, HANDLE hFile, MINIDUMP_TYPE DumpType, ...). No dump file is written (the browser
 * has no place for one), so the call fails with ERROR_CALL_NOT_IMPLEMENTED. */
void ss_imp_MiniDumpWriteDump(void)
{
    ss_set_last_error(SS_W32_ERR_NOT_IMPLEMENTED);
    R[0] = 0;
}

/* C++ runtime (Issue #2894, Vital.vst3): a throw starts the C++ unwinder, which no code of this runtime models (ss_seh.c answers the SEH
 * tables only), so a throw stops the run by the name of the function that threw, as the other answers of this file stop on what they do
 * not model. The msvcp140 helpers that throw (std::_Xbad_alloc and the rest) end here too. */
static void cxx_throw_stop(const char *api)
{
    ss_stop(api, "a C++ exception is thrown: C++ exception unwinding is not modelled, the run stops here");
}

/* vcruntime140!_purecall: the C++ runtime calls it through a pure virtual slot; no object model here continues the call. */
void ss_imp__purecall(void)
{
    ss_stop("_purecall", "a pure virtual function is called: the run stops here");
}

void ss_imp__CxxThrowException(void)
{
    cxx_throw_stop("_CxxThrowException");
}

/* vcruntime140_1!__CxxFrameHandler4 (Issue #2894): the EH4 frame handler, which the unwinder calls for a C++ frame while it dispatches an exception through
 * that frame. The dispatch is not modelled (ss_seh.c answers the SEH tables only), so the run stops here by this name. */
void ss_imp___CxxFrameHandler4(void)
{
    cxx_throw_stop("__CxxFrameHandler4");
}

void ss_imp_std_Xbad_alloc(void)
{
    cxx_throw_stop("?_Xbad_alloc@std@@YAXXZ");
}

void ss_imp_std_Xbad_function_call(void)
{
    cxx_throw_stop("?_Xbad_function_call@std@@YAXXZ");
}

void ss_imp_std_Xlength_error(void)
{
    cxx_throw_stop("?_Xlength_error@std@@YAXPEBD@Z");
}

void ss_imp_std_Xout_of_range(void)
{
    cxx_throw_stop("?_Xout_of_range@std@@YAXPEBD@Z");
}

void ss_imp_std_Throw_Cpp_error(void)
{
    cxx_throw_stop("?_Throw_Cpp_error@std@@YAXH@Z");
}

/* vcruntime140!__std_terminate: std::terminate. The process ends (the stop that ends the process: ss_stop_process_end). */
void ss_imp___std_terminate(void)
{
    ss_stop_process_end("__std_terminate", "std::terminate is called: the process ends");
}

/* msvcp140!std::uncaught_exceptions (Issue #2894): int f(void), the number of exceptions thrown and not yet caught. A throw stops the run (cxx_throw_stop), so
 * no exception is in flight when a run goes on: the answer is 0. */
void ss_imp_std_uncaught_exceptions(void)
{
    R[0] = 0;
}

/* kernel32!GetCommandLineW (MSDN: GetCommandLineW): a pointer to the process command line, owned by the system
 * (the guest must not free or modify it). The process here is the lifted DLL (GetModuleHandleW(NULL) returns it,
 * decision 0015), so the command line is its virtual path in quotes, no arguments. The page says the OS may
 * prepend a fully qualified path to the executable name: that is what the quoted path is. The value is a
 * decision of 0018, not a Windows rule. */
void ss_imp_GetCommandLineW(void)
{
    static uint16_t *cmd;
    /* Issue #1499 (Phase B): the thread of a program started by ShellExecute has the program's command line (ss_realmod.c) */
    const uint16_t *own = SS_REALMOD_PRESENT() ? ss_realmod_running_cmdline_w() : NULL;
    if (own != NULL) {
        R[0] = (uint64_t)(uintptr_t)own;
        return;
    }
    if (cmd == NULL && ss_appfile_cmdline_w) cmd = (uint16_t *)(uintptr_t)ss_appfile_cmdline_w();
    if (cmd == NULL) {
        static const char q[] = "\"" SS_VIRTUAL_DLL_PATH "\"";
        cmd = ss_w_from_ascii(q);
    }
    R[0] = (uint64_t)(uintptr_t)cmd;
}

/* kernel32!GetCommandLineA (MSDN: GetCommandLineA, decision 0078): "a pointer to the command-line string for the current process",
 * managed by the system; "a conversion of the Unicode command line to the 8-bit process code page". The Unicode command line is the
 * one of GetCommandLineW above, every character of which is ASCII, and the process code page of this environment (ss_locale.c: 1252)
 * keeps ASCII as it is (general knowledge for 1252, as the code in ss_locale.c already assumes), so the bytes are the same ASCII text. */
void ss_imp_GetCommandLineA(void)
{
    static char *cmd;
    /* Issue #1499 (Phase B): the thread of a program started by ShellExecute has the program's command line (ss_realmod.c) */
    const char *own = SS_REALMOD_PRESENT() ? ss_realmod_running_cmdline_a() : NULL;
    if (own != NULL) {
        R[0] = (uint64_t)(uintptr_t)own;
        return;
    }
    if (cmd == NULL && ss_appfile_cmdline_a) {
        const char *t = ss_appfile_cmdline_a();
        if (t) {
            cmd = malloc(strlen(t) + 1);
            if (!cmd) ss_stop("GetCommandLineA", "out of memory");
            memcpy(cmd, t, strlen(t) + 1);
        }
    }
    if (cmd == NULL) {
        static const char q[] = "\"" SS_VIRTUAL_DLL_PATH "\"";
        cmd = malloc(sizeof q);
        if (!cmd) ss_stop("GetCommandLineA", "out of memory");
        memcpy(cmd, q, sizeof q);
    }
    R[0] = (uint64_t)(uintptr_t)cmd;
}

/* kernel32!GetEnvironmentStringsW / FreeEnvironmentStringsW (MSDN, decision 0078). The page's block format is
 * "Var1=Value1\0 Var2=Value2\0 ... VarN=ValueN\0\0": each variable NUL-terminated and one more NUL at the end. A copy of the virtual
 * environment (the standard variables of env_std, then the ones SetEnvironmentVariableW added) is made on every call, in the order
 * of the block. "If the function fails, the return value is NULL" (a failed malloc). The block is read-only for
 * the guest and "should be freed by calling FreeEnvironmentStrings"; FreeEnvironmentStringsW takes "a pointer to a block of environment
 * strings ... obtained by calling the GetEnvironmentStringsW function": any other pointer is not defined by the page (it names no error
 * code for the failure) and stops the run. Success is nonzero. The last error is not touched. */
static uint16_t **env_blocks;
static size_t env_blocks_n, env_blocks_cap;

void ss_imp_GetEnvironmentStringsW(void)
{
    static const char api[] = "GetEnvironmentStringsW";
    static unsigned seen;
    size_t i, total = 1, at = 0;
    uint16_t *blk;

    if (!env_booted) env_boot();
    for (i = 0; i < env_n; i++) total += env_v[i].nlen + 1 + ss_w_len(env_v[i].value) + 1;
    env_log(&seen, api, NULL, 0, "block", total);
    blk = malloc(total * sizeof *blk);
    if (!blk) {
        R[0] = 0;
        return;
    }
    for (i = 0; i < env_n; i++) {
        size_t vl = ss_w_len(env_v[i].value);
        memcpy(blk + at, env_v[i].name, env_v[i].nlen * sizeof *blk);
        at += env_v[i].nlen;
        blk[at++] = '=';
        memcpy(blk + at, env_v[i].value, vl * sizeof *blk);
        at += vl;
        blk[at++] = 0;
    }
    blk[at++] = 0;
    if (env_blocks_n == env_blocks_cap) {
        size_t nc = env_blocks_cap ? env_blocks_cap * 2 : 8;
        uint16_t **nb = realloc(env_blocks, nc * sizeof *nb);
        if (!nb) ss_stop(api, "out of memory");
        env_blocks = nb;
        env_blocks_cap = nc;
    }
    env_blocks[env_blocks_n++] = blk;
    R[0] = (uint64_t)(uintptr_t)blk;
}

void ss_imp_FreeEnvironmentStringsW(void)
{
    static const char api[] = "FreeEnvironmentStringsW";
    size_t i;
    uint64_t p = R[1];

    for (i = 0; i < env_blocks_n; i++) {
        if ((uint64_t)(uintptr_t)env_blocks[i] == p) {
            free(env_blocks[i]);
            env_blocks[i] = env_blocks[--env_blocks_n];
            R[0] = 1;
            return;
        }
    }
    env_fail(api, "a pointer that GetEnvironmentStringsW did not return (or that was already freed): 0, ERROR_INVALID_PARAMETER (assumption)", SS_W32_ERR_INVALID_PARAMETER, 0);
}

/* kernel32!GetStartupInfoW (MSDN: GetStartupInfoW, STARTUPINFOW). lpStartupInfo rcx. The page gives the members
 * and says the structure was specified by the creating process; there is none here, so every member is zero
 * (no flags, no window position or show state, no standard handles, NULL desktop and title) and cb is set to the
 * structure size. The size 0x68 follows from the member types on x64 (and is the value FLEngine stores in cb at
 * 0x40738d). cbReserved2 is 0 and lpReserved2 is NULL (no inherited handles). The page makes lpStartupInfo an [out]
 * parameter and states no rule for the incoming cb, so the incoming cb is not read: whatever it holds (the CRT of
 * dsp_ippv2_x64.dll passes an uninitialised buffer), all 0x68 bytes are zeroed and cb is set (decision 0083, provisional:
 * whether a real kernel32 reads the incoming cb is not in the primary sources). NULL has no rule on the page: nothing is written and a warning is printed (Issue #3046). */
#define SS_STARTUPINFOW_SIZE 0x68u

void ss_imp_GetStartupInfoW(void)
{
    static const char api[] = "GetStartupInfoW";
    uint64_t p = R[1];
    if (p == 0) {
        ss_warn_once(api, "lpStartupInfo is NULL: the page's [out] structure is not given, nothing is written");
        return;
    }
    memset((void *)ss_addr(p, SS_STARTUPINFOW_SIZE, 1), 0, SS_STARTUPINFOW_SIZE);
    ss_st(p, 4, SS_STARTUPINFOW_SIZE);
}

/* ---- ANSI forms reached by a statically linked MSVC CRT start-up (decision 0102 W7, provisional) ---- */

/* kernel32!GetStartupInfoA (MSDN: GetStartupInfoA): STARTUPINFOA has the members of STARTUPINFOW with LPSTR for LPWSTR (8 bytes each on
 * x64), so it is the same 0x68 bytes at the same offsets; the fill is that of GetStartupInfoW (decision 0083). */
void ss_imp_GetStartupInfoA(void)
{
    static const char api[] = "GetStartupInfoA";
    uint64_t p = R[1];
    if (p == 0) {
        ss_warn_once(api, "lpStartupInfo is NULL: the page's [out] structure is not given, nothing is written");
        return;
    }
    memset((void *)ss_addr(p, SS_STARTUPINFOW_SIZE, 1), 0, SS_STARTUPINFOW_SIZE);
    ss_st(p, 4, SS_STARTUPINFOW_SIZE);
}

/* kernel32!GetEnvironmentStrings, the ANSI export (MSDN: GetEnvironmentStringsW / FreeEnvironmentStrings; the ANSI name is that of the
 * same function, reading): the block of GetEnvironmentStringsW in the 8-bit process code page. The virtual environment is converted
 * character by character; a character at or above 0x80 stops the run (the code page conversion of decisions 0084/0091 is not applied
 * here). The block is freed by FreeEnvironmentStringsA, which accepts only a pointer this function returned. */
static char **envA_blocks;
static size_t envA_blocks_n, envA_blocks_cap;

static char env_w_to_cp1252(uint16_t c)
{
    static const uint16_t cp1252_hi[32] = {
        0x20AC, 0x0081, 0x201A, 0x0192, 0x201E, 0x2026, 0x2020, 0x2021, 0x02C6, 0x2030, 0x0160, 0x2039, 0x0152, 0x008D, 0x017D, 0x008F,
        0x0090, 0x2018, 0x2019, 0x201C, 0x201D, 0x2022, 0x2013, 0x2014, 0x02DC, 0x2122, 0x0161, 0x203A, 0x0153, 0x009D, 0x017E, 0x0178,
    };
    unsigned k;
    if (c < 0x80u || (c >= 0xA0u && c < 0x100u)) return (char)(uint8_t)c;
    for (k = 0; k < 32u; k++) if (cp1252_hi[k] == c) return (char)(uint8_t)(0x80u + k);
    return '?';
}

void ss_imp_GetEnvironmentStrings(void)
{
    static const char api[] = "GetEnvironmentStrings";
    static unsigned seen;
    size_t i, j, total = 1, at = 0;
    char *blk;

    if (!env_booted) env_boot();
    for (i = 0; i < env_n; i++) total += env_v[i].nlen + 1 + ss_w_len(env_v[i].value) + 1;
    env_log(&seen, api, NULL, 0, "block", total);
    blk = malloc(total);
    if (!blk) {
        R[0] = 0;
        return;
    }
    for (i = 0; i < env_n; i++) {
        size_t vl = ss_w_len(env_v[i].value);
        for (j = 0; j < env_v[i].nlen; j++) blk[at++] = env_w_to_cp1252(env_v[i].name[j]);
        blk[at++] = '=';
        for (j = 0; j < vl; j++) blk[at++] = env_w_to_cp1252(env_v[i].value[j]);
        blk[at++] = 0;
    }
    blk[at++] = 0;
    if (envA_blocks_n == envA_blocks_cap) {
        size_t nc = envA_blocks_cap ? envA_blocks_cap * 2 : 8;
        char **nb = realloc(envA_blocks, nc * sizeof *nb);
        if (!nb) ss_stop(api, "out of memory");
        envA_blocks = nb;
        envA_blocks_cap = nc;
    }
    envA_blocks[envA_blocks_n++] = blk;
    R[0] = (uint64_t)(uintptr_t)blk;
}

void ss_imp_FreeEnvironmentStringsA(void)
{
    static const char api[] = "FreeEnvironmentStringsA";
    size_t i;
    uint64_t p = R[1];

    for (i = 0; i < envA_blocks_n; i++) {
        if ((uint64_t)(uintptr_t)envA_blocks[i] == p) {
            free(envA_blocks[i]);
            envA_blocks[i] = envA_blocks[--envA_blocks_n];
            R[0] = 1;
            return;
        }
    }
    env_fail(api, "a pointer that GetEnvironmentStrings did not return (or that was already freed): 0, ERROR_INVALID_PARAMETER (assumption)", SS_W32_ERR_INVALID_PARAMETER, 0);
}

/* api-ms-win-crt-environment!getenv, the C standard's function (Issue #2915): char *f(const char *name rcx). The name is narrow (ASCII; the bytes are the characters),
 * the value is read from the same block as GetEnvironmentVariableW and narrowed with the same table as GetEnvironmentStrings. A name that is not there gives
 * NULL. The C standard lets a later call overwrite the string, so one buffer is kept and replaced by the next call. */
void ss_imp_getenv(void)
{
    static const char api[] = "getenv";
    static char *last;
    uint16_t *wname = ss_w_from_ascii((const char *)ss_guest_cstr(R[1], SIZE_MAX));
    const uint16_t *val = ss_env_get(wname);
    size_t vl, i;

    free(wname);
    free(last);
    last = NULL;
    if (val) {
        vl = ss_w_len(val);
        last = malloc(vl + 1);
        if (!last) ss_stop(api, "out of memory");
        for (i = 0; i < vl; i++) last[i] = env_w_to_cp1252(val[i]);
        last[vl] = 0;
    }
    R[0] = (uint64_t)(uintptr_t)last;
}

/* shell32!SHGetFolderPathW and shfolder!SHGetFolderPathW (MSDN: SHGetFolderPathW, CSIDL; decisions 0103 and 0107, PROVISIONAL). hwnd rcx
 * ("Reserved"), csidl edx, hToken r8, dwFlags r9d, pszPath the fifth argument at [rsp+0x28] on entry (the first stack slot after the
 * 32-byte shadow space and the return address; R[4] points at the return address here). Two csidl values are answered, nothing else:
 *  - CSIDL_FONTS (0x0014, from shlobj.h: the Learn CSIDL page lists the constants without numbers; decision 0103): the page says
 *    "CSIDL_FONTS: A virtual folder that contains fonts. A typical path is C:\Windows\Fonts", and SHGetFolderPathW says "Only real folders
 *    are valid. If a virtual folder is specified, this function fails": the contradiction is settled by the PM's instruction for that wall
 *    (answer the font folder). Path SS_VIRTUAL_WINDOWS_DIR + "\\Fonts" = C:\Windows\Fonts.
 *  - CSIDL_APPDATA (0x001a, shlobj.h; decision 0107): "the file system directory that serves as a common repository for application-specific
 *    data", a real folder (the page's list of supported values has CSIDL_APPDATA). Path SS_VIRTUAL_USER_PROFILE_DIR + "\\AppData\\Roaming" =
 *    C:\Users\user\AppData\Roaming (the Windows Vista and later default of FOLDERID_RoamingAppData, which the CSIDL maps to; the user name is
 *    a choice of this environment, there is no other user name in it).
 * Both: S_OK (0), no trailing backslash (page: "The returned path does not include a trailing backslash"), never a host path. hToken must be
 * NULL (the "usually NULL" case; any token needs an access-token model that does not exist here) and dwFlags must be SHGFP_TYPE_CURRENT (0)
 * or SHGFP_TYPE_DEFAULT (1), which give the same path because nothing is redirected. A folder that does not exist yields S_FALSE on a real
 * system; the virtual volume holds no system or profile folder (as GetWindowsDirectoryW says), so existence is not tested. Every other csidl
 * (CSIDL_FLAG_CREATE and CSIDL_FLAG_DONT_VERIFY included), flag, token or a NULL pszPath returns E_INVALIDARG (an assumption; the
 * page names no value for them; Issue #3046) with one warning line. The buffer is "of length
 * MAX_PATH"; the path and the NUL are written. The last error is not touched (HRESULT function).
 * shfolder.dll: the response table has a second row, ("shfolder.dll", "SHGetFolderPathW"), for the same function. The Windows 2000
 * Application Specification says the redistributable SHFOLDER.DLL is a protected system file of Windows 2000 and later, and the old MSDN text
 * of SHGetFolderPath says that SHFolder.dll "always calls the current platform's version of this function" (see decision 0107 for what was and
 * was not read); FLEngine imports SHFolder.dll!SHGetFolderPathW itself (IAT 0x1971820; thunk 0x4262e0) and looks it up with LoadLibraryW +
 * GetProcAddress at 25 call sites (24 copies of the strings). */
#define SS_CSIDL_FONTS 0x0014
#define SS_CSIDL_APPDATA 0x001a
/* Decision 0126 (PROVISIONAL), wall 59: CSIDL_WINDOWS (0x0024, shlobj.h: UNOFFICIAL; the page learn/CSIDL.txt lists the name with FOLDERID_Windows and no number): "The Windows directory or SYSROOT. This corresponds to the %windir% or
 * %SYSTEMROOT% environment variables. A typical path is C:\Windows." A real folder (the page's list). Path SS_VIRTUAL_WINDOWS_DIR, the directory GetWindowsDirectoryW answers (decision 0103), no trailing backslash. */
#define SS_CSIDL_WINDOWS 0x0024
/* Decision 0126 (PROVISIONAL), wall 60: CSIDL_LOCAL_APPDATA (0x001c, shlobj.h: UNOFFICIAL; FOLDERID_LocalAppData on the page): "The file system directory that serves as a data repository for local (nonroaming) applications. A typical
 * path is C:\Documents and Settings\username\Local Settings\Application Data." That typical path is the one of Windows XP; the path of this environment is SS_VIRTUAL_USER_PROFILE_DIR + "\AppData\Local" (the Windows Vista
 * and later default of FOLDERID_LocalAppData, the same reading as CSIDL_APPDATA above): S-localappdata-path, a choice without a source (the page gives the XP path only). A real folder (the page's list). */
#define SS_CSIDL_LOCAL_APPDATA 0x001c
/* numbers from shlobj.h (UNOFFICIAL; the page lists names): */
#define SS_CSIDL_PERSONAL 0x0005
#define SS_CSIDL_COMMON_APPDATA 0x0023
#define SS_CSIDL_PROGRAM_FILES 0x0026
#define SS_CSIDL_PROFILE 0x0028
#define SS_CSIDL_PROGRAM_FILESX86 0x002a
#define SS_CSIDL_PROGRAM_FILES_COMMON 0x002b
#define SS_CSIDL_PROGRAM_FILES_COMMONX86 0x002c
#define SS_FONTS_SUBDIR "\\Fonts"

void ss_imp_SHGetFolderPathW(void)
{
    ss_env_folder_path("SHGetFolderPathW");
}

/* Issue #3046: SHGetFolderPath is an HRESULT function; a request it does not answer returns E_INVALIDARG and the last error is not touched. */
static void folder_fail(const char *api, const char *why)
{
    ss_warn_once(api, why);
    R[0] = SS_HR_E_INVALIDARG;
}

void ss_env_folder_path(const char *api)
{
    uint32_t csidl = (uint32_t)R[2], flags = (uint32_t)R[9];
    uint64_t token = R[8], path = ss_ld(R[4] + 0x28u, 8);
    const char *text;
    uint16_t *w;
    size_t len;
    char why[260];

    if (csidl == SS_CSIDL_FONTS) {
        text = SS_VIRTUAL_WINDOWS_DIR SS_FONTS_SUBDIR;
    } else if (csidl == SS_CSIDL_APPDATA) {
        text = SS_VIRTUAL_APPDATA_DIR;
    } else if (csidl == SS_CSIDL_WINDOWS) {
        text = SS_VIRTUAL_WINDOWS_DIR;
    } else if (csidl == SS_CSIDL_LOCAL_APPDATA) {
        text = SS_VIRTUAL_LOCALAPPDATA_DIR;
    } else if (csidl == SS_CSIDL_PROGRAM_FILES || csidl == SS_CSIDL_PROGRAM_FILESX86) {
        /* Decision 0126 (PROVISIONAL), wall 80 (S-programfiles): CSIDL_PROGRAM_FILES: "The Program Files folder. A typical path is C:\Program Files" (learn/CSIDL.txt). CSIDL_PROGRAM_FILESX86 (0x2a) is on the page with FOLDERID_ProgramFilesX86
         * and NO typical path: this machine is a 64-bit environment whose product lives under "C:\Program Files" (SS_VIRTUAL_DLL_PATH), and has no 32-bit Program Files folder; the guest (a 64-bit program asking for
         * the 32-bit folder, to look for 32-bit plugins) gets the same path as CSIDL_PROGRAM_FILES: a CHOICE WITHOUT A SOURCE (the real answer is "C:\Program Files (x86)", which the page does not give). */
        text = SS_VIRTUAL_PROGRAM_FILES_DIR;
    } else if (csidl == SS_CSIDL_PROFILE || csidl == SS_CSIDL_PERSONAL) {
        /* Decision 0126 (S-profile-personal): CSIDL_PROFILE (0x28): "The user's profile folder. A typical path is C:\Users\username" (the page): SS_VIRTUAL_USER_PROFILE_DIR. CSIDL_PERSONAL (0x05): the page lists CSIDL_PERSONAL
         * with CSIDL_MYDOCUMENTS and no typical path of its own; the guest's own "Documents\Image-Line\" base (reg seed [Shared data] C:\Users\user\Documents\Image-Line\) shows that Documents is under the profile:
         * SS_VIRTUAL_USER_PROFILE_DIR + "\\Documents" (a choice). */
        text = csidl == SS_CSIDL_PROFILE ? SS_VIRTUAL_USER_PROFILE_DIR : SS_VIRTUAL_DOCUMENTS_DIR;
    } else if (csidl == SS_CSIDL_PROGRAM_FILES_COMMON || csidl == SS_CSIDL_PROGRAM_FILES_COMMONX86) {
        /* Decision 0126 (S-programfiles-common, wall 80b): CSIDL_PROGRAM_FILES_COMMON (0x2b): "A folder for components that are shared across applications. A typical path is C:\Program Files\Common" (the page; it adds "Valid
         * only for Windows XP"); CSIDL_PROGRAM_FILES_COMMONX86 (0x2c) has no typical path on the page. The real path is "C:\Program Files\Common Files": a choice without a source. Both answer it. */
        text = SS_VIRTUAL_COMMON_FILES_DIR;
    } else if (csidl == SS_CSIDL_COMMON_APPDATA) {
        /* Decision 0126 (S-commonappdata): CSIDL_COMMON_APPDATA (0x23, FOLDERID_ProgramData): "application data for all users. A typical path is C:\Documents and Settings\All Users\Application Data" (Windows XP's); the Vista and
         * later path of FOLDERID_ProgramData is "C:\ProgramData": a choice without a source (the page gives the XP path only). */
        text = SS_VIRTUAL_COMMON_APPDATA_DIR;
    } else {
        snprintf(why, sizeof why, "csidl %#x is not answered (answered: 0x05 PERSONAL, 0x14 FONTS, 0x1a APPDATA, 0x1c LOCAL_APPDATA, 0x23 COMMON_APPDATA, 0x24 WINDOWS, 0x26 PROGRAM_FILES, 0x28 PROFILE, 0x2a PROGRAM_FILESX86, 0x2b/0x2c PROGRAM_FILES_COMMON[X86]): E_INVALIDARG (assumption)", csidl);
        folder_fail(api, why);
        return;
    }
    if (token != 0) {
        folder_fail(api, "hToken is not NULL: access tokens are not modelled: E_INVALIDARG (assumption)");
        return;
    }
    if (flags > 1) {
        folder_fail(api, "dwFlags is neither SHGFP_TYPE_CURRENT (0) nor SHGFP_TYPE_DEFAULT (1): E_INVALIDARG (assumption)");
        return;
    }
    if (path == 0) {
        folder_fail(api, "pszPath is NULL: the page does not define it: E_INVALIDARG (assumption)");
        return;
    }
    w = ss_w_from_ascii(text);
    len = ss_w_len(w);
    ss_w_write(path, w, len + 1);
    free(w);
    R[0] = 0;
}

/* ---- computer name and user name (decision 0112, PROVISIONAL) ---- */

_Static_assert(sizeof(SS_VIRTUAL_COMPUTER_NAME) - 1 <= SS_COMPUTERNAME_NETBIOS_MAX, "the NetBIOS name has at most MAX_COMPUTERNAME_LENGTH characters");

/* The text for a COMPUTER_NAME_FORMAT value (Learn, COMPUTER_NAME_FORMAT: the enumerators in the order ComputerNameNetBIOS, ComputerNameDnsHostname,
 * ComputerNameDnsDomain, ComputerNameDnsFullyQualified, ComputerNamePhysicalNetBIOS, ComputerNamePhysicalDnsHostname, ComputerNamePhysicalDnsDomain,
 * ComputerNamePhysicalDnsFullyQualified, ComputerNameMax, that is 0 to 8; the GetComputerNameExW example indexes its description table with the value).
 * Answered: the NetBIOS name (0) and its Physical form (4), and the DNS host name (1) and its Physical form (5). The Physical forms differ from the others only
 * "if the local computer is a node in a cluster" (GetComputerNameExW), and this one is not. The NetBIOS name is "the OEM representation of the DNS host name up to
 * MAX_COMPUTERNAME_LENGTH characters" (Learn, Computer Names) and Windows uses upper-case NetBIOS names (Learn, Naming conventions in Active Directory): the one
 * name is upper case and short enough, so all four values are the same string (which case a DNS host name has is the choice of this environment).
 * Stopped: the DNS domain (2, 6) and the fully qualified names (3, 7): the pages do not say what a computer that is not joined to a domain returns (an empty
 * string and success, or a failure), and "If the local computer is not configured to use DNS names, GetComputerNameEx will not return DNS information" does not
 * say which. ComputerNameMax (8) is "Not used" and no error is documented for it. Any other value is outside the enumeration. */
static const char *computer_name_for_format(const char *api, uint32_t fmt)
{
    char why[200];
    switch (fmt) {
    case 0:
    case 1:
    case 4:
    case 5:
        return SS_VIRTUAL_COMPUTER_NAME;
    case 2:
    case 3:
    case 6:
    case 7:
        snprintf(why, sizeof why, "NameType %u (a DNS domain or a fully qualified name): the pages do not say what a computer that is not joined to a domain returns: 0, ERROR_NOT_SUPPORTED", fmt);
        env_fail(api, why, SS_W32_ERR_NOT_SUPPORTED, 0);
        return NULL;
    case 8:
        env_fail(api, "NameType 8 (ComputerNameMax) is \"Not used\" on the COMPUTER_NAME_FORMAT page: 0, ERROR_INVALID_PARAMETER (assumption)", SS_W32_ERR_INVALID_PARAMETER, 0);
        return NULL;
    default:
        snprintf(why, sizeof why, "NameType %u is outside the COMPUTER_NAME_FORMAT enumeration (0 to 8): 0, ERROR_INVALID_PARAMETER (assumption)", fmt);
        env_fail(api, why, SS_W32_ERR_INVALID_PARAMETER, 0);
        return NULL;
    }
}

static void put_name(uint64_t buf, const char *text, int wide)
{
    size_t i, n = strlen(text);
    for (i = 0; i <= n; i++) {
        if (wide) ss_st(buf + 2u * i, 2, (uint8_t)text[i]);
        else ss_st(buf + i, 1, (uint8_t)text[i]);
    }
}

/* The in/out size protocol of the four calls (Learn: GetComputerNameExW / GetComputerNameW / GetUserNameW, parameter nSize / lpnSize / pcbBuffer): "On input,
 * specifies the size of the buffer, in TCHARs. On output, receives the number of TCHARs copied to the destination buffer, not including the terminating null
 * character" (the two computer-name calls) or "including the terminating null character" (GetUserNameW, count_nul). Too small: the call fails with `err` and the
 * size receives "the size of the buffer required, including the terminating null character"; the buffer is not written (the pages do not say; inference from
 * "the function fails"). A size of 0 is always too small, so a NULL buffer with size 0 gets the required size (GetComputerNameExW: "set this parameter to NULL and
 * use the required buffer size returned in the lpnSize parameter"). Stops: a NULL size pointer; for GetComputerNameExW (is_ex) a NULL buffer with a non-zero size
 * ("If lpBuffer is NULL, this parameter must be zero"); a NULL buffer with a size that would hold the name (the pages define no such call). The last error is not
 * touched on success. TCHAR is the 16-bit character of the W forms and the byte of the A form. */
static void name_answer(const char *api, const char *text, int wide, uint64_t buf, uint64_t psize, uint32_t err, int is_ex, int count_nul)
{
    size_t need = strlen(text) + 1;
    uint32_t cap;

    if (psize == 0) {
        env_fail(api, "the size pointer is NULL: 0, ERROR_INVALID_PARAMETER (assumption)", SS_W32_ERR_INVALID_PARAMETER, 0);
        return;
    }
    cap = (uint32_t)ss_ld(psize, 4);
    if (is_ex && buf == 0 && cap != 0) {
        env_fail(api, "lpBuffer is NULL but *nSize is not zero: the page says it must be zero: 0, ERROR_INVALID_PARAMETER (assumption)", SS_W32_ERR_INVALID_PARAMETER, 0);
        return;
    }
    if (cap < need) {
        ss_st(psize, 4, (uint32_t)need);
        ss_set_last_error(err);
        R[0] = 0;
        return;
    }
    if (buf == 0) {
        env_fail(api, "lpBuffer is NULL and the size would hold the name: the page defines no such call: 0, ERROR_INVALID_PARAMETER (assumption)", SS_W32_ERR_INVALID_PARAMETER, 0);
        return;
    }
    put_name(buf, text, wide);
    ss_st(psize, 4, (uint32_t)(count_nul ? need : need - 1));
    R[0] = 1;
}

/* kernel32!GetComputerNameExW (Learn: GetComputerNameExW; decision 0112). NameType ecx, lpBuffer rdx, nSize r8. All 26 call sites of FLEngine pass NameType 0
 * (ComputerNameNetBIOS) and a buffer of 0x2000 TCHARs (25 sites) or 0x3ff (one site), and 25 of them ignore the return value and read the buffer up to its NUL
 * (so a failure that leaves the buffer alone would make them read what the buffer held before). Too small: ERROR_MORE_DATA (234). */
void ss_imp_GetComputerNameExW(void)
{
    static const char api[] = "GetComputerNameExW";
    const char *text = computer_name_for_format(api, (uint32_t)R[1]);
    if (text != NULL) name_answer(api, text, 1, R[2], R[8], SS_W32_ERR_MORE_DATA, 1, 0);
}

/* kernel32!GetComputerNameExA: the 8-bit form (Learn: the page is that of GetComputerNameExW with "(ANSI)"). The name is ASCII, so the bytes are the characters
 * (the process code page 1252 keeps ASCII, as ss_locale.c assumes). FLEngine and the bundled DLLs do not import it; the row is here because decision 0112
 * asks for the pair. */
void ss_imp_GetComputerNameExA(void)
{
    static const char api[] = "GetComputerNameExA";
    const char *text = computer_name_for_format(api, (uint32_t)R[1]);
    if (text != NULL) name_answer(api, text, 0, R[2], R[8], SS_W32_ERR_MORE_DATA, 1, 0);
}

/* kernel32!GetComputerNameW (Learn: GetComputerNameW): "retrieves only the NetBIOS name"; lpBuffer rcx, nSize rdx. "The buffer size should be large enough to
 * contain MAX_COMPUTERNAME_LENGTH + 1 characters" (the single FLEngine site, 0x5df888, passes the size 32 while its buffer, at rbp+0x64, lies 32 bytes before the
 * size variable at rbp+0x84: 16 TCHARs, reading of the frame; the 15-character name and its NUL fit).
 * Too small: ERROR_BUFFER_OVERFLOW (111; this page names it, GetComputerNameExW names ERROR_MORE_DATA). */
void ss_imp_GetComputerNameW(void)
{
    name_answer("GetComputerNameW", SS_VIRTUAL_COMPUTER_NAME, 1, R[1], R[2], SS_W32_ERR_BUFFER_OVERFLOW, 0, 0);
}

/* advapi32!GetUserNameW (Learn: GetUserNameW): lpBuffer rcx, pcbBuffer rdx. The user name is SS_VIRTUAL_USER_NAME (decision 0107 chose "user" for the profile
 * directory). "A buffer size of (UNLEN + 1) characters will hold the maximum length user name"; on success the out size counts the terminating NUL; too small:
 * ERROR_INSUFFICIENT_BUFFER (122). Neither FLEngine nor the bundled DLLs import it; the row is here because decision 0112 asks for it. */
void ss_imp_GetUserNameW(void)
{
    name_answer("GetUserNameW", SS_VIRTUAL_USER_NAME, 1, R[1], R[2], SS_W32_ERR_INSUFFICIENT_BUFFER, 0, 1);
}
