/* Issue #2742 (python312.dll, Shared\Python\python312.dll): the advapi32 and kernel32 imports of its image that no row answered before this issue (6 and 36 names;
 * kernel32!GetErrorMode is in ss_proc.c, kernel32!GetFileInformationByHandleEx in ss_wall_dlg1.c, which answers it for the File -> Open walls). The rows are the section of
 * harness/seeds/ship6-imports.txt for this issue; the list is the static import directory of the image (tests/fixtures/python312-win32-imports.txt). A function is defined once
 * in lift/runtime: a second definition is a wasm-ld duplicate symbol. bcrypt!BCryptGenRandom is not here: ss_wall_heartcore.c answers it (decision 0078).
 * Same convention as ss_wall_flex.c and ss_wall_net.c: a function whose answer this runtime can give gives it (AdjustTokenPrivileges, RegCreateKeyW, GetActiveProcessorCount,
 * NeedCurrentDirectoryForExePathW), and every other one returns its documented failure value with GetLastError = ERROR_CALL_NOT_IMPLEMENTED (120), or with the error code of
 * the registry functions as their return value (LSTATUS). The arguments are in R[1] (rcx), R[2] (rdx), R[8] (r8), R[9] (r9), the fifth and later at [R[4] + 0x28 + 8 * (n - 5)];
 * the result in R[0]. */
#include <stddef.h>
#include <stdint.h>

#include "ss_runtime.h"
#include "ss_imports.h"
#include "ss_sys.h"

#define ERROR_CALL_NOT_IMPLEMENTED 120u   /* winerror.h */
#define ERROR_INVALID_HANDLE 6u           /* winerror.h */
#define ERROR_INVALID_PARAMETER 87u       /* winerror.h */
#define ERROR_NOT_ALL_ASSIGNED 1300u      /* winerror.h */
#define ERROR_PRIVILEGE_NOT_HELD 1314u    /* winerror.h */
#define SS_HR_E_NOTIMPL 0x80004001u       /* winerror.h (ss_wall_flex.c has the same value) */
#define SS_KEY_ALL_ACCESS 0xF003Fu        /* winnt.h (Learn: RegCreateKeyW, samDesired) */
#define SS_INVALID_HANDLE_VALUE UINT64_MAX

/* A failure with no further answer: the value and the error code of the Win32 function. */
#define FAIL(code, value) do { ss_set_last_error(code); R[0] = (value); } while (0)
#define NOT_IMPLEMENTED(value) FAIL(ERROR_CALL_NOT_IMPLEMENTED, value)

void ss_imp_RegCreateKeyExW(void);

/* advapi32!AdjustTokenPrivileges: BOOL f(HANDLE TokenHandle rcx, BOOL DisableAllPrivileges rdx, PTOKEN_PRIVILEGES NewState r8, DWORD BufferLength r9, ...).
 * The emulated token holds no privilege. Disabling all of them succeeds with no error. A change of named privileges succeeds (the page: the function
 * "may succeed" with ERROR_NOT_ALL_ASSIGNED for a privilege the token does not have); a NULL NewState is ERROR_INVALID_PARAMETER. */
void ss_imp_AdjustTokenPrivileges(void)
{
    if (R[2] != 0) {
        ss_set_last_error(0);
        R[0] = 1;
        return;
    }
    if (R[8] == 0) {
        FAIL(ERROR_INVALID_PARAMETER, 0);
        return;
    }
    FAIL(ERROR_NOT_ALL_ASSIGNED, 1);
}

/* advapi32!LookupPrivilegeValueA: BOOL f(LPCSTR lpSystemName, LPCSTR lpName, PLUID lpLuid). The LUID table is not modelled. */
void ss_imp_LookupPrivilegeValueA(void)
{
    NOT_IMPLEMENTED(0);
}

/* advapi32!RegConnectRegistryW: LSTATUS f(LPCWSTR lpMachineName, HKEY hKey, PHKEY phkResult). No remote registry: the call is not implemented. */
void ss_imp_RegConnectRegistryW(void)
{
    R[0] = ERROR_CALL_NOT_IMPLEMENTED;
}

/* advapi32!RegLoadKeyW and RegSaveKeyW: LSTATUS. Both need SeRestorePrivilege or SeBackupPrivilege, which the token does not hold (ERROR_PRIVILEGE_NOT_HELD). */
void ss_imp_RegLoadKeyW(void)
{
    R[0] = ERROR_PRIVILEGE_NOT_HELD;
}

void ss_imp_RegSaveKeyW(void)
{
    R[0] = ERROR_PRIVILEGE_NOT_HELD;
}

/* advapi32!RegCreateKeyW: LSTATUS f(HKEY hKey rcx, LPCWSTR lpSubKey rdx, PHKEY phkResult r8). Learn: the same as RegCreateKeyEx with Reserved 0, no class,
 * dwOptions REG_OPTION_NON_VOLATILE (0), samDesired KEY_ALL_ACCESS, no security attributes and no disposition. The call is made with the layout of
 * RegCreateKeyExW's arguments (rcx, rdx, r8, r9, then the stack; ss_asio.c seed_callv has the same layout). The stack block is static, with the same
 * precondition as the buffers of ss_wall_pathcch.c (a call does not yield, so one guest thread uses it alone). */
void ss_imp_RegCreateKeyW(void)
{
    static uint64_t stk[16];
    uint64_t hkey = R[1], subkey = R[2], phk = R[8];
    uint64_t sp = R[4];

    for (unsigned i = 0; i < 16; i++) stk[i] = 0;
    stk[0] = UINT64_C(0xdead5eed);
    stk[5] = 0;
    stk[6] = SS_KEY_ALL_ACCESS;
    stk[7] = 0;
    stk[8] = phk;
    stk[9] = 0;
    R[1] = hkey;
    R[2] = subkey;
    R[8] = 0;
    R[9] = 0;
    R[4] = (uint64_t)(uintptr_t)stk;
    R[0] = 0;
    ss_imp_RegCreateKeyExW();
    R[4] = sp;
}

/* kernel32!GetActiveProcessorCount: DWORD f(WORD GroupNumber). One processor group (group 0, or ALL_PROCESSOR_GROUPS 0xFFFF); the count is the one of
 * GetSystemInfo (ss_sys_nproc). Any other group has no processor: 0. */
void ss_imp_GetActiveProcessorCount(void)
{
    uint32_t group = (uint32_t)R[1] & 0xFFFFu;

    R[0] = group == 0 || group == 0xFFFFu ? ss_sys_nproc() : 0;
}

/* kernel32!NeedCurrentDirectoryForExePathW: BOOL f(LPCWSTR ExeName). The page: the current directory is not searched when the name has a path. Without a
 * path it is searched (the environment variable NoDefaultCurrentDirectoryInExePath is not set on the emulated machine). */
void ss_imp_NeedCurrentDirectoryForExePathW(void)
{
    uint64_t p = R[1];
    uint64_t i;

    if (p == 0) {
        R[0] = 1;
        return;
    }
    for (i = 0;; i++) {
        uint16_t c = (uint16_t)ss_ld(p + 2 * i, 2);

        if (c == 0) break;
        if (c == '\\' || c == '/') {
            R[0] = 0;
            return;
        }
    }
    R[0] = 1;
}

/* kernel32!AddDllDirectory: DLL_DIRECTORY_COOKIE f(PCWSTR NewDirectory). */
void ss_imp_AddDllDirectory(void) { NOT_IMPLEMENTED(0); }
void ss_imp_RemoveDllDirectory(void) { NOT_IMPLEMENTED(0); }

/* kernel32 functions with a documented failure value (BOOL, HANDLE, DWORD, HRESULT) that this runtime does not model: the file, pipe, console, volume and
 * process-snapshot services, the waitable timers, the processor attribute lists, the handle flags and the process and thread times. */
void ss_imp_CancelIoEx(void) { NOT_IMPLEMENTED(0); }
void ss_imp_CreateHardLinkW(void) { NOT_IMPLEMENTED(0); }
void ss_imp_CreateNamedPipeA(void) { NOT_IMPLEMENTED(SS_INVALID_HANDLE_VALUE); }
void ss_imp_CreateWaitableTimerExW(void) { NOT_IMPLEMENTED(0); }
void ss_imp_FindFirstVolumeW(void) { NOT_IMPLEMENTED(SS_INVALID_HANDLE_VALUE); }
void ss_imp_FindNextVolumeW(void) { NOT_IMPLEMENTED(0); }
void ss_imp_FindVolumeClose(void) { NOT_IMPLEMENTED(0); }
void ss_imp_FlushViewOfFile(void) { NOT_IMPLEMENTED(0); }
void ss_imp_GenerateConsoleCtrlEvent(void) { NOT_IMPLEMENTED(0); }
void ss_imp_GetConsoleScreenBufferInfo(void) { NOT_IMPLEMENTED(0); }
void ss_imp_GetDiskFreeSpaceExW(void) { NOT_IMPLEMENTED(0); }
void ss_imp_GetHandleInformation(void) { NOT_IMPLEMENTED(0); }
void ss_imp_GetNamedPipeHandleStateW(void) { NOT_IMPLEMENTED(0); }
void ss_imp_GetNumberOfConsoleInputEvents(void) { NOT_IMPLEMENTED(0); }
void ss_imp_GetProcessTimes(void) { NOT_IMPLEMENTED(0); }
void ss_imp_GetThreadTimes(void) { NOT_IMPLEMENTED(0); }
void ss_imp_GetSystemTimeAdjustment(void) { NOT_IMPLEMENTED(0); }
void ss_imp_GetVolumePathNameW(void) { NOT_IMPLEMENTED(0); }
void ss_imp_GetVolumePathNamesForVolumeNameW(void) { NOT_IMPLEMENTED(0); }
void ss_imp_InitializeProcThreadAttributeList(void) { NOT_IMPLEMENTED(0); }
void ss_imp_UpdateProcThreadAttribute(void) { NOT_IMPLEMENTED(0); }
void ss_imp_OpenFileMappingA(void) { NOT_IMPLEMENTED(0); }

/* kernel32!OpenProcess: HANDLE f(DWORD dwDesiredAccess, BOOL bInheritHandle, DWORD dwProcessId). The machine has no other process to open (ss_api2_sys.c, VirtualQueryEx: a process
 * handle that is not the pseudo handle is invalid), so the call gives NULL with ERROR_INVALID_HANDLE (6), the code of that file. Opening the own process by its PID is not modelled
 * and gives the same failure. */
void ss_imp_OpenProcess(void)
{
    FAIL(ERROR_INVALID_HANDLE, 0);
}

void ss_imp_SetNamedPipeHandleState(void) { NOT_IMPLEMENTED(0); }
void ss_imp_SetWaitableTimerEx(void) { NOT_IMPLEMENTED(0); }
void ss_imp_CopyFile2(void) { R[0] = SS_HR_E_NOTIMPL; }

/* kernel32!DeleteProcThreadAttributeList returns nothing; an attribute list is never made, so there is nothing to free. */
void ss_imp_DeleteProcThreadAttributeList(void) { }

/* kernel32!Pss*Snapshot: DWORD (ERROR_SUCCESS or an error code, not GetLastError). */
void ss_imp_PssCaptureSnapshot(void) { R[0] = ERROR_CALL_NOT_IMPLEMENTED; }
void ss_imp_PssFreeSnapshot(void) { R[0] = ERROR_CALL_NOT_IMPLEMENTED; }
void ss_imp_PssQuerySnapshot(void) { R[0] = ERROR_CALL_NOT_IMPLEMENTED; }
