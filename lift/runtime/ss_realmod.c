/* Real modules (see ss_realmod.h; docs/decisions/0082-two-module-load-semantics.md). The mechanism was measured on a synthetic PE in
 * docs/investigations/stage1-two-module.md; the behaviours below that are not in the decision are marked "not decided" and stop or
 * copy that measurement. Standard C only (native and wasm). */
#define SS_REALMOD_IMPL
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include <setjmp.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_imports.h"
#include "ss_callback.h"
#include "ss_dispatch.h"
#include "ss_modules.h"
#include "ss_realmod.h"
#include "ss_seh.h"
#include "ss_sse.h"
#include "ss_x87.h"
#include "ss_x87ctl.h"
#include "ss_thread.h"

/* ss_vfs.c's file lookup (weak: a link without the virtual volume has no file). */
extern int ss_vfs_guest_is_file(const char *api, uint64_t guest) __attribute__((weak));

/* The number of real modules: 512 (Issue #1573: the external plugins need more rows than 192; 192 since Issue #1379: the second wave of plugins, 160 DLLs, makes 170 rows of modules.tsv; 16 before, G9-c step; 8 since decision 0106 until the plugin Fruity Balance made the eighth; decision 0206 measured that a set of 11 images did not fit in 8; the handles of ss_loadimage.h, stride 0x1000 in a 0x210000 region, allow 512). */
#define RM_MAX 512u
/* The executable sections of an image that are kept in its rm_t (Issue #2515: a plugin's indirect call tests its target against them, ss_realmod_code_contains). */
#define RM_CODE_MAX 8u
/* The TLS callbacks of a DLL that the runtime keeps (dll_tls_setup); a DLL with more of them stops the run by name (fail-closed). */
#define DLL_TLS_CB_MAX 8u

/* No real module unless the link brings its own ss_realmod_table and ss_realmod_count. */
const ss_realmod_entry ss_realmod_table[] __attribute__((weak)) = { { NULL, 0 } };
const uint64_t ss_realmod_count __attribute__((weak)) = 0;

enum { ST_NOT_LOADED = 0, ST_LOADING = 1, ST_LOADED = 2 };

/* The link's image hook (ss_realmod_map_image) of a module, rm_t.hook. It is run until it answers 0 (RM_MAP_DONE: the image is in memory) or stops (RM_MAP_STOPPED:
 * its registrations are not undone, so no later request runs it again, Issue #3284). A -1 answer keeps RM_MAP_NONE: the next request tries again, as before. */
enum { RM_MAP_NONE = 0, RM_MAP_RUNNING = 1, RM_MAP_DONE = 2, RM_MAP_STOPPED = 3 };

typedef struct {
    uint64_t va;
    size_t len;
    uint8_t *data;
} rm_rw_sec_t;

typedef struct {
    uint64_t entry;     /* VA of AddressOfEntryPoint (DllMain) */
    uint64_t exp_rva;   /* export directory */
    uint64_t exp_size;
    uint32_t size;      /* SizeOfImage */
    unsigned state;
    uint32_t refs;
    int headers;        /* PE headers read */
    int hook;           /* RM_MAP_*: the state of the link's image hook for this module (read_headers) */
    int program;        /* Issue #1499: an .exe image (no IMAGE_FILE_DLL): started by ShellExecute, never by LoadLibrary */
    char *file;         /* the guest path (ASCII, '\'): a program's full path, the file it was started from (Issue #1499, made at its first start); a DLL's path of the load that ran its DllMain (Issue #3008, dropped when that DllMain fails); NULL when none */
    int has_tls;        /* PE IMAGE_DIRECTORY_ENTRY_TLS present for a program (.exe) */
    uint64_t tls_idx_va;/* AddressOfIndex VA in the PE image */
    size_t tls_raw;     /* EndAddressOfRawData - StartAddressOfRawData */
    size_t tls_zero;    /* SizeOfZeroFill */
    uint8_t *tls_template; /* pristine copy of the raw PE TLS template */
    rm_rw_sec_t *rw_secs;  /* pristine post-load snapshot of writable PE sections for clean program relaunch */
    unsigned rw_count;
    uint32_t prog_runs;    /* count of launches of this program */
    uint64_t code[RM_CODE_MAX][2]; /* Issue #2515: [lo, hi) RVAs of the executable sections, read with the headers (read_code_sections) */
    unsigned ncode;        /* their count; above RM_CODE_MAX the sections are read from the image on each test (in_code_section) */
    int dll_tls;           /* a DLL with a TLS directory: dll_tls_setup gave it a slot when its headers were read; the fields below are set then */
    uint64_t dll_tls_idx;  /* the index that TlsAlloc gave the module (AddressOfIndex holds it) */
    uint64_t dll_tls_start;/* VA of the raw template (StartAddressOfRawData) */
    size_t dll_tls_raw;    /* the raw template's size */
    size_t dll_tls_n;      /* the block's size: raw template + zero fill, rounded to 64 */
    uint64_t dll_tls_cb[DLL_TLS_CB_MAX]; /* the TLS callbacks (AddressOfCallBacks), read and checked at the load (dll_tls_setup) */
    unsigned dll_tls_ncb;
} rm_t;

static rm_t mods[RM_MAX];
static int table_ready;

/* Checks the table once, on the first lookup: a wrong table is a build error, so it stops the run by name. */
static void table_check(const char *api)
{
    uint64_t i, j, n = ss_realmod_count;
    char why[512]; /* the messages hold a name of 255 characters (Issue #1523) */

    if (table_ready) return;
    if (n > RM_MAX) ss_stop(api, "ss_realmod_count is larger than the 512 real modules this runtime holds");
    for (i = 0; i < n; i++) {
        const char *name = ss_realmod_table[i].name;
        uint64_t base = ss_realmod_table[i].base;
        const char *p;
        if (name == NULL || name[0] == 0) ss_stop(api, "a real module has no name");
        for (p = name; *p; p++)
            if (*p >= 'A' && *p <= 'Z') ss_stop(api, "a real module name is not lower-case");
        if (strchr(name, '\\') || strchr(name, '/') || strchr(name, ':')) ss_stop(api, "a real module name has a path");
        for (j = 0; j < ss_module_count(); j++) {
            /* a deferred module (decision 0096) is not in the way: a real module of its name wins over it */
            if (strcmp(name, ss_module_name(j)) == 0 && !ss_module_is_deferred(j)) {
                snprintf(why, sizeof why, "real module \"%s\" has the name of a virtual module", name);
                ss_stop(api, why);
            }
        }
        if (base == 0 || (base & 0xFFFFu) != 0 || base == SS_EXE_HANDLE || base >= SS_MODULE_HANDLE_BASE) {
            snprintf(why, sizeof why, "real module \"%s\": base %#llx is not usable (a nonzero multiple of 64 K, not 0x400000, below the virtual module handles)",
                     name, (unsigned long long)base);
            ss_stop(api, why);
        }
        for (j = 0; j < i; j++) {
            if (strcmp(name, ss_realmod_table[j].name) == 0 || base == ss_realmod_table[j].base) {
                snprintf(why, sizeof why, "real module \"%s\" repeats a name or a base of an earlier entry", name);
                ss_stop(api, why);
            }
        }
    }
    table_ready = 1;
}

/* Decision 0183 (wrp1, PROVISIONAL): see ss_realmod.h. No entry unless the link brings its own table. */
const ss_realmod_path_entry ss_realmod_path_table[] __attribute__((weak)) = { { NULL, NULL } };
const uint64_t ss_realmod_path_count __attribute__((weak)) = 0;

/* The path-table entry whose suffix the path u[0..n) ends with (the rule of ss_realmod_find_path), or -1. Runs of '\' (and '/') are one separator
 * (a path written as ProgramData\\Kilohearts\HeartCore.core_64 names the same file as the single-separator form). */
static int path_entry_of(const uint16_t *u, size_t n)
{
    char buf[520];
    size_t i, k, m = 0;
    uint64_t e;
    if (n == 0 || n >= sizeof buf) return -1;
    for (i = 0; i < n; i++) {
        uint16_t c = u[i];
        if (c > 0x7f) return -1;
        if (c >= 'A' && c <= 'Z') c = (uint16_t)(c - 'A' + 'a');
        if (c == '/') c = '\\';
        if (c == '\\' && m > 0 && buf[m - 1] == '\\') continue;
        buf[m++] = (char)c;
    }
    buf[m] = 0;
    n = m;
    for (e = 0; e < ss_realmod_path_count; e++) {
        const char *suf = ss_realmod_path_table[e].suffix;
        size_t sl = strlen(suf);
        if (sl > n) continue;
        k = n - sl;
        if (strcmp(buf + k, suf) != 0) continue;
        if (k > 0 && buf[k - 1] != '\\') continue;
        return (int)e;
    }
    return -1;
}

int ss_realmod_find_path(const uint16_t *u, size_t n)
{
    int e = path_entry_of(u, n);
    return e < 0 ? -1 : ss_realmod_find(ss_realmod_path_table[e].name);
}

int ss_realmod_find(const char *name)
{
    uint64_t i;
    table_check("ss_realmod_find");
    for (i = 0; i < ss_realmod_count; i++)
        if (strcmp(ss_realmod_table[i].name, name) == 0) return (int)i;
    return -1;
}

uint64_t ss_realmod_base_of(int idx)
{
    table_check("ss_realmod_base_of");
    return idx >= 0 && (uint64_t)idx < ss_realmod_count ? ss_realmod_table[idx].base : 0;
}

uint64_t ss_realmod_total(void)
{
    table_check("ss_realmod_total");
    return ss_realmod_count;
}

const char *ss_realmod_name(int idx)
{
    table_check("ss_realmod_name");
    return ss_realmod_table[idx].name;
}

uint64_t ss_realmod_base(int idx)
{
    table_check("ss_realmod_base");
    return ss_realmod_table[idx].base;
}

int ss_realmod_find_handle(uint64_t h)
{
    uint64_t i;
    table_check("ss_realmod_find_handle");
    for (i = 0; i < ss_realmod_count; i++)
        if (ss_realmod_table[i].base == h) return (int)i;
    return -1;
}

/* Issue #1341: the image of a real module is mapped when the guest first asks for the module (LoadLibrary), not at start. The link may define this (harness/two/main_two.c): it reads the module's file and maps the
 * PE image at the table's base, before the headers are read below. A link without it maps every image at start, as before. Returns 0 when the image is in memory, -1 when it is not (the file
 * could not be mapped, or its separate module failed to load): the module then does not load (ss_realmod_load answers NULL and ERROR_MOD_NOT_FOUND), and nothing is registered for it.
 * The hook runs once after it answers 0 or stops (rm_t.hook, Issue #3284): a later request whose headers were not read does not map the image again. */
int ss_realmod_map_image(const char *api, int idx) __attribute__((weak));

/* 1 when the image of real module idx is in the state that its consumers read (ss_seh.c, and the resource lookup through ss_rust_bridge.c): always, when the link maps every image at start (no ss_realmod_map_image);
 * otherwise once its PE headers are read (ss_realmod_load, the first LoadLibrary). An image that the hook mapped, whose headers then failed, is 0: it is in memory, but it is not
 * a PE image that its consumers can read. */
int ss_realmod_image_mapped(int idx)
{
    table_check("ss_realmod_image_mapped");
    return idx >= 0 && (uint64_t)idx < ss_realmod_count && (!ss_realmod_map_image || mods[idx].headers);
}

/* Issue #1826: the index of the real module whose image holds address a (SizeOfImage from its PE headers, read by ss_realmod_load), or -1. A stop of VirtualProtect names the module and its base by this. */
int ss_realmod_image_at(uint64_t a)
{
    uint64_t i;

    table_check("ss_realmod_image_at");
    for (i = 0; i < ss_realmod_count; i++) {
        const rm_t *m = &mods[i];
        uint64_t base = ss_realmod_table[i].base;

        if (m->headers && a >= base && a - base < m->size) return (int)i;
    }
    return -1;
}

/* Frees the TLS template and the writable sections that a program's capture kept, so that the capture starts from none (Issue #3284: a capture that stopped in
 * the middle leaves a part of them, and its retry must not add to that part). */
static void program_snapshot_drop(rm_t *m)
{
    unsigned k;

    for (k = 0; k < m->rw_count; k++) free(m->rw_secs[k].data);
    free(m->rw_secs);
    m->rw_secs = NULL;
    m->rw_count = 0;
    free(m->tls_template);
    m->tls_template = NULL;
    m->has_tls = 0;
}

/* Captures a program's (.exe) PE TLS template and pristine post-load writable sections before its entry point runs. */
static void program_capture_pristine(const char *api, int idx, uint64_t base, uint64_t lfanew, uint64_t opt)
{
    rm_t *m = &mods[idx];
    uint64_t nt = base + lfanew;
    uint32_t nrva = (uint32_t)ss_ld(opt + 108, 4);
    unsigned nsec = (unsigned)ss_ld(nt + 6, 2);
    unsigned opt_sz = (unsigned)ss_ld(nt + 20, 2);
    uint64_t sh = nt + 24 + opt_sz;
    unsigned k;

    program_snapshot_drop(m);
    if (nrva > 9u) {
        uint32_t tls_rva = (uint32_t)ss_ld(opt + 184, 4);
        uint32_t tls_sz = (uint32_t)ss_ld(opt + 188, 4);
        if (tls_rva != 0u && tls_sz >= 0x28u && tls_rva <= m->size && m->size - tls_rva >= 0x28u) {
            uint64_t tdir = base + tls_rva;
            uint64_t start = ss_ld(tdir + 0, 8);
            uint64_t end = ss_ld(tdir + 8, 8);
            uint64_t idxva = ss_ld(tdir + 16, 8);
            uint32_t zfill = (uint32_t)ss_ld(tdir + 32, 4);
            if (end >= start && start >= base && end <= base + m->size) {
                size_t raw = (size_t)(end - start);
                uint8_t *tpl = NULL;
                if (raw > 0) {
                    tpl = (uint8_t *)malloc(raw);
                    if (!tpl) ss_stop(api, "out of memory for program TLS template");
                    memcpy(tpl, (const void *)ss_addr(start, 1, 0), raw);
                }
                m->has_tls = 1;
                m->tls_idx_va = idxva;
                m->tls_raw = raw;
                m->tls_zero = zfill;
                m->tls_template = tpl;
            }
        }
    }

    if (nsec > 0 && nsec <= 128u) {
        m->rw_secs = (rm_rw_sec_t *)calloc(nsec, sizeof(*m->rw_secs));
        if (!m->rw_secs) ss_stop(api, "out of memory for program writable section snapshot table");
        for (k = 0; k < nsec; k++, sh += 40u) {
            uint32_t vsize = (uint32_t)ss_ld(sh + 8, 4);
            uint32_t vaddr = (uint32_t)ss_ld(sh + 12, 4);
            uint32_t rsize = (uint32_t)ss_ld(sh + 16, 4);
            uint32_t chars = (uint32_t)ss_ld(sh + 36, 4);
            size_t len;
            uint8_t *copy;

            if ((chars & 0x80000000u) == 0u) continue;
            if (vaddr >= m->size) continue;
            len = vsize > rsize ? (size_t)vsize : (size_t)rsize;
            if (len > (size_t)(m->size - vaddr)) len = (size_t)(m->size - vaddr);
            if (len == 0) continue;
            copy = (uint8_t *)malloc(len);
            if (!copy) ss_stop(api, "out of memory for program writable section snapshot");
            memcpy(copy, (const void *)ss_addr(base + vaddr, 1, 0), len);
            m->rw_secs[m->rw_count].va = base + vaddr;
            m->rw_secs[m->rw_count].len = len;
            m->rw_secs[m->rw_count].data = copy;
            m->rw_count++;
        }
    }
}

static void program_restore_writable(int idx)
{
    const rm_t *m = &mods[idx];
    unsigned k;

    for (k = 0; k < m->rw_count; k++) {
        memcpy((void *)ss_addr(m->rw_secs[k].va, 1, 1), m->rw_secs[k].data, m->rw_secs[k].len);
    }
}

/* Issue #2515: the executable sections of the image at nt (the section table follows the optional header, PE format), kept in m->code. */
static void read_code_sections(rm_t *m, uint64_t nt)
{
    uint64_t n = ss_ld(nt + 6, 2), sh = nt + 24 + ss_ld(nt + 20, 2), k;

    m->ncode = 0;
    for (k = 0; k < n; k++, sh += 40) {
        uint64_t vsize = ss_ld(sh + 8, 4), vaddr = ss_ld(sh + 12, 4);

        if (!(ss_ld(sh + 36, 4) & 0x20000000u)) continue;
        if (m->ncode < RM_CODE_MAX) {
            m->code[m->ncode][0] = vaddr;
            m->code[m->ncode][1] = vaddr + vsize;
        }
        m->ncode++;
    }
}

/* Implicit TLS of a DLL of the table (Learn, PE format, "The .tls Section"), for every module with a TLS directory and not only a VST3 row (Issue #2774). The headers
 * are read at the first LoadLibrary (read_headers); dll_tls_setup gives the module a slot (TlsAlloc) and writes its index to AddressOfIndex, before the first DllMain and the
 * TLS callbacks. A thread's block is the raw template at StartAddressOfRawData followed by the zero fill: the first thread (ss_tls_values) and the thread that loads the
 * module get it then, and a thread that starts later gets one for each such module (ss_realmod_thread_notify). A thread that was started before the load and is not the
 * loader has no block: the runtime keeps no list of the live threads (a limitation, not decided). A link without TlsAlloc has no TLS slots (a harness). */
extern uint64_t ss_tls_values[] __attribute__((weak));
void ss_imp_TlsAlloc(void) __attribute__((weak));

/* The block of the module in table tbl (the TLS slots of one thread): made once per table, from the template. */
static void dll_tls_block(const rm_t *m, uint64_t *tbl)
{
    uint8_t *blk;

    if (tbl[m->dll_tls_idx]) return;
    blk = (uint8_t *)aligned_alloc(64u, m->dll_tls_n);
    if (!blk) ss_stop("ss_realmod", "out of memory for a real module's TLS block");
    memset(blk, 0, m->dll_tls_n);
    if (m->dll_tls_raw > 0) memcpy(blk, (const void *)ss_addr(m->dll_tls_start, 1, 0), m->dll_tls_raw);
    tbl[m->dll_tls_idx] = (uint64_t)(uintptr_t)blk;
}

/* The TLS directory of the image at base (its optional header is at opt): a slot, the index in AddressOfIndex, the template and the callbacks. Called for a DLL only.
 * Issue #3284: every check is made before ss_imp_TlsAlloc, because the runtime never gives an index back (ss_imp_TlsFree does not reuse it): a stop after the call would
 * take an index at each retry of the load (read_headers_guarded). Only the block's allocation below can stop after it, and only when the memory is exhausted. */
static void dll_tls_setup(const char *api, int idx, uint64_t base, uint64_t opt)
{
    rm_t *m = &mods[idx];
    uint32_t rva, sz, zero;
    uint64_t tdir, start, end, idxva, cbs, *cur;
    uint64_t cb[DLL_TLS_CB_MAX];
    unsigned ncb = 0;
    size_t n;

    if (ss_ld(opt + 108, 4) <= 9u) return;
    rva = (uint32_t)ss_ld(opt + 184, 4);
    sz = (uint32_t)ss_ld(opt + 188, 4);
    if (rva == 0u || sz < 0x28u) return;
    if (rva > m->size || m->size - rva < 0x28u) ss_stop(api, "a real module's TLS directory lies outside its image");
    tdir = base + rva;
    start = ss_ld(tdir, 8);
    end = ss_ld(tdir + 8, 8);
    idxva = ss_ld(tdir + 16, 8);
    cbs = ss_ld(tdir + 24, 8);
    zero = (uint32_t)ss_ld(tdir + 32, 4);
    if (end < start || start < base || end > base + m->size) ss_stop(api, "a real module's TLS template lies outside its image");
    if (idxva < base || idxva - base > m->size - 4u) ss_stop(api, "a real module's TLS index lies outside its image");
    if (cbs) {
        if (cbs < base || cbs >= base + m->size) ss_stop(api, "a real module's TLS callback array lies outside its image");
        for (uint64_t at = cbs;; at += 8u) {
            uint64_t v;

            if (at + 8u > base + m->size) ss_stop(api, "a real module's TLS callback array runs past its image");
            v = ss_ld(at, 8);
            if (v == 0) break;
            if (ncb == DLL_TLS_CB_MAX) ss_stop(api, "a real module has more TLS callbacks than the runtime keeps");
            if (v < base || v >= base + m->size) ss_stop(api, "a real module's TLS callback lies outside its image");
            cb[ncb++] = v;
        }
    }
    if (!ss_imp_TlsAlloc) ss_stop(api, "a real module has a TLS directory, and this runtime has no TlsAlloc");
    ss_imp_TlsAlloc();
    if ((uint32_t)R[0] == 0xFFFFFFFFu) ss_stop(api, "no TLS index is left for a real module");
    m->dll_tls_idx = (uint32_t)R[0];
    ss_st(idxva, 4, m->dll_tls_idx);
    m->dll_tls_start = start;
    m->dll_tls_raw = (size_t)(end - start);
    n = m->dll_tls_raw + zero;
    m->dll_tls_n = n ? (n + 63u) & ~(size_t)63u : 64u;
    memcpy(m->dll_tls_cb, cb, ncb * sizeof cb[0]);
    m->dll_tls_ncb = ncb;
    m->dll_tls = 1;
    fprintf(stderr, "fle: TLS of %s: index %llu, template %zu B + zero fill %u B\n", ss_realmod_table[idx].name, (unsigned long long)m->dll_tls_idx, m->dll_tls_raw, zero);
    dll_tls_block(m, ss_tls_values);
    cur = ss_thread_tls_values ? ss_thread_tls_values() : NULL;
    if (cur && cur != ss_tls_values) dll_tls_block(m, cur);
}

/* The TLS callbacks of module idx (AddressOfCallBacks, read at the load by dll_tls_setup), called with (base, reason, NULL) in the order of the array (Learn, "TLS Callback Functions"). */
static void dll_tls_callbacks(int idx, uint32_t reason)
{
    const rm_t *m = &mods[idx];
    uint64_t base = ss_realmod_table[idx].base;

    for (unsigned k = 0; k < m->dll_tls_ncb; k++)
        (void)ss_call_guest(m->dll_tls_cb[k], base, reason, 0, 0);
}

/* The PE headers of the image that the harness mapped at the base: DOS and NT signatures, PE32+, entry point and export directory. 0 when the image is in memory, -1 when the link could not map it
 * (ss_realmod_map_image); the module's state is not changed then. The hook is run once (rm_t.hook): a retry after the headers failed does not map the image again. */
static int read_headers(const char *api, int idx)
{
    rm_t *m = &mods[idx];
    uint64_t base = ss_realmod_table[idx].base, lfanew, opt, rva;
    char why[512]; /* the message holds a name of 255 characters (Issue #1523) */

    if (m->headers) return 0;
    if (m->hook == RM_MAP_STOPPED) return -1;
    if (ss_realmod_map_image && m->hook == RM_MAP_NONE) {
        m->hook = RM_MAP_RUNNING;
        if (ss_realmod_map_image(api, idx) != 0) {
            m->hook = RM_MAP_NONE;
            return -1;
        }
        m->hook = RM_MAP_DONE;
    }
    if ((uint16_t)ss_ld(base, 2) != 0x5a4d || (lfanew = ss_ld(base + 0x3c, 4)) < 0x40 || lfanew > 0x1000 ||
        (uint32_t)ss_ld(base + lfanew, 4) != 0x4550) {
        snprintf(why, sizeof why, "real module \"%s\": no PE image is mapped at %#llx", ss_realmod_table[idx].name, (unsigned long long)base);
        ss_stop(api, why);
    }
    opt = base + lfanew + 24;
    if ((uint16_t)ss_ld(opt, 2) != 0x20b) ss_stop(api, "a real module is not a PE32+ image");
    rva = ss_ld(opt + 16, 4);
    if (rva == 0) ss_stop(api, "a real module has no entry point (a DLL without DllMain is not modelled)");
    m->entry = base + rva;
    m->exp_rva = ss_ld(opt + 112, 4);
    m->exp_size = ss_ld(opt + 116, 4);
    m->size = (uint32_t)ss_ld(opt + 56, 4);
    m->program = (ss_ld(base + lfanew + 22, 2) & 0x2000u) == 0;   /* FileHeader.Characteristics: IMAGE_FILE_DLL 0x2000 is clear for an .exe */
    read_code_sections(m, base + lfanew);
    if (m->program) program_capture_pristine(api, idx, base, lfanew, opt);
    m->headers = 1;
    if (!m->program) dll_tls_setup(api, idx, base, opt);
    if (!m->program) {   /* Issue #2515: the span of the DLL images, the first test of an indirect call into a plugin (ss_dispatch.h) */
        if (base < ss_realmod_span_lo) ss_realmod_span_lo = base;
        if (base + m->size > ss_realmod_span_hi) ss_realmod_span_hi = base + m->size;
    }
    return 0;
}

/* 1 when va lies in a section of the image at base that has IMAGE_SCN_MEM_EXECUTE (0x20000000). The section table follows the optional header (PE format). */
static int in_code_section(uint64_t base, uint64_t va)
{
    uint64_t nt = base + ss_ld(base + 0x3c, 4), sh, rva = va - base, n, k;

    n = ss_ld(nt + 6, 2);
    sh = nt + 24 + ss_ld(nt + 20, 2);
    for (k = 0; k < n; k++, sh += 40) {
        uint64_t vsize = ss_ld(sh + 8, 4), vaddr = ss_ld(sh + 12, 4);
        if (rva >= vaddr && rva - vaddr < vsize && (ss_ld(sh + 36, 4) & 0x20000000u)) return 1;
    }
    return 0;
}

/* Issue #2515: 1 when va is in an executable section of the module idx: the sections read with its headers (read_code_sections), or, for an image with more than
 * RM_CODE_MAX of them, the section table. */
static int module_code_at(uint64_t idx, uint64_t va)
{
    const rm_t *m = &mods[idx];
    uint64_t base = ss_realmod_table[idx].base, rva = va - base;
    unsigned k;

    if (m->ncode > RM_CODE_MAX) return in_code_section(base, va);
    for (k = 0; k < m->ncode; k++)
        if (rva >= m->code[k][0] && rva < m->code[k][1]) return 1;
    return 0;
}

/* Issue #1421: a `jmp [rip+disp32]` (FF 25, or 48 FF 25 as MSVC writes it in a thunk) in an executable section of a real module's image is the jump
 * through its slot, which is what the lifted code of that instruction does. The lifter makes function entries of the code that a guest reaches by a
 * call; a thunk that follows the padding of another function and is taken only by its address (a `lea`, then an indirect call or a jump through a
 * stored pointer) is not one, and an indirect call to it misses the table (ss_dispatch_miss, which asks ss_win_try_thunk). 1 and *target = the slot's
 * value when va is such a thunk, else 0 (the caller then stops by name, as before). */
int ss_realmod_jmp_thunk(uint64_t va, uint64_t *target)
{
    uint64_t i, p;

    table_check("ss_realmod_jmp_thunk");
    for (i = 0; i < ss_realmod_count; i++) {
        const rm_t *m = &mods[i];
        uint64_t base = ss_realmod_table[i].base;

        if (!m->headers || va < base || va - base >= m->size) continue;
        if (!in_code_section(base, va)) return 0;
        p = va + ((ss_ld(va, 1) & 0xF0u) == 0x40u ? 1 : 0);
        if (ss_ld(p, 1) != 0xFFu || ss_ld(p + 1, 1) != 0x25u) return 0;
        *target = ss_ld(p + 6 + (uint64_t)(int64_t)(int32_t)(uint32_t)ss_ld(p + 2, 4), 8);
        return 1;
    }
    return 0;
}

/* DllMain(hinstDLL = base, reason, lpvReserved = NULL): lpvReserved is NULL for a dynamic load and for the call that follows a failed
 * load (Learn, DllMain). ss_call_guest needs R[4] to be the stack pointer of the running API, which it is inside LoadLibrary*. */
/* Decision 0200 (wrp3): the link's work for every thread that is not TLS (the PEB pointer of its TEB, harness/two/wrp1_vst3.c, Issue #1326), called by ss_realmod_thread_notify in the
 * context of the thread that starts (reason 2) or ends (reason 3). The TLS of the modules is not the link's: see dll_tls_setup. The weak reference keeps a link without that file building. */
void ss_realmod_pre_thread(uint32_t reason) __attribute__((weak));

/* Issue #2515 (PIN-04): 1 when va is in an executable section of a real module that is a DLL (not a program) and whose PE headers were read, so that a call into it is a
 * plugin call (ss_call_guest, ss_callback.c). The state of the module does not count: one that is being loaded, one that is loaded, and one whose load failed (its image
 * stays mapped) are all plugin code. A module of the table whose headers are not read is not plugin code. */
int ss_realmod_code_contains(uint64_t va)
{
    uint64_t i;

    if (va < ss_realmod_span_lo || va >= ss_realmod_span_hi) return 0;
    for (i = 0; i < ss_realmod_count; i++) {
        const rm_t *m = &mods[i];
        uint64_t base = ss_realmod_table[i].base;

        if (!m->headers || m->program || va < base || va - base >= m->size) continue;
        return module_code_at(i, va);
    }
    return 0;
}

/* Issue #2515 (PIN-04): the plugin boundary. A call that the runtime makes into the code of a real module (its DllMain) runs under a guard. A stop inside the call
 * (an indirect call to 0, an unresolved exception, a stop in a host API that the plugin calls directly, through its import) does not end the run: the stop line is
 * printed by the caller of ss_stop as before, then ss_plugin_guard_fault restores the state of the caller (the landings, the SEH registrations, the callback nesting,
 * the trace depth and the guest registers, XMM6-15, MXCSR, the MMX and x87 state that the call saved) and the call returns 0 with *faulted set. Three stops are not
 * isolated: a stop in host code that the plugin reaches through the dispatch table (ss_plugin_boundary suspends the guard for that call), an exit request
 * (ss_stop_process_end), and a stop outside every guard. They abort the run as before. */
struct ss_plugin_guard {
    struct ss_plugin_guard *prev;
    const char *what;
    ss_landing *landing;
    struct ss_seh_reg *seh;
    struct ss_seh_disp *sehd;
    unsigned cbdepth;
    size_t tdepth;
    uint64_t r[16];
    ss_xmm x[10];
    uint32_t mxcsr;
    uint64_t mm[8];        /* MMX and x87 state: the set that ss_thread.c save_ctx keeps per thread */
    ss_f80 st[8];
    ss_x87_state x87;
    uint8_t mmx_active;
    uint64_t va, arg[4];   /* the call: the entry and rcx, rdx, r8, r9 */
    int *faulted;
    uint64_t vcalls0;      /* Issue #3176: vc_calls when the call started: a Vital.vst3 call counted after it is one of this call */
    jmp_buf jb;
};

void ss_callback_unwind_to(unsigned new_depth) __attribute__((weak));
void trace_set_depth(size_t d) __attribute__((weak));
size_t trace_depth(void) __attribute__((weak));

static void plugin_guard_save_state(struct ss_plugin_guard *g)
{
    unsigned i;

    for (i = 0; i < 16; i++) g->r[i] = R[i];
    memcpy(g->x, &X[6], sizeof g->x);
    g->mxcsr = ss_mxcsr;
    memcpy(g->mm, MM, sizeof g->mm);
    memcpy(g->st, ss_x87_r, sizeof g->st);
    g->x87 = ss_x87;
    g->mmx_active = ss_x87_mmx_active;
}

static void plugin_guard_restore_state(const struct ss_plugin_guard *g)
{
    unsigned i;

    for (i = 0; i < 16; i++) R[i] = g->r[i];
    memcpy(&X[6], g->x, sizeof g->x);
    ss_mxcsr = g->mxcsr;
    memcpy(MM, g->mm, sizeof g->mm);
    memcpy(ss_x87_r, g->st, sizeof g->st);
    ss_x87 = g->x87;
    ss_x87_mmx_active = g->mmx_active;
}

/* Issue #3176: the counts of the real module of Vital.vst3, for the diagnosis of its silent output (Issue #3144). They are count-only: no call takes another path.
 * A call into its image is counted once, by what: at the entry of a guard (ss_plugin_call, plugin_guard_enter) or at an indirect call under a guard that is not the
 * entry of that guard (ss_plugin_boundary). The guard faults are counted for the guards whose call entered Vital.vst3 (g->vcalls0 differs from vc_calls). The return of
 * an indirect call is not seen, so such a fault may come after the Vital.vst3 call returned: the count is "a fault in a call that entered Vital.vst3". The names that
 * GetProcAddress resolves on it are counted in ss_realmod_getproc. The event lines "fle: warn: vital.vst3 ..." print for the first VC_PRINT_FIRST events and then at each
 * power of two, so a loop cannot flood the log. The totals line "fle: warn: vital.vst3 totals: ..." (ss_realmod_vital_totals) prints the running counts with the idle
 * report and before each stop line (ss_env.c), so it shows the counts up to that stop.
 * The prefix is the one of ss_warn that harness/wasm/trace_sigengine.c does not take as fatal; it is not the "fle-warns:" beacon line (app/src/perf/warns.ts). */
#define VC_WHAT_MAX 8u
#define VC_NAME_MAX 64u
#define VC_PRINT_FIRST 32u

typedef struct {
    char what[VC_NAME_MAX];
    uint64_t calls;
} vc_what_t;

static vc_what_t vc_what[VC_WHAT_MAX];
static unsigned vc_nwhat;
static uint64_t vc_calls, vc_faults, vc_procs, vc_other;   /* vc_other: the calls whose what had no slot in vc_what */
static uint64_t vc_reported_calls, vc_reported_faults, vc_reported_procs;
static char vc_last_fault[VC_NAME_MAX];
static const char *vc_last_what = "-";   /* the what of the last counted call: the strings are the names of the table or literals, so the pointer stays valid */
static int vc_idx = -2;   /* the real module of Vital.vst3: -2 until looked up, -1 when the table has none */

/* The real module whose path row is the guest path VST3\Vital.vst3 (the Vital row of lift/plugins/vital/plugin.tsv, Issue #3123), or -1. */
static int vital_idx(void)
{
    uint64_t i;

    if (vc_idx != -2) return vc_idx;
    vc_idx = -1;
    for (i = 0; i < ss_realmod_path_count; i++) {
        if (strcmp(ss_realmod_path_table[i].suffix, "vst3\\vital.vst3") == 0) {
            vc_idx = ss_realmod_find(ss_realmod_path_table[i].name);
            break;
        }
    }
    return vc_idx;
}

/* 1 when va is in the image of the real module of Vital.vst3 and its headers are read. */
static int vital_contains(uint64_t va)
{
    int i = vital_idx();
    uint64_t base;

    if (i < 0 || !mods[i].headers) return 0;
    base = ss_realmod_table[i].base;
    return va >= base && va - base < mods[i].size;
}

static int vc_print_due(uint64_t n)
{
    return n <= VC_PRINT_FIRST || (n & (n - 1)) == 0;
}

static void vc_count_call(const char *what, uint64_t va)
{
    unsigned k, slot = VC_WHAT_MAX;

    vc_calls++;
    vc_last_what = what;
    for (k = 0; k < vc_nwhat; k++)
        if (strcmp(vc_what[k].what, what) == 0) slot = k;
    if (slot == VC_WHAT_MAX && vc_nwhat < VC_WHAT_MAX) {
        slot = vc_nwhat++;
        snprintf(vc_what[slot].what, sizeof vc_what[slot].what, "%s", what);
    }
    if (slot < VC_WHAT_MAX) vc_what[slot].calls++;
    else vc_other++;
    if (!vc_print_due(vc_calls)) return;
    fprintf(stderr, "fle: warn: vital.vst3 call %llu \"%s\" at %#llx\n", (unsigned long long)vc_calls, what, (unsigned long long)va);
}

static void vc_count_fault(const struct ss_plugin_guard *g, const char *api)
{
    vc_faults++;
    snprintf(vc_last_fault, sizeof vc_last_fault, "%s", g->what ? g->what : "?");
    if (!vc_print_due(vc_faults)) return;
    fprintf(stderr, "fle: warn: vital.vst3 guard fault %llu in the call \"%s\" (stop from %s; last vital.vst3 call \"%s\")\n", (unsigned long long)vc_faults,
            vc_last_fault, api, vc_last_what);
}

static void vc_count_proc(const char *name, uint64_t va)
{
    vc_procs++;
    if (!vc_print_due(vc_procs)) return;
    fprintf(stderr, "fle: warn: vital.vst3 GetProcAddress %llu \"%s\" -> %#llx\n", (unsigned long long)vc_procs, name, (unsigned long long)va);
}

/* Issue #3294: the non-finite values of the math calls that Vital.vst3 makes (the functions of ss_env.c and ss_crt_vital.c call ss_realmod_vital_nonfinite
 * with the name of the function, its two inputs (the second is 0 for a one-argument function), its result and the return address of the call). A call counts
 * when an input or the result is NaN or infinite and its caller is in the image of Vital.vst3 (vital_contains, the test of the calls above). Without a
 * vital.vst3 row in the table the caller cannot be told apart, so every such call counts (the totals line says so). The first counted call of a function prints
 * one "fle: warn: vital.vst3 math ..." line; the counts are in the totals line. Count-only: no value is changed. */
#define VNF_MAX 128u

typedef struct {
    const char *fn;
    uint64_t in, out;
    int printed;
} vnf_t;

static vnf_t vnf_tab[VNF_MAX];
static unsigned vnf_n;
static uint64_t vnf_events, vnf_other, vnf_reported_events;

void ss_realmod_vital_nonfinite(const char *fn, uint64_t ra, double in1, double in2, double out)
{
    int in = !isfinite(in1) || !isfinite(in2), res = !isfinite(out);
    vnf_t *e = NULL;
    unsigned k;

    if (!in && !res) return;
    if (vital_idx() >= 0 && !vital_contains(ra)) return;
    vnf_events++;
    for (k = 0; k < vnf_n && !e; k++)
        if (strcmp(vnf_tab[k].fn, fn) == 0) e = &vnf_tab[k];
    if (!e && vnf_n < VNF_MAX) {
        e = &vnf_tab[vnf_n++];
        e->fn = fn;
    }
    if (!e) {
        vnf_other++;
        return;
    }
    e->in += (uint64_t)in;
    e->out += (uint64_t)res;
    if (e->printed) return;
    e->printed = 1;
    fprintf(stderr, "fle: warn: vital.vst3 math %s: the first non-finite value is in the %s (inputs %g and %g, result %g; caller %#llx)\n", fn,
            in ? (res ? "input and result" : "input") : "result", in1, in2, out, (unsigned long long)ra);
}

static void vnf_totals_print(void)
{
    unsigned k;
    int first = 1;

    fprintf(stderr, ", math non-finite (%s):", vital_idx() >= 0 ? "calls from vital.vst3" : "all calls, no vital.vst3 row");
    if (vnf_events == 0) fprintf(stderr, " none");
    for (k = 0; k < vnf_n; k++) {
        if (vnf_tab[k].in == 0 && vnf_tab[k].out == 0) continue;
        fprintf(stderr, "%s %s in %llu out %llu", first ? "" : ",", vnf_tab[k].fn, (unsigned long long)vnf_tab[k].in, (unsigned long long)vnf_tab[k].out);
        first = 0;
    }
    if (vnf_other) fprintf(stderr, "%s other %llu", first ? "" : ",", (unsigned long long)vnf_other);
}

void ss_realmod_vital_totals(void)
{
    unsigned k;

    if (vc_calls == vc_reported_calls && vc_faults == vc_reported_faults && vc_procs == vc_reported_procs && vnf_events == vnf_reported_events) return;
    vc_reported_calls = vc_calls;
    vc_reported_faults = vc_faults;
    vc_reported_procs = vc_procs;
    vnf_reported_events = vnf_events;
    fprintf(stderr, "fle: warn: vital.vst3 totals: calls %llu (by what:", (unsigned long long)vc_calls);
    for (k = 0; k < vc_nwhat; k++)
        fprintf(stderr, "%s \"%s\" %llu", k ? "," : "", vc_what[k].what, (unsigned long long)vc_what[k].calls);
    if (vc_other) fprintf(stderr, ", other %llu", (unsigned long long)vc_other);
    fprintf(stderr, "), guard faults %llu (last what \"%s\"), GetProcAddress %llu", (unsigned long long)vc_faults, vc_faults ? vc_last_fault : "-",
            (unsigned long long)vc_procs);
    vnf_totals_print();
    fprintf(stderr, "\n");
}

void ss_plugin_guard_fault(const char *api)
{
    struct ss_plugin_guard *g = ss_plugin_top;
    struct ss_landing *l;
    uint32_t dropped = 0;

    if (g == NULL) return;
    fprintf(stderr, "fle: plugin fault isolated (%s): the stop above, from %s, ends the call of the plugin only; the call returns 0 and the run goes on\n",
            g->what ? g->what : "?", api ? api : "?");
    if (g->vcalls0 != vc_calls) vc_count_fault(g, api ? api : "?");
    ss_plugin_top = g->prev;
    for (l = ss_landing_top; l && l != g->landing; l = l->prev) dropped++;
    if (dropped) __atomic_fetch_sub(&ss_landing_active, dropped, __ATOMIC_RELEASE);
    ss_landing_top = g->landing;
    ss_seh_top = g->seh;
    ss_seh_cur = g->sehd;
    if (ss_callback_unwind_to) ss_callback_unwind_to(g->cbdepth);
    else ss_callback_depth_set(g->cbdepth);
    if (trace_set_depth) trace_set_depth(g->tdepth);
    plugin_guard_restore_state(g);
    _longjmp(g->jb, 1);
}

uint64_t ss_plugin_call(const char *what, uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9, int *faulted)
{
    struct ss_plugin_guard g;
    uint64_t r;

    g.vcalls0 = vc_calls;
    if (vital_contains(va)) vc_count_call(what, va);
    /* after _setjmp the arguments are read from g only (a local that changes between setjmp and longjmp is not reliable, -Wclobbered) */
    g.prev = ss_plugin_top;
    g.what = what;
    g.va = va;
    g.arg[0] = rcx;
    g.arg[1] = rdx;
    g.arg[2] = r8;
    g.arg[3] = r9;
    g.faulted = faulted;
    g.landing = ss_landing_top;
    g.seh = ss_seh_top;
    g.sehd = ss_seh_cur;
    g.cbdepth = ss_callback_depth();
    g.tdepth = trace_depth ? trace_depth() : 0;
    plugin_guard_save_state(&g);
    ss_plugin_top = &g;
    if (_setjmp(g.jb) != 0) {
        *g.faulted = 1;
        return 0;
    }
    r = ss_call_guest(g.va, g.arg[0], g.arg[1], g.arg[2], g.arg[3]);
    ss_plugin_top = g.prev;
    *g.faulted = 0;
    return r;
}

/* Issue #2515 (PIN-04): 1 when va is a known function entry of the host as a plugin call sees it: not in the code of a real module, not a separate plugin module (xmod,
 * which is plugin code and stays under the guard), and an entry of the host's own modules (ss_dispatch_has). A target that is no known entry (an indirect call to 0)
 * is a plugin's fault, not the host's: it returns 0 and the guard ends that call. The owner tests are presence queries (count_progress 2: nothing runs). */
int ss_plugin_host_code(uint64_t va)
{
    if (ss_realmod_code_contains(va)) return 0;
    if ((va >> 32) == 0 && ss_xmod_dispatch && ss_xmod_dispatch((uint32_t)va, 2)) return 0;
    return ss_dispatch_has(va);
}

/* Makes g the running plugin guard: the caller's state is saved in it, and the caller then sets g->jb with _setjmp (in its own frame). */
static void plugin_guard_enter(struct ss_plugin_guard *g, const char *what, uint64_t va)
{
    g->prev = ss_plugin_top;
    g->what = what;
    g->va = va;
    g->faulted = NULL;
    g->vcalls0 = vc_calls;
    if (vital_contains(va)) vc_count_call(what, va);
    g->landing = ss_landing_top;
    g->seh = ss_seh_top;
    g->sehd = ss_seh_cur;
    g->cbdepth = ss_callback_depth();
    g->tdepth = trace_depth ? trace_depth() : 0;
    plugin_guard_save_state(g);
    ss_plugin_top = g;
}

static void plugin_dispatch_guarded(uint64_t va, int count_progress)
{
    struct ss_plugin_guard g;

    plugin_guard_enter(&g, "an indirect call into a plugin", va);
    if (_setjmp(g.jb) != 0) {
        R[0] = 0;
        return;
    }
    ss_dispatch_core(va, 0, count_progress);
    ss_plugin_top = g.prev;
}

/* Issue #2515 (PIN-04): the dispatch boundary, the one test of every indirect call that ss_dispatch_core makes in the span or under a guard (ss_dispatch.h). With no
 * guard running, a call into the code of a real module runs under a guard (plugin_dispatch_guarded): a stop inside it ends that call only, R[0] is 0, and the guest sees
 * a call that returned. With a guard running, a call into host code (ss_plugin_host_code) suspends the guard for the call, as ss_call_guest does for a host callback:
 * a stop in the host's code is the host's and aborts the run, and the guard is taken back when the call returns. A call into plugin code under a guard goes on under that
 * guard (0 returned: the normal lookup of ss_dispatch_core); a call into Vital.vst3 under a guard is counted here first (Issue #3176), unless it is the entry of that guard,
 * which the entry has counted. Returns 1 when the call was made here. */
int ss_plugin_boundary(uint64_t va, int count_progress)
{
    struct ss_plugin_guard *outer = ss_plugin_top;

    if (outer == NULL) {
        if (!ss_realmod_code_contains(va)) return 0;
        plugin_dispatch_guarded(va, count_progress);
        return 1;
    }
    if (!ss_plugin_host_code(va)) {
        if (outer->va != va && vital_contains(va)) vc_count_call("an indirect call into a plugin", va);
        return 0;
    }
    ss_plugin_top = NULL;
    ss_dispatch_core(va, 0, count_progress);
    ss_plugin_top = outer;
    return 1;
}

#define SS_ERROR_DLL_INIT_FAILED 1114u

static uint32_t call_dllmain(int idx, uint32_t reason, int *faulted)
{
    return (uint32_t)ss_plugin_call(ss_realmod_name(idx), mods[idx].entry, ss_realmod_table[idx].base, reason, 0, 0, faulted);
}

/* Issue #2515 (PIN-04): the loader's work before DllMain(DLL_PROCESS_ATTACH), the TLS callbacks (dll_tls_callbacks), runs under its own guard, as call_dllmain does.
 * A load inside a plugin call would otherwise leave a stop here to the guard of that call, and the module would stay ST_LOADING. 1 when that work stopped. */
static int pre_attach_guarded(uint64_t base, int idx)
{
    struct ss_plugin_guard g;

    if (!mods[idx].dll_tls_ncb) return 0;
    plugin_guard_enter(&g, ss_realmod_name(idx), base);
    if (_setjmp(g.jb) != 0) return 1;
    dll_tls_callbacks(idx, 1);
    ss_plugin_top = g.prev;
    return 0;
}

/* Issue #3284 (FLMManagedBridge): the PE headers and the TLS directory of a DLL are read under a guard, as its DllMain is (call_dllmain). A stop in them (a malformed image,
 * a TLS directory outside the image) ends that load only: the module is not loaded and keeps no headers, so the next request reads them again, and *faulted is set for
 * the caller (ERROR_DLL_INIT_FAILED). The stop line and the guard's line name the reason, as for a stop in DllMain. The TLS index of a DLL is taken last (dll_tls_setup), so a
 * retry takes none. The link's image hook runs once (rm_t.hook): a stop in it is not retried, since its registrations are not undone, and the load then fails with 1114 at each
 * request. A program's capture is replaced by the retry's (program_snapshot_drop), so a stop in it (the memory is exhausted) leaves no part of the snapshot in use. */
static int read_headers_guarded(const char *api, int idx, int *faulted)
{
    struct ss_plugin_guard g;
    int r;

    *faulted = 0;
    if (mods[idx].headers) return 0;
    if (mods[idx].hook == RM_MAP_STOPPED) {
        *faulted = 1;
        return -1;
    }
    plugin_guard_enter(&g, ss_realmod_name(idx), ss_realmod_table[idx].base);
    if (_setjmp(g.jb) != 0) {
        if (mods[idx].hook == RM_MAP_RUNNING) mods[idx].hook = RM_MAP_STOPPED;
        mods[idx].headers = 0;
        mods[idx].dll_tls = 0;
        *faulted = 1;
        return -1;
    }
    r = read_headers(api, idx);
    ss_plugin_top = g.prev;
    return r;
}

/* Issue #3008: records the guest path u[0..n) of the module m (ASCII, '/' written as '\'), replacing any record. */
static void path_record(const char *api, rm_t *m, const uint16_t *u, size_t n)
{
    size_t i;

    free(m->file);
    m->file = malloc(n + 1);
    if (m->file == NULL) ss_stop(api, "out of memory for a real module's file name");
    for (i = 0; i < n; i++) {
        uint16_t c = u[i] == '/' ? '\\' : u[i];
        m->file[i] = (char)(c >= 0x20 && c < 0x7F ? c : '?');
    }
    m->file[n] = 0;
}

static void path_drop(rm_t *m)
{
    free(m->file);
    m->file = NULL;
}

uint64_t ss_realmod_load(const char *api, int idx, const uint16_t *path, size_t n)
{
    rm_t *m = &mods[idx];
    uint64_t base = ss_realmod_table[idx].base;

    if (m->state == ST_LOADED) {
        m->refs++;
        return base;
    }
    if (m->state == ST_LOADING) {
        /* Not decided (decision 0082: the count of a same-name load from DllMain is open). The measured choice of the stage 1 prototype:
         * one more reference, no second DllMain entry. */
        m->refs++;
        return base;
    }
    {
        int hfault = 0;

        if (read_headers_guarded(api, idx, &hfault) != 0) {   /* PIN-04: the module is not loaded, as for a file that is not there (its state is untouched); Issue #3284: a stop in the headers fails it with 1114 */
            ss_set_last_error(hfault ? SS_ERROR_DLL_INIT_FAILED : SS_ERROR_MOD_NOT_FOUND);
            return 0;
        }
    }
    if (m->program) ss_stop(api, "LoadLibrary of a program (an .exe image of the table): only ShellExecute starts it (ss_realmod_shell_program); loading it as a DLL is not modelled");
    m->state = ST_LOADING;
    m->refs = 1;
    if (path != NULL) path_record(api, m, path, n);   /* Issue #3008: before the TLS callbacks and DllMain (DLL_PROCESS_ATTACH) run */
    if (pre_attach_guarded(base, idx)) {   /* the TLS callbacks stopped: a failed attach, and DllMain (DLL_PROCESS_ATTACH) is not called */
        ss_set_last_error(SS_ERROR_DLL_INIT_FAILED);
        m->state = ST_NOT_LOADED;
        m->refs = 0;
        path_drop(m);
        return 0;
    }
    {
        int attach_faulted = 0, detach_faulted = 0;

        if (call_dllmain(idx, 1, &attach_faulted) == 0) {
            /* a DllMain that stopped (Issue #2515) is a DllMain that returned FALSE, with ERROR_DLL_INIT_FAILED (Learn: LoadLibrary, "a DLL's entry point fails") */
            if (attach_faulted) ss_set_last_error(SS_ERROR_DLL_INIT_FAILED);
            (void)call_dllmain(idx, 0, &detach_faulted);
            m->state = ST_NOT_LOADED;
            m->refs = 0;
            path_drop(m);
            return 0;
        }
    }
    m->state = ST_LOADED;
    return base;
}

static int program_slot_running(void);
static void program_tls_attach(int slot);
static void program_tls_detach(void);

/* Decision 0122 (PM item 6): DLL_THREAD_ATTACH / DLL_THREAD_DETACH to the real modules, in the context of the running thread. Learn (DllMain): DLL_THREAD_ATTACH "The current process is
 * creating a new thread. When this occurs, the system calls the entry-point function of all DLLs currently attached to the process. The call is made in the context of the new thread";
 * DLL_THREAD_DETACH is the same for a thread that exits ("The entry-point function of all attached dynamic-link libraries (DLLs) is invoked with a value indicating that the thread is
 * detaching from the DLL", ExitThread). A module that is being loaded (ST_LOADING) or not loaded is not attached. The order (load order for attach, the reverse for detach) is a
 * choice (Learn gives none). lpvReserved is NULL (the page defines it for PROCESS_ATTACH and PROCESS_DETACH only). The return value of DllMain for these reasons is ignored (the page:
 * "The return value is ignored" is for THREAD notifications: it says the return value matters for DLL_PROCESS_ATTACH only). The virtual modules have no DllMain and receive nothing. */
void ss_realmod_thread_notify(uint32_t reason)
{
    int i;

    if (ss_realmod_pre_thread) ss_realmod_pre_thread(reason);
    table_check("ss_realmod_thread_notify");
    if (reason == 2 && ss_thread_tls_values) {
        uint64_t *tbl = ss_thread_tls_values();

        if (tbl)
            for (i = 0; i < (int)ss_realmod_count; i++)
                if (mods[i].dll_tls) dll_tls_block(&mods[i], tbl);   /* the block is made whatever the load state of the module (a module that is still loading gets one too) */
    }
    if (reason == 2) {
        int ps, faulted;
        for (i = 0; i < (int)ss_realmod_count; i++)
            if (mods[i].state == ST_LOADED && mods[i].headers) {
                dll_tls_callbacks(i, 2);
                (void)call_dllmain(i, 2, &faulted);
            }
        ps = program_slot_running();
        if (ps >= 0) program_tls_attach(ps);
    } else {
        int faulted;
        for (i = (int)ss_realmod_count - 1; i >= 0; i--)
            if (mods[i].state == ST_LOADED && mods[i].headers) {
                dll_tls_callbacks(i, 3);
                (void)call_dllmain(i, 3, &faulted);
            }
        program_tls_detach();
    }
}

uint64_t ss_realmod_free(const char *api, int idx)
{
    rm_t *m = &mods[idx];

    if (m->state != ST_LOADED) ss_stop(api, "FreeLibrary of a real module that is not loaded (not modelled)");
    /* Decision 0206 (dec1, PROVISIONAL, OPT-IN: -DSS_REALMOD_FREE_RESIDENT; default = the stop below, decision 0082 D11): FreeLibrary of the last reference keeps the module mapped and loaded (refs stays 1, DllMain is not
     * called with DLL_PROCESS_DETACH, a later LoadLibraryW returns the same handle without a new DllMain) and returns TRUE. The engine frees DelZip64.dll after each DZ_Exec call; the module keeps no state between calls (S-dec1-free). */
    if (m->refs <= 1) return 1;
    m->refs--;
    return 1;
}

uint64_t ss_realmod_module_handle(const char *api, int idx)
{
    (void)api;
    /* Only a fully attached module is found; during its own DllMain (ST_LOADING) the answer is "not loaded", as in the stage 1 prototype
     * (not decided). */
    return mods[idx].state == ST_LOADED ? ss_realmod_table[idx].base : 0;
}

int ss_realmod_file_name(const char *api, int idx, char *out, unsigned n)
{
    rm_t *m = &mods[idx];
    uint64_t base = ss_realmod_table[idx].base, np;
    unsigned k;

    if (m->state == ST_NOT_LOADED) ss_stop(api, "the file name of a real module that is not loaded");
    if (m->exp_rva == 0 || m->exp_size < 16) return -1;
    np = base + ss_ld(base + m->exp_rva + 12, 4);
    for (k = 0; k + 1 < n; k++) {
        uint8_t c = (uint8_t)ss_ld(np + k, 1);
        if (c >= 0x80) return -1;
        out[k] = (char)c;
        if (c == 0) return (int)k;
    }
    return -1;
}

int ss_realmod_loaded(int idx)
{
    return mods[idx].state != ST_NOT_LOADED;
}

uint64_t ss_realmod_getproc(const char *api, int idx, const char *name)
{
    rm_t *m = &mods[idx];
    uint64_t base = ss_realmod_table[idx].base, e, nfunc, nnames, afunc, anames, aord, i;

    if (m->state == ST_NOT_LOADED) return 0;   /* Issue #1418: the caller answers a module that is not loaded (ss_modules.c, ERROR_MOD_NOT_FOUND) */
    if (m->exp_rva == 0) return 0;
    if (m->exp_size < 40) ss_stop(api, "the export directory of a real module is too small");
    e = base + m->exp_rva;
    nfunc = ss_ld(e + 20, 4);
    nnames = ss_ld(e + 24, 4);
    afunc = base + ss_ld(e + 28, 4);
    anames = base + ss_ld(e + 32, 4);
    aord = base + ss_ld(e + 36, 4);
    for (i = 0; i < nnames; i++) {
        uint64_t np = base + ss_ld(anames + 4 * i, 4), k;
        for (k = 0;; k++) {
            uint8_t c = (uint8_t)ss_ld(np + k, 1);
            if (c != (uint8_t)name[k]) break;
            if (c == 0) {
                uint64_t ord = ss_ld(aord + 2 * i, 2), frva;
                if (ord >= nfunc) ss_stop(api, "an export name of a real module points past its function table");
                frva = ss_ld(afunc + 4 * ord, 4);
                if (frva == 0) ss_stop(api, "an export of a real module has a zero RVA");
                if (frva >= m->exp_rva && frva < m->exp_rva + m->exp_size) ss_stop(api, "an export forwarder of a real module is not modelled");
                if (idx == vital_idx()) vc_count_proc(name, base + frva);
                return base + frva;
            }
        }
    }
    return 0;
}

/* ---- Issue #1499 (Phase B): a program of the table (PluginManager.exe) started by ShellExecute ----
 * The start is a new cooperative thread (ss_thread_spawn) whose body calls the image's entry point (AddressOfEntryPoint) with no argument: the start-up code of an
 * .exe takes none. The thread is the program's process here: GetModuleHandle(NULL) on it gives the program's base (ss_realmod_running_base), GetModuleFileNameW of
 * the base is the path it was started from (ss_realmod_program_file), GetCommandLineW/A on it is the quoted path and the parameters of ShellExecute
 * (ss_realmod_running_cmdline_w/a), and ExitProcess on it ends only that thread (ss_realmod_program_end); the engine's threads are not touched.
 * Choices without a source (S-ia2-program-*): the directory of ShellExecute is not passed on (the program's current directory is the engine's), and at most
 * PROG_MAX programs run at once. */
#define PROG_MAX 8u
#define PROG_STR_MAX 1024u   /* a path, verb or parameter string of ShellExecute at or above this length is not a program's (the call is answered as before) */
#define PROG_CMD_MAX (2u * PROG_STR_MAX + 8u)   /* the quoted path, a space and the parameters, with the NUL */

typedef struct prog_tls_node {
    struct prog_tls_node *next;
    unsigned tidx;
    void *blk;
} prog_tls_node_t;

typedef struct {
    int used;                /* the slot is taken: from the start until the thread ends */
    int started;             /* the thread has begun its body: tidx is its index */
    unsigned tidx;
    int idx;                 /* the program's real module */
    uint32_t exit_code;
    uint64_t th_handle;      /* handle returned by ss_thread_spawn for this running instance */
    prog_tls_node_t *tls_list; /* per-thread implicit PE .tls blocks allocated for this program */
    uint16_t cw[PROG_CMD_MAX];   /* the command line of the program (GetCommandLineW) */
    char ca[PROG_CMD_MAX];       /* the same, ASCII (GetCommandLineA) */
} prog_t;
static prog_t progs[PROG_MAX];
static unsigned char prog_tls_spin;

static void prog_tls_lock(void)
{
    while (__atomic_test_and_set(&prog_tls_spin, __ATOMIC_ACQUIRE)) {}
}

static void prog_tls_unlock(void)
{
    __atomic_clear(&prog_tls_spin, __ATOMIC_RELEASE);
}

/* The slot of the program whose thread (or descendant thread) is the running one, or -1. */
static int program_slot_running(void)
{
    unsigned s;
    if (ss_thread_get_prog_slot) {
        int ps = ss_thread_get_prog_slot();
        if (ps >= 0 && (unsigned)ps < PROG_MAX && progs[ps].used && progs[ps].started) return ps;
    }
    for (s = 0; s < PROG_MAX; s++)
        if (progs[s].used && progs[s].started && progs[s].tidx == ss_thread_current()) return (int)s;
    return -1;
}

/* Allocates and binds this thread's implicit PE .tls block (slot 0 of gs:[0x58]) for the running .exe program.
 * Delphi x64 .exe images (such as PluginManager.exe) set _tls_index = 0 and read gs:[0x58][0] for System._GetTls
 * (exception RaiseList slots, InOutRes, threadvars); leaving slot 0 NULL causes AllocExceptSlot to see slot 0 == NULL
 * and immediately abort with Delphi Runtime error 231 on the first caught exception. */
static void program_tls_attach(int slot)
{
    const rm_t *m;
    uint64_t *tbl;
    size_t total, alloc_sz;
    uint8_t *blk;
    prog_tls_node_t *node;
    unsigned tidx;

    if (slot < 0 || (unsigned)slot >= PROG_MAX || !progs[slot].used) return;
    m = &mods[progs[slot].idx];
    if (!m->has_tls || !ss_thread_tls_values) return;
    tbl = ss_thread_tls_values();
    if (!tbl) return;
    tidx = ss_thread_current();
    prog_tls_lock();
    for (node = progs[slot].tls_list; node; node = node->next) {
        if (node->tidx == tidx) {
            tbl[0] = (uint64_t)(uintptr_t)node->blk;
            prog_tls_unlock();
            return;
        }
    }
    prog_tls_unlock();

    total = m->tls_raw + m->tls_zero;
    if (total < 64u) total = 64u;
    alloc_sz = (total + 63u) & ~(size_t)63u;
    blk = (uint8_t *)aligned_alloc(64u, alloc_sz);
    if (!blk) ss_stop("ss_realmod", "out of memory for program thread TLS block");
    memset(blk, 0, alloc_sz);
    if (m->tls_raw > 0 && m->tls_template) memcpy(blk, m->tls_template, m->tls_raw);
    node = (prog_tls_node_t *)malloc(sizeof(*node));
    if (!node) {
        free(blk);
        ss_stop("ss_realmod", "out of memory for program thread TLS node");
    }
    node->tidx = tidx;
    node->blk = blk;
    prog_tls_lock();
    node->next = progs[slot].tls_list;
    progs[slot].tls_list = node;
    prog_tls_unlock();
    tbl[0] = (uint64_t)(uintptr_t)blk;
}

static void program_tls_detach(void)
{
    int slot = program_slot_running();
    unsigned tidx;
    prog_tls_node_t **pp, *node;
    uint64_t *tbl;

    if (slot < 0) return;
    tidx = ss_thread_current();
    tbl = ss_thread_tls_values ? ss_thread_tls_values() : NULL;
    prog_tls_lock();
    pp = &progs[slot].tls_list;
    while (*pp) {
        node = *pp;
        if (node->tidx == tidx) {
            *pp = node->next;
            if (tbl && tbl[0] == (uint64_t)(uintptr_t)node->blk) tbl[0] = 0;
            prog_tls_unlock();
            free(node->blk);
            free(node);
            return;
        }
        pp = &node->next;
    }
    prog_tls_unlock();
}

static void program_tls_free_all(int slot)
{
    prog_tls_node_t *list, *next;
    uint64_t *tbl;

    if (slot < 0 || (unsigned)slot >= PROG_MAX) return;
    tbl = ss_thread_tls_values ? ss_thread_tls_values() : NULL;
    prog_tls_lock();
    list = progs[slot].tls_list;
    progs[slot].tls_list = NULL;
    prog_tls_unlock();
    while (list) {
        next = list->next;
        if (tbl && tbl[0] == (uint64_t)(uintptr_t)list->blk) tbl[0] = 0;
        free(list->blk);
        free(list);
        list = next;
    }
}

static void program_body(uint64_t slot)
{
    prog_t *p = &progs[slot];

    p->tidx = ss_thread_current();
    if (ss_thread_set_prog_slot) ss_thread_set_prog_slot((int)slot);
    p->started = 1;
    program_tls_attach((int)slot);
    p->exit_code = (uint32_t)ss_call_guest(mods[p->idx].entry, 0, 0, 0, 0);
    if (ss_thread_terminate_prog) ss_thread_terminate_prog((int)slot, p->exit_code);
    program_tls_free_all((int)slot);
    p->used = 0;
    p->started = 0;
    p->th_handle = 0;
}

/* Copies the NUL-terminated UTF-16 string at the guest address p to out (at most cap - 1 units). Returns its length; cap - 1 when it is not shorter than that. */
static size_t guest_wide(uint64_t p, uint16_t *out, size_t cap)
{
    size_t i;
    for (i = 0; i + 1 < cap; i++) {
        uint16_t c = (uint16_t)ss_ld(p + 2u * i, 2);
        if (c == 0) break;
        out[i] = c;
    }
    out[i] = 0;
    return i;
}

static void ascii16(char *out, size_t cap, const uint16_t *u, size_t n)
{
    size_t i;
    for (i = 0; i < n && i + 1 < cap; i++) out[i] = (char)(u[i] >= 0x20 && u[i] < 0x7F ? u[i] : '?');
    out[i] = 0;
}

/* The verb "open" (ASCII case folded). */
static int verb_is_open(const uint16_t *v, size_t n)
{
    static const char open[] = "open";
    size_t i;
    if (n != 4) return 0;
    for (i = 0; i < 4; i++) {
        uint16_t c = v[i];
        if (c >= 'A' && c <= 'Z') c = (uint16_t)(c - 'A' + 'a');
        if (c != (uint16_t)(unsigned char)open[i]) return 0;
    }
    return 1;
}

/* The real module of the program that the path u[0..n) names (a path-table entry with the suffix ".exe"), or -1. */
static int program_of_path(const uint16_t *u, size_t n)
{
    int e = path_entry_of(u, n);
    const char *suf;
    size_t sl;

    if (e < 0) return -1;
    suf = ss_realmod_path_table[e].suffix;
    sl = strlen(suf);
    if (sl < 4 || strcmp(suf + sl - 4, ".exe") != 0) return -1;
    return ss_realmod_find(ss_realmod_path_table[e].name);
}

int ss_realmod_shell_program(const char *api, uint64_t verb, uint64_t file, uint64_t params, uint64_t *thread)
{
    uint16_t fu[PROG_STR_MAX], vu[PROG_STR_MAX], pu[PROG_STR_MAX];
    char shown[PROG_STR_MAX], shown_par[PROG_STR_MAX];
    uint64_t h;
    size_t n, vn = 0, pn;
    int idx, s;

    if (file == 0 || !ss_thread_spawn) return 0;
    n = guest_wide(file, fu, PROG_STR_MAX);
    if (n >= PROG_STR_MAX - 1) return 0;
    if (verb != 0) {
        vn = guest_wide(verb, vu, PROG_STR_MAX);
        if (!verb_is_open(vu, vn)) return 0;
    }
    idx = program_of_path(fu, n);
    if (idx < 0 || !ss_vfs_guest_is_file || !ss_vfs_guest_is_file(api, (uint64_t)(uintptr_t)fu)) return 0;
    pn = params != 0 ? guest_wide(params, pu, PROG_STR_MAX) : 0;
    {
        int hfault = 0;

        if (read_headers_guarded(api, idx, &hfault) != 0) return 0;   /* Issue #3284: a stop in the headers or the link's hook ends this start only; the program is not started */
    }
    if (!mods[idx].program) ss_stop(api, "the path's file of the real module table is a DLL, not a program (the table and the file disagree)");
    if (mods[idx].file == NULL) {
        mods[idx].file = malloc(n + 1);
        if (mods[idx].file == NULL) ss_stop(api, "out of memory for the program's file name");
        ascii16(mods[idx].file, n + 1, fu, n);
    }
    for (s = 0; s < (int)PROG_MAX; s++) {
        if (progs[s].used && progs[s].idx == idx) {
            *thread = progs[s].th_handle;
            return 1;
        }
    }
    for (s = 0; s < (int)PROG_MAX && progs[s].used; s++) {}
    if (s == (int)PROG_MAX) ss_stop(api, "more programs are running at once than the engine holds (PROG_MAX)");
    if (mods[idx].prog_runs > 0u) program_restore_writable(idx);
    mods[idx].prog_runs++;
    progs[s].used = 1;
    progs[s].started = 0;
    progs[s].tidx = 0;
    progs[s].idx = idx;
    progs[s].exit_code = 0;
    progs[s].th_handle = 0;
    progs[s].tls_list = NULL;
    {   /* the command line: the quoted path, then the parameters (a space between them unless the parameters begin with one) */
        size_t k = 0, j;
        progs[s].cw[k++] = '"';
        for (j = 0; j < n; j++) progs[s].cw[k++] = fu[j];
        progs[s].cw[k++] = '"';
        if (pn > 0) {
            if (pu[0] != ' ') progs[s].cw[k++] = ' ';
            for (j = 0; j < pn; j++) progs[s].cw[k++] = pu[j];
        }
        progs[s].cw[k] = 0;
        ascii16(progs[s].ca, sizeof progs[s].ca, progs[s].cw, k);
    }
    h = ss_thread_spawn(program_body, (uint64_t)s);
    if (h == 0) {
        progs[s].used = 0;
        ss_stop(api, "no thread could be made for the program (the thread table is full)");
    }
    progs[s].th_handle = h;
    ascii16(shown, sizeof shown, fu, n);
    ascii16(shown_par, sizeof shown_par, pu, pn);
    fprintf(stderr, "fle: %s starts the program \"%s\" as a thread of this engine (verb \"%s\"; parameters \"%s\" are its command line's; the directory is not passed on; S-ia2-program-start)\n",
            api, shown, verb != 0 ? "open" : "(none)", shown_par);
    *thread = h;
    return 1;
}

void ss_realmod_program_end(uint32_t code)
{
    int s = program_slot_running();

    if (s < 0) return;
    progs[s].exit_code = code;
    if (ss_thread_terminate_prog) ss_thread_terminate_prog(s, code);
    program_tls_free_all(s);
    progs[s].used = 0;
    progs[s].started = 0;
    progs[s].th_handle = 0;
    ss_thread_end_running(code);
}

uint64_t ss_realmod_running_base(void)
{
    int s = program_slot_running();

    return s < 0 ? 0 : ss_realmod_table[progs[s].idx].base;
}

const uint16_t *ss_realmod_running_cmdline_w(void)
{
    int s = program_slot_running();

    return s < 0 ? NULL : progs[s].cw;
}

const char *ss_realmod_running_cmdline_a(void)
{
    int s = program_slot_running();

    return s < 0 ? NULL : progs[s].ca;
}

/* Issue #1499 (Phase B): when addr..addr+size lies in a program's image, the protection of that page (PAGE_EXECUTE_READ 0x20 in an executable section, else PAGE_READWRITE 0x04); 0 otherwise. */
uint32_t ss_realmod_program_protect(uint64_t addr, uint64_t size)
{
    uint64_t i;

    for (i = 0; i < ss_realmod_count; i++) {
        const rm_t *m = &mods[i];
        uint64_t base = ss_realmod_table[i].base;

        if (!m->program || addr < base || addr - base >= m->size) continue;
        if (size > m->size || addr - base > m->size - size) return 0;
        return in_code_section(base, addr) ? 0x20u : 0x04u;
    }
    return 0;
}

/* Issue #1501 (Phase B, S-version-info-program-resource): the base of the program whose path u[0..n) names, when that program's image is in memory (it was started), else 0. */
uint64_t ss_realmod_program_image_base(const uint16_t *u, size_t n)
{
    int idx = program_of_path(u, n);

    if (idx < 0 || !mods[idx].program || !mods[idx].headers) return 0;
    return ss_realmod_table[idx].base;
}

int ss_realmod_load_path(int idx, char *out, unsigned n)
{
    size_t len;

    if (idx < 0 || (uint64_t)idx >= ss_realmod_count || mods[idx].file == NULL) return -1;
    len = strlen(mods[idx].file);
    if (len + 1 > n) return -1;
    memcpy(out, mods[idx].file, len + 1);
    return (int)len;
}

int ss_realmod_program_file(int idx, char *out, unsigned n)
{
    if (idx < 0 || (uint64_t)idx >= ss_realmod_count || !mods[idx].program) return -1;
    return ss_realmod_load_path(idx, out, n);
}
