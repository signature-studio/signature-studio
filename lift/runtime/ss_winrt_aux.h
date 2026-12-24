/* Walls of the WinRT string and activation contract (api-ms-win-core-winrt-l1-1-0, api-ms-win-core-winrt-string-l1-1-0), and of the DLLs whose
 * answer is a failure that the caller survives (d3d12, dxcore, winhttp, ncrypt, secur32, propsys, powrprof, avrt, userenv). The file is ss_winrt_aux.c.
 * Same convention as ss_wall_net.h: arguments in R[1] (rcx), R[2] (rdx), R[8] (r8), R[9] (r9) and the stack; the Win32 return value in R[0]. A build
 * reaches a function only through its row of harness/seeds/ship6-imports.txt. */
#pragma once

#include <stddef.h>
#include <stdint.h>

/* HSTRING sizing: 1 when the block of an owned string of n units (the struct and n + 1 units) fits in a size_t of size_max bytes. The caller passes
 * SIZE_MAX of the target (32 bits on wasm32), so a length that would wrap the block size is refused before malloc. */
int ss_hstr_fits(uint32_t n, size_t size_max);

/* api-ms-win-core-winrt-l1-1-0 */
void ss_imp_RoInitialize(void);                   /* HRESULT f(RO_INIT_TYPE ecx); the count is process-wide and assumes one guest thread (ss_winrt_aux.c) */
void ss_imp_RoUninitialize(void);                 /* VOID f(void) */
void ss_imp_RoGetActivationFactory(void);         /* HRESULT f(HSTRING rcx, REFIID rdx, void **r8) */

/* api-ms-win-core-winrt-string-l1-1-0 */
void ss_imp_WindowsCreateString(void);            /* HRESULT f(PCNZWCH rcx, UINT32 rdx, HSTRING *r8) */
void ss_imp_WindowsCreateStringReference(void);   /* HRESULT f(PCWSTR rcx, UINT32 rdx, HSTRING_HEADER *r8, HSTRING *r9) */
void ss_imp_WindowsDeleteString(void);            /* HRESULT f(HSTRING rcx) */
void ss_imp_WindowsGetStringRawBuffer(void);      /* PCWSTR f(HSTRING rcx, UINT32 *rdx) */
void ss_imp_WindowsGetStringLen(void);            /* UINT32 f(HSTRING rcx) */

/* d3d12.dll and dxcore.dll: no device or adapter factory is made. */
void ss_imp_D3D12CreateDevice(void);              /* HRESULT f(IUnknown *rcx, D3D_FEATURE_LEVEL edx, REFIID r8, void **r9) */
void ss_imp_DXCoreCreateAdapterFactory(void);     /* HRESULT f(REFIID rcx, void **rdx) */

/* winhttp.dll: the session opens, and no connection can be made (ERROR_WINHTTP_CANNOT_CONNECT). */
void ss_imp_WinHttpOpen(void);                    /* HINTERNET f(LPCWSTR rcx, DWORD edx, LPCWSTR r8, LPCWSTR r9, DWORD [5]) */
void ss_imp_WinHttpConnect(void);                 /* HINTERNET f(HINTERNET rcx, LPCWSTR rdx, INTERNET_PORT r8, DWORD r9) */
void ss_imp_WinHttpOpenRequest(void);             /* HINTERNET f(HINTERNET rcx, LPCWSTR rdx, LPCWSTR r8, LPCWSTR r9, LPCWSTR [5], ...) */
void ss_imp_WinHttpSendRequest(void);             /* BOOL f(HINTERNET rcx, LPCWSTR rdx, DWORD r8, LPVOID r9, DWORD [5], DWORD [6], DWORD_PTR [7]) */
void ss_imp_WinHttpCloseHandle(void);             /* BOOL f(HINTERNET rcx) */

/* ncrypt.dll: no key storage provider is loaded. */
void ss_imp_NCryptOpenStorageProvider(void);      /* SECURITY_STATUS f(NCRYPT_PROV_HANDLE *rcx, LPCWSTR rdx, DWORD r8) */
void ss_imp_NCryptFreeObject(void);               /* SECURITY_STATUS f(NCRYPT_HANDLE rcx) */

/* secur32.dll */
void ss_imp_GetUserNameExW(void);                 /* BOOLEAN f(EXTENDED_NAME_FORMAT rcx, LPWSTR rdx, PULONG r8) */

/* propsys.dll */
void ss_imp_PSGetPropertyKeyFromName(void);       /* HRESULT f(PCWSTR rcx, PROPERTYKEY *rdx) */

/* powrprof.dll: no power scheme is modelled. */
void ss_imp_PowerGetActiveScheme(void);           /* DWORD f(HKEY rcx, GUID **rdx) */
void ss_imp_PowerSetActiveScheme(void);           /* DWORD f(HKEY rcx, const GUID *rdx) */

/* avrt.dll: no MMCSS task is registered. */
void ss_imp_AvSetMmThreadCharacteristicsW(void);  /* HANDLE f(LPCWSTR rcx, LPDWORD rdx) */
void ss_imp_AvRevertMmThreadCharacteristics(void); /* BOOL f(HANDLE rcx) */
void ss_imp_AvSetMmThreadPriority(void);          /* BOOL f(HANDLE rcx, AVRT_PRIORITY edx) */

/* userenv.dll: no user profile is modelled. */
void ss_imp_GetUserProfileDirectoryW(void);       /* BOOL f(HANDLE rcx, LPWSTR rdx, LPDWORD r8) */
