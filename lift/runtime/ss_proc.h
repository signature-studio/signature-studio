/* Process and thread answers for IAT slots reached by a tail jump (docs/decisions/0020-process-and-time.md,
 * sources in docs/investigations/import-proctime-spec.md). Same convention as ss_imports.h: arguments in
 * R[1] (rcx), R[2] (rdx), R[8] (r8), R[9] (r9); the Win32 return value in R[0]; the guest return address
 * stays on the stack for the caller's ret. A function that returns VOID leaves R[0] alone.
 * Single guest thread only. A case that the Microsoft pages do not define, and every request to end the
 * process, stops the run with abort() and a message that starts with "fle:" (ss_stop in ss_env.h). */
#ifndef SS_PROC_H
#define SS_PROC_H

#include <stdint.h>

/* Pseudo handles. GetCurrentProcess: the page says "currently (HANDLE)-1". GetCurrentThread: the page says
 * only "a special constant"; -2 is the commonly known value and is NOT confirmed by the pages read. */
#define SS_PSEUDO_PROCESS_HANDLE UINT64_C(0xFFFFFFFFFFFFFFFF)
#define SS_PSEUDO_THREAD_HANDLE  UINT64_C(0xFFFFFFFFFFFFFFFE)

/* The emulated process id: a setting of this lift environment (no page defines a value). */
#define SS_EMULATED_PID 0x1000u

/* Error-mode bits (MSDN: SetErrorMode, SetThreadErrorMode). */
#define SS_SEM_FAILCRITICALERRORS     0x0001u
#define SS_SEM_NOGPFAULTERRORBOX      0x0002u
#define SS_SEM_NOALIGNMENTFAULTEXCEPT 0x0004u
#define SS_SEM_NOOPENFILEERRORBOX     0x8000u

/* Priority classes and modes (MSDN: SetPriorityClass, SetThreadPriority). */
#define SS_NORMAL_PRIORITY_CLASS        0x00000020u
#define SS_IDLE_PRIORITY_CLASS          0x00000040u
#define SS_HIGH_PRIORITY_CLASS          0x00000080u
#define SS_REALTIME_PRIORITY_CLASS      0x00000100u
#define SS_BELOW_NORMAL_PRIORITY_CLASS  0x00004000u
#define SS_ABOVE_NORMAL_PRIORITY_CLASS  0x00008000u
#define SS_PROCESS_MODE_BACKGROUND_BEGIN 0x00100000u
#define SS_PROCESS_MODE_BACKGROUND_END   0x00200000u
#define SS_THREAD_MODE_BACKGROUND_BEGIN  0x00010000
#define SS_THREAD_MODE_BACKGROUND_END    0x00020000

/* System error codes used (MSDN: System Error Codes 0-499). */
#define SS_ERR_THREAD_MODE_ALREADY_BACKGROUND  400u
#define SS_ERR_THREAD_MODE_NOT_BACKGROUND      401u
#define SS_ERR_PROCESS_MODE_ALREADY_BACKGROUND 402u
#define SS_ERR_PROCESS_MODE_NOT_BACKGROUND     403u

/* kernel32!GetCurrentProcess: HANDLE f(void). GetCurrentProcessId: DWORD f(void). GetCurrentThread: HANDLE f(void). */
void ss_imp_GetCurrentProcess(void);
void ss_imp_GetCurrentProcessId(void);
void ss_imp_GetCurrentThread(void);

/* kernel32!SetLastError: VOID SetLastError(DWORD). ecx. Sets the value that GetLastError returns. */
void ss_imp_SetLastError(void);

/* kernel32!SetErrorMode: UINT SetErrorMode(UINT). ecx. Returns the previous mode.
 * kernel32!SetThreadErrorMode: BOOL SetThreadErrorMode(DWORD dwNewMode, LPDWORD lpOldMode). ecx, rdx. */
void ss_imp_SetErrorMode(void);
void ss_imp_GetErrorMode(void);
void ss_imp_SetThreadErrorMode(void);

/* kernel32!SetPriorityClass: BOOL f(HANDLE, DWORD). rcx, edx. kernel32!SetThreadPriority: BOOL f(HANDLE, int).
 * rcx, edx. Only the pseudo handles are accepted. */
void ss_imp_SetPriorityClass(void);
/* The class that SetPriorityClass kept for the process (ss_proc.c): read by kernel32!GetPriorityClass (ss_wall_vital.c). */
uint32_t ss_proc_priority_class(void);
void ss_imp_SetThreadPriority(void);
/* Decision 0129 (wall 10): kernel32!GetThreadPriority: int f(HANDLE rcx); see ss_proc.c. */
void ss_imp_GetThreadPriority(void);

/* kernel32!SwitchToThread: BOOL f(void). Returns 0: there is no other thread to run. */
void ss_imp_SwitchToThread(void);
/* msvcp140!_Thrd_yield (Issue #2894): void f(void), the yield of the C++ standard library; it is SwitchToThread without the result (see ss_proc.c). */
void ss_imp__Thrd_yield(void);

/* kernel32!OutputDebugStringW: VOID f(LPCWSTR). The run has no debugger: does nothing (the page says so). */
void ss_imp_OutputDebugStringW(void);

/* kernel32!ExitProcess: VOID f(UINT). kernel32!TerminateProcess: BOOL f(HANDLE, UINT).
 * kernel32!RaiseException: VOID f(DWORD, DWORD, DWORD, const ULONG_PTR *).
 * None of the three returns: each stops the run with abort() and a "fle:" message that names the request. */
void ss_imp_ExitProcess(void) __attribute__((noreturn));
void ss_imp_TerminateProcess(void) __attribute__((noreturn));
void ss_imp_RaiseException(void) __attribute__((noreturn));

/* Stop by name (decision 0078): kernel32!RtlCaptureContext, RtlLookupFunctionEntry, RtlVirtualUnwind, RtlUnwindEx, RtlUnwind (Issue #2435),
 * UnhandledExceptionFilter, SetUnhandledExceptionFilter, IsDebuggerPresent (and EncodePointer until decision 0102). The lifted dsp_ippv2_x64.dll calls them
 * only on fatal-error and exception paths. None returns: each stops the run with abort() and a "fle:" message that names the call. */
void ss_imp_RtlCaptureContext(void) __attribute__((noreturn));
void ss_imp_RtlLookupFunctionEntry(void) __attribute__((noreturn));
void ss_imp_RtlVirtualUnwind(void) __attribute__((noreturn));
void ss_imp_RtlUnwindEx(void) __attribute__((noreturn));
void ss_imp_RtlUnwind(void) __attribute__((noreturn));
/* ntdll!RtlPcToFileHeader: PVOID f(PVOID PcValue rcx, PVOID *BaseOfImage rdx). It returns (see ss_proc.c). */
void ss_imp_RtlPcToFileHeader(void);
void ss_imp_UnhandledExceptionFilter(void) __attribute__((noreturn));
void ss_imp_SetUnhandledExceptionFilter(void) __attribute__((noreturn));
void ss_imp_IsDebuggerPresent(void); /* decision 0126 wall 99: returns 0 (no debugger: S-no-debugger); it stopped by name in decision 0078 */
/* kernel32!SetHandleCount: UINT SetHandleCount(UINT uNumber ecx) (decision 0102 W10). */
void ss_imp_SetHandleCount(void);
/* kernel32!EncodePointer / DecodePointer: PVOID f(PVOID rcx) (decision 0102 W8; EncodePointer was a named stop in decision 0078). */
void ss_imp_EncodePointer(void);
void ss_imp_DecodePointer(void);

/* shcore!GetProcessDpiAwareness: HRESULT f(HANDLE hprocess, PROCESS_DPI_AWARENESS *value). rcx, rdx. Decision 0099 (provisional): the current process
 * (NULL or the GetCurrentProcess pseudo handle) is answered as PROCESS_DPI_PER_MONITOR_AWARE (2); a NULL pointer or any other handle is E_INVALIDARG.
 * Issue #1347: the process is DPI-aware, so the DPI it is told is the DPI of the display (ss_screen.h) and it draws at the physical pixels. This is an inference from the
 * guest's own branch (it asks for "== 2"); the awareness that FL.exe declares in its manifest is not read here. */
#define SS_PROCESS_DPI_UNAWARE 0u
#define SS_PROCESS_DPI_PER_MONITOR_AWARE 2u
void ss_imp_GetProcessDpiAwareness(void);

/* rpcrt4!UuidCreate: RPC_STATUS f(UUID *Uuid rcx). Decision 0118 wall 7 (provisional): writes a version 4 (RFC 4122 section 4.4) UUID made from a fixed-seed
 * pseudo-random sequence (SplitMix64, seed SS_UUID_SEED) and returns RPC_S_OK (0). The sequence is the same in every run; the n-th call gets the n-th value. */
#define SS_UUID_SEED UINT64_C(0x5555555555555555)
void ss_imp_UuidCreate(void);
void ss_imp_CreateProcessW(void);
void ss_imp_GetExitCodeProcess(void);

#endif
