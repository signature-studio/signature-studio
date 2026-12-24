/* Global memory, atoms, MulDiv and lstrlenW (docs/decisions/0024-apis-a3-a5-a13.md; the pages read are listed in
 * docs/investigations/apis-a3-a5-a13-run.md). Single guest thread. A case the Microsoft pages leave open stops the
 * run through ss_stop (ss_env.h); where a page says "the function fails" without naming the error code, the code
 * set here is a runtime choice and is marked "assumption". Nothing is read from the host. */
#define _GNU_SOURCE
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

#include "ss_runtime.h"
#include "ss_host.h"
#include "ss_futex.h"
#include "ss_imports.h"
#include "ss_env.h"
#include "ss_glob.h"

static uint32_t ss_glob_lock;

static void ss_glob_check_thread(const char *api)
{
    (void)api;
}

#define SS_ERR_NOT_ENOUGH_MEMORY 8u
#define SS_ERR_NOT_LOCKED        158u

/* ---- Global memory ----
 * MSDN (GlobalAlloc, GlobalFree, GlobalLock, GlobalUnlock). GMEM_FIXED (0, the default): the return value is a pointer
 * and the handle equals the pointer. GMEM_MOVEABLE: the return value is a handle to the object, translated with
 * GlobalLock; the handle is a token (SS_GLOBAL_HANDLE_BASE + 16 * (i + 1)) and the block is a host malloc block.
 * The page lists GMEM_MOVEABLE 0x2, GMEM_ZEROINIT 0x40, GHND 0x42, GPTR 0x40 and says the obsolete flags are
 * ignored without giving their numbers. The guest passes 0x2002 and 0x2042 (0x2000 is GMEM_DDESHARE/GMEM_SHARE in
 * the mingw-w64 winbase.h, an unofficial source); 0x2000 is therefore accepted and ignored, and any other bit stops. */
#define SS_GMEM_MOVEABLE 0x0002u
#define SS_GMEM_ZEROINIT 0x0040u
#define SS_GMEM_IGNORED  0x2000u

typedef struct {
    uint8_t *mem;       /* NULL for a zero-byte (discarded) object */
    uint64_t size;
    uint64_t cap;       /* bytes allocated at mem (0 when mem is NULL) */
    uint32_t lock;
    int live;
} ss_movable;

static ss_movable *mv;
static uint64_t mv_n, mv_cap, mv_live;

/* Live fixed blocks: an open-addressing set of pointers (0 empty, 1 deleted) with parallel allocation size. */
static uint64_t *fx_tab;
static uint64_t *fx_sz;
static uint64_t fx_cap, fx_used, fx_live;

static uint64_t fx_hash(uint64_t k) { return ((k >> 4) * UINT64_C(0x9E3779B97F4A7C15)) >> 20; }

static int fx_has(uint64_t k)
{
    uint64_t i, n;

    if (!fx_cap || k < 2) return 0;
    for (n = 0, i = fx_hash(k) & (fx_cap - 1); n < fx_cap; n++, i = (i + 1) & (fx_cap - 1)) {
        if (fx_tab[i] == 0) return 0;
        if (fx_tab[i] == k) return 1;
    }
    return 0;
}

static uint64_t fx_size_of(uint64_t k, int *found)
{
    uint64_t i, n;

    *found = 0;
    if (!fx_cap || k < 2) return 0;
    for (n = 0, i = fx_hash(k) & (fx_cap - 1); n < fx_cap; n++, i = (i + 1) & (fx_cap - 1)) {
        if (fx_tab[i] == 0) return 0;
        if (fx_tab[i] == k) {
            *found = 1;
            return fx_sz[i];
        }
    }
    return 0;
}

static void fx_insert_raw(uint64_t k, uint64_t sz)
{
    uint64_t i = fx_hash(k) & (fx_cap - 1);

    while (fx_tab[i] > 1) i = (i + 1) & (fx_cap - 1);
    if (fx_tab[i] == 0) fx_used++;
    fx_tab[i] = k;
    fx_sz[i] = sz;
    fx_live++;
}

static void fx_insert(uint64_t k, uint64_t sz)
{
    if ((fx_used + 1) * 2 > fx_cap) {
        uint64_t *old = fx_tab, *old_sz = fx_sz, oc = fx_cap, i;
        uint64_t nc = fx_cap ? fx_cap * 2 : 256;

        fx_tab = calloc(nc, sizeof *fx_tab);
        fx_sz = calloc(nc, sizeof *fx_sz);
        if (!fx_tab || !fx_sz) ss_stop("GlobalAlloc", "out of memory");
        fx_cap = nc;
        fx_used = fx_live = 0;
        for (i = 0; i < oc; i++)
            if (old[i] > 1) fx_insert_raw(old[i], old_sz[i]);
        free(old);
        free(old_sz);
    }
    fx_insert_raw(k, sz);
}

static void fx_remove(uint64_t k)
{
    uint64_t i, n;

    for (n = 0, i = fx_hash(k) & (fx_cap - 1); n < fx_cap; n++, i = (i + 1) & (fx_cap - 1)) {
        if (fx_tab[i] == k) {
            fx_tab[i] = 1;
            fx_sz[i] = 0;
            fx_live--;
            return;
        }
    }
}

uint64_t ss_glob_movable_count(void) { return mv_live; }
uint64_t ss_glob_fixed_count(void) { return fx_live; }

int ss_glob_fixed_size(uint64_t h, uint64_t *bytes)
{
    int found = 0;
    uint64_t sz;

    ss_spin_lock(&ss_glob_lock);
    sz = fx_size_of(h, &found);
    ss_spin_unlock(&ss_glob_lock);
    if (found) *bytes = sz;
    return found;
}

/* #1382: LocalAlloc and FormatMessageW (ALLOCATE_BUFFER) blocks are fixed blocks too: on Windows the local and the global fixed blocks are one heap. */
void ss_glob_fixed_add(void *p)
{
    if (!p) return;
    ss_spin_lock(&ss_glob_lock);
    fx_insert((uint64_t)(uintptr_t)p, 0);
    ss_spin_unlock(&ss_glob_lock);
}

/* Frees the live fixed block h and returns 1; a value that is not a live fixed block frees nothing and returns 0 (the heap's free is not called with it). */
int ss_glob_fixed_release(uint64_t h)
{
    ss_spin_lock(&ss_glob_lock);
    if (!fx_has(h)) {
        ss_spin_unlock(&ss_glob_lock);
        return 0;
    }
    fx_remove(h);
    ss_spin_unlock(&ss_glob_lock);
    free((void *)(uintptr_t)h);
    return 1;
}

/* The live movable object of a handle, or NULL when the value is not a movable handle that is live. */
static ss_movable *mv_of(uint64_t h)
{
    uint64_t off, i;

    if (h <= SS_GLOBAL_HANDLE_BASE || h >= SS_GLOBAL_HANDLE_BASE + SS_GLOBAL_REGION_SIZE) return NULL;
    off = h - SS_GLOBAL_HANDLE_BASE;
    if (off % SS_GLOBAL_HANDLE_STEP) return NULL;
    i = off / SS_GLOBAL_HANDLE_STEP - 1;
    if (i >= mv_n || !mv[i].live) return NULL;
    return &mv[i];
}

/* For the clipboard (ss_clip.c, #1389): a GMEM_MOVEABLE object of `bytes` bytes copied from `src` (what GlobalAlloc with GMEM_MOVEABLE and a copy would give);
 * 0 when the host refuses the memory. The handle is one the guest may GlobalLock like any other. */
uint64_t ss_glob_movable_from(const void *src, uint64_t bytes)
{
    ss_movable *o;
    void *p;

    if (mv_n + 2 >= SS_GLOBAL_REGION_SIZE / SS_GLOBAL_HANDLE_STEP) ss_stop("GlobalAlloc", "movable handle region exhausted");
    p = !ss_host_size_fits(bytes) ? NULL : malloc((size_t)(bytes ? bytes : 1));
    if (!p) return 0;
    if (bytes) memcpy(p, src, (size_t)bytes);
    if (mv_n == mv_cap) {
        uint64_t nc = mv_cap ? mv_cap * 2 : 64;
        ss_movable *nm = realloc(mv, nc * sizeof *nm);

        if (!nm) ss_stop("GlobalAlloc", "out of memory");
        mv = nm;
        mv_cap = nc;
    }
    o = &mv[mv_n++];
    o->mem = p;
    o->size = bytes;
    o->cap = bytes ? bytes : 1;
    o->lock = 0;
    o->live = 1;
    mv_live++;
    return SS_GLOBAL_HANDLE_BASE + SS_GLOBAL_HANDLE_STEP * mv_n;
}

/* The bytes of a live movable object, read without a lock (the clipboard reads what SetClipboardData was given). False for any other handle. */
int ss_glob_movable_bytes(uint64_t h, const uint8_t **p, uint64_t *n)
{
    ss_movable *o = mv_of(h);

    if (!o || !o->mem) return 0;
    *p = (const uint8_t *)o->mem;
    *n = o->size;
    return 1;
}

/* 1 when h is a live movable object, a zero-byte one included (ss_glob_movable_bytes gives no bytes for that one); 0 for any other handle. */
int ss_glob_movable_live(uint64_t h)
{
    return mv_of(h) != NULL;
}

/* Sets the size of a live movable object to `bytes`: a grown object gets zero bytes at its end, a shrunk one keeps the bytes that are left (the stream of
 * ss_ole.c has no copy of its bytes, the object is its storage). The block moves only while the object is not locked: the guest holds the pointer that
 * GlobalLock returned, so a locked block keeps its address and is reused when it is large enough. False for any other handle, for a locked object that
 * would have to grow, or when the host refuses the memory; the object is then left as it was. */
int ss_glob_movable_resize(uint64_t h, uint64_t bytes)
{
    ss_movable *o;
    uint64_t need = bytes ? bytes : 1;
    int ok = 0;

    if (!ss_host_size_fits(bytes)) return 0;
    ss_spin_lock(&ss_glob_lock);
    o = mv_of(h);
    if (!o) goto done;
    if (need > o->cap) {
        uint8_t *p;

        if (o->lock) goto done;
        p = realloc(o->mem, (size_t)need);
        if (!p) goto done;
        o->mem = p;
        o->cap = need;
    }
    if (bytes > o->size) memset(o->mem + o->size, 0, (size_t)(bytes - o->size));
    o->size = bytes;
    ok = 1;
done:
    ss_spin_unlock(&ss_glob_lock);
    return ok;
}

/* Frees a movable object that the runtime made (ss_glob_movable_from). A handle that is not live is left alone. */
void ss_glob_movable_drop(uint64_t h)
{
    ss_movable *o = mv_of(h);

    if (!o) return;
    free(o->mem);
    o->mem = NULL;
    o->live = 0;
    mv_live--;
}

/* kernel32!GlobalAlloc: HGLOBAL GlobalAlloc(UINT uFlags rcx (ecx), SIZE_T dwBytes rdx). The page: zero flags is
 * GMEM_FIXED; GMEM_MOVEABLE with dwBytes 0 returns a handle to a discarded object; failure returns NULL and the code
 * is on GetLastError (the page names none; ERROR_NOT_ENOUGH_MEMORY 8 is an assumption, the only failure here is an
 * allocation that the host refuses). GMEM_FIXED with dwBytes 0 is not defined by the page: it is allocated as one
 * byte, the same choice as LocalAlloc. "Aligned on an 8-byte boundary": malloc gives 16. */
void ss_imp_GlobalAlloc(void)
{
    uint32_t flags = (uint32_t)R[1];
    uint64_t bytes = R[2];
    int movable = (flags & SS_GMEM_MOVEABLE) != 0, zero = (flags & SS_GMEM_ZEROINIT) != 0;
    void *p;

    ss_glob_check_thread("GlobalAlloc");
    if (flags & ~(SS_GMEM_MOVEABLE | SS_GMEM_ZEROINIT | SS_GMEM_IGNORED))
        ss_stop("GlobalAlloc", "uFlags has a bit that the page does not give a number for");
    if (movable) {
        ss_movable *o;
        uint64_t h;

        p = NULL;
        if (bytes != 0) {
            p = !ss_host_size_fits(bytes) ? NULL : zero ? calloc(1, (size_t)bytes) : malloc((size_t)bytes);
            if (!p) {
                ss_set_last_error(SS_ERR_NOT_ENOUGH_MEMORY);
                R[0] = 0;
                return;
            }
        }
        ss_spin_lock(&ss_glob_lock);
        if (mv_n + 2 >= SS_GLOBAL_REGION_SIZE / SS_GLOBAL_HANDLE_STEP) {
            ss_spin_unlock(&ss_glob_lock);
            free(p);
            ss_stop("GlobalAlloc", "movable handle region exhausted");
        }
        if (mv_n == mv_cap) {
            uint64_t nc = mv_cap ? mv_cap * 2 : 64;
            ss_movable *nm = realloc(mv, nc * sizeof *nm);

            if (!nm) {
                ss_spin_unlock(&ss_glob_lock);
                free(p);
                ss_stop("GlobalAlloc", "out of memory");
            }
            mv = nm;
            mv_cap = nc;
        }
        o = &mv[mv_n++];
        o->mem = p;
        o->size = bytes;
        o->cap = bytes;
        o->lock = 0;
        o->live = 1;
        mv_live++;
        h = SS_GLOBAL_HANDLE_BASE + SS_GLOBAL_HANDLE_STEP * mv_n;
        ss_spin_unlock(&ss_glob_lock);
        R[0] = h;
        return;
    }
    if (bytes == 0) bytes = 1;
    p = !ss_host_size_fits(bytes) ? NULL : zero ? calloc(1, (size_t)bytes) : malloc((size_t)bytes);
    if (!p) {
        ss_set_last_error(SS_ERR_NOT_ENOUGH_MEMORY);
        R[0] = 0;
        return;
    }
    ss_spin_lock(&ss_glob_lock);
    fx_insert((uint64_t)(uintptr_t)p, bytes);
    ss_spin_unlock(&ss_glob_lock);
    R[0] = (uint64_t)(uintptr_t)p;
}

/* kernel32!GlobalSize: SIZE_T GlobalSize(HGLOBAL hMem rcx). */
void ss_imp_GlobalSize(void)
{
    uint64_t h = R[1];
    ss_movable *o;
    int found = 0;
    uint64_t sz;

    ss_glob_check_thread("GlobalSize");
    if (h == 0) {
        ss_set_last_error(SS_W32_ERR_INVALID_HANDLE);
        R[0] = 0;
        return;
    }
    ss_spin_lock(&ss_glob_lock);
    o = mv_of(h);
    if (o) {
        sz = o->size;
        ss_spin_unlock(&ss_glob_lock);
        R[0] = sz;
        return;
    }
    sz = fx_size_of(h, &found);
    ss_spin_unlock(&ss_glob_lock);
    if (found) {
        R[0] = sz;
        return;
    }
    ss_set_last_error(SS_W32_ERR_INVALID_HANDLE);
    R[0] = 0;
}

/* kernel32!GlobalFree: HGLOBAL GlobalFree(HGLOBAL hMem rcx). Success returns NULL. A locked object is freed (page).
 * The parameter is annotated _Frees_ptr_opt_ on the page, so NULL is accepted; the page does not say what NULL
 * returns, and NULL (success) is returned without changing the last error (assumption). A value that is neither a
 * live fixed block nor a live movable handle (a handle already freed, a LocalAlloc block, a stray pointer) is not
 * defined by the page and stops the run. */
void ss_imp_GlobalFree(void)
{
    uint64_t h = R[1];
    ss_movable *o;
    void *to_free = NULL;

    ss_glob_check_thread("GlobalFree");
    if (h == 0) {
        R[0] = 0;
        return;
    }
    ss_spin_lock(&ss_glob_lock);
    o = mv_of(h);
    if (o) {
        to_free = o->mem;
        o->mem = NULL;
        o->live = 0;
        mv_live--;
        ss_spin_unlock(&ss_glob_lock);
        free(to_free);
        R[0] = 0;
        return;
    }
    if (!fx_has(h)) {
        ss_spin_unlock(&ss_glob_lock);
        ss_stop("GlobalFree", "handle is not a live GlobalAlloc block (freed, from another allocator, or stray)");
    }
    fx_remove(h);
    ss_spin_unlock(&ss_glob_lock);
    free((void *)(uintptr_t)h);
    R[0] = 0;
}

/* kernel32!GlobalLock: LPVOID GlobalLock(HGLOBAL hMem rcx). Fixed: the pointer equals the handle, the lock count
 * stays zero. Movable: the count goes up by one and the pointer to the first byte is returned; a zero-byte (discarded)
 * object returns NULL and its count stays zero (page). The page names no error code for that NULL, so the last error
 * is left alone. An unknown handle stops the run. */
void ss_imp_GlobalLock(void)
{
    uint64_t h = R[1], res;
    ss_movable *o;

    ss_glob_check_thread("GlobalLock");
    ss_spin_lock(&ss_glob_lock);
    o = mv_of(h);
    if (o) {
        if (o->mem == NULL) {
            ss_spin_unlock(&ss_glob_lock);
            R[0] = 0;
            return;
        }
        if (o->lock == UINT32_MAX) {
            ss_spin_unlock(&ss_glob_lock);
            ss_stop("GlobalLock", "lock count overflow");
        }
        o->lock++;
        res = (uint64_t)(uintptr_t)o->mem;
        ss_spin_unlock(&ss_glob_lock);
        R[0] = res;
        return;
    }
    if (!fx_has(h)) {
        ss_spin_unlock(&ss_glob_lock);
        ss_stop("GlobalLock", "handle is not a live GlobalAlloc object");
    }
    ss_spin_unlock(&ss_glob_lock);
    R[0] = h;
}

/* kernel32!GlobalUnlock: BOOL GlobalUnlock(HGLOBAL hMem rcx). Fixed: TRUE. Movable: the count goes down by one;
 * still locked gives nonzero; unlocked now gives 0 with the last error NO_ERROR (0); already unlocked gives 0 with
 * ERROR_NOT_LOCKED (158, named on the page and in System Error Codes). A discarded object has a zero count, so it
 * answers like an unlocked one. An unknown handle stops the run. */
void ss_imp_GlobalUnlock(void)
{
    uint64_t h = R[1];
    ss_movable *o;

    ss_glob_check_thread("GlobalUnlock");
    ss_spin_lock(&ss_glob_lock);
    o = mv_of(h);
    if (o) {
        if (o->lock == 0) {
            ss_spin_unlock(&ss_glob_lock);
            ss_set_last_error(SS_ERR_NOT_LOCKED);
            R[0] = 0;
            return;
        }
        o->lock--;
        if (o->lock == 0) {
            ss_spin_unlock(&ss_glob_lock);
            ss_set_last_error(0);
            R[0] = 0;
            return;
        }
        ss_spin_unlock(&ss_glob_lock);
        R[0] = 1;
        return;
    }
    if (!fx_has(h)) {
        ss_spin_unlock(&ss_glob_lock);
        ss_stop("GlobalUnlock", "handle is not a live GlobalAlloc object");
    }
    ss_spin_unlock(&ss_glob_lock);
    R[0] = 1;
}

/* ---- Atoms ----
 * MSDN (AddAtomW, DeleteAtom, FindAtomW, GlobalAddAtomW, GlobalFindAtomW, About Atom Tables). Two tables, local and
 * global, empty at start and independent of each other. String atoms are 0xC000..0xFFFF, integer atoms 0x0001..0xBFFF.
 * The value given to a new string atom is a choice (the pages say only "unique"): the first free value from
 * 0xC000 up, continuing after the last one given and wrapping inside 0xC000..0xFFFF. Case is not significant in a
 * search and the case of the first string added is kept; the folding is ASCII only and a name with a unit above
 * 0x7F stops the run (the pages do not say how other letters fold). The name limit is SS_ATOM_MAX_UNITS; an empty
 * name and a name above the limit are not defined by the pages and stop the run. */
#define SS_ATOM_SLOTS (SS_ATOM_STRING_LAST - SS_ATOM_STRING_FIRST + 1u)
#define SS_ATOM_INT_LAST 0xBFFFu
#define SS_ERR_INVALID_PARAMETER_A 87u /* assumption */
#define SS_ERR_FILE_NOT_FOUND_A    2u  /* assumption */
#define SS_ERR_INVALID_HANDLE_A    6u  /* assumption */

typedef struct {
    uint16_t *name;
    size_t len;
    uint32_t refs;
} ss_atom;

typedef struct {
    ss_atom *slot;     /* SS_ATOM_SLOTS entries, allocated at first use */
    uint32_t next;
    uint32_t live;
} ss_atom_table;

static ss_atom_table atoms[2]; /* 0 local, 1 global */

uint64_t ss_glob_atom_count(int global_table) { return atoms[global_table ? 1 : 0].live; }

static ss_atom_table *atom_tab(int g)
{
    ss_atom_table *t = &atoms[g];

    if (!t->slot) {
        t->slot = calloc(SS_ATOM_SLOTS, sizeof *t->slot);
        if (!t->slot) ss_stop("atom", "out of memory");
    }
    return t;
}

/* What an atom function got in its LPCWSTR: an integer atom (ATOM_INT, value in *v; IS_INTRESOURCE: every bit above
 * the low 16 is zero), a "#dddd" decimal string (ATOM_DEC, value in *v, saturated at 0x10000), or a name. */
enum { ATOM_INT, ATOM_DEC, ATOM_NAME };

static int atom_arg(const char *api, uint64_t p, uint32_t *v, uint16_t **name, size_t *len)
{
    uint16_t *s;
    size_t n, i;

    if ((p >> 16) == 0) {
        *v = (uint32_t)p;
        return ATOM_INT;
    }
    s = ss_w_read_alloc(api, p, SS_ATOM_MAX_UNITS, &n);
    if (n == 0) {
        free(s);
        *v = 0;
        return ATOM_INT;
    }
    if (s[0] == '#' && n >= 2) {
        uint32_t d = 0;

        for (i = 1; i < n && s[i] >= '0' && s[i] <= '9'; i++) {
            d = d * 10u + (uint32_t)(s[i] - '0');
            if (d > 0x10000u) d = 0x10000u;
        }
        if (i == n) {
            free(s);
            *v = d;
            return ATOM_DEC;
        }
    }
    *name = s;
    *len = n;
    return ATOM_NAME;
}

static long atom_find(const ss_atom_table *t, const uint16_t *name, size_t len)
{
    uint32_t i;

    for (i = 0; i < SS_ATOM_SLOTS; i++)
        if (t->slot[i].name && ss_w_icmp(t->slot[i].name, t->slot[i].len, name, len) == 0) return (long)i;
    return -1;
}

static void atom_fail(uint32_t err)
{
    ss_set_last_error(err);
    R[0] = 0;
}

/* Add: an integer atom needs 0x0001..0xBFFF (page); "#dddd" gives the number, and 0 or 0xC000 and above fail (page).
 * A name already present returns its atom and adds a reference; a new name gets a new atom with one reference. The
 * failures return 0; the code is not named by the page (87, assumption). */
static void atom_add(const char *api, int g)
{
    uint32_t v = 0;
    uint16_t *name = NULL;
    size_t len = 0;
    ss_atom_table *t;
    long i;
    uint32_t k;

    ss_glob_check_thread(api);
    switch (atom_arg(api, R[1], &v, &name, &len)) {
    case ATOM_INT:
        if ((v & 0xFFFFu) < 1u || (v & 0xFFFFu) > SS_ATOM_INT_LAST) {
            atom_fail(SS_ERR_INVALID_PARAMETER_A);
            return;
        }
        R[0] = v & 0xFFFFu;
        return;
    case ATOM_DEC:
        if (v < 1u || v > SS_ATOM_INT_LAST) {
            atom_fail(SS_ERR_INVALID_PARAMETER_A);
            return;
        }
        R[0] = v;
        return;
    default:
        break;
    }
    t = atom_tab(g);
    i = atom_find(t, name, len);
    if (i >= 0) {
        if (t->slot[i].refs == UINT32_MAX) ss_stop(api, "atom reference count overflow");
        t->slot[i].refs++;
        free(name);
        R[0] = SS_ATOM_STRING_FIRST + (uint32_t)i;
        return;
    }
    if (t->live >= SS_ATOM_SLOTS) ss_stop(api, "atom table full (not defined by the pages)");
    for (k = 0; t->slot[(t->next + k) % SS_ATOM_SLOTS].name; k++) {}
    i = (long)((t->next + k) % SS_ATOM_SLOTS);
    t->slot[i].name = name;
    t->slot[i].len = len;
    t->slot[i].refs = 1;
    t->live++;
    t->next = ((uint32_t)i + 1u) % SS_ATOM_SLOTS;
    R[0] = SS_ATOM_STRING_FIRST + (uint32_t)i;
}

/* Find: the search ignores case (page). An integer atom (MAKEINTATOM, low word 0x0001..0xBFFF) is returned as it is
 * and a word outside that range fails (page); "#dddd" in range gives the number (the AddAtom page's rule; the Find
 * pages do not say what an out-of-range "#dddd" does, so that stops the run). A name that is not in the table fails
 * with 0 (page); the code is not named (2, assumption). */
static void atom_findx(const char *api, int g)
{
    uint32_t v = 0;
    uint16_t *name = NULL;
    size_t len = 0;
    long i;

    ss_glob_check_thread(api);
    switch (atom_arg(api, R[1], &v, &name, &len)) {
    case ATOM_INT:
        if ((v & 0xFFFFu) < 1u || (v & 0xFFFFu) > SS_ATOM_INT_LAST) {
            atom_fail(SS_ERR_INVALID_PARAMETER_A);
            return;
        }
        R[0] = v & 0xFFFFu;
        return;
    case ATOM_DEC:
        if (v < 1u || v > SS_ATOM_INT_LAST) ss_stop(api, "\"#dddd\" outside 1..0xBFFF is not defined for a search");
        R[0] = v;
        return;
    default:
        break;
    }
    i = atom_find(atom_tab(g), name, len);
    free(name);
    if (i < 0) {
        atom_fail(SS_ERR_FILE_NOT_FOUND_A);
        return;
    }
    R[0] = SS_ATOM_STRING_FIRST + (uint32_t)i;
}

void ss_imp_AddAtomW(void) { atom_add("AddAtomW", 0); }
void ss_imp_GlobalAddAtomW(void) { atom_add("GlobalAddAtomW", 1); }
void ss_imp_FindAtomW(void) { atom_findx("FindAtomW", 0); }
void ss_imp_GlobalFindAtomW(void) { atom_findx("GlobalFindAtomW", 1); }

/* kernel32!DeleteAtom: ATOM DeleteAtom(ATOM nAtom cx). An integer atom (0x0001..0xBFFF): no effect, returns 0 (page).
 * A string atom in the local table: the count goes down by one and the name goes away at zero; success returns 0.
 * An atom that is not in the table fails and returns nAtom (page); the code is not named (6, assumption). */
static void atom_delete(const char *api, int g)
{
    uint16_t a = (uint16_t)R[1];
    ss_atom_table *t;
    ss_atom *e;

    ss_glob_check_thread(api);
    if (a >= 1u && a <= SS_ATOM_INT_LAST) {
        R[0] = 0;
        return;
    }
    t = atom_tab(g);
    e = a >= SS_ATOM_STRING_FIRST ? &t->slot[a - SS_ATOM_STRING_FIRST] : NULL;
    if (!e || !e->name) {
        ss_set_last_error(SS_ERR_INVALID_HANDLE_A);
        R[0] = a;
        return;
    }
    if (--e->refs == 0) {
        free(e->name);
        e->name = NULL;
        e->len = 0;
        t->live--;
    }
    R[0] = 0;
}

void ss_imp_DeleteAtom(void) { atom_delete("DeleteAtom", 0); }
void ss_imp_GlobalDeleteAtom(void) { atom_delete("GlobalDeleteAtom", 1); }

/* ---- MulDiv, lstrlenW ----
 * MSDN MulDiv: (nNumber * nNumerator) / nDenominator with a 64-bit intermediate, rounded to the nearest integer; a
 * positive half integer rounds up and a negative one rounds down (so halves go away from zero); an overflow of the
 * 32-bit result or nDenominator 0 returns -1. */
void ss_imp_MulDiv(void)
{
    int64_t a = (int32_t)(uint32_t)R[1], b = (int32_t)(uint32_t)R[2], d = (int32_t)(uint32_t)R[8];
    int64_t p = a * b;
    uint64_t up, ud, q;
    int neg;

    if (d == 0) {
        R[0] = 0xFFFFFFFFu;
        return;
    }
    neg = (p < 0) != (d < 0) && p != 0;
    up = p < 0 ? (uint64_t)(-p) : (uint64_t)p;
    ud = d < 0 ? (uint64_t)(-d) : (uint64_t)d;
    q = (2u * up + ud) / (2u * ud);
    if (neg ? q > UINT64_C(0x80000000) : q > UINT64_C(0x7FFFFFFF)) {
        R[0] = 0xFFFFFFFFu;
        return;
    }
    R[0] = (uint32_t)(neg ? (int32_t)(-(int64_t)q) : (int32_t)q);
}

/* kernel32!lstrlenW: int lstrlenW(LPCWSTR rcx). The number of UTF-16 units before the NUL; NULL returns 0 (page). */
void ss_imp_lstrlenW(void)
{
    uint64_t p = R[1];
    uint64_t n = 0;

    if (p != 0)
        while (ss_ld(p + 2u * n, 2) != 0) n++;
    R[0] = (uint32_t)n;
}

/* kernel32!lstrcpyA: LPSTR f(LPSTR rcx, LPCSTR rdx). Learn: copies the string, its terminating NUL included, and returns the buffer.
 * A NULL pointer is not defined by the page and stops. The buffers must not overlap (the page: the behaviour is undefined). */
void ss_imp_lstrcpyA(void)
{
    uint64_t d = R[1], s = R[2], n = 0, k;

    if (d == 0 || s == 0) ss_stop("lstrcpyA", "a NULL pointer: the page does not define it");
    while (ss_ld(s + n, 1) != 0) n++;
    for (k = 0; k <= n; k++) ss_st(d + k, 1, ss_ld(s + k, 1));
    R[0] = d;
}

/* kernel32!lstrcatW: LPWSTR f(LPWSTR rcx, LPCWSTR rdx). Learn: appends the string, its NUL included, to the end of the buffer and returns the
 * buffer. A NULL pointer is not defined and stops. */
void ss_imp_lstrcatW(void)
{
    uint64_t d = R[1], s = R[2], dl = 0, n = 0, k;

    if (d == 0 || s == 0) ss_stop("lstrcatW", "a NULL pointer: the page does not define it");
    while (ss_ld(d + 2u * dl, 2) != 0) dl++;
    while (ss_ld(s + 2u * n, 2) != 0) n++;
    for (k = 0; k <= n; k++) ss_st(d + 2u * (dl + k), 2, ss_ld(s + 2u * k, 2));
    R[0] = d;
}

/* kernel32!lstrcpynW: LPWSTR f(LPWSTR rcx, LPCWSTR rdx, int iMaxLength r8d). Learn: copies at most iMaxLength - 1 characters and always
 * terminates the buffer with a NUL when iMaxLength is positive; returns the buffer. A count that is not positive is not defined by the page
 * here and stops, as does a NULL pointer. */
void ss_imp_lstrcpynW(void)
{
    uint64_t d = R[1], s = R[2], k = 0;
    int32_t m = (int32_t)(uint32_t)R[8];

    if (d == 0 || s == 0) ss_stop("lstrcpynW", "a NULL pointer: the page does not define it");
    if (m <= 0) ss_stop("lstrcpynW", "iMaxLength is not positive: the copy is not defined here");
    while (k + 1 < (uint64_t)m) {
        uint64_t c = ss_ld(s + 2u * k, 2);
        if (c == 0) break;
        ss_st(d + 2u * k, 2, c);
        k++;
    }
    ss_st(d + 2u * k, 2, 0);
    R[0] = d;
}
