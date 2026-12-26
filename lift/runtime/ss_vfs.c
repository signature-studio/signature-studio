/* In-memory virtual file system (docs/decisions/0018-virtual-fs-reg-env.md; sources and the list of what is
 * implemented in docs/investigations/import-vfs-spec.md). The host file system is never touched. One volume,
 * "C:", exists; it starts empty and only what the guest creates is there. Anything the Microsoft pages leave
 * undefined, and anything this runtime does not implement, stops the run (ss_stop) instead of succeeding. */
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_imports.h"
#include "ss_modules.h"
#include "ss_realmod.h"
#include "ss_env.h"
#include "ss_vfs.h"

#define ATTR_READONLY  0x1u
#define ATTR_HIDDEN    0x2u
#define ATTR_SYSTEM    0x4u
#define ATTR_DIRECTORY 0x10u
#define ATTR_ARCHIVE   0x20u
#define ATTR_NORMAL    0x80u
#define ATTR_TEMPORARY 0x100u
#define ATTR_OFFLINE   0x1000u
#define ATTR_NOT_INDEXED 0x2000u
/* Attribute bits SetFileAttributesW lists as supported (MSDN: SetFileAttributesW), without NORMAL. */
#define ATTR_SETTABLE (ATTR_READONLY | ATTR_HIDDEN | ATTR_SYSTEM | ATTR_ARCHIVE | ATTR_TEMPORARY | ATTR_OFFLINE | ATTR_NOT_INDEXED)

#define GENERIC_READ_   0x80000000u
#define GENERIC_WRITE_  0x40000000u
#define GENERIC_EXEC_   0x20000000u
#define GENERIC_ALL_    0x10000000u
#define ACC_DELETE      0x00010000u
#define ACC_READ_CONTROL 0x00020000u
#define ACC_SYNCHRONIZE 0x00100000u
#define ACC_FILE_READ_DATA   0x1u
#define ACC_FILE_WRITE_DATA  0x2u
#define ACC_FILE_APPEND_DATA 0x4u
#define ACC_FILE_SPECIFIC    0x1FFu /* FILE_READ_DATA .. FILE_WRITE_ATTRIBUTES, bits 0..8 */
#define ACC_FILE_WRITE_ATTRIBUTES 0x100u

#define FLAG_BACKUP_SEMANTICS 0x02000000u
#define FLAG_DELETE_ON_CLOSE  0x04000000u
#define FLAG_SEQUENTIAL_SCAN  0x08000000u
#define FLAG_RANDOM_ACCESS    0x10000000u
#define FLAG_OPEN_REPARSE     0x00200000u
#define FLAG_WRITE_THROUGH    0x80000000u
/* Decision 0129 (wall 4): FILE_FLAG_OPEN_NO_RECALL 0x00100000 (Learn CreateFileW: "The file data is requested, but it should continue to be located in remote storage. It should not be transported back to local
 * storage. This flag is for use by remote storage systems."). The virtual volume has no remote storage, so there is nothing to recall: accepted with no effect (S-open-no-recall, a reading of "for use by remote
 * storage systems"). The guest passes it with FILE_ATTRIBUTE_NORMAL (0x00100080) when it opens a file for reading (f_108e340). */
#define FLAG_OPEN_NO_RECALL   0x00100000u
/* FILE_FLAG_NO_BUFFERING (MSDN: CreateFileW, a caching hint): accepted with no effect, as the other hints. */
#define FLAG_NO_BUFFERING     0x20000000u
#define ACC_FILE_EXECUTE      0x20u         /* FILE_EXECUTE: GENERIC_EXECUTE maps to it (MSDN: File Security and Access Rights) */
#define ACC_MAXIMUM_ALLOWED   0x02000000u   /* MAXIMUM_ALLOWED: the rights the file grants (CreateFileW resolves them after the lookup) */
#define SS_ERR_INVALID_PARAMETER 87u        /* ERROR_INVALID_PARAMETER: a value the call does not accept (MSDN: CreateFileW, the sharing, disposition and flag rules) */

/* Resident VFS nodes only: OPFS files use the host store instead. */
#define MAX_RESIDENT_BYTES (UINT64_C(256) << 20)
#define MAX_PATH_UNITS 259u
#define MAX_COMPONENT  255u
#define MAXC 640u

/* ---- nodes ---- */

typedef struct ss_range_lock ss_range_lock;

typedef struct ss_node {
    uint16_t *name;
    size_t nlen;
    struct ss_node *parent;
    int is_dir;
    uint32_t bits;               /* attribute bits without DIRECTORY and NORMAL */
    uint8_t *data;
    uint64_t size, cap;
    uint32_t lazy;               /* 0: the bytes are in data. k + 1: a lazy file, the bytes are [lazy_off, lazy_off + size) of lazy stream k (decision 0314); data is NULL and cap 0 */
    uint64_t lazy_off;
    unsigned host;               /* Issue #2250: 0, or k + 1: a streamed user file, its bytes are in host file k (ss_vfs_host_io); data is NULL and cap 0, size is the file's size */
    uint64_t ct, at, wt;
    struct ss_node **kids;
    size_t nkids, kcap;
    struct ss_node **hash;       /* #3295: the index of kids. hash[h & (hcap - 1)] heads the chain (hnext) of the children whose folded name hashes to h, in kids order */
    size_t hcap;
    struct ss_node *hnext;
    unsigned opens;
    int pending;                 /* deleted when the last handle closes */
    unsigned dirty;              /* Issue #1385: the content changed since the user's files were last recorded (ss_vfs.c kept_file) */
    int host_failed;             /* do not announce an incomplete OPFS save */
    uint64_t fail_lo, fail_hi;   /* Issue #2250: the bytes a refused write left unknown (host_fail, host_written) */
    int trunc;                   /* Issue #2250: a truncating open left the old host bytes past size; host_cut_old cuts them */
    ss_range_lock *locks;        /* _locking ranges of the node (ss_vfs_crt_lock) */
} ss_node;

static ss_node root_node = { .is_dir = 1, .ct = SS_VFS_CLOCK_START, .at = SS_VFS_CLOCK_START, .wt = SS_VFS_CLOCK_START };
static ss_node *cwd_node = &root_node;
static uint64_t vtime_now = SS_VFS_CLOCK_START;

static uint64_t tick(void)
{
    vtime_now += UINT64_C(10000000);
    return vtime_now;
}

/* ---- lazy files (decision 0314, PROVISIONAL; the format and the host side are in docs/decisions/0314-lazy-install-tree.md) ----
 * A lazy file has its size, attributes and times in the node and its bytes in a stream the host owns (a stream = the concatenation of the files of one kind, as one logical byte string). The runtime never touches
 * the host file system itself: the harness gives it ONE read function (ss_vfs_lazy_set_reader) and the lengths of the streams. A read of a lazy file asks the host for exactly the bytes of the guest's buffer
 * (no copy in the volume); a write, SetEndOfFile, a mapping or a host-side peek first makes the file ordinary (copy-on-write of the whole file; nothing is written back to the stream). */
#define LAZY_MAX_STREAMS 32768u  /* #1345: one stream per file of the seed list (its bytes are read when the guest reads them), and the index streams (harness/vfs_lazy.h VL_REG_MAX; #3295: was 4096, the test of vfs_seed_limit.rs seeds 30,000 file rows; #1414: 472 rows before the Sytrus Data's 109, and the plugins' rows, are about 600; #1605: the second wave's Data makes about 2,120 file rows) */
static uint64_t lazy_logical[LAZY_MAX_STREAMS];
static unsigned n_lazy_streams;
static ss_vfs_lazy_read_fn lazy_read_fn;
static void *lazy_read_ctx;

/* 1 the bytes are in dst. 0 the host could not give them (a chunk that could not be fetched): the one guest call that asked fails, and the run goes on. */
static int lazy_fetch(const char *api, const ss_node *n, uint64_t at, void *dst, size_t len)
{
    if (!lazy_read_fn) ss_stop(api, "a lazy file of the install tree has no read function");
    if (lazy_read_fn(lazy_read_ctx, n->lazy - 1u, n->lazy_off + at, dst, len)) return 1;
    fprintf(stderr, "lazy-read: %s: %zu bytes at %llu of a lazy file of the install tree could not be read\n", api, len, (unsigned long long)(n->lazy_off + at));
    return 0;
}

/* ---- streamed user files (Issue #2250; the contract is in ss_vfs.h) ---- */
static ss_vfs_host_io host_io;
static void *host_ctx;
static int host_set;

static int host_fetch(const ss_node *n, uint64_t at, void *dst, size_t len)
{
    return host_set && host_io.read(host_ctx, n->host - 1u, at, dst, len);
}

static int host_resize(const ss_node *n, uint64_t size)
{
    return host_set && host_io.truncate(host_ctx, n->host - 1u, size);
}

void ss_vfs_host_set_io(const ss_vfs_host_io *io, void *ctx)
{
    host_set = io != NULL;
    if (io) host_io = *io;
    host_ctx = ctx;
}

/* Issue #2250: a streamed file that failed to write is not acknowledged until its unknown bytes [fail_lo, fail_hi) are written again. A failed write leaves its own range unknown;
 * a failed flush, close or truncation leaves the whole file unknown ([0, size)). A successful write that starts at or before fail_lo makes the bytes it covers known, so the
 * unknown range starts after it; a truncation to size P cuts fail_hi to P. The failure is cleared once the unknown range is empty (host_settle). */
static void host_fail(ss_node *n, uint64_t lo, uint64_t hi)
{
    if (!n->host_failed || lo < n->fail_lo) n->fail_lo = lo;
    if (!n->host_failed || hi > n->fail_hi) n->fail_hi = hi;
    n->host_failed = 1;
}

static void host_fail_whole(ss_node *n)
{
    /* Even an empty file can fail to truncate or commit. Do not settle that
     * failure as an empty range before a successful truncate or rewrite. */
    host_fail(n, 0, n->size ? n->size : 1u);
}

static void host_settle(ss_node *n)
{
    if (n->host_failed && n->fail_lo >= n->fail_hi) n->host_failed = 0;
}

static void host_written(ss_node *n, uint64_t at, uint64_t len)
{
    if (n->host_failed && at <= n->fail_lo && at + len > n->fail_lo) n->fail_lo = at + len;
    host_settle(n);
}

static void host_cut(ss_node *n, uint64_t size)
{
    if (n->host_failed && n->fail_hi > size) n->fail_hi = size;
    host_settle(n);
}

/* Issue #2250: a CREATE_ALWAYS or TRUNCATE_EXISTING open of a streamed file leaves its old host bytes in place (node_truncate_open), so a failed save keeps them. The
 * old bytes past the size are cut before a write past the size, a SetEndOfFile, and the last close of a save that did not fail. */
static int host_cut_old(ss_node *n)
{
    int ok;
    if (!n->trunc) return 1;
    ok = host_resize(n, n->size);
    if (!ok) host_fail_whole(n);
    else n->trunc = 0;
    return ok;
}

static void fail(uint32_t err, uint64_t ret)
{
    ss_set_last_error(err);
    R[0] = ret;
}

/* C-3 (#1316): the line for a request that failed because the file, the directory or the module is not there. A unit
 * that is not printable ASCII, and the quote, is written as \uXXXX, so the path stays between the quotes on one line. Every
 * failure writes its own line: the count of a path is the count of its lines in the engine's log. */
static void quoted_units(char *out, size_t cap, const uint16_t *w, size_t n)
{
    static const char hex[] = "0123456789ABCDEF";
    size_t k, o = 0;
    if (cap == 0) return;
    if (n > MAX_PATH_UNITS) n = MAX_PATH_UNITS;
    for (k = 0; k < n; k++) {
        uint16_t c = w[k];
        if (c >= 0x20 && c < 0x7f && c != '"') {
            if (o + 1u >= cap) break;
            out[o++] = (char)c;
        } else {
            if (o + 6u >= cap) break;
            out[o++] = '\\';
            out[o++] = 'u';
            out[o++] = hex[(c >> 12) & 0xfu];
            out[o++] = hex[(c >> 8) & 0xfu];
            out[o++] = hex[(c >> 4) & 0xfu];
            out[o++] = hex[c & 0xfu];
        }
    }
    out[o] = 0;
}

static int note_quiet;

void ss_vfs_note_quiet(int on)
{
    note_quiet = on != 0;
}

void ss_vfs_note_missing(const char *api, uint32_t err, const uint16_t *w, size_t n)
{
    char out[6 * MAX_PATH_UNITS + 1];
    if (note_quiet) return;
    quoted_units(out, sizeof out, w, n);
    fprintf(stderr, "missing-path: %s %u \"%s\"\n", api, (unsigned)err, out);
}

static uint32_t node_attrs(const ss_node *n)
{
    uint32_t a = n->bits | (n->is_dir ? ATTR_DIRECTORY : 0u);
    return a ? a : ATTR_NORMAL;
}

/* #3295: the children of a directory are found through its index (hash), not by a scan of kids. The hash is over the fold that ss_w_icmp compares by, so names that
 * are equal under ss_w_icmp hash alike. A bucket chain keeps kids order (attach appends, detach unlinks), so find_kid returns the first child that matches, as the scan did. */
static uint32_t name_hash(const uint16_t *c, size_t cl)
{
    uint32_t h = 2166136261u;
    size_t i;
    for (i = 0; i < cl; i++) h = (h ^ ss_w_fold(c[i])) * 16777619u;
    return h;
}

static void index_append(ss_node *par, ss_node *n)
{
    ss_node **link = &par->hash[name_hash(n->name, n->nlen) & (par->hcap - 1)];
    n->hnext = NULL;
    while (*link) link = &(*link)->hnext;
    *link = n;
}

static void index_rebuild(ss_node *par, size_t cap)
{
    size_t i;
    ss_node **h = calloc(cap, sizeof *h);
    if (!h) ss_stop("vfs", "out of memory");
    free(par->hash);
    par->hash = h;
    par->hcap = cap;
    for (i = 0; i < par->nkids; i++) index_append(par, par->kids[i]);
}

static ss_node *find_kid(const ss_node *d, const uint16_t *c, size_t cl)
{
    ss_node *k;
    if (d->hcap == 0) return NULL;
    for (k = d->hash[name_hash(c, cl) & (d->hcap - 1)]; k; k = k->hnext)
        if (ss_w_icmp(k->name, k->nlen, c, cl) == 0) return k;
    return NULL;
}

static void attach(ss_node *par, ss_node *n)
{
    if (par->nkids == par->kcap) {
        size_t nc = par->kcap ? par->kcap * 2 : 8;
        ss_node **nk = realloc(par->kids, nc * sizeof *nk);
        if (!nk) ss_stop("vfs", "out of memory");
        par->kids = nk;
        par->kcap = nc;
    }
    par->kids[par->nkids++] = n;
    n->parent = par;
    if (par->nkids > par->hcap) index_rebuild(par, par->hcap ? par->hcap * 2 : 8);
    else index_append(par, n);
}

/* Unlinks n from the chain of its name. Called before the name changes (rename: detach, set_name, attach). */
static void index_remove(ss_node *n)
{
    ss_node *p = n->parent;
    ss_node **link = &p->hash[name_hash(n->name, n->nlen) & (p->hcap - 1)];
    while (*link && *link != n) link = &(*link)->hnext;
    if (*link) *link = n->hnext;
    n->hnext = NULL;
}

static void detach(ss_node *n)
{
    ss_node *p = n->parent;
    size_t i;
    for (i = 0; i < p->nkids; i++) {
        if (p->kids[i] == n) {
            index_remove(n);
            memmove(&p->kids[i], &p->kids[i + 1], (p->nkids - i - 1) * sizeof p->kids[0]);
            p->nkids--;
            break;
        }
    }
    n->parent = NULL;
}

static void set_name(ss_node *n, const uint16_t *name, size_t nl)
{
    uint16_t *c = malloc((nl + 1) * sizeof *c);
    if (!c) ss_stop("vfs", "out of memory");
    memcpy(c, name, nl * sizeof *c);
    c[nl] = 0;
    free(n->name);
    n->name = c;
    n->nlen = nl;
}

static ss_node *node_new(ss_node *par, const uint16_t *name, size_t nl, int dir, uint32_t bits)
{
    ss_node *n = calloc(1, sizeof *n);
    if (!n) ss_stop("vfs", "out of memory");
    set_name(n, name, nl);
    n->is_dir = dir;
    n->bits = bits;
    n->ct = n->at = n->wt = tick();
    attach(par, n);
    return n;
}

static void node_free(ss_node *n)
{
    detach(n);
    free(n->data);
    free(n->name);
    free(n->kids);
    free(n->hash);
    free(n);
}

static void node_reserve(const char *api, ss_node *n, uint64_t need)
{
    if (need > MAX_RESIDENT_BYTES) ss_stop(api, "file larger than the 256 MiB virtual limit");
    if (need > n->cap) {
        uint64_t nc = n->cap * 2 > need ? n->cap * 2 : need;
        uint8_t *nd;
        if (nc < 4096) nc = 4096;
        if (nc > MAX_RESIDENT_BYTES) nc = MAX_RESIDENT_BYTES;
        nd = realloc(n->data, nc);
        if (!nd) ss_stop(api, "out of memory");
        memset(nd + n->cap, 0, nc - n->cap);
        n->data = nd;
        n->cap = nc;
    }
}

static int node_truncate(ss_node *n)
{
    if (n->host) {
        if (!host_resize(n, 0)) { host_fail_whole(n); return 0; }
        n->size = 0;
        n->host_failed = 0;
        return 1;
    }
    free(n->data);
    n->data = NULL;
    n->size = n->cap = 0;
    n->lazy = 0;   /* a truncated file has no bytes of the stream left to read */
    n->lazy_off = 0;
    return 1;
}

/* Issue #2250: the truncation of CreateFileW's CREATE_ALWAYS and TRUNCATE_EXISTING. A streamed file keeps its host bytes (host_cut_old cuts them later); its size is zero from the open. */
static int node_truncate_open(ss_node *n)
{
    if (!n->host) return node_truncate(n);
    n->size = 0;
    n->trunc = 1;
    n->dirty = 1;   /* the truncation changes the content: its close publishes the empty file even when nothing is written */
    n->host_failed = 0;
    return 1;
}

/* Copy-on-write: a lazy file becomes an ordinary one (all its bytes are read from the host once). The 256 MiB limit of the volume holds for it as for every file. 0 when the host could not give the bytes:
 * the file stays lazy and the caller fails its request. */
static int node_materialize(const char *api, ss_node *n)
{
    if (!n->lazy) return 1;
    if (n->size > MAX_RESIDENT_BYTES) ss_stop(api, "a lazy file larger than the 256 MiB virtual limit cannot be made writable");
    if (n->size) {
        uint8_t *d = malloc((size_t)n->size);
        if (!d) ss_stop(api, "out of memory");
        if (!lazy_fetch(api, n, 0, d, (size_t)n->size)) {
            free(d);
            return 0;
        }
        n->data = d;
        n->cap = n->size;
    }
    n->lazy = 0;
    n->lazy_off = 0;
    return 1;
}

/* A lazy file over the resident limit is never copied into the volume (node_materialize stops for it): its bytes stay on the host and are read through ss_vfs_file_read_at, as a streamed file's are. */
static int node_is_streamed(const ss_node *n)
{
    return n->host || (n->lazy && n->size > MAX_RESIDENT_BYTES);
}

/* A write of len bytes at at fits the resident limit: a streamed file has none, and a resident or lazy file stays within MAX_RESIDENT_BYTES (node_write and node_materialize stop past it). */
static int node_write_fits(const ss_node *n, uint64_t at, uint64_t len)
{
    if (n->host) return 1;
    return at <= MAX_RESIDENT_BYTES && len <= MAX_RESIDENT_BYTES - at && n->size <= MAX_RESIDENT_BYTES;
}

static int node_read(const char *api, const ss_node *n, uint64_t off, void *dst, size_t len)
{
    if (off > n->size || len > n->size - off) return 0;
    if (!len) return 1;
    if (n->host) return host_fetch(n, off, dst, len);
    if (n->lazy) return lazy_fetch(api, n, off, dst, len);
    memcpy(dst, n->data + off, len);
    return 1;
}

/* The bytes of a write at `at` (a gap past the end is zero-filled). 0 when the host refused the write of a streamed file (its bytes then stay unknown until they are written again), or could not give the bytes of a lazy file it has to make writable. */
static int node_write(const char *api, ss_node *n, uint64_t at, const void *src, size_t len)
{
    if (n->host) {
        if (at > n->size && !host_cut_old(n)) return 0;
        if (!host_set || !host_io.write(host_ctx, n->host - 1u, at, src, len, n->trunc && n->size == 0)) {
            host_fail(n, at, at + len);
            return 0;
        }
        host_written(n, at, len);
        return 1;
    }
    if (!node_materialize(api, n)) return 0;
    node_reserve(api, n, at + len);
    memcpy(n->data + at, src, len);
    return 1;
}

/* Sets the size of an open file to `size` (zero-filled when it grows). 0 when the host refused the change of a streamed file, or could not give the bytes of a lazy one. */
static int file_set_size(const char *api, ss_node *n, uint64_t size)
{
    if (n->host) {
        if (!host_cut_old(n)) return 0;
        if (!host_resize(n, size)) { host_fail_whole(n); return 0; }
        n->size = size;
        host_cut(n, size);
        n->wt = n->at = tick();
        n->dirty = 1;
        return 1;
    }
    if (!node_materialize(api, n)) return 0;
    if (size > n->size) node_reserve(api, n, size);   /* the new area is zero (node_reserve) */
    else if (size < n->size && n->data) memset(n->data + size, 0, n->size - size);   /* a later growth must read zeros, not the cut bytes; n->data is NULL only when n->size is 0 */
    n->size = size;
    n->wt = n->at = tick();
    n->dirty = 1;
    return 1;
}

static int is_ancestor_or_self(const ss_node *a, const ss_node *b)
{
    for (; b; b = b->parent)
        if (b == a) return 1;
    return 0;
}

static int tree_has_open(const ss_node *n)
{
    size_t i;
    if (n->opens) return 1;
    for (i = 0; i < n->nkids; i++)
        if (tree_has_open(n->kids[i])) return 1;
    return 0;
}

/* "C:\a\b" for a node ("C:\" for the root). malloc'd. */
static uint16_t *node_path(const ss_node *n, size_t *len)
{
    const ss_node *chain[MAXC];
    size_t depth = 0, i, total = 2, o = 0;
    uint16_t *s;
    for (; n->parent; n = n->parent) {
        if (depth >= MAXC) ss_stop("vfs", "directory tree too deep");
        chain[depth++] = n;
    }
    for (i = 0; i < depth; i++) total += 1 + chain[i]->nlen;
    if (depth == 0) total = 3;
    s = malloc((total + 1) * sizeof *s);
    if (!s) ss_stop("vfs", "out of memory");
    s[o++] = 'C';
    s[o++] = ':';
    if (depth == 0) s[o++] = '\\';
    for (i = depth; i-- > 0;) {
        s[o++] = '\\';
        memcpy(s + o, chain[i]->name, chain[i]->nlen * sizeof *s);
        o += chain[i]->nlen;
    }
    s[o] = 0;
    *len = o;
    return s;
}

/* ---- the user's files (Issue #1385) ----
 * The files and directories under the user's profile (SS_VIRTUAL_USER_PROFILE_DIR) are kept by the page: ss_reg.c hands one record per change to the page's journal (the one
 * the registry uses, ss_reg.c "persistence"). A change is recorded when a file's last write is closed or flushed, when a file or a directory is deleted or moved, when a
 * directory or a copy is made. Attributes and times are not kept. The page keeps the user's files in OPFS (regstore.ts applyProfileOp), and no file record of them is put back into the volume before the guest runs. */
void ss_kept_file_put(const uint16_t *w, size_t n, const uint8_t *data, uint64_t size) __attribute__((weak));
void ss_kept_file_del(const uint16_t *w, size_t n) __attribute__((weak));
void ss_kept_dir_make(const uint16_t *w, size_t n) __attribute__((weak));
/* the window-API trace (ss_win.c; a test aid: the page turns it on): the lines of the user's files are written to the engine's stderr only while it is on */
int ss_win_api_trace_on(void) __attribute__((weak));
/* the watch list of the file dialogs (ss_filedlg.c, Issue #2367): a .flp opened for writing without a dialog. Weak: a link without ss_filedlg.c has no list */
void ss_filedlg_saved_write_open(const uint16_t *w) __attribute__((weak));

static int under_profile(const uint16_t *w, size_t n)
{
    static const char prof[] = SS_VIRTUAL_USER_PROFILE_DIR;
    size_t i, pl = sizeof prof - 1;
    if (n <= pl || w[pl] != '\\') return 0;
    for (i = 0; i < pl; i++)
        if (ss_w_fold(w[i]) != ss_w_fold((uint16_t)(unsigned char)prof[i])) return 0;
    return 1;
}

static int kept_trace(void) { return ss_win_api_trace_on && ss_win_api_trace_on(); }

static int host_create_node(ss_node *n)
{
    size_t len;
    uint16_t *path;
    int id;
    if (!host_set || !host_io.create) return 1;
    path = node_path(n, &len);
    id = host_io.create(host_ctx, path, len);
    free(path);
    if (id < 0) return 0;
    n->host = (unsigned)id;
    return 1;
}

static int host_remove_node(ss_node *n)
{
    return host_set && host_io.remove && host_io.remove(host_ctx, n->host - 1u);
}

static int tree_has_host(const ss_node *n)
{
    size_t i;
    if (n->host) return 1;
    for (i = 0; i < n->nkids; i++) if (tree_has_host(n->kids[i])) return 1;
    return 0;
}

/* A lazy file over the resident limit has its bytes on the install stream only, and the record of the user's profile cannot hold them (kept_file): a copy or a move that
 * would put one under the profile answers ERROR_DISK_FULL (112) before it changes anything (Issue #3043). */
static int lazy_over_limit(const ss_node *n)
{
    return !n->host && n->lazy && n->size > MAX_RESIDENT_BYTES;
}

static int tree_has_lazy_over_limit(const ss_node *n)
{
    size_t i;
    if (!n->is_dir) return lazy_over_limit(n);
    for (i = 0; i < n->nkids; i++) if (tree_has_lazy_over_limit(n->kids[i])) return 1;
    return 0;
}

static int under_profile_node(const ss_node *n)
{
    size_t len;
    uint16_t *p = node_path(n, &len);
    int r = under_profile(p, len);
    free(p);
    return r;
}

/* one trace line about a user's file: what, the path (as the guest passed it), the size */
static void kept_say(const char *what, const uint16_t *w, size_t n, uint64_t size)
{
    char buf[MAX_PATH_UNITS * 6 + 1];
    if (!kept_trace()) return;
    quoted_units(buf, sizeof buf, w, n);
    fprintf(stderr, "vfs-%s: \"%s\" %llu bytes\n", what, buf, (unsigned long long)size);
}

/* a file's content, as it is now, when it changed since it was last recorded (a lazy file is read first: it is written by the guest). An empty file is kept as a record of size 0
 * (the replay at start-up keeps an empty file too, Issue #1910), so a file the guest truncated to 0 bytes stays on the volume after the save. */
static void kept_file(const char *api, ss_node *n)
{
    size_t len;
    uint16_t *p;
    if (n->is_dir || n->pending || !n->dirty || n->host) return;   /* a streamed user file is kept by its host store (Issue #2250) */
    p = node_path(n, &len);
    if (ss_kept_file_put && ss_kept_file_del && under_profile(p, len)) {
        if (!node_materialize(api, n)) {   /* the bytes could not be read: the record is not made, and the file stays dirty for the next close */
            free(p);
            return;
        }
        kept_say("kept", p, len, n->size);
        ss_kept_file_put(p, len, n->data, n->size);
    }
    n->dirty = 0;
    free(p);
}

/* a file or a directory tree is gone from its path (the record deletes what is under the path too) */
static void kept_gone(ss_node *n)
{
    size_t len;
    uint16_t *p = node_path(n, &len);
    if (ss_kept_file_del && under_profile(p, len)) {
        kept_say("gone", p, len, 0);
        ss_kept_file_del(p, len);
    }
    free(p);
}

static void kept_dir(ss_node *n)
{
    size_t len;
    uint16_t *p = node_path(n, &len);
    if (ss_kept_dir_make && under_profile(p, len)) {
        kept_say("dir", p, len, 0);
        ss_kept_dir_make(p, len);
    }
    free(p);
}

/* the open of a file of the user's profile (a trace line only: what the guest asks for) */
static void open_trace(ss_node *n, uint32_t access, uint32_t disp)
{
    size_t len;
    uint16_t *p;
    char buf[MAX_PATH_UNITS * 6 + 1];
    if (!kept_trace() || n == NULL) return;
    p = node_path(n, &len);
    if (under_profile(p, len)) {
        quoted_units(buf, sizeof buf, p, len);
        fprintf(stderr, "vfs-open: \"%s\" access=%#x disp=%u\n", buf, (unsigned)access, (unsigned)disp);
    }
    free(p);
}

/* the reads and the attribute queries of the user's files (Issue #1409, the read side of the Recent list: trace lines only, what the guest asks for and the place it asks in) */
static void read_trace(ss_node *n, uint64_t at, uint64_t got)
{
    size_t len;
    uint16_t *p;
    char buf[MAX_PATH_UNITS * 6 + 1];
    if (!kept_trace() || n == NULL) return;
    p = node_path(n, &len);
    if (under_profile(p, len)) {
        quoted_units(buf, sizeof buf, p, len);
        fprintf(stderr, "vfs-read: \"%s\" at %llu %llu bytes\n", buf, (unsigned long long)at, (unsigned long long)got);
    }
    free(p);
}

static void attr_trace(ss_node *n, uint32_t attrs)
{
    size_t len;
    uint16_t *p;
    char buf[MAX_PATH_UNITS * 6 + 1];
    if (!kept_trace() || n == NULL) return;
    p = node_path(n, &len);
    if (under_profile(p, len)) {
        quoted_units(buf, sizeof buf, p, len);
        fprintf(stderr, "vfs-attr: \"%s\" -> %#x\n", buf, (unsigned)attrs);
    }
    free(p);
}

/* a node that has come to a place (a moved directory brings its children with it) */
static void kept_tree(const char *api, ss_node *n)
{
    size_t i;
    if (!n->is_dir) {
        if (n->host) return;   /* a streamed user file is kept by its host store, which has no record to make here (Issue #2250) */
        n->dirty = 1;   /* at a new path, the record is made whether or not the content changed */
        kept_file(api, n);
        return;
    }
    kept_dir(n);
    for (i = 0; i < n->nkids; i++) kept_tree(api, n->kids[i]);
}

/* ---- paths ---- */

typedef struct {
    const uint16_t *p[MAXC];
    size_t l[MAXC];
    size_t n;
    int trail;       /* the text ends with a separator */
    int wild;        /* the last component has * or ? */
    uint16_t *own;
    size_t olen;     /* units of own: the path as the guest passed it (the log line of a missing path) */
    int bad;         /* #1382: a colon in a directory component (not the drive, not a stream of the last component): the name is not valid (ERROR_INVALID_NAME) */
    uint32_t err;    /* the error of a name that is not valid: 123 (ERROR_INVALID_NAME), 53 (ERROR_BAD_NETPATH, a UNC path) */
} vpath;

typedef struct {
    const uint16_t *ptr;
    size_t len;
} ss_rt_wslice;

extern int32_t ss_rt_path_parse(
    const uint16_t *s, size_t len, int32_t wild,
    const ss_rt_wslice *cwd, size_t cwd_n,
    ss_rt_wslice *out, size_t out_cap, size_t *out_n,
    int32_t *out_trail, int32_t *out_wild);
extern int32_t ss_rt_wild_match(const uint16_t *pat, size_t plen, const uint16_t *name, size_t nlen);
extern int32_t ss_rt_is_windows_device(const uint16_t *c, size_t cl);

static int is_sep(uint16_t c) { return c == '\\' || c == '/'; }

static void vp_free(vpath *v)
{
    free(v->own);
    v->own = NULL;
}

static void note_missing(const char *api, uint32_t err, const vpath *v)
{
    ss_vfs_note_missing(api, err, v->own, v->olen);
}

static int is_device(const uint16_t *c, size_t cl)
{
    return ss_rt_is_windows_device(c, cl) != 0;
}

static uint32_t invalid_name(const char *api, vpath *v)
{
    note_missing(api, v->err, v);
    vp_free(v);
    return v->err;
}

/* the path s (len units) is read; v takes ownership of s (vp_free frees it). `wild` 0: a '?' or '*' in any component makes the name
 * invalid; 1: it may be in the last component only (FindFirstFileW/ExW, a pattern); 2: in any component (GetFullPathNameW). Returns v->bad.
 * A UNC path is not invalid but outside the volume: v->err is ERROR_BAD_NETPATH (53), the other invalid names ERROR_INVALID_NAME (123). */
static int parse_units(const char *api, uint16_t *s, size_t len, int wild, vpath *v)
{
    const ss_node *chain[MAXC];
    ss_rt_wslice cwd_slices[MAXC], out_slices[MAXC];
    size_t depth = 0, out_n = 0, k;
    int32_t trail = 0, has_wild = 0, rc;
    const ss_node *n;

    v->n = 0;
    v->trail = 0;
    v->wild = 0;
    v->bad = 0;
    v->err = 123;
    v->own = s;
    v->olen = len;
    for (n = cwd_node; n->parent && depth < MAXC; n = n->parent) chain[depth++] = n;
    for (k = 0; k < depth; k++) {
        cwd_slices[k].ptr = chain[depth - 1 - k]->name;
        cwd_slices[k].len = chain[depth - 1 - k]->nlen;
    }
    rc = ss_rt_path_parse(s, len, (int32_t)wild, cwd_slices, depth, out_slices, MAXC, &out_n, &trail, &has_wild);
    if (rc < 0) ss_stop(api, "path has too many components");
    if (rc != 0) {
        v->bad = 1;
        v->err = rc == 2 ? 53u : 123u;
        return 1;
    }
    for (k = 0; k < out_n; k++) {
        v->p[k] = out_slices[k].ptr;
        v->l[k] = out_slices[k].len;
    }
    v->n = out_n;
    v->trail = trail != 0;
    v->wild = has_wild != 0;
    return 0;
}

static int parse_path(const char *api, uint64_t guest, int wild, vpath *v)
{
    size_t len;
    uint16_t *s = ss_w_read_alloc(api, guest, MAX_PATH_UNITS, &len);

    return parse_units(api, s, len, wild, v);
}

/* 0 found; 2 the last component is missing (its directory exists); 3 an earlier component is missing or is a
 * file (ERROR_PATH_NOT_FOUND). *parent is the directory holding the last component (NULL for the root). */
static uint32_t lookup(const char *api, const vpath *v, ss_node **node, ss_node **parent)
{
    ss_node *cur = &root_node;
    size_t i;
    *parent = NULL;
    *node = NULL;
    if (v->n == 0) {
        *node = &root_node;
        return 0;
    }
    for (i = 0; i < v->n; i++) {
        ss_node *k;
        if (!cur->is_dir) return 3;
        k = find_kid(cur, v->p[i], v->l[i]);
        if (i + 1 == v->n) {
            *parent = cur;
            *node = k;
            if (k && v->trail && !k->is_dir) ss_stop(api, "a trailing separator on a file name is not defined");
            return k ? 0u : 2u;
        }
        if (!k) return 3;
        cur = k;
    }
    return 3;
}

/* ---- file handles ---- */

typedef struct {
    uint64_t pos;
    unsigned refs;
} fh_cursor;

struct ss_range_lock {
    fh_cursor *owner;
    uint64_t start, end;          /* half-open range */
    ss_range_lock *next;
};

typedef struct {
    int used;
    ss_node *node;
    fh_cursor *cursor;
    unsigned rd, wr, app, del, wattr;
    unsigned share;
    int delete_on_close;
} fh_ent;

static fh_ent *fh;
static size_t fh_n, fh_cap;

static int in_region(uint64_t h, uint64_t base)
{
    return h > base && h < base + SS_HANDLE_REGION_SIZE;
}

static uint64_t hnorm(uint64_t h)
{
    uint64_t c, off, idx;
    if (h == 0 || (h >> 32) != 0) return h;
    c = (SS_VFS_FILE_BASE & ~UINT64_C(0xFFFFFFFF)) | h;
    if (!in_region(c, SS_VFS_FILE_BASE)) return h;
    off = c - SS_VFS_FILE_BASE;
    if (off % 4) return h;
    idx = off / 4 - 1;
    return idx < fh_n && fh[idx].used ? c : h;
}

/* Decision 0178 (PROVISIONAL, S-dlg1-handle32): "64-bit versions of Windows use 32-bit handles for interoperability. When sharing a handle between 32-bit and 64-bit applications, only the lower 32 bits are
 * significant, so it is safe to truncate the handle ... or sign-extend the handle" (Learn, Interprocess communication; file handles are among the named objects of that page). The engine's zip reader keeps
 * the file handle of CreateFileW in a 32-bit field and passes the zero-extended low half to ReadFile (decision 0178, the .zip route of File -> Open...). The file handles of this volume are 0x7FFA0000xxxx: a
 * value below 2^32 that, with the high half of that region, is a LIVE file handle IS that handle. Every other value (a stranger below 2^32, a closed handle, a find handle) is as before. */
static uint64_t hnorm(uint64_t h);

/* -1 invalid (NULL, INVALID_HANDLE_VALUE), 0 not ours, 1 file region, 2 find region */
static int h_kind(uint64_t h)
{
    h = hnorm(h);
    if (h == 0 || h == SS_INVALID_HANDLE_VALUE) return -1;
    if (in_region(h, SS_VFS_FILE_BASE)) return 1;
    if (in_region(h, SS_VFS_FIND_BASE)) return 2;
    return 0;
}

static fh_ent *fh_get(uint64_t h)
{
    uint64_t off, idx;
    h = hnorm(h);
    if (!in_region(h, SS_VFS_FILE_BASE)) return NULL;
    off = h - SS_VFS_FILE_BASE;
    if (off % 4) return NULL;
    idx = off / 4 - 1;
    if (idx >= fh_n || !fh[idx].used) return NULL;
    return &fh[idx];
}

/* The file handle for an API, or NULL when the guest passed an invalid or closed handle (the caller then
 * fails with ERROR_INVALID_HANDLE). A handle that this runtime did not hand out stops the run. */
static fh_ent *file_arg(const char *api, uint64_t h)
{
    int k = h_kind(h);
    if (k == 0) ss_stop(api, "handle was not issued by the virtual file system");
    if (k != 1) return NULL;
    return fh_get(h);
}

static uint64_t fh_alloc(ss_node *n, unsigned rd, unsigned wr, unsigned app, unsigned del, unsigned wattr,
                         unsigned share, int doc, fh_cursor *cursor)
{
    fh_ent *e;
    if (fh_n == fh_cap) {
        size_t nc = fh_cap ? fh_cap * 2 : 32;
        fh_ent *nf = realloc(fh, nc * sizeof *nf);
        if (!nf) ss_stop("CreateFileW", "out of memory");
        fh = nf;
        fh_cap = nc;
    }
    if (fh_n + 2 >= SS_HANDLE_REGION_SIZE / 4) ss_stop("CreateFileW", "file handle region exhausted");
    e = &fh[fh_n];
    memset(e, 0, sizeof *e);
    e->used = 1;
    e->node = n;
    if (!cursor) {
        cursor = calloc(1, sizeof *cursor);
        if (!cursor) ss_stop("CreateFileW", "out of memory");
    }
    e->cursor = cursor;
    cursor->refs++;
    e->rd = rd;
    e->wr = wr;
    e->app = app;
    e->del = del;
    e->wattr = wattr;
    e->share = share;
    e->delete_on_close = doc;
    n->opens++;
    if (doc) n->pending = 1;
    fh_n++;
    return SS_VFS_FILE_BASE + 4u * (uint64_t)fh_n;
}

static void fh_close(fh_ent *e)
{
    ss_node *n = e->node;
    if (--e->cursor->refs == 0) {
        ss_range_lock **link = &n->locks;
        while (*link) {
            ss_range_lock *lock = *link;
            if (lock->owner == e->cursor) {
                *link = lock->next;
                free(lock);
            } else link = &lock->next;
        }
        free(e->cursor);
    }
    e->used = 0;
    n->opens--;
    if (n->opens == 0 && n->pending) node_free(n);
}

static int range_locked(const fh_ent *e, uint64_t start, uint64_t end, int include_own)
{
    const ss_range_lock *lock;
    for (lock = e->node->locks; lock; lock = lock->next)
        if ((include_own || lock->owner != e->cursor) && start < lock->end && lock->start < end) return 1;
    return 0;
}

/* The sharing rules of CreateFile (MSDN: CreateFileW, dwDesiredAccess and dwShareMode): a new open conflicts
 * with an existing handle when it asks for an access the existing handle's share mode does not allow, or when
 * an existing handle has an access the new share mode does not allow. */
static int share_conflict(const ss_node *n, unsigned rd, unsigned wr, unsigned del, unsigned share)
{
    size_t i;
    for (i = 0; i < fh_n; i++) {
        const fh_ent *e = &fh[i];
        if (!e->used || e->node != n) continue;
        if ((rd && !(e->share & 1u)) || (wr && !(e->share & 2u)) || (del && !(e->share & 4u))) return 1;
        if ((e->rd && !(share & 1u)) || ((e->wr || e->app) && !(share & 2u)) || (e->del && !(share & 4u))) return 1;
    }
    return 0;
}

/* a file opened for writing is offered to the watch list of the file dialogs (ss_filedlg.c decides which files it keeps). A path longer than MAX_PATH_UNITS is not offered: the list reads
 * its path back with the volume's limit (ss_vfs_file_state), and a relative name under a deep current directory can make the path longer than the guest's own limit. */
static void saved_write_open(ss_node *n)
{
    size_t len;
    uint16_t *p;

    if (ss_filedlg_saved_write_open == NULL) return;
    p = node_path(n, &len);
    if (len <= MAX_PATH_UNITS) ss_filedlg_saved_write_open(p);
    free(p);
}

/* kernel32!CreateFileW (MSDN: CreateFileW). Arguments: lpFileName rcx, dwDesiredAccess edx, dwShareMode r8d,
 * lpSecurityAttributes r9, dwCreationDisposition [5], dwFlagsAndAttributes [6], hTemplateFile [7]. Implemented:
 * the five dispositions, the sharing rules, FILE_FLAG_DELETE_ON_CLOSE, FILE_FLAG_BACKUP_SEMANTICS (accepted;
 * directory handles are not implemented), the caching hints (accepted, no effect), GENERIC_EXECUTE (the file rights FILE_EXECUTE,
 * READ_CONTROL, SYNCHRONIZE), MAXIMUM_ALLOWED (read, and write and delete unless the file is read-only), hTemplateFile (accepted, ignored). Stops: a trailing
 * separator. Failures: INVALID_HANDLE_VALUE with 87 (ERROR_INVALID_PARAMETER) for a security attributes that is not accepted, a sharing
 * or disposition value that is not defined, access bits outside the rights above, and flags or attributes that are not implemented
 * (FILE_FLAG_OVERLAPPED included: asynchronous I/O is not implemented); with 2 (missing file), 3 (missing directory), 80 (CREATE_NEW exists), 5 (delete pending
 * - MSDN DeleteFile; a directory, the volume root included, with or without BACKUP_SEMANTICS; a read-only or hidden/system file - the page's
 * "is writable" and CREATE_ALWAYS text, error code for read-only is an inference), 32 (sharing violation).
 * Last error: 183 when CREATE_ALWAYS/OPEN_ALWAYS open an existing file, 0 when they create one; other
 * successes leave it alone. */
void ss_imp_CreateFileW(void)
{
    static const char api[] = "CreateFileW";
    uint32_t access = (uint32_t)R[2], share = (uint32_t)R[8];
    uint32_t disp = (uint32_t)ss_arg(5), fa = (uint32_t)ss_arg(6);
    unsigned rd, wr, app, del, wattr, doc;
    vpath v;
    ss_node *n, *par;
    uint32_t st;
    int created = 0;
    uint64_t h;
    const uint32_t allowed_flags = FLAG_BACKUP_SEMANTICS | FLAG_DELETE_ON_CLOSE | FLAG_SEQUENTIAL_SCAN |
                                   FLAG_RANDOM_ACCESS | FLAG_OPEN_REPARSE | FLAG_WRITE_THROUGH | FLAG_OPEN_NO_RECALL |
                                   FLAG_NO_BUFFERING;
    const uint32_t allowed_attrs = ATTR_READONLY | ATTR_HIDDEN | ATTR_SYSTEM | ATTR_ARCHIVE | ATTR_NORMAL | ATTR_TEMPORARY;

    /* Decision 0206 (dec1, PROVISIONAL): a SECURITY_ATTRIBUTES whose lpSecurityDescriptor is NULL is accepted (Learn SECURITY_ATTRIBUTES: NULL = 'the default security descriptor of the calling process'; bInheritHandle only matters
     * to a child process and there is none). It is what the MSVC C++ library passes (_wfsopen); every other non-NULL value still stops (a pointer below 64 KiB or not 8-byte aligned is not dereferenced). */
    if (R[9] != 0 && !(R[9] >= 0x10000 && (R[9] & 7) == 0 && ss_ld(R[9], 4) == 24 && ss_ld(R[9] + 8, 8) == 0)) {
        fail(SS_ERR_INVALID_PARAMETER, SS_INVALID_HANDLE_VALUE);
        return;
    }
    /* hTemplateFile (MSDN: "a valid handle to a template file") only supplies the attributes of a new file; the engine's files take the attributes the call names, so it is accepted and ignored. */
    if (share & ~7u) {
        fail(SS_ERR_INVALID_PARAMETER, SS_INVALID_HANDLE_VALUE);
        return;
    }
    if (disp < 1 || disp > 5) {
        fail(SS_ERR_INVALID_PARAMETER, SS_INVALID_HANDLE_VALUE);
        return;
    }
    if (access & GENERIC_EXEC_) access = (access & ~GENERIC_EXEC_) | ACC_FILE_EXECUTE | ACC_READ_CONTROL | ACC_SYNCHRONIZE;
    if (access & ~(GENERIC_READ_ | GENERIC_WRITE_ | GENERIC_ALL_ | ACC_DELETE | ACC_READ_CONTROL | ACC_SYNCHRONIZE |
                   ACC_FILE_SPECIFIC | ACC_MAXIMUM_ALLOWED)) {
        fail(SS_ERR_INVALID_PARAMETER, SS_INVALID_HANDLE_VALUE);
        return;
    }
    if (fa & ~(allowed_flags | allowed_attrs)) {
        fail(SS_ERR_INVALID_PARAMETER, SS_INVALID_HANDLE_VALUE);
        return;
    }

    rd = (access & (GENERIC_READ_ | GENERIC_ALL_ | ACC_FILE_READ_DATA)) != 0;
    wr = (access & (GENERIC_WRITE_ | GENERIC_ALL_ | ACC_FILE_WRITE_DATA)) != 0;
    app = (access & ACC_FILE_APPEND_DATA) != 0 && !wr;
    del = (access & (ACC_DELETE | GENERIC_ALL_)) != 0;
    wattr = (access & (GENERIC_WRITE_ | GENERIC_ALL_ | ACC_FILE_WRITE_ATTRIBUTES)) != 0;
    doc = (fa & FLAG_DELETE_ON_CLOSE) != 0;
    if (doc) del = 1;

    if (parse_path(api, R[1], 0, &v)) {   /* #1382, #1395: ERROR_INVALID_NAME (123) */
        fail(invalid_name(api, &v), SS_INVALID_HANDLE_VALUE);
        return;
    }
    if (v.trail) ss_stop(api, "a trailing separator in a CreateFile name is not defined");
    st = lookup(api, &v, &n, &par);
    if (st == 3) {
        note_missing(api, 3, &v);
        vp_free(&v);
        fail(3, SS_INVALID_HANDLE_VALUE);
        return;
    }
    if (access & ACC_MAXIMUM_ALLOWED) {   /* the rights the file grants: read always, write, append and delete unless it is read-only (a new file is not) */
        unsigned w = st == 2 || !(n->bits & ATTR_READONLY);
        rd = 1;
        wr = w;
        app = 0;
        del = w || doc;
        wattr = w;
    }
    if (st == 2) {
        if (disp == 3 || disp == 5) {
            note_missing(api, 2, &v);
            vp_free(&v);
            fail(2, SS_INVALID_HANDLE_VALUE);
            return;
        }
        if (disp == 5 && !wr) ss_stop(api, "TRUNCATE_EXISTING without GENERIC_WRITE");
        n = node_new(par, v.p[v.n - 1], v.l[v.n - 1], 0, fa & (ATTR_READONLY | ATTR_HIDDEN | ATTR_SYSTEM | ATTR_ARCHIVE | ATTR_TEMPORARY));
        if (!host_create_node(n)) {
            node_free(n);
            vp_free(&v);
            fail(29, SS_INVALID_HANDLE_VALUE);
            return;
        }
        created = 1;
    } else {
        if (n->pending) {
            vp_free(&v);
            fail(5, SS_INVALID_HANDLE_VALUE);
            return;
        }
        if (disp == 1) {
            vp_free(&v);
            fail(80, SS_INVALID_HANDLE_VALUE);
            return;
        }
        if (n->is_dir) {   /* a directory handle is not modelled: 5 with or without BACKUP_SEMANTICS (the volume root too) */
            vp_free(&v);
            fail(5, SS_INVALID_HANDLE_VALUE);
            return;
        }
        if (disp == 5 && !wr) ss_stop(api, "TRUNCATE_EXISTING without GENERIC_WRITE");
        if ((wr || app || del || disp == 2 || disp == 5) && (n->bits & ATTR_READONLY)) {
            vp_free(&v);
            fail(5, SS_INVALID_HANDLE_VALUE);
            return;
        }
        if (disp == 2 && (fa & ATTR_NORMAL) && (n->bits & (ATTR_HIDDEN | ATTR_SYSTEM))) {
            vp_free(&v);
            fail(5, SS_INVALID_HANDLE_VALUE);
            return;
        }
        if (share_conflict(n, rd, wr || app, del, share)) {
            vp_free(&v);
            fail(32, SS_INVALID_HANDLE_VALUE);
            return;
        }
        if (n->host && !n->opens && host_io.open) {
            uint64_t stored = n->size;
            int writes = wr || app || disp == 2 || disp == 5;
            if (!host_io.open(host_ctx, n->host - 1u, &stored)) {
                vp_free(&v);
                /* an open that writes (or truncates) fails as the other host writes do: ERROR_WRITE_FAULT; a read-only open keeps ERROR_READ_FAULT */
                fail(writes ? 29 : 30, SS_INVALID_HANDLE_VALUE);
                return;
            }
            /* a truncation still pending (host_cut_old) keeps the logical size: the host bytes past it are the old file's, not the file's */
            if (!n->trunc) n->size = stored;
        }
        if (disp == 2 || disp == 5) {
            if (!node_truncate_open(n)) {
                if (!n->opens && host_io.close) (void)host_io.close(host_ctx, n->host - 1u, 0);
                vp_free(&v);
                fail(29, SS_INVALID_HANDLE_VALUE);
                return;
            }
            n->wt = n->at = tick();
            n->dirty = 1;
        }
    }
    vp_free(&v);
    if (created) n->dirty = 1;
    h = fh_alloc(n, rd, wr, app, del, wattr, share, (int)doc, NULL);
    if (created) {
        if (disp == 2 || disp == 4) ss_set_last_error(0);
    } else if (disp == 2 || disp == 4) {
        ss_set_last_error(183);
    }
    open_trace(n, access, disp);
    if (wr || app) saved_write_open(n);
    R[0] = h;
}

/* kernel32!ReadFile (MSDN: ReadFile). hFile rcx, lpBuffer rdx, nNumberOfBytesToRead r8d, lpNumberOfBytesRead
 * r9, lpOverlapped [5]. Synchronous only: a non-NULL lpOverlapped, a NULL lpNumberOfBytesRead and a zero-byte
 * read stop the run (the page leaves them open or they are asynchronous). The byte count is set to zero first
 * (page). A read at or beyond the end fails with ERROR_HANDLE_EOF (38), one that crosses the end succeeds with
 * the bytes before it (both from the page). A handle without read access fails with 5 (the page requires read
 * access; the code is an inference); an invalid or closed handle fails with 6 (inference). */
void ss_imp_ReadFile(void)
{
    static const char api[] = "ReadFile";
    uint64_t buf = R[2], pr = R[9];
    uint32_t n = (uint32_t)R[8];
    fh_ent *e;
    uint64_t avail, k;

    if (ss_arg(5) != 0) ss_stop(api, "lpOverlapped is not NULL (asynchronous I/O is not implemented)");
    if (pr == 0) ss_stop(api, "lpNumberOfBytesRead is NULL");
    ss_st(pr, 4, 0);
    e = file_arg(api, R[1]);
    if (!e) {
        fail(6, 0);
        return;
    }
    if (!e->rd) {
        fail(5, 0);
        return;
    }
    /* Decision 0126 (PROVISIONAL), wall 95, S-readfile-zero (a READING, not a statement of the page): the page does not define nNumberOfBytesToRead = 0. It gives two rules for "a read operation": "begins at or beyond the end of the
     * file ... fails with the error ERROR_HANDLE_EOF" and "begins before the end of the file ... succeeds, and the number of bytes read is the number of bytes that were read before the end of file was reached". They are applied
     * to a zero-byte read as they stand: at or beyond the end it fails with 38, before the end it succeeds with 0 bytes read; the buffer is not touched, so a NULL lpBuffer is not examined for n = 0. A real Windows may answer a zero-byte
     * read at the end of the file with success; withdrawn when a measurement says so. */
    if (n != 0 && buf == 0) ss_stop(api, "lpBuffer is NULL");
    if (e->cursor->pos >= e->node->size) {
        /* Decision 0206 (dec1, PROVISIONAL; always on since decision 0243). Microsoft Learn, 'Testing for the End of a File'
         * (https://learn.microsoft.com/en-us/windows/win32/FileIO/testing-for-the-end-of-a-file): 'When a synchronous read operation gets to the end of a file, ReadFile returns TRUE and sets the variable pointed to by
         * the lpNumberOfBytesRead parameter to zero.' The ReadFile page's Remarks say 'If a read operation on a file begins at or beyond the end of the file, then the read operation fails with the error ERROR_HANDLE_EOF'
         * (the reading above); the two pages disagree for synchronous handles. The real oggio_x64.dll under Wine 10.0 reads FLAC files to the end (the MSVC CRT's _read turns a FALSE return into an error and libFLAC stops
         * before the last blocks). The byte count is already zero; the last error is left alone. A zero-byte read (n == 0) keeps S-readfile-zero. */
        if (n != 0) {
            R[0] = 1;
            return;
        }
        fail(38, 0);
        return;
    }
    if (n == 0) {
        R[0] = 1;
        return;
    }
    avail = e->node->size - e->cursor->pos;
    k = n < avail ? n : avail;
    if (k != 0 && range_locked(e, e->cursor->pos, e->cursor->pos + k, 0)) {
        fail(33, 0);
        return;
    }
    if (!node_read(api, e->node, e->cursor->pos, (void *)ss_addr(buf, (unsigned)k, 1), (size_t)k)) {
        fail(30, 0); /* ERROR_READ_FAULT */
        return;
    }
    read_trace(e->node, e->cursor->pos, k);
    e->cursor->pos += k;
    ss_st(pr, 4, k);
    R[0] = 1;
}

/* kernel32!WriteFile (MSDN: WriteFile). Same argument layout as ReadFile. The byte count is zeroed first. A
 * handle without write access fails with 5 (inference). A zero-byte write succeeds and changes nothing (page:
 * does not truncate or extend). A write past the end zero-fills the gap (MSDN: SetFilePointer). A handle with
 * only FILE_APPEND_DATA writes at the end (MSDN: File Access Rights Constants). The resident allocation limit does not apply to OPFS; a write past it to a resident or lazy file answers 112. */
void ss_imp_WriteFile(void)
{
    static const char api[] = "WriteFile";
    uint64_t buf = R[2], pw = R[9];
    uint32_t n = (uint32_t)R[8];
    fh_ent *e;
    uint64_t at;

    if (ss_arg(5) != 0) ss_stop(api, "lpOverlapped is not NULL (asynchronous I/O is not implemented)");
    if (pw == 0) ss_stop(api, "lpNumberOfBytesWritten is NULL");
    ss_st(pw, 4, 0);
    e = file_arg(api, R[1]);
    if (!e) {
        fail(6, 0);
        return;
    }
    if (!e->wr && !e->app) {
        fail(5, 0);
        return;
    }
    if (n == 0) {
        R[0] = 1;
        return;
    }
    if (buf == 0) ss_stop(api, "lpBuffer is NULL");
    at = e->app ? e->node->size : e->cursor->pos;
    if (at + n < at) ss_stop(api, "file position overflow");
    if (!node_write_fits(e->node, at, n)) {
        fail(112, 0);   /* ERROR_DISK_FULL: a resident or lazy file cannot grow past the 256 MiB limit (ss_vfs.h) */
        return;
    }
    if (range_locked(e, at, at + n, 0)) {
        fail(33, 0);
        return;
    }
    if (!node_write(api, e->node, at, (const void *)ss_addr(buf, (unsigned)n, 0), n)) {
        fail(29, 0);   /* ERROR_WRITE_FAULT: do not acknowledge an incomplete transfer. */
        return;
    }
    if (at + n > e->node->size) e->node->size = at + n;
    e->cursor->pos = at + n;
    e->node->wt = e->node->at = tick();
    e->node->dirty = 1;
    ss_st(pw, 4, n);
    R[0] = 1;
}

/* FlushFileBuffers (MSDN: FlushFileBuffers) and _commit. A resident file's record is made; a streamed file's staged bytes become durable but are neither published nor cut from the
 * old bytes past the size: a save is published by its last close (close_handle), and the cut waits for the write or the close that needs it, so a failure partway leaves the old bytes
 * (Issue #2250). 1 done, 0 the host refused. */
static int flush_file(const char *api, ss_node *n)
{
    if (!n->host) {
        kept_file(api, n);
        return 1;
    }
    if (!n->host_failed && host_io.flush && !host_io.flush(host_ctx, n->host - 1u)) host_fail_whole(n);
    return !n->host_failed;
}

/* kernel32!CloseHandle on an open file, also the CRT's fclose and _close. The last close of a streamed file publishes it (a delete-on-close or pending file is removed instead), and
 * any close makes the record of a resident file. The handle is closed in every case. 1 done, 0 the host refused to publish (the caller reports ERROR_WRITE_FAULT). */
static int close_handle(const char *api, fh_ent *e)
{
    ss_node *n = e->node;
    int ok = 1;

    if (n->host && n->opens == 1) {
        unsigned id = n->host - 1u;
        if (n->pending || e->delete_on_close) {   /* a FILE_FLAG_DELETE_ON_CLOSE handle removes the streamed file at its last close, as a pending delete does */
            if (host_io.close) (void)host_io.close(host_ctx, id, 0);   /* release before removal, without publishing */
            ok = host_remove_node(n);
            if (!ok) n->pending = 0;
        } else {
            int cut_pending = n->trunc;
            if (!n->host_failed) (void)host_cut_old(n);   /* a failed save keeps the old bytes past its size (and the pending cut) until a save that did not fail; the close reports the error */
            host_settle(n);
            if (!n->host_failed && n->dirty && host_io.flush && !host_io.flush(host_ctx, id)) host_fail_whole(n);
            if (host_io.close && !host_io.close(host_ctx, id, !n->host_failed && n->dirty)) host_fail_whole(n);
            ok = !n->host_failed;
            if (ok) n->dirty = 0;
            else n->trunc = cut_pending;   /* the uncommitted save took its cut with it: the host bytes past size are still the old file's, so the next save cuts them */
        }
        fh_close(e);
        return ok;
    }
    if (n->host && n->host_failed) {   /* a refused write stays reported at every close of the file, not only at the last one */
        fh_close(e);
        return 0;
    }
    if (!n->host && e->delete_on_close && n->opens == 1) kept_gone(n);
    kept_file(api, n);
    fh_close(e);
    return 1;
}

/* For ss_ucrt_stdio.c (the CRT fd and FILE layer): the file rules of CreateFileW, ReadFile, WriteFile, SetFilePointerEx and CloseHandle on host arguments (no guest memory). `disp` is a
 * CreateFileW disposition (1 to 5); `app` is FILE_APPEND_DATA: every write goes to the end. The sharing is the CRT's (read and write shared). On failure the result is 0 and *err the Win32 error.
 * The open rules copy ss_imp_CreateFileW (keep the two in step). The differences: the CRT passes no dwFlagsAndAttributes, so the refusal of a truncating open of a hidden or system
 * file (CreateFileW with FILE_ATTRIBUTE_NORMAL) is not modelled here; temp is FILE_FLAG_DELETE_ON_CLOSE (DELETE access is granted with it, as in CreateFileW); a disposition 5 without write access fails with 87 and does not stop;
 * a trailing separator fails with 123 and does not stop here (CreateFileW stops on it), because the CRT reports the failure to the guest. */
uint64_t ss_vfs_crt_open(const uint16_t *w, size_t n, unsigned rd, unsigned wr, unsigned app, unsigned disp, unsigned temp, uint32_t *err)
{
    static const char api[] = "_wopen";
    uint16_t *s;
    vpath v;
    ss_node *node, *par;
    uint32_t st;
    int created = 0;

    if (disp == 5 && !wr) {
        *err = 87;
        return 0;
    }
    s = malloc((n + 1u) * sizeof *s);
    if (!s) ss_stop(api, "out of memory");
    memcpy(s, w, n * sizeof *s);
    s[n] = 0;
    if (parse_units(api, s, n, 0, &v) || v.trail) {
        *err = invalid_name(api, &v);
        return 0;
    }
    st = lookup(api, &v, &node, &par);
    if (st == 3) {
        note_missing(api, 3, &v);
        vp_free(&v);
        *err = 3;
        return 0;
    }
    if (st == 2) {
        if (disp == 3 || disp == 5) {
            note_missing(api, 2, &v);
            vp_free(&v);
            *err = 2;
            return 0;
        }
        node = node_new(par, v.p[v.n - 1], v.l[v.n - 1], 0, 0);
        if (!host_create_node(node)) {
            node_free(node);
            vp_free(&v);
            *err = 29;
            return 0;
        }
        created = 1;
    } else {
        if (node->pending || node->is_dir) {
            vp_free(&v);
            *err = 5;
            return 0;
        }
        if (disp == 1) {
            vp_free(&v);
            *err = 80;
            return 0;
        }
        if ((wr || app || disp == 2 || disp == 5) && (node->bits & ATTR_READONLY)) {
            vp_free(&v);
            *err = 5;
            return 0;
        }
        if (share_conflict(node, rd, wr || app, 0, 3)) {
            vp_free(&v);
            *err = 32;
            return 0;
        }
        if (node->host && !node->opens && host_io.open) {
            uint64_t stored = node->size;
            int writes = wr || app || disp == 2 || disp == 5;
            if (!host_io.open(host_ctx, node->host - 1u, &stored)) {
                vp_free(&v);
                *err = writes ? 29 : 30;
                return 0;
            }
            if (!node->trunc) node->size = stored;
        }
        if (disp == 2 || disp == 5) {
            if (!node_truncate_open(node)) {
                if (!node->opens && host_io.close) (void)host_io.close(host_ctx, node->host - 1u, 0);
                vp_free(&v);
                *err = 29;
                return 0;
            }
            node->wt = node->at = tick();
            node->dirty = 1;
        }
    }
    vp_free(&v);
    if (created) node->dirty = 1;
    if (wr || app) saved_write_open(node);
    *err = 0;
    return fh_alloc(node, rd, wr, app, temp != 0, 0, 3, temp != 0, NULL);
}

uint64_t ss_vfs_crt_dup(uint64_t h)
{
    fh_ent *e = fh_get(h);
    if (!e) return 0;
    return fh_alloc(e->node, e->rd, e->wr, e->app, e->del, e->wattr, e->share, e->delete_on_close, e->cursor);
}

uint64_t ss_vfs_crt_handle(uint64_t h)
{
    return fh_get(h) ? hnorm(h) : 0;
}

/* The position is shared by duplicated handles but is unaffected by changing the file's size. */
uint32_t ss_vfs_crt_resize(uint64_t h, uint64_t size)
{
    fh_ent *e = fh_get(h);
    if (!e) return 6;
    if (!e->wr) return 5;
    if (!e->node->host && (size > MAX_RESIDENT_BYTES || e->node->size > MAX_RESIDENT_BYTES)) return 112;
    if (size < e->node->size && range_locked(e, size, e->node->size, 0)) return 33;
    if (size > e->node->size && range_locked(e, e->node->size, size, 0)) return 33;
    if (!file_set_size("_chsize_s", e->node, size)) return 29;
    return 0;
}

uint32_t ss_vfs_crt_lock(uint64_t h, uint32_t count, int unlock)
{
    fh_ent *e = fh_get(h);
    ss_range_lock *lock, **link;
    uint64_t start, end;

    if (!e) return 6;
    if (!count) return 0;
    start = e->cursor->pos;
    end = start + count;
    if (unlock) {
        for (link = &e->node->locks; (lock = *link) != NULL; link = &lock->next) {
            if (lock->owner != e->cursor || lock->start != start || lock->end != end) continue;
            *link = lock->next;
            free(lock);
            return 0;
        }
        return 158; /* ERROR_NOT_LOCKED */
    }
    if (range_locked(e, start, end, 1)) return 33; /* ERROR_LOCK_VIOLATION */
    lock = malloc(sizeof *lock);
    if (!lock) return 8;
    *lock = (ss_range_lock){ e->cursor, start, end, e->node->locks };
    e->node->locks = lock;
    return 0;
}

/* Up to n bytes from the position, moved past them; 0 at the end of the file. (size_t)-1 for a handle that is not open or was not opened for reading. */
size_t ss_vfs_crt_read(uint64_t h, void *dst, size_t n, uint32_t *err)
{
    fh_ent *e = fh_get(h);
    uint64_t avail, k;

    *err = 0;
    if (!e || !e->rd) { *err = 6; return (size_t)-1; }
    if (n == 0 || e->cursor->pos >= e->node->size) return 0;
    avail = e->node->size - e->cursor->pos;
    k = n < avail ? n : avail;
    if (range_locked(e, e->cursor->pos, e->cursor->pos + k, 0)) { *err = 33; return (size_t)-1; }
    if (!node_read("_read", e->node, e->cursor->pos, dst, (size_t)k)) { *err = 30; return (size_t)-1; }
    read_trace(e->node, e->cursor->pos, k);
    e->cursor->pos += k;
    return (size_t)k;
}

/* n bytes at the position (or at the end for a handle opened for appending), moved past them; the gap past the end is zero-filled. (size_t)-1 for a handle that cannot write. */
size_t ss_vfs_crt_write(uint64_t h, const void *src, size_t n, uint32_t *err)
{
    static const char api[] = "_write";
    fh_ent *e = fh_get(h);
    uint64_t at;

    *err = 0;
    if (!e || (!e->wr && !e->app)) { *err = 6; return (size_t)-1; }
    if (n == 0) return 0;
    at = e->app ? e->node->size : e->cursor->pos;
    if (!node_write_fits(e->node, at, n)) {
        *err = 112;
        return (size_t)-1;
    }
    if (range_locked(e, at, at + n, 0)) { *err = 33; return (size_t)-1; }
    if (!node_write(api, e->node, at, src, n)) { *err = 29; return (size_t)-1; }
    if (at + n > e->node->size) e->node->size = at + n;
    e->cursor->pos = at + n;
    e->node->wt = e->node->at = tick();
    e->node->dirty = 1;
    return n;
}

/* whence: 0 from the start, 1 from the position, 2 from the end. The new position, or -1 for a handle that is not open or a position before the start. */
int64_t ss_vfs_crt_seek(uint64_t h, int64_t off, int whence)
{
    fh_ent *e = fh_get(h);
    int64_t base, p;

    if (!e) return -1;
    base = whence == 1 ? (int64_t)e->cursor->pos : whence == 2 ? (int64_t)e->node->size : 0;
    if ((off > 0 && base > INT64_MAX - off) || (off < 0 && base < INT64_MIN - off)) return -1;
    p = base + off;
    if (p < 0) return -1;
    e->cursor->pos = (uint64_t)p;
    return p;
}

int ss_vfs_crt_flush(uint64_t h)
{
    fh_ent *e = fh_get(h);

    if (!e) return 0;
    return flush_file("_commit", e->node);
}

int ss_vfs_crt_close(uint64_t h)
{
    fh_ent *e = fh_get(h);

    if (!e) return 0;
    return close_handle("_close", e);
}

/* kernel32!CloseHandle (MSDN: CloseHandle). A file handle is closed; the last close of a delete-pending file
 * removes it. NULL, INVALID_HANDLE_VALUE, a closed handle and a find handle fail with 0 and ERROR_INVALID_HANDLE
 * (6; the page names no code - inference). Any other value stops: only file handles exist in this runtime. */
static int (*close_hooks[8])(uint64_t h);   /* decision 0136: 4 -> 8 (ss_token.c is the fifth) */
static unsigned n_close_hooks;

void ss_vfs_add_close_hook(int (*hook)(uint64_t h))
{
    unsigned i;
    for (i = 0; i < n_close_hooks; i++)
        if (close_hooks[i] == hook) return;
    if (n_close_hooks == sizeof close_hooks / sizeof close_hooks[0]) ss_stop("CloseHandle", "too many handle hooks");
    close_hooks[n_close_hooks++] = hook;
}

int ss_vfs_file_info(const char *api, uint64_t h, const uint8_t **data, uint64_t *size, unsigned *can_read, unsigned *can_write)
{
    fh_ent *e = file_arg(api, h);
    int streamed;
    if (!e) return 0;
    streamed = node_is_streamed(e->node);
    if (!streamed && !node_materialize(api, e->node)) return 0;
    *data = streamed ? NULL : e->node->data;
    *size = e->node->size;
    *can_read = e->rd;
    *can_write = e->wr;
    return streamed ? 2 : 1;
}

int ss_vfs_file_read_at(const char *api, uint64_t h, uint64_t off, void *dst, size_t len)
{
    fh_ent *e = file_arg(api, h);
    return e && e->rd && node_read(api, e->node, off, dst, len);
}

/* Decision 0178 (PROVISIONAL): what GetFileInformationByHandle and SetEndOfFile (ss_wall_dlg1.c) need of an open file. Additive: no existing function changes. */
int ss_vfs_file_stat(const char *api, uint64_t h, const void **node, uint32_t *attrs, uint64_t *ct, uint64_t *at, uint64_t *wt, uint64_t *size)
{
    fh_ent *e = file_arg(api, h);
    if (!e) return 0;
    *node = e->node;
    *attrs = node_attrs(e->node);
    *ct = e->node->ct;
    *at = e->node->at;
    *wt = e->node->wt;
    *size = e->node->size;
    return 1;
}

/* For ss_ucrt_stdio.c (_wstat64i32): the attributes, times (FILETIME ticks) and size of a path of the volume, read the way GetFileAttributesExW reads them. w is copied (n units, no NUL).
 * Returns 0 when found, else the Win32 error: 2 or 3 (missing), 123 (invalid name, or a trailing separator on a file). The size of a directory is 0. A trailing separator on a
 * directory is valid. lookup stops on one for a file, so the flag is cleared before it and the file case is judged here. */
uint32_t ss_vfs_path_stat(const char *api, const uint16_t *w, size_t n, uint32_t *attrs, uint64_t *ct, uint64_t *at, uint64_t *wt, uint64_t *size)
{
    uint16_t *s = malloc((n + 1u) * sizeof *s);
    vpath v;
    ss_node *node, *par;
    uint32_t st;
    int trail;

    if (!s) ss_stop(api, "out of memory");
    memcpy(s, w, n * sizeof *s);
    s[n] = 0;
    if (parse_units(api, s, n, 0, &v)) {
        return invalid_name(api, &v);
    }
    trail = v.trail;
    v.trail = 0;
    st = lookup(api, &v, &node, &par);
    if (!st && trail && !node->is_dir) st = 123;
    if (st) note_missing(api, st, &v);
    vp_free(&v);
    if (st) return st;
    *attrs = node_attrs(node);
    *ct = node->ct;
    *at = node->at;
    *wt = node->wt;
    *size = node->is_dir ? 0 : node->size;
    return 0;
}

/* Sets the file size to the file pointer (zero-filled on growth); see ss_vfs.h for result codes. */
int ss_vfs_file_set_end(const char *api, uint64_t h)
{
    fh_ent *e = file_arg(api, h);
    if (!e) return 0;
    if (!e->wr && !e->app) return -1;
    if (!e->node->host && (e->cursor->pos > MAX_RESIDENT_BYTES || e->node->size > MAX_RESIDENT_BYTES)) return -4;   /* the resident limit (ss_vfs_crt_resize answers 112 for it) */
    if (e->cursor->pos < e->node->size && range_locked(e, e->cursor->pos, e->node->size, 0)) return -3;
    return file_set_size(api, e->node, e->cursor->pos) ? 1 : -2;
}

void ss_imp_CloseHandle(void)
{
    static const char api[] = "CloseHandle";
    unsigned i;
    fh_ent *e;
    for (i = 0; i < n_close_hooks; i++)
        if (close_hooks[i](R[1])) return;
    e = file_arg(api, R[1]);
    if (!e) {
        fail(6, 0);
        return;
    }
    if (!close_handle(api, e)) {
        fail(29, 0);
        return;
    }
    R[0] = 1;
}

/* kernel32!SetFilePointer (MSDN: SetFilePointer). hFile rcx, lDistanceToMove edx (signed), lpDistanceToMoveHigh
 * r8, dwMoveMethod r9d. The distance is 64 bits when the high pointer is non-NULL, else the signed 32-bit low
 * part. A negative result fails with ERROR_NEGATIVE_SEEK (131), the pointer stays, the return value is
 * INVALID_SET_FILE_POINTER. A result that needs more than 32 bits without a high pointer fails the same way
 * (the page gives no code; 87 is an inference). A result of exactly 0xFFFFFFFF stops (the page says it is a valid
 * low part but ambiguous with failure). Success with a high pointer writes the high part and sets the last
 * error to 0 (the page's example reads it to tell success). Positions past the end are allowed. A method outside
 * 0..2 stops. */
void ss_imp_SetFilePointer(void)
{
    static const char api[] = "SetFilePointer";
    uint64_t ph = R[8];
    uint32_t method = (uint32_t)R[9];
    int64_t dist, base, np;
    fh_ent *e;

    e = file_arg(api, R[1]);
    if (!e) {
        fail(6, SS_INVALID_SET_FILE_POINTER);
        return;
    }
    if (method > 2) ss_stop(api, "dwMoveMethod is not FILE_BEGIN, FILE_CURRENT or FILE_END");
    if (ph != 0) dist = (int64_t)(((uint64_t)(uint32_t)ss_ld(ph, 4) << 32) | (uint32_t)R[2]);
    else dist = (int32_t)(uint32_t)R[2];
    base = method == 0 ? 0 : method == 1 ? (int64_t)e->cursor->pos : (int64_t)e->node->size;
    np = base + dist;
    if (np < 0) {
        fail(131, SS_INVALID_SET_FILE_POINTER);
        return;
    }
    if (ph == 0 && (uint64_t)np > 0xFFFFFFFFull) {
        fail(87, SS_INVALID_SET_FILE_POINTER);
        return;
    }
    if (ph == 0 && (uint64_t)np == 0xFFFFFFFFull) ss_stop(api, "new position 0xFFFFFFFF is ambiguous with failure");
    e->cursor->pos = (uint64_t)np;
    if (ph != 0) {
        ss_st(ph, 4, (uint64_t)np >> 32);
        ss_set_last_error(0);
    }
    R[0] = (uint32_t)(uint64_t)np;
}

/* Decision 0238 (load2, PROVISIONAL): kernel32!SetFilePointerEx, BOOL f(HANDLE hFile rcx, LARGE_INTEGER liDistanceToMove rdx, PLARGE_INTEGER lpNewFilePointer r8, DWORD dwMoveMethod r9d).
 * It stopped by name (ss_vol.c, decision 0078); decision 0206 (dec1) answered it for the sample decoders only through an opt-in harness wrap, and the CRT of oggio_x64.dll / Elastique_x64.dll (_lseeki64, fseek)
 * reaches it in the engine's own build. Learn (SetFilePointerEx): "Moves the file pointer of the specified file"; "A positive value moves the pointer forward in the file and a negative value moves the file pointer backward";
 * FILE_BEGIN "the liDistanceToMove parameter is interpreted as an unsigned value"; FILE_CURRENT, FILE_END; lpNewFilePointer "If this parameter is NULL, the new file pointer is not returned"; "If the function succeeds, the return value is
 * nonzero. If the function fails, the return value is zero. To get extended error information, call GetLastError". As SetFilePointer above (the same file pointer): a position before the beginning fails with ERROR_NEGATIVE_SEEK (131; the
 * SetFilePointer page names it), the pointer stays, an invalid or closed handle fails with 6 (inference, as SetFilePointer); positions past the end are allowed. FILE_BEGIN with a negative 64-bit value (unsigned: above 2^63) and a method
 * outside 0..2 are not defined by the page and stop. Success leaves the last error alone. */
void ss_imp_SetFilePointerEx(void)
{
    static const char api[] = "SetFilePointerEx";
    uint64_t pnew = R[8];
    uint32_t method = (uint32_t)R[9];
    int64_t dist = (int64_t)R[2], base, np;
    fh_ent *e = file_arg(api, R[1]);

    if (!e) {
        fail(6, 0);
        return;
    }
    if (method > 2) ss_stop(api, "dwMoveMethod is not FILE_BEGIN, FILE_CURRENT or FILE_END");
    if (method == 0 && dist < 0) ss_stop(api, "FILE_BEGIN with liDistanceToMove above 2^63 (the page reads it as unsigned and names no limit)");
    base = method == 0 ? 0 : method == 1 ? (int64_t)e->cursor->pos : (int64_t)e->node->size;
    np = base + dist;
    if (np < 0) {
        fail(131, 0);
        return;
    }
    e->cursor->pos = (uint64_t)np;
    if (pnew != 0) ss_st(pnew, 8, (uint64_t)np);
    R[0] = 1;
}

/* Decision 0238 (load2, PROVISIONAL): kernel32!FlushFileBuffers, BOOL f(HANDLE hFile rcx) (stopped by name before; the opt-in harness wrap of decision 0206 answered nonzero for any open file; the CRT's fflush / _commit reach it).
 * Learn (FlushFileBuffers): "Flushes the buffers of a specified file and causes all buffered data to be written to a file"; "The file handle must have the GENERIC_WRITE access right"; "If the function succeeds, the return value is nonzero.
 * If the function fails, the return value is zero. To get extended error information, call GetLastError". The volume keeps the bytes of a file in memory, so there is nothing to write out. A handle opened without write access fails
 * (the page names no code: ERROR_ACCESS_DENIED, 5, "Access is denied", System Error Codes; Wine 10.0 gives it, UNOFFICIAL); NULL, INVALID_HANDLE_VALUE, a closed handle and a find handle fail with ERROR_INVALID_HANDLE (6). */
void ss_imp_FlushFileBuffers(void)
{
    static const char api[] = "FlushFileBuffers";
    fh_ent *e = file_arg(api, R[1]);

    if (!e) {
        fail(6, 0);
        return;
    }
    if (!e->wr && !e->app) {
        fail(5, 0);
        return;
    }
    if (!flush_file(api, e->node)) {
        fail(29, 0);
        return;
    }
    R[0] = 1;
}

/* kernel32!GetFileSize (MSDN: GetFileSize). hFile rcx, lpFileSizeHigh rdx (optional). Returns the low part and
 * writes the high part when asked. Success sets the last error to 0 (page: GetLastError returns NO_ERROR
 * upon success). An invalid or closed handle returns INVALID_FILE_SIZE with 6 (inference). */
void ss_imp_GetFileSize(void)
{
    static const char api[] = "GetFileSize";
    fh_ent *e = file_arg(api, R[1]);
    uint64_t ph = R[2];
    if (!e) {
        fail(6, SS_INVALID_FILE_SIZE);
        return;
    }
    if (ph != 0) ss_st(ph, 4, e->node->size >> 32);
    ss_set_last_error(0);
    R[0] = (uint32_t)e->node->size;
}

/* The path of a node from the volume root ("\dir\name"; the root alone is "\"): its length in units, and the units into o (length units). */
static size_t vol_path_units(const ss_node *n)
{
    size_t len = 0;
    for (; n->parent; n = n->parent) len += 1 + n->nlen;
    return len ? len : 1;
}

static void vol_path_write(const ss_node *n, uint16_t *o, size_t len)
{
    size_t pos = len;
    if (!n->parent) {
        o[0] = '\\';
        return;
    }
    for (; n->parent; n = n->parent) {
        pos -= n->nlen;
        memcpy(o + pos, n->name, n->nlen * sizeof *o);
        o[--pos] = '\\';
    }
}

static const uint16_t dflt_stream_name[] = { ':', ':', '$', 'D', 'A', 'T', 'A' };

uint32_t ss_vfs_file_id(const char *api, const void *node)
{
    static const void *seen[256];
    static unsigned nseen;
    unsigned i;

    for (i = 0; i < nseen && seen[i] != node; i++) {}
    if (i == nseen) {
        if (nseen == 256) ss_stop(api, "more than 256 files asked about (a limit of the file id table)");
        seen[nseen++] = node;
    }
    return i + 1;
}

/* kernel32!GetFileInformationByHandleEx (MSDN: GetFileInformationByHandleEx). hFile rcx, FileInformationClass edx, lpFileInformation r8, dwBufferSize r9d. Answered by the
 * get classes that a file of the volume has the data of: FileBasicInfo (0, 40 bytes), FileStandardInfo (1, 24: the allocation rounded up to 4 KiB, one link), FileNameInfo (2, the path
 * from the volume root: "\dir\name"; ERROR_MORE_DATA (234) when the buffer is too small), FileStreamInfo (7: one entry, the default data stream "::$DATA" of the file's size; the
 * volume has no alternate stream, S-fileinfo-stream, a choice; ERROR_MORE_DATA when the entry does not fit), FileCompressionInfo (8, 16: not compressed, COMPRESSION_FORMAT_NONE),
 * FileAttributeTagInfo (9, 8: no reparse tag), FileIdInfo (18, 24: the volume serial number of GetFileInformationByHandle, and the file id of ss_vfs_file_id (the one
 * GetFileInformationByHandle gives; S-fileinfoex-id, a choice)), FileStorageInfo (16, 28: 512-byte sectors, no alignment offset; S-fileinfo-storage, a choice) and FileAlignmentInfo (17, 4:
 * FILE_BYTE_ALIGNMENT). A buffer smaller than the structure fails with ERROR_BAD_LENGTH (24). The other classes answer FALSE with ERROR_INVALID_PARAMETER (87) and do not stop:
 * the set-only classes (3 to 6 and 12: the page has them for SetFileInformationByHandle only); the directory classes (10, 11, 14, 15, 19, 20), because a handle of the volume is
 * the handle of a file, and a query of directory entries on a file object is an invalid parameter (NTFS, S-fileinfo-dirclass, a reading: no directory handle exists here, see
 * CreateFileW); FileRemoteProtocolInfo (13), because the volume is local and the structure describes the protocol of a remote file (a choice); and every class after 18 (the
 * extended ones: FileCaseSensitiveInfo 23 included). A NULL buffer fails with 87 (the page does not define it). An invalid or closed handle fails with 6 (as GetFileSize). */
void ss_vfs_get_file_information_by_handle_ex(void)
{
    static const char api[] = "GetFileInformationByHandleEx";
    fh_ent *e = file_arg(api, R[1]);
    uint32_t cls = (uint32_t)R[2], cap = (uint32_t)R[9];
    uint64_t out = R[8];
    const ss_node *n;
    size_t len;
    uint16_t *tmp;

    if (!e) {
        fail(6, 0);
        return;
    }
    if (out == 0) {
        fail(SS_ERR_INVALID_PARAMETER, 0);
        return;
    }
    n = e->node;
    switch (cls) {
    case 0:
        if (cap < 40) { fail(24, 0); return; }
        ss_st(out, 8, n->ct);
        ss_st(out + 8, 8, n->at);
        ss_st(out + 16, 8, n->wt);
        ss_st(out + 24, 8, n->wt);
        ss_st(out + 32, 4, node_attrs(n));
        break;
    case 1:
        if (cap < 24) { fail(24, 0); return; }
        ss_st(out, 8, (n->size + 4095u) & ~UINT64_C(4095));
        ss_st(out + 8, 8, n->size);
        ss_st(out + 16, 4, 1);
        ss_st(out + 20, 1, n->pending ? 1 : 0);
        ss_st(out + 21, 1, n->is_dir ? 1 : 0);
        break;
    case 2:
        len = vol_path_units(n);
        if (cap < 4) { fail(24, 0); return; }
        ss_st(out, 4, len * sizeof(uint16_t));
        if (cap < 4 + len * sizeof(uint16_t)) {   /* ERROR_MORE_DATA */
            fail(234, 0);
            return;
        }
        tmp = malloc(len * sizeof *tmp);
        if (!tmp) ss_stop(api, "out of memory");
        vol_path_write(n, tmp, len);
        ss_w_write(out + 4, tmp, len);
        free(tmp);
        break;
    case 7:
        if (cap < 24) { fail(24, 0); return; }
        if (cap < 24 + sizeof dflt_stream_name) { fail(234, 0); return; }
        ss_st(out, 4, 0);
        ss_st(out + 4, 4, sizeof dflt_stream_name);
        ss_st(out + 8, 8, n->size);
        ss_st(out + 16, 8, (n->size + 4095u) & ~UINT64_C(4095));
        ss_w_write(out + 24, dflt_stream_name, sizeof dflt_stream_name / sizeof dflt_stream_name[0]);
        break;
    case 8:
        if (cap < 16) { fail(24, 0); return; }
        ss_st(out, 8, n->size);
        ss_st(out + 8, 8, 0);
        break;
    case 9:
        if (cap < 8) { fail(24, 0); return; }
        ss_st(out, 4, node_attrs(n));
        ss_st(out + 4, 4, 0);
        break;
    case 16:
        if (cap < 28) { fail(24, 0); return; }
        ss_st(out, 4, 512);
        ss_st(out + 4, 4, 512);
        ss_st(out + 8, 4, 512);
        ss_st(out + 12, 4, 512);
        ss_st(out + 16, 4, 0);
        ss_st(out + 20, 4, 0);
        ss_st(out + 24, 4, 0);
        break;
    case 17:
        if (cap < 4) { fail(24, 0); return; }
        ss_st(out, 4, 0);
        break;
    case 18:
        if (cap < 24) { fail(24, 0); return; }
        ss_st(out, 8, 0x464C5601u);
        ss_st(out + 8, 8, ss_vfs_file_id(api, n));
        ss_st(out + 16, 8, 0);
        break;
    default:
        fail(SS_ERR_INVALID_PARAMETER, 0);
        return;
    }
    ss_set_last_error(0);
    R[0] = 1;
}

/* kernel32!SetFileTime (MSDN: SetFileTime). hFile rcx, lpCreationTime rdx, lpLastAccessTime r8, lpLastWriteTime
 * r9. A NULL pointer or a FILETIME of 0/0 leaves that time alone (page). A FILETIME of 0xFFFFFFFF/0xFFFFFFFF
 * (suppress later updates) is not implemented and stops. A handle without write-attributes access fails with 5
 * (the page requires FILE_WRITE_ATTRIBUTES; the code is an inference). */
void ss_imp_SetFileTime(void)
{
    static const char api[] = "SetFileTime";
    fh_ent *e = file_arg(api, R[1]);
    uint64_t pt[3] = { R[2], R[8], R[9] };
    uint64_t val[3];
    int i;
    if (!e) {
        fail(6, 0);
        return;
    }
    for (i = 0; i < 3; i++) {
        val[i] = pt[i] ? ss_ld(pt[i], 8) : 0;
        if (val[i] == UINT64_C(0xFFFFFFFFFFFFFFFF)) ss_stop(api, "FILETIME 0xFFFFFFFF/0xFFFFFFFF is not implemented");
    }
    if (!e->wattr) {
        fail(5, 0);
        return;
    }
    if (val[0]) e->node->ct = val[0];
    if (val[1]) e->node->at = val[1];
    if (val[2]) e->node->wt = val[2];
    R[0] = 1;
}

/* ---- directory search ---- */

typedef struct {
    uint32_t attrs;
    uint64_t ct, at, wt, size;
    uint16_t name[MAX_COMPONENT + 1];
    size_t nlen;
} find_item;

typedef struct {
    int used;
    find_item *items;
    size_t n, idx;
} find_ent;

static find_ent *fd;
static size_t fd_n, fd_cap;

static void item_from(find_item *it, const ss_node *n, const uint16_t *name, size_t nl)
{
    it->attrs = node_attrs(n);
    it->ct = n->ct;
    it->at = n->at;
    it->wt = n->wt;
    it->size = n->is_dir ? 0 : n->size;
    memcpy(it->name, name, nl * sizeof *name);
    it->name[nl] = 0;
    it->nlen = nl;
}

static void fill_find_data(uint64_t dst, const find_item *it)
{
    uint8_t *p = (uint8_t *)ss_addr(dst, SS_FIND_DATA_SIZE, 1);
    memset(p, 0, SS_FIND_DATA_SIZE);
    ss_st(dst + 0, 4, it->attrs);
    ss_st(dst + 4, 8, it->ct);
    ss_st(dst + 12, 8, it->at);
    ss_st(dst + 20, 8, it->wt);
    ss_st(dst + 28, 4, it->size >> 32);
    ss_st(dst + 32, 4, (uint32_t)it->size);
    memcpy(p + SS_FIND_DATA_NAME_OFF, it->name, (it->nlen + 1) * sizeof(uint16_t));
}

static int glob(const uint16_t *p, size_t pl, const uint16_t *s, size_t sl)
{
    return ss_rt_wild_match(p, pl, s, sl) != 0;
}

static void item_push(find_item **items, size_t *n, size_t *cap, const ss_node *node, const uint16_t *name, size_t nl)
{
    if (*n == *cap) {
        size_t nc = *cap ? *cap * 2 : 16;
        find_item *ni = realloc(*items, nc * sizeof **items);
        if (!ni) ss_stop("FindFirstFileW", "out of memory");
        *items = ni;
        *cap = nc;
    }
    item_from(&(*items)[(*n)++], node, name, nl);
}

static int is_dot_entry(const find_item *it)
{
    return (it->nlen == 1 && it->name[0] == '.') || (it->nlen == 2 && it->name[0] == '.' && it->name[1] == '.');
}

/* the request names a folder under `Plugin database\Installed\` (the case is folded, / is a separator too) */
static int under_installed(const uint16_t *w, size_t n)
{
    static const char want[] = "\\plugin database\\installed\\";
    size_t m = sizeof want - 1u, i, k;
    for (i = 0; i + m <= n; i++) {
        for (k = 0; k < m; k++) {
            uint16_t c = w[i + k];
            int same = want[k] == '\\' ? is_sep(c) : ss_w_fold(c) == (uint16_t)(unsigned char)want[k];
            if (!same) break;
        }
        if (k == m) return 1;
    }
    return 0;
}

static int cmp_entry(const void *a, const void *b)
{
    const find_item *x = *(const find_item *const *)a;
    const find_item *y = *(const find_item *const *)b;
    return ss_w_icmp(x->name, x->nlen, y->name, y->nlen);
}

/* #1345: the line for a listing (FindFirstFileW with a wildcard): the number of names it returns (. and .. not counted) and the request as the guest wrote it. One line for every listing.
 * #2253: a listing under Plugin database\Installed also writes `enum-dir-entries: <count> "<name>" ...` after it: the names, sorted by ss_w_icmp (the case is folded), so that
 * a name's place in the list is known without the picture. The enumeration order (items, the handle's) is not changed: the sort is of an index array. */
static void note_listing(const uint16_t *path, size_t len, const find_item *items, size_t cnt, size_t count)
{
    char out[6 * MAX_PATH_UNITS + 1];
    const find_item **sorted;
    size_t i, m = 0;
    quoted_units(out, sizeof out, path, len);
    fprintf(stderr, "enum-dir: %zu \"%s\"\n", count, out);
    if (!under_installed(path, len)) return;
    sorted = malloc((cnt + 1u) * sizeof *sorted);
    if (!sorted) ss_stop("FindFirstFileW", "out of memory");
    for (i = 0; i < cnt; i++)
        if (!is_dot_entry(&items[i])) sorted[m++] = &items[i];
    qsort(sorted, m, sizeof *sorted, cmp_entry);
    fprintf(stderr, "enum-dir-entries: %zu", m);
    for (i = 0; i < m; i++) {
        quoted_units(out, sizeof out, sorted[i]->name, sorted[i]->nlen);
        fprintf(stderr, " \"%s\"", out);
    }
    fputc('\n', stderr);
    free(sorted);
}

/* Use the same log format as a real wildcard search, but do not allocate
 * guest find handles or read any of the files. */
static void note_installed_tree(const ss_node *dir)
{
    size_t len, cnt = 0, cap = 0, i;
    uint16_t *path = node_path(dir, &len);
    find_item *items = NULL;
    static const uint16_t suffix[] = { '\\', '*', '.', '*' };
    uint16_t request[MAX_PATH_UNITS];

    if (len + sizeof suffix / sizeof *suffix <= MAX_PATH_UNITS) {
        memcpy(request, path, len * sizeof *path);
        memcpy(request + len, suffix, sizeof suffix);
        for (i = 0; i < dir->nkids; i++) {
            const ss_node *kid = dir->kids[i];
            item_push(&items, &cnt, &cap, kid, kid->name, kid->nlen);
        }
        note_listing(request, len + sizeof suffix / sizeof *suffix, items, cnt, cnt);
    }
    free(items);
    free(path);
    for (i = 0; i < dir->nkids; i++)
        if (dir->kids[i]->is_dir) note_installed_tree(dir->kids[i]);
}

void ss_vfs_note_plugin_database(uint64_t guest_database_root)
{
    static const uint16_t installed[] = { 'I', 'n', 's', 't', 'a', 'l', 'l', 'e', 'd' };
    vpath v;
    ss_node *db, *par;
    if (!parse_path("Plugin database", guest_database_root, 0, &v) &&
        lookup("Plugin database", &v, &db, &par) == 0 && db->is_dir) {
        const ss_node *dir = find_kid(db, installed, sizeof installed / sizeof *installed);
        if (dir && dir->is_dir) note_installed_tree(dir);
    }
    vp_free(&v);
}

/* kernel32!FindFirstFileW (MSDN: FindFirstFileW, WIN32_FIND_DATAW). lpFileName rcx, lpFindFileData rdx.
 * A name without wildcards returns the entry for that file or directory itself. A name whose last component
 * has * or ? lists the matching entries of that directory (order: "." and ".." first, then creation order;
 * the page says the order is not defined). "." and ".." for a non-root directory is NOT on the pages read
 * (it is known Windows behaviour; unverified here). "*.*" is treated as "*" (also not on the pages; inference).
 * Failures return INVALID_HANDLE_VALUE: no match 2 (page), missing directory 3 (inference), a trailing
 * backslash 123 (the page says it always fails; the code is an inference). Short names are empty (the page says
 * 8.3 names may not exist). Wildcards outside the last component, an empty or NULL name stop. */
void ss_imp_FindFirstFileW(void)
{
    static const char api[] = "FindFirstFileW";
    uint64_t pdata = R[2];
    vpath v;
    ss_node *n, *par;
    uint32_t st;
    find_item *items = NULL;
    size_t cnt = 0, cap = 0, i, nk = 0;
    find_ent *fe;

    if (pdata == 0) ss_stop(api, "lpFindFileData is NULL");
    if (parse_path(api, R[1], 1, &v)) {   /* #1382, #1395: ERROR_INVALID_NAME (123), as CreateFileW */
        fail(invalid_name(api, &v), SS_INVALID_HANDLE_VALUE);
        return;
    }
    if (v.trail || v.n == 0) {   /* a name with no component (the volume root, "C:" with no current folder) is not a pattern: ERROR_INVALID_NAME */
        vp_free(&v);
        fail(123, SS_INVALID_HANDLE_VALUE);
        return;
    }
    if (v.wild) {
        vpath d = v;
        const uint16_t *pat = v.p[v.n - 1];
        size_t pl = v.l[v.n - 1];
        static const uint16_t star_dot_star[3] = { '*', '.', '*' };
        static const uint16_t star[1] = { '*' };
        d.n--;
        d.trail = 0;
        st = lookup(api, &d, &n, &par);
        if (st != 0 || !n->is_dir) {
            note_missing(api, 3, &v);
            vp_free(&v);
            fail(3, SS_INVALID_HANDLE_VALUE);
            return;
        }
        if (pl == 3 && !memcmp(pat, star_dot_star, sizeof star_dot_star)) {
            pat = star;
            pl = 1;
        }
        if (n != &root_node) {
            static const uint16_t dot[1] = { '.' }, dotdot[2] = { '.', '.' };
            if (glob(pat, pl, dot, 1)) item_push(&items, &cnt, &cap, n, dot, 1);
            if (glob(pat, pl, dotdot, 2)) item_push(&items, &cnt, &cap, n->parent, dotdot, 2);
        }
        for (i = 0; i < n->nkids; i++)
            if (glob(pat, pl, n->kids[i]->name, n->kids[i]->nlen)) {
                item_push(&items, &cnt, &cap, n->kids[i], n->kids[i]->name, n->kids[i]->nlen);
                nk++;
            }
    } else {
        st = lookup(api, &v, &n, &par);
        if (st == 0) item_push(&items, &cnt, &cap, n, n->name, n->nlen);
    }
    if (v.wild) note_listing(v.own, v.olen, items, cnt, nk);
    if (cnt == 0) {
        free(items);
        note_missing(api, st == 3 ? 3u : 2u, &v);
        vp_free(&v);
        fail(st == 3 ? 3u : 2u, SS_INVALID_HANDLE_VALUE);
        return;
    }
    vp_free(&v);
    if (fd_n == fd_cap) {
        size_t nc = fd_cap ? fd_cap * 2 : 16;
        find_ent *nf = realloc(fd, nc * sizeof *nf);
        if (!nf) ss_stop(api, "out of memory");
        fd = nf;
        fd_cap = nc;
    }
    if (fd_n + 2 >= SS_HANDLE_REGION_SIZE / 4) ss_stop(api, "find handle region exhausted");
    fe = &fd[fd_n++];
    fe->used = 1;
    fe->items = items;
    fe->n = cnt;
    fe->idx = 1;
    fill_find_data(pdata, &items[0]);
    R[0] = SS_VFS_FIND_BASE + 4u * (uint64_t)fd_n;
}

static find_ent *find_get(uint64_t h)
{
    uint64_t off, idx;
    h = hnorm(h);
    if (!in_region(h, SS_VFS_FIND_BASE)) return NULL;
    off = h - SS_VFS_FIND_BASE;
    if (off % 4) return NULL;
    idx = off / 4 - 1;
    if (idx >= fd_n || !fd[idx].used) return NULL;
    return &fd[idx];
}


/* Decision 0238 (load2, PROVISIONAL): kernel32!FindFirstFileExW, HANDLE f(LPCWSTR lpFileName rcx, FINDEX_INFO_LEVELS fInfoLevelId edx, LPVOID lpFindFileData r8, FINDEX_SEARCH_OPS fSearchOp r9d, LPVOID lpSearchFilter [5th],
 * DWORD dwAdditionalFlags [6th]). It stopped by name (ss_vol.c, decision 0078; the statically linked CRT expands a wildcard of a command-line argument with it, and DelZip64's extraction code reaches it; decision 0206 answered the
 * plain cases through an opt-in harness wrap). Learn (FindFirstFileExW): fInfoLevelId FindExInfoStandard (0) "return a WIN32_FIND_DATA structure", FindExInfoBasic (1) the same "without the cAlternateFileName (short name)"; fSearchOp
 * FindExSearchNameMatch (0) "The search for a file that matches a specified file name", FindExSearchLimitToDirectories (1) "this is an advisory flag. If the file system supports directory filtering, the function searches for a file that
 * matches the specified name and is also a directory. If the file system does not support directory filtering, this value is silently ignored" (so every match may be returned); lpSearchFilter "At this time, none of the supported
 * fSearchOp values require extended search information. Therefore, this pointer must be NULL"; dwAdditionalFlags FIND_FIRST_EX_LARGE_FETCH (2) "Uses a larger buffer for directory queries, which can increase performance of the find
 * operation" (a hint). The plain cases are FindFirstFileW (short names are empty there, which both info levels allow). FindExSearchLimitToDevices (2), a filter, FIND_FIRST_EX_CASE_SENSITIVE (1), FIND_FIRST_EX_ON_DISK_ENTRIES_ONLY (4)
 * and a level above 1 change what the search means: they fail with INVALID_HANDLE_VALUE and ERROR_INVALID_PARAMETER (87), which the page allows for a value it does not accept. */
void ss_imp_FindFirstFileExW(void)
{
    uint32_t level = (uint32_t)R[2], op = (uint32_t)R[9], flags = (uint32_t)ss_arg(6);

    /* The values the page does not accept, or that change the search (not modelled): INVALID_HANDLE_VALUE with ERROR_INVALID_PARAMETER (87). */
    if (level > 1 || op > 1 || ss_arg(5) != 0 || (flags & ~2u)) {
        fail(SS_ERR_INVALID_PARAMETER, SS_INVALID_HANDLE_VALUE);
        return;
    }
    R[2] = R[8];   /* FindFirstFileW(lpFileName rcx, lpFindFileData rdx) */
    ss_imp_FindFirstFileW();
}

/* kernel32!FindNextFileW (MSDN: FindNextFileW). hFindFile rcx, lpFindFileData rdx. After the last entry it
 * fails with ERROR_NO_MORE_FILES (18, page). A closed, invalid or file handle fails with 6 (inference). */
void ss_imp_FindNextFileW(void)
{
    static const char api[] = "FindNextFileW";
    int k = h_kind(R[1]);
    find_ent *fe;
    if (k == 0) ss_stop(api, "handle was not issued by the virtual file system");
    if (R[2] == 0) ss_stop(api, "lpFindFileData is NULL");
    fe = k == 2 ? find_get(R[1]) : NULL;
    if (!fe) {
        fail(6, 0);
        return;
    }
    if (fe->idx >= fe->n) {
        fail(18, 0);
        return;
    }
    fill_find_data(R[2], &fe->items[fe->idx++]);
    R[0] = 1;
}

/* kernel32!FindClose (MSDN: FindClose). A closed, invalid or file handle fails with 0 and 6 (inference). */
void ss_imp_FindClose(void)
{
    static const char api[] = "FindClose";
    int k = h_kind(R[1]);
    find_ent *fe;
    if (k == 0) ss_stop(api, "handle was not issued by the virtual file system");
    fe = k == 2 ? find_get(R[1]) : NULL;
    if (!fe) {
        fail(6, 0);
        return;
    }
    free(fe->items);
    fe->items = NULL;
    fe->used = 0;
    R[0] = 1;
}

/* ---- attributes ---- */

/* Decision 0126 (wall 87): 1 when the path (a guest wide string) names a file or directory of the virtual file system, 0 when it does not. For shell32!ILCreateFromPathW (ss_ole.c, weak reference). */
int ss_vfs_path_exists(const char *api, uint64_t guest_path)
{
    vpath v;
    ss_node *n, *par;
    uint32_t st;

    if (parse_path(api, guest_path, 0, &v)) {
        invalid_name(api, &v);
        return 0;
    }
    st = lookup(api, &v, &n, &par);
    if (st) note_missing(api, st, &v);
    vp_free(&v);
    return st == 0;
}

/* kernel32!GetFileAttributesW (MSDN: GetFileAttributesW). lpFileName rcx. Returns the attributes (the root
 * directory has FILE_ATTRIBUTE_DIRECTORY only: the page does not say what a real root has). Failure returns
 * INVALID_FILE_ATTRIBUTES with 2 or 3 (inference for the choice between them).
 * The empty name "" (decision 0123 item 1, provisional): INVALID_FILE_ATTRIBUTES with last error 3 (ERROR_PATH_NOT_FOUND). A CHOICE WITHOUT A
 * SOURCE: neither GetFileAttributesW nor Naming Files, Paths, and Namespaces says what an empty name gives (the PM remembers 3; UNVERIFIED).
 * Withdrawn when a measurement on a real Windows gives another answer. Only this API answers it: the other path APIs keep stopping on "". */
static void get_file_attributes_w(void)
{
    static const char api[] = "GetFileAttributesW";
    vpath v;
    ss_node *n, *par;
    uint32_t st;
    if (R[1] != 0 && ss_ld(R[1], 2) == 0) {
        ss_vfs_note_missing(api, 3, NULL, 0);
        fail(3, SS_INVALID_FILE_ATTRIBUTES);
        return;
    }
    if (parse_path(api, R[1], 0, &v)) {   /* #1382, #1395: ERROR_INVALID_NAME (123) */
        fail(invalid_name(api, &v), SS_INVALID_FILE_ATTRIBUTES);
        return;
    }
    st = lookup(api, &v, &n, &par);
    if (st) note_missing(api, st, &v);
    if (!st) attr_trace(n, node_attrs(n));
    vp_free(&v);
    if (st) {
        fail(st, SS_INVALID_FILE_ATTRIBUTES);
        return;
    }
    R[0] = node_attrs(n);
}

/* Issue #3114: the last ATTR_TRACE_N results of GetFileAttributesW, for the stop line of ExitProcess (ss_vfs_attr_trace_text). */
#define ATTR_TRACE_N 4
#define ATTR_TRACE_PATH 260
typedef struct {
    char path[ATTR_TRACE_PATH];
    uint32_t ret;
    uint32_t err;
} attr_trace_rec;
static attr_trace_rec attr_recs[ATTR_TRACE_N];
static unsigned attr_recs_n, attr_recs_next;

void ss_imp_GetFileAttributesW(void)
{
    attr_trace_rec *r;
    uint64_t guest = R[1];
    size_t k;

    get_file_attributes_w();
    r = &attr_recs[attr_recs_next];
    attr_recs_next = (attr_recs_next + 1) % ATTR_TRACE_N;
    if (attr_recs_n < ATTR_TRACE_N) attr_recs_n++;
    if (guest == 0) {
        snprintf(r->path, sizeof r->path, "(NULL)");
    } else {
        for (k = 0; k + 1 < sizeof r->path; k++) {
            uint16_t c = (uint16_t)ss_ld(guest + 2 * k, 2);
            if (c == 0) break;
            r->path[k] = c >= 0x20 && c < 0x7f ? (char)c : '?';
        }
        r->path[k] = 0;
    }
    r->ret = (uint32_t)R[0];
    r->err = ss_get_last_error ? ss_get_last_error() : 0;
}

/* Appends the records, oldest first, to the NUL-terminated string out (cap bytes). */
void ss_vfs_attr_trace_text(char *out, size_t cap)
{
    unsigned i;

    for (i = 0; i < attr_recs_n; i++) {
        const attr_trace_rec *r = &attr_recs[(attr_recs_next + ATTR_TRACE_N - attr_recs_n + i) % ATTR_TRACE_N];
        size_t len = strlen(out);

        if (len + 1 >= cap) return;
        snprintf(out + len, cap - len, "; GetFileAttributesW(\"%s\") returned 0x%x, GetLastError %u", r->path, (unsigned)r->ret, (unsigned)r->err);
    }
}

/* Decision 0183 (wrp1, PROVISIONAL): see ss_vfs.h. */
int ss_vfs_guest_is_file(const char *api, uint64_t guest)
{
    vpath v;
    ss_node *n, *par;
    uint32_t st;
    if (parse_path(api, guest, 0, &v)) {
        invalid_name(api, &v);
        return 0;
    }
    st = lookup(api, &v, &n, &par);
    vp_free(&v);
    return st == 0 && n && !n->is_dir;
}

/* kernel32!GetFileAttributesExW (MSDN: GetFileAttributesExW, WIN32_FILE_ATTRIBUTE_DATA). lpFileName rcx,
 * fInfoLevelId edx (only GetFileExInfoStandard = 0), lpFileInformation r8. Failure returns 0 with 2 or 3. */
void ss_imp_GetFileAttributesExW(void)
{
    static const char api[] = "GetFileAttributesExW";
    vpath v;
    ss_node *n, *par;
    uint32_t st;
    uint64_t out = R[8];
    if ((uint32_t)R[2] != 0) ss_stop(api, "fInfoLevelId is not GetFileExInfoStandard");
    if (out == 0) ss_stop(api, "lpFileInformation is NULL");
    /* Decision 0126 (PROVISIONAL), wall 70 (S-empty-attrs-ex, the choice of GetFileAttributesW of decision 0123 item 1 applied to the Ex form): the empty name "" fails with 0 and last error 3 (ERROR_PATH_NOT_FOUND); the
     * page of GetFileAttributesExW does not say what an empty name gives. The structure is left as it is. */
    if (R[1] != 0 && ss_ld(R[1], 2) == 0) {
        ss_vfs_note_missing(api, 3, NULL, 0);
        fail(3, 0);
        return;
    }
    if (parse_path(api, R[1], 0, &v)) {   /* #1382, #1395: ERROR_INVALID_NAME (123) */
        fail(invalid_name(api, &v), 0);
        return;
    }
    st = lookup(api, &v, &n, &par);
    if (st) note_missing(api, st, &v);
    vp_free(&v);
    if (st) {
        fail(st, 0);
        return;
    }
    ss_st(out + 0, 4, node_attrs(n));
    ss_st(out + 4, 8, n->ct);
    ss_st(out + 12, 8, n->at);
    ss_st(out + 20, 8, n->wt);
    ss_st(out + 28, 4, n->is_dir ? 0 : n->size >> 32);
    ss_st(out + 32, 4, n->is_dir ? 0 : (uint32_t)n->size);
    R[0] = 1;
}

/* kernel32!SetFileAttributesW (MSDN: SetFileAttributesW). lpFileName rcx, dwFileAttributes edx. Only the values
 * the page lists as supported are accepted (anything else, including FILE_ATTRIBUTE_DIRECTORY, stops). NORMAL
 * alone clears the settable bits. READONLY is not honored on directories (page). The root cannot be changed
 * (stops). Missing path: 0 with 2 or 3. A value the page does not list (FILE_ATTRIBUTE_DIRECTORY included): 0 with 87
 * (ERROR_INVALID_PARAMETER). */
void ss_imp_SetFileAttributesW(void)
{
    static const char api[] = "SetFileAttributesW";
    uint32_t a = (uint32_t)R[2];
    vpath v;
    ss_node *n, *par;
    uint32_t st;
    if (a & ~(ATTR_SETTABLE | ATTR_NORMAL)) {
        fail(SS_ERR_INVALID_PARAMETER, 0);
        return;
    }
    if (parse_path(api, R[1], 0, &v)) {
        fail(invalid_name(api, &v), 0);
        return;
    }
    st = lookup(api, &v, &n, &par);
    if (st) note_missing(api, st, &v);
    vp_free(&v);
    if (st) {
        fail(st, 0);
        return;
    }
    if (n == &root_node) {   /* the volume root has no attributes of its own (as RemoveDirectoryW): ERROR_ACCESS_DENIED */
        fail(5, 0);
        return;
    }
    n->bits = a & ATTR_SETTABLE;
    if (n->is_dir) n->bits &= ~ATTR_READONLY;
    R[0] = 1;
}

/* kernel32!AreFileApisANSI(): BOOL. Learn: TRUE if the file I/O functions use the ANSI character set, FALSE for OEM. A process starts with ANSI, and nothing here
 * calls SetFileApisToOEM (the only way to change it), so the answer is TRUE. */
void ss_imp_AreFileApisANSI(void) { R[0] = 1; }

/* ---- directories, delete, copy, move ---- */

/* kernel32!CreateDirectoryW (MSDN: CreateDirectoryW). lpPathName rcx, lpSecurityAttributes rdx (non-NULL
 * stops: there is no security). An existing directory (or file) fails with ERROR_ALREADY_EXISTS (183); a
 * missing intermediate directory with ERROR_PATH_NOT_FOUND (3); both from the page. */
void ss_imp_CreateDirectoryW(void)
{
    static const char api[] = "CreateDirectoryW";
    vpath v;
    ss_node *n, *par;
    uint32_t st;
    if (R[2] != 0) ss_stop(api, "lpSecurityAttributes is not NULL (not implemented)");
    if (parse_path(api, R[1], 0, &v)) {
        fail(invalid_name(api, &v), 0);
        return;
    }
    st = lookup(api, &v, &n, &par);
    if (st == 0) {
        vp_free(&v);
        fail(183, 0);
        return;
    }
    if (st == 3) {
        note_missing(api, 3, &v);
        vp_free(&v);
        fail(3, 0);
        return;
    }
    kept_dir(node_new(par, v.p[v.n - 1], v.l[v.n - 1], 1, 0));
    vp_free(&v);
    R[0] = 1;
}

/* kernel32!RemoveDirectoryW (MSDN: RemoveDirectoryW). lpPathName rcx. Only an empty directory is removed
 * (page). Not empty: 145 (ERROR_DIR_NOT_EMPTY, an inference: the page names no code); a file: 267
 * (ERROR_DIRECTORY, inference); the root: 5; the current directory: 32 (the SetCurrentDirectory page says the
 * current directory is locked; the code is an inference). Missing: 2 or 3. */
void ss_imp_RemoveDirectoryW(void)
{
    static const char api[] = "RemoveDirectoryW";
    vpath v;
    ss_node *n, *par;
    uint32_t st;
    if (parse_path(api, R[1], 0, &v)) {
        fail(invalid_name(api, &v), 0);
        return;
    }
    st = lookup(api, &v, &n, &par);
    if (st) note_missing(api, st, &v);
    vp_free(&v);
    if (st) {
        fail(st, 0);
        return;
    }
    if (n == &root_node) {
        fail(5, 0);
        return;
    }
    if (!n->is_dir) {
        fail(267, 0);
        return;
    }
    if (n->nkids) {
        fail(145, 0);
        return;
    }
    if (n == cwd_node) {
        fail(32, 0);
        return;
    }
    kept_gone(n);
    node_free(n);
    R[0] = 1;
}

/* kernel32!DeleteFileW (MSDN: DeleteFileW). lpFileName rcx. Missing: 2 (3 for a missing directory); read-only:
 * 5 (both page). A file with another handle that did not allow FILE_SHARE_DELETE: 32 (page). A file whose
 * handles all allow it is marked and removed when the last handle closes (page); later opens fail with 5
 * (page). A directory: 5 (inference; the page sends the reader to RemoveDirectory). */
void ss_imp_DeleteFileW(void)
{
    static const char api[] = "DeleteFileW";
    vpath v;
    ss_node *n, *par;
    uint32_t st;
    if (parse_path(api, R[1], 0, &v)) {
        fail(invalid_name(api, &v), 0);
        return;
    }
    st = lookup(api, &v, &n, &par);
    if (st) note_missing(api, st, &v);
    vp_free(&v);
    if (st) {
        fail(st, 0);
        return;
    }
    if (n->is_dir || n->pending || (n->bits & ATTR_READONLY)) {
        fail(5, 0);
        return;
    }
    if (share_conflict(n, 0, 0, 1, 7)) {
        fail(32, 0);
        return;
    }
    if (n->host) {
        if (!n->opens && !host_remove_node(n)) {
            fail(5, 0);
            return;
        }
    } else kept_gone(n);
    if (n->opens) n->pending = 1;
    else node_free(n);
    R[0] = 1;
}

/* kernel32!CopyFileW (MSDN: CopyFileW). lpExistingFileName rcx, lpNewFileName rdx, bFailIfExists r8d. Missing
 * source: 2 (page; 3 for a missing directory). The destination existing with bFailIfExists: 0 with 80
 * (inference; the page gives no code). Destination hidden or read-only: 5 (page). Attributes are copied (page).
 * Directories (source or destination, the volume root included) fail with 5; a file's name with a trailing
 * separator (the source's, or the destination's new or existing one): 123. Sharing: the source is opened for read
 * allowing read and write, the destination for write allowing nothing; a conflict returns 32 (the share modes are
 * an inference). The copy keeps the source's last-write time (not on the page). A lazy file over the resident
 * limit copied under the user's profile: 112 (Issue #3043). */
void ss_imp_CopyFileW(void)
{
    static const char api[] = "CopyFileW";
    vpath s, d;
    ss_node *sn, *sp, *dn, *dp;
    uint32_t sst, dst;
    uint32_t fail_if = (uint32_t)R[8];
    uint64_t old_size = 0, old_fail_lo = 0, old_fail_hi = 0, attempted = 0;
    int old_failed = 0, old_trunc = 0, old_dirty = 0, cut_attempted = 0, cut_done = 0, dn_closed = 0, staging = 0;
    int s_trail, d_trail;

    if (parse_path(api, R[1], 0, &s)) {
        fail(invalid_name(api, &s), 0);
        return;
    }
    if (parse_path(api, R[2], 0, &d)) {
        vp_free(&s);
        fail(invalid_name(api, &d), 0);
        return;
    }
    s_trail = s.trail;
    d_trail = d.trail;
    s.trail = 0;   /* lookup stops on a trailing separator after a file: the flag is judged here */
    d.trail = 0;
    sst = lookup(api, &s, &sn, &sp);
    if (sst) {
        note_missing(api, sst, &s);
        vp_free(&s);
        vp_free(&d);
        fail(sst, 0);
        return;
    }
    if (sn->is_dir) {   /* a directory is not copied (the volume root too): ERROR_ACCESS_DENIED */
        vp_free(&s);
        vp_free(&d);
        fail(5, 0);
        return;
    }
    if (s_trail) {   /* a source file named with a trailing separator: ERROR_INVALID_NAME */
        vp_free(&s);
        vp_free(&d);
        fail(123, 0);
        return;
    }
    dst = lookup(api, &d, &dn, &dp);
    if (dst == 3) {
        note_missing(api, 3, &d);
        vp_free(&s);
        vp_free(&d);
        fail(3, 0);
        return;
    }
    if (dst == 0 && dn->is_dir) {   /* the destination is a directory (the volume root too): ERROR_ACCESS_DENIED */
        vp_free(&s);
        vp_free(&d);
        fail(5, 0);
        return;
    }
    if (d_trail) {   /* a destination file (new or existing) with a trailing separator: ERROR_INVALID_NAME, nothing is touched */
        vp_free(&s);
        vp_free(&d);
        fail(123, 0);
        return;
    }
    if (dst == 0) {
        if (fail_if) {
            vp_free(&s);
            vp_free(&d);
            fail(80, 0);
            return;
        }
        if (dn == sn || dn->pending) {
            vp_free(&s);
            vp_free(&d);
            fail(dn == sn ? 32u : 5u, 0);
            return;
        }
        if (dn->bits & (ATTR_HIDDEN | ATTR_READONLY)) {
            vp_free(&s);
            vp_free(&d);
            fail(5, 0);
            return;
        }
        if (share_conflict(dn, 0, 1, 0, 0)) {
            vp_free(&s);
            vp_free(&d);
            fail(32, 0);
            return;
        }
    }
    if (share_conflict(sn, 1, 0, 0, 3)) {
        vp_free(&s);
        vp_free(&d);
        fail(32, 0);
        return;
    }
    if (dst == 2) {
        dn = node_new(dp, d.p[d.n - 1], d.l[d.n - 1], 0, sn->bits);
        if (!host_create_node(dn)) { node_free(dn); goto copy_failed; }
    }
    if (!dn->host && sn->host && sn->size > MAX_RESIDENT_BYTES) goto copy_cleanup;
    if (!dn->host && lazy_over_limit(sn) && under_profile_node(dn)) {   /* a resident user's file: its record cannot hold the source's bytes (kept_file) */
        if (dst == 2) node_free(dn);
        vp_free(&s);
        vp_free(&d);
        fail(112, 0);
        return;
    }
    old_size = dn->size;
    old_failed = dn->host_failed;
    old_fail_lo = dn->fail_lo;
    old_fail_hi = dn->fail_hi;
    old_trunc = dn->trunc;
    old_dirty = dn->dirty;
    /* a resident destination fed from a streamed source is copied into a block of its own: its old bytes stay until the copy is whole (swapped in below) */
    staging = !dn->host && sn->host;
    if (!staging && !node_truncate_open(dn)) goto copy_cleanup;   /* a streamed destination keeps its old host bytes until the copy has been written (host_cut_old below) */
    if (sn->host || dn->host) {
        enum { chunk = 64 * 1024 };
        uint8_t *buf = malloc(chunk);
        uint8_t *stage = NULL;
        uint64_t off;
        if (!buf) goto copy_cleanup;
        if (staging) {
            stage = malloc(sn->size ? (size_t)sn->size : 1u);
            if (!stage) {
                free(buf);
                goto copy_cleanup;
            }
        }
        for (off = 0; off < sn->size;) {
            size_t len = (size_t)(sn->size - off > chunk ? chunk : sn->size - off);
            if (sn->host) {
                if (!host_fetch(sn, off, buf, len)) break;
            } else if (sn->lazy) {
                if (!lazy_fetch(api, sn, off, buf, len)) break;
            } else memcpy(buf, sn->data + off, len);
            if (dn->host) {
                attempted = off + len;   /* the host can change some bytes and then return failure */
                /* the destination was truncated above (node_truncate_open): its first chunk starts the stage empty, the rest continue it */
                if (!host_io.write(host_ctx, dn->host - 1u, off, buf, len, off == 0)) break;
            } else memcpy(stage + off, buf, len);
            off += len;
        }
        free(buf);
        if (dn->host) dn->size = off;
        if (off != sn->size) {
            free(stage);
            goto copy_cleanup;
        }
        if (stage) {
            free(dn->data);
            dn->data = stage;
            dn->cap = sn->size ? sn->size : 1u;
            dn->lazy = 0;
            dn->lazy_off = 0;
        }
        if (dn->host) {
            cut_attempted = 1;
            if (!host_cut_old(dn)) goto copy_cleanup;
            cut_done = 1;
        }
        if (dn->host && host_io.flush && !host_io.flush(host_ctx, dn->host - 1u)) goto copy_cleanup;
        if (dn->host && host_io.close) {
            dn_closed = 1;   /* the destination is closed once, whatever the result */
            if (!host_io.close(host_ctx, dn->host - 1u, 1)) goto copy_cleanup;
        }
        if (dn->host) dn->dirty = 0;   /* committed by the close above: a later close of the destination publishes nothing */
        /* the copy is committed here: a failing close of the source (read only in this copy) is not a failure of the destination and does not undo it */
        if (sn->host && !sn->opens && host_io.close) (void)host_io.close(host_ctx, sn->host - 1u, 0);
    } else if (sn->lazy) {   /* the copy of a lazy file reads the same bytes of the same stream: nothing is fetched or copied now */
        dn->lazy = sn->lazy;
        dn->lazy_off = sn->lazy_off;
    } else if (sn->size) {
        node_reserve(api, dn, sn->size);
        memcpy(dn->data, sn->data, (size_t)sn->size);
    }
    dn->size = sn->size;
    dn->bits = sn->bits;
    dn->wt = sn->wt;
    dn->at = tick();
    if (!dn->host) {   /* a resident destination is recorded now; a streamed one was committed above */
        dn->dirty = 1;
        kept_file(api, dn);
    }
    vp_free(&s);
    vp_free(&d);
    R[0] = 1;
    return;

copy_cleanup:
    if (dn->host) {
        if (!cut_done && dn->size < old_size) dn->size = old_size;
        if (!attempted && !cut_attempted) {   /* no destination I/O was attempted */
            dn->trunc = old_trunc;
            dn->dirty = old_dirty;
            dn->host_failed = old_failed;
            dn->fail_lo = old_fail_lo;
            dn->fail_hi = old_fail_hi;
        } else {
            host_fail_whole(dn);
            if (attempted > dn->size) host_fail(dn, 0, attempted);
        }
    }
    if (dn->host && !dn_closed && host_io.close) (void)host_io.close(host_ctx, dn->host - 1u, 0);
    if (sn->host && !sn->opens && host_io.close) (void)host_io.close(host_ctx, sn->host - 1u, 0);
    if (dst == 2 && (!dn->host || host_remove_node(dn))) node_free(dn);
copy_failed:
    vp_free(&s);
    vp_free(&d);
    fail(29, 0);
}

/* kernel32!MoveFileW (MSDN: MoveFileW). lpExistingFileName rcx, lpNewFileName rdx. Files and directories (with
 * their children) move inside the one volume. The new name must not exist (page): 0 with 183 (the code is an
 * inference). Missing source: 2 or 3; missing destination directory: 3. A file or tree with open handles, or the
 * current directory or one of its parents: 32 (the CreateFile page says delete access covers rename; the code is
 * an inference). Moving a directory into itself stops; moving the root fails with 5. A lazy file over the resident limit (or a
 * tree with one) moved under the user's profile: 112 (Issue #3043). A move renames the node and does not stream the bytes, so this
 * answer holds whether or not a host store is attached; CopyFileW streams such a file into a host-backed destination (a choice). */
void ss_imp_MoveFileW(void)
{
    static const char api[] = "MoveFileW";
    vpath s, d;
    ss_node *sn, *sp, *dn, *dp;
    uint32_t sst, dst;

    if (parse_path(api, R[1], 0, &s)) {
        fail(invalid_name(api, &s), 0);
        return;
    }
    if (parse_path(api, R[2], 0, &d)) {
        vp_free(&s);
        fail(invalid_name(api, &d), 0);
        return;
    }
    sst = lookup(api, &s, &sn, &sp);
    if (sst) {
        note_missing(api, sst, &s);
        vp_free(&s);
        vp_free(&d);
        fail(sst, 0);
        return;
    }
    if (sn == &root_node) {   /* the volume root cannot be moved: ERROR_ACCESS_DENIED */
        vp_free(&s);
        vp_free(&d);
        fail(5, 0);
        return;
    }
    if (d.n == 0) {
        vp_free(&s);
        vp_free(&d);
        fail(183, 0);
        return;
    }
    if (d.trail && !sn->is_dir) ss_stop(api, "a trailing separator on a file's new name is not defined");
    dst = lookup(api, &d, &dn, &dp);
    if (dst == 3) {
        note_missing(api, 3, &d);
        vp_free(&s);
        vp_free(&d);
        fail(3, 0);
        return;
    }
    if (dst == 0) {
        vp_free(&s);
        vp_free(&d);
        fail(183, 0);
        return;
    }
    if (is_ancestor_or_self(sn, dp)) ss_stop(api, "moving a directory into itself");
    if (sn->pending) {
        vp_free(&s);
        vp_free(&d);
        fail(5, 0);
        return;
    }
    if (tree_has_open(sn) || is_ancestor_or_self(sn, cwd_node)) {
        vp_free(&s);
        vp_free(&d);
        fail(32, 0);
        return;
    }
    if (tree_has_lazy_over_limit(sn)) {
        ss_node temp = { .parent = dp, .name = (uint16_t *)d.p[d.n - 1], .nlen = d.l[d.n - 1] };
        if (under_profile_node(&temp)) {   /* kept_tree would record the file under the profile, which cannot hold its bytes */
            vp_free(&s);
            vp_free(&d);
            fail(112, 0);
            return;
        }
    }
    if (tree_has_host(sn)) {
        size_t len;
        uint16_t *path;
        int ok;
        /* Compute the canonical destination using the existing parent spelling. */
        ss_node temp = { .parent = dp, .name = (uint16_t *)d.p[d.n - 1], .nlen = d.l[d.n - 1] };
        path = node_path(&temp, &len);
        if (sn->host) ok = host_io.move && host_io.move(host_ctx, sn->host - 1u, path, len);
        else {
            size_t old_len;
            uint16_t *old = node_path(sn, &old_len);
            ok = host_io.move_tree && host_io.move_tree(host_ctx, old, old_len, path, len);
            free(old);
        }
        free(path);
        if (!ok) {
            vp_free(&s);
            vp_free(&d);
            fail(29, 0);
            return;
        }
        /* The host moved the whole tree, including any persisted resident files.
         * Do not enqueue deletions at a name that can now be reused. */
    } else kept_gone(sn);
    detach(sn);
    set_name(sn, d.p[d.n - 1], d.l[d.n - 1]);
    attach(dp, sn);
    kept_tree(api, sn);
    vp_free(&s);
    vp_free(&d);
    R[0] = 1;
}

/* ---- paths of the process ---- */

/* Writes `len` units of s plus a NUL to the guest, or reports the required size. Returns the value for R[0]. */
static uint32_t fit(const char *api, const uint16_t *s, size_t len, uint32_t nbuf, uint64_t buf)
{
    if (nbuf > len) {
        if (buf == 0) ss_stop(api, "lpBuffer is NULL but nSize leaves room for the string");
        ss_w_write(buf, s, len + 1);
        return (uint32_t)len;
    }
    return (uint32_t)(len + 1);
}

/* shlwapi!PathCanonicalizeW (Issue #1501, Phase B: the Plugin Manager's start calls it). BOOL f(LPWSTR pszBuf rcx, LPCWSTR pszPath rdx). Learn (PathCanonicalizeW): the function "removes navigation
 * elements such as "." and ".." to produce a direct, well-formed path"; ".." removes the segment before it, "." skips the segment that follows it, "The root segment of the path cannot be removed", and more ".."
 * than segments gives the root alone (examples: "A:\name_1\.\name_2\..\name_3" gives "A:\name_1\name_3"; "C:\.." gives "C:\"). The return value is TRUE when a result is computed. A buffer of MAX_PATH units is
 * the page's rule; the input is at most MAX_PATH - 1 units (the page's "maximum length MAX_PATH"; a longer one stops by ss_w_read_alloc). The root is "X:\" or "\" (a backslash alone). The kept
 * trailing backslash of a path that ends with a segment and a backslash is a READING (the page's examples have none). A "/" is read as "\" (the volume's separator), the verbatim prefix
 * "\\?\" is dropped, a drive-relative path ("X:name") keeps its "X:" and is normalized as relative (S-canon-drive-relative, a reading), and a UNC path ("\\server") fails with FALSE and
 * ERROR_BAD_NETPATH (53), the network being outside the volume (S-canon-unc, a choice). An empty path gives an empty result with TRUE (a reading: nothing to remove). */
void ss_imp_PathCanonicalizeW(void)
{
    static const char api[] = "PathCanonicalizeW";
    uint64_t dst = R[1], src = R[2];
    uint16_t *s, *o;
    size_t n, root, p, q, olen = 0, nseg = 0, k;
    size_t *pos;
    int unc;

    if (dst == 0) ss_stop(api, "pszBuf is NULL: the page does not define it");
    if (src == 0) ss_stop(api, "pszPath is NULL: the page does not define it");
    s = ss_w_read_alloc(api, src, MAX_PATH_UNITS, &n);
    for (k = 0; k < n; k++)
        if (s[k] == '/') s[k] = '\\';
    /* The verbatim prefix "\\?\" is dropped (the path after it is read as the same path); the other prefixes of the page are not modelled.
     * "\\?\UNC\" is a UNC path too: the part after the prefix starts with "UNC\" (case-folded) and fails as the UNC branch below. */
    unc = 0;
    if (n >= 4 && s[0] == '\\' && s[1] == '\\' && s[2] == '?' && s[3] == '\\') {
        unc = n >= 8 && (s[4] | 0x20) == 'u' && (s[5] | 0x20) == 'n' && (s[6] | 0x20) == 'c' && s[7] == '\\';
        memmove(s, s + 4, (n - 4) * sizeof *s);
        n -= 4;
    }
    root = 0;
    if (n >= 3 && ((s[0] | 0x20) >= 'a' && (s[0] | 0x20) <= 'z') && s[1] == ':' && s[2] == '\\') root = 3;
    else if (unc || (n >= 2 && s[0] == '\\' && s[1] == '\\')) {
        /* A UNC path: the network is not part of the virtual volume (ERROR_BAD_NETPATH, 53: the page's error for an unreachable network path). */
        free(s);
        ss_set_last_error(53);
        R[0] = 0;
        return;
    }
    else if (n >= 2 && ((s[0] | 0x20) >= 'a' && (s[0] | 0x20) <= 'z') && s[1] == ':') root = 2;   /* a drive-relative path: "X:" then the segments */
    else if (n >= 1 && s[0] == '\\') root = 1;
    o = malloc((n + 2) * sizeof *o);
    pos = malloc((n + 2) * sizeof *pos);
    if (!o || !pos) ss_stop(api, "out of memory");
    for (k = 0; k < root; k++) o[olen++] = s[k];
    for (p = root; p < n;) {
        if (s[p] == '\\') {
            p++;
            continue;
        }
        for (q = p; q < n && s[q] != '\\'; q++) {}
        if (q - p == 1 && s[p] == '.') {
            /* "." : the segment is skipped */
        } else if (q - p == 2 && s[p] == '.' && s[p + 1] == '.') {
            if (nseg > 0) olen = pos[--nseg];
        } else {
            pos[nseg++] = olen;
            if (nseg > 1 && o[olen - 1] != '\\') o[olen++] = '\\';
            for (k = p; k < q; k++) o[olen++] = s[k];
        }
        p = q;
    }
    if (n > 0 && s[n - 1] == '\\' && nseg > 0 && o[olen - 1] != '\\') o[olen++] = '\\';
    o[olen] = 0;
    ss_w_write(dst, o, olen + 1);
    R[0] = 1;
    free(o);
    free(pos);
    free(s);
}

/* shlwapi!PathRelativePathToW: BOOL f(LPWSTR pszPath rcx, LPCWSTR pszFrom rdx, DWORD dwAttrFrom r8d, LPCWSTR pszTo r9, DWORD dwAttrTo [5]).
 * Computes a relative path from pszFrom to pszTo (case-insensitive ASCII drive/component comparison). */
void ss_imp_PathRelativePathToW(void)
{
    static const char api[] = "PathRelativePathToW";
    uint64_t dst = R[1], pfrom = R[2], pto = R[9];
    uint32_t afrom = (uint32_t)R[8];
    uint16_t *sf, *st, out[MAX_PATH_UNITS];
    size_t nf, nt, lf_comp[64], lf_len[64], lt_comp[64], lt_len[64];
    size_t cf = 0, ct = 0, common = 0, i, j, olen = 0;
    const uint32_t FILE_ATTR_DIR = 0x10u;

    if (!dst || !pfrom || !pto) {
        R[0] = 0;
        return;
    }
    sf = ss_w_read_alloc(api, pfrom, MAX_PATH_UNITS, &nf);
    st = ss_w_read_alloc(api, pto, MAX_PATH_UNITS, &nt);
    /* Require matching drive prefix "X:\" */
    if (nf < 3 || nt < 3 || sf[1] != ':' || st[1] != ':' || ss_w_fold(sf[0]) != ss_w_fold(st[0])) {
        free(sf);
        free(st);
        R[0] = 0;
        return;
    }
    for (i = 2; i < nf && cf < 64;) {
        while (i < nf && (sf[i] == '\\' || sf[i] == '/')) i++;
        if (i >= nf) break;
        j = i;
        while (j < nf && sf[j] != '\\' && sf[j] != '/') j++;
        lf_comp[cf] = i;
        lf_len[cf] = j - i;
        cf++;
        i = j;
    }
    if (!(afrom & FILE_ATTR_DIR) && cf > 0) cf--; /* strip filename from pszFrom */
    for (i = 2; i < nt && ct < 64;) {
        while (i < nt && (st[i] == '\\' || st[i] == '/')) i++;
        if (i >= nt) break;
        j = i;
        while (j < nt && st[j] != '\\' && st[j] != '/') j++;
        lt_comp[ct] = i;
        lt_len[ct] = j - i;
        ct++;
        i = j;
    }
    while (common < cf && common < ct) {
        if (lf_len[common] != lt_len[common]) break;
        for (j = 0; j < lf_len[common]; j++)
            if (ss_w_fold(sf[lf_comp[common] + j]) != ss_w_fold(st[lt_comp[common] + j])) break;
        if (j < lf_len[common]) break;
        common++;
    }
    if (common == cf) {
        if (olen + 1 < MAX_PATH_UNITS) out[olen++] = '.';
    } else {
        for (i = common; i < cf; i++) {
            if (olen > 0 && olen + 1 < MAX_PATH_UNITS) out[olen++] = '\\';
            if (olen + 2 < MAX_PATH_UNITS) {
                out[olen++] = '.';
                out[olen++] = '.';
            }
        }
    }
    for (i = common; i < ct; i++) {
        if (olen > 0 && olen + 1 < MAX_PATH_UNITS) out[olen++] = '\\';
        for (j = 0; j < lt_len[i] && olen + 1 < MAX_PATH_UNITS; j++) out[olen++] = st[lt_comp[i] + j];
    }
    out[olen] = 0;
    ss_w_write(dst, out, olen + 1);
    free(sf);
    free(st);
    R[0] = 1;
}

/* shell32!SHGetFileInfoW: DWORD_PTR f(LPCWSTR pszPath rcx, DWORD dwFileAttributes edx, SHFILEINFOW *psfi r8, UINT cbFileInfo r9d, UINT uFlags [5]).
 * Populates SHFILEINFOW (hIcon=0, iIcon=0, dwAttributes, szDisplayName, szTypeName) from VFS / attributes without failing. */
void ss_imp_SHGetFileInfoW(void)
{
    static const char api[] = "SHGetFileInfoW";
    uint64_t ppath = R[1], psfi = R[8];
    uint32_t fattrs = (uint32_t)R[2], cb = (uint32_t)R[9], uflags = (uint32_t)ss_arg(5);
    uint32_t k, attr_out = 0;
    uint16_t *w = NULL;
    size_t wlen = 0, base = 0;

    if (psfi != 0 && cb > 0) {
        uint32_t z = cb < 1024u ? cb : 1024u;
        for (k = 0; k < z; k++) ss_st(psfi + k, 1, 0);
    }
    if (uflags & 0x2000u) { /* SHGFI_EXETYPE */
        R[0] = 0;
        return;
    }
    if (uflags & 0x0008u) { /* SHGFI_PIDL: PIDL not modelled, answer 0 */
        R[0] = 0;
        return;
    }
    if (ppath == 0) {
        R[0] = 0;
        return;
    }
    w = ss_w_read_alloc(api, ppath, MAX_PATH_UNITS, &wlen);
    if (uflags & 0x0010u) { /* SHGFI_USEFILEATTRIBUTES */
        attr_out = (fattrs & 0x10u) ? 0x20000000u /* SFGAO_FOLDER */ : 0u;
    } else {
        vpath v;
        ss_node *n = NULL, *par = NULL;
        uint32_t st;
        if (parse_units(api, w, wlen, 0, &v)) {
            vp_free(&v);
            free(w);
            R[0] = 0;
            return;
        }
        st = lookup(api, &v, &n, &par);
        vp_free(&v);
        if (st) {
            free(w);
            R[0] = 0;
            return;
        }
        attr_out = n->is_dir ? 0x20000000u : 0u;
    }
    /* SHFILEINFOW layout on x64: hIcon(0..8), iIcon(8..12), dwAttributes(12..16), szDisplayName[260](16..536), szTypeName[80](536..696) */
    if (psfi != 0 && cb >= 16u && (uflags & 0x0800u)) { /* SHGFI_ATTRIBUTES */
        ss_st(psfi + 12u, 4, attr_out);
    }
    if (psfi != 0 && cb >= 536u && (uflags & 0x0200u)) { /* SHGFI_DISPLAYNAME */
        for (k = 0; k < wlen; k++)
            if (w[k] == '\\' || w[k] == '/') base = (size_t)k + 1u;
        {
            size_t dlen = wlen > base ? wlen - base : 0;
            if (dlen >= 260u) dlen = 259u;
            if (dlen > 0) ss_w_write(psfi + 16u, w + base, dlen);
            ss_st(psfi + 16u + 2u * dlen, 2, 0);
        }
    }
    free(w);
    R[0] = (uflags & 0x4000u) ? 0 : 1; /* SHGFI_SYSICONINDEX returns 0 when no system imagelist */
}

/* kernel32!GetFullPathNameW (MSDN: GetFullPathNameW). lpFileName rcx, nBufferLength edx, lpBuffer r8,
 * lpFilePart r9. Joins the current directory, resolves "." and "..", keeps a trailing backslash, and does not
 * check that the path exists (page). The return value is the length without the NUL, or the required size
 * including it when the buffer is too small (page). lpFilePart gets the address of the last component, or NULL
 * when the text ends with a backslash or is the root (page: NULL for a directory; the check here is by syntax
 * only). Only drive C: exists; UNC, "\\?\", drive-relative and device names stop. */
void ss_imp_GetFullPathNameW(void)
{
    static const char api[] = "GetFullPathNameW";
    vpath v;
    uint32_t nbuf = (uint32_t)R[2];
    uint64_t buf = R[8], ppart = R[9];
    size_t total = 2, o = 0, i, last_off = 0;
    uint16_t *s;
    uint32_t r;

    /* Decision 0126 (PROVISIONAL), wall 69 (S-fullpath-empty): GetFullPathNameW with an EMPTY lpFileName (the guest's Delphi ExpandFileName of an empty file name, 0x43c9c4: the call is made with a buffer of 0x104 units and
     * the result is the length of the string it gets). The page names no rule for an empty name: "If the function fails for any other reason, the return value is zero. To get extended error information, call
     * GetLastError". A READING (no page): an empty string names no file, so the function fails: the return value 0 and ERROR_INVALID_NAME (123, System Error Codes: "The filename, directory name, or volume label syntax is
     * incorrect") as the last error, the buffer untouched, lpFilePart untouched. The guest takes the 0 as an empty expanded name (its code at 0x43c9c6 compares the result with 0x104 and copies that many units). */
    if (R[1] != 0 && ss_ld(R[1], 2) == 0) {
        ss_set_last_error(123u);
        R[0] = 0;
        return;
    }
    if (parse_path(api, R[1], 2, &v)) {
        fail(invalid_name(api, &v), 0);
        return;
    }
    if (v.n == 0) total = 3;
    for (i = 0; i < v.n; i++) total += 1 + v.l[i];
    if (v.trail && v.n > 0) total++;
    s = malloc((total + 1) * sizeof *s);
    if (!s) ss_stop(api, "out of memory");
    s[o++] = 'C';
    s[o++] = ':';
    if (v.n == 0) s[o++] = '\\';
    for (i = 0; i < v.n; i++) {
        s[o++] = '\\';
        last_off = o;
        memcpy(s + o, v.p[i], v.l[i] * sizeof *s);
        o += v.l[i];
    }
    if (v.trail && v.n > 0) s[o++] = '\\';
    s[o] = 0;
    r = fit(api, s, o, nbuf, buf);
    if (r == (uint32_t)o && ppart != 0) {
        uint64_t fp = (v.trail || v.n == 0) ? 0 : buf + 2u * last_off;
        ss_st(ppart, 8, fp);
    }
    free(s);
    vp_free(&v);
    R[0] = r;
}

/* kernel32!GetCurrentDirectoryW (MSDN: GetCurrentDirectory). nBufferLength ecx, lpBuffer rdx. Returns the
 * length without the NUL, or the required size including it when the buffer is too small (page); NULL with
 * length 0 asks for the size (page). The initial directory is the volume root "C:\" (a decision of 0018). The
 * string has no trailing backslash except for the root (convention, not stated on the page). */
void ss_imp_GetCurrentDirectoryW(void)
{
    static const char api[] = "GetCurrentDirectoryW";
    size_t len;
    uint16_t *s = node_path(cwd_node, &len);
    R[0] = fit(api, s, len, (uint32_t)R[1], R[2]);
    free(s);
}

/* kernel32!SetCurrentDirectoryW (MSDN: SetCurrentDirectory). lpPathName rcx; relative or full. The directory
 * must exist: 2 or 3 when it does not, 267 (ERROR_DIRECTORY) when it is a file (the codes are inferences). */
void ss_imp_SetCurrentDirectoryW(void)
{
    static const char api[] = "SetCurrentDirectoryW";
    vpath v;
    ss_node *n, *par;
    uint32_t st;
    if (parse_path(api, R[1], 0, &v)) {
        fail(invalid_name(api, &v), 0);
        return;
    }
    st = lookup(api, &v, &n, &par);
    if (st) note_missing(api, st, &v);
    vp_free(&v);
    if (st) {
        fail(st, 0);
        return;
    }
    if (!n->is_dir) {
        fail(267, 0);
        return;
    }
    cwd_node = n;
    R[0] = 1;
}

/* kernel32!GetTempFileNameW: UINT f(LPCWSTR lpPathName rcx, LPCWSTR lpPrefixString rdx, UINT uUnique r8d, LPWSTR lpTempFileName r9). Decision 0132 (PROVISIONAL), wall 22 (the news-download thread of the guest asks for
 * ("C:\Windows\", "ILNewsDownload", 0x755f60ca)). Learn (GetTempFileNameW): "Creates a name for a temporary file. If a unique file name is generated, an empty file is created and the handle to it is released; otherwise, only a
 * file name is generated"; "The string cannot be longer than MAX_PATH-14 characters or GetTempFileName will fail. If this parameter is NULL, the function fails"; "The function uses up to the first three characters of this
 * string as the prefix of the file name"; "the function does not attempt to verify the uniqueness of the file name when uUnique is nonzero"; "If the function succeeds, the return value specifies the unique numeric value used
 * in the temporary file name. If the uUnique parameter is nonzero, the return value specifies that same number"; failure is zero with ERROR_BUFFER_OVERFLOW "if the length of the string pointed to by the lpPathName
 * parameter is more than MAX_PATH-14 characters"; the form is "<path>\<pre><uuuu>.TMP", "<uuuu>: Hexadecimal value of uUnique", "Only the lower 16 bits of the uUnique parameter are used"; "If uUnique is not zero, you must create
 * the file yourself". Answered: uUnique nonzero: the name is written (the file is not created, the page's words) and the result is uUnique as it was passed. The choices without a source: S-gettempfilename-name: the backslash
 * between <path> and <pre> is not added when the path already ends with one (the page's form shows one backslash; GetTempPathW's result always ends with one, so the guest's path does), the four digits are the lower 16 bits as
 * %04X (upper case, zero-padded: the page says "hexadecimal" and "uuuu"), the extension is the page's ".TMP" (an operating system writes ".tmp", which a case-insensitive volume does not tell apart). uUnique zero (a file is
 * the name takes the next counter value (1..0xFFFF, per process) that no node of the volume has (a file, a streamed file or a directory), and the empty file is created (S-gettempfilename-zero, a choice: the page's system-time
 * value is not reproduced), a NULL pointer (the page names no error code for a NULL path; a NULL prefix or buffer is not described) and an empty path stop by name. A prefix character above 0x7E or one of <>:"/\|?* is written as '_'. */
/* The name of GetTempFileNameW: "<path>\<pre><uuuu>.TMP" into name (NUL-terminated); returns its length without the NUL. */
static size_t temp_name(const uint16_t *path, size_t plen, const uint16_t *pre, size_t flen, uint32_t uniq, uint16_t *name)
{
    char hex[8];
    size_t n = plen, i;

    memcpy(name, path, plen * sizeof *name);
    if (name[n - 1] != '\\' && name[n - 1] != '/') name[n++] = '\\';
    for (i = 0; i < flen; i++) name[n++] = pre[i];
    snprintf(hex, sizeof hex, "%04X", (unsigned)(uniq & 0xFFFFu));
    for (i = 0; hex[i]; i++) name[n++] = (uint16_t)hex[i];
    name[n++] = '.'; name[n++] = 'T'; name[n++] = 'M'; name[n++] = 'P';
    name[n] = 0;
    return n;
}

/* uUnique 0: creates the empty file of the name (UTF-16, nlen units), resolved as CreateFileW resolves a name ("/", "..", a drive-relative path). 0 created; 80 a node of any
 * kind (a file, a streamed or lazy file, a directory) holds the name, so it is not free (a streamed file's host bytes must not be replaced: ss_vfs_put_file is not used);
 * 3 the directory of the name is missing or a file; 29 the host store refused to create the file; else the error of the name (123, or 53 for a UNC path). */
static uint32_t temp_create(const char *api, const uint16_t *name, size_t nlen)
{
    uint16_t *s = malloc((nlen + 1u) * sizeof *s);
    vpath v;
    ss_node *n, *par;
    uint32_t st;

    if (!s) ss_stop(api, "out of memory");
    memcpy(s, name, nlen * sizeof *s);
    s[nlen] = 0;
    if (parse_units(api, s, nlen, 0, &v)) return invalid_name(api, &v);
    st = lookup(api, &v, &n, &par);
    if (st == 3) {
        note_missing(api, 3, &v);
        vp_free(&v);
        return 3;
    }
    if (st == 0) {
        vp_free(&v);
        return 80;
    }
    n = node_new(par, v.p[v.n - 1], v.l[v.n - 1], 0, 0);
    vp_free(&v);
    if (!host_create_node(n)) {
        node_free(n);
        return 29;   /* ERROR_WRITE_FAULT, as in CreateFileW */
    }
    n->dirty = 1;
    /* No handle will close this file to publish its profile record. The host store already created an empty file for backed paths. */
    kept_file(api, n);
    return 0;
}

void ss_imp_GetTempFileNameW(void)
{
    static const char api[] = "GetTempFileNameW";
    uint64_t pp = R[1], pf = R[2], out = R[9];
    uint32_t uniq = (uint32_t)R[8];
    uint16_t *path, *pre, name[300];
    size_t plen, flen, nm, i;

    if (pp == 0) ss_stop(api, "lpPathName is NULL: the page says the function fails and names no error code");
    if (pf == 0) ss_stop(api, "lpPrefixString is NULL: the page does not describe it");
    if (out == 0) ss_stop(api, "lpTempFileName is NULL: the page does not describe it");
    path = ss_w_read_alloc(api, pp, 4096, &plen);
    if (plen > 260u - 14u) {   /* MAX_PATH - 14 */
        free(path);
        fail(111, 0);          /* ERROR_BUFFER_OVERFLOW (the page) */
        return;
    }
    if (plen == 0) ss_stop(api, "lpPathName is empty: the page does not describe it");
    pre = ss_w_read_alloc(api, pf, 4096, &flen);
    if (flen > 3) flen = 3;
    for (i = 0; i < flen; i++)
        if (pre[i] > 0x7Eu || pre[i] < 0x20u || strchr("<>:\"/\\|?*", (int)pre[i]) != NULL) pre[i] = '_';
    if (uniq != 0) {
        nm = temp_name(path, plen, pre, flen, uniq, name);
    } else {
        /* uUnique 0 (MSDN: the file is created): the number is a counter of this process, not the system time, and the first name that no node of the volume has
         * (a streamed file included) is taken; the file is created empty. S-gettempfilename-zero: the page names the form of the name, not the number. The directory
         * of the name must exist (ERROR_PATH_NOT_FOUND otherwise; the page names no error code for it, and CreateFileW gives the same answer for the same path). */
        static uint32_t seq;
        uint32_t tries = 0, err;

        for (;;) {
            if (++tries > 0xFFFFu) {   /* every counter value is taken: the page names no error code, so ERROR_FILE_EXISTS (80) */
                free(path);
                free(pre);
                fail(80, 0);
                return;
            }
            seq = (seq + 1u) & 0xFFFFu;
            if (seq == 0) seq = 1;
            nm = temp_name(path, plen, pre, flen, seq, name);
            err = temp_create(api, name, nm);
            if (err != 80) break;
        }
        if (err != 0) {
            free(path);
            free(pre);
            fail(err, 0);
            return;
        }
        uniq = seq;
    }
    ss_w_write(out, name, nm + 1);
    free(path);
    free(pre);
    R[0] = uniq;
}

/* kernel32!GetTempPathW (MSDN: GetTempPathW). nBufferLength ecx, lpBuffer rdx. The first non-empty of the
 * virtual environment's TMP, TEMP, USERPROFILE (the host environment is not read), else the virtual Windows
 * directory; the result ends with a backslash (page) and is not checked for existence (page). A result over
 * 261 characters (the page's maximum) stops. Return: length without NUL, or the size needed including it. */
void ss_imp_GetTempPathW(void)
{
    static const char api[] = "GetTempPathW";
    static const uint16_t n_tmp[] = { 'T', 'M', 'P', 0 };
    static const uint16_t n_temp[] = { 'T', 'E', 'M', 'P', 0 };
    static const uint16_t n_up[] = { 'U', 'S', 'E', 'R', 'P', 'R', 'O', 'F', 'I', 'L', 'E', 0 };
    const uint16_t *names[3] = { n_tmp, n_temp, n_up };
    const uint16_t *val = NULL;
    uint16_t *win = NULL, *s;
    size_t len, i;

    for (i = 0; i < 3 && !val; i++) {
        const uint16_t *e = ss_env_get(names[i]);
        if (e && e[0]) val = e;
    }
    if (!val) {
        win = ss_w_from_ascii(SS_VIRTUAL_WINDOWS_DIR);
        val = win;
    }
    len = ss_w_len(val);
    s = malloc((len + 2) * sizeof *s);
    if (!s) ss_stop(api, "out of memory");
    memcpy(s, val, len * sizeof *s);
    if (len == 0 || s[len - 1] != '\\') s[len++] = '\\';
    s[len] = 0;
    if (len > 261) ss_stop(api, "temporary path longer than the page's maximum of 261 characters");
    R[0] = fit(api, s, len, (uint32_t)R[1], R[2]);
    free(s);
    free(win);
}

/* Decision 0104 (provisional): the directory of a real module's path. "Shared" is the directory the installer puts the bundled DLLs in
 * (docs/investigations/bundled-dll-inventory.md section 4); the part before it is the install directory of SS_VIRTUAL_DLL_PATH
 * (the PM's value of decision 0018, itself not a Windows rule). */
#define SS_VIRTUAL_SHARED_DIR "C:\\Program Files\\Image-Line\\FL Studio 21\\Shared\\"

/* The virtual path of a module for GetModuleFileNameW/A: NULL is the executable file of the process, SS_VIRTUAL_EXE_PATH (decision 0118,
 * provisional: it was SS_VIRTUAL_DLL_PATH from decision 0018 to 0117); the lifted DLL's handle (0x400000, decision 0015) is SS_VIRTUAL_DLL_PATH
 * (decision 0018, the PM's value, not a Windows rule; GetModuleHandleW(NULL) still answers 0x400000, so NULL and 0x400000 are no longer the same module
 * here, which is decision 0118's open point). The handle (= base) of a real module (ss_realmod.h) is
 * SS_VIRTUAL_SHARED_DIR + the file name that the module's own export directory records (decision 0104, provisional; this also settles the
 * value that decision 0082 D6 left open and that decision 0102 W1 first set to the directory of SS_VIRTUAL_DLL_PATH + the table name).
 * A virtual module's handle is SS_VIRTUAL_SYSTEM_DIR + its table name (virtual_module_path). Any other handle is not a module of this runtime: NULL, and the callers
 * answer 0 with ERROR_MOD_NOT_FOUND (126). */
/* A virtual module (ss_modules.c) has no file of its own: its name in the system folder, "C:\Windows\System32\<dll>" (the table name, lower case with the
 * extension). Weak references as ss_imports.c: a unit that links ss_vfs.c without ss_modules.c has no virtual module. NULL for any other handle. */
uint64_t ss_module_count(void) __attribute__((weak));
const char *ss_module_name(uint64_t index) __attribute__((weak));
static const char *virtual_module_path(uint64_t h, char *buf, size_t cap)
{
    uint64_t k;

    if (!ss_module_count || !ss_module_name || h <= SS_MODULE_HANDLE_BASE || (h - SS_MODULE_HANDLE_BASE) % SS_MODULE_HANDLE_STEP) return NULL;
    k = (h - SS_MODULE_HANDLE_BASE) / SS_MODULE_HANDLE_STEP - 1u;
    if (k >= ss_module_count()) return NULL;
    snprintf(buf, cap, "%s\\%s", SS_VIRTUAL_SYSTEM_DIR, ss_module_name(k));
    return buf;
}

static const char *module_path(const char *api, uint64_t h, char *buf, size_t cap)
{
    char nm[128];
    int rm;

    if (h == 0) {
        if (SS_REALMOD_PRESENT()) {
            uint64_t rb = ss_realmod_running_base();
            if (rb != 0) {
                rm = ss_realmod_find_handle(rb);
                if (rm >= 0 && ss_realmod_program_file(rm, buf, (unsigned)cap) >= 0) return buf;
            }
        }
        return SS_VIRTUAL_EXE_PATH;
    }
    if (h == SS_EXE_HANDLE) return SS_VIRTUAL_DLL_PATH;
    rm = SS_REALMOD_PRESENT() ? ss_realmod_find_handle(h) : -1;
    if (rm < 0) return virtual_module_path(h, buf, cap);   /* NULL: not a module of this runtime, ERROR_MOD_NOT_FOUND (S-getmodulefilename-unknown, a choice) */
    /* Issue #1499 (Phase B): a program started by ShellExecute is the file it was started from */
    if (ss_realmod_program_file(rm, buf, (unsigned)cap) >= 0) return buf;
    /* The export directory's Name is the file name (the answer of main; the load path does not replace it). A module without an export directory is named by the
     * full guest path it was loaded by (Issue #3008, ss_realmod_load_path), else by its table name (lower case, with the extension, the spelling of ss_load.c) */
    if (ss_realmod_file_name(api, rm, nm, sizeof nm) <= 0) {
        if (ss_realmod_load_path(rm, buf, (unsigned)cap) >= 0) return buf;
        snprintf(nm, sizeof nm, "%s", ss_realmod_name(rm));
    }
    snprintf(buf, cap, "%s%s", SS_VIRTUAL_SHARED_DIR, nm);
    return buf;
}

/* kernel32!GetModuleFileNameW (MSDN: GetModuleFileNameW). hModule rcx, lpFilename rdx, nSize r8d. The path is module_path().
 * A path shorter than nSize is copied and its length returned. nSize 0 returns 0 and leaves the last error.
 * A path that does not fit is truncated to nSize characters including the NUL, nSize is returned and the last
 * error is ERROR_INSUFFICIENT_BUFFER (122) (page, Windows Vista and later text). */
void ss_imp_GetModuleFileNameW(void)
{
    static const char api[] = "GetModuleFileNameW";
    char full[512];
    uint64_t h = R[1], buf = R[2];
    uint32_t nsize = (uint32_t)R[8];
    const char *path = module_path(api, h, full, sizeof full);
    uint16_t *p;
    size_t len;

    if (path == NULL) {
        ss_set_last_error(126);
        R[0] = 0;
        return;
    }
    p = ss_w_from_ascii(path);
    len = ss_w_len(p);
    if (nsize == 0) {
        free(p);
        R[0] = 0;
        return;
    }
    if (buf == 0) ss_stop(api, "lpFilename is NULL");
    if (len < nsize) {
        ss_w_write(buf, p, len + 1);
        free(p);
        R[0] = (uint32_t)len;
        return;
    }
    ss_w_write(buf, p, nsize - 1u);
    ss_st(buf + 2u * (nsize - 1u), 2, 0);
    free(p);
    ss_set_last_error(SS_W32_ERR_INSUFFICIENT_BUFFER);
    R[0] = nsize;
}

/* kernel32!GetModuleFileNameA (MSDN: GetModuleFileNameA, decision 0102 W7): the same path and rules as GetModuleFileNameW, in the 8-bit
 * process code page; the path is ASCII, which that code page keeps as it is (the assumption of GetCommandLineA, decision 0078). */
void ss_imp_GetModuleFileNameA(void)
{
    static const char api[] = "GetModuleFileNameA";
    char full[512];
    uint64_t h = R[1], buf = R[2], i;
    uint32_t nsize = (uint32_t)R[8];
    const char *p = module_path(api, h, full, sizeof full);
    size_t len;

    if (p == NULL) {
        ss_set_last_error(126);
        R[0] = 0;
        return;
    }
    len = strlen(p);
    if (nsize == 0) {
        R[0] = 0;
        return;
    }
    if (buf == 0) ss_stop(api, "lpFilename is NULL");
    if (len < nsize) {
        for (i = 0; i <= len; i++) ss_st(buf + i, 1, (unsigned char)p[i]);
        R[0] = (uint32_t)len;
        return;
    }
    for (i = 0; i + 1 < nsize; i++) ss_st(buf + i, 1, (unsigned char)p[i]);
    ss_st(buf + nsize - 1u, 1, 0);
    ss_set_last_error(SS_W32_ERR_INSUFFICIENT_BUFFER);
    R[0] = nsize;
}

/* kernel32!GetWindowsDirectoryW and GetSystemDirectoryW (MSDN: GetWindowsDirectoryW, GetSystemDirectoryW).
 * lpBuffer rcx, uSize edx. The values are SS_VIRTUAL_WINDOWS_DIR and SS_VIRTUAL_SYSTEM_DIR (decisions of
 * 0018, not Windows rules); no trailing backslash (page). Return: length without NUL; when uSize is too small
 * the size needed including the NUL (the Windows page is ambiguous on whether the NUL counts; the System page
 * says it does). The directories are not created in the virtual volume. */
static void dir_answer(const char *api, const char *value)
{
    uint16_t *s = ss_w_from_ascii(value);
    R[0] = fit(api, s, ss_w_len(s), (uint32_t)R[2], R[1]);
    free(s);
}

void ss_imp_GetWindowsDirectoryW(void)
{
    dir_answer("GetWindowsDirectoryW", SS_VIRTUAL_WINDOWS_DIR);
}

void ss_imp_GetSystemDirectoryW(void)
{
    dir_answer("GetSystemDirectoryW", SS_VIRTUAL_SYSTEM_DIR);
}

/* version!GetFileVersionInfoSizeW (decision 0098, PROVISIONAL; decision 0129 adds the product's own module): DWORD f(LPCWSTR lptstrFilename rcx, LPDWORD lpdwHandle rdx). Learn
 * (GetFileVersionInfoSizeW): lptstrFilename is "The name of the file of interest. The function uses the search sequence specified by the
 * LoadLibrary function."; lpdwHandle is "A pointer to a variable that the function sets to zero" (optional); the return value is the size in
 * bytes of the file's version information, or zero on failure ("To get extended error information, call GetLastError").
 * Decision 0129 (S-version-info-real-resource, PM's decision): the path SS_VIRTUAL_DLL_PATH (the guest's own engine, GetModuleFileNameW; compared with ASCII case folding) names the lifted DLL, whose PE
 * holds a real RT_VERSION resource (26.1.7.5653): the answer is the size of that resource in bytes (ss_res_version_block), *lpdwHandle = 0. The guest needs it: with 0 (the answer before decision 0129) it did
 * not know its own version ("0.0") and showed the 'created using a more recent version' warning for every project of an older version (decision 0129, wall-log). The block is the bytes of the resource, not
 * a made-up value.
 * Any other path: as before (decision 0098). This environment's file system holds only what the guest created (decision 0018), so a path that does not name a file there has no version
 * information: the answer is the failure the file system gives for that path (the same 2 or 3 as GetFileAttributesW), with *lpdwHandle set to zero. The guest's callers treat a size of 0 as "no version
 * information" (f_651ce0, f_44ada0). The page does not say if lpdwHandle is written when the call fails: it is written in every case (inference from "sets to zero").
 * #1415: a name with no directory part is searched in the LoadLibrary order (version_path, ss_load_find_file): the file it finds is the answer's path (the engine's own file, or a virtual file, which stops by
 * name with its path); none found is ERROR_FILE_NOT_FOUND (2) and a log line (decision 0098: the volume holds the files; a module of the table has none). An empty name is ERROR_BAD_PATHNAME (161) (Issue #1418).
 * Stops: a NULL name, and a path that exists in the virtual file system (no version resource of a virtual file is modelled). */
/* Decision 0129: the RT_VERSION of the lifted DLL is read by ss_res.c. A weak reference, as ss_cursor.c has for ss_cursor_load_named (decision 0125): a build that does not link ss_res.c (most test drivers of
 * this file) stops by name for the engine path instead of failing to link. */
extern int ss_res_version_block(const char *api, uint64_t *va, uint32_t *size) __attribute__((weak));
/* #1415: the search of a name with no directory part (ss_load.c, the LoadLibrary order). Weak, as ss_res_version_block: a link without ss_load.c stops by name for such a name. */
extern uint16_t *ss_load_find_file(const char *api, const uint16_t *u, size_t n) __attribute__((weak));
/* Issue #1501 (Phase B): the RT_VERSION of the image mapped at base (ss_res.c), for a program of the table (ss_realmod.c). */
extern int ss_res_version_block_of(const char *api, uint64_t base, uint64_t *va, uint32_t *size) __attribute__((weak));
/* Raw unmapped PE32/PE32+ RT_VERSION extractor (ss-rt-rust/src/res.rs), for arbitrary VFS PE files (e.g. plugin DLLs during Plugin Manager scan). */
extern int ss_res_version_block_from_pe(const uint8_t *data, uint64_t data_len, uint8_t *buf_out, uint32_t buf_cap, uint32_t *size_out) __attribute__((weak));

static int is_engine_path(const uint16_t *s, size_t len)
{
    static const char want[] = SS_VIRTUAL_DLL_PATH;
    size_t i;

    if (len != sizeof want - 1) return 0;
    for (i = 0; i < len; i++)
        if (ss_w_fold(s[i]) != ss_w_fold((uint16_t)(unsigned char)want[i])) return 0;
    return 1;
}

/* #1415: the path that a version call answers for. A name with a directory part is the path as the guest wrote it (*path, a copy, freed by the caller). A name with none is the file that the LoadLibrary search
 * finds (ss_load_find_file: the same order as LoadLibraryW). When the search finds none, the call fails with ERROR_FILE_NOT_FOUND (a missing file: the log line says so, as for any missing path). An empty name is
 * ERROR_BAD_PATHNAME (161): Wine (dlls/kernelbase/version.c, GetFileVersionInfoSizeExW). Returns 0 with *path set, else the Windows error. */
static uint32_t version_path(const char *api, uint64_t guest, uint16_t **path, size_t *plen)
{
    uint16_t *s = ss_w_read_alloc(api, guest, MAX_PATH_UNITS, plen);
    size_t i;
    int dir_part = 0;

    if (*plen == 0) {
        free(s);
        return SS_W32_ERR_BAD_PATHNAME;
    }
    for (i = 0; i < *plen; i++)
        if (is_sep(s[i]) || s[i] == ':') dir_part = 1;
    if (dir_part) {
        *path = s;
        return 0;
    }
    if (!ss_load_find_file) ss_stop(api, "a file name with no directory part, and the loader's search is not linked (ss_load.c, decision 0233)");
    *path = ss_load_find_file(api, s, *plen);
    if (*path == NULL) {
        ss_vfs_note_missing(api, SS_W32_ERR_FILE_NOT_FOUND, s, *plen);
        free(s);
        return SS_W32_ERR_FILE_NOT_FOUND;
    }
    free(s);
    *plen = ss_w_len(*path);
    return 0;
}

/* A path of the virtual volume that is not the engine's own or a running program:
 * - missing path -> file system error (2 or 3)
 * - existing file -> parse RT_VERSION from raw PE bytes via ss_res_version_block_from_pe; if absent or non-PE, fail cleanly with ERROR_RESOURCE_DATA_NOT_FOUND (1812) instead of stopping.
 * When is_get == 0 (GetFileVersionInfoSizeW), returns version block size in R[0].
 * When is_get != 0 (GetFileVersionInfoW), copies min(dst_len, vsz) bytes into guest dst and returns 1. */
static void version_volume(const char *api, uint16_t *p, size_t plen, int is_get, uint64_t dst, uint32_t dst_len)
{
    vpath v;
    ss_node *n = NULL, *par = NULL;
    uint32_t st, vsz = 0;

    /* parse_units takes p: invalid_name and vp_free free it, so p is not freed here (Issue #2241: a second free corrupts the heap) */
    if (parse_units(api, p, plen, 0, &v)) {   /* #1382, #1395: ERROR_INVALID_NAME (123) */
        fail(invalid_name(api, &v), 0);
        return;
    }
    st = lookup(api, &v, &n, &par);
    if (st) note_missing(api, st, &v);
    vp_free(&v);
    if (st) {
        fail(st, 0);
        return;
    }
    if (n->is_dir || node_is_streamed(n) || !ss_res_version_block_from_pe) {
        fail(1812u, 0); /* ERROR_RESOURCE_DATA_NOT_FOUND; a lazy file over the resident limit is not read whole, so it has no version block here */
        return;
    }
    if (!node_materialize(api, n) || !n->data || n->size < 0x40u) {
        fail(1812u, 0);
        return;
    }
    if (!is_get) {
        if (!ss_res_version_block_from_pe(n->data, n->size, NULL, 0, &vsz) || vsz == 0) {
            fail(1812u, 0);
            return;
        }
        R[0] = vsz;
        return;
    }
    if (dst == 0 || dst_len == 0) {
        fail(SS_W32_ERR_INVALID_PARAMETER, 0);
        return;
    }
    if (!ss_res_version_block_from_pe(n->data, n->size, NULL, 0, &vsz) || vsz == 0) {
        fail(1812u, 0);
        return;
    }
    {
        uint32_t cnt = dst_len < vsz ? dst_len : vsz, k;
        uint8_t *tmp = malloc(cnt);
        if (!tmp) ss_stop(api, "out of memory");
        if (!ss_res_version_block_from_pe(n->data, n->size, tmp, cnt, &vsz)) {
            free(tmp);
            fail(1812u, 0);
            return;
        }
        for (k = 0; k < cnt; k++) ss_st(dst + k, 1, tmp[k]);
        free(tmp);
        R[0] = 1;
    }
}

void ss_imp_GetFileVersionInfoSizeW(void)
{
    static const char api[] = "GetFileVersionInfoSizeW";
    uint64_t name = R[1], handle = R[2], prog;
    uint16_t *p;
    size_t plen;
    uint32_t err;

    if (name == 0) ss_stop(api, "lptstrFilename is NULL: the page does not define it (decision 0098)");
    if (handle != 0) ss_st(handle, 4, 0);
    err = version_path(api, name, &p, &plen);
    if (err) {
        fail(err, 0);
        return;
    }
    if (is_engine_path(p, plen)) {
        uint64_t va;
        uint32_t sz;

        free(p);
        if (!ss_res_version_block) ss_stop(api, "the path is the engine's own and no resource reader is linked (ss_res.c): decision 0129");
        if (ss_res_version_block(api, &va, &sz)) {
            R[0] = sz;
            return;
        }
        fail(SS_W32_ERR_FILE_NOT_FOUND, 0);   /* a PE without a version resource: the page names no code; the file-system error that a missing file gives */
        return;
    }
    /* Issue #1501 (Phase B, S-version-info-program-resource): a program of the table that was started answers with its own RT_VERSION, as the engine's own file does */
    if (SS_REALMOD_PRESENT() && (prog = ss_realmod_program_image_base(p, plen)) != 0) {
        uint64_t va;
        uint32_t sz;

        free(p);
        if (!ss_res_version_block_of) ss_stop(api, "the path is a program's and no resource reader is linked (ss_res.c): S-version-info-program-resource");
        if (ss_res_version_block_of(api, prog, &va, &sz)) {
            R[0] = sz;
            return;
        }
        fail(SS_W32_ERR_FILE_NOT_FOUND, 0);
        return;
    }
    version_volume(api, p, plen, 0, 0, 0);
}

/* version!GetFileVersionInfoW (decision 0112, PROVISIONAL; decision 0129 adds the product's own module): BOOL f(LPCWSTR lptstrFilename rcx, DWORD dwHandle edx, DWORD dwLen r8d, LPVOID lpData r9). Learn
 * (GetFileVersionInfoW): lptstrFilename is "The name of the file. If a full path is not specified, the function uses the search sequence specified by the
 * LoadLibrary function."; dwHandle "is ignored"; dwLen is the size of the lpData buffer ("Call the GetFileVersionInfoSize function first ... The dwLen member should be equal to or greater than
 * that value. If the buffer pointed to by lpData is not large enough, the function truncates the file's version information to the size of the buffer."); lpData "Pointer to a buffer that receives the
 * file-version information"; "If the function fails, the return value is zero. To get extended error information, call GetLastError" (the page names no code).
 * Decision 0129 (S-version-info-real-resource): for SS_VIRTUAL_DLL_PATH the buffer receives the bytes of the RT_VERSION resource of the lifted DLL (ss_res_version_block): the first min(dwLen, size)
 * bytes ("truncates"), return 1. The form of the block is the form of the resource (a VS_VERSIONINFO): Learn does not say what GetFileVersionInfo puts in the buffer (the page says only that VerQueryValue reads it);
 * giving the resource's bytes is a CHOICE WITHOUT A SOURCE (S-version-info-block-form), made so that no value is invented; VerQueryValueW below parses exactly this form. A NULL lpData or dwLen 0 for that path
 * stops (the page does not say). Any other path: as before (the answer of GetFileVersionInfoSizeW (decision 0098) for the same path: a path that does not name a file of the virtual file system has no
 * version information, so the call fails with the file-system error of that path (the same 2 or 3 as GetFileAttributesW), lpData is not touched, dwHandle and dwLen are not looked at). A name with no directory part
 * is searched as in GetFileVersionInfoSizeW (#1415), an empty name is ERROR_BAD_PATHNAME (161) (Issue #1418). Stops: a NULL name, and a path that exists in the virtual file system (no version resource of a virtual file is modelled). */
void ss_imp_GetFileVersionInfoW(void)
{
    static const char api[] = "GetFileVersionInfoW";
    uint64_t name = R[1], data = R[9], prog;
    uint32_t len32 = (uint32_t)R[8];
    uint16_t *p;
    size_t plen;
    uint32_t err;

    if (name == 0) ss_stop(api, "lptstrFilename is NULL: the page does not define it (decision 0112)");
    err = version_path(api, name, &p, &plen);
    if (err) {
        fail(err, 0);
        return;
    }
    if (is_engine_path(p, plen)) {
        uint64_t va;
        uint32_t sz, k, cnt;

        free(p);
        if (!ss_res_version_block) ss_stop(api, "the path is the engine's own and no resource reader is linked (ss_res.c): decision 0129");
        if (!ss_res_version_block(api, &va, &sz)) {
            fail(SS_W32_ERR_FILE_NOT_FOUND, 0);
            return;
        }
        if (data == 0 || len32 == 0) ss_stop(api, "lpData is NULL or dwLen is 0: the page does not say what the call does (decision 0129)");
        cnt = len32 < sz ? len32 : sz;
        for (k = 0; k < cnt; k++) ss_st(data + k, 1, (uint8_t)ss_ld(va + k, 1));
        R[0] = 1;
        return;
    }
    /* Issue #1501 (Phase B, S-version-info-program-resource): the bytes of a started program's RT_VERSION, as for the engine's own file */
    if (SS_REALMOD_PRESENT() && (prog = ss_realmod_program_image_base(p, plen)) != 0) {
        uint64_t va;
        uint32_t sz, k, cnt;

        free(p);
        if (!ss_res_version_block_of) ss_stop(api, "the path is a program's and no resource reader is linked (ss_res.c): S-version-info-program-resource");
        if (!ss_res_version_block_of(api, prog, &va, &sz)) {
            fail(SS_W32_ERR_FILE_NOT_FOUND, 0);
            return;
        }
        if (data == 0 || len32 == 0) ss_stop(api, "lpData is NULL or dwLen is 0: the page does not say what the call does (decision 0129)");
        cnt = len32 < sz ? len32 : sz;
        for (k = 0; k < cnt; k++) ss_st(data + k, 1, (uint8_t)ss_ld(va + k, 1));
        R[0] = 1;
        return;
    }
    version_volume(api, p, plen, 1, data, len32);
}

/* version!VerQueryValueW (decision 0112, PROVISIONAL; decision 0129 answers it for the block of GetFileVersionInfoW): BOOL f(LPCVOID pBlock rcx, LPCWSTR lpSubBlock rdx, LPVOID *lplpBuffer r8, PUINT puLen r9). Learn
 * (VerQueryValueW): pBlock is "The version-information resource returned by the GetFileVersionInfo function"; lpSubBlock "must consist of names separated by backslashes (\) and it must have one of the
 * following forms": "\" = "The root block. The function retrieves a pointer to the VS_FIXEDFILEINFO structure"; "\VarFileInfo\Translation" = "The translation array in a Var variable information structure - the
 * Value member of this structure. The function retrieves a pointer to this array of language and code page identifiers"; "\StringFileInfo\lang-codepage\string-name" = "A value in a language-specific
 * StringTable structure. The lang-codepage name is a concatenation of a language and code page identifier pair found as a DWORD in the translation array for the resource. Here the lang-codepage name must be
 * specified as a hexadecimal string". *lplpBuffer = "the address of a pointer to the requested version information in the buffer pointed to by pBlock"; *puLen = "the length in characters of the string
 * stored at lplpBuffer" for a version information value, "the size in bytes of the array" for the translation array, "the size in bytes of the structure" for the root block. Return value: "If the
 * specified version-information structure exists, and version information is available, the return value is nonzero ... If the specified name does not exist or the specified resource is not valid, the return
 * value is zero."
 * The block is the one GetFileVersionInfoW wrote (the bytes of a VS_VERSIONINFO: Learn "VS_VERSIONINFO structure", "String structure", "StringTable structure", "Var structure": wLength, wValueLength, wType,
 * szKey, padding to 4 bytes, Value, padding, Children). It is parsed from the guest memory at pBlock: its first node must be the key "VS_VERSION_INFO" with a root wLength that is at least the size of a node
 * and a multiple of nothing in particular; a block that is not (a guest-made buffer or a block that is not valid) gives 0, with the page's "the specified resource is not valid". The three forms are answered as the
 * page says; a name that does not exist gives 0 (puLen and the pointer are set to 0 first: the page does not say; a choice, S-verquery-miss). A sub-block with any other shape (another number of
 * components, or a first component other than StringFileInfo/VarFileInfo) gives 0 as a name that does not exist. The lang-codepage and the string name are compared with ASCII case folding (the hex digits
 * of the guest's own "%.4x%.4x" are lower case; the PE's key is upper case: the page does not say how the comparison is made: S-verquery-fold). The pointer and puLen are in the guest's buffer (the page: "freed
 * when the associated pBlock memory is freed"). */
#define VQ_MAX_NODE 0x4000u

typedef struct {
    uint64_t at;          /* guest address of the node */
    uint32_t wlen, wvlen, wtype;
    uint64_t key;         /* guest address of szKey */
    size_t klen;          /* units, without the NUL */
    uint64_t value;       /* guest address of the Value (4-byte aligned after the key) */
    uint64_t children;    /* guest address of the first child (4-byte aligned after the value), or == end when none */
    uint64_t end;         /* at + wlen */
} vq_node;

static uint64_t vq_align4(uint64_t a) { return (a + 3u) & ~UINT64_C(3); }

/* Parses the node at `at` that must end at or before `limit`. 0 = not a valid node. */
static int vq_node_at(uint64_t at, uint64_t limit, vq_node *nd)
{
    uint64_t p;
    size_t k = 0;

    if (at + 6u > limit) return 0;
    nd->at = at;
    nd->wlen = (uint32_t)ss_ld(at, 2);
    nd->wvlen = (uint32_t)ss_ld(at + 2, 2);
    nd->wtype = (uint32_t)ss_ld(at + 4, 2);
    if (nd->wlen < 8u || nd->wlen > VQ_MAX_NODE || at + nd->wlen > limit) return 0;
    nd->end = at + nd->wlen;
    nd->key = at + 6u;
    for (p = nd->key; p + 2u <= nd->end; p += 2u, k++)
        if (ss_ld(p, 2) == 0) break;
    if (p + 2u > nd->end) return 0;
    nd->klen = k;
    nd->value = vq_align4(p + 2u);
    if (nd->value > nd->end) return 0;
    {
        /* wValueLength is a number of BYTES for a binary value (wType 0) and a number of CHARACTERS for a text one (wType 1) (Learn "String structure": "wValueLength: The size of the Value member, in words") */
        uint64_t vb = nd->wtype == 1u ? (uint64_t)nd->wvlen * 2u : (uint64_t)nd->wvlen;

        if (nd->value + vb > nd->end) return 0;
        nd->children = vq_align4(nd->value + vb);
        if (nd->children > nd->end) nd->children = nd->end;
    }
    return 1;
}

static int vq_key_is(const vq_node *nd, const uint16_t *want, size_t wl)
{
    size_t i;

    if (nd->klen != wl) return 0;
    for (i = 0; i < wl; i++)
        if (ss_w_fold((uint16_t)ss_ld(nd->key + 2u * i, 2)) != ss_w_fold(want[i])) return 0;
    return 1;
}

/* the child of `par` whose key equals want (wl units); 0 when none */
static int vq_child(const vq_node *par, const uint16_t *want, size_t wl, vq_node *out)
{
    uint64_t at = par->children;

    while (at + 6u <= par->end) {
        vq_node c;

        if (!vq_node_at(at, par->end, &c)) return 0;
        if (vq_key_is(&c, want, wl)) {
            *out = c;
            return 1;
        }
        at = vq_align4(c.end);
    }
    return 0;
}

void ss_imp_VerQueryValueW(void)
{
    static const char api[] = "VerQueryValueW";
    static const uint16_t root_key[] = { 'V','S','_','V','E','R','S','I','O','N','_','I','N','F','O' };
    static const uint16_t k_sfi[] = { 'S','t','r','i','n','g','F','i','l','e','I','n','f','o' };
    static const uint16_t k_vfi[] = { 'V','a','r','F','i','l','e','I','n','f','o' };
    static const uint16_t k_trn[] = { 'T','r','a','n','s','l','a','t','i','o','n' };
    uint64_t block = R[1], sub = R[2], pbuf = R[8], plen = R[9];
    uint16_t *s;
    size_t len, i, nc = 0, cs[8], ce[8];
    vq_node root, nd, t;
    int ok = 0;
    uint64_t rdata = 0;
    uint32_t rlen = 0;

    if (block == 0 || sub == 0 || pbuf == 0 || plen == 0) ss_stop(api, "pBlock, lpSubBlock, lplpBuffer or puLen is NULL: the page does not define it (decision 0129)");
    ss_st(pbuf, 8, 0);
    ss_st(plen, 4, 0);
    if (!vq_node_at(block, block + VQ_MAX_NODE, &root) || !vq_key_is(&root, root_key, sizeof root_key / sizeof root_key[0])) {
        R[0] = 0;   /* "the specified resource is not valid" */
        return;
    }
    s = ss_w_read_alloc(api, sub, 260u, &len);
    /* split on backslashes: the sub-block starts with one */
    if (len == 0 || s[0] != '\\') {
        free(s);
        R[0] = 0;
        return;
    }
    if (len == 1) {
        /* the root block: the VS_FIXEDFILEINFO that is the Value of the root node (wValueLength bytes) */
        free(s);
        if (root.wvlen == 0) {
            R[0] = 0;
            return;
        }
        ss_st(pbuf, 8, root.value);
        ss_st(plen, 4, root.wvlen);
        R[0] = 1;
        return;
    }
    for (i = 1; i < len && nc < 8; ) {
        size_t j = i;

        while (j < len && s[j] != '\\') j++;
        cs[nc] = i;
        ce[nc] = j;
        nc++;
        i = j + 1;
    }
    if (nc == 2 && ce[0] - cs[0] == sizeof k_vfi / sizeof k_vfi[0]) {
        /* \VarFileInfo\Translation */
        if (vq_child(&root, k_vfi, sizeof k_vfi / sizeof k_vfi[0], &nd) && ce[1] - cs[1] == sizeof k_trn / sizeof k_trn[0]) {
            int same = 1;

            for (i = 0; i < ce[1] - cs[1]; i++)
                if (ss_w_fold(s[cs[1] + i]) != ss_w_fold(k_trn[i])) same = 0;
            if (same && vq_child(&nd, k_trn, sizeof k_trn / sizeof k_trn[0], &t) && t.wvlen != 0) {
                rdata = t.value;
                rlen = t.wvlen;          /* the size in bytes of the array (wType 0: wValueLength is bytes) */
                ok = 1;
            }
        }
    } else if (nc == 3 && ce[0] - cs[0] == sizeof k_sfi / sizeof k_sfi[0]) {
        /* \StringFileInfo\lang-codepage\string-name */
        int same = 1;

        for (i = 0; i < ce[0] - cs[0]; i++)
            if (ss_w_fold(s[cs[0] + i]) != ss_w_fold(k_sfi[i])) same = 0;
        if (same && vq_child(&root, k_sfi, sizeof k_sfi / sizeof k_sfi[0], &nd)) {
            vq_node tab, val;

            if (vq_child(&nd, s + cs[1], ce[1] - cs[1], &tab) && vq_child(&tab, s + cs[2], ce[2] - cs[2], &val) && val.wvlen != 0) {
                rdata = val.value;
                rlen = val.wvlen;        /* the length in characters of the string (wType 1: wValueLength is characters; it includes the terminating NUL in a PE: the page says "the length in characters of the string") */
                ok = 1;
            }
        }
    }
    free(s);
    if (!ok) {
        R[0] = 0;
        return;
    }
    ss_st(pbuf, 8, rdata);
    ss_st(plen, 4, rlen);
    R[0] = 1;
}

/* ---- wintrust!WinVerifyTrust and the crypt32 calls behind the engine's signer-name check (decision 0117, PROVISIONAL) ----
 * What the guest does (read from FLEngine's CreateFruityInstance, 0x1375bce..0x1375ec8; measured in the walls of decision 0117): it calls WinVerifyTrust
 * with WINTRUST_ACTION_GENERIC_VERIFY_V2 and a WINTRUST_DATA for the file path that GetModuleFileNameW gave (StateAction VERIFY, then CLOSE), expects 0, then
 * CryptQueryObject(FILE, path, PKCS7_SIGNED_EMBED, BINARY) -> CryptMsgGetParam(CMSG_SIGNER_INFO_PARAM) -> CertFindCertificateInStore(CERT_FIND_SUBJECT_CERT)
 * -> CertGetNameStringW(CERT_NAME_SIMPLE_DISPLAY_TYPE) and compares the name with L"Image Line NV".
 *
 * WHAT THESE ANSWERS ARE. The file is not in the virtual file system, and this runtime verifies no signature. The harness registers CLAIMS (ss_trust_claim_add): for
 * a guest path, the result of tools/authenticode_check.py on the real file (the Authenticode digest of the file equals the signed digest, and the SignerInfo
 * signature verifies with the embedded signer certificate), and what that tool read from the certificate (the signer's CN, the issuer Name, the serial number). A
 * call answers 0 / TRUE only for a path that has an ESTABLISHED claim. The certificate chain to a root, revocation and the time are NOT verified: a real Windows
 * may answer differently (for example the signer certificate's validity starts after the virtual clock of this environment). An empty table (every build
 * whose harness registers nothing) stops every call by name, as the unanswered import did before. Nothing is read from the host here.
 *
 * Learn (WinVerifyTrust): "If the trust provider verifies that the subject is trusted for the specified action, the return value is zero. No other value
 * besides zero should be considered a successful return."; (WINTRUST_DATA) StateAction VERIFY "The hWVTStateData member will receive a handle to the state
 * data. This handle must be freed by specifying the WTD_STATEACTION_CLOSE action in a subsequent call."; CLOSE "Free the hWVTStateData member previously
 * allocated with the WTD_STATEACTION_VERIFY action."; (WINTRUST_FILE_INFO) pcwszFilePath "Full path and file name of the file to be verified. This parameter
 * cannot be NULL."; hFile and pgKnownSubject are optional. The request must not ask for more than the claim holds: revocation checking, a policy callback,
 * signature settings, a catalog or a URL reference stop by name. The value returned for CLOSE, and the contents of hWVTStateData after CLOSE, are not on the
 * pages: 0, and left as the caller has it (choices without a source).
 * Learn (CryptQueryObject): 11 arguments; "This parameter is a pointer to a null-terminated Unicode string that contains the path and name of the file to
 * query" (FILE); dwFlags "reserved for future use and must be set to zero"; phCertStore and phMsg receive handles that are freed with CertCloseStore and
 * CryptMsgClose; they and the three type outputs are optional. The numbers are those of wincrypt.h (the Learn page names the constants and gives no number;
 * a local mingw-w64 wincrypt.h was read): CERT_QUERY_OBJECT_FILE 1, CERT_QUERY_CONTENT_PKCS7_SIGNED_EMBED 10 (flag 1<<10), CERT_QUERY_FORMAT_BINARY 1 (flag 1<<1),
 * X509_ASN_ENCODING 1 | PKCS_7_ASN_ENCODING 0x10000. Only that one content/format combination is answered.
 * Learn (CryptMsgGetParam): CMSG_SIGNER_INFO_PARAM "pointer to a BYTE array to receive a CMSG_SIGNER_INFO structure. Returns information on a message
 * signer. This includes the issuer and serial number of the signer's certificate and authenticated and unauthenticated attributes"; pvData "can be NULL to
 * set the size"; pcbData is the size on entry and the number of bytes stored on return; ERROR_MORE_DATA "The specified buffer is not large enough". Only
 * dwVersion (1, CMSG_SIGNER_INFO_V1), Issuer and SerialNumber are filled (the claim holds nothing else); the algorithm identifiers, the encrypted hash and the
 * two attribute lists are zero. The guest reads only the 0x20 bytes from offset 8 (the Issuer and SerialNumber blobs). Learn (CERT_INFO): the serial number blob is
 * little-endian ("The least significant byte is the zero byte of the pbData member ... Leading 0x00 or 0xFF bytes are removed"); the claim's serial is
 * big-endian and is reversed here.
 * Learn (CertFindCertificateInStore): CERT_FIND_SUBJECT_CERT "Data type of pvFindPara: CERT_INFO structure. Searches for a certificate with both an issuer and
 * a serial number that match the issuer and serial number in the CERT_INFO structure"; no match: NULL, GetLastError CRYPT_E_NOT_FOUND (0x80092004 in
 * winerror.h); a non-NULL result "must be freed by CertFreeCertificateContext". The CERT_CONTEXT returned has dwCertEncodingType, hCertStore and nothing
 * else (the claim holds no certificate): pbCertEncoded NULL, cbCertEncoded 0, pCertInfo NULL.
 * Learn (CertGetNameStringW): CERT_NAME_SIMPLE_DISPLAY_TYPE (4) "Iterates through ... the first occurrence of: szOID_COMMON_NAME, ..."; the return value is the
 * number of characters including the terminating zero, and "If pszNameString is NULL or cchNameString is zero, returns the required size of the destination
 * string (including the terminating NULL character)". A buffer that is too small is not defined: stops. Learn (CertFreeCertificateContext): "always returns
 * nonzero". (CertCloseStore): flags 0 "close the store with memory remaining allocated for contexts that have not been freed" (TRUE). (CryptMsgClose): nonzero.
 * Tokens are never reused; a freed or foreign handle stops by name. */
#define TRUST_MAX_CLAIMS 8u
#define TRUST_MAX_OBJS   64u

#define TRUST_KIND_STATE 1
#define TRUST_KIND_STORE 2
#define TRUST_KIND_MSG   3
#define TRUST_KIND_CERT  4

#define WTD_STATEACTION_IGNORE 0u
#define WTD_STATEACTION_VERIFY 1u
#define WTD_STATEACTION_CLOSE  2u
#define WINTRUST_DATA_SIZE_X64 0x58u
#define WINTRUST_FILE_INFO_SIZE_X64 0x20u
#define CMSG_SIGNER_INFO_SIZE_X64 136u
#define CERT_CONTEXT_SIZE_X64 40u
#define ENC_X509_PKCS7 0x10001u
#define CERT_FIND_SUBJECT_CERT_ 0xB0000u
#define CERT_NAME_SIMPLE_DISPLAY_TYPE_ 4u
#define CMSG_SIGNER_INFO_PARAM_ 6u
#define ERR_CRYPT_E_NOT_FOUND 0x80092004u

typedef struct {
    char *path, *row, *why, *cn;
    uint8_t *issuer, *serial;     /* serial: unsigned big-endian, no leading zero byte except for the value 0 */
    size_t issuer_len, serial_len;
    int established;
} trust_claim;

typedef struct {
    int kind;
    int live;
    int claim;
    uint64_t token;
    uint64_t store;               /* a certificate context: the store it was found in */
} trust_obj;

static trust_claim trust_claims[TRUST_MAX_CLAIMS];
static size_t trust_nclaims;
static trust_obj trust_objs[TRUST_MAX_OBJS];
static size_t trust_nobjs;
static uint64_t trust_next_token;

static void trust_stop(const char *api, const char *fmt, ...) __attribute__((noreturn, format(printf, 2, 3)));
static void trust_stop(const char *api, const char *fmt, ...)
{
    static char msg[640];
    va_list ap;

    va_start(ap, fmt);
    vsnprintf(msg, sizeof msg, fmt, ap);
    va_end(ap);
    ss_stop(api, msg);
}

static uint8_t *trust_dup(const void *p, size_t n)
{
    uint8_t *q = malloc(n ? n : 1);

    if (!q) ss_stop("authenticode claims", "out of memory");
    if (n) memcpy(q, p, n);
    return q;
}

static int trust_ieq_ascii(const char *a, const char *b)
{
    for (; *a && *b; a++, b++) {
        char x = *a, y = *b;
        if (x >= 'A' && x <= 'Z') x = (char)(x + 32);
        if (y >= 'A' && y <= 'Z') y = (char)(y + 32);
        if (x != y) return 0;
    }
    return *a == *b;
}

int ss_trust_claim_add(const ss_trust_claim *c)
{
    size_t i, n;
    trust_claim *t;

    if (!c || !c->guest_path || !c->row || !c->signer_cn || !c->why) return -1;
    n = strlen(c->guest_path);
    if (n < 1 || n > 259) return -1;
    for (i = 0; i < n; i++)
        if ((unsigned char)c->guest_path[i] < 0x20 || (unsigned char)c->guest_path[i] > 0x7E) return -1;
    n = strlen(c->signer_cn);
    if (n > 200) return -1;
    for (i = 0; i < n; i++)
        if ((unsigned char)c->signer_cn[i] < 0x20 || (unsigned char)c->signer_cn[i] > 0x7E) return -1;
    if (c->established && (n == 0 || !c->issuer_der || c->issuer_len == 0 || !c->serial_be || c->serial_len == 0)) return -1;
    if (c->issuer_len > 1024 || c->serial_len > 64) return -1;
    if (trust_nclaims >= TRUST_MAX_CLAIMS) return -1;
    for (i = 0; i < trust_nclaims; i++)
        if (trust_ieq_ascii(trust_claims[i].path, c->guest_path)) return -1;
    t = &trust_claims[trust_nclaims];
    t->path = (char *)trust_dup(c->guest_path, strlen(c->guest_path) + 1);
    t->row = (char *)trust_dup(c->row, strlen(c->row) + 1);
    t->why = (char *)trust_dup(c->why, strlen(c->why) + 1);
    t->cn = (char *)trust_dup(c->signer_cn, strlen(c->signer_cn) + 1);
    t->issuer = trust_dup(c->issuer_der, c->issuer_len);
    t->issuer_len = c->issuer_len;
    t->serial = trust_dup(c->serial_be, c->serial_len);
    t->serial_len = c->serial_len;
    t->established = c->established ? 1 : 0;
    trust_nclaims++;
    return 0;
}

size_t ss_trust_claim_count(void) { return trust_nclaims; }

unsigned ss_trust_states_live(void)
{
    unsigned n = 0;
    size_t i;

    for (i = 0; i < trust_nobjs; i++)
        if (trust_objs[i].kind == TRUST_KIND_STATE && trust_objs[i].live) n++;
    return n;
}

unsigned ss_trust_objects_live(void)
{
    unsigned n = 0;
    size_t i;

    for (i = 0; i < trust_nobjs; i++)
        if (trust_objs[i].kind != TRUST_KIND_STATE && trust_objs[i].live) n++;
    return n;
}

static trust_obj *trust_new(const char *api, int kind, int claim, uint64_t token)
{
    trust_obj *o;

    if (trust_nobjs >= TRUST_MAX_OBJS) ss_stop(api, "too many WinVerifyTrust states and crypt32 objects in one run (the table holds 64; tokens are never reused)");
    o = &trust_objs[trust_nobjs++];
    o->kind = kind;
    o->live = 1;
    o->claim = claim;
    o->token = token;
    o->store = 0;
    return o;
}

static uint64_t trust_new_token(void)
{
    trust_next_token++;
    return SS_TRUST_HANDLE_BASE + 4u * trust_next_token;
}

/* The live object of this kind with this token; a handle that was closed, never issued or of another kind stops. */
static trust_obj *trust_get(const char *api, int kind, uint64_t token, const char *what)
{
    size_t i;

    for (i = 0; i < trust_nobjs; i++) {
        if (trust_objs[i].token != token || trust_objs[i].kind != kind) continue;
        if (!trust_objs[i].live) trust_stop(api, "%s %#llx was already closed or freed (the pages do not define a second close; decision 0117)", what, (unsigned long long)token);
        return &trust_objs[i];
    }
    trust_stop(api, "%s %#llx was not issued by this runtime (decision 0117)", what, (unsigned long long)token);
}

/* The claim for the guest path at `guest` (UTF-16, NUL-terminated). A path that is not in the table, and a claim that is not established, stop by name. */
static int trust_claim_for(const char *api, uint64_t guest)
{
    size_t len, i, k;
    uint16_t *w = ss_w_read_alloc(api, guest, 1024, &len);
    char *a;

    a = malloc(len + 1);
    if (!a) ss_stop(api, "out of memory");
    for (i = 0; i < len; i++) a[i] = w[i] < 0x80 ? (char)w[i] : '?';
    a[len] = 0;
    free(w);
    for (k = 0; k < trust_nclaims; k++) {
        if (!trust_ieq_ascii(trust_claims[k].path, a)) continue;
        if (!trust_claims[k].established)
            trust_stop(api, "the table of authenticode claims has the row '%s' for %s, but the row is not established: %s (decision 0117; no signature is claimed for this file)",
                       trust_claims[k].row, trust_claims[k].path, trust_claims[k].why);
        free(a);
        return (int)k;
    }
    if (trust_nclaims == 0)
        trust_stop(api, "no file is vouched for: the table of authenticode claims is empty (a build without SS_FRUITY or without SS_AUTH_CLAIMS; decision 0117), so the signature of '%s' is not answered", a);
    trust_stop(api, "the path '%s' is not in the table of authenticode claims (%zu claim(s); decision 0117): nothing is known about this file's signature", a, trust_nclaims);
}

static int trust_guid_is_generic_verify_v2(uint64_t g)
{
    static const uint8_t d4[8] = { 0x8C, 0xC2, 0x00, 0xC0, 0x4F, 0xC2, 0x95, 0xEE };
    unsigned i;

    if (ss_ld(g, 4) != 0x00AAC56Bu || ss_ld(g + 4, 2) != 0xCD44u || ss_ld(g + 6, 2) != 0x11D0u) return 0;
    for (i = 0; i < 8; i++)
        if (ss_ld(g + 8 + i, 1) != d4[i]) return 0;
    return 1;
}

void ss_imp_WinVerifyTrust(void)
{
    static const char api[] = "WinVerifyTrust";
    uint64_t action = R[2], data = R[8], file, state_h;
    uint32_t sa;
    int claim;

    if (trust_nclaims == 0)
        ss_stop(api, "no file is vouched for: the table of authenticode claims is empty (a build without SS_FRUITY or without SS_AUTH_CLAIMS; decision 0117)");
    if (action == 0) ss_stop(api, "pgActionID is NULL: the page does not define it (decision 0117)");
    if (!trust_guid_is_generic_verify_v2(action)) ss_stop(api, "pgActionID is not WINTRUST_ACTION_GENERIC_VERIFY_V2 {00AAC56B-CD44-11D0-8CC2-00C04FC295EE}: no other action is modelled (decision 0117)");
    if (data == 0) ss_stop(api, "pWVTData is NULL: the page does not define it (decision 0117)");
    if (ss_ld(data, 4) != WINTRUST_DATA_SIZE_X64) trust_stop(api, "WINTRUST_DATA.cbStruct is %#llx, not 0x58 (the 64-bit structure; decision 0117)", (unsigned long long)ss_ld(data, 4));
    if (ss_ld(data + 8, 8) != 0) ss_stop(api, "pPolicyCallbackData is not NULL: a policy-specific request is not modelled (decision 0117)");
    if (ss_ld(data + 16, 8) != 0) ss_stop(api, "pSIPClientData is not NULL: not modelled (decision 0117)");
    if (ss_ld(data + 24, 4) < 1 || ss_ld(data + 24, 4) > 4) ss_stop(api, "dwUIChoice is not one of the values 1..4 of the page (decision 0117)");
    if (ss_ld(data + 28, 4) != 0) ss_stop(api, "fdwRevocationChecks asks for revocation checking: the claims table has no revocation result (decision 0117)");
    if (ss_ld(data + 32, 4) != 1) ss_stop(api, "dwUnionChoice is not WTD_CHOICE_FILE: only a file is modelled (decision 0117)");
    if (ss_ld(data + 64, 8) != 0) ss_stop(api, "pwszURLReference is not NULL: the page says it is reserved (decision 0117)");
    if (ss_ld(data + 72, 4) != 0 && ss_ld(data + 72, 4) != 0x10u) ss_stop(api, "dwProvFlags is neither 0 nor WTD_REVOCATION_CHECK_NONE: other flags change what is verified and are not modelled (decision 0117)");
    if (ss_ld(data + 80, 8) != 0) ss_stop(api, "pSignatureSettings is not NULL: not modelled (decision 0117)");
    sa = (uint32_t)ss_ld(data + 48, 4);
    state_h = ss_ld(data + 56, 8);
    if (sa == WTD_STATEACTION_CLOSE) {
        trust_obj *o = trust_get(api, TRUST_KIND_STATE, state_h, "the WinVerifyTrust state handle");

        o->live = 0;
        R[0] = 0;
        return;
    }
    if (sa != WTD_STATEACTION_VERIFY && sa != WTD_STATEACTION_IGNORE) ss_stop(api, "dwStateAction is not WTD_STATEACTION_IGNORE, VERIFY or CLOSE: the catalog actions are not modelled (decision 0117)");
    if (sa == WTD_STATEACTION_VERIFY && state_h != 0) ss_stop(api, "dwStateAction is VERIFY and hWVTStateData is not NULL: a state is already attached (the page does not define it; decision 0117)");
    file = ss_ld(data + 40, 8);
    if (file == 0) ss_stop(api, "pFile is NULL for WTD_CHOICE_FILE: the page does not define it (decision 0117)");
    if (ss_ld(file, 4) != WINTRUST_FILE_INFO_SIZE_X64) ss_stop(api, "WINTRUST_FILE_INFO.cbStruct is not 0x20 (the 64-bit structure; decision 0117)");
    if (ss_ld(file + 8, 8) == 0) ss_stop(api, "pcwszFilePath is NULL: the page says it cannot be (decision 0117)");
    if (ss_ld(file + 16, 8) != 0) ss_stop(api, "WINTRUST_FILE_INFO.hFile is not NULL: a file handle is not modelled (decision 0117)");
    if (ss_ld(file + 24, 8) != 0) ss_stop(api, "WINTRUST_FILE_INFO.pgKnownSubject is not NULL: not modelled (decision 0117)");
    claim = trust_claim_for(api, ss_ld(file + 8, 8));
    if (sa == WTD_STATEACTION_VERIFY) {
        uint64_t tok = trust_new_token();

        trust_new(api, TRUST_KIND_STATE, claim, tok);
        ss_st(data + 56, 8, tok);
    }
    R[0] = 0;
}

void ss_imp_CryptQueryObject(void)
{
    static const char api[] = "CryptQueryObject";
    uint64_t pencoding = ss_arg(6), pcontent = ss_arg(7), pformat = ss_arg(8), pstore = ss_arg(9), pmsg = ss_arg(10), pctx = ss_arg(11);
    int claim;
    uint64_t st = 0, ms = 0;

    if ((uint32_t)R[1] != 1u) ss_stop(api, "dwObjectType is not CERT_QUERY_OBJECT_FILE: a blob is not modelled (decision 0117)");
    if (R[2] == 0) ss_stop(api, "pvObject is NULL for CERT_QUERY_OBJECT_FILE: the page does not define it (decision 0117)");
    if ((uint32_t)R[8] != (1u << 10)) ss_stop(api, "dwExpectedContentTypeFlags is not CERT_QUERY_CONTENT_FLAG_PKCS7_SIGNED_EMBED only: no other content type is modelled (decision 0117)");
    if ((uint32_t)R[9] != (1u << 1)) ss_stop(api, "dwExpectedFormatTypeFlags is not CERT_QUERY_FORMAT_FLAG_BINARY only: no other format is modelled (decision 0117)");
    if ((uint32_t)ss_arg(5) != 0) ss_stop(api, "dwFlags is not zero: the page says it is reserved (decision 0117)");
    if (pctx != 0) ss_stop(api, "ppvContext is not NULL: the context for an embedded PKCS #7 message is not modelled (decision 0117)");
    claim = trust_claim_for(api, R[2]);
    if (pstore) {
        trust_obj *o = trust_new(api, TRUST_KIND_STORE, claim, trust_new_token());
        st = o->token;
    }
    if (pmsg) {
        trust_obj *o = trust_new(api, TRUST_KIND_MSG, claim, trust_new_token());
        ms = o->token;
    }
    if (pencoding) ss_st(pencoding, 4, ENC_X509_PKCS7);
    if (pcontent) ss_st(pcontent, 4, 10u);   /* CERT_QUERY_CONTENT_PKCS7_SIGNED_EMBED */
    if (pformat) ss_st(pformat, 4, 1u);      /* CERT_QUERY_FORMAT_BINARY */
    if (pstore) ss_st(pstore, 8, st);
    if (pmsg) ss_st(pmsg, 8, ms);
    R[0] = 1;
}

static size_t trust_pad8(size_t n) { return (n + 7u) & ~(size_t)7u; }

static void trust_put_bytes(uint64_t dst, const uint8_t *src, size_t n)
{
    size_t i;

    for (i = 0; i < n; i++) ss_st(dst + i, 1, src[i]);
}

/* The serial number as CERT_INFO holds it: little-endian, no most-significant 0x00 bytes (a value of 0 keeps one byte). */
static size_t trust_serial_le(const trust_claim *c, uint8_t *out)
{
    size_t n = c->serial_len, i;

    for (i = 0; i < n; i++) out[i] = c->serial[n - 1 - i];
    while (n > 1 && out[n - 1] == 0) n--;
    return n;
}

void ss_imp_CryptMsgGetParam(void)
{
    static const char api[] = "CryptMsgGetParam";
    uint64_t pdata = R[9], pcb = ss_arg(5);
    trust_obj *m = trust_get(api, TRUST_KIND_MSG, R[1], "the message handle");
    const trust_claim *c = &trust_claims[m->claim];
    uint8_t ser[64];
    size_t sl, need, off_i, off_s;

    if ((uint32_t)R[2] != CMSG_SIGNER_INFO_PARAM_) ss_stop(api, "dwParamType is not CMSG_SIGNER_INFO_PARAM: no other parameter is modelled (decision 0117)");
    if ((uint32_t)R[8] != 0) ss_stop(api, "dwIndex is not 0: the claim names one signer (the page lists CRYPT_E_INVALID_INDEX, whose number it does not give; decision 0117)");
    if (pcb == 0) ss_stop(api, "pcbData is NULL: the page does not define it (decision 0117)");
    sl = trust_serial_le(c, ser);
    off_i = CMSG_SIGNER_INFO_SIZE_X64;
    off_s = off_i + trust_pad8(c->issuer_len);
    need = off_s + trust_pad8(sl);
    if (pdata == 0) {
        ss_st(pcb, 4, need);
        R[0] = 1;
        return;
    }
    if (ss_ld(pcb, 4) < need) {
        ss_st(pcb, 4, need);
        ss_set_last_error(SS_W32_ERR_MORE_DATA);
        R[0] = 0;
        return;
    }
    {
        size_t i;

        for (i = 0; i < need; i++) ss_st(pdata + i, 1, 0);
    }
    ss_st(pdata, 4, 1u);                         /* dwVersion = CMSG_SIGNER_INFO_V1 */
    ss_st(pdata + 8, 4, c->issuer_len);          /* Issuer: CERT_NAME_BLOB */
    ss_st(pdata + 16, 8, pdata + off_i);
    ss_st(pdata + 24, 4, sl);                    /* SerialNumber: CRYPT_INTEGER_BLOB */
    ss_st(pdata + 32, 8, pdata + off_s);
    trust_put_bytes(pdata + off_i, c->issuer, c->issuer_len);
    trust_put_bytes(pdata + off_s, ser, sl);
    ss_st(pcb, 4, need);
    R[0] = 1;
}

static int trust_blob_matches_serial(uint64_t blob, const trust_claim *c)
{
    uint8_t mine[64], theirs[64];
    size_t n = trust_serial_le(c, mine), tn = ss_ld(blob, 4), i;
    uint64_t p = ss_ld(blob + 8, 8);

    if (tn > sizeof theirs || (tn != 0 && p == 0)) return 0;
    for (i = 0; i < tn; i++) theirs[i] = (uint8_t)ss_ld(p + i, 1);
    while (tn > 0 && theirs[tn - 1] == 0) tn--;
    while (n > 0 && mine[n - 1] == 0) n--;
    return n == tn && memcmp(mine, theirs, n) == 0;
}

static int trust_blob_matches_issuer(uint64_t blob, const trust_claim *c)
{
    size_t tn = ss_ld(blob, 4), i;
    uint64_t p = ss_ld(blob + 8, 8);

    if (tn != c->issuer_len || p == 0) return 0;
    for (i = 0; i < tn; i++)
        if ((uint8_t)ss_ld(p + i, 1) != c->issuer[i]) return 0;
    return 1;
}

void ss_imp_CertFindCertificateInStore(void)
{
    static const char api[] = "CertFindCertificateInStore";
    uint64_t para = ss_arg(5), prev = ss_arg(6), mem;
    trust_obj *s = trust_get(api, TRUST_KIND_STORE, R[1], "the certificate store handle");
    const trust_claim *c = &trust_claims[s->claim];
    trust_obj *o;

    if ((uint32_t)R[2] != ENC_X509_PKCS7) ss_stop(api, "dwCertEncodingType is not X509_ASN_ENCODING | PKCS_7_ASN_ENCODING (decision 0117)");
    if ((uint32_t)R[8] != 0) ss_stop(api, "dwFindFlags is not zero: not modelled (decision 0117)");
    if ((uint32_t)R[9] != CERT_FIND_SUBJECT_CERT_) ss_stop(api, "dwFindType is not CERT_FIND_SUBJECT_CERT: no other search is modelled (decision 0117)");
    if (para == 0) ss_stop(api, "pvFindPara is NULL for CERT_FIND_SUBJECT_CERT: the page does not define it (decision 0117)");
    if (prev != 0) ss_stop(api, "pPrevCertContext is not NULL: continuing a search is not modelled (decision 0117)");
    /* CERT_INFO (x64): SerialNumber at +8 (cbData, pbData at +16), Issuer at +0x30 (cbData, pbData at +0x38) */
    if (!trust_blob_matches_issuer(para + 0x30, c) || !trust_blob_matches_serial(para + 8, c)) {
        ss_set_last_error(ERR_CRYPT_E_NOT_FOUND);
        R[0] = 0;
        return;
    }
    mem = (uint64_t)(uintptr_t)calloc(1, CERT_CONTEXT_SIZE_X64);
    if (!mem) ss_stop(api, "out of memory");
    ss_st(mem, 4, ENC_X509_PKCS7);               /* dwCertEncodingType; pbCertEncoded, cbCertEncoded, pCertInfo stay 0 (the claim holds no certificate) */
    ss_st(mem + 32, 8, s->token);                /* hCertStore */
    o = trust_new(api, TRUST_KIND_CERT, s->claim, mem);
    o->store = s->token;
    R[0] = mem;
}

void ss_imp_CertGetNameStringW(void)
{
    static const char api[] = "CertGetNameStringW";
    uint64_t psz = ss_arg(5);
    uint32_t cch = (uint32_t)ss_arg(6);
    trust_obj *x = trust_get(api, TRUST_KIND_CERT, R[1], "the certificate context");
    const trust_claim *c = &trust_claims[x->claim];
    size_t len = strlen(c->cn), i;

    if ((uint32_t)R[2] != CERT_NAME_SIMPLE_DISPLAY_TYPE_) ss_stop(api, "dwType is not CERT_NAME_SIMPLE_DISPLAY_TYPE: no other name type is modelled (decision 0117)");
    if ((uint32_t)R[8] != 0) ss_stop(api, "dwFlags is not zero: CERT_NAME_ISSUER_FLAG and the others are not modelled (decision 0117)");
    if (R[9] != 0) ss_stop(api, "pvTypePara is not NULL: the page says it is not used for CERT_NAME_SIMPLE_DISPLAY_TYPE (decision 0117)");
    if (len == 0) ss_stop(api, "the claim has no common name (the first of CN, OU, O, E is not modelled; decision 0117)");
    if (psz == 0 || cch == 0) {
        R[0] = len + 1;
        return;
    }
    if (cch < len + 1) ss_stop(api, "cchNameString is smaller than the name: the page does not define a truncated result (decision 0117)");
    for (i = 0; i < len; i++) ss_st(psz + 2 * i, 2, (unsigned char)c->cn[i]);
    ss_st(psz + 2 * len, 2, 0);
    R[0] = len + 1;
}

void ss_imp_CertFreeCertificateContext(void)
{
    static const char api[] = "CertFreeCertificateContext";
    trust_obj *x;

    if (R[1] == 0) {
        R[0] = 1;
        return;
    }
    x = trust_get(api, TRUST_KIND_CERT, R[1], "the certificate context");
    x->live = 0;
    R[0] = 1;
}

void ss_imp_CertCloseStore(void)
{
    static const char api[] = "CertCloseStore";
    trust_obj *s = trust_get(api, TRUST_KIND_STORE, R[1], "the certificate store handle");

    if ((uint32_t)R[2] != 0) ss_stop(api, "dwFlags is not zero: CERT_CLOSE_STORE_CHECK_FLAG and FORCE_FLAG are not modelled (decision 0117)");
    s->live = 0;
    R[0] = 1;
}

void ss_imp_CryptMsgClose(void)
{
    static const char api[] = "CryptMsgClose";
    trust_obj *m = trust_get(api, TRUST_KIND_MSG, R[1], "the message handle");

    m->live = 0;
    R[0] = 1;
}

static ss_node *find_file_path(const char *api, const uint16_t *wpath)
{
    vpath v;
    ss_node *n, *par;
    uint32_t st;

    if (parse_path(api, (uint64_t)(uintptr_t)wpath, 0, &v)) {
        vp_free(&v);
        return NULL;
    }
    st = lookup(api, &v, &n, &par);
    vp_free(&v);
    return st || n->is_dir ? NULL : n;
}

int ss_vfs_path_read(const uint16_t *wpath, uint64_t off, void *dst, size_t len, uint64_t *size)
{
    static const char api[] = "ss_vfs_path_read";
    ss_node *n = find_file_path(api, wpath);
    int result;
    if (!n) return 0;
    *size = n->size;
    result = node_read(api, n, off, dst, len);
    if (len && n->host && !n->opens && host_io.close) (void)host_io.close(host_ctx, n->host - 1u, 0);
    return result;
}

int ss_vfs_peek_file(const uint16_t *wpath, const uint8_t **data, uint64_t *size)
{
    static const char api[] = "ss_vfs_peek_file";
    ss_node *n = find_file_path(api, wpath);
    if (!n || node_is_streamed(n) || !node_materialize(api, n)) return 0;
    *data = n->data;
    *size = n->size;
    return 1;
}

/* Decision 0193 (fpick1, PROVISIONAL), for the browser file dialog bridge (ss_filedlg.c): files that the USER chose in the page are put on the virtual volume from the host side, and a file
 * that the engine saved is looked at. Nothing here is reached by the guest's own calls, and nothing changes for a build that does not call it. */

/* The naming rules of check_component, answered instead of stopped (the name comes from a person's file system, not from the guest). */
static int put_name_ok(const uint16_t *c, size_t cl)
{
    size_t k;
    if (cl == 0 || cl > MAX_COMPONENT) return 0;
    for (k = 0; k < cl; k++) {
        uint16_t ch = c[k];
        if (ch < 32 || ch == '<' || ch == '>' || ch == '"' || ch == '|' || ch == ':' || ch == '*' || ch == '?' || ch == '/' || ch == '\\') return 0;
    }
    if (c[cl - 1] == ' ' || c[cl - 1] == '.') return 0;
    if ((cl == 1 && c[0] == '.') || (cl == 2 && c[0] == '.' && c[1] == '.')) return 0;
    return !is_device(c, cl);
}

/* Walks (and with `make` creates) the directories of "C:\a\b\...". `want_leaf` = the last component is a file name that the caller handles: *leaf / *leaf_len say where it starts and the node returned is its
 * directory. Returns the directory node, or NULL: *err = 1 invalid path, 5 a component is a file. */
static ss_node *put_walk(const uint16_t *w, int want_leaf, const uint16_t **leaf, size_t *leaf_len, int *err)
{
    size_t len = 0, i = 3;
    ss_node *cur = &root_node;

    *err = 0;
    while (w[len]) len++;
    if (len < 3 || len > MAX_PATH_UNITS || ss_w_fold(w[0]) != 'c' || w[1] != ':' || w[2] != '\\') { *err = 1; return NULL; }
    while (i < len) {
        size_t j = i, cl;
        ss_node *k;
        while (j < len && w[j] != '\\') j++;
        cl = j - i;
        if (!put_name_ok(w + i, cl)) { *err = 1; return NULL; }
        if (want_leaf && j == len) { *leaf = w + i; *leaf_len = cl; return cur; }
        k = find_kid(cur, w + i, cl);
        if (k == NULL) k = node_new(cur, w + i, cl, 1, 0);
        else if (!k->is_dir) { *err = 5; return NULL; }
        cur = k;
        i = j + 1;
    }
    if (want_leaf) { *err = 1; return NULL; }   /* "C:\" or a trailing separator: no file name */
    return cur;
}

/* Creates the directory "C:\a\b" and the ones above it. 0 done (or it existed), 1 invalid path, 5 a component is a file. */
int ss_vfs_make_dirs(const uint16_t *wdir)
{
    int err;
    (void)put_walk(wdir, 0, NULL, NULL, &err);
    return err;
}

/* Puts a file on the volume: the path "C:\dir\name" (missing directories are created), the content `data` (size bytes, from malloc: THE VOLUME TAKES IT OVER, also when the call fails; NULL with size 0 is an empty file).
 * An existing file with no open handle is replaced. 0 done; 1 invalid path; 2 the target is a directory; 3 the target is open; 4 larger than the volume's 256 MiB limit; 5 a directory component is a file. */
int ss_vfs_put_file(const uint16_t *wpath, uint8_t *data, uint64_t size)
{
    const uint16_t *leaf = NULL;
    size_t leaf_len = 0;
    int err;
    ss_node *dir, *n;

    if (size > MAX_RESIDENT_BYTES) { free(data); return 4; }
    dir = put_walk(wpath, 1, &leaf, &leaf_len, &err);
    if (dir == NULL) { free(data); return err; }
    n = find_kid(dir, leaf, leaf_len);
    if (n != NULL && n->is_dir) { free(data); return 2; }
    if (n != NULL && (n->opens || n->pending)) { free(data); return 3; }
    if (n == NULL) n = node_new(dir, leaf, leaf_len, 0, 0);
    else { free(n->data); n->wt = n->at = tick(); }
    n->lazy = 0;   /* an eager file replaces a lazy one of the same path (the seed wins) */
    n->lazy_off = 0;
    n->host = 0;   /* nor a streamed one (its host file is left to the caller) */
    n->data = size ? data : NULL;
    if (!size) free(data);
    n->size = n->cap = size;
    return 0;
}

/* The state of a file of the volume, by its UTF-16 guest path: 1 and the size, the number of open handles, the last-write time (FILETIME ticks) and the bytes (valid until the next write; NULL for size 0, and for a lazy
 * file over the 256 MiB limit, whose bytes stay on the host and are not copied); 0 when the path is not a file or does not exist. The path comes from the caller's own record (a path the engine was handed), so a malformed
 * one stops by name as everywhere else in this file. */
int ss_vfs_file_state(const uint16_t *wpath, uint64_t *size, unsigned *opens, uint64_t *wt, const uint8_t **data)
{
    static const char api[] = "ss_vfs_file_state";
    vpath v;
    ss_node *n, *par;
    uint32_t st;

    if (parse_path(api, (uint64_t)(uintptr_t)wpath, 0, &v)) {
        vp_free(&v);
        return 0;
    }
    st = lookup(api, &v, &n, &par);
    vp_free(&v);
    if (st || n->is_dir) return 0;
    if (data && !n->host && (!n->lazy || n->size <= MAX_RESIDENT_BYTES)) node_materialize(api, n);
    *size = n->size;
    *opens = n->opens;
    *wt = n->wt;
    if (data) *data = n->lazy || n->host ? NULL : n->data;
    return n->host ? (n->host_failed ? 3 : 2) : 1;
}

/* Decision 0314 (PROVISIONAL): lazy files of the install tree. Called by the harness (harness/vfs_lazy.h) before the guest runs, not by the guest. The read function and the streams are described in ss_vfs.h. A file or directory made here
 * does not move the volume's virtual clock (the tree has 29,000 entries; the times of files the guest creates must not depend on how many there are). */
void ss_vfs_lazy_set_reader(ss_vfs_lazy_read_fn fn, void *ctx)
{
    lazy_read_fn = fn;
    lazy_read_ctx = ctx;
}

int ss_vfs_lazy_add_stream(uint64_t logical)
{
    if (n_lazy_streams == LAZY_MAX_STREAMS) return -1;
    lazy_logical[n_lazy_streams] = logical;
    return (int)n_lazy_streams++;
}

int ss_vfs_put_lazy_file(const uint16_t *wpath, unsigned stream, uint64_t off, uint64_t size, uint32_t attrs, uint64_t filetime)
{
    const uint16_t *leaf = NULL;
    size_t leaf_len = 0;
    int err;
    uint64_t vtime_saved = vtime_now;
    ss_node *dir, *n;

    if (size && (stream >= n_lazy_streams || off > lazy_logical[stream] || size > lazy_logical[stream] - off)) return 6;
    dir = put_walk(wpath, 1, &leaf, &leaf_len, &err);
    if (dir == NULL) { vtime_now = vtime_saved; return err; }
    n = find_kid(dir, leaf, leaf_len);
    if (n != NULL) { vtime_now = vtime_saved; return n->is_dir ? 2 : 7; }
    n = node_new(dir, leaf, leaf_len, 0, attrs & (ATTR_READONLY | ATTR_HIDDEN | ATTR_SYSTEM | ATTR_ARCHIVE));
    n->ct = n->at = n->wt = filetime;
    n->size = size;
    if (size) {
        n->lazy = stream + 1u;
        n->lazy_off = off;
    }
    vtime_now = vtime_saved;
    return 0;
}

int ss_vfs_put_dir(const uint16_t *wdir, uint32_t attrs, uint64_t filetime)
{
    int err;
    uint64_t vtime_saved = vtime_now;
    ss_node *d = put_walk(wdir, 0, NULL, NULL, &err);

    vtime_now = vtime_saved;
    if (d == NULL) return err;
    if (d != &root_node) {
        d->bits = attrs & (ATTR_READONLY | ATTR_HIDDEN | ATTR_SYSTEM | ATTR_ARCHIVE);
        d->ct = d->at = d->wt = filetime;
    }
    return 0;
}

/* Issue #2250: a streamed user file (ss_vfs.h). Its node has no bytes in the volume; the times are given, the clock is not moved (as for a lazy file). */
int ss_vfs_put_host_file(const uint16_t *wpath, unsigned file, uint64_t size, uint32_t attrs, uint64_t filetime)
{
    const uint16_t *leaf = NULL;
    size_t leaf_len = 0;
    int err;
    uint64_t vtime_saved = vtime_now;
    ss_node *dir, *n;

    if (!host_set || file == (unsigned)-1) return 8;
    dir = put_walk(wpath, 1, &leaf, &leaf_len, &err);
    if (dir == NULL) { vtime_now = vtime_saved; return err; }
    n = find_kid(dir, leaf, leaf_len);
    if (n != NULL) {
        if (n->is_dir || n->pending ||
            (n->host ? n->host != file + 1u : n->opens || !under_profile(wpath, ss_w_len(wpath)))) {
            vtime_now = vtime_saved;
            return n->is_dir ? 2 : 7;
        }
        if (n->opens) { vtime_now = vtime_saved; return 0; }
        /* A saved profile file supersedes a profile default from the bootstrap. The install tree stays intact. */
        free(n->data);
        n->data = NULL;
        n->cap = n->lazy_off = 0;
        n->lazy = n->dirty = 0;
    } else n = node_new(dir, leaf, leaf_len, 0, attrs & (ATTR_READONLY | ATTR_HIDDEN | ATTR_SYSTEM | ATTR_ARCHIVE));
    n->ct = n->at = n->wt = filetime;
    n->size = size;
    n->host = file + 1u;
    vtime_now = vtime_saved;
    return 0;
}

static void lazy_count(const ss_node *n, uint64_t *files, uint64_t *bytes)
{
    size_t i;
    if (n->lazy) { (*files)++; *bytes += n->size; }
    for (i = 0; i < n->nkids; i++) lazy_count(n->kids[i], files, bytes);
}

uint64_t ss_vfs_lazy_files(uint64_t *bytes)
{
    uint64_t f = 0, b = 0;
    lazy_count(&root_node, &f, &b);
    if (bytes) *bytes = b;
    return f;
}
