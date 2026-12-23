/* Issue #2892 (HeartCore, PROVISIONAL): the imports of the Kilohearts shared core HeartCore.core_64 and kHs Filter.vst3_64 that no row answered before
 * (ss-wasmgen audit-imports, 2 PE images). The answers are offline and deterministic: nothing here reaches a network, a certificate store, a device or a
 * crypto provider. Where the page gives a failure code the function gives it (ERROR_NOT_SUPPORTED: the runtime has no such object); where the page gives an
 * empty result (no certificate, no device, no process module) the function gives that result. A name, a container or a flag that the runtime does not
 * model stops the run by name (ss_fatal_stop), the rule of decision 0078. Arguments in R[1] (rcx), R[2] (rdx), R[8] (r8), R[9] (r9) and the stack
 * (ss_arg); the Win32 return value in R[0]; the guest return address stays on the stack. */
#include <stdint.h>
#include <stdio.h>

#include <stdlib.h>

#include "ss_runtime.h"
#include "ss_imports.h"
#include "ss_api2.h"
#include "ss_callback.h"
#include "ss_env.h"
#include "ss_reg.h"
#include "ss_thread.h"
#include "ss_wall_heartcore.h"

#define SS_ERROR_FILE_NOT_FOUND       2u
#define SS_ERROR_INVALID_HANDLE       6u
#define SS_ERROR_NOT_SUPPORTED        50u
#define SS_ERROR_INVALID_PARAMETER    87u
#define SS_ERROR_TIMEOUT              1460u
#define SS_ERROR_INSUFFICIENT_BUFFER  122u
#define SS_ERROR_NO_MORE_ITEMS        259u
#define SS_INVALID_HANDLE             UINT64_MAX
/* the empty device information set that SetupDiGetClassDevsW returns: a handle no other object has (the value is not a guest address) */
#define SS_DEVINFO_EMPTY              UINT64_C(0x7FFAE0000001)
#define SS_RRF_RT_ANY                 0xFFFFu
/* the dialog base units of the classic MS Sans Serif 8 pt dialog font (8 and 16 pixels); the page gives no value, so they are fixed for the run */
#define SS_DIALOG_BASE_X              8
#define SS_DIALOG_BASE_Y              16

static void fail(uint32_t code, uint64_t result)
{
    ss_set_last_error(code);
    R[0] = result;
}

static void named_stop(const char *api, const char *why)
{
    fprintf(stderr, "fle: %s: %s\n", api, why);
    ss_fatal_stop(api);
}

/* The ANSI string at p as a wide string (UTF-16 units, the NUL included) in a new host buffer that the caller frees. A byte above 0x7F stops by name: the
 * code page of the emulated system is not defined (as in GetEnvironmentVariableA below). */
static uint16_t *ansi_to_wide(const char *api, uint64_t p)
{
    uint64_t n = 0, i;
    uint16_t *w;

    while (ss_ld(p + n, 1) != 0) {
        if (ss_ld(p + n, 1) >= 0x80) named_stop(api, "a name byte above 0x7F: the ANSI code page of the emulated system is not defined");
        n++;
    }
    w = malloc((size_t)(n + 1) * 2);
    if (!w) named_stop(api, "no memory for the converted name");
    for (i = 0; i <= n; i++) w[i] = (uint16_t)ss_ld(p + i, 1);
    return w;
}

/* kernel32!WaitNamedPipeA: BOOL. The runtime has no named pipe (no CreateNamedPipe row), so no pipe exists: FALSE with ERROR_FILE_NOT_FOUND, the code MSDN gives
 * for a pipe that does not exist. A NULL name is not described by the page: the run stops by name. */
void ss_imp_WaitNamedPipeA(void)
{
    if (R[1] == 0) named_stop("WaitNamedPipeA", "the name is NULL (not described by the page)");
    fail(SS_ERROR_FILE_NOT_FOUND, 0);
}

/* kernel32!InitializeConditionVariable: VOID f(PCONDITION_VARIABLE rcx). The variable is a pointer-sized word; a zeroed word is the initial state. */
void ss_imp_InitializeConditionVariable(void)
{
    if (R[1] == 0) named_stop("InitializeConditionVariable", "ConditionVariable is NULL (not described by the page)");
    ss_st(R[1], 8, 0);
}

/* kernel32!SleepConditionVariableCS: BOOL f(PCONDITION_VARIABLE rcx, PCRITICAL_SECTION rdx, DWORD dwMilliseconds r8d). The section is left once and taken again
 * before the return (ss_thread_wait_cv, ss_thread.c). TRUE for a wake; FALSE with ERROR_TIMEOUT for a time-out, and dwMilliseconds 0 gives that result at once.
 * A NULL variable and a run without a scheduler stop by name. */
void ss_imp_SleepConditionVariableCS(void)
{
    uint64_t cv = R[1], cs = R[2];
    uint32_t ms = (uint32_t)R[8];

    if (cv == 0) named_stop("SleepConditionVariableCS", "ConditionVariable is NULL (not described by the page)");
    if (!ss_thread_wait_cv) named_stop("SleepConditionVariableCS", "no scheduler is linked: the wait cannot be parked");
    if (ss_thread_wait_cv("SleepConditionVariableCS", cv, cs, ms)) R[0] = 1;
    else fail(SS_ERROR_TIMEOUT, 0);
}

/* kernel32 activation contexts. No context is created (no manifest is read), so CreateActCtxW gives INVALID_HANDLE_VALUE and the others fail. */
void ss_imp_CreateActCtxW(void) { fail(SS_ERROR_NOT_SUPPORTED, SS_INVALID_HANDLE); }
void ss_imp_ActivateActCtx(void) { fail(SS_ERROR_NOT_SUPPORTED, 0); }
void ss_imp_DeactivateActCtx(void) { fail(SS_ERROR_NOT_SUPPORTED, 0); }
/* ReleaseActCtx: VOID. No context exists to release. */
void ss_imp_ReleaseActCtx(void) { }

/* kernel32!CreateEventA: the wide form (ss_event.c) takes the same arguments, and the name (R[9], the 4th) is the only ANSI text. The name is converted and
 * given to CreateEventW, whose name table decides the object. With no name the two calls are the same. */
void ss_imp_CreateEventW(void);
void ss_imp_CreateEventA(void)
{
    uint16_t *wn;

    if (R[9] == 0) {
        ss_imp_CreateEventW();
        return;
    }
    wn = ansi_to_wide("CreateEventA", R[9]);
    R[9] = (uint64_t)(uintptr_t)wn;
    ss_imp_CreateEventW();
    free(wn);
}
/* kernel32!CreateSemaphoreA: CreateSemaphoreW takes no name (ss_event.c reads no lpName), so a named semaphore would be an unnamed one: it stops by name. */
void ss_imp_CreateSemaphoreW(void);
void ss_imp_CreateSemaphoreA(void)
{
    if (R[9] != 0) named_stop("CreateSemaphoreA", "a named semaphore is not modelled (CreateSemaphoreW takes no name)");
    ss_imp_CreateSemaphoreW();
}
/* kernel32!CreateFileMappingA (hFile rcx, attributes rdx, flProtect r8, size high r9, size low [5th], lpName [6th]): CreateFileMappingW (ss_vmap.c) stops by
 * name too, so a name stops here by name as well. With no name the two calls are the same, so the wide form answers. */
void ss_imp_CreateFileMappingW(void);
void ss_imp_CreateFileMappingA(void)
{
    if (ss_arg(6) != 0) named_stop("CreateFileMappingA", "a named file mapping is not modelled (CreateFileMappingW stops for a name too)");
    ss_imp_CreateFileMappingW();
}
/* kernel32!OpenEventA: the name is converted as in CreateEventA and given to OpenEventW (ss_event.c). A NULL name is not described by the page. */
void ss_imp_OpenEventW(void);
void ss_imp_OpenEventA(void)
{
    uint16_t *wn;

    if (R[8] == 0) named_stop("OpenEventA", "lpName is NULL (not described by the page)");
    wn = ansi_to_wide("OpenEventA", R[8]);
    R[8] = (uint64_t)(uintptr_t)wn;
    ss_imp_OpenEventW();
    free(wn);
}
/* kernel32 waitable timers: this runtime makes no timer object and runs no due time. CreateWaitableTimerA gives NULL with ERROR_NOT_SUPPORTED, and
 * SetWaitableTimer gives FALSE with ERROR_INVALID_HANDLE for every handle, since no timer handle exists. */
void ss_imp_CreateWaitableTimerA(void) { fail(SS_ERROR_NOT_SUPPORTED, 0); }
void ss_imp_SetWaitableTimer(void) { fail(SS_ERROR_INVALID_HANDLE, 0); }

/* kernel32!GetStringTypeExA: the arguments of GetStringTypeA (LCID rcx, dwInfoType rdx, lpSrcStr r8, cchSrc r9, lpCharType [5]), which ss_api2_str.c answers. */
void ss_imp_GetStringTypeA(void);
void ss_imp_GetStringTypeExA(void) { ss_imp_GetStringTypeA(); }

/* kernel32!FoldStringW: int f(DWORD dwMapFlags ecx, LPCWSTR lpSrcStr rdx, int cchSrc r8d, LPWSTR lpDestStr r9, int cchDest [5]). MAP_LOWERCASE (0x100) and
 * MAP_UPPERCASE (0x400) are the case mapping of LCMapStringW (LCMAP_LOWERCASE 0x100, LCMAP_UPPERCASE 0x200; Locale 0 is accepted for these flags, ss_locale.c),
 * so the call is LCMapStringW. Any other flag (MAP_PRECOMPOSED, MAP_COMPOSITE, MAP_FOLDDIGITS, MAP_FOLDCZONE, MAP_EXPAND_LIGATURES, or none) stops by name. */
void ss_imp_LCMapStringW(void);
void ss_imp_FoldStringW(void)
{
    uint64_t flags = (uint32_t)R[1], map = 0;
    uint64_t src, cch, dst, cdst;

    if (flags == 0x100) map = 0x100;
    else if (flags == 0x400) map = 0x200;
    else named_stop("FoldStringW", "only MAP_LOWERCASE and MAP_UPPERCASE are modelled (the other MAP_ flags are not)");
    src = R[2];
    cch = (uint64_t)(int64_t)(int32_t)R[8];
    dst = R[9];
    cdst = (uint64_t)(int64_t)(int32_t)ss_arg(5);
    R[0] = ss_api2_call(ss_imp_LCMapStringW, 0, map, src, cch, dst, cdst, 0, 0);
}

/* kernel32!GetCurrencyFormatW: int f(LCID Locale ecx, DWORD dwFlags edx, LPCWSTR lpValue r8, const CURRENCYFMTW *lpFormat r9, LPWSTR lpCurrencyStr [5],
 * int cchCurrency [6]). The one locale of the runtime is en-US (0x0409; 0x0400 and 0x0800 are accepted as GetLocaleInfoW accepts them, ss_locale.c). Its
 * currency format for a positive number is "$1,234.50": the symbol "$", a comma every three integer digits, a point and two decimal digits. lpValue is
 * "digits" or "digits.digits" with at most two decimal digits (padded to two; rounding of more digits is not modelled; leading zeros of the integer part are dropped,
 * and one zero stays for a zero integer part). A sign, a non-NULL lpFormat, flags,
 * another locale and any other character stop by name. The return value is the length with the NUL; cchCurrency 0 gives only the length. */
void ss_imp_GetCurrencyFormatW(void)
{
    uint32_t loc = (uint32_t)R[1], flags = (uint32_t)R[2];
    uint64_t val = R[8], fmt = R[9], out;
    int32_t cch;
    char ip[24], fp[2], text[40];
    size_t ni = 0, nf = 0, lead = 0, n, k, i;
    int dot = 0;
    uint16_t c;

    if (loc != 0x0409u && loc != 0x0400u && loc != 0x0800u) named_stop("GetCurrencyFormatW", "only the en-US locale (0x0409) is modelled");
    if (flags != 0 || fmt != 0) named_stop("GetCurrencyFormatW", "a flag or a lpFormat is not modelled");
    if (val == 0) named_stop("GetCurrencyFormatW", "lpValue is NULL (not described by the page)");
    out = ss_arg(5);
    cch = (int32_t)(uint32_t)ss_arg(6);
    for (n = 0; (c = (uint16_t)ss_ld(val + 2 * n, 2)) != 0; n++) {
        if (c == '.' && !dot) {
            dot = 1;
        } else if (c < '0' || c > '9') {
            named_stop("GetCurrencyFormatW", "lpValue is not digits with one point (a sign and the other characters are not modelled)");
        } else if (dot) {
            if (nf == 2) named_stop("GetCurrencyFormatW", "more than two decimal digits: rounding is not modelled");
            fp[nf++] = (char)c;
        } else if (ni == 0 && c == '0') {
            lead++;
        } else {
            if (ni == sizeof ip) named_stop("GetCurrencyFormatW", "more integer digits than the run keeps");
            ip[ni++] = (char)c;
        }
    }
    if (ni + nf + lead == 0) named_stop("GetCurrencyFormatW", "lpValue has no digit");
    if (ni == 0) ip[ni++] = '0';
    while (nf < 2) fp[nf++] = '0';
    k = 0;
    text[k++] = '$';
    for (i = 0; i < ni; i++) {
        if (i > 0 && (ni - i) % 3 == 0) text[k++] = ',';
        text[k++] = ip[i];
    }
    text[k++] = '.';
    text[k++] = fp[0];
    text[k++] = fp[1];
    if (cch < 0) named_stop("GetCurrencyFormatW", "cchCurrency is negative (not described by the page)");
    if (cch == 0) {
        R[0] = k + 1;
        return;
    }
    if (out == 0) named_stop("GetCurrencyFormatW", "lpCurrencyStr is NULL with a size (not described by the page)");
    if ((size_t)cch < k + 1) {
        fail(SS_ERROR_INSUFFICIENT_BUFFER, 0);
        return;
    }
    for (i = 0; i < k; i++) ss_st(out + 2 * i, 2, (uint8_t)text[i]);
    ss_st(out + 2 * k, 2, 0);
    R[0] = k + 1;
}

/* kernel32!EnumSystemLocalesA: the same list as EnumSystemLocalesW (ss_wall_dec1.c): one installed locale, '00000409', given to the callback as an ANSI
 * string (LOCALE_ENUMPROCA) instead of a wide one. The callback's result is not read, as in the W form. */
void ss_imp_EnumSystemLocalesA(void)
{
    static char id[16];
    uint64_t proc = R[1];
    uint32_t flags = (uint32_t)R[2];
    unsigned i;
    static const char text[] = "00000409";

    if (proc == 0) named_stop("EnumSystemLocalesA", "lpLocaleEnumProc is NULL: the page gives no behaviour");
    if (flags == 0 || (flags & ~3u)) named_stop("EnumSystemLocalesA", "dwFlags is not LCID_INSTALLED, LCID_SUPPORTED or both");
    for (i = 0; i < sizeof text; i++) id[i] = text[i];
    (void)ss_call_guest(proc, (uint64_t)(uintptr_t)id, 0, 0, 0);
    R[0] = 1;
}

/* kernel32!GetFinalPathNameByHandleW: the GetProcAddress route answers ERROR_INVALID_FUNCTION for it (ss_modules.c, RT_PROC_FINAL_PATH). The direct import
 * gives the same answer, so the runtime makes no handle path. */
void ss_imp_GetFinalPathNameByHandleW(void) { fail(1u, 0); }

/* kernel32!GetEnvironmentVariableA: DWORD f(LPCSTR lpName rcx, LPSTR lpBuffer rdx, DWORD nSize r8d). The name is converted unit by unit, and the value that
 * GetEnvironmentVariableW gives is converted back. A byte above 0x7F stops by name: the code page of the emulated system is not defined (as in CreateFileA).
 * The W form is always given room for the longest value, so its result tells whether the value exists. A value that exists but is empty returns 0 with the
 * W form's NUL in the first unit; an absent variable leaves the sentinel in that unit and returns 0 with the last error that the W form sets. */
#define SS_ENV_A_UNITS 32768u
void ss_imp_GetEnvironmentVariableA(void)
{
    uint64_t p = R[1], pb = R[2];
    uint32_t nsize = (uint32_t)R[8];
    uint16_t *wname, *wbuf;
    uint64_t n = 0, vl, i;
    uint64_t r;

    if (p == 0) named_stop("GetEnvironmentVariableA", "lpName is NULL (not described by the page)");
    while (ss_ld(p + n, 1) != 0) {
        if (ss_ld(p + n, 1) >= 0x80) named_stop("GetEnvironmentVariableA", "a name byte above 0x7F: the ANSI code page of the emulated system is not defined");
        if (++n >= SS_ENV_A_UNITS) named_stop("GetEnvironmentVariableA", "the name is longer than the largest environment value");
    }
    if (n == 0) named_stop("GetEnvironmentVariableA", "empty variable name is not defined");
    wname = malloc((size_t)(n + 1) * 2);
    wbuf = malloc((size_t)SS_ENV_A_UNITS * 2);
    if (!wname || !wbuf) named_stop("GetEnvironmentVariableA", "no memory for the converted name");
    for (i = 0; i <= n; i++) wname[i] = (uint16_t)ss_ld(p + i, 1);
    wbuf[0] = 0xFFFF;
    R[1] = (uint64_t)(uintptr_t)wname;
    R[2] = (uint64_t)(uintptr_t)wbuf;
    R[8] = SS_ENV_A_UNITS;
    ss_imp_GetEnvironmentVariableW();
    r = R[0];
    free(wname);
    if (r == 0 && wbuf[0] == 0xFFFF) {
        free(wbuf);
        R[0] = 0;
        return;
    }
    vl = r;
    for (i = 0; i < vl; i++) {
        if (wbuf[i] >= 0x80) {
            free(wbuf);
            named_stop("GetEnvironmentVariableA", "a value unit above 0x7F: the ANSI code page of the emulated system is not defined");
        }
    }
    if (vl + 1 > nsize) {
        free(wbuf);
        R[0] = vl + 1;
        return;
    }
    if (pb == 0) {
        free(wbuf);
        named_stop("GetEnvironmentVariableA", "lpBuffer is NULL but nSize leaves room for the value");
    }
    for (i = 0; i < vl; i++) ss_st(pb + i, 1, wbuf[i]);
    ss_st(pb + vl, 1, 0);
    free(wbuf);
    R[0] = vl;
}
/* kernel32!CopyFileExW (BOOL f(src rcx, dst rdx, LPPROGRESS_ROUTINE r8, LPVOID r9, LPBOOL pbCancel [5th], DWORD dwCopyFlags [6th])): with no progress routine
 * and no cancel flag the call is CopyFileW, and COPY_FILE_FAIL_IF_EXISTS (0x1) is its bFailIfExists. The flags that change nothing in this runtime (ALLOW_DECRYPTED_DESTINATION
 * 0x8: no encryption; NO_BUFFERING 0x1000: no buffering) are ignored. RESTARTABLE (0x2), OPEN_SOURCE_FOR_WRITE (0x4) and COPY_SYMLINK (0x800) stop by name. */
#define SS_COPY_FILE_FAIL_IF_EXISTS 0x1u
#define SS_COPY_FILE_NO_EFFECT      0x1008u
void ss_imp_CopyFileW(void);
void ss_imp_CopyFileExW(void)
{
    uint32_t flags = (uint32_t)ss_arg(6);

    if (R[8] != 0 || ss_arg(5) != 0) named_stop("CopyFileExW", "a progress routine or a cancel flag is not modelled");
    if (flags & ~(SS_COPY_FILE_FAIL_IF_EXISTS | SS_COPY_FILE_NO_EFFECT)) named_stop("CopyFileExW", "a restartable copy, a source opened for write or a symbolic link copy is not modelled");
    R[8] = flags & SS_COPY_FILE_FAIL_IF_EXISTS;
    ss_imp_CopyFileW();
}
/* kernel32!MoveFileExW (BOOL f(src rcx, dst rdx, DWORD dwFlags r8)): with dwFlags 0 the call is MoveFileW, which does not replace an existing destination.
 * MOVEFILE_WRITE_THROUGH (0x8) only waits until the move is on the disk, which this runtime has no delay for, so it is ignored. Every other flag (replace 0x1,
 * copy 0x2, delay 0x4, hard link 0x10, fail if not trackable 0x20) stops by name. */
void ss_imp_MoveFileW(void);
void ss_imp_MoveFileExW(void)
{
    if ((uint32_t)R[8] & ~0x8u) named_stop("MoveFileExW", "a flag (replace, copy, delay, hard link or trackable) is not modelled");
    ss_imp_MoveFileW();
}
/* kernel32!CreateDirectoryExW (lpTemplateDirectory rcx, lpNewDirectory rdx, lpSecurityAttributes r8). With a NULL template the call is CreateDirectoryW
 * (ss_vfs.c) of lpNewDirectory with the security attributes, so the arguments move one place. A template stops by name: its attributes are not copied. */
void ss_imp_CreateDirectoryW(void);
void ss_imp_CreateDirectoryExW(void)
{
    if (R[1] != 0) named_stop("CreateDirectoryExW", "a template directory is not modelled (its attributes are not copied)");
    R[1] = R[2];
    R[2] = R[8];
    ss_imp_CreateDirectoryW();
}

/* shell32!SHCreateStdEnumFmtEtc (ordinal 74): the IEnumFORMATETC object it makes is not modelled (no enumerator of that interface exists here), so the run stops by name. */
void ss_imp_SHCreateStdEnumFmtEtc(void) { named_stop("SHCreateStdEnumFmtEtc", "the IEnumFORMATETC enumerator is not modelled"); }

/* user32!GetDialogBaseUnits: int f(void). The low word is the average width of a character of the system font and the high word its height. The runtime has
 * no system font, so the base units are the fixed values above. */
void ss_imp_GetDialogBaseUnits(void) { R[0] = ((uint64_t)SS_DIALOG_BASE_Y << 16) | SS_DIALOG_BASE_X; }

/* user32!MapDialogRect: BOOL f(HWND hDlg rcx, LPRECT lpRect rdx). The four LONGs go from dialog units to pixels with the base units: x * baseX / 4 and
 * y * baseY / 8 (the page's formula; exact for the fixed base units). hDlg is not checked: every window has the same base units in this runtime. */
void ss_imp_MapDialogRect(void)
{
    uint64_t p = R[2];
    unsigned i;
    int64_t v[4];

    if (p == 0) named_stop("MapDialogRect", "lpRect is NULL (not described by the page)");
    for (i = 0; i < 4; i++) v[i] = (int32_t)ss_ld(p + 4 * i, 4);
    v[0] = v[0] * SS_DIALOG_BASE_X / 4;
    v[1] = v[1] * SS_DIALOG_BASE_Y / 8;
    v[2] = v[2] * SS_DIALOG_BASE_X / 4;
    v[3] = v[3] * SS_DIALOG_BASE_Y / 8;
    for (i = 0; i < 4; i++) ss_st(p + 4 * i, 4, (uint32_t)(int32_t)v[i]);
    R[0] = 1;
}

/* user32 dialogs and resources that the runtime does not model: a named stop. */
void ss_imp_DialogBoxIndirectParamW(void) { named_stop("DialogBoxIndirectParamW", "dialog templates are not modelled"); }
void ss_imp_LoadStringA(void) { named_stop("LoadStringA", "ANSI string resources are not modelled"); }

/* advapi32 security and registry: no SID, ACL or security descriptor is modelled; the functions return the page's failure code. */
void ss_imp_AllocateAndInitializeSid(void) { fail(SS_ERROR_NOT_SUPPORTED, 0); }
void ss_imp_SetEntriesInAclW(void) { R[0] = SS_ERROR_NOT_SUPPORTED; }
void ss_imp_GetNamedSecurityInfoW(void) { R[0] = SS_ERROR_NOT_SUPPORTED; }
void ss_imp_SetNamedSecurityInfoW(void) { R[0] = SS_ERROR_NOT_SUPPORTED; }

/* advapi32!RegGetValueW: LSTATUS f(HKEY hkey rcx, LPCWSTR lpSubKey rdx, LPCWSTR lpValue r8, DWORD dwFlags r9d, LPDWORD pdwType [5], PVOID pvData [6],
 * LPDWORD pcbData [7]). The subkey (when it is not NULL) is opened for KEY_QUERY_VALUE, the value is read with RegQueryValueExW, and the subkey is closed.
 * The status of the first failing call is the result. Flags: RRF_RT_ANY (0xFFFF) and 0 are the modelled ones (no type check is made); other flags stop by
 * name. pvData that is not NULL with pcbData NULL gives ERROR_INVALID_PARAMETER (the page's rule). */
void ss_imp_RegOpenKeyExW(void);
void ss_imp_RegQueryValueExW(void);
void ss_imp_RegCloseKey(void);
void ss_imp_RegGetValueW(void)
{
    uint64_t hkey = R[1], sub = R[2], val = R[8];
    uint32_t flags = (uint32_t)R[9];
    uint64_t pty, pdata, pcb, key, hk = 0, st;

    if (flags != 0 && flags != SS_RRF_RT_ANY) named_stop("RegGetValueW", "a type restriction or an RRF_ flag is not modelled");
    pty = ss_arg(5);
    pdata = ss_arg(6);
    pcb = ss_arg(7);
    if (pdata != 0 && pcb == 0) {
        R[0] = SS_ERROR_INVALID_PARAMETER;
        return;
    }
    key = hkey;
    if (sub != 0) {
        st = ss_api2_call(ss_imp_RegOpenKeyExW, hkey, sub, 0, SS_KEY_QUERY_VALUE, (uint64_t)(uintptr_t)&hk, 0, 0, 0);
        if (st != 0) {
            R[0] = st;
            return;
        }
        key = hk;
    }
    st = ss_api2_call(ss_imp_RegQueryValueExW, key, val, 0, pty, pdata, pcb, 0, 0);
    if (sub != 0) ss_api2_call(ss_imp_RegCloseKey, hk, 0, 0, 0, 0, 0, 0, 0);
    R[0] = st;
}

/* advapi32 CryptoAPI: CryptCreateHash, CryptDestroyHash, CryptGetHashParam, CryptHashData and CryptReleaseContext are ss_crypt.c.
 * CryptAcquireContextW with NULL szContainer and NULL szProvider is the call CryptAcquireContextA answers (the default provider), so it delegates to it;
 * a named container or provider stops by name. */
void ss_imp_CryptAcquireContextA(void);
void ss_imp_CryptAcquireContextW(void)
{
    if (R[2] != 0 || R[8] != 0) named_stop("CryptAcquireContextW", "a named container or provider is not modelled");
    ss_imp_CryptAcquireContextA();
}
/* advapi32!CryptGenRandom: BOOL f(HCRYPTPROV hProv rcx, DWORD dwLen edx, BYTE *pbBuffer r8). The provider handle is not checked. A length of 0 writes nothing and
 * returns TRUE. Any other length stops by name: the runtime has no entropy source, and its only generator (ss_wall_vital.c) is seeded by the virtual clock, whose
 * base is fixed, so on the main path the bytes would be the same on every run. A security API must not hand those out (decision 0078). */
void ss_imp_CryptGenRandom(void)
{
    uint64_t n = (uint32_t)R[2];

    if (n != 0) named_stop("CryptGenRandom", "no entropy source: the clock-seeded generator would give the same bytes on every run (decision 0078)");
    R[0] = 1;
}

/* bcrypt!BCryptGenRandom: NTSTATUS f(BCRYPT_ALG_HANDLE hAlgorithm rcx, PUCHAR pbBuffer rdx, ULONG cbBuffer r8d, ULONG dwFlags r9d). A NULL algorithm
 * requires BCRYPT_USE_SYSTEM_PREFERRED_RNG (0x2) and nothing else; an algorithm handle (BCryptOpenAlgorithmProvider) is not modelled and stops by name.
 * A length of 0 writes nothing and gives STATUS_SUCCESS (0). Any other length stops by name for the reason of CryptGenRandom. */
void ss_imp_BCryptGenRandom(void)
{
    uint64_t alg = R[1], n = (uint32_t)R[8];
    uint32_t flags = (uint32_t)R[9];

    if (alg != 0) named_stop("BCryptGenRandom", "an algorithm handle is not modelled (BCryptOpenAlgorithmProvider)");
    if (flags != 2u) named_stop("BCryptGenRandom", "dwFlags is not BCRYPT_USE_SYSTEM_PREFERRED_RNG alone (the page requires it with a NULL algorithm)");
    if (n != 0) named_stop("BCryptGenRandom", "no entropy source: the clock-seeded generator would give the same bytes on every run (decision 0078)");
    R[0] = 0;
}

/* crypt32 certificates: no certificate store and no chain engine exist (CertOpenStore gives NULL), so every certificate function gives the empty or failure
 * result of its page. CertFindExtension with no extension gives NULL; with an extension array it would have to search it, which is not modelled. */
void ss_imp_CertOpenStore(void) { fail(SS_ERROR_NOT_SUPPORTED, 0); }
void ss_imp_CertAddCertificateContextToStore(void) { fail(SS_ERROR_NOT_SUPPORTED, 0); }
void ss_imp_CertCreateCertificateChainEngine(void) { fail(SS_ERROR_NOT_SUPPORTED, 0); }
void ss_imp_CertEnumCertificatesInStore(void) { fail(SS_ERROR_NOT_SUPPORTED, 0); }
void ss_imp_CertFindExtension(void)
{
    if ((uint32_t)R[2] != 0) named_stop("CertFindExtension", "the extension array is not searched (no extension is modelled)");
    R[0] = 0;
}
/* CertFreeCertificateChain and CertFreeCertificateChainEngine: VOID. No chain or engine exists, so a NULL argument is the only one given. */
void ss_imp_CertFreeCertificateChain(void)
{
    if (R[1] != 0) named_stop("CertFreeCertificateChain", "a chain context is never made by this runtime");
}
void ss_imp_CertFreeCertificateChainEngine(void)
{
    if (R[1] != 0) named_stop("CertFreeCertificateChainEngine", "a chain engine is never made by this runtime");
}
void ss_imp_CertGetCertificateChain(void) { fail(SS_ERROR_NOT_SUPPORTED, 0); }
void ss_imp_CryptDecodeObjectEx(void) { fail(SS_ERROR_NOT_SUPPORTED, 0); }
void ss_imp_CryptStringToBinaryW(void) { fail(SS_ERROR_NOT_SUPPORTED, 0); }
void ss_imp_PFXImportCertStore(void) { fail(SS_ERROR_NOT_SUPPORTED, 0); }

/* psapi: this process has no module list that the runtime exposes; the functions fail with the page's code. */
void ss_imp_EnumProcessModules(void) { fail(SS_ERROR_NOT_SUPPORTED, 0); }
void ss_imp_GetModuleInformation(void) { fail(SS_ERROR_NOT_SUPPORTED, 0); }

/* setupapi device enumeration: the device information set that SetupDiGetClassDevsW gives is EMPTY (no device is enumerated). */
void ss_imp_SetupDiGetClassDevsW(void) { R[0] = SS_DEVINFO_EMPTY; }
void ss_imp_SetupDiDestroyDeviceInfoList(void) { R[0] = 1; }
void ss_imp_SetupDiEnumDeviceInfo(void) { fail(SS_ERROR_NO_MORE_ITEMS, 0); }
void ss_imp_SetupDiEnumDeviceInterfaces(void) { fail(SS_ERROR_NO_MORE_ITEMS, 0); }
/* The device data of the functions below can only come from SetupDiEnumDeviceInfo, which gives none, so their argument is invalid. */
void ss_imp_SetupDiGetDeviceInstanceIdA(void) { fail(SS_ERROR_INVALID_PARAMETER, 0); }
void ss_imp_SetupDiGetDeviceInterfaceDetailA(void) { fail(SS_ERROR_INVALID_PARAMETER, 0); }
void ss_imp_SetupDiGetDeviceRegistryPropertyW(void) { fail(SS_ERROR_INVALID_PARAMETER, 0); }
