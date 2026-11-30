#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include "fle_runtime.h"
#include "fle_imports.h"
#include "fle_env.h"
#include "fle_modules.h"
#include "fle_realmod.h"
#include "fle_res.h"
#include "fle_loadimage.h"

/* Resource APIs (docs/decisions/0025-resource-apis.md). All of them read the PE resource directory (data
 * directory 2) of the image mapped at FLE_EXE_HANDLE, the lifted DLL itself, or (decisions 0102 W2 and 0104, provisional) of the
 * image of a real module (fle_realmod.h), selected by its handle (= base). Directory format: Microsoft Learn
 * "PE Format", section "The .rsrc Section". RT_STRING block format: "Resource Types", String Table Resources.
 *
 * Rules shared by the five stubs (each is spelled out where the Microsoft page is silent):
 *  - hModule NULL or FLE_EXE_HANDLE selects the lifted DLL (FindResourceW, LoadResource, SizeofResource: "NULL:
 *    the module used to create the current process", which is the lifted DLL, decision 0015). The handle (= base) of a
 *    real module selects that module's image (decisions 0102 W2, 0104). The handle of any other virtual module, or any
 *    other value, stops the run: no other module has resources here.
 *  - An argument that the page defines as "returned by an earlier call" (HRSRC, HGLOBAL) must be exactly what the
 *    earlier call returned for this module; anything else, including NULL, stops the run (the pages define no
 *    behaviour for it).
 *  - A name or type given as a string is an integer ID when the string is "#" and decimal digits (page); other
 *    strings starting with '#', and IDs above 0xFFFF written that way, stop the run. A plain string is compared
 *    with the directory name with ASCII case folding (decision: the page does not say).
 *  - Several language leaves under one (type, name): the choice is not given by the FindResourceW page, so the run
 *    stops. FLEngine_x64.dll has none (every name has exactly one leaf, measured by fe-pe's resource parser). */

#define RES_NAME_MAX  256u
#define RT_STRING_ID  6u
#define RES_ID_MAX    0xFFFFu
#define LOADSTR_ID_MAX 0xFFFFu

typedef struct {
    uint64_t base;       /* where the image is mapped: FLE_EXE_HANDLE, or the base of a real module (decision 0104) */
    uint64_t dir;        /* VA of the resource directory (0 when the image has none) */
    uint32_t dir_rva;
    uint32_t dir_size;
    uint32_t image_size;
} res_img;

typedef struct {
    int is_id;
    uint32_t id;
    uint16_t name[RES_NAME_MAX + 1];
    size_t nlen;
} res_key;

/* Returns the base of the image whose resources are meant: FLE_EXE_HANDLE, or the base of a real module (fle_realmod.h, decision 0104:
 * the handle of a real module is its base, and its resources are in the image mapped there). */
static uint64_t check_module(const char *api, uint64_t h, int null_ok)
{
    uint64_t i;
    if (h == FLE_EXE_HANDLE) return h;
    if (h == 0) {
        if (null_ok) return FLE_EXE_HANDLE;
        fle_stop(api, "hInstance is NULL (the page does not define it)");
    }
    if (FLE_REALMOD_PRESENT() && fle_realmod_find_handle(h) >= 0) return h;
    for (i = 0; i < fle_module_count(); i++) {
        if (fle_module_handle(i) == h) {
            fprintf(stderr, "fle: %s: module %s has no resources in this runtime (only the lifted DLL does)\n", api,
                    fle_module_name(i));
            abort();
        }
    }
    fprintf(stderr, "fle: %s: hModule %#llx is not a module handle of this runtime\n", api, (unsigned long long)h);
    abort();
}

static void img_open(const char *api, res_img *im, uint64_t b)
{
    uint64_t nt;
    uint32_t lfanew, nrva;

    im->base = b;
    if ((uint16_t)fle_ld(b, 2) != 0x5a4d) {
        char why[120];
        snprintf(why, sizeof why, "no PE image is mapped at %#llx (no MZ signature)", (unsigned long long)b);
        fle_stop(api, why);
    }
    lfanew = (uint32_t)fle_ld(b + 0x3c, 4);
    if (lfanew < 0x40 || lfanew > 0x1000) fle_stop(api, "e_lfanew of the mapped image is out of range");
    nt = b + lfanew;
    if ((uint32_t)fle_ld(nt, 4) != 0x4550) fle_stop(api, "no PE signature in the mapped image");
    if ((uint16_t)fle_ld(nt + 24, 2) != 0x20b) fle_stop(api, "the mapped image is not PE32+");
    if (fle_ld(nt + 24 + 24, 8) != b) fle_stop(api, "ImageBase of the mapped image is not the address it is mapped at");
    im->image_size = (uint32_t)fle_ld(nt + 24 + 56, 4);
    nrva = (uint32_t)fle_ld(nt + 24 + 108, 4);
    im->dir_rva = 0;
    im->dir_size = 0;
    im->dir = 0;
    if (nrva > 2) {
        im->dir_rva = (uint32_t)fle_ld(nt + 24 + 112 + 2 * 8, 4);
        im->dir_size = (uint32_t)fle_ld(nt + 24 + 112 + 2 * 8 + 4, 4);
    }
    if (im->dir_rva == 0) return;
    if ((uint64_t)im->dir_rva + im->dir_size > im->image_size) fle_stop(api, "resource directory lies outside the image");
    im->dir = b + im->dir_rva;
}

/* Bounds-checked reads inside the resource directory (offsets are relative to its start). */
static uint32_t d32(const char *api, const res_img *im, uint64_t off)
{
    if (off + 4 > im->dir_size) fle_stop(api, "malformed resource directory (offset outside the directory)");
    return (uint32_t)fle_ld(im->dir + off, 4);
}

static uint16_t d16(const char *api, const res_img *im, uint64_t off)
{
    if (off + 2 > im->dir_size) fle_stop(api, "malformed resource directory (offset outside the directory)");
    return (uint16_t)fle_ld(im->dir + off, 2);
}

/* Reads an LPCWSTR argument that may be MAKEINTRESOURCE(id): IS_INTRESOURCE is "the value above bit 15 is 0". */
static void key_from_guest(const char *api, uint64_t v, res_key *k)
{
    size_t i;
    uint32_t n = 0;

    k->nlen = 0;
    if ((v >> 16) == 0) {
        k->is_id = 1;
        k->id = (uint32_t)v;
        return;
    }
    k->is_id = 0;
    k->id = 0;
    k->nlen = fle_w_read(api, v, k->name, RES_NAME_MAX + 1);
    if (k->nlen > 0 && k->name[0] == '#') {
        if (k->nlen == 1) fle_stop(api, "\"#\" without digits as a resource name or type is not defined");
        for (i = 1; i < k->nlen; i++) {
            if (k->name[i] < '0' || k->name[i] > '9') fle_stop(api, "resource name or type \"#...\" is not a decimal number (not defined)");
            n = n * 10u + (uint32_t)(k->name[i] - '0');
            if (n > RES_ID_MAX) fle_stop(api, "resource name or type \"#<number>\" above 65535 is not defined");
        }
        k->is_id = 1;
        k->id = n;
    }
}

static int name_equal(const char *api, const res_img *im, uint32_t field, const res_key *k)
{
    uint32_t o = field & 0x7fffffffu;
    uint32_t n = d16(api, im, o), j;
    if (n != k->nlen) return 0;
    for (j = 0; j < n; j++) {
        if (fle_w_fold(d16(api, im, o + 2u + 2u * j)) != fle_w_fold(k->name[j])) return 0;
    }
    return 1;
}

/* Finds the entry for `k` in the directory table at `off`; ID entries follow the name entries. */
static int table_find(const char *api, const res_img *im, uint32_t off, const res_key *k, uint32_t *field)
{
    uint32_t nn = d16(api, im, off + 12), ni = d16(api, im, off + 14), i;

    if (k->is_id) {
        for (i = nn; i < nn + ni; i++) {
            uint32_t a = d32(api, im, off + 16u + 8u * i);
            if (a >> 31) fle_stop(api, "malformed resource directory (ID entry with the string flag)");
            if (a == k->id) {
                *field = d32(api, im, off + 20u + 8u * i);
                return 1;
            }
        }
    } else {
        for (i = 0; i < nn; i++) {
            uint32_t a = d32(api, im, off + 16u + 8u * i);
            if (!(a >> 31)) fle_stop(api, "malformed resource directory (name entry without the string flag)");
            if (name_equal(api, im, a, k)) {
                *field = d32(api, im, off + 20u + 8u * i);
                return 1;
            }
        }
    }
    return 0;
}

/* (type, name) -> data entry offset. Returns 0, or the error code FindResourceW sets (decision 0025). */
static uint32_t find_leaf(const char *api, const res_img *im, const res_key *type, const res_key *name, uint32_t *entry)
{
    uint32_t f, off, n;

    if (im->dir_rva == 0) return FLE_ERROR_RESOURCE_DATA_NOT_FOUND;
    if (!table_find(api, im, 0, type, &f)) return FLE_ERROR_RESOURCE_TYPE_NOT_FOUND;
    if (!(f >> 31)) fle_stop(api, "malformed resource directory (data entry at the type level)");
    if (!table_find(api, im, f & 0x7fffffffu, name, &f)) return FLE_ERROR_RESOURCE_NAME_NOT_FOUND;
    if (!(f >> 31)) fle_stop(api, "malformed resource directory (data entry at the name level)");
    off = f & 0x7fffffffu;
    n = (uint32_t)d16(api, im, off + 12) + (uint32_t)d16(api, im, off + 14);
    if (n == 0) return FLE_ERROR_RESOURCE_LANG_NOT_FOUND;
    if (n > 1) fle_stop(api, "several language leaves for one (type, name): the language choice is not defined");
    f = d32(api, im, off + 20);
    if (f >> 31) fle_stop(api, "malformed resource directory (subdirectory at the language level)");
    *entry = f;
    return 0;
}

/* Data entry (16 bytes at `entry`): data VA and size, checked against the image. */
static void leaf_data(const char *api, const res_img *im, uint32_t entry, uint64_t *va, uint32_t *size)
{
    uint32_t rva = d32(api, im, entry), sz = d32(api, im, entry + 4u);
    if ((uint64_t)rva + sz > im->image_size) fle_stop(api, "resource data lies outside the image");
    *va = im->base + rva;
    *size = sz;
}

#define WALK_ENTRY 0 /* match the VA of the data entry (an HRSRC) */
#define WALK_DATA  1 /* match the VA of the data (an HGLOBAL from LoadResource) */

/* Walks every leaf of the tree; returns the data entry offset whose HRSRC or data VA equals `value`, or
 * UINT32_MAX. */
static uint32_t walk(const char *api, const res_img *im, int mode, uint64_t value)
{
    uint32_t nt, i, j, k, nj, nk, ti, nf, lf;

    if (im->dir_rva == 0) return UINT32_MAX;
    nt = (uint32_t)d16(api, im, 12) + (uint32_t)d16(api, im, 14);
    for (i = 0; i < nt; i++) {
        ti = d32(api, im, 20u + 8u * i);
        if (!(ti >> 31)) fle_stop(api, "malformed resource directory (data entry at the type level)");
        ti &= 0x7fffffffu;
        nj = (uint32_t)d16(api, im, ti + 12) + (uint32_t)d16(api, im, ti + 14);
        for (j = 0; j < nj; j++) {
            nf = d32(api, im, ti + 20u + 8u * j);
            if (!(nf >> 31)) fle_stop(api, "malformed resource directory (data entry at the name level)");
            nf &= 0x7fffffffu;
            nk = (uint32_t)d16(api, im, nf + 12) + (uint32_t)d16(api, im, nf + 14);
            for (k = 0; k < nk; k++) {
                lf = d32(api, im, nf + 20u + 8u * k);
                if (lf >> 31) fle_stop(api, "malformed resource directory (subdirectory at the language level)");
                if (mode == WALK_ENTRY) {
                    if (im->dir + lf == value) return lf;
                } else {
                    if (im->base + d32(api, im, lf) == value) return lf;
                }
            }
        }
    }
    return UINT32_MAX;
}

/* File > Manage files (Issue #1521). The DFM of the main form (RT_RCDATA 'TFRUITYLOOPSMAINFORM', pinned here by its data RVA and size) is
 * read from a copy with one item more: the TQuickMenuItem 'ManageFilesMenu' after 'RevAutoSaveMenu' (Revert to last backup), with the
 * Caption 'Manage files', OnClick 'FileMenuClick' (a published method of the form) and Tag MANAGE_FILES_TAG. FileMenuClick's host hook
 * (fle_hle_manage_files_click, fle_hle.c) tells that item by its tag. The copy is made once, at the first use of the entry; LoadResource,
 * SizeofResource and LockResource give the copy's VA and size for it. The stream is Delphi's (TReader, Classes.pas): an object is its class
 * name, its name, its properties (name, value type, value; a zero length ends them) and its children (a zero ends them). Any other layout
 * stops the run. */
#define DFM_MAIN_RVA      UINT32_C(0x1745f88)
#define DFM_MAIN_SIZE     UINT32_C(150246)
#define MANAGE_FILES_TAG  UINT32_C(0x4d46)

static uint64_t dfm_copy_va;
static uint32_t dfm_copy_size;

static uint32_t find_bytes(const uint8_t *s, uint32_t n, uint32_t from, const uint8_t *pat, uint32_t m)
{
    uint32_t i;
    for (i = from; i + m <= n; i++) if (memcmp(s + i, pat, m) == 0) return i;
    return UINT32_MAX;
}

/* the offset of an object header (its class name, then its name) in s[from..n) */
static uint32_t find_object(const uint8_t *s, uint32_t n, uint32_t from, const char *cls, const char *name)
{
    uint8_t pat[512];
    uint32_t mc = (uint32_t)strlen(cls), mn = (uint32_t)strlen(name), m = 0;
    pat[m++] = (uint8_t)mc;
    memcpy(pat + m, cls, mc);
    m += mc;
    pat[m++] = (uint8_t)mn;
    memcpy(pat + m, name, mn);
    m += mn;
    return find_bytes(s, n, from, pat, m);
}

static uint32_t put_pstr(uint8_t *d, uint32_t at, const char *str)
{
    uint32_t m = (uint32_t)strlen(str);
    d[at] = (uint8_t)m;
    memcpy(d + at + 1, str, m);
    return at + 1 + m;
}

/* the object of the item, as the stream holds it: class, name, the properties (Caption, Flags as an empty set, OnClick, Tag), the end of the properties and of the children */
static uint32_t manage_item(uint8_t *d)
{
    uint32_t at = 0;
    at = put_pstr(d, at, "TQuickMenuItem");
    at = put_pstr(d, at, "ManageFilesMenu");
    at = put_pstr(d, at, "Caption");
    d[at++] = 0x06;
    at = put_pstr(d, at, "Manage files");
    at = put_pstr(d, at, "Flags");
    d[at++] = 0x0b;
    d[at++] = 0x00;
    at = put_pstr(d, at, "OnClick");
    d[at++] = 0x07;
    at = put_pstr(d, at, "FileMenuClick");
    at = put_pstr(d, at, "Tag");
    d[at++] = 0x03;
    d[at++] = (uint8_t)(MANAGE_FILES_TAG & 0xffu);
    d[at++] = (uint8_t)(MANAGE_FILES_TAG >> 8);
    d[at++] = 0x00;
    d[at++] = 0x00;
    return at;
}

static uint64_t dfm_main_build(const char *api, uint64_t src, uint32_t size)
{
    uint8_t *s, *d, ins[256];
    uint32_t rev, at, n, ins_len, i;

    s = malloc(size);
    if (s == NULL) fle_stop(api, "out of memory (the copy of the main form's DFM)");
    for (i = 0; i < size; i++) s[i] = (uint8_t)fle_ld(src + i, 1);
    if (size < 4 || memcmp(s, "TPF0", 4) != 0) fle_stop(api, "the main form's DFM does not start with TPF0 (the copy is not made)");
    rev = find_object(s, size, 4, "TQuickMenuItem", "RevAutoSaveMenu");
    if (rev == UINT32_MAX) fle_stop(api, "the main form's DFM has no RevAutoSaveMenu item (the copy is not made)");
    at = find_object(s, size, rev + 1, "TQuickMenuItem", "N91");
    if (at == UINT32_MAX || at < 3 || s[at - 1] != 0 || s[at - 2] != 0 || s[at - 3] != 0) fle_stop(api, "the item after RevAutoSaveMenu is not the separator N91 at the expected place (the copy is not made)");
    ins_len = manage_item(ins);
    n = size + ins_len;
    d = malloc(n);
    if (d == NULL) fle_stop(api, "out of memory (the copy of the main form's DFM)");
    memcpy(d, s, at);
    memcpy(d + at, ins, ins_len);
    memcpy(d + at + ins_len, s + at, size - at);
    free(s);
    dfm_copy_va = (uint64_t)(uintptr_t)d;
    dfm_copy_size = n;
    return dfm_copy_va;
}

/* the VA and size of a leaf's data: the copy of the main form's DFM when the leaf is that one (its copy is made at this first use), else as they are */
static uint64_t dfm_main_data(const char *api, uint64_t va, uint32_t *size, uint64_t base)
{
    if (va != base + DFM_MAIN_RVA || *size != DFM_MAIN_SIZE) return va;
    if (dfm_copy_va == 0) dfm_main_build(api, va, *size);
    *size = dfm_copy_size;
    return dfm_copy_va;
}

/* kernel32!FindResourceW (Microsoft Learn: FindResourceW). hModule rcx, lpName rdx, lpType r8 (the name comes
 * before the type). Success returns the HRSRC, here the VA of the 16-byte Resource Data Entry inside the mapped
 * image (decision 0025: the page says only "a handle to the specified resource's information block"; this value
 * is a decision and is what LoadResource and SizeofResource validate). Failure returns NULL with the error code
 * from find_leaf (the page names no code). Success leaves the last error unchanged (the page does not say). */
void fle_imp_FindResourceW(void)
{
    static const char api[] = "FindResourceW";
    uint64_t h = R[1], pname = R[2], ptype = R[8];
    res_img im;
    res_key kt, kn;
    uint32_t entry = 0, err;

    img_open(api, &im, check_module(api, h, 1));
    key_from_guest(api, ptype, &kt);
    key_from_guest(api, pname, &kn);
    err = find_leaf(api, &im, &kt, &kn, &entry);
    if (err != 0) {
        fle_set_last_error(err);
        R[0] = 0;
        return;
    }
    R[0] = im.dir + entry;
}

/* kernel32!LoadResource (Microsoft Learn: LoadResource). hModule rcx, hResInfo rdx. Returns a handle to the data;
 * the page says it is not a real HGLOBAL and only LockResource and SizeofResource use it. Here it is the VA of
 * the first data byte in the mapped image (decision 0025). hResInfo must be an HRSRC from FindResourceW for this
 * module; NULL or any other value stops the run. */
void fle_imp_LoadResource(void)
{
    static const char api[] = "LoadResource";
    uint64_t h = R[1], hres = R[2], va;
    res_img im;
    uint32_t entry, size;

    img_open(api, &im, check_module(api, h, 1));
    if (hres == 0) fle_stop(api, "hResInfo is NULL (the page defines only a handle returned by FindResource)");
    entry = walk(api, &im, WALK_ENTRY, hres);
    if (entry == UINT32_MAX) fle_stop(api, "hResInfo is not a resource handle returned by FindResourceW for this module");
    leaf_data(api, &im, entry, &va, &size);
    R[0] = dfm_main_data(api, va, &size, im.base);
}

/* kernel32!LockResource (Microsoft Learn: LockResource). hResData rcx. "Do not pass any value as a parameter
 * other than a successful return value from LoadResource": any other value, including NULL, stops the run. The
 * result is the same VA (the image is mapped, nothing is locked). */
void fle_imp_LockResource(void)
{
    static const char api[] = "LockResource";
    uint64_t hres = R[1];
    res_img im;
    int found, k;
    uint64_t b;

    /* LockResource gets no module: the data VA belongs to the image of the lifted DLL or to the one of a real module (decision 0104) */
    img_open(api, &im, FLE_EXE_HANDLE);
    if (hres == 0) fle_stop(api, "hResData is NULL (the page allows only a successful LoadResource result)");
    if (dfm_copy_va != 0 && hres == dfm_copy_va) { R[0] = hres; return; }   /* the copy of the main form's DFM (dfm_main_data) is a LoadResource result too */
    found = walk(api, &im, WALK_DATA, hres) != UINT32_MAX;
    for (k = 0; !found && FLE_REALMOD_PRESENT() && (b = fle_realmod_base_of(k)) != 0; k++) {
        /* a module whose image is not mapped yet (fle_realmod_load maps it) gave no LoadResource result: its image is not read */
        if (!fle_realmod_image_mapped(k)) continue;
        img_open(api, &im, b);
        found = walk(api, &im, WALK_DATA, hres) != UINT32_MAX;
    }
    if (!found) fle_stop(api, "hResData is not a LoadResource result for the lifted DLL");
    R[0] = hres;
}

/* kernel32!SizeofResource (Microsoft Learn: SizeofResource). hModule rcx, hResInfo rdx. Returns the size field of
 * the Resource Data Entry. hResInfo as for LoadResource. The page names no failure for a valid handle. */
void fle_imp_SizeofResource(void)
{
    static const char api[] = "SizeofResource";
    uint64_t h = R[1], hres = R[2], va;
    res_img im;
    uint32_t entry, size;

    img_open(api, &im, check_module(api, h, 1));
    if (hres == 0) fle_stop(api, "hResInfo is NULL (the page defines only a handle returned by FindResource)");
    entry = walk(api, &im, WALK_ENTRY, hres);
    if (entry == UINT32_MAX) fle_stop(api, "hResInfo is not a resource handle returned by FindResourceW for this module");
    leaf_data(api, &im, entry, &va, &size);
    dfm_main_data(api, va, &size, im.base);
    R[0] = size;
}

/* kernel32!FreeResource (Microsoft Learn: FreeResource, read 2026-10-31; decision 0123, PROVISIONAL, wall 26). BOOL f(HGLOBAL hResData rcx). The page: "This function is obsolete and is only supported for backward compatibility with 16-bit
 * Windows. For 32-bit Windows applications, it is not necessary to free the resources loaded using LoadResource. For modern versions of Windows this function always returns FALSE."; and: "If the function succeeds, the return
 * value is zero. If the function fails, the return value is nonzero, which indicates that the resource has not been freed". The two sentences are read together: the call returns FALSE (0) and frees nothing (the data is the
 * mapped image: nothing to free). The argument is not looked at (the page says it is "assumed" to be a LoadResource result; a value that is not one is not an error of the always-FALSE function). The last error is not touched. */
void fle_imp_FreeResource(void)
{
    R[0] = 0;
}

/* user32!LoadStringW (Microsoft Learn: LoadStringW). hInstance rcx, uID edx, lpBuffer r8, cchBufferMax r9d.
 *  - hInstance: the lifted DLL (0x400000). NULL is marked "optional" on the page but the page does not say what it
 *    selects, so it stops the run (decision 0025); other modules stop as in check_module.
 *  - The string is in the RT_STRING block number (uID >> 4) + 1, index uID & 15: a block is 16 strings, each a
 *    WORD length in UTF-16 units and the units, no terminating NUL; an unused ID has length 0 (Resource Types).
 *  - cchBufferMax > 0: copies min(length, cchBufferMax - 1) units, appends a NUL, returns the units copied (page).
 *  - cchBufferMax == 0: writes the 8-byte pointer to the string inside the image to *lpBuffer and returns the
 *    length (page); the string is not NUL-terminated there.
 *  - A missing string returns 0 (page). The page says "call GetLastError" but names no code: a missing block
 *    sets the code FindResourceW would set (ERROR_RESOURCE_TYPE_NOT_FOUND / ERROR_RESOURCE_NAME_NOT_FOUND), an
 *    unused ID in an existing block sets ERROR_RESOURCE_NAME_NOT_FOUND (decision 0025, not from a page). The
 *    buffer is left untouched on failure (the page does not say it is written).
 *  - A negative cchBufferMax, a NULL lpBuffer when it is used, and uID above 0xFFFF (STRINGTABLE IDs are 16-bit
 *    on the STRINGTABLE page) are not defined and stop the run. */
void fle_imp_LoadStringW(void)
{
    static const char api[] = "LoadStringW";
    uint64_t h = R[1], buf = R[8], data, p = 0;
    uint32_t uid = (uint32_t)R[2], entry = 0, size, err, idx, i, len;
    int32_t cch = (int32_t)(uint32_t)R[9];
    res_img im;
    res_key kt, kn;

    uint64_t base = check_module(api, h, 0);
    if (cch < 0) fle_stop(api, "cchBufferMax is negative (not defined)");
    if (uid > LOADSTR_ID_MAX) fle_stop(api, "uID above 0xFFFF (STRINGTABLE IDs are 16-bit; not defined)");
    if (buf == 0) fle_stop(api, "lpBuffer is NULL (it receives the string or a pointer, not defined as optional)");
    img_open(api, &im, base);

    kt.is_id = 1;
    kt.id = RT_STRING_ID;
    kt.nlen = 0;
    kn.is_id = 1;
    kn.id = (uid >> 4) + 1u;
    kn.nlen = 0;
    err = find_leaf(api, &im, &kt, &kn, &entry);
    if (err != 0) {
        fle_set_last_error(err);
        R[0] = 0;
        return;
    }
    leaf_data(api, &im, entry, &data, &size);

    idx = uid & 15u;
    for (i = 0;; i++) {
        if (p + 2 > size) fle_stop(api, "malformed string block (shorter than its 16 strings)");
        len = (uint16_t)fle_ld(data + p, 2);
        if (p + 2 + 2ull * len > size) fle_stop(api, "malformed string block (a length runs past the block)");
        if (i == idx) break;
        p += 2 + 2ull * len;
    }
    if (len == 0) {
        fle_set_last_error(FLE_ERROR_RESOURCE_NAME_NOT_FOUND);
        R[0] = 0;
        return;
    }
    if (cch == 0) {
        fle_st(buf, 8, data + p + 2);
        R[0] = len;
        return;
    }
    {
        uint32_t n = len < (uint32_t)(cch - 1) ? len : (uint32_t)(cch - 1);
        memcpy((void *)fle_addr(buf, (unsigned)(2u * n), 1), (const void *)fle_addr(data + p + 2, (unsigned)(2u * n), 0), 2ull * n);
        fle_st(buf + 2ull * n, 2, 0);
        R[0] = n;
    }
}

/* Does the lifted DLL have the RT_GROUP_CURSOR with integer id `id` (decision 0061, used by LoadImageW with hInst = the DLL)?
 * The group is a NEWHEADER (Reserved 0, ResType RES_CURSOR = 2, ResCount) and ResCount RESDIR entries of 14 bytes, the last
 * member of each being the id of an RT_CURSOR component (Learn: Resource File Formats, NEWHEADER, RESDIR). Returns 1 when the
 * group exists and every component it names exists as an RT_CURSOR; 0 when the group or a component is absent. The last
 * error is not touched. A group that does not have the documented form stops the run. */
static int cursor_group_ok_key(const char *api, const res_img *imp, const res_key *knp)
{
    res_img im = *imp;
    res_key kt, kn = *knp;
    uint64_t data;
    uint32_t entry, size, count, i;

    kt.is_id = 1;
    kt.id = 12u; /* RT_GROUP_CURSOR = RT_CURSOR + 11 (Learn: Resource Types) */
    kt.nlen = 0;
    if (find_leaf(api, &im, &kt, &kn, &entry) != 0) return 0;
    leaf_data(api, &im, entry, &data, &size);
    if (size < 6u) fle_stop(api, "RT_GROUP_CURSOR is shorter than its NEWHEADER");
    if ((uint16_t)fle_ld(data, 2) != 0 || (uint16_t)fle_ld(data + 2, 2) != 2) fle_stop(api, "RT_GROUP_CURSOR NEWHEADER is not (Reserved 0, ResType RES_CURSOR)");
    count = (uint16_t)fle_ld(data + 4, 2);
    if (count == 0 || 6ull + 14ull * count > size) fle_stop(api, "RT_GROUP_CURSOR ResCount does not fit the resource");
    kt.id = 1u; /* RT_CURSOR */
    for (i = 0; i < count; i++) {
        kn.is_id = 1;
        kn.nlen = 0;
        kn.id = (uint16_t)fle_ld(data + 6u + 14u * i + 12u, 2);
        if (find_leaf(api, &im, &kt, &kn, &entry) != 0) return 0;
    }
    return 1;
}

int fle_res_cursor_group_ok_at(const char *api, uint64_t base, uint32_t id)
{
    res_img im;
    res_key kn;

    img_open(api, &im, base);
    kn.is_id = 1;
    kn.id = id;
    kn.nlen = 0;
    return cursor_group_ok_key(api, &im, &kn);
}

/* The same for the lifted DLL (hInst = FLE_EXE_HANDLE). */
int fle_res_cursor_group_ok(const char *api, uint32_t id)
{
    return fle_res_cursor_group_ok_at(api, FLE_EXE_HANDLE, id);
}

/* Decision 0118 wall 8 (provisional): the icon of an RT_GROUP_ICON that user32!LoadIconW(hInstance, name) loads from a module image. LoadIconW is in fle_gdi.c, which
 * reaches this function through a weak reference (its source test forbids this file's name). Learn (LoadIconW): "If hInstance is non-NULL, lpIconName specifies the icon
 * resource either by name or ordinal"; "The function searches the icon resource for the icon most appropriate for the current display"; "LoadIcon can only load an icon whose
 * size conforms to the SM_CXICON and SM_CYICON system metric values". Learn (LookupIconIdFromDirectoryEx): "The image closest but not exceed the requested size is selected. If
 * two or more images of that size are present, the one that matches the color depth of the display is chosen. If no images exactly match the color depth of the display, the
 * image with the greatest color depth that does not exceed the color depth of the display is chosen. If all exceed the color depth, the one with the lowest color depth is
 * chosen." Learn (NEWHEADER, RESDIR, ICONRESDIR): the group is a NEWHEADER (Reserved 0, ResType RES_ICON = 1, ResCount) and ResCount RESDIR entries of 14 bytes: Width and
 * Height (a BYTE each; "The value 0 is accepted as representing a width of 256"), ColorCount, reserved, Planes, BitCount, BytesInRes, IconCursorId (the id of the RT_ICON).
 * The size is cx by cy; "closest but not exceed" is read as the largest area among the entries with Width <= cx and Height <= cy (the page gives no measure of closeness
 * for a non-square size; the entries of FLEngine are square); the depth of an entry is Planes * BitCount (the pages do not say which field a depth is; every entry of
 * FLEngine has one plane, and an entry with another number of planes stops). Two entries that tie after the rules (same size and same depth) are not decided by the page:
 * the run stops. The RT_ICON that the chosen entry names must exist and its BITMAPINFOHEADER must agree with the entry (biWidth = Width, biHeight = 2 * Height for the XOR
 * and AND images, biBitCount = BitCount); a PNG-compressed component (the "Vista" form) is not read and stops.
 * out[0] = the VA of the group's data (the identity of the group in the image), out[1] = Width, out[2] = Height, out[3] = depth, out[4] = IconCursorId. Returns 1; 0 when the
 * module has no RT_GROUP_ICON of that name (the caller decides: the LoadIcon page names no error code). The last error is not touched. */
int fle_icon_group_pick(const char *api, uint64_t base, uint64_t name, uint32_t cx, uint32_t cy, uint32_t depth, uint64_t out[5])
{
    res_img im;
    res_key kt, kn;
    uint64_t data, cdata;
    uint32_t entry, size, csize, count, i, w, h, d, bw = 0, bh = 0, bd = 0, area, best_area = 0, tie = 0;
    uint16_t bid = 0;
    int have = 0;

    base = check_module(api, base, 0);
    img_open(api, &im, base);
    kt.is_id = 1;
    kt.id = 14u; /* RT_GROUP_ICON = RT_ICON + 11 (Learn: Resource Types) */
    kt.nlen = 0;
    key_from_guest(api, name, &kn);
    if (find_leaf(api, &im, &kt, &kn, &entry) != 0) return 0;
    leaf_data(api, &im, entry, &data, &size);
    if (size < 6u) fle_stop(api, "RT_GROUP_ICON is shorter than its NEWHEADER");
    if ((uint16_t)fle_ld(data, 2) != 0 || (uint16_t)fle_ld(data + 2, 2) != 1) fle_stop(api, "RT_GROUP_ICON NEWHEADER is not (Reserved 0, ResType RES_ICON)");
    count = (uint16_t)fle_ld(data + 4, 2);
    if (count == 0 || 6ull + 14ull * count > size) fle_stop(api, "RT_GROUP_ICON ResCount does not fit the resource");
    for (i = 0; i < count; i++) {
        uint64_t e = data + 6u + 14u * i;

        w = (uint8_t)fle_ld(e, 1);
        h = (uint8_t)fle_ld(e + 1, 1);
        if (w == 0) w = 256;
        if (h == 0) h = 256;
        if ((uint16_t)fle_ld(e + 4, 2) != 1) fle_stop(api, "an RT_GROUP_ICON entry has Planes other than 1: the pages do not say how a depth is made of it");
        if (w > cx || h > cy) continue;
        area = w * h;
        if (area > best_area) {
            best_area = area;
            bw = w;
            bh = h;
        }
    }
    if (best_area == 0) fle_stop(api, "every entry of the RT_GROUP_ICON exceeds the requested size: the page gives no rule for it");
    for (i = 0; i < count; i++) {
        uint64_t e = data + 6u + 14u * i;
        int better;

        w = (uint8_t)fle_ld(e, 1);
        h = (uint8_t)fle_ld(e + 1, 1);
        if (w == 0) w = 256;
        if (h == 0) h = 256;
        if (w != bw || h != bh) continue;
        d = (uint16_t)fle_ld(e + 6, 2);
        if (!have) better = 1;
        else if (bd == depth) better = 0;                       /* an exact match is kept */
        else if (d == depth) better = 1;
        else if (bd < depth) better = d < depth && d > bd;      /* the greatest that does not exceed the display */
        else better = d < bd;                                   /* all so far exceed: the lowest */
        if (have && d == bd) tie++;
        if (better) {
            bd = d;
            bid = (uint16_t)fle_ld(e + 12, 2);
            tie = 0;
            have = 1;
        }
    }
    if (tie != 0) fle_stop(api, "two entries of the RT_GROUP_ICON have the same size and the same depth: the page does not say which one is chosen");
    kt.id = 3u; /* RT_ICON */
    kn.is_id = 1;
    kn.id = bid;
    kn.nlen = 0;
    if (find_leaf(api, &im, &kt, &kn, &entry) != 0) fle_stop(api, "the RT_ICON that the chosen RT_GROUP_ICON entry names does not exist");
    leaf_data(api, &im, entry, &cdata, &csize);
    if (csize >= 4u && (uint32_t)fle_ld(cdata, 4) == 0x474e5089u) fle_stop(api, "the chosen RT_ICON is PNG-compressed: not read");
    if (csize < 40u || (uint32_t)fle_ld(cdata, 4) != 40u || (uint32_t)fle_ld(cdata + 4, 4) != bw || (uint32_t)fle_ld(cdata + 8, 4) != 2u * bh ||
        (uint16_t)fle_ld(cdata + 14, 2) != bd)
        fle_stop(api, "the BITMAPINFOHEADER of the chosen RT_ICON does not agree with the RT_GROUP_ICON entry");
    out[0] = data;
    out[1] = bw;
    out[2] = bh;
    out[3] = bd;
    out[4] = bid;
    return 1;
}

/* Decision 0125 (PROVISIONAL), wall 54: user32!LoadCursorW(hInstance, lpCursorName) with a non-NULL hInstance, for the cursors of the guest's own resources (the guest's Delphi Screen loads its custom cursors
 * by a string name: f_9f2870 passes the image base and L"VT_HEADERSPLIT"). fle_cursor.c reaches this function through a weak reference (its source test forbids this file's name). Learn (LoadCursorW): "If
 * hInstance is non-NULL, lpCursorName specifies the cursor resource either by name or ordinal"; "The LoadCursor function loads the cursor resource only if it has not been loaded; otherwise, it retrieves the
 * handle to the existing resource" (one handle for one cursor: the handle is a pure function of the arguments); the return value is "the handle to the newly loaded cursor", NULL on failure ("To get extended
 * error information, call GetLastError", no value named). The cursor of a name is the RT_GROUP_CURSOR of that name in the image of hInstance (the lifted DLL or a real module, the way LoadImageW picks it, decisions
 * 0061 and 0104); no image and no hot spot is read. Its handle is FLE_LI_MODULE_HANDLE_BASE + FLE_LI_REALMOD_STRIDE * k + 4 * (FLE_LI_NAMED_FIRST + p), k = 0 for the lifted DLL and index + 1 for a real module, p the
 * position of the name among the NAMED entries of the RT_GROUP_CURSOR directory (the directory keeps names in a fixed order: the same name is the same handle on every call and in every run): A CHOICE WITHOUT A
 * SOURCE (S-loadcursor-handle; Learn gives no handle value). An ordinal (MAKEINTRESOURCE) in 32762..32767 gets the handle LoadImageW gives for it (the same shared resource); every other ordinal stops (no guest call
 * loads one). A name or ordinal with no RT_GROUP_CURSOR returns NULL with the last error the resource search found (ERROR_RESOURCE_TYPE_NOT_FOUND, _NAME_NOT_FOUND or _DATA_NOT_FOUND: a CHOICE WITHOUT A SOURCE,
 * S-loadcursor-missing: the FindResource page names none and the LoadCursor page names none). A module that is neither the lifted DLL nor a real module stops (check_module). Returns 1 with *handle set, or 0 with
 * *handle = 0 and the last error set. */
int fle_cursor_load_named(const char *api, uint64_t inst, uint64_t name, uint64_t *handle)
{
    res_img im;
    res_key kn, kt;
    uint64_t base = check_module(api, inst, 0), h = FLE_LI_MODULE_HANDLE_BASE;
    uint32_t f, off, nn, i;
    int rm = -1;

    if (base != FLE_EXE_HANDLE) {
        rm = FLE_REALMOD_PRESENT() ? fle_realmod_find_handle(base) : -1;
        if (rm < 0) fle_stop(api, "hInstance is neither the lifted DLL nor a real module: not answered (decision 0125)");
        h += FLE_LI_REALMOD_STRIDE * (uint64_t)(rm + 1);
    }
    img_open(api, &im, base);
    key_from_guest(api, name, &kn);
    if (kn.is_id) {
        if (kn.id < FLE_LI_MODULE_FIRST || kn.id > FLE_LI_MODULE_LAST) fle_stop(api, "lpCursorName is an ordinal other than 32762..32767: not answered (decision 0125; the guest loads no other ordinal)");
        if (!cursor_group_ok_key(api, &im, &kn)) {
            fle_set_last_error(FLE_ERROR_RESOURCE_NAME_NOT_FOUND);
            *handle = 0;
            return 0;
        }
        *handle = h + 4u * (uint64_t)(kn.id - FLE_LI_MODULE_FIRST + 1u);
        return 1;
    }
    kt.is_id = 1;
    kt.id = 12u;
    kt.nlen = 0;
    if (im.dir_rva == 0 || !table_find(api, &im, 0, &kt, &f)) {
        fle_set_last_error(im.dir_rva == 0 ? FLE_ERROR_RESOURCE_DATA_NOT_FOUND : FLE_ERROR_RESOURCE_TYPE_NOT_FOUND);
        *handle = 0;
        return 0;
    }
    if (!(f >> 31)) fle_stop(api, "malformed resource directory (data entry at the type level)");
    off = f & 0x7fffffffu;
    nn = d16(api, &im, off + 12);
    for (i = 0; i < nn; i++) {
        uint32_t a = d32(api, &im, off + 16u + 8u * i);

        if (!(a >> 31)) fle_stop(api, "malformed resource directory (name entry without the string flag)");
        if (name_equal(api, &im, a, &kn)) break;
    }
    if (i == nn || !cursor_group_ok_key(api, &im, &kn)) {
        fle_set_last_error(FLE_ERROR_RESOURCE_NAME_NOT_FOUND);
        *handle = 0;
        return 0;
    }
    if (i >= FLE_LI_NAMED_MAX) fle_stop(api, "more than 256 named RT_GROUP_CURSOR entries: the handle form has room for 256 (decision 0125)");
    *handle = h + 4u * (uint64_t)(FLE_LI_NAMED_FIRST + i);
    return 1;
}

/* Decision 0260 (PROVISIONAL), #1392: the picture of a cursor that fle_cursor_load_named answered (fle_res.h). The handle says which image and which entry: k = 0 is the lifted DLL, k >= 1 a real module
 * (the handle is FLE_LI_MODULE_HANDLE_BASE + FLE_LI_REALMOD_STRIDE * k + 4 * q, fle_loadimage.h); q in FLE_LI_NAMED_FIRST.. is the position p of the name among the named RT_GROUP_CURSOR entries (the directory's order), q in 1..6 an
 * ordinal 32762..32767. Learn (Resource File Formats, RESDIR; Cursor resources): the group is a NEWHEADER (Reserved 0, ResType 2) and its entries (14 bytes: width, height, planes, bit count, bytes, the id of the
 * RT_CURSOR); the RT_CURSOR starts with the hot spot (two WORDs: x, y), then a BITMAPINFOHEADER (biHeight is twice the height), the palette of a 1, 4 or 8 bit DIB, the XOR mask and the AND mask (1 bit per
 * pixel, each row padded to 4 bytes, the bottom row first). A group with other than one entry is not read here: the lifted DLL's groups have one entry each (measured), and the page gives no rule for a choice.
 * Malformed data returns 0 with *why, and does not stop the run: the picture is asked for by the page, not by the guest. */
static uint8_t cursor_pic_rgba[FLE_CURSOR_PIC_MAX * FLE_CURSOR_PIC_MAX * 4];

static int cursor_pic_fail(const char **why, const char *msg)
{
    *why = msg;
    return 0;
}

int fle_cursor_picture(uint64_t hnd, fle_cursor_pic *out, const char **why)
{
    static const char api[] = "fle_cursor_picture";
    res_img im;
    res_key kt, kn;
    uint64_t base, off, data, cdata, p;
    uint32_t q, k, pos = 0, ordinal = 0, named, f, off2, nn, a, entry, size, csize, cnt, cid, w, h2, hh, bpp, clr, palN, planes, comp, xstride, astride, xoff, aoff, x, y, src, bit, rawv, i, n;
    uint32_t hx, hy, r = 0, g = 0, b = 0;
    uint8_t pal[256][3];
    uint8_t *d;

    if (hnd < FLE_LI_MODULE_HANDLE_BASE) return cursor_pic_fail(why, "the handle is below the handles of the cursors of modules");
    off = hnd - FLE_LI_MODULE_HANDLE_BASE;
    if (off % 4u) return cursor_pic_fail(why, "the handle is not in the slot of a module cursor");
    k = (uint32_t)(off / FLE_LI_REALMOD_STRIDE);
    q = (uint32_t)((off % FLE_LI_REALMOD_STRIDE) / 4u);
    if (k == 0) {
        base = FLE_EXE_HANDLE;
    } else {
        if (!FLE_REALMOD_PRESENT() || k > fle_realmod_total() || !fle_realmod_image_mapped((int)k - 1)) return cursor_pic_fail(why, "the cursor is of a real module whose image is not mapped");
        base = fle_realmod_base((int)k - 1);
    }
    if (q >= FLE_LI_NAMED_FIRST && q < FLE_LI_NAMED_FIRST + FLE_LI_NAMED_MAX) {
        named = 1;
        pos = q - FLE_LI_NAMED_FIRST;
    } else if (q >= 1u && q <= (uint32_t)(FLE_LI_MODULE_LAST - FLE_LI_MODULE_FIRST + 1)) {
        named = 0;
        ordinal = (uint32_t)FLE_LI_MODULE_FIRST + q - 1u;
    } else {
        return cursor_pic_fail(why, "the handle is not a cursor that LoadCursorW loaded from a module");
    }
    img_open(api, &im, base);
    kt.is_id = 1;
    kt.id = 12u;   /* RT_GROUP_CURSOR */
    kt.nlen = 0;
    if (im.dir_rva == 0 || !table_find(api, &im, 0, &kt, &f)) return cursor_pic_fail(why, "the image has no RT_GROUP_CURSOR");
    if (!(f >> 31)) fle_stop(api, "malformed resource directory (data entry at the type level)");
    if (named) {
        off2 = f & 0x7fffffffu;
        nn = d16(api, &im, off2 + 12);
        if (pos >= nn) return cursor_pic_fail(why, "the name's position is not one of the named RT_GROUP_CURSOR entries");
        a = d32(api, &im, off2 + 16u + 8u * pos);
        if (!(a >> 31)) fle_stop(api, "malformed resource directory (name entry without the string flag)");
        a &= 0x7fffffffu;
        n = d16(api, &im, a);
        if (n > RES_NAME_MAX) return cursor_pic_fail(why, "the group's name is longer than the page's limit");
        kn.is_id = 0;
        kn.nlen = n;
        for (i = 0; i < n; i++) kn.name[i] = d16(api, &im, a + 2u + 2u * i);
        kn.name[n] = 0;
        {
            uint32_t j;
            for (j = 0; j < n && j < 63u; j++) out->name[j] = kn.name[j] >= 0x20u && kn.name[j] < 0x7fu ? (char)kn.name[j] : '?';
            out->name[j] = 0;
        }
    } else {
        kn.is_id = 1;
        kn.id = ordinal;
        kn.nlen = 0;
        out->name[0] = 0;
    }
    if (find_leaf(api, &im, &kt, &kn, &entry) != 0) return cursor_pic_fail(why, "the RT_GROUP_CURSOR of the handle is not in the image");
    leaf_data(api, &im, entry, &data, &size);
    if (size < 6u + 14u) return cursor_pic_fail(why, "the RT_GROUP_CURSOR is shorter than its NEWHEADER and one entry");
    if ((uint16_t)fle_ld(data, 2) != 0 || (uint16_t)fle_ld(data + 2, 2) != 2) return cursor_pic_fail(why, "the RT_GROUP_CURSOR NEWHEADER is not (Reserved 0, ResType RES_CURSOR)");
    cnt = (uint16_t)fle_ld(data + 4, 2);
    if (cnt != 1u || 6ull + 14ull * cnt > size) return cursor_pic_fail(why, "the RT_GROUP_CURSOR does not have exactly one entry that fits: the size is not chosen (not read)");
    cid = (uint16_t)fle_ld(data + 6u + 12u, 2);
    kt.id = 1u;   /* RT_CURSOR */
    kn.is_id = 1;
    kn.id = cid;
    kn.nlen = 0;
    if (find_leaf(api, &im, &kt, &kn, &entry) != 0) return cursor_pic_fail(why, "the RT_CURSOR that the group names is not in the image");
    leaf_data(api, &im, entry, &cdata, &csize);
    if (csize < 4u + 40u) return cursor_pic_fail(why, "the RT_CURSOR is shorter than its hot spot and BITMAPINFOHEADER");
    hx = (uint16_t)fle_ld(cdata, 2);
    hy = (uint16_t)fle_ld(cdata + 2, 2);
    p = cdata + 4u;
    if ((uint32_t)fle_ld(p, 4) != 40u) return cursor_pic_fail(why, "the RT_CURSOR's DIB header is not a BITMAPINFOHEADER (size 40)");
    w = (uint32_t)fle_ld(p + 4, 4);
    h2 = (uint32_t)fle_ld(p + 8, 4);
    planes = (uint16_t)fle_ld(p + 12, 2);
    bpp = (uint16_t)fle_ld(p + 14, 2);
    comp = (uint32_t)fle_ld(p + 16, 4);
    clr = (uint32_t)fle_ld(p + 32, 4);
    if (planes != 1u || comp != 0u) return cursor_pic_fail(why, "the RT_CURSOR's DIB is compressed or has more than one plane");
    if (w == 0u || w > FLE_CURSOR_PIC_MAX || h2 == 0u || (h2 & 1u) || h2 / 2u > FLE_CURSOR_PIC_MAX) return cursor_pic_fail(why, "the RT_CURSOR's size is not read (above 256, or biHeight is not twice the height)");
    hh = h2 / 2u;
    if (bpp != 1u && bpp != 4u && bpp != 8u && bpp != 24u && bpp != 32u) return cursor_pic_fail(why, "the RT_CURSOR's bit count is not 1, 4, 8, 24 or 32");
    palN = bpp <= 8u ? (clr ? clr : 1u << bpp) : 0u;
    if (bpp <= 8u && palN > (1u << bpp)) return cursor_pic_fail(why, "the RT_CURSOR's palette has more entries than its bit count");
    for (i = 0; i < palN; i++) {
        p = cdata + 4u + 40u + 4u * i;
        pal[i][0] = (uint8_t)fle_ld(p + 2, 1);
        pal[i][1] = (uint8_t)fle_ld(p + 1, 1);
        pal[i][2] = (uint8_t)fle_ld(p, 1);
    }
    xstride = ((w * bpp + 31u) / 32u) * 4u;
    astride = ((w + 31u) / 32u) * 4u;
    xoff = 4u + 40u + 4u * palN;
    aoff = xoff + xstride * hh;
    if ((uint64_t)aoff + (uint64_t)astride * hh > csize) return cursor_pic_fail(why, "the RT_CURSOR is shorter than its XOR and AND masks");
    out->width = w;
    out->height = hh;
    out->hot_x = hx;
    out->hot_y = hy;
    out->cursor_id = cid;
    out->named = named;
    out->ordinal = named ? pos : ordinal;
    out->invert = 0;
    out->alpha = 0;
    out->transparent = 0;
    out->opaque = 0;
    if (bpp == 32u) {   /* Learn (CreateIconIndirect): the colour bitmap with an alpha byte is drawn with it; the AND mask is then ignored (decision 0260) */
        for (y = 0; y < hh && !out->alpha; y++) {
            uint64_t row = cdata + xoff + (uint64_t)xstride * (hh - 1u - y);
            for (x = 0; x < w && !out->alpha; x++) out->alpha = fle_ld(row + 4u * x + 3u, 1) != 0;
        }
    }
    for (y = 0; y < hh; y++) {
        src = hh - 1u - y;
        for (x = 0; x < w; x++) {
            uint64_t xrow = cdata + xoff + (uint64_t)xstride * src, arow = cdata + aoff + (uint64_t)astride * src;
            d = cursor_pic_rgba + 4u * (y * w + x);
            if (bpp == 32u && out->alpha) {
                uint64_t px = xrow + 4u * x;   /* the bytes of a pixel: B, G, R, alpha */
                d[0] = (uint8_t)fle_ld(px + 2, 1);
                d[1] = (uint8_t)fle_ld(px + 1, 1);
                d[2] = (uint8_t)fle_ld(px, 1);
                d[3] = (uint8_t)fle_ld(px + 3, 1);
                if (d[3] == 0) out->transparent++;
                else if (d[3] == 255) out->opaque++;
                continue;
            }
            bit = (uint32_t)((fle_ld(arow + (x >> 3), 1) >> (7u - (x & 7u))) & 1u);
            if (bpp == 1u) {
                rawv = (uint32_t)((fle_ld(xrow + (x >> 3), 1) >> (7u - (x & 7u))) & 1u);
            } else if (bpp == 4u) {
                uint32_t byte = (uint32_t)fle_ld(xrow + (x >> 1), 1);
                rawv = (x & 1u) ? (byte & 15u) : (byte >> 4);
            } else if (bpp == 8u) {
                rawv = (uint32_t)fle_ld(xrow + x, 1);
            } else {
                uint64_t px = xrow + (uint64_t)(bpp / 8u) * x;
                b = (uint32_t)fle_ld(px, 1);
                g = (uint32_t)fle_ld(px + 1, 1);
                r = (uint32_t)fle_ld(px + 2, 1);
                rawv = r | (g << 8) | (b << 16);
            }
            if (bpp <= 8u) {
                if (rawv >= palN) return cursor_pic_fail(why, "a pixel names a palette entry that the palette does not have");
                r = pal[rawv][0];
                g = pal[rawv][1];
                b = pal[rawv][2];
            }
            if (bit) {
                if (rawv != 0) {
                    d[0] = 0;
                    d[1] = 0;
                    d[2] = 0;
                    d[3] = 255;
                    out->invert++;
                } else {
                    d[0] = 0;
                    d[1] = 0;
                    d[2] = 0;
                    d[3] = 0;
                    out->transparent++;
                }
            } else {
                d[0] = (uint8_t)r;
                d[1] = (uint8_t)g;
                d[2] = (uint8_t)b;
                d[3] = 255;
                out->opaque++;
            }
        }
    }
    out->rgba = cursor_pic_rgba;
    out->raw = NULL;
    return 1;
}

/* Decision 0129 (PROVISIONAL), S-version-info-real-resource: the bytes of the RT_VERSION resource (type 16) of the image mapped at FLE_EXE_HANDLE (the lifted DLL, FLEngine_x64.dll), for
 * version!GetFileVersionInfoSizeW / GetFileVersionInfoW / VerQueryValueW (fle_vfs.c). It is the resource that the PE holds, byte for byte (a VS_VERSIONINFO: Learn "VS_VERSIONINFO structure" and
 * "Version Information"); no value is made here. Returns 1 with *va = the VA of the data inside the mapped image and *size = its size, or 0 when the image has no RT_VERSION resource (the leaf is
 * the first of the first name: the PE of FLEngine has exactly one (name 1, language 1033), measured with pefile; several names or languages stop, as find_leaf does for several languages). */
int fle_res_version_block(const char *api, uint64_t *va, uint32_t *size)
{
    return fle_res_version_block_of(api, FLE_EXE_HANDLE, va, size);
}

/* Issue #1501 (Phase B, S-version-info-program-resource): the same for the image mapped at base (a program of the table, PluginManager.exe, has its own RT_VERSION). */
int fle_res_version_block_of(const char *api, uint64_t base, uint64_t *va, uint32_t *size)
{
    res_img im;
    res_key type;
    uint32_t e, f, off, n;

    img_open(api, &im, base);
    if (im.dir_rva == 0) return 0;
    type.is_id = 1;
    type.id = 16u;   /* RT_VERSION: Learn "Resource Types" (the number 16 is winuser.h = UNOFFICIAL; the page names RT_VERSION only) */
    type.nlen = 0;
    if (!table_find(api, &im, 0, &type, &f)) return 0;
    if (!(f >> 31)) fle_stop(api, "malformed resource directory (data entry at the type level)");
    off = f & 0x7fffffffu;
    n = (uint32_t)d16(api, &im, off + 12) + (uint32_t)d16(api, &im, off + 14);
    if (n == 0) return 0;
    if (n > 1) fle_stop(api, "several RT_VERSION names: the choice is not defined");
    f = d32(api, &im, off + 20);
    if (!(f >> 31)) fle_stop(api, "malformed resource directory (data entry at the name level)");
    off = f & 0x7fffffffu;
    n = (uint32_t)d16(api, &im, off + 12) + (uint32_t)d16(api, &im, off + 14);
    if (n == 0) return 0;
    if (n > 1) fle_stop(api, "several language leaves for the RT_VERSION: the language choice is not defined");
    e = d32(api, &im, off + 20);
    if (e >> 31) fle_stop(api, "malformed resource directory (subdirectory at the language level)");
    leaf_data(api, &im, e, va, size);
    return 1;
}
