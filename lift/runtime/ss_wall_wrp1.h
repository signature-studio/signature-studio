/* Walls that the Fruity Wrapper (Plugins\Fruity\Generators\Fruity Wrapper\Fruity Wrapper_x64.dll) reached inside the engine (decision 0183, PROVISIONAL). Same convention as ss_imports.h: arguments in R[1] (rcx),
 * R[2] (rdx), R[8] (r8), R[9] (r9); the Win32 return value in R[0]. A build reaches a function only when a wiring table answers its import (ss-wasmgen TABLE, or the
 * rows of harness/seeds/ship6-imports.txt for the plugin modules). The walls of the Fruity Wrapper that no table answers yet are listed in harness/seeds/wrp1-held-imports.txt. */
#ifndef SS_WALL_WRP1_H
#define SS_WALL_WRP1_H

/* Job objects (Learn: CreateJobObjectW, SetInformationJobObject, CloseHandle). Handles: SS_JOB_HANDLE_BASE + 4 * (i + 1), never reused (a choice: the page gives no value).
 * kernel32!CreateJobObjectW: HANDLE f(LPSECURITY_ATTRIBUTES rcx, LPCWSTR lpName rdx).
 * kernel32!SetInformationJobObject: BOOL f(HANDLE hJob rcx, JOBOBJECTINFOCLASS class edx, LPVOID info r8, DWORD cb r9d). */
#define SS_JOB_HANDLE_BASE UINT64_C(0x7FFAC0000000)
#define SS_JOB_REGION_SIZE UINT64_C(0x10000000)
void ss_imp_CreateJobObjectW(void);
void ss_imp_SetInformationJobObject(void);
void ss_imp_AssignProcessToJobObject(void);

/* Issue #2240 (wrp1): the rest of the direct calls of the Fruity Wrapper (status direct in harness/seeds/wrp1-held-imports.txt). Each has its row in harness/seeds/ship6-imports.txt.
 * kernel32!AddVectoredExceptionHandler(ULONG First, PVECTORED_EXCEPTION_HANDLER), RemoveVectoredExceptionHandler(PVOID Handle); dbghelp (imagehlp) ImageRvaToVa(NtHeaders, Base, Rva, LastRvaSection) and ImageDirectoryEntryToData(Base,
 * MappedAsImage, DirectoryEntry, Size); gdi32 EnumFontsW(hdc, lpszFace, lpFontFunc, lParam), StartDocW(hdc, DOCINFOW*), EndDoc(hdc), StartPage(hdc), EndPage(hdc), SetAbortProc(hdc, proc);
 * user32 TranslateMDISysAccel(hWndClient, lpMsg); shell32 SHAppBarMessage(dwMessage, pData), Shell_NotifyIconW(dwMessage, lpData); winspool.drv OpenPrinterW(name, phPrinter, defaults),
 * ClosePrinter(hPrinter), DocumentPropertiesW(hWnd, hPrinter, name, out, in, mode), EnumPrintersW(flags, name, level, buf, cbBuf, pcbNeeded, pcReturned), GetDefaultPrinterW(buf, pcch). */
void ss_imp_AddVectoredExceptionHandler(void);
void ss_imp_RemoveVectoredExceptionHandler(void);
void ss_imp_ImageRvaToVa(void);
void ss_imp_ImageDirectoryEntryToData(void);
void ss_imp_EnumFontsW(void);
void ss_imp_StartDocW(void);
void ss_imp_EndDoc(void);
void ss_imp_StartPage(void);
void ss_imp_EndPage(void);
void ss_imp_SetAbortProc(void);
void ss_imp_TranslateMDISysAccel(void);
void ss_imp_SHAppBarMessage(void);
void ss_imp_Shell_NotifyIconW(void);
void ss_imp_OpenPrinterW(void);
void ss_imp_ClosePrinter(void);
void ss_imp_DocumentPropertiesW(void);
void ss_imp_EnumPrintersW(void);
void ss_imp_GetDefaultPrinterW(void);

/* Issue #2435 (wrp1): the rest of the held pairs (status no-direct-call in harness/seeds/wrp1-held-imports.txt); each has its row in harness/seeds/ship6-imports.txt. The comdlg32 pair and the scroll bar
 * pairs are in ss_filedlg.c and ss_win.c (they need their state); kernel32!RtlUnwind is in ss_proc.c (with RtlUnwindEx).
 * gdi32!CreateDCW(LPCWSTR pwszDriver rcx, LPCWSTR pwszDevice rdx, LPCWSTR pszPort r8, const DEVMODEW *pdm r9) and CreateICW: NULL for a printer, a stop by name for DISPLAY.
 * user32!DefMDIChildProcW(HWND rcx, UINT rdx, WPARAM r8, LPARAM r9). */
void ss_imp_CreateDCW(void);
void ss_imp_CreateICW(void);
void ss_imp_DefMDIChildProcW(void);

/* Number of live job objects (for tests). */
unsigned ss_job_live(void);

#endif
