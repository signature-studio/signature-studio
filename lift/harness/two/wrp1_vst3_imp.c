/* Decision 0183 (wrp1, PROVISIONAL; linked into every engine build by Issue #1326): the answers that Serum2.vst3 needed from the runtime, PORTED from the removed vst3a harness (decision 0165;
 * the S-vst3a-* names are kept as the IDs of their reasons) with three changes: vst3a_note is a no-op, vst3a_stop is ss_stop, and SHGetKnownFolderPath is NOT redefined (the engine's model in ss_filedlg.c answers the same GUIDs,
 * plus ProgramData added by this decision). No import table reaches the standalone ss_imp_* definitions in this file. The GetModuleHandleExW wrapper is separate: the engine's direct import map still names it.
 * Convention of ss_imports.h: arguments in R[1], R[2], R[8], R[9] and the stack, the result in R[0], the guest return address stays on the stack. */
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_env.h"
#include "ss_imports.h"
#include "ss_runtime.h"

#define vst3a_note(x) ((void)(x))
#define vst3a_stop(what, why) ss_stop((what), (why))

/* kernel32!AreFileApisANSI(): BOOL. Learn: TRUE if the file I/O functions use the ANSI character set, FALSE for OEM. A process starts with ANSI (SetFileApisToOEM is the only way
 * to change it and nothing here calls it): TRUE. (S-vst3a-fileapis-ansi: the runtime has no SetFileApisToOEM row, so the state cannot change.) */
void ss_imp_AreFileApisANSI(void) { vst3a_note("AreFileApisANSI"); R[0] = 1; }

/* kernel32!InitOnceBeginInitialize(INIT_ONCE *rcx, DWORD flags edx, BOOL *fPending r8, LPVOID *ctx r9) and InitOnceComplete(INIT_ONCE *rcx, DWORD flags edx, LPVOID ctx r8): BOOL.
 * Learn: a one-time initialisation object (a pointer-sized word, 0 at start). Synchronous use, one thread: state 0 -> Begin sets "pending" (1) and reports fPending TRUE; Complete stores
 * ctx | 2 ("complete"; the context must have its low 2 bits clear, or the page's ERROR_INVALID_PARAMETER) and Begin on a complete object reports fPending FALSE with the context;
 * Complete with INIT_ONCE_INIT_FAILED (4) resets the object to 0. Begin on a pending object would wait for another thread that cannot run: a named stop. INIT_ONCE_ASYNC (2) is not
 * modelled (stop); INIT_ONCE_CHECK_ONLY (1) reports a not-complete object as FALSE with ERROR_GEN_FAILURE (31). S-vst3a-initonce: the whole is a model for one thread. */
void ss_imp_InitOnceBeginInitialize(void)
{
    uint64_t p = R[1], pend = R[8], ctx = R[9];
    uint32_t fl = (uint32_t)R[2];
    uint64_t st = ss_ld(p, 8);
    vst3a_note("InitOnceBeginInitialize");
    if (fl & ~1u) vst3a_stop("InitOnceBeginInitialize", "flags other than 0 / INIT_ONCE_CHECK_ONLY");
    if ((st & 3) == 2) { ss_st(pend, 4, 0); if (ctx) ss_st(ctx, 8, st & ~UINT64_C(3)); R[0] = 1; return; }
    if (fl & 1) { ss_st(pend, 4, 1); R[0] = 0; ss_set_last_error(31); return; }
    if ((st & 3) == 1) vst3a_stop("InitOnceBeginInitialize", "the object is pending (another thread would be initialising it; none can run)");
    ss_st(p, 8, 1);
    ss_st(pend, 4, 1);
    R[0] = 1;
}
void ss_imp_InitOnceComplete(void)
{
    uint64_t p = R[1], ctx = R[8];
    uint32_t fl = (uint32_t)R[2];
    vst3a_note("InitOnceComplete");
    if (fl & ~4u) vst3a_stop("InitOnceComplete", "flags other than 0 / INIT_ONCE_INIT_FAILED");
    if (ss_ld(p, 8) != 1) vst3a_stop("InitOnceComplete", "the object is not pending");
    if (fl & 4) { ss_st(p, 8, 0); R[0] = 1; return; }
    if (ctx & 3) { ss_set_last_error(87); R[0] = 0; return; }
    ss_st(p, 8, ctx | 2);
    R[0] = 1;
}

/* d2d1.dll!#1 (D2D1CreateFactory(D2D1_FACTORY_TYPE factoryType ecx, REFIID riid rdx, const D2D1_FACTORY_OPTIONS *pFactoryOptions r8, void **ppIFactory r9): HRESULT). Serum 2 calls it
 * while InitDll runs (the Direct2D factory of its editor). There is no Direct2D here; the answer is a failure: E_FAIL (0x80004005) with *ppIFactory = NULL (S-vst3a-d2d-fail: the choice of
 * failure code is mine; the page lists no code for "Direct2D absent"; a plugin that cannot take a failure stops where it dereferences the NULL, which is reported). */
void ss_imp_ord_d2d1_1(void)
{
    vst3a_note("D2D1CreateFactory");
    fprintf(stdout, "vst3a: D2D1CreateFactory(type %u) -> E_FAIL, *ppIFactory = NULL\n", (unsigned)R[1]);
    if (R[9]) ss_st(R[9], 8, 0);
    R[0] = 0x80004005u;
}

/* dwrite.dll!DWriteCreateFactory(DWRITE_FACTORY_TYPE factoryType ecx, REFIID iid rdx, IUnknown **factory r8): HRESULT. Serum 2 calls it in InitDll right after D2D1CreateFactory. No DirectWrite
 * here: E_FAIL with *factory = NULL (S-vst3a-d2d-fail, same choice as for D2D1CreateFactory; the page lists no code for "absent"). */
void ss_imp_DWriteCreateFactory(void)
{
    vst3a_note("DWriteCreateFactory");
    fprintf(stdout, "vst3a: DWriteCreateFactory(type %u) -> E_FAIL, *factory = NULL\n", (unsigned)R[1]);
    if (R[8]) ss_st(R[8], 8, 0);
    R[0] = 0x80004005u;
}

/* shell32!SHCreateDirectoryExW(HWND hwnd rcx, LPCWSTR pszPath rdx, const SECURITY_ATTRIBUTES *psa r8): int. Learn: "Creates a new file system folder... creates all intermediate folders"; returns
 * ERROR_SUCCESS (0) on success, ERROR_ALREADY_EXISTS (183) if the final folder already exists, other Win32 error codes otherwise (ERROR_BAD_PATHNAME 161 for a relative path, which Learn says
 * must be fully qualified). hwnd is only for a UI that is not shown; psa must be NULL here (stop otherwise). Every prefix is made with the runtime's CreateDirectoryW on the virtual volume
 * (an existing prefix is not an error). S-vst3a-shcreatedir: the order of the checks and the 161 answer for a non-absolute path are mine. */
void ss_imp_CreateDirectoryW(void);
void ss_imp_GetLastError(void);
void ss_imp_SHCreateDirectoryExW(void)
{
    uint16_t buf[520];
    uint64_t p = R[2];
    size_t n, i;
    uint32_t err = 0;
    vst3a_note("SHCreateDirectoryExW");
    if (R[8] != 0) vst3a_stop("SHCreateDirectoryExW", "psa is not NULL");
    for (n = 0; n < 519; n++) { buf[n] = (uint16_t)ss_ld(p + 2 * n, 2); if (!buf[n]) break; }
    if (n == 519) vst3a_stop("SHCreateDirectoryExW", "path longer than 518 units");
    buf[n] = 0;
    if (n < 3 || buf[1] != ':' || buf[2] != '\\') { R[0] = 161; return; }
    for (i = 3; i <= n; i++) {
        uint16_t save;
        if (buf[i] != '\\' && buf[i] != 0) continue;
        if (i == n - 1 && buf[i] == '\\' && 0) continue;
        save = buf[i]; buf[i] = 0;
        if (i > 3 && buf[i - 1] != '\\') {
            R[1] = (uint64_t)(uintptr_t)buf; R[2] = 0;
            ss_imp_CreateDirectoryW();
            if ((uint32_t)R[0] == 0) {
                ss_imp_GetLastError();
                err = (uint32_t)R[0];
                if (err != 183) { R[0] = err; return; }
                if (save != 0) err = 0;
            } else err = 0;
        }
        buf[i] = save;
        if (save == 0) break;
    }
    R[0] = err;
}

/* kernel32!WaitForSingleObjectEx(HANDLE rcx, DWORD ms edx, BOOL bAlertable r8d): DWORD. Learn: as WaitForSingleObject, and with bAlertable TRUE the thread also returns WAIT_IO_COMPLETION when an APC runs.
 * No APC is queued by anything here, so bAlertable only has to be accepted: the call is the runtime's WaitForSingleObject (thread-aware: it waits for a thread handle while the other threads run).
 * (S-vst3a-waitex; Serum 2 joins its worker thread at ExitDll.) */
void ss_imp_WaitForSingleObject(void);
void ss_imp_WaitForSingleObjectEx(void)
{
    vst3a_note("WaitForSingleObjectEx");
    ss_imp_WaitForSingleObject();
}

/* kernel32!FreeLibraryAndExitThread(HMODULE rcx, DWORD dwExitCode edx): VOID. Learn: FreeLibrary(hLibModule) then ExitThread(dwExitCode), "does not return". The plugin's worker thread ends this way
 * (it took a reference to its own module with GetModuleHandleExW when it started). That reference is not counted here (S-vst-getmodulehandleex answers without counting), so there is nothing to
 * release: the call is ExitThread(dwExitCode). (S-vst3a-freelib-exit) */
void ss_imp_ExitThread(void);
void ss_imp_FreeLibraryAndExitThread(void)
{
    vst3a_note("FreeLibraryAndExitThread");
    R[1] = R[2];
    ss_imp_ExitThread();
}

/* S-vst-getmodulehandleex: GetModuleHandleExW(dwFlags ecx, lpModuleName rdx, phModule r8). FROM_ADDRESS (4) with an address inside a registered VST3 image -> its base; a name -> what GetModuleHandleW answers; any other address fails with 126. */
#include "ss_modules.h"
int wrp1_vst3_range(uint64_t a, uint64_t *base, uint64_t *size);   /* wrp1_vst3.c */
void ss_imp_GetModuleHandleW(void);
void __wrap_ss_imp_GetModuleHandleExW(void)
{
    uint32_t flags = (uint32_t)R[1];
    uint64_t name = R[2], ph = R[8], b, s;
    if (!ph) { ss_set_last_error(87); R[0] = 0; return; }
    if (flags & 4u) {
        if (wrp1_vst3_range(name, &b, &s)) { ss_st(ph, 8, b); R[0] = 1; return; }
        ss_st(ph, 8, 0);
        ss_set_last_error(SS_ERROR_MOD_NOT_FOUND);
        R[0] = 0;
        return;
    }
    R[1] = name;
    ss_imp_GetModuleHandleW();
    ss_st(ph, 8, R[0]);
    R[0] = R[0] ? 1 : 0;
}

/* S-wrp1-csidl-personal: SHGetSpecialFolderLocation / SHGetPathFromIDListW for the CSIDLs that SHGetFolderPathW (ss_env.c) already answers (0x05 PERSONAL asked for by the wrapper after Serum 2 hashed the embedded data of the state in r13; 0x23 COMMON_APPDATA right after in r14; the others added together). Learn (CSIDL): "CSIDL_PERSONAL: The virtual folder that represents
 * the My Documents desktop item ... A typical path is C:\Documents and Settings\username\My Documents" (post-Vista: C:\Users\username\Documents); the path is the one ss_env.c gives SHGetFolderPathW for the same CSIDL
 * (C:\Users\user + \Documents; decisions 0103/0107/0126). Used by ss_ole.c through its weak hook ss_special_folder_extra. */
#include "ss_env.h"
const char *ss_special_folder_extra(uint32_t csidl)
{
    switch (csidl) {
    case 0x00u: return SS_VIRTUAL_USER_PROFILE_DIR "\\Desktop";              /* CSIDL_DESKTOP */
    case 0x02u: return SS_VIRTUAL_USER_PROFILE_DIR "\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs"; /* CSIDL_PROGRAMS */
    case 0x05u: return SS_VIRTUAL_USER_PROFILE_DIR "\\Documents";            /* CSIDL_PERSONAL */
    case 0x06u: return SS_VIRTUAL_USER_PROFILE_DIR "\\Favorites";            /* CSIDL_FAVORITES */
    case 0x0bu: return SS_VIRTUAL_USER_PROFILE_DIR "\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu"; /* CSIDL_STARTMENU */
    case 0x10u: return SS_VIRTUAL_USER_PROFILE_DIR "\\Desktop";              /* CSIDL_DESKTOPDIRECTORY */
    case 0x16u: return "C:\\ProgramData\\Microsoft\\Windows\\Start Menu";     /* CSIDL_COMMON_STARTMENU */
    case 0x17u: return "C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs"; /* CSIDL_COMMON_PROGRAMS */
    case 0x19u: return "C:\\Users\\Public\\Desktop";                          /* CSIDL_COMMON_DESKTOPDIRECTORY */
    case 0x1cu: return SS_VIRTUAL_USER_PROFILE_DIR "\\AppData\\Local";       /* CSIDL_LOCAL_APPDATA */
    case 0x23u: return "C:\\ProgramData";                                    /* CSIDL_COMMON_APPDATA (r14: asked for after PERSONAL) */
    case 0x24u: return SS_VIRTUAL_WINDOWS_DIR;                              /* CSIDL_WINDOWS */
    case 0x26u: case 0x2au: return "C:\\Program Files";                       /* CSIDL_PROGRAM_FILES, _FILESX86 (the choice of ss_env.c, S-programfiles) */
    case 0x28u: return SS_VIRTUAL_USER_PROFILE_DIR;                         /* CSIDL_PROFILE */
    case 0x2bu: case 0x2cu: return "C:\\Program Files\\Common Files";        /* CSIDL_PROGRAM_FILES_COMMON, _COMMONX86 */
    case 0x2eu: return "C:\\Users\\Public\\Documents";                        /* CSIDL_COMMON_DOCUMENTS */
    default: return NULL;
    }
}
