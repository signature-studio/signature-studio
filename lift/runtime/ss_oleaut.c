/* oleaut32 answers: BSTR, VARIANT, SAFEARRAY, GetErrorInfo (docs/decisions/0037-apis-oleaut-ole.md; the pages read are
 * listed in docs/investigations/apis-oleaut-ole-run.md). Single guest thread. There is no guest-function call-back
 * mechanism, so every input that would call IUnknown::AddRef/Release stops the run through ss_stop (ss_env.h). A VT_RECORD
 * input (IRecordInfo call-backs) answers DISP_E_BADVARTYPE, or NULL for a safe array (ss_warn_once). The inputs the
 * Microsoft pages leave open (a NULL where the page names no result, dest == src, an invalid VARTYPE) answer with the
 * failure value of the page's error column, or the value marked "assumption", and ss_warn_once records the answer.
 * Where a page says only "fails" or names no value, the choice made here is marked "setting" or "inference". Nothing is
 * read from the host. */
#define _GNU_SOURCE
#include <ctype.h>
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#include "ss_runtime.h"
#include "ss_host.h"
#include "ss_imports.h"
#include "ss_env.h"
#include "ss_ptrmap.h"
#include "ss_oleaut.h"

static void check_thread(const char *api)
{
    (void)api;
}

/* VARENUM (Microsoft Learn: VARENUM). */
#define VT_EMPTY    0u
#define VT_NULL     1u
#define VT_I2       2u
#define VT_I4       3u
#define VT_R4       4u
#define VT_R8       5u
#define VT_CY       6u
#define VT_DATE     7u
#define VT_BSTR     8u
#define VT_DISPATCH 9u
#define VT_ERROR    10u
#define VT_BOOL     11u
#define VT_VARIANT  12u
#define VT_UNKNOWN  13u
#define VT_DECIMAL  14u
#define VT_I1       16u
#define VT_UI1      17u
#define VT_UI2      18u
#define VT_UI4      19u
#define VT_I8       20u
#define VT_UI8      21u
#define VT_INT      22u
#define VT_UINT     23u
#define VT_RECORD   36u
#define VT_VECTOR   0x1000u
#define VT_ARRAY    0x2000u
#define VT_BYREF    0x4000u
#define VT_RESERVED 0x8000u
#define VT_TYPEMASK 0x0FFFu

/* VARIANT on x64, from the struct on the VARIANT page with natural alignment: vt (2) and three reserved words, then a
 * 16-byte union (the largest member is the 16-byte BRECORD / DECIMAL). */
#define VAR_VT    0u
#define VAR_VAL   8u
#define VAR_SIZE  24u

/* SAFEARRAY on x64, from the struct on the SAFEARRAY page with natural alignment: cDims (2), fFeatures (2),
 * cbElements (4), cLocks (4), pvData (8 at offset 16), rgsabound at 24, each SAFEARRAYBOUND = cElements (4), lLbound (4). */
#define SA_CDIMS   0u
#define SA_FEAT    2u
#define SA_CBELEM  4u
#define SA_CLOCKS  8u
#define SA_PVDATA  16u
#define SA_BOUNDS  24u
#define SA_BOUND_SIZE 8u

#define FADF_HAVEVARTYPE 0x0080u
#define FADF_BSTR        0x0100u
#define FADF_UNKNOWN     0x0200u
#define FADF_DISPATCH    0x0400u
#define FADF_VARIANT     0x0800u

/* The most bytes of element data one array may hold (a limit of the virtual machine; a larger request fails the way the
 * page allows: SafeArrayCreate returns NULL). */
#define SS_SA_MAX_BYTES UINT64_C(0x40000000)

static ss_pmap bstrs;  /* live BSTR pointer -> character count */
static ss_pmap arrays; /* live SAFEARRAY descriptor -> element VARTYPE */

uint64_t ss_oleaut_bstr_live(void) { return bstrs.live; }
uint64_t ss_oleaut_array_live(void) { return arrays.live; }

/* ---- BSTR ----
 * BSTR page: a 4-byte count of the bytes of the data string (terminator not counted) sits right before the first
 * character, the pointer points at the first character, a NUL WCHAR ends the data. The block is a host calloc block; the
 * 4 bytes of prefix make the BSTR pointer 4 mod 16 (the pages give no alignment). */

/* New BSTR of `chars` characters copied from the guest address `src` (0 = no source: the characters are zero, a choice;
 * the page leaves them uninitialized). Returns 0 when the request is above the limit of the virtual machine (the page
 * allows NULL for insufficient memory). */
static uint64_t bstr_new(const char *api, uint64_t src, uint64_t chars)
{
    uint8_t *blk;
    uint32_t bytes;
    uint64_t p;

    if (chars > SS_BSTR_MAX_CHARS) return 0;
    blk = calloc(1, 4u + (size_t)chars * 2u + 2u);
    if (!blk) return 0;
    bytes = (uint32_t)(chars * 2u);
    memcpy(blk, &bytes, 4);
    if (src != 0 && chars != 0) memcpy(blk + 4, (const void *)ss_addr(src, (unsigned)(chars * 2u), 0), (size_t)chars * 2u);
    p = (uint64_t)(uintptr_t)(blk + 4);
    ss_pm_put(&bstrs, api, p, chars);
    return p;
}

/* The character count of a live BSTR; a pointer that is not one stops the run (a stray pointer, a freed BSTR, a string
 * literal passed as a BSTR). */
static uint64_t bstr_len(const char *api, uint64_t p)
{
    uint64_t n;

    if (!ss_pm_get(&bstrs, p, &n)) ss_stop(api, "pointer is not a live BSTR (freed, never allocated by SysAllocStringLen/SysReAllocStringLen, or a plain string)");
    return n;
}

static void bstr_free(const char *api, uint64_t p)
{
    if (p == 0) return;
    (void)bstr_len(api, p);
    ss_pm_del(&bstrs, p);
    free((void *)(uintptr_t)(p - 4u));
}

/* A copy of a live BSTR (the pages: "a copy of the string is made"); NULL stays NULL (inference: a NULL BSTR is "treated
 * the same as" an empty one by convention, and either answer follows it). Host exhaustion stops. */
static uint64_t bstr_dup(const char *api, uint64_t p)
{
    uint64_t q;

    if (p == 0) return 0;
    q = bstr_new(api, p, bstr_len(api, p));
    if (q == 0) ss_stop(api, "out of memory while copying a BSTR");
    return q;
}

uint64_t ss_oleaut_bstr_alloc_utf16(const uint16_t *w, uint32_t chars)
{
    return bstr_new("ss_oleaut_bstr_alloc_utf16", (uint64_t)(uintptr_t)w, chars);
}

void ss_oleaut_bstr_free(uint64_t bstr)
{
    bstr_free("ss_oleaut_bstr_free", bstr);
}

/* oleaut32!SysAllocStringLen: BSTR f(const OLECHAR *strIn rcx, UINT ui edx). Page: allocates ui + 1 characters, copies ui
 * characters from strIn (which may hold NULs and need not end in one; when not NULL it must be at least ui characters
 * long), puts a NUL after them; NULL when memory is insufficient. strIn NULL: nothing is copied and the page says
 * nothing about the contents; they are zero here (setting). ui 0 gives a valid empty BSTR (the page allocates "ui plus
 * one characters"). */
void ss_imp_SysAllocStringLen(void)
{
    static const char api[] = "SysAllocStringLen";

    check_thread(api);
    R[0] = bstr_new(api, R[1], (uint32_t)R[2]);
}

/* oleaut32!SysFreeString: void f(BSTR rcx). Page: NULL simply returns. A pointer that is not a live BSTR (freed twice,
 * from another allocator) is not defined by the page and stops the run. */
void ss_imp_SysFreeString(void)
{
    check_thread("SysFreeString");
    bstr_free("SysFreeString", R[1]);
}

/* oleaut32!SysReAllocStringLen: INT f(BSTR *pbstr rcx, const OLECHAR *psz rdx, unsigned int len r8d). Page: allocates a
 * new BSTR of len characters copied from psz (NULL: allocated, not initialized; zero here), frees the BSTR *pbstr
 * referred to, stores the new one in *pbstr, returns TRUE; FALSE when memory is insufficient. pbstr NULL is an access
 * violation on the page: FALSE (ss_warn_once, assumption). *pbstr NULL is the "null pointer is a valid BSTR" convention (String Manipulation
 * Functions page): nothing is freed. The copy is made before the old string is freed, so psz inside the old BSTR is
 * safe; a read past the old BSTR's terminator stops. On FALSE *pbstr is unchanged (inference: the page does not say). */
void ss_imp_SysReAllocStringLen(void)
{
    static const char api[] = "SysReAllocStringLen";
    uint64_t pb = R[1], psz = R[2], old, np;
    uint32_t len = (uint32_t)R[8];

    check_thread(api);
    if (pb == 0) {
        ss_warn_once(api, "pbstr is NULL (the page: access violation): FALSE (assumption)");
        R[0] = 0;
        return;
    }
    old = ss_ld(pb, 8);
    if (old != 0) {
        uint64_t on = bstr_len(api, old);

        if (psz >= old && psz < old + 2u * (on + 1u) && psz + 2u * (uint64_t)len > old + 2u * (on + 1u))
            ss_stop(api, "psz is inside the old BSTR and len reads past its terminator");
    }
    np = bstr_new(api, psz, len);
    if (np == 0) {
        R[0] = 0;
        return;
    }
    bstr_free(api, old);
    ss_st(pb, 8, np);
    R[0] = 1;
}

/* ---- classification of a VARTYPE in a VARIANT ----
 * VARENUM page, "where used" table (VARIANT column): VT_BOOL VT_BSTR VT_CY VT_DATE VT_DECIMAL VT_DISPATCH VT_EMPTY
 * VT_ERROR VT_I1 VT_I2 VT_I4 VT_INT VT_NULL VT_R4 VT_R8 VT_RECORD VT_UI1 VT_UI2 VT_UI4 VT_UINT VT_UNKNOWN VT_VARIANT,
 * and the flags VT_ARRAY, VT_BYREF. VT_VECTOR and VT_RESERVED are not VARIANT flags; every other value is not a VARIANT
 * type. VT_I8 and VT_UI8 are not in that column but the VARIANT struct has llVal/ullVal: undecided, so they are
 * DISP_E_BADVARTYPE (ss_warn_once). */
enum { K_BAD = 1, K_PLAIN, K_BSTR, K_UNK, K_ARRAY, K_BYREF };

static int byref_base_ok(unsigned b)
{
    switch (b) {
    case VT_I2: case VT_I4: case VT_R4: case VT_R8: case VT_CY: case VT_DATE: case VT_BSTR: case VT_DISPATCH:
    case VT_ERROR: case VT_BOOL: case VT_VARIANT: case VT_UNKNOWN: case VT_DECIMAL: case VT_I1: case VT_UI1:
    case VT_UI2: case VT_UI4: case VT_INT: case VT_UINT:
        return 1;
    default:
        return 0;
    }
}

static int classify(const char *api, uint16_t vt)
{
    unsigned base = vt & VT_TYPEMASK, flags = vt & ~VT_TYPEMASK;

    if (flags & (VT_VECTOR | VT_RESERVED)) return K_BAD;
    if (base == VT_RECORD) {
        ss_warn_once(api, "VT_RECORD needs IRecordInfo call-backs into guest code: DISP_E_BADVARTYPE (assumption)");
        return K_BAD;
    }
    if (base == VT_I8 || base == VT_UI8) {
        ss_warn_once(api, "VT_I8/VT_UI8 in a VARIANT: the VARENUM page does not list them for VARIANT, the VARIANT page has llVal/ullVal: DISP_E_BADVARTYPE (assumption)");
        return K_BAD;
    }
    if (flags & VT_ARRAY) {
        /* safe-array element types (VARENUM table, "Safe array" column) */
        if (!byref_base_ok(base)) return K_BAD;
        return (flags & VT_BYREF) ? K_BYREF : K_ARRAY;
    }
    if (flags & VT_BYREF) {
        if (base == VT_EMPTY || base == VT_NULL) {
            ss_warn_once(api, "VT_BYREF with VT_EMPTY/VT_NULL is not defined by the pages: DISP_E_BADVARTYPE (assumption)");
            return K_BAD;
        }
        return byref_base_ok(base) ? K_BYREF : K_BAD;
    }
    switch (base) {
    case VT_EMPTY: case VT_NULL: case VT_I2: case VT_I4: case VT_R4: case VT_R8: case VT_CY: case VT_DATE:
    case VT_ERROR: case VT_BOOL: case VT_DECIMAL: case VT_I1: case VT_UI1: case VT_UI2: case VT_UI4: case VT_INT:
    case VT_UINT:
        return K_PLAIN;
    case VT_BSTR:
        return K_BSTR;
    case VT_DISPATCH: case VT_UNKNOWN:
        return K_UNK;
    case VT_VARIANT:
        ss_warn_once(api, "VT_VARIANT without VT_BYREF: the pages only describe VT_VARIANT | VT_BYREF: DISP_E_BADVARTYPE (assumption)");
        return K_BAD;
    default:
        return K_BAD;
    }
}

/* ---- SAFEARRAY element types ----
 * SafeArrayCreate page: neither VT_ARRAY nor VT_BYREF may be set; VT_EMPTY and VT_NULL are not valid base types (NULL
 * is returned); "all other types are legal". The VARENUM table's Safe array column gives the supported set. Sizes are
 * the sizes the VARENUM page names (2-byte integer, 4-byte integer, 4-byte real, 8-byte real, 16-byte DECIMAL, ...);
 * VT_BOOL is a 16-bit VARIANT_BOOL, VT_ERROR a 32-bit SCODE (MS-OAUT IDL: typedef LONG SCODE), VT_CY and VT_DATE 8
 * bytes (CY page: 8-byte integer; DATE: double-precision), the interface and BSTR types pointers, VT_VARIANT the
 * 24-byte VARIANT. fFeatures: the flag texts on the SAFEARRAY page give each flag's meaning, not which flags
 * SafeArrayCreate sets; FADF_BSTR/UNKNOWN/DISPATCH/VARIANT for those element types and FADF_HAVEVARTYPE for the others
 * is a setting. Returns 0 for a type the page makes invalid (the caller returns NULL). */
static uint32_t sa_elem(const char *api, uint16_t vt, uint16_t *feat)
{
    *feat = FADF_HAVEVARTYPE;
    if (vt & (VT_ARRAY | VT_BYREF)) return 0;
    switch (vt) {
    case VT_EMPTY: case VT_NULL: return 0;
    case VT_I1: case VT_UI1: return 1;
    case VT_I2: case VT_UI2: case VT_BOOL: return 2;
    case VT_I4: case VT_UI4: case VT_INT: case VT_UINT: case VT_R4: case VT_ERROR: return 4;
    case VT_R8: case VT_CY: case VT_DATE: return 8;
    case VT_DECIMAL: return 16;
    case VT_BSTR: *feat = FADF_BSTR; return 8;
    case VT_UNKNOWN: *feat = FADF_UNKNOWN; return 8;
    case VT_DISPATCH: *feat = FADF_DISPATCH; return 8;
    case VT_VARIANT: *feat = FADF_VARIANT; return VAR_SIZE;
    case VT_RECORD:
        ss_warn_once(api, "VT_RECORD arrays need IRecordInfo call-backs into guest code: NULL (the invalid-type answer of SafeArrayCreate, assumption)");
        return 0;
    case VT_I8: case VT_UI8:
        ss_warn_once(api, "VT_I8/VT_UI8 element type: the VARENUM table does not list them for safe arrays: NULL (the invalid-type answer of SafeArrayCreate, assumption)");
        return 0;
    default:
        ss_warn_once(api, "element VARTYPE is not in the VARENUM Safe array column: NULL (the invalid-type answer of SafeArrayCreate, assumption)");
        return 0;
    }
}

static uint64_t sa_count(uint64_t psa)
{
    uint32_t d = (uint32_t)ss_ld(psa + SA_CDIMS, 2), i;
    uint64_t n = 1;

    for (i = 0; i < d; i++) n *= (uint32_t)ss_ld(psa + SA_BOUNDS + SA_BOUND_SIZE * i, 4);
    return n;
}

/* A live descriptor's VARTYPE; NULL is the caller's E_INVALIDARG, a pointer that is not a descriptor made by
 * SafeArrayCreate here stops (it may be a guest-built descriptor, which the page's functions do not allow us to judge). */
static uint16_t sa_vt(const char *api, uint64_t psa)
{
    uint64_t v;

    if (!ss_pm_get(&arrays, psa, &v)) ss_stop(api, "psa is not a descriptor made by SafeArrayCreate (freed, guest-built, or stray)");
    return (uint16_t)v;
}

static uint32_t var_clear(const char *api, uint64_t p);
static uint32_t var_copy_val(const char *api, uint64_t dst, uint64_t src);

/* SafeArrayDestroy semantics (page): a locked array is DISP_E_ARRAYISLOCKED and stays; BSTR elements go through
 * SysFreeString, VARIANT elements through VariantClear; objects would be Released (call-back: stops if any is set). */
static uint32_t array_release(const char *api, uint64_t psa)
{
    uint16_t vt;
    uint64_t n, i, data;
    uint32_t es;

    if (psa == 0) {
        ss_warn_once(api, "VT_ARRAY variant with a NULL parray is not defined: E_INVALIDARG (assumption)");
        return SS_HR_E_INVALIDARG;
    }
    vt = sa_vt(api, psa);
    if ((uint32_t)ss_ld(psa + SA_CLOCKS, 4) != 0) return SS_HR_DISP_E_ARRAYISLOCKED;
    n = sa_count(psa);
    es = (uint32_t)ss_ld(psa + SA_CBELEM, 4);
    data = ss_ld(psa + SA_PVDATA, 8);
    for (i = 0; i < n; i++) {
        uint64_t e = data + i * es;

        if (vt == VT_BSTR) {
            bstr_free(api, ss_ld(e, 8));
        } else if (vt == VT_UNKNOWN || vt == VT_DISPATCH) {
            if (ss_ld(e, 8) != 0) ss_stop(api, "releasing an object in a safe array needs IUnknown::Release (guest call-back)");
        } else if (vt == VT_VARIANT) {
            uint32_t hr = var_clear(api, e);

            if (hr != SS_HR_S_OK) return hr;
        }
    }
    ss_pm_del(&arrays, psa);
    free((void *)(uintptr_t)data);
    free((void *)(uintptr_t)psa);
    return SS_HR_S_OK;
}

/* SafeArrayCopy semantics (page): a new descriptor with the same shape; strings and variants are copied with the string
 * and variant functions; objects would be AddRef'd (call-back: stops if any is set). cLocks of the copy is 0 and
 * fFeatures is the source's (inference). An element VARIANT that cannot be copied (an invalid VARTYPE, or a nested array
 * that is NULL) fails the copy with its HRESULT (assumption: the page names no result for a failed element copy). The
 * descriptor is registered first so that array_release frees the partial copy: the elements not copied yet are zero
 * (VT_EMPTY, which releases as nothing), and *out is not set. */
static uint32_t array_copy(const char *api, uint64_t src, uint64_t *out)
{
    uint16_t vt;
    uint32_t dims, es;
    uint64_t n, i, dst, ddata, sdata;

    if (src == 0) {
        ss_warn_once(api, "VT_ARRAY variant with a NULL parray is not defined: E_INVALIDARG (assumption)");
        return SS_HR_E_INVALIDARG;
    }
    vt = sa_vt(api, src);
    dims = (uint32_t)ss_ld(src + SA_CDIMS, 2);
    es = (uint32_t)ss_ld(src + SA_CBELEM, 4);
    n = sa_count(src);
    dst = (uint64_t)(uintptr_t)calloc(1, SA_BOUNDS + (size_t)SA_BOUND_SIZE * dims);
    ddata = (uint64_t)(uintptr_t)calloc(1, (size_t)n * es + 1u);
    if (!dst || !ddata) ss_stop(api, "out of memory while copying a safe array");
    memcpy((void *)(uintptr_t)dst, (const void *)ss_addr(src, (unsigned)(SA_BOUNDS + (size_t)SA_BOUND_SIZE * dims), 0), SA_BOUNDS + (size_t)SA_BOUND_SIZE * dims);
    ss_st(dst + SA_CLOCKS, 4, 0);
    ss_st(dst + SA_PVDATA, 8, ddata);
    ss_pm_put(&arrays, api, dst, vt);
    sdata = ss_ld(src + SA_PVDATA, 8);
    for (i = 0; i < n; i++) {
        uint64_t s = sdata + i * es, d = ddata + i * es;

        if (vt == VT_BSTR) {
            ss_st(d, 8, bstr_dup(api, ss_ld(s, 8)));
        } else if (vt == VT_UNKNOWN || vt == VT_DISPATCH) {
            if (ss_ld(s, 8) != 0) ss_stop(api, "copying an object in a safe array needs IUnknown::AddRef (guest call-back)");
        } else if (vt == VT_VARIANT) {
            uint32_t hr = var_copy_val(api, d, s);

            if (hr != SS_HR_S_OK) {
                ss_warn_once(api, "an element VARIANT of the safe array cannot be copied (its VARTYPE is invalid, or a nested array is NULL): the partial copy is released and the element's HRESULT is returned (assumption)");
                (void)array_release(api, dst);
                return hr;
            }
        } else {
            memcpy((void *)(uintptr_t)d, (const void *)ss_addr(s, es, 0), es);
        }
    }
    *out = dst;
    return SS_HR_S_OK;
}

/* ---- VARIANT ---- */

/* uint64_t ss_call_guest(...): the callback mechanism (ss_callback.c, decision 0064). Weak: a link without it keeps the stop by name. */
uint64_t ss_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9) __attribute__((weak));

/* Release of an interface that a VARIANT owns (Issue #1355: a host object that FLEngine passes to WebView2 is released by VariantClear): the guest's own IUnknown::Release,
 * slot 2 of its vtable, called with the object as `this` through ss_call_guest (the call-back of the page's Release, which the guest's Delphi object implements). */
static void release_iface(const char *api, uint64_t obj)
{
    uint64_t vt, fn;

    if (ss_call_guest == NULL) ss_stop(api, "VT_UNKNOWN/VT_DISPATCH with an object needs IUnknown::Release (guest call-back), and the callback mechanism is not linked");
    vt = ss_ld(obj, 8);
    fn = ss_ld(vt + 2u * 8u, 8);
    ss_call_guest(fn, obj, 0, 0, 0);
}

/* VariantClear semantics (page): the contents are released first (VT_BSTR: the string is freed; VT_ARRAY: the array is
 * freed, DISP_E_ARRAYISLOCKED when it is locked; VT_DISPATCH/VT_UNKNOWN: Release, a call-back, a NULL interface pointer has nothing to release, inference), VT_BYREF variants own nothing (page: for
 * object references; extended to the other by-reference types because VT_BYREF is "a void pointer for local use"), then
 * vt is set to VT_EMPTY. An invalid vt is DISP_E_BADVARTYPE and nothing changes. */
static uint32_t var_clear(const char *api, uint64_t p)
{
    uint16_t vt = (uint16_t)ss_ld(p + VAR_VT, 2);

    switch (classify(api, vt)) {
    case K_BAD:
        return SS_HR_DISP_E_BADVARTYPE;
    case K_BSTR:
        bstr_free(api, ss_ld(p + VAR_VAL, 8));
        break;
    case K_UNK:
        if (ss_ld(p + VAR_VAL, 8) != 0) release_iface(api, ss_ld(p + VAR_VAL, 8));
        break;
    case K_ARRAY: {
        uint32_t hr = array_release(api, ss_ld(p + VAR_VAL, 8));

        if (hr != SS_HR_S_OK) return hr;
        break;
    }
    default:
        break;
    }
    ss_st(p + VAR_VT, 2, VT_EMPTY);
    return SS_HR_S_OK;
}

/* Exact copy of the 24 bytes (page: "an exact copy of the contents"), then the owned parts are made new: a BSTR is
 * copied, an array is copied; an object would be AddRef'd (call-back: a non-NULL pointer stops); a by-reference variant
 * is copied as the pointer (page: no reference count is changed for object references). `dst` is not cleared here. */
static uint32_t var_copy_val(const char *api, uint64_t dst, uint64_t src)
{
    switch (classify(api, (uint16_t)ss_ld(src + VAR_VT, 2))) {
    case K_BAD:
        return SS_HR_DISP_E_BADVARTYPE;
    case K_BSTR: {
        uint64_t q = bstr_dup(api, ss_ld(src + VAR_VAL, 8));

        memmove((void *)ss_addr(dst, VAR_SIZE, 1), (const void *)ss_addr(src, VAR_SIZE, 0), VAR_SIZE);
        ss_st(dst + VAR_VAL, 8, q);
        return SS_HR_S_OK;
    }
    case K_UNK:
        if (ss_ld(src + VAR_VAL, 8) != 0) ss_stop(api, "copying VT_UNKNOWN/VT_DISPATCH with an object needs IUnknown::AddRef (guest call-back)");
        break;
    case K_ARRAY: {
        uint64_t q = 0;
        uint32_t hr = array_copy(api, ss_ld(src + VAR_VAL, 8), &q);

        if (hr != SS_HR_S_OK) return hr;
        memmove((void *)ss_addr(dst, VAR_SIZE, 1), (const void *)ss_addr(src, VAR_SIZE, 0), VAR_SIZE);
        ss_st(dst + VAR_VAL, 8, q);
        return SS_HR_S_OK;
    }
    default:
        break;
    }
    memmove((void *)ss_addr(dst, VAR_SIZE, 1), (const void *)ss_addr(src, VAR_SIZE, 0), VAR_SIZE);
    return SS_HR_S_OK;
}

/* The by-value size of a by-reference base type (the VARIANT page's pXxxVal members). */
static uint32_t deref_size(unsigned base)
{
    switch (base) {
    case VT_I1: case VT_UI1: return 1;
    case VT_I2: case VT_UI2: case VT_BOOL: return 2;
    case VT_I4: case VT_UI4: case VT_INT: case VT_UINT: case VT_R4: case VT_ERROR: return 4;
    case VT_R8: case VT_CY: case VT_DATE: return 8;
    default: return 0;
    }
}

/* VariantCopyInd semantics (page): a copy of the value, "performing the necessary indirection if the source is
 * VT_BYREF"; the destination is by value ((VT_BYREF | VT_I2) gives VT_I2). For (VT_BYREF | VT_VARIANT) the contained
 * variant is copied, and dereferenced too when it is by reference; the VARIANT page forbids a contained
 * VT_VARIANT | VT_BYREF, which is DISP_E_BADVARTYPE (ss_warn_once). The unused bytes of the by-value result are zero (setting). */
static uint32_t var_deref_into(const char *api, uint64_t dst, uint64_t src, int depth)
{
    uint16_t vt = (uint16_t)ss_ld(src + VAR_VT, 2);
    uint64_t ptr;
    unsigned base = vt & VT_TYPEMASK;
    uint8_t tmp[VAR_SIZE];

    switch (classify(api, vt)) {
    case K_BAD:
        return SS_HR_DISP_E_BADVARTYPE;
    case K_BYREF:
        break;
    default:
        return var_copy_val(api, dst, src);
    }
    ptr = ss_ld(src + VAR_VAL, 8);
    if (ptr == 0) {
        ss_warn_once(api, "a by-reference VARIANT with a NULL pointer is not defined by the pages: E_INVALIDARG (assumption)");
        return SS_HR_E_INVALIDARG;
    }
    memset(tmp, 0, sizeof tmp);
    if (vt & VT_ARRAY) {
        uint64_t q = 0;
        uint32_t hr = array_copy(api, ss_ld(ptr, 8), &q);

        if (hr != SS_HR_S_OK) return hr;
        ss_st((uint64_t)(uintptr_t)tmp + VAR_VT, 2, VT_ARRAY | base);
        ss_st((uint64_t)(uintptr_t)tmp + VAR_VAL, 8, q);
    } else if (base == VT_VARIANT) {
        if (depth > 0) {
            ss_warn_once(api, "a contained VT_VARIANT | VT_BYREF variant (the VARIANT page forbids it): DISP_E_BADVARTYPE (assumption)");
            return SS_HR_DISP_E_BADVARTYPE;
        }
        return var_deref_into(api, dst, ptr, depth + 1);
    } else if (base == VT_BSTR) {
        ss_st((uint64_t)(uintptr_t)tmp + VAR_VT, 2, VT_BSTR);
        ss_st((uint64_t)(uintptr_t)tmp + VAR_VAL, 8, bstr_dup(api, ss_ld(ptr, 8)));
    } else if (base == VT_DISPATCH || base == VT_UNKNOWN) {
        if (ss_ld(ptr, 8) != 0) ss_stop(api, "dereferencing VT_UNKNOWN/VT_DISPATCH with an object needs IUnknown::AddRef (guest call-back)");
        ss_st((uint64_t)(uintptr_t)tmp + VAR_VT, 2, base);
    } else if (base == VT_DECIMAL) {
        memcpy(tmp + 2, (const void *)ss_addr(ptr + 2, 14, 0), 14);
        ss_st((uint64_t)(uintptr_t)tmp + VAR_VT, 2, VT_DECIMAL);
    } else {
        uint32_t sz = deref_size(base);

        memcpy(tmp + VAR_VAL, (const void *)ss_addr(ptr, sz, 0), sz);
        ss_st((uint64_t)(uintptr_t)tmp + VAR_VT, 2, base);
    }
    memcpy((void *)ss_addr(dst, VAR_SIZE, 1), tmp, VAR_SIZE);
    return SS_HR_S_OK;
}

/* oleaut32!VariantInit: void f(VARIANTARG *rcx). Page: sets the vt field to VT_EMPTY and does not interpret the current
 * contents; nothing else is written. NULL writes nothing and returns (the page names no behavior: ss_warn_once). */
void ss_imp_VariantInit(void)
{
    check_thread("VariantInit");
    if (R[1] == 0) {
        ss_warn_once("VariantInit", "pvarg is NULL: the page names no behaviour: nothing is written (assumption)");
        return;
    }
    ss_st(R[1] + VAR_VT, 2, VT_EMPTY);
}

/* oleaut32!VariantClear: HRESULT f(VARIANTARG *rcx). See var_clear. NULL is E_INVALIDARG (the page lists it as "one of
 * the arguments is not valid"). */
void ss_imp_VariantClear(void)
{
    check_thread("VariantClear");
    if (R[1] == 0) {
        R[0] = SS_HR_E_INVALIDARG;
        return;
    }
    R[0] = var_clear("VariantClear", R[1]);
}

/* oleaut32!VariantCopy: HRESULT f(VARIANTARG *dest rcx, const VARIANTARG *src rdx). Page: dest (a valid initialized
 * variant) is cleared as VariantClear does, then receives an exact copy of src. The order here: src is checked first
 * (DISP_E_BADVARTYPE, dest untouched), then dest is cleared (its error is returned and src is not copied), then the
 * copy is made. dest == src is not defined by the page: E_INVALIDARG (ss_warn_once). NULL is E_INVALIDARG. */
void ss_imp_VariantCopy(void)
{
    static const char api[] = "VariantCopy";
    uint64_t dst = R[1], src = R[2];
    uint32_t hr;

    check_thread(api);
    if (dst == 0 || src == 0) {
        R[0] = SS_HR_E_INVALIDARG;
        return;
    }
    if (dst == src) {
        ss_warn_once(api, "dest equals src (the page does not define it): E_INVALIDARG (assumption)");
        R[0] = SS_HR_E_INVALIDARG;
        return;
    }
    if (classify(api, (uint16_t)ss_ld(src + VAR_VT, 2)) == K_BAD) {
        R[0] = SS_HR_DISP_E_BADVARTYPE;
        return;
    }
    hr = var_clear(api, dst);
    if (hr != SS_HR_S_OK) {
        R[0] = hr;
        return;
    }
    R[0] = var_copy_val(api, dst, src);
}

/* oleaut32!VariantCopyInd: HRESULT f(VARIANT *dest rcx, const VARIANTARG *src rdx). See var_deref_into. dest is cleared
 * first as in VariantCopy ("frees any existing contents of pvarDest"); dest == src is E_INVALIDARG (ss_warn_once); NULL is E_INVALIDARG. */
void ss_imp_VariantCopyInd(void)
{
    static const char api[] = "VariantCopyInd";
    uint64_t dst = R[1], src = R[2];
    uint32_t hr;

    check_thread(api);
    if (dst == 0 || src == 0) {
        R[0] = SS_HR_E_INVALIDARG;
        return;
    }
    if (dst == src) {
        ss_warn_once(api, "dest equals src (the page does not define it): E_INVALIDARG (assumption)");
        R[0] = SS_HR_E_INVALIDARG;
        return;
    }
    if (classify(api, (uint16_t)ss_ld(src + VAR_VT, 2)) == K_BAD) {
        R[0] = SS_HR_DISP_E_BADVARTYPE;
        return;
    }
    hr = var_clear(api, dst);
    if (hr != SS_HR_S_OK) {
        R[0] = hr;
        return;
    }
    R[0] = var_deref_into(api, dst, src, 0);
}

#define SS_VARIANT_NOVALUEPROP    0x0001u
#define SS_VARIANT_ALPHABOOL      0x0002u
#define SS_VARIANT_NOUSEROVERRIDE 0x0004u

static int var_round_to_i64(double d, int64_t lo, int64_t hi, int64_t *out)
{
    double r;

    if (!isfinite(d)) return 0;
    r = rint(d);
    if (!isfinite(r) || r < (double)lo || r > (double)hi) return 0;
    *out = (int64_t)r;
    return 1;
}

static int var_to_double(const char *api, uint64_t src, double *out)
{
    uint16_t vt = (uint16_t)ss_ld(src + VAR_VT, 2);

    switch (vt) {
    case VT_EMPTY:
    case VT_NULL:
        *out = 0.0;
        return 1;
    case VT_I1:
        *out = (double)(int8_t)(uint8_t)ss_ld(src + VAR_VAL, 1);
        return 1;
    case VT_UI1:
        *out = (double)(uint8_t)ss_ld(src + VAR_VAL, 1);
        return 1;
    case VT_I2:
        *out = (double)(int16_t)(uint16_t)ss_ld(src + VAR_VAL, 2);
        return 1;
    case VT_UI2:
        *out = (double)(uint16_t)ss_ld(src + VAR_VAL, 2);
        return 1;
    case VT_I4:
    case VT_INT:
        *out = (double)(int32_t)(uint32_t)ss_ld(src + VAR_VAL, 4);
        return 1;
    case VT_UI4:
    case VT_UINT:
        *out = (double)(uint32_t)ss_ld(src + VAR_VAL, 4);
        return 1;
    case VT_R4: {
        uint32_t bits = (uint32_t)ss_ld(src + VAR_VAL, 4);
        float f;
        memcpy(&f, &bits, 4);
        *out = (double)f;
        return 1;
    }
    case VT_R8: {
        uint64_t bits = ss_ld(src + VAR_VAL, 8);
        double d;
        memcpy(&d, &bits, 8);
        *out = d;
        return 1;
    }
    case VT_BOOL:
        *out = ((int16_t)(uint16_t)ss_ld(src + VAR_VAL, 2) != 0) ? -1.0 : 0.0;
        return 1;
    case VT_BSTR: {
        uint64_t bs = ss_ld(src + VAR_VAL, 8);
        uint64_t n = bs ? bstr_len(api, bs) : 0;
        char buf[128];
        char *end = NULL;
        double d;
        if (n == 0 || n >= sizeof buf) return 0;
        for (uint64_t i = 0; i < n; i++) {
            uint16_t c = (uint16_t)ss_ld(bs + 2u * i, 2);
            if (c == 0 || c >= 0x80u) return 0;
            buf[i] = (char)c;
        }
        buf[n] = 0;
        {
            char *p = buf;
            char *q = buf + n;
            while (p < q && isspace((unsigned char)*p)) p++;
            while (q > p && isspace((unsigned char)q[-1])) q--;
            *q = 0;
            if (p == q) return 0;
            if (strcasecmp(p, "true") == 0) {
                *out = -1.0;
                return 1;
            }
            if (strcasecmp(p, "false") == 0) {
                *out = 0.0;
                return 1;
            }
            d = strtod(p, &end);
            if (end == p || *end != 0 || !isfinite(d)) return 0;
            *out = d;
            return 1;
        }
    }
    default:
        return 0;
    }
}

static uint64_t bstr_from_ascii(const char *api, const char *s)
{
    size_t n = strlen(s);
    uint16_t tmp[128];
    if (n >= sizeof tmp / sizeof tmp[0]) n = sizeof tmp / sizeof tmp[0] - 1u;
    for (size_t i = 0; i < n; i++) tmp[i] = (uint16_t)(unsigned char)s[i];
    return bstr_new(api, (uint64_t)(uintptr_t)tmp, (uint64_t)n);
}

/* oleaut32!VariantChangeType: HRESULT f(VARIANTARG *dest rcx, const VARIANTARG *src rdx, USHORT wFlags r8w, VARTYPE vt r9w).
 * Converts between matching types, dereferences VT_BYREF sources, honors VARIANT_ALPHABOOL, and performs
 * range-checked Win32 scalar coercions across VT_EMPTY/VT_NULL, VT_BOOL, integer types, VT_R4/VT_R8, and VT_BSTR. */
void ss_imp_VariantChangeType(void)
{
    static const char api[] = "VariantChangeType";
    const uint16_t allowed_flags = SS_VARIANT_NOVALUEPROP | SS_VARIANT_ALPHABOOL | SS_VARIANT_NOUSEROVERRIDE;
    uint64_t dst = R[1], src = R[2];
    uint16_t flags = (uint16_t)R[8], vt = (uint16_t)R[9], svt;
    int sk;
    uint8_t deref[VAR_SIZE], out[VAR_SIZE];
    uint64_t eff_src = src;
    int owns_deref = 0;

    check_thread(api);
    if (dst == 0 || src == 0 || (flags & ~allowed_flags) != 0) {
        R[0] = SS_HR_E_INVALIDARG;
        return;
    }
    svt = (uint16_t)ss_ld(src + VAR_VT, 2);
    sk = classify(api, svt);
    if (sk == K_BAD || classify(api, vt) == K_BAD) {
        R[0] = SS_HR_DISP_E_BADVARTYPE;
        return;
    }
    if (vt & (VT_BYREF | VT_ARRAY)) {
        R[0] = SS_HR_DISP_E_BADVARTYPE;
        return;
    }
    if (sk == K_ARRAY || (svt & VT_ARRAY)) {
        R[0] = SS_HR_DISP_E_TYPEMISMATCH;
        return;
    }
    if (sk == K_BYREF) {
        memset(deref, 0, sizeof deref);
        if (var_deref_into(api, (uint64_t)(uintptr_t)deref, src, 0) != SS_HR_S_OK) {
            R[0] = SS_HR_DISP_E_TYPEMISMATCH;
            return;
        }
        eff_src = (uint64_t)(uintptr_t)deref;
        svt = (uint16_t)ss_ld(eff_src + VAR_VT, 2);
        owns_deref = 1;
    }
    if (svt == vt) {
        if (owns_deref) {
            if (dst == src) (void)var_clear(api, dst);
            memcpy((void *)ss_addr(dst, VAR_SIZE, 1), deref, VAR_SIZE);
            R[0] = SS_HR_S_OK;
        } else if (dst != src) {
            R[0] = var_copy_val(api, dst, src);
        } else {
            R[0] = SS_HR_S_OK;
        }
        return;
    }
    memset(out, 0, sizeof out);
    ss_st((uint64_t)(uintptr_t)out + VAR_VT, 2, vt);
    if (vt == VT_EMPTY || vt == VT_NULL) {
        /* out already zeroed with target vt */
    } else if (vt == VT_BSTR) {
        char buf[96];
        double d = 0.0;
        if (svt == VT_EMPTY || svt == VT_NULL) {
            buf[0] = 0;
        } else if (svt == VT_BOOL) {
            int truthy = (int16_t)(uint16_t)ss_ld(eff_src + VAR_VAL, 2) != 0;
            if (flags & SS_VARIANT_ALPHABOOL) snprintf(buf, sizeof buf, "%s", truthy ? "True" : "False");
            else snprintf(buf, sizeof buf, "%s", truthy ? "-1" : "0");
        } else if (svt == VT_I1 || svt == VT_I2 || svt == VT_I4 || svt == VT_INT) {
            int64_t iv = 0;
            (void)var_to_double(api, eff_src, &d);
            (void)var_round_to_i64(d, INT64_C(-2147483648), INT64_C(2147483647), &iv);
            snprintf(buf, sizeof buf, "%lld", (long long)iv);
        } else if (svt == VT_UI1 || svt == VT_UI2 || svt == VT_UI4 || svt == VT_UINT) {
            int64_t uv = 0;
            (void)var_to_double(api, eff_src, &d);
            (void)var_round_to_i64(d, 0, INT64_C(4294967295), &uv);
            snprintf(buf, sizeof buf, "%llu", (unsigned long long)uv);
        } else if (var_to_double(api, eff_src, &d)) {
            if (!isfinite(d)) {
                if (owns_deref) (void)var_clear(api, eff_src);
                R[0] = SS_HR_DISP_E_OVERFLOW;
                return;
            }
            snprintf(buf, sizeof buf, "%.15g", d);
        } else {
            if (owns_deref) (void)var_clear(api, eff_src);
            R[0] = SS_HR_DISP_E_TYPEMISMATCH;
            return;
        }
        ss_st((uint64_t)(uintptr_t)out + VAR_VAL, 8, bstr_from_ascii(api, buf));
    } else {
        double d = 0.0;
        int64_t iv = 0;
        if (!var_to_double(api, eff_src, &d)) {
            if (owns_deref) (void)var_clear(api, eff_src);
            R[0] = SS_HR_DISP_E_TYPEMISMATCH;
            return;
        }
        switch (vt) {
        case VT_BOOL:
            if (!isfinite(d)) {
                if (owns_deref) (void)var_clear(api, eff_src);
                R[0] = SS_HR_DISP_E_OVERFLOW;
                return;
            }
            ss_st((uint64_t)(uintptr_t)out + VAR_VAL, 2, d != 0.0 ? 0xFFFFu : 0u);
            break;
        case VT_I1:
            if (!var_round_to_i64(d, -128, 127, &iv)) {
                if (owns_deref) (void)var_clear(api, eff_src);
                R[0] = SS_HR_DISP_E_OVERFLOW;
                return;
            }
            ss_st((uint64_t)(uintptr_t)out + VAR_VAL, 1, (uint8_t)(int8_t)iv);
            break;
        case VT_UI1:
            if (!var_round_to_i64(d, 0, 255, &iv)) {
                if (owns_deref) (void)var_clear(api, eff_src);
                R[0] = SS_HR_DISP_E_OVERFLOW;
                return;
            }
            ss_st((uint64_t)(uintptr_t)out + VAR_VAL, 1, (uint8_t)iv);
            break;
        case VT_I2:
            if (!var_round_to_i64(d, -32768, 32767, &iv)) {
                if (owns_deref) (void)var_clear(api, eff_src);
                R[0] = SS_HR_DISP_E_OVERFLOW;
                return;
            }
            ss_st((uint64_t)(uintptr_t)out + VAR_VAL, 2, (uint16_t)(int16_t)iv);
            break;
        case VT_UI2:
            if (!var_round_to_i64(d, 0, 65535, &iv)) {
                if (owns_deref) (void)var_clear(api, eff_src);
                R[0] = SS_HR_DISP_E_OVERFLOW;
                return;
            }
            ss_st((uint64_t)(uintptr_t)out + VAR_VAL, 2, (uint16_t)iv);
            break;
        case VT_I4:
        case VT_INT:
            if (!var_round_to_i64(d, INT64_C(-2147483648), INT64_C(2147483647), &iv)) {
                if (owns_deref) (void)var_clear(api, eff_src);
                R[0] = SS_HR_DISP_E_OVERFLOW;
                return;
            }
            ss_st((uint64_t)(uintptr_t)out + VAR_VAL, 4, (uint32_t)(int32_t)iv);
            break;
        case VT_UI4:
        case VT_UINT:
            if (!var_round_to_i64(d, 0, INT64_C(4294967295), &iv)) {
                if (owns_deref) (void)var_clear(api, eff_src);
                R[0] = SS_HR_DISP_E_OVERFLOW;
                return;
            }
            ss_st((uint64_t)(uintptr_t)out + VAR_VAL, 4, (uint32_t)iv);
            break;
        case VT_R4: {
            float f = (float)d;
            uint32_t bits = 0;
            if (!isfinite(d) || !isfinite(f)) {
                if (owns_deref) (void)var_clear(api, eff_src);
                R[0] = SS_HR_DISP_E_OVERFLOW;
                return;
            }
            memcpy(&bits, &f, 4);
            ss_st((uint64_t)(uintptr_t)out + VAR_VAL, 4, bits);
            break;
        }
        case VT_R8: {
            uint64_t bits = 0;
            if (!isfinite(d)) {
                if (owns_deref) (void)var_clear(api, eff_src);
                R[0] = SS_HR_DISP_E_OVERFLOW;
                return;
            }
            memcpy(&bits, &d, 8);
            ss_st((uint64_t)(uintptr_t)out + VAR_VAL, 8, bits);
            break;
        }
        default:
            if (owns_deref) (void)var_clear(api, eff_src);
            R[0] = SS_HR_DISP_E_TYPEMISMATCH;
            return;
        }
    }
    if (owns_deref) (void)var_clear(api, eff_src);
    if (dst == src) (void)var_clear(api, dst);
    memcpy((void *)ss_addr(dst, VAR_SIZE, 1), out, VAR_SIZE);
    R[0] = SS_HR_S_OK;
}

/* ---- SAFEARRAY functions ---- */

/* oleaut32!SafeArrayCreate: SAFEARRAY *f(VARTYPE vt cx, UINT cDims edx, SAFEARRAYBOUND *rgsabound r8). Page: a new
 * descriptor with allocated and initialized data (zero here, inference: "initializes"), NULL if the array could not be
 * created; VT_ARRAY/VT_BYREF/VT_EMPTY/VT_NULL are not valid base types (NULL). Only cDims 1 is implemented: the pages are
 * not consistent about the order of several dimensions (the SAFEARRAY page puts the left-most bound in rgsabound[0] while
 * SafeArrayGetElement puts the right-most index in rgIndices[0], and the array functions page says the data is
 * column-major), so any other count is NULL. cElements 0 is not defined by the page: NULL too (assumption). A request above
 * SS_SA_MAX_BYTES is NULL. */
void ss_imp_SafeArrayCreate(void)
{
    static const char api[] = "SafeArrayCreate";
    uint16_t vt = (uint16_t)R[1], feat;
    uint32_t dims = (uint32_t)R[2], es, cel;
    uint64_t bounds = R[8], total, psa, data;

    check_thread(api);
    es = sa_elem(api, vt, &feat);
    if (es == 0) {
        R[0] = 0;
        return;
    }
    if (dims != 1) {
        ss_warn_once(api, "cDims is not 1: the order of several dimensions is not settled by the pages: NULL (assumption)");
        R[0] = 0;
        return;
    }
    if (bounds == 0) {
        R[0] = 0;
        return;
    }
    cel = (uint32_t)ss_ld(bounds, 4);
    if (cel == 0) {
        ss_warn_once(api, "cElements 0 is not defined by the page: NULL (assumption)");
        R[0] = 0;
        return;
    }
    total = (uint64_t)cel * es;
    if (total > SS_SA_MAX_BYTES) {
        R[0] = 0;
        return;
    }
    psa = (uint64_t)(uintptr_t)calloc(1, SA_BOUNDS + SA_BOUND_SIZE);
    data = (uint64_t)(uintptr_t)calloc(1, (size_t)total);
    if (!psa || !data) {
        free((void *)(uintptr_t)psa);
        free((void *)(uintptr_t)data);
        R[0] = 0;
        return;
    }
    ss_st(psa + SA_CDIMS, 2, 1);
    ss_st(psa + SA_FEAT, 2, feat);
    ss_st(psa + SA_CBELEM, 4, es);
    ss_st(psa + SA_PVDATA, 8, data);
    ss_st(psa + SA_BOUNDS, 4, cel);
    ss_st(psa + SA_BOUNDS + 4, 4, ss_ld(bounds + 4, 4));
    ss_pm_put(&arrays, api, psa, vt);
    R[0] = psa;
}

/* Common part of SafeArrayGetLBound/GetUBound: psa rcx, nDim edx, out r8. The first dimension is nDim 1 (the Microsoft
 * Learn samples that call these functions on one-dimensional arrays pass 1, e.g. the ADSI "Example Code for Reading
 * Attributes" and the Mobile Broadband "Working With SafeArrays" samples); nDim 0 or above cDims is DISP_E_BADINDEX
 * (page: "the specified index is out of bounds"). NULL psa or out is E_INVALIDARG. */
static void sa_bound(const char *api, int upper)
{
    uint64_t psa = R[1], out = R[8];
    uint32_t nd = (uint32_t)R[2];
    int64_t v;

    check_thread(api);
    if (psa == 0 || out == 0) {
        R[0] = SS_HR_E_INVALIDARG;
        return;
    }
    (void)sa_vt(api, psa);
    if (nd < 1u || nd > (uint32_t)ss_ld(psa + SA_CDIMS, 2)) {
        R[0] = SS_HR_DISP_E_BADINDEX;
        return;
    }
    v = (int32_t)ss_ld(psa + SA_BOUNDS + SA_BOUND_SIZE * (nd - 1u) + 4, 4);
    if (upper) {
        v += (int64_t)(uint32_t)ss_ld(psa + SA_BOUNDS + SA_BOUND_SIZE * (nd - 1u), 4) - 1;
        if (v > INT32_MAX || v < INT32_MIN) {
            R[0] = SS_HR_DISP_E_OVERFLOW;
            return;
        }
    }
    ss_st(out, 4, (uint32_t)(int32_t)v);
    R[0] = SS_HR_S_OK;
}

/* oleaut32!SafeArrayGetLBound / SafeArrayGetUBound: HRESULT f(SAFEARRAY *psa, UINT nDim, LONG *). The upper bound is
 * lLbound + cElements - 1 and DISP_E_OVERFLOW when that leaves the 32-bit LONG (page: "overflow occurred while
 * computing the upper bound"). */
void ss_imp_SafeArrayGetLBound(void) { sa_bound("SafeArrayGetLBound", 0); }
void ss_imp_SafeArrayGetUBound(void) { sa_bound("SafeArrayGetUBound", 1); }

/* oleaut32!SafeArrayAccessData: HRESULT f(SAFEARRAY *psa rcx, void **ppvData rdx). Page: increments the lock count and
 * returns the data pointer. NULL arguments are E_INVALIDARG; a lock count at its maximum is E_UNEXPECTED ("the array
 * could not be locked"). */
void ss_imp_SafeArrayAccessData(void)
{
    static const char api[] = "SafeArrayAccessData";
    uint64_t psa = R[1], out = R[2];
    uint32_t cl;

    check_thread(api);
    if (psa == 0 || out == 0) {
        R[0] = SS_HR_E_INVALIDARG;
        return;
    }
    (void)sa_vt(api, psa);
    cl = (uint32_t)ss_ld(psa + SA_CLOCKS, 4);
    if (cl == UINT32_MAX) {
        R[0] = SS_HR_E_UNEXPECTED;
        return;
    }
    ss_st(psa + SA_CLOCKS, 4, cl + 1u);
    ss_st(out, 8, ss_ld(psa + SA_PVDATA, 8));
    R[0] = SS_HR_S_OK;
}

/* oleaut32!SafeArrayUnaccessData: HRESULT f(SAFEARRAY *psa rcx). Page: decrements the lock count. A count that is
 * already 0 is E_UNEXPECTED ("the array could not be unlocked"; the SAFEARRAY page names E_UNEXPECTED for an
 * inconsistent lock count). NULL is E_INVALIDARG. The pointer from SafeArrayAccessData stays usable (the page calls it
 * invalid; nothing is done to make it so). */
void ss_imp_SafeArrayUnaccessData(void)
{
    static const char api[] = "SafeArrayUnaccessData";
    uint64_t psa = R[1];
    uint32_t cl;

    check_thread(api);
    if (psa == 0) {
        R[0] = SS_HR_E_INVALIDARG;
        return;
    }
    (void)sa_vt(api, psa);
    cl = (uint32_t)ss_ld(psa + SA_CLOCKS, 4);
    if (cl == 0) {
        R[0] = SS_HR_E_UNEXPECTED;
        return;
    }
    ss_st(psa + SA_CLOCKS, 4, cl - 1u);
    R[0] = SS_HR_S_OK;
}

/* The element address for the indexes at rgIndices (one dimension): E_INVALIDARG for a NULL descriptor or vector,
 * DISP_E_BADINDEX when the index is outside [lLbound, lLbound + cElements - 1]. Returns the HRESULT; *elem is set on S_OK. */
static uint32_t sa_elem_addr(const char *api, uint64_t psa, uint64_t idx, uint64_t *elem)
{
    int64_t i, lb;
    uint64_t cel;

    if (psa == 0 || idx == 0) return SS_HR_E_INVALIDARG;
    (void)sa_vt(api, psa);
    if ((uint32_t)ss_ld(psa + SA_CDIMS, 2) != 1u) ss_stop(api, "descriptor has more than one dimension");
    i = (int32_t)ss_ld(idx, 4);
    lb = (int32_t)ss_ld(psa + SA_BOUNDS + 4, 4);
    cel = (uint32_t)ss_ld(psa + SA_BOUNDS, 4);
    if (i < lb || (uint64_t)(i - lb) >= cel) return SS_HR_DISP_E_BADINDEX;
    *elem = ss_ld(psa + SA_PVDATA, 8) + (uint64_t)(i - lb) * (uint32_t)ss_ld(psa + SA_CBELEM, 4);
    return SS_HR_S_OK;
}

/* oleaut32!SafeArrayGetElement: HRESULT f(SAFEARRAY *psa rcx, LONG *rgIndices rdx, void *pv r8). Page: copies the element
 * to the caller's storage; "if the data element is a string, object, or variant, the function copies the element in the
 * correct way" (a new BSTR, a VARIANT copy; an object would be AddRef'd: a non-NULL pointer stops). pv is [out] and is
 * not cleared first (the page's sample VariantInit's it). NULL pv is E_INVALIDARG. */
void ss_imp_SafeArrayGetElement(void)
{
    static const char api[] = "SafeArrayGetElement";
    uint64_t psa = R[1], pv = R[8], e = 0;
    uint16_t vt;
    uint32_t hr, es;

    check_thread(api);
    hr = sa_elem_addr(api, psa, R[2], &e);
    if (hr == SS_HR_S_OK && pv == 0) hr = SS_HR_E_INVALIDARG;
    if (hr != SS_HR_S_OK) {
        R[0] = hr;
        return;
    }
    vt = sa_vt(api, psa);
    es = (uint32_t)ss_ld(psa + SA_CBELEM, 4);
    if (vt == VT_BSTR) {
        ss_st(pv, 8, bstr_dup(api, ss_ld(e, 8)));
    } else if (vt == VT_UNKNOWN || vt == VT_DISPATCH) {
        if (ss_ld(e, 8) != 0) ss_stop(api, "copying an object out of a safe array needs IUnknown::AddRef (guest call-back)");
        ss_st(pv, 8, 0);
    } else if (vt == VT_VARIANT) {
        hr = var_copy_val(api, pv, e);
        if (hr != SS_HR_S_OK) {
            R[0] = hr;
            return;
        }
    } else {
        memmove((void *)ss_addr(pv, es, 1), (const void *)ss_addr(e, es, 0), es);
    }
    R[0] = SS_HR_S_OK;
}

/* oleaut32!SafeArrayPutElement: HRESULT f(SAFEARRAY *psa rcx, LONG *rgIndices rdx, void *pv r8). Page: stores the data;
 * for VT_BSTR/VT_DISPATCH/VT_UNKNOWN pv is the pointer itself ("no other level of indirection"); a string, object or
 * variant is copied, the existing element is cleared correctly, and a VT_DISPATCH/VT_UNKNOWN is AddRef'd (non-NULL stops;
 * so does an existing object that would be Released). A NULL pv is the NULL BSTR / NULL interface pointer for those
 * types and E_INVALIDARG for the others. */
void ss_imp_SafeArrayPutElement(void)
{
    static const char api[] = "SafeArrayPutElement";
    uint64_t psa = R[1], pv = R[8], e = 0;
    uint16_t vt;
    uint32_t hr, es;

    check_thread(api);
    hr = sa_elem_addr(api, psa, R[2], &e);
    if (hr != SS_HR_S_OK) {
        R[0] = hr;
        return;
    }
    vt = sa_vt(api, psa);
    es = (uint32_t)ss_ld(psa + SA_CBELEM, 4);
    if (vt == VT_BSTR) {
        uint64_t q = bstr_dup(api, pv);

        bstr_free(api, ss_ld(e, 8));
        ss_st(e, 8, q);
    } else if (vt == VT_UNKNOWN || vt == VT_DISPATCH) {
        if (pv != 0) ss_stop(api, "storing an object in a safe array needs IUnknown::AddRef (guest call-back)");
        if (ss_ld(e, 8) != 0) ss_stop(api, "replacing an object in a safe array needs IUnknown::Release (guest call-back)");
    } else if (pv == 0) {
        R[0] = SS_HR_E_INVALIDARG;
        return;
    } else if (vt == VT_VARIANT) {
        if (classify(api, (uint16_t)ss_ld(pv + VAR_VT, 2)) == K_BAD) {
            R[0] = SS_HR_DISP_E_BADVARTYPE;
            return;
        }
        hr = var_clear(api, e);
        if (hr != SS_HR_S_OK) {
            R[0] = hr;
            return;
        }
        hr = var_copy_val(api, e, pv);
        if (hr != SS_HR_S_OK) {
            R[0] = hr;
            return;
        }
    } else {
        memmove((void *)ss_addr(e, es, 1), (const void *)ss_addr(pv, es, 0), es);
    }
    R[0] = SS_HR_S_OK;
}

/* oleaut32!SafeArrayPtrOfIndex: HRESULT f(SAFEARRAY *psa rcx, LONG *rgIndices rdx, void **ppvData r8). Page: a pointer to
 * the element; the array should be locked (not checked: the page only warns). NULL arguments are E_INVALIDARG; an index
 * outside the bounds is DISP_E_BADINDEX. */
void ss_imp_SafeArrayPtrOfIndex(void)
{
    static const char api[] = "SafeArrayPtrOfIndex";
    uint64_t e = 0, out = R[8];
    uint32_t hr;

    check_thread(api);
    hr = sa_elem_addr(api, R[1], R[2], &e);
    if (hr == SS_HR_S_OK && out == 0) hr = SS_HR_E_INVALIDARG;
    if (hr == SS_HR_S_OK) ss_st(out, 8, e);
    R[0] = hr;
}

/* oleaut32!SafeArrayGetElemsize: UINT f(SAFEARRAY *psa rcx). Page: the size of an element in bytes. The page names no
 * result for NULL, so NULL is 0 (ss_warn_once, assumption). */
void ss_imp_SafeArrayGetElemsize(void)
{
    static const char api[] = "SafeArrayGetElemsize";

    check_thread(api);
    if (R[1] == 0) {
        ss_warn_once(api, "psa is NULL (the page names no result): 0 (assumption)");
        R[0] = 0;
        return;
    }
    (void)sa_vt(api, R[1]);
    R[0] = (uint32_t)ss_ld(R[1] + SA_CBELEM, 4);
}

/* oleaut32!GetErrorInfo: HRESULT f(ULONG dwReserved ecx, IErrorInfo **pperrinfo rdx). Page: returns the IErrorInfo most
 * recently set by SetErrorInfo in the current logical thread, or S_FALSE when there is none. The virtual environment has
 * no COM object that could call SetErrorInfo (the closure does not import it), so there is never an error object: S_FALSE.
 * *pperrinfo is set to NULL (setting: the page does not say what an [out] pointer holds with S_FALSE; a caller that
 * tests only the result is unaffected). dwReserved must be zero on the page: other values, and a NULL pperrinfo, are
 * not defined: E_INVALIDARG (ss_warn_once, assumption). */
void ss_imp_GetErrorInfo(void)
{
    static const char api[] = "GetErrorInfo";

    check_thread(api);
    if ((uint32_t)R[1] != 0) {
        ss_warn_once(api, "dwReserved is not zero (the page: must be zero): E_INVALIDARG (assumption)");
        R[0] = SS_HR_E_INVALIDARG;
        return;
    }
    if (R[2] == 0) {
        ss_warn_once(api, "pperrinfo is NULL: E_INVALIDARG (assumption)");
        R[0] = SS_HR_E_INVALIDARG;
        return;
    }
    ss_st(R[2], 8, 0);
    R[0] = SS_HR_S_FALSE;
}
