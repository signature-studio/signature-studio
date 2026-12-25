/* Issue #2742 (python312.dll, Shared\Python): the Win32 walls that the Python runtime imports and that no row answered before: advapi32 (6), api-ms-win-core-path-l1-1-0 (2) and kernel32 (36: 34 are here, GetErrorMode is in ss_proc.c and GetFileInformationByHandleEx in ss_wall_dlg1.c).
 * The other imports of python312.dll were answered before this section (rows elsewhere in ship6-imports.txt or imports_table.rs): ws2_32 #7/#19/#111, version (3) and
 * advapi32 GetUserNameW. bcrypt!BCryptGenRandom answers a length of 0 only (ss_wall_heartcore.c): a longer buffer stops the run by name, because the runtime has no entropy source
 * (decision 0078). This section does not change that wall.
 * The answer of each wall is the one its Microsoft Learn page gives for the state of this runtime. The runtime has no privilege table, no named pipe, no console, no
 * volume list, no waitable timer, no hard link, no process attribute list and no process snapshot: those walls fail with the error code of the page, so the caller takes its own
 * failure path. Where a wall would have to make up a value (CPU times, handle flags, the volume path, the file mapping by name), it stops the run by name instead. */
#include <stdint.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_imports.h"
#include "ss_env.h"
#include "ss_proc.h"
#include "ss_reg.h"
#include "ss_sys.h"

#define PY_ERROR_NOT_SUPPORTED 50u
#define PY_ERROR_INVALID_HANDLE 6u
#define PY_ERROR_INVALID_PARAMETER 87u
#define PY_ERROR_BAD_NETPATH 53u
#define PY_ERROR_NOT_FOUND 1168u
#define PY_ERROR_PRIVILEGE_NOT_HELD 1314u
#define PY_E_INVALIDARG 0x80070057u
#define PY_HRESULT_BUFFER_OVERFLOW 0x8007006Fu
#define PY_PATHCCH_MAX_CCH 32767u
#define PY_PATHCCH_MAX_PATH 260u
#define PY_KEY_ALL_ACCESS 0xF003Fu
#define PY_ALL_PROCESSOR_GROUPS 0xFFFFu
#define PY_INVALID_HANDLE_VALUE UINT64_C(0xFFFFFFFFFFFFFFFF)

static void py_fail(uint32_t err, uint64_t result)
{
    ss_set_last_error(err);
    R[0] = result;
}

/* ---- advapi32 ---- */

/* advapi32!AdjustTokenPrivileges: BOOL f(HANDLE TokenHandle rcx, BOOL DisableAllPrivileges rdx, PTOKEN_PRIVILEGES NewState r8, DWORD BufferLength r9, PTOKEN_PRIVILEGES PreviousState, PDWORD ReturnLength).
 * The runtime's token holds no privilege table, so a change of a privilege is not modelled: the run stops by name. */
void ss_imp_AdjustTokenPrivileges(void)
{
    ss_stop("AdjustTokenPrivileges", "the token privilege table is not modelled: an adjusted privilege would have no answer");
}

/* advapi32!LookupPrivilegeValueA: BOOL f(LPCSTR lpSystemName rcx, LPCSTR lpName rdx, PLUID lpLuid r8). No privilege name is modelled, so the answer for a name is not known. */
void ss_imp_LookupPrivilegeValueA(void)
{
    ss_stop("LookupPrivilegeValueA", "the privilege name table is not modelled");
}

/* advapi32!RegConnectRegistryW: LSTATUS f(LPCWSTR lpMachineName rcx, HKEY hKey rdx, PHKEY phkResult r8). A named machine is another computer: the network is not
 * answered (as ws2_32 of Issue #2711), so ERROR_BAD_NETPATH (53, the page's "network path was not found"). The local form (NULL or empty name) would need the predefined key handles: stop. */
void ss_imp_RegConnectRegistryW(void)
{
    uint64_t name = R[1];

    if (name == 0 || ss_ld(name, 2) == 0)
        ss_stop("RegConnectRegistryW", "the local form (no machine name) needs the predefined key handles, which are not modelled");
    R[0] = PY_ERROR_BAD_NETPATH;
}

/* advapi32!RegCreateKeyW: LSTATUS f(HKEY hKey rcx, LPCWSTR lpSubKey rdx, PHKEY phkResult r8). The page: RegCreateKey is RegCreateKeyEx with Reserved 0, lpClass NULL, dwOptions 0,
 * KEY_ALL_ACCESS, NULL security attributes and NULL lpdwDisposition. The virtual registry (ss_reg.h) creates the key as RegCreateKeyExW does. The stack frame is the one of
 * ss_wall_vital.c's RegOpenKeyW: stk[5..8] are the stack arguments, and R[4] is restored after the call. */
void ss_imp_RegCreateKeyW(void)
{
    uint64_t stk[10], hkey = R[1], sub = R[2], out = R[8], save = R[4];

    memset(stk, 0, sizeof stk);
    stk[6] = PY_KEY_ALL_ACCESS;
    stk[8] = out;
    R[1] = hkey;
    R[2] = sub;
    R[8] = 0;
    R[9] = 0;
    R[4] = (uint64_t)(uintptr_t)stk;
    ss_imp_RegCreateKeyExW();
    R[4] = save;
}

/* advapi32!RegLoadKeyW and RegSaveKeyW: LSTATUS f(...). The page: both need SeRestorePrivilege or SeBackupPrivilege, and the token of this runtime holds no privilege
 * (ss_token.c answers the elevation check as not elevated). The caller gets ERROR_PRIVILEGE_NOT_HELD (1314). */
void ss_imp_RegLoadKeyW(void)
{
    R[0] = PY_ERROR_PRIVILEGE_NOT_HELD;
}

void ss_imp_RegSaveKeyW(void)
{
    R[0] = PY_ERROR_PRIVILEGE_NOT_HELD;
}

/* ---- api-ms-win-core-path-l1-1-0 ---- */

#define PY_UNIT(a, i) ((uint16_t)ss_ld((a) + 2 * (uint64_t)(i), 2))

static int py_is_sep(uint16_t c)
{
    return c == '\\' || c == '/';
}

/* The length in UTF-16 units of the NUL-terminated guest string at a; -1 when it has more than PATHCCH_MAX_CCH units. */
static int64_t py_wlen(uint64_t a)
{
    uint64_t n = 0;

    while (PY_UNIT(a, n) != 0) {
        if (++n > PY_PATHCCH_MAX_CCH) return -1;
    }
    return (int64_t)n;
}

static uint64_t py_take_component(uint64_t a, uint64_t n, uint64_t i)
{
    while (i < n && !py_is_sep(PY_UNIT(a, i))) i++;
    return i;
}

static uint64_t py_take_sep(uint64_t a, uint64_t n, uint64_t i)
{
    return (i < n && py_is_sep(PY_UNIT(a, i))) ? i + 1 : i;
}

static int py_is_letter(uint16_t c)
{
    return (c | 0x20) >= 'a' && (c | 0x20) <= 'z';
}

/* The UNC root from unit i on: a server, a separator and a share, both non-empty. A root without a server or without a share is not a form the page defines here: stop by name. */
static uint64_t py_unc_root_len(uint64_t a, uint64_t n, uint64_t i)
{
    uint64_t s = i;

    i = py_take_component(a, n, i);
    if (i == s) ss_stop("PathCchSkipRoot", "a UNC path without a server name is not modelled");
    i = py_take_sep(a, n, i);
    s = i;
    i = py_take_component(a, n, i);
    if (i == s) ss_stop("PathCchSkipRoot", "a UNC path without a share name is not modelled");
    return py_take_sep(a, n, i);
}

/* The length of the root of the n-unit path at a, as PathCchSkipRoot reads it (0 when the path has none): a drive (C:, optionally with a separator),
 * a single separator, a UNC server and share (\\server\share, with a separator), or a device prefix (\\?\ or \\.\) with its drive or UNC form. A device prefix
 * with any other form (a volume GUID path, a physical device) and an incomplete UNC form stop the run by name. */
static uint64_t py_root_len(uint64_t a, uint64_t n)
{
    int device;

    if (n >= 2 && py_is_sep(PY_UNIT(a, 0)) && py_is_sep(PY_UNIT(a, 1))) {
        device = n >= 4 && (PY_UNIT(a, 2) == '?' || PY_UNIT(a, 2) == '.') && py_is_sep(PY_UNIT(a, 3));
        if (!device) return py_unc_root_len(a, n, 2);
        if (n >= 8 && PY_UNIT(a, 4) == 'U' && PY_UNIT(a, 5) == 'N' && PY_UNIT(a, 6) == 'C' && py_is_sep(PY_UNIT(a, 7)))
            return py_unc_root_len(a, n, 8);
        if (n >= 6 && py_is_letter(PY_UNIT(a, 4)) && PY_UNIT(a, 5) == ':')
            return py_take_sep(a, n, 6);
        ss_stop("PathCchSkipRoot", "a device path that is neither a drive nor a UNC form is not modelled");
    }
    if (n >= 2 && PY_UNIT(a, 1) == ':' && py_is_letter(PY_UNIT(a, 0)))
        return py_take_sep(a, n, 2);
    if (n >= 1 && py_is_sep(PY_UNIT(a, 0))) return 1;
    return 0;
}

/* kernel32 and PathCch: PathCchCombineEx normalizes a segment that is "." or "..", and by default (no PATHCCH_DO_NOT_NORMALIZE_SEGMENTS) also removes the trailing dots and
 * spaces of a segment (Learn). The page does not say how a forward slash is treated, so a path with one is not modelled either. Any of these stops the run by name. */
static int py_has_normalized_segment(uint64_t a, uint64_t n)
{
    uint64_t start = 0, i;

    for (i = 0; i <= n; i++) {
        if (i == n || py_is_sep(PY_UNIT(a, i))) {
            uint64_t len = i - start;
            uint16_t last = len ? PY_UNIT(a, i - 1) : 0;
            if (i < n && PY_UNIT(a, i) == '/') return 1;
            if ((len == 1 && PY_UNIT(a, start) == '.') || (len == 2 && PY_UNIT(a, start) == '.' && PY_UNIT(a, start + 1) == '.')) return 1;
            if (last == '.' || last == ' ') return 1;
            start = i + 1;
        }
    }
    return 0;
}

/* api-ms-win-core-path-l1-1-0!PathCchSkipRoot: HRESULT f(PCWSTR pszPath rcx, PCWSTR *ppszRootEnd rdx). Learn: S_OK with the end of the root; a path with no root
 * gives E_INVALIDARG and ppszRootEnd NULL. NULL arguments are E_INVALIDARG. */
void ss_imp_PathCchSkipRoot(void)
{
    uint64_t path = R[1], out = R[2], len;
    int64_t n;

    if (path == 0 || out == 0) {
        R[0] = PY_E_INVALIDARG;
        return;
    }
    n = py_wlen(path);
    if (n < 0) {
        R[0] = PY_E_INVALIDARG;
        return;
    }
    len = py_root_len(path, (uint64_t)n);
    if (len == 0) {
        ss_st(out, 8, 0);
        R[0] = PY_E_INVALIDARG;
        return;
    }
    ss_st(out, 8, path + 2 * len);
    R[0] = 0;
}

/* api-ms-win-core-path-l1-1-0!PathCchCombineEx: HRESULT f(PWSTR pszPathOut rcx, size_t cchPathOut rdx, PCWSTR pszPathIn r8, PCWSTR pszMore r9, ULONG dwFlags, stack 5).
 * Learn: pszMore with its own root (a drive or UNC form) replaces pszPathIn; otherwise the two are joined with one separator, and an empty pszMore gives pszPathIn.
 * A result that does not fit cchPathOut (with its NUL) is ERROR_BUFFER_OVERFLOW as an HRESULT; NULL or zero-size buffers are E_INVALIDARG. A segment that the page normalizes
 * (see py_has_normalized_segment) or a forward slash stops the run by name. The flags are PATHCCH_ALLOW_LONG_PATHS 0x1, PATHCCH_FORCE_ENABLE_LONG_NAME_PROCESS 0x2, PATHCCH_FORCE_DISABLE_LONG_NAME_PROCESS 0x4,
 * PATHCCH_DO_NOT_NORMALIZE_SEGMENTS 0x8 and PATHCCH_ENSURE_IS_EXTENDED_LENGTH_PATH 0x10: they change the result or the long-path rule, which is not modelled, so any
 * flag stops the run by name. So does a result of MAX_PATH (260 units with the NUL) or more: PATHCCH_NONE does not allow such a path, and the flags that allow it are not modelled. */
void ss_imp_PathCchCombineEx(void)
{
    uint64_t out = R[1], cch = R[2], path = R[8], more = R[9];
    uint32_t flags = (uint32_t)ss_arg(5);
    int64_t pn = 0, mn = 0, rn;
    uint64_t src, srclen, i, total;
    int join = 0;

    if (out == 0 || cch == 0 || cch > PY_PATHCCH_MAX_CCH) {
        R[0] = PY_E_INVALIDARG;
        return;
    }
    if (flags != 0) ss_stop("PathCchCombineEx", "the PATHCCH_* flags (long paths, segment normalization, extended-length form) are not modelled");
    if (path) pn = py_wlen(path);
    if (more) mn = py_wlen(more);
    if (pn < 0 || mn < 0) {
        R[0] = PY_E_INVALIDARG;
        return;
    }
    if (path && py_has_normalized_segment(path, (uint64_t)pn)) ss_stop("PathCchCombineEx", "a segment that the page normalizes (\".\", \"..\", a trailing dot or space) or a forward slash is not modelled");
    if (more && py_has_normalized_segment(more, (uint64_t)mn)) ss_stop("PathCchCombineEx", "a segment that the page normalizes (\".\", \"..\", a trailing dot or space) or a forward slash is not modelled");

    rn = (int64_t)py_root_len(more, (uint64_t)mn);
    if (rn == 1) ss_stop("PathCchCombineEx", "a pszMore that starts with one separator takes the drive of pszPathIn, which is not modelled");
    if (rn > 0) {
        src = more;
        srclen = (uint64_t)mn;
    } else if (path && pn > 0) {
        src = path;
        srclen = (uint64_t)pn;
        join = more && mn > 0;
        if (join && py_root_len(path, (uint64_t)pn) == (uint64_t)pn && PY_UNIT(path, pn - 1) == ':')
            ss_stop("PathCchCombineEx", "a drive without a separator as pszPathIn gives a drive-relative result, which is not modelled");
    } else if (more && mn > 0) {
        src = more;
        srclen = (uint64_t)mn;
    } else {
        src = 0;
        srclen = 0;
    }

    total = srclen;
    if (join) {
        if (!py_is_sep(PY_UNIT(path, pn - 1))) total += 1;
        total += (uint64_t)mn;
    }
    if (total + 1 > cch) {
        R[0] = PY_HRESULT_BUFFER_OVERFLOW;
        return;
    }
    if (total + 1 > PY_PATHCCH_MAX_PATH) ss_stop("PathCchCombineEx", "a result of MAX_PATH units or more depends on the long-path rule of the flags, which is not modelled");
    for (i = 0; i < srclen; i++) ss_st(out + 2 * i, 2, PY_UNIT(src, i));
    if (join) {
        uint64_t at = srclen;
        if (!py_is_sep(PY_UNIT(path, pn - 1))) {
            ss_st(out + 2 * at, 2, '\\');
            at++;
        }
        for (i = 0; i < (uint64_t)mn; i++) ss_st(out + 2 * (at + i), 2, PY_UNIT(more, i));
    }
    ss_st(out + 2 * total, 2, 0);
    R[0] = 0;
}

/* ---- kernel32 ---- */

/* kernel32!GetErrorMode is in ss_proc.c (the mode of SetErrorMode). */

/* kernel32!AddDllDirectory: DLL_DIRECTORY_COOKIE f(PCWSTR NewDirectory). The runtime loads no DLL from a directory, so no cookie is issued: NULL, ERROR_NOT_SUPPORTED. */
void ss_imp_AddDllDirectory(void)
{
    py_fail(PY_ERROR_NOT_SUPPORTED, 0);
}

/* kernel32!RemoveDllDirectory: BOOL f(DLL_DIRECTORY_COOKIE Cookie). No cookie is ever issued (AddDllDirectory), so the cookie is invalid. */
void ss_imp_RemoveDllDirectory(void)
{
    py_fail(PY_ERROR_INVALID_HANDLE, 0);
}

/* kernel32!CancelIoEx: BOOL f(HANDLE hFile rcx, LPOVERLAPPED lpOverlapped rdx). The runtime's I/O completes before the call returns: no I/O is pending. */
void ss_imp_CancelIoEx(void)
{
    py_fail(PY_ERROR_NOT_FOUND, 0);
}

/* kernel32!CopyFile2: HRESULT f(PCWSTR pwszExistingFileName, PCWSTR pwszNewFileName, COPYFILE2_EXTENDED_PARAMETERS *pCopyParams). The copy parameters (progress routine,
 * flags) are not modelled: stop by name. */
void ss_imp_CopyFile2(void)
{
    ss_stop("CopyFile2", "the COPYFILE2_EXTENDED_PARAMETERS (progress routine, flags) are not modelled");
}

/* kernel32!CreateHardLinkW: BOOL f(LPCWSTR lpFileName rcx, LPCWSTR lpExistingFileName rdx, LPSECURITY_ATTRIBUTES r8). The virtual file system has no hard links. */
void ss_imp_CreateHardLinkW(void)
{
    py_fail(PY_ERROR_NOT_SUPPORTED, 0);
}

/* kernel32!CreateNamedPipeA: HANDLE f(LPCSTR lpName rcx, DWORD dwOpenMode rdx, ...). No named pipe exists in this runtime: INVALID_HANDLE_VALUE, ERROR_NOT_SUPPORTED. */
void ss_imp_CreateNamedPipeA(void)
{
    py_fail(PY_ERROR_NOT_SUPPORTED, PY_INVALID_HANDLE_VALUE);
}

/* kernel32!CreateWaitableTimerExW: HANDLE f(LPSECURITY_ATTRIBUTES rcx, LPCWSTR rdx, DWORD r8, DWORD r9). No waitable timer object is modelled (the runtime's timers are the
 * timer queue of ss_timerq.c): NULL, ERROR_NOT_SUPPORTED, so the caller takes its failure path. */
void ss_imp_CreateWaitableTimerExW(void)
{
    py_fail(PY_ERROR_NOT_SUPPORTED, 0);
}

/* kernel32!SetWaitableTimerEx: BOOL f(HANDLE hTimer, ...). No waitable timer handle is ever issued: ERROR_INVALID_HANDLE. */
void ss_imp_SetWaitableTimerEx(void)
{
    py_fail(PY_ERROR_INVALID_HANDLE, 0);
}

/* kernel32!InitializeProcThreadAttributeList: BOOL f(LPPROC_THREAD_ATTRIBUTE_LIST rcx, DWORD dwAttributeCount rdx, DWORD dwFlags r8, PSIZE_T lpSize r9). No attribute is
 * modelled, so the list cannot be built: FALSE, ERROR_NOT_SUPPORTED. */
void ss_imp_InitializeProcThreadAttributeList(void)
{
    py_fail(PY_ERROR_NOT_SUPPORTED, 0);
}

/* kernel32!UpdateProcThreadAttribute: BOOL f(...). The list is never initialized (InitializeProcThreadAttributeList fails): FALSE, ERROR_NOT_SUPPORTED. */
void ss_imp_UpdateProcThreadAttribute(void)
{
    py_fail(PY_ERROR_NOT_SUPPORTED, 0);
}

/* kernel32!DeleteProcThreadAttributeList: VOID f(LPPROC_THREAD_ATTRIBUTE_LIST rcx). The list holds nothing, so there is nothing to release. */
void ss_imp_DeleteProcThreadAttributeList(void)
{
}

/* kernel32!FindFirstVolumeW: HANDLE f(LPWSTR lpszVolumeName rcx, DWORD cchBufferLength rdx). No volume GUID path is modelled: INVALID_HANDLE_VALUE, ERROR_NOT_SUPPORTED. */
void ss_imp_FindFirstVolumeW(void)
{
    py_fail(PY_ERROR_NOT_SUPPORTED, PY_INVALID_HANDLE_VALUE);
}

/* kernel32!FindNextVolumeW: BOOL f(HANDLE hFindVolume rcx, LPWSTR rdx, DWORD r8). FindFirstVolumeW never returns a handle: ERROR_INVALID_HANDLE. */
void ss_imp_FindNextVolumeW(void)
{
    py_fail(PY_ERROR_INVALID_HANDLE, 0);
}

/* kernel32!FindVolumeClose: BOOL f(HANDLE hFindVolume rcx). No volume search handle exists: ERROR_INVALID_HANDLE. */
void ss_imp_FindVolumeClose(void)
{
    py_fail(PY_ERROR_INVALID_HANDLE, 0);
}

/* kernel32!GenerateConsoleCtrlEvent: BOOL f(DWORD dwCtrlEvent rcx, DWORD dwProcessGroupId rdx). The runtime has no console: ERROR_NOT_SUPPORTED. */
void ss_imp_GenerateConsoleCtrlEvent(void)
{
    py_fail(PY_ERROR_NOT_SUPPORTED, 0);
}

/* kernel32!GetActiveProcessorCount: DWORD f(WORD GroupNumber rcx). One processor group (number 0) holds the processors of ss_sys_nproc (GetSystemInfo). ALL_PROCESSOR_GROUPS
 * (0xFFFF) gives the same count; any other group does not exist: 0 with ERROR_INVALID_PARAMETER. */
void ss_imp_GetActiveProcessorCount(void)
{
    uint32_t group = (uint32_t)(R[1] & 0xFFFFu);

    if (group == 0 || group == PY_ALL_PROCESSOR_GROUPS) {
        R[0] = ss_sys_nproc();
        return;
    }
    py_fail(PY_ERROR_INVALID_PARAMETER, 0);
}

/* kernel32!GetConsoleScreenBufferInfo and GetNumberOfConsoleInputEvents: BOOL f(HANDLE rcx, ...). The runtime has no console, so no handle is a console handle: ERROR_INVALID_HANDLE. */
void ss_imp_GetConsoleScreenBufferInfo(void)
{
    py_fail(PY_ERROR_INVALID_HANDLE, 0);
}

void ss_imp_GetNumberOfConsoleInputEvents(void)
{
    py_fail(PY_ERROR_INVALID_HANDLE, 0);
}

/* kernel32!GetDiskFreeSpaceExW: BOOL f(LPCWSTR lpDirectoryName rcx, PULARGE_INTEGER ...). The sizes of the volumes are not modelled (the virtual disk has no size): stop by name. */
void ss_imp_GetDiskFreeSpaceExW(void)
{
    ss_stop("GetDiskFreeSpaceExW", "the free and total sizes of a volume are not modelled");
}

/* kernel32!GetHandleInformation: BOOL f(HANDLE hObject rcx, LPDWORD lpdwFlags rdx). The handle flags (inheritance, protection) of the objects of this runtime are not
 * modelled: stop by name. */
void ss_imp_GetHandleInformation(void)
{
    ss_stop("GetHandleInformation", "the handle flags (inheritance, protection) are not modelled");
}

/* kernel32!GetNamedPipeHandleStateW and SetNamedPipeHandleState: BOOL f(HANDLE rcx, ...). No named pipe exists: ERROR_INVALID_HANDLE. */
void ss_imp_GetNamedPipeHandleStateW(void)
{
    py_fail(PY_ERROR_INVALID_HANDLE, 0);
}

void ss_imp_SetNamedPipeHandleState(void)
{
    py_fail(PY_ERROR_INVALID_HANDLE, 0);
}

/* kernel32!GetProcessTimes and GetThreadTimes: BOOL f(HANDLE, LPFILETIME x4). The CPU time of the process and the thread is not modelled (a zero would be made up): stop by name. */
void ss_imp_GetProcessTimes(void)
{
    ss_stop("GetProcessTimes", "the CPU times of the process are not modelled");
}

void ss_imp_GetThreadTimes(void)
{
    ss_stop("GetThreadTimes", "the CPU times of the thread are not modelled");
}

/* kernel32!GetSystemTimeAdjustment: BOOL f(PDWORD lpTimeAdjustment, PDWORD lpTimeIncrement, PBOOL lpTimeAdjustmentDisabled). The clock increment of the host is not modelled: stop by name. */
void ss_imp_GetSystemTimeAdjustment(void)
{
    ss_stop("GetSystemTimeAdjustment", "the clock adjustment and increment are not modelled");
}

/* kernel32!GetVolumePathNameW: BOOL f(LPCWSTR lpszFileName rcx, LPWSTR lpszVolumePathName rdx, DWORD cchBufferLength r8). The mount point of a file on the virtual disks is
 * not modelled: stop by name. */
void ss_imp_GetVolumePathNameW(void)
{
    ss_stop("GetVolumePathNameW", "the volume mount point of a path is not modelled");
}

/* kernel32!GetVolumePathNamesForVolumeNameW: BOOL f(LPCWSTR lpszVolumeName rcx, ...). FindFirstVolumeW gives no volume name, so the name is invalid: ERROR_INVALID_PARAMETER. */
void ss_imp_GetVolumePathNamesForVolumeNameW(void)
{
    py_fail(PY_ERROR_INVALID_PARAMETER, 0);
}

/* kernel32!NeedCurrentDirectoryForExePathW: BOOL f(LPCWSTR ExeName). The answer depends on the NoDefaultCurrentDirectoryInExePath environment variable, whose
 * model is not part of this wall: stop by name. */
void ss_imp_NeedCurrentDirectoryForExePathW(void)
{
    ss_stop("NeedCurrentDirectoryForExePathW", "the answer depends on NoDefaultCurrentDirectoryInExePath, which is not modelled here");
}

/* kernel32!OpenFileMappingA: HANDLE f(DWORD dwDesiredAccess, BOOL bInheritHandle, LPCSTR lpName). Whether a named file mapping exists is not modelled: stop by name. */
void ss_imp_OpenFileMappingA(void)
{
    ss_stop("OpenFileMappingA", "a named file mapping is not modelled");
}

/* kernel32!FlushViewOfFile: BOOL f(LPCVOID lpBaseAddress rcx, SIZE_T dwNumberOfBytes rdx). Writing a view back to its file is not modelled: stop by name. */
void ss_imp_FlushViewOfFile(void)
{
    ss_stop("FlushViewOfFile", "the write-back of a file view is not modelled");
}

/* kernel32!OpenProcess: HANDLE f(DWORD dwDesiredAccess rcx, BOOL bInheritHandle rdx, DWORD dwProcessId r8). The virtual machine has one process: another process ID
 * names no process, so ERROR_INVALID_PARAMETER (the page's failure for an invalid ID). A handle to the current process is not modelled: stop by name. */
void ss_imp_OpenProcess(void)
{
    uint32_t pid = (uint32_t)R[8];

    ss_imp_GetCurrentProcessId();
    if (pid == (uint32_t)R[0]) ss_stop("OpenProcess", "a handle to the current process is not modelled (GetCurrentProcess is the pseudo handle)");
    py_fail(PY_ERROR_INVALID_PARAMETER, 0);
}

/* kernel32 Pss: the process snapshot API (PssCaptureSnapshot, PssQuerySnapshot, PssFreeSnapshot) returns a DWORD error code, not a BOOL. No snapshot is ever captured:
 * the capture is ERROR_NOT_SUPPORTED, and the query and the free of a snapshot that does not exist are ERROR_INVALID_PARAMETER. */
void ss_imp_PssCaptureSnapshot(void)
{
    R[0] = PY_ERROR_NOT_SUPPORTED;
}

void ss_imp_PssQuerySnapshot(void)
{
    R[0] = PY_ERROR_INVALID_PARAMETER;
}

void ss_imp_PssFreeSnapshot(void)
{
    R[0] = PY_ERROR_INVALID_PARAMETER;
}
