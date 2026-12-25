#include <stdint.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_imports.h"
#include "ss_modules.h"
#include "ss_realmod.h"
#include "ss_env.h"
#include "ss_thread.h"

/* Virtual module table (decision 0015). The handle of entry i is SS_MODULE_HANDLE_BASE +
 * SS_MODULE_HANDLE_STEP * (i + 1), so the order below fixes the handles: append new names at the
 * end and never reorder. Names are lower-case. The first 24 are the DLLs of the PE import table
 * of FLEngine_x64.dll (lift/out-imports/imports.txt, "normal" slots); the test
 * every_pe_import_dll_is_a_module checks that list against the DLL. ntdll.dll is added because a
 * Windows process always has it loaded (the task names it); it is the only name not in the PE import
 * table. Modules that the PE only delay-loads (dwmapi, imm32, ...) are not in the table. */
static const char *const ss_modules[] = {
    "advapi32.dll",
    "api-ms-win-crt-string-l1-1-0.dll",
    "comctl32.dll",
    "comdlg32.dll",
    "crypt32.dll",
    "dsound.dll",
    "gdi32.dll",
    "imagehlp.dll",
    "kernel32.dll",
    "mpr.dll",
    "msacm32.dll",
    "oleacc.dll",
    "ole32.dll",
    "oleaut32.dll",
    "opengl32.dll",
    "shell32.dll",
    "shfolder.dll",
    "shlwapi.dll",
    "user32.dll",
    "version.dll",
    "wininet.dll",
    "winmm.dll",
    "winspool.drv",
    "wintrust.dll",
    "ntdll.dll",
    "msctf.dll", /* N = 26, decision 0055: Windows 10 always has it (decision 0014), so it is a module, not a lacking name */
    /* N = 27..30, decision 0081 (option (a), provisional): the API set names that dsp_ippv2_x64.dll passes to LoadLibraryExW. They are
     * modules (the load succeeds) but no response-table row has them in its dll column, so GetProcAddress on them gives NULL and 127;
     * they are not in ss_load_absent[] (no claim that the environment lacks them). */
    "api-ms-win-core-synch-l1-2-0.dll",
    "api-ms-win-core-fibers-l1-1-1.dll",
    "api-ms-win-core-localization-l1-2-1.dll",
    "api-ms-win-appmodel-runtime-l1-1-2.dll",
    /* N = 31, 32, decision 0088 (option (a), provisional): avrt.dll and powrprof.dll, which unit 145 of FLEngine passes to LoadLibraryW. Same shape as
     * N = 27..30: the load succeeds, no response-table row has them in its dll column (GetProcAddress gives NULL and 127), and they are not in
     * ss_load_absent[]. This is not what a real Windows 10 does (there the functions exist); it lets the guest take its "no such function" path. */
    "avrt.dll",
    "powrprof.dll",
    /* N = 33, 34, decision 0096 (provisional): the deferred modules. blend2d.dll and quickfontcache_x64.dll are installed with the product
     * (decision 0073) and are to be lifted into real modules (decision 0086, another lane), but are not lifted yet. Until then the load
     * succeeds (DllMain is not run, no image is made, the reference count is that of any virtual module), GetProcAddress gives a pseudo-VA
     * for each export name (response-table rows under these dll names), and calling that pseudo-VA stops by name (ss_imp_deferred_* below).
     * A real module registered under the same name wins everywhere (ss_realmod.c; see SS_DEFERRED_FIRST). */
    "blend2d.dll",
    "quickfontcache_x64.dll",
    /* N = 35, decision 0099 (provisional): shcore.dll. The guest delay-loads shcore!GetProcessDpiAwareness (unit 245); with shcore.dll absent the
     * delay-load helper got NULL from LoadLibraryA and raised 0xc06d007e (VcppException ERROR_MOD_NOT_FOUND). Windows 10 has the DLL (decision 0014),
     * so it is a module; the one function the guest asks for has a response row under it (ss_proc.c). Same shape as N = 31, 32. It follows the
     * deferred modules (N = 33, 34: decision 0096), which were first; the order is only the order of arrival (decision 0015: append only). */
    "shcore.dll",
    /* N = 36, decision 0118 wall 7 (provisional): rpcrt4.dll. The guest's CreateFruityInstance helper f_11b2450 delay-loads rpcrt4!UuidCreate; with rpcrt4.dll
     * absent (ss_load_absent[], decisions 0015/0029) the delay-load helper got NULL from LoadLibraryA and raised 0xc06d007e. Windows 10 has the DLL
     * (decision 0014), so it is a module; the one function the guest asks for has a response row under it (ss_proc.c). Same shape as shcore.dll (N = 35,
     * decision 0099); appended after it (decision 0015: append only). */
    "rpcrt4.dll",
    /* N = 37, decision 0119 wall 11 (provisional): wtsapi32.dll. The guest's TApplication window creation (f_867e10) delay-loads wtsapi32!WTSRegisterSessionNotification
     * when the Windows major version is above 5; with wtsapi32.dll absent (ss_load_absent[], decisions 0015/0029) the delay-load helper got NULL from LoadLibraryA and
     * raised 0xc06d007e. Windows 10 has the DLL (decision 0014), so it is a module; the one function the guest asks for has a response row under it (ss_win.c).
     * Same shape as rpcrt4.dll (N = 36, decision 0118) and shcore.dll (N = 35, decision 0099); appended after them (decision 0015: append only). */
    "wtsapi32.dll",
    /* N = 38, decision 0119 wall 12 (provisional): uxtheme.dll. The guest's TApplication window creation (f_867e10) delay-loads uxtheme!BufferedPaintInit when the
     * Windows major version is above 6 or is 6 and the minor version is 0 or more; with uxtheme.dll absent (ss_load_absent[], decisions 0015/0029) the delay-load helper
     * got NULL from LoadLibraryA and raised 0xc06d007e. Windows 10 has the DLL (decision 0014), so it is a module; the one function the guest asks for has a response
     * row under it (ss_win.c). The other four delay-loaded names of uxtheme (BeginBufferedPaint, EndBufferedPaint, BufferedPaintUnInit, BufferedPaintSetAlpha) have no
     * row: a call reaches the delay-load failure for a missing procedure (0xc06d007f), as the shcore!GetDpiForMonitor of decision 0099 does. Appended after wtsapi32.dll
     * (decision 0015: append only). */
    "uxtheme.dll",
    /* N = 39, decision 0122 (provisional): dwmapi.dll. QuickFontCache's TTimerThread calls dwmapi!DwmFlush on every cycle through a delay-load (the helper reaches it with LoadLibraryA("DWMAPI.DLL") and
     * GetProcAddress); with dwmapi.dll absent (ss_load_absent[], decisions 0015/0029) the delay-load helper got NULL and raised 0xc06d007e. Windows 10 has the DLL (decision 0014), so it is a module;
     * the one function the thread asks for has a response row under it (ss_thread.c: DwmFlush waits for the next 60 Hz boundary of the virtual clock and returns S_OK). QuickFontCache's own
     * GetProcAddress("DwmIsCompositionEnabled") and ("DwmGetCompositionTimingInfo") find no row, so they get NULL and 127 (as before: its code then takes the EnumDisplaySettingsW branch). Appended
     * after uxtheme.dll (decision 0015: append only). */
    "dwmapi.dll",
    /* N = 40, decision 0238 (load2, provisional): kernelbase.dll. Every Windows 10 process has it loaded (kernel32.dll is a thin layer over it), and the API set schema maps most of the core contracts (api-ms-win-core-string-l1-1-0 ...) to it, so a
     * LoadLibrary / GetModuleHandle of such a contract name gives its handle (ss_apiset_resolve). Same shape as N = 31, 32: the load succeeds, no response-table row has "kernelbase.dll" in its dll column, so GetProcAddress on it gives NULL and 127
     * (S-load2-host-exports). Appended after dwmapi.dll (decision 0015: append only). */
    "kernelbase.dll",
    /* N = 41, decision 0238: combase.dll. Windows 10 loads it into every process that uses COM (ole32.dll, which FLEngine imports, forwards to it), and the schema maps api-ms-win-core-winrt-l1-1 (which the CRT of oggio_x64.dll and Elastique_x64.dll asks
     * for with LoadLibraryExW to find RoInitialize / RoUninitialize) to it. Same shape as kernelbase.dll: the load succeeds, no response-table row has "combase.dll" in its dll column, so GetProcAddress on it gives NULL and 127 (S-load2-host-exports).
     * Appended after kernelbase.dll (decision 0015: append only). */
    "combase.dll",
    /* N = 42, Issue #1355 (provisional): webview2loader.dll, the WebView2 loader of the Browser panel (a TEdgeBrowser of FLEngine loads it with LoadLibraryW). Its four exports are
     * rows of the response table (ss_imports.c's TABLE) answered by ss_webview2.c, which models the COM interfaces behind them and writes what the guest hands to them. Appended after
     * combase.dll (decision 0015: append only). It was the one name of ss_load_absent[] (decision 0126 wall 86); that name is withdrawn from the list. */
    "webview2loader.dll",
    /* N = 43, Issue #1370 (provisional): imm32.dll. FLEngine delay-loads seven IME functions (rows of ss_imports.c's TABLE, ss_win.c). An earlier run (run 45452762437)
     * took LoadLibraryW 126 for it and then ExitProcess; not seen again on main 7fc24d8f, so the cause is not confirmed. Windows has the DLL (decision 0014), so it is a
     * module, and its seven functions answer as a Windows with no IME does. Appended after webview2loader.dll (decision 0015: append only). */
    "imm32.dll",
    /* N = 44: windowscodecs.dll (WIC COM factory + WICConvertBitmapSource, runtime/ss_wic.c + ss-rt-rust/src/img.rs). Appended last (decision 0015). */
    "windowscodecs.dll",
    /* N = 45: ilvideo_x64.dll (ILVideo_LoadBitmap image decode helper for Theme thumbnails and TDIB fallback, runtime/ss_wic.c). */
    "ilvideo_x64.dll",
    /* N = 46, Issue #1820: msimg32.dll, the DLL of AlphaBlend (runtime/ss_gdi.c). FLEngine delay-loads msimg32!AlphaBlend; with msimg32.dll absent (ss_load_absent[], decisions 0015/0029)
     * the delay-load helper got NULL and raised 0xc06d007e (Wave Candy). Windows 10 has the DLL (decision 0014), so it is a module; its one export has a response row under it.
     * Appended last (decision 0015). */
    "msimg32.dll",
    /* N = 47, Issue #2060: d3d8.dll, which the main DLL of Fruity LSD (#2045) loads with LoadLibraryW at start. FLEngine's run stopped by name at that call
     * ("not a virtual module", the roster of decision 0233). Windows has the DLL (decision 0014), so it is a module, and the load succeeds. No response-table row has
     * d3d8.dll in its dll column, so GetProcAddress gives NULL and 127 for every name, as for the names of msimg32.dll with no row. Appended last (decision 0015). */
    "d3d8.dll",
};
#define SS_MODULE_N (sizeof ss_modules / sizeof ss_modules[0])
/* The deferred modules (decision 0096) are the SS_DEFERRED_N entries from index SS_DEFERRED_FIRST (blend2d.dll, quickfontcache_x64.dll).
 * Names appended after them later (decision 0015: append only) leave the range as it is. */
#define SS_DEFERRED_FIRST 32u
#define SS_DEFERRED_N     2u
_Static_assert(sizeof ss_modules / sizeof ss_modules[0] >= SS_DEFERRED_FIRST + SS_DEFERRED_N, "ss_modules[]: the deferred modules (decision 0096) are missing");

uint64_t ss_module_count(void) { return SS_MODULE_N; }

/* Decision 0238 (load2, PROVISIONAL): the API set schema of this environment. Learn "Windows API sets": "an API set name identifies a contract, not a file. At run time the loader resolves that contract through the API set schema on the current device, and
 * routes the reference to the DLL that hosts the implementation"; "The loader recognizes a name that begins with api- or ext- and routes it to the API set runtime ... the .dll suffix isn't part of the contract name being resolved"; "The operation succeeds when the
 * schema on the current device maps that contract to a usable host; there isn't necessarily an actual file with that name anywhere on the PC. If the contract isn't mapped on the current device, a direct LoadLibrary fails." The pages give no table of
 * contracts and hosts: the rows are Wine 10.0's dlls/apisetschema/apisetschema.spec (UNOFFICIAL; 511 contracts, three of them without a host), written by docs/investigations/load2/tools/mk-apiset.py. The lookup follows Wine 10.0 ntdll/loader.c get_apiset_entry
 * (UNOFFICIAL): the name must be longer than four characters and begin with "api-" or "ext-" (without case); the part before the last '-' that precedes the first '.' is the key, so l1-1-0 and l1-1-3 are the same entry. */
static const struct { const char *key; const char *host; } ss_apiset_schema[] = {
#include "ss_apiset_schema.inc"
};
#define SS_APISET_N (sizeof ss_apiset_schema / sizeof ss_apiset_schema[0])

int ss_apiset_resolve(const char *name, const char **host)
{
    char key[264];   /* a module name is at most 256 characters + the extension (SS_MODNAME_MAX below, ss_load.c LOAD_NAME_MAX) */
    size_t len = strlen(name), i, hl = 0, lo = 0, hi = SS_APISET_N;

    *host = NULL;
    if (len <= 4 || (strncmp(name, "api-", 4) != 0 && strncmp(name, "ext-", 4) != 0)) return SS_APISET_NOT_A_CONTRACT;
    for (i = 0; i < len; i++) {
        if (name[i] == '.') break;
        if (name[i] == '-') hl = i;
    }
    if (hl == 0 || hl >= sizeof key) return SS_APISET_UNKNOWN;
    memcpy(key, name, hl);
    key[hl] = 0;
    while (lo < hi) {
        size_t mid = lo + (hi - lo) / 2;
        int c = strcmp(key, ss_apiset_schema[mid].key);
        if (c == 0) {
            if (ss_apiset_schema[mid].host[0] == 0) return SS_APISET_NO_HOST;
            *host = ss_apiset_schema[mid].host;
            return SS_APISET_HOST;
        }
        if (c < 0) hi = mid;
        else lo = mid + 1;
    }
    return SS_APISET_UNKNOWN;
}

int ss_module_is_deferred(uint64_t index) { return index >= SS_DEFERRED_FIRST && index < SS_DEFERRED_FIRST + SS_DEFERRED_N; }

const char *ss_module_name(uint64_t index) { return index < SS_MODULE_N ? ss_modules[index] : NULL; }

uint64_t ss_module_handle(uint64_t index)
{
    return SS_MODULE_HANDLE_BASE + SS_MODULE_HANDLE_STEP * (index + 1);
}

/* kernel32!GetModuleHandleW: HMODULE GetModuleHandleW(LPCWSTR lpModuleName). lpModuleName in rcx
 * (R[1]). MSDN (GetModuleHandleW, Parameters and Return value):
 *  - NULL: the handle of the file used to create the calling process. Here SS_EXE_HANDLE.
 *  - The name is compared without case. ASCII letters are folded; a name with any character above
 *    0x7F cannot equal a table name and is treated as not found (assumption: Windows' own folding
 *    of non-ASCII letters is not modelled).
 *  - A name without an extension gets ".dll" appended. A trailing '.' means "no extension": it is
 *    removed and nothing is appended. The page does not say what an empty string does; the rule
 *    above gives ".dll", which is not a module, so it fails with ERROR_MOD_NOT_FOUND (inference).
 *  - The name does not have to include a path. A name with a path (a '\\', '/' or ':') would be
 *    compared with the full paths of the loaded modules; the virtual modules have none, so the run
 *    stops (fail-closed) instead of guessing.
 *  - Success returns the handle and does not change the reference count (nothing is counted
 *    here). Failure returns NULL. The page names no error code; ERROR_MOD_NOT_FOUND (126) is the
 *    PM's decision (0015). A name longer than SS_MODNAME_MAX characters is not defined by the page
 *    and stops the run. Success does not touch the last error (the page does not say it does). */
#define SS_MODNAME_MAX 256u

/* The one body of GetModuleHandleW and GetModuleHandleA (decision 0091). wide != 0: lpModuleName is UTF-16 and a unit above 0x7F
 * never equals a table name. wide == 0: lpModuleName is ANSI and a byte above 0x7F stops the run (the page does not say how the
 * ANSI code page maps or folds it; decision 0091). Everything else, the messages included, is the same for both. */
static void get_module_handle(const char *api, int wide)
{
    uint64_t p = R[1];
    char name[SS_MODNAME_MAX + 8];
    size_t n = 0;
    int has_dot = 0;
    uint64_t i;

    if (p == 0) {
        /* Issue #1499 (Phase B): on the thread of a program started by ShellExecute, the file that made the process is the program's image */
        uint64_t prog = SS_REALMOD_PRESENT() ? ss_realmod_running_base() : 0;
        R[0] = prog != 0 ? prog : SS_EXE_HANDLE;
        return;
    }
    for (;;) {
        uint16_t c = wide ? (uint16_t)ss_ld(p + 2u * n, 2) : (uint16_t)(uint8_t)ss_ld(p + n, 1);
        if (c == 0) break;
        if (c == '\\' || c == '/' || c == ':') {
            fprintf(stderr, "fle: %s with a path is not supported (virtual modules have no path)\n", api);
            ss_fatal_stop(api);
        }
        if (n >= SS_MODNAME_MAX) {
            fprintf(stderr, "fle: %s name longer than %u characters is not supported\n", api, SS_MODNAME_MAX);
            ss_fatal_stop(api);
        }
        if (c > 0x7f) {
            if (!wide) {
                fprintf(stderr, "fle: %s with a byte above 0x7F (%#x) is not supported (the page does not define the ANSI code page folding; decision 0091)\n", api, (unsigned)c);
                ss_fatal_stop(api);
            }
            name[n] = 1;
        } else {
            name[n] = (c >= 'A' && c <= 'Z') ? (char)(c - 'A' + 'a') : (char)c;
            if (c == '.') has_dot = 1;
        }
        n++;
    }
    if (n > 0 && name[n - 1] == '.') {
        n--;
    } else if (!has_dot) {
        memcpy(name + n, ".dll", 4);
        n += 4;
    }
    name[n] = 0;

    for (i = 0; i < SS_MODULE_N; i++) {
        if (strcmp(name, ss_modules[i]) == 0) {
            /* a real module registered under a deferred module's name wins (decision 0096): answer as a real module below */
            if (ss_module_is_deferred(i) && SS_REALMOD_PRESENT() && ss_realmod_find(name) >= 0) break;
            R[0] = ss_module_handle(i);
            return;
        }
    }
    if (SS_REALMOD_PRESENT()) {   /* a real module (decision 0082): its base once loaded, else not found */
        int rm = ss_realmod_find(name);
        if (rm >= 0) {
            R[0] = ss_realmod_module_handle(api, rm);
            if (R[0] != 0) return;
        }
    }
    {   /* Decision 0238 (PROVISIONAL): an API set contract name that is not a module of the table is the loader's redirection to the host DLL: the handle of the host when the host is a loaded (virtual) module of this environment.
         * Learn "API set loader operation": "The loader performs a run-time redirection from that contract name to the host binary that contains the implementation"; the GetModuleHandle page names no case for a contract name, so the
         * redirection is read from Wine 10.0 (UNOFFICIAL: ntdll/loader.c LdrGetDllHandleEx -> find_dll_file -> find_apiset_dll gives the host's path, and the loaded module of that path is the answer). A contract whose host is not a loaded module of this
         * environment (or that the schema lacks or maps to no host) is "not loaded": NULL and 126, as for any other name that is not a module here. */
        const char *host;
        if (ss_apiset_resolve(name, &host) == SS_APISET_HOST) {
            for (i = 0; i < SS_MODULE_N; i++) {
                if (strcmp(host, ss_modules[i]) == 0) {
                    R[0] = ss_module_handle(i);
                    return;
                }
            }
        }
    }
    ss_set_last_error(SS_ERROR_MOD_NOT_FOUND);
    R[0] = 0;
}

void ss_imp_GetModuleHandleW(void) { get_module_handle("GetModuleHandleW", 1); }

/* kernel32!GetModuleHandleA: HMODULE GetModuleHandleA(LPCSTR lpModuleName), decision 0091. MSDN (GetModuleHandleA) has one page for both
 * spellings and does not say that the rules differ, so the module table, the handles, the name rules, NULL, the failure (NULL and 126, the
 * PM's decision 0015), the real modules (decision 0082, including "not loaded" during the module's own DllMain) and the stops are those of
 * GetModuleHandleW above. The one difference is the ANSI byte: a byte above 0x7F is a stop here (the page does not define the code page
 * mapping or the case folding of it). The ASCII bytes of the name widen to the same units. */
void ss_imp_GetModuleHandleA(void) { get_module_handle("GetModuleHandleA", 0); }

/* kernel32!GetModuleHandleExW stops by name (decision 0078). The page's flags (FROM_ADDRESS, PIN, UNCHANGED_REFCOUNT) change the reference
 * count and the lookup by address, which the virtual module table does not model. The lifted dsp_ippv2_x64.dll calls it only from its
 * process-exit helper, to find "CorExitProcess" in mscoree.dll, and the page gives no answer for a module that is not loaded
 * beyond "the function fails" (no code). */
void ss_imp_GetModuleHandleExW(void)
{
    fprintf(stderr, "fle: GetModuleHandleExW: not answered (reached only by the exit helper of the lifted DLL; decision 0078)\n");
    ss_fatal_stop("GetModuleHandleExW");
}

/* Decision 0096 (provisional): the export functions of the deferred modules. GetProcAddress hands out the pseudo-VA of a response-table row
 * (src/imports_table.rs) and ss_dispatch of that pseudo-VA ends here: the module is installed but its code is not lifted yet, so there
 * is nothing to run and no value is made up. The stop names the module and the export and shows the four register arguments (rcx, rdx,
 * r8, r9 = R[1], R[2], R[8], R[9]) of the call. <module> is the name in ss_modules[] (lower case, with the extension). */
static void deferred_stop(const char *mod, const char *name) __attribute__((noreturn));
static void deferred_stop(const char *mod, const char *name)
{
    fprintf(stderr,
            "fle: %s!%s: the module is installed but not lifted yet (deferred, decision 0096; decision 0086 lifts it later) "
            "RCX=0x%llx RDX=0x%llx R8=0x%llx R9=0x%llx\n",
            mod, name, (unsigned long long)R[1], (unsigned long long)R[2], (unsigned long long)R[8], (unsigned long long)R[9]);
    ss_fatal_stop("deferred_stop");
}

#define SS_DEFERRED_STOP(fn, mod, name) void fn(void) { deferred_stop(mod, name); }
/* Blend2D.dll: the one export (Blend2D investigation 4.1; the PE export directory has nothing else). */
SS_DEFERRED_STOP(ss_imp_deferred_blend2d_AggCreateInstance, "blend2d.dll", "AggCreateInstance")
/* QuickFontCache_x64.dll: all ten exports, in the order of the export directory's ordinals (1..10). Eight are the names FLEngine passes to
 * GetProcAddress (QFC investigation 5.1); __dbk_fcall_wrapper and dbkFCallWrapperAddr are exports that FLEngine also has itself and does
 * not look up here. dbkFCallWrapperAddr is a variable in .bss, not code: it has a row like the others (decision 0096 lists every export). */
SS_DEFERRED_STOP(ss_imp_deferred_qfc_dbkFCallWrapperAddr, "quickfontcache_x64.dll", "dbkFCallWrapperAddr")
SS_DEFERRED_STOP(ss_imp_deferred_qfc___dbk_fcall_wrapper, "quickfontcache_x64.dll", "__dbk_fcall_wrapper")
SS_DEFERRED_STOP(ss_imp_deferred_qfc_InitSharedPython, "quickfontcache_x64.dll", "InitSharedPython")
SS_DEFERRED_STOP(ss_imp_deferred_qfc_CreateVST3Instance, "quickfontcache_x64.dll", "CreateVST3Instance")
SS_DEFERRED_STOP(ss_imp_deferred_qfc_LoadSharedElastiqueDll, "quickfontcache_x64.dll", "LoadSharedElastiqueDll")
SS_DEFERRED_STOP(ss_imp_deferred_qfc_AcquireSharedAnimTimer, "quickfontcache_x64.dll", "AcquireSharedAnimTimer")
SS_DEFERRED_STOP(ss_imp_deferred_qfc_AcquireSharedThreadBank, "quickfontcache_x64.dll", "AcquireSharedThreadBank")
SS_DEFERRED_STOP(ss_imp_deferred_qfc_FontCache_GetStats, "quickfontcache_x64.dll", "FontCache_GetStats")
SS_DEFERRED_STOP(ss_imp_deferred_qfc_FontCache_CleanUp, "quickfontcache_x64.dll", "FontCache_CleanUp")
SS_DEFERRED_STOP(ss_imp_deferred_qfc_FontCache_AcquireFont, "quickfontcache_x64.dll", "FontCache_AcquireFont")

/* The generator emits these when the closure reaches GetProcAddress (src/imports_table.rs).
 * Weak so that a link without them still resolves: every lookup then finds nothing. */
extern const ss_resp_entry ss_resp_table[] __attribute__((weak));
extern const uint64_t ss_resp_count __attribute__((weak));

/* kernel32!GetProcAddress: FARPROC GetProcAddress(HMODULE hModule, LPCSTR lpProcName). hModule in
 * rcx (R[1]), lpProcName in rdx (R[2], ANSI; f_4099c0 passes "GetLogicalProcessorInformation").
 * MSDN (GetProcAddress, Parameters, Return value and Remarks):
 *  - The name is compared with exact spelling and case (Remarks).
 *  - A value whose bits above the low 16 are zero is an ordinal, not a name. The page says "the
 *    high-order word must be zero"; reading that as the whole pointer above bit 15 is the usual
 *    IS_INTRESOURCE convention and is an inference for 64-bit. Ordinals are not implemented: the
 *    virtual modules have no export ordinals, so the run stops. NULL is such a value and stops too.
 *  - Success returns the address; failure returns NULL. A procedure the response table does not
 *    have is reported as missing (NULL, ERROR_PROC_NOT_FOUND 127): the runtime does not claim an
 *    API exists that it cannot answer (decision 0015). The page names no error code; the code is
 *    the PM's decision and equals the System Error Codes page.
 *  - hModule must be a handle from GetModuleHandleW. A value that is not one, and the handle of
 *    the lifted DLL itself (its exports are not modelled), are not defined by the page and stop
 *    the run. Success does not touch the last error. */
#define SS_PROCNAME_MAX 256u

/* Export ordinals of the virtual modules (decision 0099, provisional). Learn has no ordinal tables, so a virtual module has none unless a row is
 * listed here, and an ordinal that is not listed stops the run (the runtime does not say that an export exists or does not exist). The 9 rows are
 * the ordinals that the guest passes to GetProcAddress(shell32.dll, ordinal) in unit 238; the names are those of Wine's shell32.spec (UNOFFICIAL,
 * not Learn; not checked against a real Windows 10 shell32.dll). An ordinal found here is looked up by its name in the response table, so it
 * answers exactly what a lookup by that name answers. */
static const struct { const char *mod; uint16_t ord; const char *name; } ss_ordinals[] = {
    { "shell32.dll", 16, "ILFindLastID" },
    { "shell32.dll", 17, "ILRemoveLastID" },
    { "shell32.dll", 18, "ILClone" },
    { "shell32.dll", 19, "ILCloneFirst" },
    { "shell32.dll", 21, "ILIsEqual" },
    { "shell32.dll", 25, "ILCombine" },
    { "shell32.dll", 152, "ILGetSize" },
    { "shell32.dll", 153, "ILGetNext" },
    { "shell32.dll", 155, "ILFree" },
};
#define SS_ORDINAL_N (sizeof ss_ordinals / sizeof ss_ordinals[0])

/* shell32 PIDL (ITEMIDLIST) functions fetched by ordinal: answered by ss_ole.c through weak hooks so
 * TPIDLClipboardFormat ("Shell IDList Array") works for Picker pattern/clip OLE drag-and-drop; builds
 * without ss_ole.c keep the named-stop fallback (decision 0099 / decision 0126). */
static void shell32_pidl_stop(const char *api) __attribute__((noreturn));
static void shell32_pidl_stop(const char *api)
{
    fprintf(stderr, "fle: shell32!%s: not answered: a shell PIDL (ITEMIDLIST) function, and the runtime has no shell namespace or ITEMIDLIST model (decision 0099)\n", api);
    ss_fatal_stop(api);
}
uint64_t ss_ole_il_find_last(const char *api, uint64_t pidl) __attribute__((weak));
uint64_t ss_ole_il_remove_last(const char *api, uint64_t pidl) __attribute__((weak));
uint64_t ss_ole_il_clone(const char *api, uint64_t pidl) __attribute__((weak));
uint64_t ss_ole_il_clone_first(const char *api, uint64_t pidl) __attribute__((weak));
uint64_t ss_ole_il_is_equal(const char *api, uint64_t p1, uint64_t p2) __attribute__((weak));
uint64_t ss_ole_il_combine(const char *api, uint64_t p1, uint64_t p2) __attribute__((weak));
uint64_t ss_ole_il_get_size(const char *api, uint64_t pidl) __attribute__((weak));
uint64_t ss_ole_il_get_next(const char *api, uint64_t pidl) __attribute__((weak));
void ss_ole_il_free(const char *api, uint64_t pidl) __attribute__((weak));

#define SS_PIDL_HOOK1(n, fn) void ss_imp_##n(void) { if ((fn) == NULL) shell32_pidl_stop(#n); R[0] = (fn)(#n, R[1]); }
#define SS_PIDL_HOOK2(n, fn) void ss_imp_##n(void) { if ((fn) == NULL) shell32_pidl_stop(#n); R[0] = (fn)(#n, R[1], R[2]); }
SS_PIDL_HOOK1(ILFindLastID, ss_ole_il_find_last)
SS_PIDL_HOOK1(ILRemoveLastID, ss_ole_il_remove_last)
SS_PIDL_HOOK1(ILClone, ss_ole_il_clone)
SS_PIDL_HOOK1(ILCloneFirst, ss_ole_il_clone_first)
SS_PIDL_HOOK2(ILIsEqual, ss_ole_il_is_equal)
SS_PIDL_HOOK2(ILCombine, ss_ole_il_combine)
SS_PIDL_HOOK1(ILGetSize, ss_ole_il_get_size)
SS_PIDL_HOOK1(ILGetNext, ss_ole_il_get_next)
void ss_imp_ILFree(void)
{
    if (ss_ole_il_free == NULL) shell32_pidl_stop("ILFree");
    ss_ole_il_free("ILFree", R[1]);
}

/* Runtime-answered GetProcAddress exports that do not require regenerating ss_resp_table
 * (pseudo-VA range SS_RT_PROC_BASE = 0x7FF960000000, step 0x10; dispatched via ss_win_try_thunk). */
#define SS_RT_PROC_BASE UINT64_C(0x7FF960000000)
#define SS_RT_PROC_STEP UINT64_C(0x10)
extern void ss_imp_NormalizeString(void) __attribute__((weak));
extern void ss_imp_ILVideo_LoadBitmap(void) __attribute__((weak));
extern void ss_imp_GlobalMemoryStatusEx(void) __attribute__((weak));
extern void ss_imp_OleLoadPicture(void) __attribute__((weak));
extern void ss_imp_GetFileInformationByHandleEx(void) __attribute__((weak));

enum {
    RT_PROC_NORMALIZE_STRING = 0,
    RT_PROC_CAPTURE_STACK = 1,
    RT_PROC_ILVIDEO_LOAD_BITMAP = 2,
    RT_PROC_GLOBAL_MEMORY_STATUS_EX = 3,
    RT_PROC_RET_TRUE = 4,
    RT_PROC_RET_ZERO = 5,
    RT_PROC_RET_E_NOTIMPL = 6,
    RT_PROC_DPI_CONTEXT = 7,
    RT_PROC_FINAL_PATH = 8,
    RT_PROC_OLE_LOAD_PICTURE = 9,
    RT_PROC_GET_FILE_INFO_EX = 10
};

static void ss_rt_RtlCaptureStackBackTrace(void)
{
    /* USHORT RtlCaptureStackBackTrace(ULONG FramesToSkip rcx, ULONG FramesToCapture rdx, PVOID *BackTrace r8, PULONG BackTraceHash r9). */
    if (R[9] != 0) ss_st(R[9], 4, 0);
    R[0] = 0;
}

static uint64_t ss_rt_proc_lookup(const char *mod, const char *name)
{
    if (ss_imp_NormalizeString != NULL && strcmp(name, "NormalizeString") == 0 &&
        (strcmp(mod, "kernel32.dll") == 0 || strcmp(mod, "kernelbase.dll") == 0))
        return SS_RT_PROC_BASE + (uint64_t)RT_PROC_NORMALIZE_STRING * SS_RT_PROC_STEP;
    if (strcmp(name, "RtlCaptureStackBackTrace") == 0 &&
        (strcmp(mod, "kernel32.dll") == 0 || strcmp(mod, "kernelbase.dll") == 0 || strcmp(mod, "ntdll.dll") == 0))
        return SS_RT_PROC_BASE + (uint64_t)RT_PROC_CAPTURE_STACK * SS_RT_PROC_STEP;
    if (strcmp(mod, "ilvideo_x64.dll") == 0) {
        if (ss_thread_defer_slice) ss_thread_defer_slice();
        if (ss_imp_ILVideo_LoadBitmap != NULL && strcmp(name, "ILVideo_LoadBitmap") == 0)
            return SS_RT_PROC_BASE + (uint64_t)RT_PROC_ILVIDEO_LOAD_BITMAP * SS_RT_PROC_STEP;
        /* FLEngine's LoadILVideoLibrary (0x66d230) caches the non-NULL HMODULE before checking
         * GetProcAddress, so on a second call it returns true even if video exports were NULL,
         * crashing 0xa6135a on indirect call to 0 (e.g. DEDZII - NIGHT TERROR.flp). Return clean
         * non-zero error codes for openFile/encoderOpenFile and zero/no-op for the other exports. */
        if (strcmp(name, "ILVideo_openFile") == 0 || strcmp(name, "ILVideo_encoderOpenFile") == 0)
            return SS_RT_PROC_BASE + (uint64_t)RT_PROC_RET_TRUE * SS_RT_PROC_STEP;
        if (strcmp(name, "ILVideo_createDecoder") == 0 || strcmp(name, "ILVideo_destroyDecoder") == 0 ||
            strcmp(name, "ILVideo_closeFile") == 0 || strcmp(name, "ILVideo_startDecoder") == 0 ||
            strcmp(name, "ILVideo_stopDecoder") == 0 || strcmp(name, "ILVideo_setPlaybackPosition") == 0 ||
            strcmp(name, "ILVideo_getPlaybackPosition") == 0 || strcmp(name, "ILVideo_isDecoderRunning") == 0 ||
            strcmp(name, "ILVideo_getDLLVersion") == 0 || strcmp(name, "ILVideo_getSMPTETimecode") == 0 ||
            strcmp(name, "ILVideo_isSeeking") == 0 || strcmp(name, "ILVideo_SetOptimalResolution") == 0 ||
            strcmp(name, "ILVideo_hasReachedEnd") == 0 || strcmp(name, "ILVideo_createEncoder") == 0 ||
            strcmp(name, "ILVideo_destroyEncoder") == 0 || strcmp(name, "ILVideo_encoderCloseFile") == 0 ||
            strcmp(name, "ILVideo_SaveBitmap") == 0 || strcmp(name, "ILVIdeo_GetCameraNames") == 0 ||
            strcmp(name, "ILVideo_GetAudioDuration") == 0)
            return SS_RT_PROC_BASE + (uint64_t)RT_PROC_RET_ZERO * SS_RT_PROC_STEP;
    }
    if (ss_imp_GlobalMemoryStatusEx != NULL && strcmp(name, "GlobalMemoryStatusEx") == 0 &&
        (strcmp(mod, "kernel32.dll") == 0 || strcmp(mod, "kernelbase.dll") == 0))
        return SS_RT_PROC_BASE + (uint64_t)RT_PROC_GLOBAL_MEMORY_STATUS_EX * SS_RT_PROC_STEP;
    if (strcmp(mod, "wtsapi32.dll") == 0 && strcmp(name, "WTSUnRegisterSessionNotification") == 0)
        return SS_RT_PROC_BASE + (uint64_t)RT_PROC_RET_TRUE * SS_RT_PROC_STEP;
    if (strcmp(mod, "uxtheme.dll") == 0 &&
        (strcmp(name, "BufferedPaintUnInit") == 0 || strcmp(name, "BeginBufferedPaint") == 0 ||
         strcmp(name, "EndBufferedPaint") == 0 || strcmp(name, "BufferedPaintSetAlpha") == 0))
        return SS_RT_PROC_BASE + (uint64_t)RT_PROC_RET_ZERO * SS_RT_PROC_STEP;
    if (strcmp(mod, "kernel32.dll") == 0 && strcmp(name, "GetFinalPathNameByHandleW") == 0)
        return SS_RT_PROC_BASE + (uint64_t)RT_PROC_FINAL_PATH * SS_RT_PROC_STEP;
    if (strcmp(mod, "user32.dll") == 0) {
        if (strcmp(name, "IsProcessDPIAware") == 0)
            return SS_RT_PROC_BASE + (uint64_t)RT_PROC_RET_TRUE * SS_RT_PROC_STEP;
        if (strcmp(name, "SetThreadDpiAwarenessContext") == 0)
            return SS_RT_PROC_BASE + (uint64_t)RT_PROC_DPI_CONTEXT * SS_RT_PROC_STEP;
        /* IsTouchWindow (Windows 7 and later): no window is touch-registered here (RegisterTouchWindow fails), so it answers FALSE. */
        if (strcmp(name, "SetThreadDpiHostingBehavior") == 0 || strcmp(name, "RegisterTouchWindow") == 0 ||
            strcmp(name, "IsTouchWindow") == 0 || strcmp(name, "SetGestureConfig") == 0 || strcmp(name, "GetGestureInfo") == 0 ||
            strcmp(name, "CloseGestureInfoHandle") == 0 || strcmp(name, "RegisterTouchHitTestingWindow") == 0 ||
            strcmp(name, "EvaluateProximityToRect") == 0 || strcmp(name, "PackTouchHitTestingProximityEvaluation") == 0)
            return SS_RT_PROC_BASE + (uint64_t)RT_PROC_RET_ZERO * SS_RT_PROC_STEP;
    }
    if (strcmp(mod, "shell32.dll") == 0 && strcmp(name, "SHOpenFolderAndSelectItems") == 0)
        return SS_RT_PROC_BASE + (uint64_t)RT_PROC_RET_E_NOTIMPL * SS_RT_PROC_STEP;
    if (ss_imp_OleLoadPicture != NULL && strcmp(mod, "oleaut32.dll") == 0 && strcmp(name, "OleLoadPicture") == 0)
        return SS_RT_PROC_BASE + (uint64_t)RT_PROC_OLE_LOAD_PICTURE * SS_RT_PROC_STEP;
    if (ss_imp_GetFileInformationByHandleEx != NULL && strcmp(name, "GetFileInformationByHandleEx") == 0 &&
        (strcmp(mod, "kernel32.dll") == 0 || strcmp(mod, "kernelbase.dll") == 0))
        return SS_RT_PROC_BASE + (uint64_t)RT_PROC_GET_FILE_INFO_EX * SS_RT_PROC_STEP;
    return 0;
}

int ss_modules_try_proc(uint64_t va)
{
    uint64_t slot;
    if (va < SS_RT_PROC_BASE || ((va - SS_RT_PROC_BASE) % SS_RT_PROC_STEP) != 0) return 0;
    slot = (va - SS_RT_PROC_BASE) / SS_RT_PROC_STEP;
    switch (slot) {
    case RT_PROC_NORMALIZE_STRING:
        if (ss_imp_NormalizeString == NULL) return 0;
        ss_imp_NormalizeString();
        return 1;
    case RT_PROC_CAPTURE_STACK:
        ss_rt_RtlCaptureStackBackTrace();
        return 1;
    case RT_PROC_ILVIDEO_LOAD_BITMAP:
        if (ss_imp_ILVideo_LoadBitmap == NULL) return 0;
        ss_imp_ILVideo_LoadBitmap();
        return 1;
    case RT_PROC_GLOBAL_MEMORY_STATUS_EX:
        if (ss_imp_GlobalMemoryStatusEx == NULL) return 0;
        ss_imp_GlobalMemoryStatusEx();
        return 1;
    case RT_PROC_RET_TRUE:
        R[0] = 1;
        return 1;
    case RT_PROC_RET_ZERO:
        R[0] = 0;
        return 1;
    case RT_PROC_RET_E_NOTIMPL:
        R[0] = UINT64_C(0x80004001);
        return 1;
    case RT_PROC_DPI_CONTEXT:
        R[0] = UINT64_C(0xFFFFFFFFFFFFFFFD); /* DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE */
        return 1;
    case RT_PROC_FINAL_PATH:
        ss_set_last_error(1u); /* ERROR_INVALID_FUNCTION */
        R[0] = 0;
        return 1;
    case RT_PROC_OLE_LOAD_PICTURE:
        if (ss_imp_OleLoadPicture == NULL) return 0;
        ss_imp_OleLoadPicture();
        return 1;
    case RT_PROC_GET_FILE_INFO_EX:
        if (ss_imp_GetFileInformationByHandleEx == NULL) return 0;
        ss_imp_GetFileInformationByHandleEx();
        return 1;
    default:
        return 0;
    }
}

static void get_proc_address(void)
{
    uint64_t h = R[1], np = R[2], idx, i, n;
    char name[SS_PROCNAME_MAX + 1];
    const char *mod;
    const char *ord_name = NULL;

    if ((np >> 16) == 0) {
        if (np != 0 && h >= SS_MODULE_HANDLE_BASE + SS_MODULE_HANDLE_STEP &&
            (h - SS_MODULE_HANDLE_BASE) % SS_MODULE_HANDLE_STEP == 0 &&
            (h - SS_MODULE_HANDLE_BASE) / SS_MODULE_HANDLE_STEP <= SS_MODULE_N) {
            const char *m = ss_modules[(h - SS_MODULE_HANDLE_BASE) / SS_MODULE_HANDLE_STEP - 1];
            for (i = 0; i < SS_ORDINAL_N; i++)
                if (ss_ordinals[i].ord == np && strcmp(ss_ordinals[i].mod, m) == 0) ord_name = ss_ordinals[i].name;
            if (ord_name == NULL) {
                fprintf(stderr, "fle: GetProcAddress by ordinal (lpProcName %#llx) is not supported: %s has no export-ordinal row for it (decision 0099)\n",
                        (unsigned long long)np, m);
                ss_fatal_stop("GetProcAddress");
            }
        } else {
            fprintf(stderr, "fle: GetProcAddress by ordinal (lpProcName %#llx) is not supported\n", (unsigned long long)np);
            ss_fatal_stop("GetProcAddress");
        }
    }
    if (h == 0) h = SS_EXE_HANDLE;
    if (h == SS_EXE_HANDLE) {
        /* Decision 0233 (load1, PROVISIONAL): hModule NULL, and the handle of the process image (GetModuleHandleW(NULL), decision 0015: the lifted DLL). The GetProcAddress page names no case for NULL (hModule is "A handle to the DLL
         * module ... The LoadLibrary, LoadLibraryEx, LoadPackagedLibrary, or GetModuleHandle function returns this handle"; "If the function fails, the return value is NULL"). Wine 10.0 reads NULL as the process's own image
         * (UNOFFICIAL: dlls/kernelbase/loader.c get_proc_address line 72: `if (!module) module = NtCurrentTeb()->Peb->ImageBaseAddress;`), and a name that the image's export directory lacks fails with
         * STATUS_PROCEDURE_NOT_FOUND (dlls/ntdll/loader.c LdrGetProcedureAddress lines 2027-2058), which dlls/ntdll/error.h line 487 maps to ERROR_PROC_NOT_FOUND (127, the code this file gives for a name a module lacks). The export
         * directory of the image here is that of FLEngine_x64.dll: three names (read from the PE file, tables/flengine-exports.txt of decision 0233). A name that is not one of them fails (NULL, 127); one that is, or an
         * ordinal, stops as before (this runtime does not hand out the engine's own addresses). The engine reaches the NULL form when LoadLibraryW("Elastique_x64.dll") failed: it does not test the handle (it shows its own
         * "Elastique DLL couldn't be opened" box and goes on). */
        static const char *const own_exports[] = { "CreateFruityInstance", "__dbk_fcall_wrapper", "dbkFCallWrapperAddr" };
        if ((np >> 16) != 0) {
            char nm[32];
            size_t q, e;
            for (q = 0; q < sizeof nm; q++) {
                nm[q] = (char)ss_ld(np + q, 1);
                if (nm[q] == 0) break;
            }
            if (q < sizeof nm) {   /* no export is as long as the longest of the three, 20 characters */
                for (e = 0; e < sizeof own_exports / sizeof own_exports[0]; e++)
                    if (strcmp(nm, own_exports[e]) == 0) break;
                if (e == sizeof own_exports / sizeof own_exports[0]) {
                    ss_set_last_error(SS_ERROR_PROC_NOT_FOUND);
                    R[0] = 0;
                    return;
                }
            } else {
                ss_set_last_error(SS_ERROR_PROC_NOT_FOUND);   /* longer than 31 characters: none of the three */
                R[0] = 0;
                return;
            }
        }
        fprintf(stderr, "fle: GetProcAddress on the lifted DLL itself (hModule %#llx) for one of its own exports or by ordinal is not supported\n", (unsigned long long)h);
        ss_fatal_stop("GetProcAddress");
    }
    if (SS_REALMOD_PRESENT()) {   /* a real module (decision 0082): the export directory of its image, by name */
        int rm = ss_realmod_find_handle(h);
        if (rm >= 0) {
            char rname[SS_PROCNAME_MAX + 1];
            for (n = 0;; n++) {
                if (n >= SS_PROCNAME_MAX) {
                    fprintf(stderr, "fle: GetProcAddress name longer than %u characters is not supported\n", SS_PROCNAME_MAX);
                    ss_fatal_stop("GetProcAddress");
                }
                rname[n] = (char)ss_ld(np + n, 1);
                if (rname[n] == 0) break;
            }
            if (!ss_realmod_loaded(rm)) {
                /* Issue #1418: a handle that is not a live module gives NULL and ERROR_MOD_NOT_FOUND (126) (Wine, dlls/kernel32/tests/module.c, testGetProcAddress_Wrong) */
                ss_warn("GetProcAddress", 0);
                ss_set_last_error(SS_ERROR_MOD_NOT_FOUND);
                R[0] = 0;
                return;
            }
            R[0] = ss_realmod_getproc("GetProcAddress", rm, rname);
            if (R[0] == 0) {
                char fname[260];
                ss_realmod_file_name("GetProcAddress", rm, fname, sizeof fname);
                fprintf(stderr, "missing-proc: GetProcAddress %s \"%s\" %u\n", fname, rname, (unsigned)SS_ERROR_PROC_NOT_FOUND);
                ss_set_last_error(SS_ERROR_PROC_NOT_FOUND);
            }
            return;
        }
    }
    if (h < SS_MODULE_HANDLE_BASE + SS_MODULE_HANDLE_STEP ||
        (h - SS_MODULE_HANDLE_BASE) % SS_MODULE_HANDLE_STEP != 0 ||
        (h - SS_MODULE_HANDLE_BASE) / SS_MODULE_HANDLE_STEP > SS_MODULE_N) {
        fprintf(stderr, "fle: GetProcAddress with hModule %#llx that is not a virtual module handle is not supported\n",
                (unsigned long long)h);
        ss_fatal_stop("GetProcAddress");
    }
    idx = (h - SS_MODULE_HANDLE_BASE) / SS_MODULE_HANDLE_STEP - 1;
    mod = ss_modules[idx];

    if (ord_name != NULL) {   /* an ordinal of ss_ordinals[]: np is not a pointer, the name is the table's */
        strcpy(name, ord_name);
    } else {
        for (n = 0;; n++) {
            if (n >= SS_PROCNAME_MAX) {
                fprintf(stderr, "fle: GetProcAddress name longer than %u characters is not supported\n", SS_PROCNAME_MAX);
                ss_fatal_stop("GetProcAddress");
            }
            name[n] = (char)ss_ld(np + n, 1);
            if (name[n] == 0) break;
        }
    }

    if (ss_resp_table != NULL) {
        for (i = 0; i < ss_resp_count; i++) {
            if (strcmp(ss_resp_table[i].dll, mod) == 0 && strcmp(ss_resp_table[i].name, name) == 0) {
                R[0] = ss_resp_table[i].va;
                return;
            }
        }
    }
    {
        uint64_t rt_va = ss_rt_proc_lookup(mod, name);
        if (rt_va != 0) {
            R[0] = rt_va;
            return;
        }
    }
    fprintf(stderr, "missing-proc: GetProcAddress %s \"%s\" %u\n", mod, name, (unsigned)SS_ERROR_PROC_NOT_FOUND);
    ss_set_last_error(SS_ERROR_PROC_NOT_FOUND);
    R[0] = 0;
}

/* Issue #3114: the last PROC_TRACE_N results of GetProcAddress, for the stop line of ExitProcess (ss_modules_proc_trace_text). */
#define PROC_TRACE_N 4
#define PROC_TRACE_MOD 64
#define PROC_TRACE_NAME 128
typedef struct {
    char mod[PROC_TRACE_MOD];
    char name[PROC_TRACE_NAME];
    uint64_t ret;
    uint32_t err;
} proc_trace_rec;
static proc_trace_rec proc_recs[PROC_TRACE_N];
static unsigned proc_recs_n, proc_recs_next;

static void proc_trace_module(uint64_t h, char *out, size_t cap)
{
    int rm;

    if (h == 0 || h == SS_EXE_HANDLE) {
        snprintf(out, cap, "%s", "the process image");
        return;
    }
    if (SS_REALMOD_PRESENT() && (rm = ss_realmod_find_handle(h)) >= 0) {
        snprintf(out, cap, "%s", ss_realmod_name(rm));
        return;
    }
    if (h >= SS_MODULE_HANDLE_BASE + SS_MODULE_HANDLE_STEP && (h - SS_MODULE_HANDLE_BASE) % SS_MODULE_HANDLE_STEP == 0 &&
        (h - SS_MODULE_HANDLE_BASE) / SS_MODULE_HANDLE_STEP <= SS_MODULE_N) {
        snprintf(out, cap, "%s", ss_modules[(h - SS_MODULE_HANDLE_BASE) / SS_MODULE_HANDLE_STEP - 1]);
        return;
    }
    snprintf(out, cap, "handle %#llx", (unsigned long long)h);
}

static void proc_trace_name(uint64_t np, char *out, size_t cap)
{
    size_t k;

    if ((np >> 16) == 0) {
        snprintf(out, cap, "ordinal %u", (unsigned)np);
        return;
    }
    for (k = 0; k + 1 < cap; k++) {
        uint8_t c = (uint8_t)ss_ld(np + k, 1);
        if (c == 0) break;
        out[k] = c >= 0x20 && c < 0x7f ? (char)c : '?';
    }
    out[k] = 0;
}

void ss_imp_GetProcAddress(void)
{
    uint64_t h = R[1], np = R[2];
    proc_trace_rec *r;

    get_proc_address();
    r = &proc_recs[proc_recs_next];
    proc_recs_next = (proc_recs_next + 1) % PROC_TRACE_N;
    if (proc_recs_n < PROC_TRACE_N) proc_recs_n++;
    proc_trace_module(h, r->mod, sizeof r->mod);
    proc_trace_name(np, r->name, sizeof r->name);
    r->ret = R[0];
    r->err = ss_get_last_error ? ss_get_last_error() : 0;
}

/* Appends the records, oldest first, to the NUL-terminated string out (cap bytes). */
void ss_modules_proc_trace_text(char *out, size_t cap)
{
    unsigned i;

    for (i = 0; i < proc_recs_n; i++) {
        const proc_trace_rec *r = &proc_recs[(proc_recs_next + PROC_TRACE_N - proc_recs_n + i) % PROC_TRACE_N];
        size_t len = strlen(out);

        if (len + 1 >= cap) return;
        snprintf(out + len, cap - len, "; GetProcAddress(\"%s\", \"%s\") returned 0x%llx, GetLastError %u", r->mod, r->name,
                 (unsigned long long)r->ret, (unsigned)r->err);
    }
}
