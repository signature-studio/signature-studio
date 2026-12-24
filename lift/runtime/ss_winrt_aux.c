/* Walls of the WinRT string and activation contract, and of the DLLs whose answer is a failure that the caller survives (ss_winrt_aux.h). The answers are
 * the ones the pages give: RoInitialize counts the initialisations of the run (S_OK for the first, S_FALSE for a repeat in the same mode, RPC_E_CHANGED_MODE for
 * the other mode). An HSTRING is a host pointer to an ss_hstr: an owned string keeps its UTF-16 units in the same block, and a reference string points at the
 * caller's buffer, the struct itself living in the caller's HSTRING_HEADER (24 bytes on x64, larger than the struct). No WinRT server is registered, so
 * RoGetActivationFactory gives REGDB_E_CLASSNOTREG. D3D12CreateDevice and DXCoreCreateAdapterFactory make no device, and WinHttp opens a session whose connect
 * fails with ERROR_WINHTTP_CANNOT_CONNECT (no network). The other DLLs answer with the failure code their page gives for a missing object. Choices (not in the
 * pages): the WinHttp session value, ERROR_NONE_MAPPED for GetUserNameExW (what a machine outside a domain gives for a name format it cannot map), and
 * ERROR_NOT_SUPPORTED where a function has no model. A handle that the walls cannot have returned (in practice NULL) gets ERROR_INVALID_HANDLE. */
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_imports.h"
#include "ss_winrt_aux.h"

#define SS_S_OK                     0u
#define SS_S_FALSE                  1u
#define SS_E_POINTER                0x80004003u
#define SS_E_NOINTERFACE            0x80004002u
#define SS_E_INVALIDARG             0x80070057u
#define SS_E_OUTOFMEMORY            0x8007000Eu
#define SS_REGDB_E_CLASSNOTREG      0x80040154u
#define SS_RPC_E_CHANGED_MODE       0x80010106u
#define SS_DXGI_ERROR_UNSUPPORTED   0x887A0004u
#define SS_TYPE_E_ELEMENTNOTFOUND   0x8002802Bu
#define SS_NTE_PROV_DLL_NOT_FOUND   0x8009001Eu
#define SS_NTE_INVALID_HANDLE       0x80090026u
#define SS_ERROR_INVALID_HANDLE     6u
#define SS_ERROR_NOT_SUPPORTED      50u
#define SS_ERROR_NONE_MAPPED        1332u
#define SS_ERROR_WINHTTP_CANNOT_CONNECT 12029u
#define SS_RO_INIT_SINGLETHREADED   0u
#define SS_RO_INIT_MULTITHREADED    1u
#define SS_HSTRING_MAX_LENGTH       0x7FFFFFFFu
#define SS_PROPERTYKEY_SIZE         20u
/* the WinHttp session that WinHttpOpen returns: a handle no other object has (the value is not a guest address) */
#define SS_WINHTTP_SESSION          UINT64_C(0x7FFAE0000010)

typedef struct {
    uint32_t kind;
    uint32_t length;
    const uint16_t *units;
} ss_hstr;

#define SS_HSTR_OWNED 0x4F575354u
#define SS_HSTR_REF   0x52454653u

static const uint16_t ss_hstr_empty[1] = { 0 };

/* The count is process-wide, not per thread (the Ro pages say per thread). The guest runs one thread, as ss_ole.c assumes for COM, so these two
 * statics are not locked: a RoInitialize on a second thread at the same time would race on them. */
static uint32_t ss_ro_mode;
static uint32_t ss_ro_count;

static void fail(uint32_t code, uint64_t result)
{
    ss_set_last_error(code);
    R[0] = result;
}

/* combase: RoInitialize (RO_INIT_TYPE in ecx) counts the initialisations; a repeat in the same mode is S_FALSE. */
void ss_imp_RoInitialize(void)
{
    uint32_t mode = (uint32_t)R[1];

    if (mode != SS_RO_INIT_SINGLETHREADED && mode != SS_RO_INIT_MULTITHREADED) {
        R[0] = SS_E_INVALIDARG;
        return;
    }
    if (ss_ro_count == 0) {
        ss_ro_mode = mode;
        ss_ro_count = 1;
        R[0] = SS_S_OK;
        return;
    }
    if (mode != ss_ro_mode) {
        R[0] = SS_RPC_E_CHANGED_MODE;
        return;
    }
    ss_ro_count++;
    R[0] = SS_S_FALSE;
}

void ss_imp_RoUninitialize(void)
{
    if (ss_ro_count > 0) ss_ro_count--;
}

/* RoGetActivationFactory(HSTRING activatableClassId, REFIID iid, void **factory): a NULL class id is an invalid argument; any other class is not registered. */
void ss_imp_RoGetActivationFactory(void)
{
    if (R[8] != 0) ss_st(R[8], 8, 0);
    R[0] = R[1] == 0 ? SS_E_INVALIDARG : SS_REGDB_E_CLASSNOTREG;
}

int ss_hstr_fits(uint32_t n, size_t size_max)
{
    if (size_max < sizeof(ss_hstr)) return 0;
    return (uint64_t)n + 1 <= (size_max - sizeof(ss_hstr)) / sizeof(uint16_t);
}

/* WindowsCreateString(PCNZWCH source, UINT32 length, HSTRING *string): a copy of length units. An empty string is the NULL HSTRING (Learn: "a NULL HSTRING for an empty string"). */
void ss_imp_WindowsCreateString(void)
{
    uint32_t n = (uint32_t)R[2];
    uint64_t out = R[8];
    ss_hstr *h;
    uint16_t *units;

    if (out == 0) {
        R[0] = SS_E_POINTER;
        return;
    }
    if (n == 0) {
        ss_st(out, 8, 0);
        R[0] = SS_S_OK;
        return;
    }
    if (R[1] == 0 || n > SS_HSTRING_MAX_LENGTH) {
        R[0] = SS_E_INVALIDARG;
        return;
    }
    if (!ss_hstr_fits(n, SIZE_MAX)) {
        R[0] = SS_E_OUTOFMEMORY;
        return;
    }
    h = malloc(sizeof *h + ((size_t)n + 1) * sizeof *units);
    if (!h) {
        R[0] = SS_E_OUTOFMEMORY;
        return;
    }
    units = (uint16_t *)(h + 1);
    memcpy(units, (const void *)ss_addr(R[1], 2 * (uint64_t)n, 0), (size_t)n * sizeof *units);
    units[n] = 0;
    h->kind = SS_HSTR_OWNED;
    h->length = n;
    h->units = units;
    ss_st(out, 8, (uint64_t)(uintptr_t)h);
    R[0] = SS_S_OK;
}

/* WindowsCreateStringReference(PCWSTR source, UINT32 length, HSTRING_HEADER *header, HSTRING *string): no copy. The string lives in the caller's header. */
void ss_imp_WindowsCreateStringReference(void)
{
    uint32_t n = (uint32_t)R[2];
    uint64_t header = R[8];
    uint64_t out = R[9];
    ss_hstr *h;

    if (out == 0 || header == 0) {
        R[0] = SS_E_POINTER;
        return;
    }
    if (n == 0) {
        ss_st(out, 8, 0);
        R[0] = SS_S_OK;
        return;
    }
    if (R[1] == 0 || n > SS_HSTRING_MAX_LENGTH) {
        R[0] = SS_E_INVALIDARG;
        return;
    }
    h = (ss_hstr *)ss_addr(header, sizeof *h, 1);
    h->kind = SS_HSTR_REF;
    h->length = n;
    h->units = (const uint16_t *)ss_addr(R[1], 2 * (uint64_t)n, 0);
    ss_st(out, 8, header);
    R[0] = SS_S_OK;
}

/* WindowsDeleteString(HSTRING): frees an owned string; a reference (its header is the caller's) and the NULL HSTRING are left alone. */
void ss_imp_WindowsDeleteString(void)
{
    ss_hstr *h = (ss_hstr *)(uintptr_t)R[1];

    if (h && h->kind == SS_HSTR_OWNED) free(h);
    R[0] = SS_S_OK;
}

/* WindowsGetStringRawBuffer(HSTRING, UINT32 *length): the characters (NUL-terminated for an owned string and for the empty string, which has a buffer too). */
void ss_imp_WindowsGetStringRawBuffer(void)
{
    ss_hstr *h = (ss_hstr *)(uintptr_t)R[1];

    if (R[2] != 0) ss_st(R[2], 4, h ? h->length : 0);
    R[0] = h ? (uint64_t)(uintptr_t)h->units : (uint64_t)(uintptr_t)ss_hstr_empty;
}

void ss_imp_WindowsGetStringLen(void)
{
    ss_hstr *h = (ss_hstr *)(uintptr_t)R[1];

    R[0] = h ? h->length : 0;
}

/* d3d12.dll: D3D12CreateDevice finds no device (DXGI_ERROR_UNSUPPORTED, the code for an adapter without the feature level), and the device pointer is NULL. */
void ss_imp_D3D12CreateDevice(void)
{
    if (R[9] != 0) ss_st(R[9], 8, 0);
    R[0] = SS_DXGI_ERROR_UNSUPPORTED;
}

/* dxcore.dll: DXCoreCreateAdapterFactory answers E_NOINTERFACE for every IID, and the factory pointer is NULL. */
void ss_imp_DXCoreCreateAdapterFactory(void)
{
    if (R[2] != 0) ss_st(R[2], 8, 0);
    R[0] = SS_E_NOINTERFACE;
}

/* winhttp.dll: WinHttpOpen opens a session; WinHttpConnect cannot reach a server, so it fails with ERROR_WINHTTP_CANNOT_CONNECT. Every other handle the
 * caller can hold is NULL (no connect handle exists), so those calls answer ERROR_INVALID_HANDLE. */
void ss_imp_WinHttpOpen(void) { R[0] = SS_WINHTTP_SESSION; }

void ss_imp_WinHttpConnect(void)
{
    if (R[1] != SS_WINHTTP_SESSION) fail(SS_ERROR_INVALID_HANDLE, 0);
    else fail(SS_ERROR_WINHTTP_CANNOT_CONNECT, 0);
}

void ss_imp_WinHttpOpenRequest(void) { fail(SS_ERROR_INVALID_HANDLE, 0); }
void ss_imp_WinHttpSendRequest(void) { fail(SS_ERROR_INVALID_HANDLE, 0); }

void ss_imp_WinHttpCloseHandle(void)
{
    if (R[1] == SS_WINHTTP_SESSION) R[0] = 1;
    else fail(SS_ERROR_INVALID_HANDLE, 0);
}

/* ncrypt.dll: no key storage provider is loaded (NTE_PROV_DLL_NOT_FOUND), and a handle is never made (NTE_INVALID_HANDLE). */
void ss_imp_NCryptOpenStorageProvider(void)
{
    if (R[1] != 0) ss_st(R[1], 8, 0);
    R[0] = SS_NTE_PROV_DLL_NOT_FOUND;
}

void ss_imp_NCryptFreeObject(void) { R[0] = SS_NTE_INVALID_HANDLE; }

/* secur32.dll: GetUserNameExW is FALSE with ERROR_NONE_MAPPED (no account name in the requested format). */
void ss_imp_GetUserNameExW(void) { fail(SS_ERROR_NONE_MAPPED, 0); }

/* propsys.dll: PSGetPropertyKeyFromName finds no property (TYPE_E_ELEMENTNOTFOUND); the PROPERTYKEY out is zeroed. */
void ss_imp_PSGetPropertyKeyFromName(void)
{
    if (R[2] != 0) memset((void *)ss_addr(R[2], SS_PROPERTYKEY_SIZE, 1), 0, SS_PROPERTYKEY_SIZE);
    R[0] = SS_TYPE_E_ELEMENTNOTFOUND;
}

/* powrprof.dll: the power functions return their error code (not through GetLastError): no scheme is modelled, so ERROR_NOT_SUPPORTED. */
void ss_imp_PowerGetActiveScheme(void)
{
    if (R[2] != 0) ss_st(R[2], 8, 0);
    R[0] = SS_ERROR_NOT_SUPPORTED;
}

void ss_imp_PowerSetActiveScheme(void) { R[0] = SS_ERROR_NOT_SUPPORTED; }

/* avrt.dll: no MMCSS task is registered. AvSetMmThreadCharacteristicsW gives NULL (ERROR_NOT_SUPPORTED); the handle functions see no handle. */
void ss_imp_AvSetMmThreadCharacteristicsW(void) { fail(SS_ERROR_NOT_SUPPORTED, 0); }
void ss_imp_AvRevertMmThreadCharacteristics(void) { fail(SS_ERROR_INVALID_HANDLE, 0); }
void ss_imp_AvSetMmThreadPriority(void) { fail(SS_ERROR_INVALID_HANDLE, 0); }

/* userenv.dll: no user profile is modelled, so GetUserProfileDirectoryW is FALSE with ERROR_NOT_SUPPORTED and writes nothing. */
void ss_imp_GetUserProfileDirectoryW(void) { fail(SS_ERROR_NOT_SUPPORTED, 0); }
