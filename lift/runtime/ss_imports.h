/* Import stubs for IAT slots reached by a tail jump (jmp [slot]). Each stub
 * sets the Win32 return value in R[0]; the guest return address is left on the
 * stack for the caller's ret to consume. */
#ifndef SS_IMPORTS_H
#define SS_IMPORTS_H

#include <stddef.h>
#include <stdint.h>

/* The thread id the guest sees (docs/decisions/0056-virtual-thread-id.md): one fixed value, the same on every host.
 * A setting of this lift environment, not a value from a Microsoft page. Never 0. The host's real tid
 * (ss_host_tid) is not shown to the guest. */
#define SS_EMULATED_TID 0x1001u

/* kernel32!GetCurrentThreadId: DWORD GetCurrentThreadId(void). */
void ss_imp_GetCurrentThreadId(void);

/* kernel32!TlsAlloc: DWORD TlsAlloc(void). */
void ss_imp_TlsAlloc(void);

/* kernel32!LocalAlloc: HLOCAL LocalAlloc(UINT uFlags, SIZE_T uBytes). */
void ss_imp_LocalAlloc(void);

/* kernel32!TlsSetValue: BOOL TlsSetValue(DWORD dwTlsIndex, LPVOID lpTlsValue). */
void ss_imp_TlsSetValue(void);

/* kernel32!TlsGetValue: LPVOID TlsGetValue(DWORD dwTlsIndex). */
void ss_imp_TlsGetValue(void);

/* kernel32!GetLastError: DWORD GetLastError(void). */
void ss_imp_GetLastError(void);

/* kernel32!TlsFree: BOOL TlsFree(DWORD dwTlsIndex). ecx. Frees an index that TlsAlloc handed out (decision 0078). */
void ss_imp_TlsFree(void);

/* Fiber local storage (decision 0078): kernel32!FlsAlloc: DWORD f(PFLS_CALLBACK_FUNCTION rcx). FlsFree: BOOL f(DWORD ecx).
 * FlsGetValue: PVOID f(DWORD ecx). FlsSetValue: BOOL f(DWORD ecx, PVOID rdx). One thread, one set of slots. */
void ss_imp_FlsAlloc(void);
void ss_imp_FlsFree(void);
void ss_imp_FlsGetValue(void);
void ss_imp_FlsSetValue(void);

/* kernel32!VerSetConditionMask: ULONGLONG VerSetConditionMask(ULONGLONG ConditionMask,
 * DWORD TypeMask, BYTE Condition). Builds the mask only; reads no OS state. */
void ss_imp_VerSetConditionMask(void);

/* kernel32!LocalFree: HLOCAL LocalFree(HLOCAL hMem). */
void ss_imp_LocalFree(void);

/* Sets the value that kernel32!GetLastError returns (runtime-internal, not an import). */
void ss_set_last_error(uint32_t code);
/* The value that kernel32!GetLastError returns, for the call trace of ss_vfs.c and ss_modules.c. Weak: a program that links no ss_imports.c records 0. */
uint32_t ss_get_last_error(void) __attribute__((weak));
/* The last GetLastError results (the value returned and the guest return address of the read), for the stop line of ExitProcess (ss_proc.c). Weak there: a program that links no ss_imports.c keeps the stop line as before. */
void ss_imports_last_error_trace_text(char *out, size_t cap);
/* Decision 0126 (wall 75): kernel32!FormatMessageW for FORMAT_MESSAGE_FROM_SYSTEM | IGNORE_INSERTS (the 241 messages of the System Error Codes page 0 to 499). */
void ss_imp_FormatMessageW(void);

#endif
