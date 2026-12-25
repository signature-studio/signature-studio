/* Virtual process environment: environment block, command line, startup info
 * (docs/decisions/0018-virtual-fs-reg-env.md). Nothing is read from the host. The environment block is built at its
 * first use from the Windows session's standard variables (ss_env.c, Issue #1412); SetEnvironmentVariableW changes it.
 *
 * This header is also the common base of ss_vfs.c and ss_reg.c: Win32 error numbers, the stop helper,
 * the wide-string helpers and the stack-argument reader live here so that the three files agree.
 * As in ss_imports.h, the stubs set the Win32 return value in R[0] and leave the guest return address
 * on the stack for the caller's ret. */
#ifndef SS_ENV_H
#define SS_ENV_H

#include <stddef.h>
#include <stdint.h>

#include "ss_runtime.h"

/* System error codes (MSDN: System Error Codes 0-499, 500-999 for none of these). */
#define SS_W32_ERR_SUCCESS             0u
#define SS_W32_ERR_FILE_NOT_FOUND      2u
#define SS_W32_ERR_PATH_NOT_FOUND      3u
#define SS_W32_ERR_ACCESS_DENIED       5u
#define SS_W32_ERR_INVALID_HANDLE      6u
#define SS_W32_ERR_NO_MORE_FILES       18u
#define SS_W32_ERR_NOT_SUPPORTED       50u
#define SS_W32_ERR_NOT_IMPLEMENTED     120u
#define SS_W32_ERR_SHARING_VIOLATION   32u
#define SS_W32_ERR_HANDLE_EOF          38u
#define SS_W32_ERR_FILE_EXISTS         80u
#define SS_W32_ERR_INVALID_PARAMETER   87u
#define SS_W32_ERR_NOACCESS            998u
#define SS_W32_ERR_BUFFER_OVERFLOW     111u
#define SS_W32_ERR_INSUFFICIENT_BUFFER 122u
#define SS_W32_ERR_INVALID_NAME        123u
#define SS_W32_ERR_NEGATIVE_SEEK       131u
#define SS_W32_ERR_DIR_NOT_EMPTY       145u
#define SS_W32_ERR_BAD_PATHNAME        161u
#define SS_W32_ERR_ALREADY_EXISTS      183u
#define SS_W32_ERR_ENVVAR_NOT_FOUND    203u
#define SS_W32_ERR_MORE_DATA           234u
#define SS_W32_ERR_NO_MORE_ITEMS       259u
#define SS_W32_ERR_DIRECTORY           267u

/* The virtual paths (decision 0018). SS_VIRTUAL_DLL_PATH is the PM's value and is not a Windows rule. */
#define SS_VIRTUAL_DLL_PATH    "C:\\Program Files\\Image-Line\\FL Studio 21\\FLEngine_x64.dll"
/* Decision 0118 (PROVISIONAL): the path of the process's executable file, which GetModuleFileNameW/A(NULL) answers (Learn: "If this parameter is NULL,
 * GetModuleFileName retrieves the path of the executable file of the current process"). The host is FL64.exe (docs/investigations/host-engine-boundary.md);
 * the value is the PM's: the directory of SS_VIRTUAL_DLL_PATH (decision 0018) and the name of the host exe, the same string as the FL64.exe row of
 * harness/seeds/authenticode-claims.tsv and the registry seed (decision 0117). It is not a Windows rule. */
#define SS_VIRTUAL_EXE_PATH    "C:\\Program Files\\Image-Line\\FL Studio 21\\FL64.exe"
#define SS_VIRTUAL_WINDOWS_DIR "C:\\Windows"
#define SS_VIRTUAL_SYSTEM_DIR  "C:\\Windows\\System32"
/* Decision 0107 (PROVISIONAL): the profile directory of the virtual user, for SHGetFolderPathW(CSIDL_APPDATA). The Learn pages give the form
 * "C:\\Users\\user name\\..." and no user name; the name "user" is a choice of this environment (nothing else in it names a user). */
#define SS_VIRTUAL_USER_PROFILE_DIR "C:\\Users\\user"
/* Decision 0112 (PROVISIONAL): the user name and the computer name of the virtual process. No Microsoft page gives a value for either; both are choices of
 * this environment. The user name is the one inside SS_VIRTUAL_USER_PROFILE_DIR (decision 0107). The computer name has the shape of the default name of a
 * Windows 10 installation ("DESKTOP-" and seven characters; the shape is not on a Learn page, see the decision), is upper case and at most
 * MAX_COMPUTERNAME_LENGTH (15) characters, so that the NetBIOS name and the DNS host name are the same string and nothing is truncated or case-folded. */
#define SS_VIRTUAL_USER_NAME     "user"
#define SS_VIRTUAL_COMPUTER_NAME "DESKTOP-0000001"
#define SS_COMPUTERNAME_NETBIOS_MAX 15u

/* Issue #1412: the folders of the virtual Windows session. SHGetFolderPathW (ss_filedlg.c) answers these and the standard environment
 * variables of the block (ss_env.c, env_std) take their values from them, so each text is written once. Where no Microsoft page gives
 * the value, it is a choice of this environment (the comments at each use say which). */
#define SS_VIRTUAL_DRIVE                "C:"
#define SS_VIRTUAL_PROGRAM_FILES_DIR    "C:\\Program Files"
#define SS_VIRTUAL_COMMON_FILES_DIR     SS_VIRTUAL_PROGRAM_FILES_DIR "\\Common Files"
#define SS_VIRTUAL_COMMON_APPDATA_DIR   "C:\\ProgramData"
#define SS_VIRTUAL_APPDATA_DIR          SS_VIRTUAL_USER_PROFILE_DIR "\\AppData\\Roaming"
#define SS_VIRTUAL_LOCALAPPDATA_DIR     SS_VIRTUAL_USER_PROFILE_DIR "\\AppData\\Local"
#define SS_VIRTUAL_TEMP_DIR             SS_VIRTUAL_LOCALAPPDATA_DIR "\\Temp"
#define SS_VIRTUAL_DOCUMENTS_DIR        SS_VIRTUAL_USER_PROFILE_DIR "\\Documents"
/* fallback value of NUMBER_OF_PROCESSORS when ss_sys_nproc() is not linked (ss_env.c uses ss_sys_nproc() dynamically when present) */
#define SS_VIRTUAL_NUMBER_OF_PROCESSORS "4"
#define SS_VIRTUAL_PROCESSOR_ARCHITECTURE "AMD64"

/* Stops the run: prints "fle: <api>: <why>" and aborts. Used for every input that the Microsoft pages
 * leave undefined (nothing is silently turned into a success). */
void ss_stop(const char *api, const char *why) __attribute__((noreturn));

/* Issue #2515: the same stop for a request that ends the process (ExitProcess, TerminateProcess, the ExitThread of the first thread). No plugin call
 * catches it (ss_plugin_guard_fault is not called): the run aborts, as the process ends, and the stop line says so. */
void ss_stop_process_end(const char *api, const char *why) __attribute__((noreturn));

/* Issue #1418: a call that the runtime does not model is answered with the Windows failure `value` (the one the Microsoft or Wine
 * sources give for it) instead of stopping the run. The first call of each `api` (a string literal) prints the line
 *   fle: warn: <api>: not modelled, returned <value> (caller 0x...)
 * and every call is counted. The counts go to stderr as one line "fle-warns: {"api":calls,...}" (in the order the APIs were first
 * warned about, the last line wins for the beacon): when the scheduler is idle (ss_warn_idle, every 64 idle reports) and before a
 * stop (ss_stop), when they changed since the line was last printed. */
void ss_warn(const char *api, uint64_t value);
void ss_warn_idle(void);

/* Issue #3046: a request that the Win32 or COM pages define as a failure (NULL argument, optional flag not modelled, unknown
 * enumerator, unimplemented auxiliary query) is answered with that failure value and SetLastError, and the run goes on. The
 * first request of each `api` (a string literal) prints the line
 *   fle-warn: <api>: <why>
 * to stderr; later requests of the same `api` print nothing. The 65th distinct `api` prints one "fle-warn: ss_warn_once: ..."
 * line that says the warnings are full, and the names after it print nothing (SS_WARN_ONCE_MAX is 64). */
void ss_warn_once(const char *api, const char *why);

/* Argument n (1-based) of the Microsoft x64 call. Arguments 1-4 are in rcx, rdx, r8, r9; argument n >= 5 is at
 * [rsp + 0x28 + 8 * (n - 5)] when the stub starts, because [rsp] holds the guest return address and
 * [rsp + 8, rsp + 0x28) is the caller's 32-byte shadow space. */
static inline uint64_t ss_arg(unsigned n)
{
    static const unsigned reg[4] = { 1, 2, 8, 9 };
    if (n >= 1 && n <= 4) return R[reg[n - 1]];
    return ss_ld(R[4] + 0x28u + 8u * (n - 5u), 8);
}

/* Wide-string helpers (UTF-16 code units). Case folding is ASCII only: a unit above 0x7F is compared exactly
 * (assumption: Windows' own folding of other letters is not modelled). */
size_t ss_w_len(const uint16_t *s);
uint16_t ss_w_fold(uint16_t c);
/* -1, 0, 1: ordering of the two names with ASCII case folding (equal names give 0). */
int ss_w_icmp(const uint16_t *a, size_t an, const uint16_t *b, size_t bn);
/* Reads the guest string at `guest` into buf (capacity `cap` units including the NUL). Returns the length.
 * A string of cap or more units stops the run. */
size_t ss_w_read(const char *api, uint64_t guest, uint16_t *buf, size_t cap);
/* Same, into a malloc'd copy. A string longer than maxlen units stops the run. Free with free(). */
uint16_t *ss_w_read_alloc(const char *api, uint64_t guest, size_t maxlen, size_t *len);
/* Copies `units` code units to the guest address `dst`. */
void ss_w_write(uint64_t dst, const uint16_t *src, size_t units);
/* malloc'd UTF-16 copy of an ASCII string (all characters below 0x80). */
uint16_t *ss_w_from_ascii(const char *s);

/* The value of an environment variable, or NULL. `name` is NUL-terminated; names are compared without case. */
const uint16_t *ss_env_get(const uint16_t *name);

/* kernel32!GetEnvironmentVariableW: DWORD GetEnvironmentVariableW(LPCWSTR lpName, LPWSTR lpBuffer, DWORD nSize). */
void ss_imp_GetEnvironmentVariableW(void);
/* kernel32!SetEnvironmentVariableW: BOOL SetEnvironmentVariableW(LPCWSTR lpName, LPCWSTR lpValue). */
void ss_imp_SetEnvironmentVariableW(void);
/* kernel32!ExpandEnvironmentStringsW: DWORD ExpandEnvironmentStringsW(LPCWSTR lpSrc, LPWSTR lpDst, DWORD nSize). */
void ss_imp_ExpandEnvironmentStringsW(void);
/* kernel32!GetCommandLineW: LPWSTR GetCommandLineW(void). */
void ss_imp_GetCommandLineW(void);
/* api-ms-win-crt-string!memset (Issue #1501): void *memset(void *dest, int c, size_t count). */
void ss_imp_memset(void);
void ss_imp_memcpy(void);
void ss_imp_memmove(void);
void ss_imp_memcmp(void);
void ss_imp_memchr(void);
void ss_imp_strchr(void);
void ss_imp_strcmp(void);
void ss_imp_strncmp(void);
void ss_imp_strlen(void);
/* api-ms-win-crt-string, -utility and -convert (Issue #2915): the wide character classes, rand, and the string-to-number conversions; see runtime/ss_env.c. */
void ss_imp_iswalnum(void);
void ss_imp_iswalpha(void);
void ss_imp_getenv(void);
void ss_imp_iswdigit(void);
void ss_imp_iswlower(void);
void ss_imp_iswspace(void);
void ss_imp_iswupper(void);
void ss_imp_towlower(void);
void ss_imp_towupper(void);
void ss_imp_rand(void);
void ss_imp_strtoll(void);
void ss_imp_strtoull(void);
void ss_imp_atoi(void);
void ss_imp__atoi64(void);
void ss_imp_strtod(void);
void ss_imp__strtod_l(void);
/* api-ms-win-crt-math (Issue #2894): the C library's functions; see runtime/ss_env.c. */
void ss_imp_sin(void);
void ss_imp_cos(void);
void ss_imp_tan(void);
void ss_imp_acos(void);
void ss_imp_exp(void);
void ss_imp_log(void);
void ss_imp_round(void);
void ss_imp_atan2(void);
void ss_imp_pow(void);
void ss_imp_fmod(void);
void ss_imp__copysign(void);
void ss_imp_sinf(void);
void ss_imp_cosf(void);
void ss_imp_tanf(void);
void ss_imp_asinf(void);
void ss_imp_atanf(void);
void ss_imp_expf(void);
void ss_imp_logf(void);
void ss_imp_log10f(void);
void ss_imp_log2f(void);
void ss_imp_roundf(void);
void ss_imp_atan2f(void);
void ss_imp_powf(void);
void ss_imp_fmaxf(void);
void ss_imp_fminf(void);
void ss_imp_copysignf(void);
void ss_imp_frexp(void);
void ss_imp_ldexp(void);
void ss_imp__finite(void);
void ss_imp__dclass(void);
void ss_imp__fdclass(void);
void ss_imp__dsign(void);
void ss_imp__fdsign(void);
/* dbghelp!MiniDumpWriteDump (Issue #2894): fails with ERROR_CALL_NOT_IMPLEMENTED; see runtime/ss_env.c. */
void ss_imp_MiniDumpWriteDump(void);
/* C++ runtime (Issue #2894): a throw or a pure virtual call stops the run by name; see runtime/ss_env.c. */
void ss_imp__purecall(void);
void ss_imp__CxxThrowException(void);
void ss_imp___CxxFrameHandler4(void);
void ss_imp_std_Xbad_alloc(void);
void ss_imp_std_Xbad_function_call(void);
void ss_imp_std_Xlength_error(void);
void ss_imp_std_Xout_of_range(void);
void ss_imp_std_Throw_Cpp_error(void);
void ss_imp___std_terminate(void);
void ss_imp_std_uncaught_exceptions(void);
/* kernel32!GetStartupInfoW: void GetStartupInfoW(LPSTARTUPINFOW lpStartupInfo). */
void ss_imp_GetStartupInfoW(void);
/* kernel32!GetCommandLineA: LPSTR GetCommandLineA(void). The ASCII text of GetCommandLineW (decision 0078). */
void ss_imp_GetCommandLineA(void);
/* kernel32!GetEnvironmentStringsW: LPWCH f(void). kernel32!FreeEnvironmentStringsW: BOOL f(LPWCH penv rcx) (decision 0078). */
void ss_imp_GetEnvironmentStringsW(void);
void ss_imp_FreeEnvironmentStringsW(void);
/* kernel32!GetStartupInfoA: void f(LPSTARTUPINFOA rcx). kernel32!GetEnvironmentStrings (the ANSI export): LPCH f(void).
 * kernel32!FreeEnvironmentStringsA: BOOL f(LPCH penv rcx) (decision 0102 W7). */
void ss_imp_GetStartupInfoA(void);
void ss_imp_GetEnvironmentStrings(void);
void ss_imp_FreeEnvironmentStringsA(void);
/* shell32!SHGetFolderPathW and shfolder!SHGetFolderPathW (one function, two response-table rows): HRESULT f(HWND hwnd rcx, int csidl edx,
 * HANDLE hToken r8, DWORD dwFlags r9d, LPWSTR pszPath [rsp+0x28] on entry). The folders are the csidl rows of the known-folder table (ss_filedlg.c, Issue #3044). */
void ss_imp_SHGetFolderPathW(void);
/* The body of SHGetFolderPathW (ss_filedlg.c) with the name of the calling API in every stop: SHGetSpecialFolderPathW (ss_wall_vital.c) passes its own name. The arguments are read from R[] as for SHGetFolderPathW. */
void ss_env_folder_path(const char *api);
/* The same for SHGetFolderPathA (the buffer receives an 8-bit string). */
void ss_env_folder_path_a(const char *api);
/* The path of a csidl of the known-folder table (ss_filedlg.c, the csidl column, exact value; no CSIDL_FLAG_* bits), NULL when the table does not hold it. SHGetSpecialFolderLocation (ss_ole.c) answers through it. */
const char *ss_known_folder_csidl_path(uint32_t csidl);

/* Computer name and user name (decision 0112, PROVISIONAL). All four take an in/out size pointer; the name is SS_VIRTUAL_COMPUTER_NAME or SS_VIRTUAL_USER_NAME.
 * kernel32!GetComputerNameExW: BOOL f(COMPUTER_NAME_FORMAT NameType ecx, LPWSTR lpBuffer rdx, LPDWORD nSize r8). Formats 0 (NetBIOS), 4 (PhysicalNetBIOS), 1 (DnsHostname)
 * and 5 (PhysicalDnsHostname) are answered; 2, 3, 6, 7 (domain and fully qualified), 8 (ComputerNameMax) and anything else stop by name. Too small: FALSE,
 * ERROR_MORE_DATA (234), *nSize = the size needed in TCHARs including the NUL. kernel32!GetComputerNameExA: the same with 8-bit characters.
 * kernel32!GetComputerNameW: BOOL f(LPWSTR lpBuffer rcx, LPDWORD nSize rdx), the NetBIOS name; too small: ERROR_BUFFER_OVERFLOW (111).
 * advapi32!GetUserNameW: BOOL f(LPWSTR lpBuffer rcx, LPDWORD pcbBuffer rdx); on success *pcbBuffer counts the NUL; too small: ERROR_INSUFFICIENT_BUFFER (122). */
void ss_imp_GetComputerNameExW(void);
void ss_imp_GetComputerNameExA(void);
void ss_imp_GetComputerNameW(void);
void ss_imp_GetUserNameW(void);

/* The host address of the guest C string at s, for a C library call: the bytes up to its NUL, at most count of them, with the NUL when it is within count.
 * Every byte is checked by ss_addr, so a walk that runs past the mapped memory stops the run by name, as memcmp's does. */
static inline uintptr_t ss_guest_cstr(uint64_t s, size_t count)
{
    size_t len = 0;

    while (len < count && *(const uint8_t *)ss_addr(s + len, 1, 0) != 0) len++;
    return ss_addr(s, (unsigned)(len < count ? len + 1 : len), 0);
}

#endif
