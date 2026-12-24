/* Issue #2914 (Vital): the Win32 walls that the Vital plugin imports and that no row answered before, in advapi32, gdi32, imm32, kernel32, ole32, shell32, shlwapi, user32, wininet and winmm.
 * The 48 names of the issue less the 10 that Issue #2889 (ss_wall_flex.c, and RegisterClassExW of ss_class.c) answers already are the 38 here: their rows are the seed rows of ship6-imports.txt (the rows of SetThreadAffinityMask to timeKillEvent), and a second row or definition would be a duplicate.
 * Each answer is the one the Microsoft Learn page of the function gives (the page is named in the comment of each wall). Where the runtime models the function, the wall calls that model
 * (the window, class, display and message walls of ss_win.c, ss_class.c, ss_monitor.c, ss_comctl.c, ss_oleaut.c), the registry (ss_reg.h), the substitute font (ss_gdi.c), the
 * virtual folders (ss_env.c). Where it does not, the wall gives the answer of the state that the runtime has (no named pipe, no pending I/O, no IME composition, no MIDI driver
 * message) with the error code of the page, so the caller takes its own failure path. A function whose answer would be made up stops the run by name instead.
 * Scope: Issue #2914 covers only these Win32 imports. The 44 msvcp140 stream and locale functions and the std::cout data import belong to sibling Issue #2928. */
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_imports.h"
#include "ss_env.h"
#include "ss_futex.h"
#include "ss_gdi.h"
#include "ss_glob.h"
#include "ss_locale.h"
#include "ss_modules.h"
#include "ss_proc.h"
#include "ss_reg.h"
#include "ss_sysinfo.h"
#include "ss_time.h"
#include "ss_win.h"

void ss_imp_SendMessageW(void);
void ss_imp_GetWindowLongPtrW(void);
void ss_imp_CreateWindowExW(void);
void ss_imp_GetWindowRect(void);
void ss_imp_GetClientRect(void);
void ss_imp_SysFreeString(void);

#define VW_ERROR_INVALID_HANDLE 6u
#define VW_ERROR_OUTOFMEMORY 14u
#define VW_ERROR_INVALID_PARAMETER 87u
#define VW_ERROR_NOT_SUPPORTED 50u
#define VW_ERROR_IO_INCOMPLETE 996u
#define VW_ERROR_INVALID_WINDOW_HANDLE 1400u
#define VW_E_INVALIDARG 0x80070057u
#define VW_E_NOTIMPL 0x80004001u
#define VW_E_FAIL 0x80004005u
#define VW_GDI_ERROR 0xFFFFFFFFu
#define VW_IMM_ERROR_NODATA 0xFFFFFFFFu
#define VW_MMSYSERR_NOTSUPPORTED 8u
#define VW_WINDOWINFO_SIZE 60u
#define VW_GWL_STYLE (-16)
#define VW_GWL_EXSTYLE (-20)
#define VW_HWND_BROADCAST UINT64_C(0xFFFF)
#define VW_KEY_ALL_ACCESS 0xF003Fu
#define VW_PIXEL_FORMAT_MAX 1u
#define VW_PFD_SIZE 40u
#define VW_PFD_DOUBLEBUFFER 0x1u
#define VW_PFD_DRAW_TO_WINDOW 0x4u
#define VW_PFD_SUPPORT_OPENGL 0x20u
#define VW_PFD_TYPE_RGBA 0u
#define VW_PFD_COLOR_BITS 32u
#define VW_PFD_DEPTH_BITS 24u
#define VW_SHGFP_TYPE_CURRENT 0u
#define VW_CSIDL_FLAG_CREATE 0x8000u

static void *vw_guest(uint64_t a, unsigned n, int store)
{
    (void)n;
    (void)store;
    return (void *)ss_addr(a, n, store);
}

/* The ANSI string s as UTF-16, converted by ss_acp_to_wide (the runtime's CP_ACP conversion, the one MessageBoxA uses; ss_locale.h). The caller frees it. NULL when malloc fails. */
static uint16_t *vw_wide_of(const char *s)
{
    const uint8_t *b = (const uint8_t *)s;
    size_t n = strlen(s);
    int64_t units = ss_acp_to_wide(b, n, NULL);
    uint16_t *w = malloc(((size_t)units + 1) * sizeof *w);

    if (!w) return NULL;
    ss_acp_to_wide(b, n, w);
    w[units] = 0;
    return w;
}

/* A guest ANSI string as UTF-16 (vw_wide_of). NULL for a NULL address; the caller frees it. */
static uint16_t *vw_wide_arg(uint64_t a)
{
    return a ? vw_wide_of((const char *)vw_guest(a, 1, 0)) : NULL;
}

/* ---- advapi32 ---- */

/* advapi32!RegEnumKeyW: LSTATUS f(HKEY hKey rcx, DWORD dwIndex rdx, LPWSTR lpName r8, DWORD cchName r9). The page: RegEnumKey is RegEnumKeyEx without lpReserved, lpClass,
 * lpcClass and lpftLastWriteTime, and cchName is the buffer size in characters. The virtual registry (ss_reg.h) enumerates the subkeys the guest has created and gives
 * ERROR_NO_MORE_ITEMS (259) past the last one. The frame is the one of ss_ole.c reg_has_key: stk[5..8] are the stack arguments of RegEnumKeyExW, all NULL. */
void ss_imp_RegEnumKeyW(void)
{
    uint64_t stk[9], hkey = R[1], index = R[2], name = R[8], save = R[4];
    uint32_t cch = (uint32_t)R[9];

    memset(stk, 0, sizeof stk);
    R[1] = hkey;
    R[2] = index;
    R[8] = name;
    R[9] = (uint64_t)(uintptr_t)&cch;
    R[4] = (uint64_t)(uintptr_t)stk;
    ss_imp_RegEnumKeyExW();
    R[4] = save;
}

/* advapi32!RegOpenKeyW: LSTATUS f(HKEY hKey rcx, LPCWSTR lpSubKey rdx, PHKEY phkResult r8). The page: RegOpenKey opens the key with the default security access mask, and
 * gives no value for it; KEY_ALL_ACCESS (winnt.h, 0xF003F) is taken, with ulOptions 0 as RegOpenKeyEx. The virtual registry (ss_reg.h) answers it: a key the guest has
 * created is found, and any other key is ERROR_FILE_NOT_FOUND (2) with phkResult not written. */
void ss_imp_RegOpenKeyW(void)
{
    uint64_t stk[8], hkey = R[1], sub = R[2], out = R[8], save = R[4];

    memset(stk, 0, sizeof stk);
    stk[5] = out;
    R[1] = hkey;
    R[2] = sub;
    R[8] = 0;
    R[9] = VW_KEY_ALL_ACCESS;
    R[4] = (uint64_t)(uintptr_t)stk;
    ss_imp_RegOpenKeyExW();
    R[4] = save;
}

/* ---- gdi32 ---- */

/* gdi32!DescribePixelFormat: int f(HDC hdc rcx, int iPixelFormat edx, UINT nBytes r8d, LPPIXELFORMATDESCRIPTOR ppfd r9). The one format is the one ss_opengl.c offers (index 1): RGBA,
 * draw to window and OpenGL, double buffered, 32 colour bits, depth 24, the values ChoosePixelFormat and SetPixelFormat accept there. The page: with ppfd NULL the result is the
 * maximum format index (1). The channel bits and shifts of the descriptor are not modelled and stay 0. hdc is a live DC of this runtime (ss_gdi_dc_is_live); any other argument fails with 0. */
void ss_imp_DescribePixelFormat(void)
{
    uint64_t hdc = R[1], ppfd = R[9];
    uint32_t format = (uint32_t)R[2], nbytes = (uint32_t)R[8];

    if (!ss_gdi_dc_is_live(hdc)) {
        R[0] = 0;
        return;
    }
    if (ppfd == 0) {
        R[0] = VW_PIXEL_FORMAT_MAX;
        return;
    }
    if (format != VW_PIXEL_FORMAT_MAX || nbytes < VW_PFD_SIZE) {
        R[0] = 0;
        return;
    }
    memset(vw_guest(ppfd, VW_PFD_SIZE, 1), 0, VW_PFD_SIZE);
    ss_st(ppfd, 2, VW_PFD_SIZE);
    ss_st(ppfd + 2, 2, 1);
    ss_st(ppfd + 4, 4, VW_PFD_DRAW_TO_WINDOW | VW_PFD_SUPPORT_OPENGL | VW_PFD_DOUBLEBUFFER);
    ss_st(ppfd + 8, 1, VW_PFD_TYPE_RGBA);
    ss_st(ppfd + 9, 1, VW_PFD_COLOR_BITS);
    ss_st(ppfd + 23, 1, VW_PFD_DEPTH_BITS);
    R[0] = VW_PIXEL_FORMAT_MAX;
}

/* gdi32!GetGlyphIndicesW: DWORD f(HDC hdc rcx, LPCWSTR lpstr rdx, int c r8d, LPWORD pgi r9, DWORD fl [rsp+0x28]). The indexes are the substitute font's cmap (ss_gdi.c,
 * ss_gdi_glyph_indices). A negative count or a NULL array is the page's failure: GDI_ERROR. */
void ss_imp_GetGlyphIndicesW(void)
{
    int32_t c = (int32_t)(uint32_t)R[8];

    if (c < 0 || (c > 0 && (R[2] == 0 || R[9] == 0))) {
        R[0] = VW_GDI_ERROR;
        return;
    }
    R[0] = ss_gdi_glyph_indices(R[1], R[2], (uint64_t)c, R[9], (uint32_t)ss_arg(5));
}

/* gdi32!GetGlyphOutlineW: DWORD f(HDC, UINT uChar, UINT uFormat, LPGLYPHMETRICS, DWORD cjBuffer, LPVOID pvBuffer, const MAT2 *). The metrics and the curves of an outline are not
 * modelled: the glyph tables are read only to draw a glyph (ss_gdi.c). The run stops by name, and no metrics or outline is made up. */
void ss_imp_GetGlyphOutlineW(void)
{
    ss_stop("GetGlyphOutlineW", "the outline of a glyph (GLYPHMETRICS and the curves) is not modelled: the glyph tables are read only to draw a glyph");
}

/* gdi32!GetKerningPairsW: int GetKerningPairsW(HDC, int nNumPairs, LPKERNINGPAIR). The pairs would come from the kern table of the substitute font, and no code of this runtime
 * reads one (ss_gdi.c has no kern reference), so neither a count nor the pairs is known. The run stops by name, as GetGlyphOutlineW does; 0 would be an unverified claim that the font has none. */
void ss_imp_GetKerningPairsW(void)
{
    ss_stop("GetKerningPairsW", "the kerning pairs of the substitute font are not modelled: no code of this runtime reads its kern table (ss_gdi.c)");
}

/* gdi32!GetOutlineTextMetricsW: UINT GetOutlineTextMetricsW(HDC, UINT cjCopy, LPOUTLINETEXTMETRICW). The substitute font (ss_gdi.c, text_font) has the tables that most of the
 * values come from, but the structure is not filled here: its TEXTMETRIC part and its string members are not derived. A partial structure would be a made-up answer, so the run
 * stops by name, as GetGlyphOutlineW does. */
void ss_imp_GetOutlineTextMetricsW(void)
{
    ss_stop("GetOutlineTextMetricsW", "the OUTLINETEXTMETRICW structure is not derived from the substitute font's tables (its TEXTMETRIC part and string members are not modelled)");
}

/* gdi32!RemoveFontMemResourceEx: BOOL RemoveFontMemResourceEx(HANDLE h). No font was added from memory (AddFontMemResourceEx is not modelled): FALSE. */
void ss_imp_RemoveFontMemResourceEx(void)
{
    R[0] = 0;
}

/* gdi32!SetMapperFlags: DWORD SetMapperFlags(HDC hdc rcx, DWORD flags edx). Learn: the return value is the previous value of the font-mapper flag, and GDI_ERROR on failure; bit zero
 * set makes the mapper select only matching fonts; "the remaining bits of the dwFlag parameter must be zero", and the page does not say what they do, so any other bit stops the run.
 * The page puts the flag in the DC, but this runtime has one font mapper (the substitute font of ss_gdi.c serves every DC), so one value is kept for every DC. The page gives no
 * initial value: 0 (bit zero clear) is a choice. hdc is a live DC of this runtime (ss_gdi_dc_is_live); any other value fails with GDI_ERROR and the flag is not changed. */
#define VW_MAPPER_ASPECT_FILTERING 0x1u
static uint32_t vw_mapper_flags;

void ss_imp_SetMapperFlags(void)
{
    uint32_t flags = (uint32_t)R[2], prev;

    if (!ss_gdi_dc_is_live(R[1])) {
        R[0] = VW_GDI_ERROR;
        return;
    }
    if (flags & ~VW_MAPPER_ASPECT_FILTERING) ss_stop("SetMapperFlags", "the bits of dwFlag other than bit zero must be zero (Learn), and the result of any other value is not defined");
    prev = vw_mapper_flags;
    vw_mapper_flags = flags;
    R[0] = prev;
}

/* ---- imm32 ---- */

/* imm32!ImmGetCompositionStringW: LONG ImmGetCompositionStringW(HIMC, DWORD dwIndex, LPVOID lpBuf, DWORD dwBufLen). No composition is open: IMM_ERROR_NODATA (-1). */
void ss_imp_ImmGetCompositionStringW(void)
{
    R[0] = VW_IMM_ERROR_NODATA;
}

/* imm32!ImmNotifyIME: BOOL ImmNotifyIME(HIMC, DWORD dwAction, DWORD dwIndex, DWORD dwValue). No input context takes the notification: FALSE. */
void ss_imp_ImmNotifyIME(void)
{
    R[0] = 0;
}

/* imm32!ImmSetCandidateWindow: BOOL ImmSetCandidateWindow(HIMC, LPCANDIDATEFORM). No candidate list is shown: FALSE. */
void ss_imp_ImmSetCandidateWindow(void)
{
    R[0] = 0;
}

/* ---- kernel32 ---- */

/* kernel32!CancelIo: BOOL CancelIo(HANDLE hFile). The runtime starts no overlapped I/O, so none is pending to cancel: TRUE. */
void ss_imp_CancelIo(void)
{
    R[0] = 1;
}

/* kernel32!ConnectNamedPipe: BOOL ConnectNamedPipe(HANDLE, LPOVERLAPPED). Named pipes are not modelled: FALSE, ERROR_INVALID_HANDLE. */
void ss_imp_ConnectNamedPipe(void)
{
    ss_set_last_error(VW_ERROR_INVALID_HANDLE);
    R[0] = 0;
}

/* kernel32!CreatePipe: BOOL CreatePipe(PHANDLE hReadPipe, PHANDLE hWritePipe, LPSECURITY_ATTRIBUTES, DWORD nSize). Anonymous pipes are not modelled: FALSE, ERROR_NOT_SUPPORTED. */
void ss_imp_CreatePipe(void)
{
    ss_set_last_error(VW_ERROR_NOT_SUPPORTED);
    R[0] = 0;
}

/* kernel32!DeviceIoControl: BOOL DeviceIoControl(HANDLE, DWORD, LPVOID, DWORD, LPVOID, DWORD, LPDWORD, LPOVERLAPPED). No device answers a control code: FALSE, ERROR_NOT_SUPPORTED. */
void ss_imp_DeviceIoControl(void)
{
    ss_set_last_error(VW_ERROR_NOT_SUPPORTED);
    R[0] = 0;
}

/* kernel32!DisconnectNamedPipe: BOOL DisconnectNamedPipe(HANDLE). No named pipe is open: FALSE, ERROR_INVALID_HANDLE. */
void ss_imp_DisconnectNamedPipe(void)
{
    ss_set_last_error(VW_ERROR_INVALID_HANDLE);
    R[0] = 0;
}

/* kernel32!GetOverlappedResult: BOOL GetOverlappedResult(HANDLE, LPOVERLAPPED, LPDWORD lpNumberOfBytesTransferred, BOOL bWait). The runtime has no overlapped operation that could
 * complete. A NULL OVERLAPPED is ERROR_INVALID_PARAMETER; any other is not complete: FALSE, ERROR_IO_INCOMPLETE, with 0 bytes transferred. */
void ss_imp_GetOverlappedResult(void)
{
    uint64_t bytes = R[8];

    if (bytes) ss_st(bytes, 4, 0);
    ss_set_last_error(R[2] ? VW_ERROR_IO_INCOMPLETE : VW_ERROR_INVALID_PARAMETER);
    R[0] = 0;
}

/* kernel32!GetPriorityClass: DWORD GetPriorityClass(HANDLE hProcess). The class is the one SetPriorityClass kept (ss_proc_priority_class, ss_proc.c; NORMAL, 0x20, at the start),
 * for the pseudo handle that GetCurrentProcess returns (the only process of this runtime). Any other handle is not a process here: 0 and ERROR_INVALID_HANDLE (6), the page's failure.
 * This is a query that returns a failure, not a state change: unlike SetPriorityClass (ss_stop on a foreign handle), the caller sees the failure in its return value and takes its own path. */
void ss_imp_GetPriorityClass(void)
{
    if (R[1] != SS_PSEUDO_PROCESS_HANDLE) {
        ss_set_last_error(VW_ERROR_INVALID_HANDLE);
        R[0] = 0;
        return;
    }
    R[0] = ss_proc_priority_class();
}

/* kernel32!K32EnumProcessModules (the kernel32 name of psapi!EnumProcessModules): BOOL f(HANDLE hProcess rcx, HMODULE *lphModule rdx, DWORD cb r8d, LPDWORD lpcbNeeded r9).
 * The list of the modules the process has loaded is not modelled: ss_modules.c is the roster of the virtual modules, and the EXE is not in it. A list from the roster would
 * be a made-up answer, so the run stops by name. */
void ss_imp_K32EnumProcessModules(void)
{
    ss_stop("K32EnumProcessModules", "the list of the modules the process has loaded is not modelled (ss_modules.c is the roster of the virtual modules, and the EXE is not in it)");
}

/* The name of virtual module `h` (its handle is SS_MODULE_HANDLE_BASE + SS_MODULE_HANDLE_STEP * (index + 1), ss_modules.h), or NULL for any other value. */
static const char *vw_module_name_of(uint64_t h)
{
    uint64_t k;

    if (h <= SS_MODULE_HANDLE_BASE || (h - SS_MODULE_HANDLE_BASE) % SS_MODULE_HANDLE_STEP) return NULL;
    k = (h - SS_MODULE_HANDLE_BASE) / SS_MODULE_HANDLE_STEP - 1u;
    return k < ss_module_count() ? ss_module_name(k) : NULL;
}

/* kernel32!K32GetModuleBaseNameA (the kernel32 name of psapi!GetModuleBaseNameA): DWORD f(HANDLE hProcess rcx, HMODULE hModule rdx, LPSTR lpBaseName r8, DWORD nSize r9).
 * The name of a virtual module is its entry in the roster (ss_module_name), in the roster's spelling (lower case, with the extension): the case the loader recorded is not
 * modelled. The result is the length of the name, without the NUL. Only the current process is answered (the handle of GetCurrentProcess, as in ss_sysinfo.c). The EXE and the real
 * modules are not named by this wall, hModule NULL included, and a name that does not fit in nSize stops the run (the truncation is not modelled). */
void ss_imp_K32GetModuleBaseNameA(void)
{
    uint64_t proc = R[1], hmod = R[2], buf = R[8];
    uint32_t nsize = (uint32_t)R[9];
    const char *name;
    size_t len;

    if (proc != SS_PSEUDO_PROCESS_HANDLE) ss_stop("K32GetModuleBaseNameA", "a process other than the current one is not modelled");
    name = vw_module_name_of(hmod);
    if (!name) ss_stop("K32GetModuleBaseNameA", "only a virtual module has a name here: the EXE (hModule NULL included) and the real modules are not named by this wall");
    len = strlen(name);
    if (!buf || len >= nsize) ss_stop("K32GetModuleBaseNameA", "the name does not fit in nSize (the truncation of a name is not modelled)");
    memcpy(vw_guest(buf, len + 1, 1), name, len + 1);
    R[0] = len;
}

/* kernel32!PeekNamedPipe: BOOL PeekNamedPipe(HANDLE, LPVOID, DWORD, LPDWORD, LPDWORD, LPDWORD). No named pipe is open: FALSE, ERROR_INVALID_HANDLE. */
void ss_imp_PeekNamedPipe(void)
{
    ss_set_last_error(VW_ERROR_INVALID_HANDLE);
    R[0] = 0;
}

/* kernel32!ReplaceFileW: BOOL ReplaceFileW(LPCWSTR lpReplacedFileName, LPCWSTR lpReplacementFileName, LPCWSTR lpBackupFileName, DWORD dwReplaceFlags, LPVOID, LPVOID).
 * The replacement is not made, so the replaced file keeps its content: FALSE, ERROR_NOT_SUPPORTED. */
void ss_imp_ReplaceFileW(void)
{
    ss_set_last_error(VW_ERROR_NOT_SUPPORTED);
    R[0] = 0;
}

/* kernel32!SetHandleInformation: BOOL SetHandleInformation(HANDLE hObject, DWORD dwMask, DWORD dwFlags). The handle flags (HANDLE_FLAG_INHERIT) do not change any behaviour of this
 * runtime, so the call succeeds: TRUE for every handle. The handle is not checked (the page's ERROR_INVALID_HANDLE for an invalid one is not given). */
void ss_imp_SetHandleInformation(void)
{
    R[0] = 1;
}

/* ---- ole32 ---- */

/* ole32!CoCreateGuid: HRESULT CoCreateGuid(GUID *pguid). A version 4 GUID from a xorshift generator. The runtime has no entropy source, so the seed is the clock of the first call of the run:
 * the GUIDs of a run are distinct from each other and from the GUIDs of the other runs, but they are not unpredictable. NULL: E_INVALIDARG. */
void ss_imp_CoCreateGuid(void)
{
    static uint64_t state;
    static uint32_t state_lock;
    uint8_t g[16];
    uint64_t r[2], k;

    if (!R[1]) {
        R[0] = VW_E_INVALIDARG;
        return;
    }
    ss_spin_lock(&state_lock);
    if (!state) state = ss_time_now_filetime() | 1u;
    for (k = 0; k < 2; k++) {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        r[k] = state;
    }
    ss_spin_unlock(&state_lock);
    memcpy(g, r, 16);
    g[7] = (uint8_t)((g[7] & 0x0F) | 0x40);
    g[8] = (uint8_t)((g[8] & 0x3F) | 0x80);
    memcpy(vw_guest(R[1], 16, 1), g, 16);
    R[0] = 0;
}

/* ole32!PropVariantClear: HRESULT PropVariantClear(PROPVARIANT *pvar). A VT_BSTR value frees its string (oleaut32's SysFreeString); the structure becomes VT_EMPTY. NULL: E_INVALIDARG.
 * Known limit: only VT_BSTR is released. The other owning variants (VT_LPSTR, VT_LPWSTR, VT_BLOB, VT_UNKNOWN, VT_DISPATCH, VT_VECTOR, VT_ARRAY, VT_STREAM, ...) are zeroed without
 * being freed, so their memory leaks in the run. VT_UNKNOWN and VT_DISPATCH would need a guest call of Release, which this wall does not make. */
void ss_imp_PropVariantClear(void)
{
    uint64_t pv = R[1];
    uint16_t vt;
    uint64_t bstr;

    if (!pv) {
        R[0] = VW_E_INVALIDARG;
        return;
    }
    vt = (uint16_t)ss_ld(pv, 2);
    if (vt == 8u) {
        bstr = ss_ld(pv + 8, 8);
        if (bstr) {
            R[1] = bstr;
            ss_imp_SysFreeString();
            R[1] = pv;
        }
    }
    memset(vw_guest(pv, 24, 1), 0, 24);
    R[0] = 0;
}

/* ---- shell32 ---- */

/* The MS C runtime rule of CommandLineToArgvW (Learn: 2n backslashes and a quotation mark give n backslashes and the quotation mark starts or ends quoting; 2n+1 backslashes and a
 * quotation mark give n backslashes and a literal quotation mark). out NULL counts the units; otherwise the units go to out, each argument ends with NUL, and ptrs gets their guest
 * addresses in 8-byte slots (the LPWSTR entries of the guest's array, whatever the host pointer width is). */
static size_t vw_split_args(const uint16_t *s, size_t n, uint16_t *out, uint64_t *ptrs, size_t *argc)
{
    size_t i = 0, used = 0;

    *argc = 0;
    for (;;) {
        int inq = 0;

        while (i < n && (s[i] == ' ' || s[i] == '\t')) i++;
        if (i >= n) break;
        if (ptrs) ptrs[*argc] = (uint64_t)(uintptr_t)(out + used);
        (*argc)++;
        while (i < n && (inq || (s[i] != ' ' && s[i] != '\t'))) {
            if (s[i] == '\\') {
                size_t b = 0, k;

                while (i < n && s[i] == '\\') { b++; i++; }
                if (i < n && s[i] == '"') {
                    for (k = 0; k < b / 2; k++) { if (out) out[used] = '\\'; used++; }
                    if (b % 2) {
                        if (out) out[used] = '"';
                        used++;
                    } else {
                        inq = !inq;
                    }
                    i++;
                } else {
                    for (k = 0; k < b; k++) { if (out) out[used] = '\\'; used++; }
                }
                continue;
            }
            if (s[i] == '"') {
                inq = !inq;
                i++;
                continue;
            }
            if (out) out[used] = s[i];
            used++;
            i++;
        }
        if (out) out[used] = 0;
        used++;
    }
    return used;
}

/* shell32!CommandLineToArgvW: LPWSTR * CommandLineToArgvW(LPCWSTR lpCmdLine, int *pNumArgs). One block holds the pointer array and the strings; it is a LocalAlloc block, so
 * LocalFree frees it. NULL: the page's failure, with ERROR_INVALID_PARAMETER. */
void ss_imp_CommandLineToArgvW(void)
{
    uint64_t cmd = R[1], count = R[2];
    const uint16_t *s;
    size_t n, units, argc, bytes;
    uint8_t *block;
    uint64_t *ptrs;

    if (!cmd) {
        ss_set_last_error(VW_ERROR_INVALID_PARAMETER);
        R[0] = 0;
        return;
    }
    s = (const uint16_t *)vw_guest(cmd, 2, 0);
    n = ss_w_len(s);
    units = vw_split_args(s, n, NULL, NULL, &argc);
    bytes = sizeof(uint64_t) * argc + sizeof(uint16_t) * units;
    block = malloc(bytes ? bytes : 8);
    if (!block) {
        ss_set_last_error(VW_ERROR_OUTOFMEMORY);
        R[0] = 0;
        return;
    }
    ptrs = (uint64_t *)block;
    vw_split_args(s, n, (uint16_t *)(block + sizeof(uint64_t) * argc), ptrs, &argc);
    ss_glob_fixed_add(block);
    if (count) ss_st(count, 4, argc);
    R[0] = (uint64_t)(uintptr_t)block;
}

/* shell32!ExtractAssociatedIconW: HICON ExtractAssociatedIconW(HINSTANCE, LPWSTR pszIconPath, LPWORD piIcon). The runtime reads no icon from a file: 0 for every path (the path is not examined). */
void ss_imp_ExtractAssociatedIconW(void)
{
    R[0] = 0;
}

/* shell32!SHCreateShellItem: HRESULT SHCreateShellItem(PCIDLIST_ABSOLUTE, IShellFolder *, PCUITEMID_CHILD, IShellItem **). The shell namespace is not modelled: E_NOTIMPL. */
void ss_imp_SHCreateShellItem(void)
{
    R[0] = VW_E_NOTIMPL;
}

/* shell32!SHGetSpecialFolderPathW: BOOL f(HWND hwnd rcx, LPWSTR pszPath rdx, int csidl r8d, BOOL fCreate r9d). The folder is the one SHGetFolderPathW answers for the same csidl
 * (ss_filedlg.c, the csidl column of the known-folder table), called with that function's arguments: hToken NULL, SHGFP_TYPE_CURRENT, and pszPath as its fifth argument. A TRUE fCreate passes
 * CSIDL_FLAG_CREATE with the csidl, so the folder is made on the virtual volume when it is missing (as SHGetFolderPathW does with that flag). TRUE when that answer is S_OK; a csidl that SHGetFolderPathW
 * does not answer gives FALSE (E_INVALIDARG, Issue #3044). */
void ss_imp_SHGetSpecialFolderPathW(void)
{
    uint64_t stk[8], path = R[2], save = R[4];
    uint32_t csidl = (uint32_t)R[8];

    if ((uint32_t)R[9] != 0) csidl |= VW_CSIDL_FLAG_CREATE;
    memset(stk, 0, sizeof stk);
    stk[5] = path;
    R[2] = csidl;
    R[8] = 0;
    R[9] = VW_SHGFP_TYPE_CURRENT;
    R[4] = (uint64_t)(uintptr_t)stk;
    ss_env_folder_path("SHGetSpecialFolderPathW");
    R[4] = save;
    R[0] = (uint32_t)R[0] == 0;
}

/* shell32!SHParseDisplayName: HRESULT SHParseDisplayName(LPCWSTR pszName, IBindCtx *, PIDLIST_ABSOLUTE *ppidl, SFGAOF, SFGAOF *). The runtime has no shell namespace to parse a name in: *ppidl is NULL and E_FAIL for every name (the name is not examined). */
void ss_imp_SHParseDisplayName(void)
{
    if (R[8]) ss_st(R[8], 8, 0);
    R[0] = VW_E_FAIL;
}

/* ---- shlwapi ---- */

/* shlwapi!PathStripToRootW: BOOL PathStripToRootW(LPWSTR pszPath). Learn: the path is cut after its root (a drive "C:\" or a UNC share "\\server\share\"), and the call is TRUE
 * when a root was found. A path with no root is left as it is: FALSE. */
void ss_imp_PathStripToRootW(void)
{
    uint64_t at = R[1];
    uint16_t *p;
    size_t n, end = 0, seps = 0, i;

    if (!at) {
        R[0] = 0;
        return;
    }
    p = (uint16_t *)vw_guest(at, 2, 1);
    n = ss_w_len(p);
    if (n >= 3 && p[1] == ':' && p[2] == '\\') {
        end = 3;
    } else if (n >= 2 && p[0] == '\\' && p[1] == '\\') {
        end = n;
        for (i = 2; i < n; i++) {
            if (p[i] != '\\') continue;
            if (++seps == 2) {
                end = i + 1;
                break;
            }
        }
        if (seps == 0) end = 0;
    } else if (n >= 1 && p[0] == '\\') {
        end = 1;
    }
    if (end == 0) {
        R[0] = 0;
        return;
    }
    p[end] = 0;
    R[0] = 1;
}

/* ---- user32 ---- */

/* user32!CreateWindowExA: HWND CreateWindowExA(dwExStyle, lpClassName, lpWindowName, dwStyle, x, y, nWidth, nHeight, hWndParent, hMenu, hInstance, lpParam). The strings are
 * converted to UTF-16 and CreateWindowExW makes the window. Stack arguments 5 to 12 stay where the caller put them: R[4] is not changed, so CreateWindowExW reads them on the guest
 * stack. Its guest callbacks (WM_NCCREATE, WM_CREATE) use the guest stack below R[4], so R[4] must never point at a host array.
 * The UTF-16 buffers are freed after CreateWindowExW returns: it copies the title into the window table and looks up the class during the call, and the CREATESTRUCTW that holds the two
 * pointers lies on the guest stack and is read only by the callbacks of this call, so no pointer to a buffer outlives the return. */
void ss_imp_CreateWindowExA(void)
{
    uint64_t cls = R[2], title = R[8];
    uint16_t *wcls = NULL, *wtitle = NULL;

    if (cls > 0xFFFFu) wcls = vw_wide_arg(cls);
    wtitle = vw_wide_arg(title);
    if ((cls > 0xFFFFu && !wcls) || (title && !wtitle)) {
        free(wcls);
        free(wtitle);
        ss_set_last_error(VW_ERROR_OUTOFMEMORY);
        R[0] = 0;
        return;
    }
    R[2] = wcls ? (uint64_t)(uintptr_t)wcls : cls;
    R[8] = wtitle ? (uint64_t)(uintptr_t)wtitle : 0;
    ss_imp_CreateWindowExW();
    free(wcls);
    free(wtitle);
}

/* user32!GetWindowInfo: BOOL GetWindowInfo(HWND, PWINDOWINFO pwi). cbSize must be 60. rcWindow and rcClient are GetWindowRect and GetClientRect, dwStyle and dwExStyle are the
 * GWL_STYLE and GWL_EXSTYLE of the window. The borders and the window status are 0 (not modelled), the atom and the version are 0. */
void ss_imp_GetWindowInfo(void)
{
    uint64_t hwnd = R[1], pwi = R[2];
    uint8_t *p;
    uint32_t size, style;
    uint64_t ok;

    if (!pwi) {
        ss_set_last_error(VW_ERROR_INVALID_PARAMETER);
        R[0] = 0;
        return;
    }
    size = (uint32_t)ss_ld(pwi, 4);
    if (size != VW_WINDOWINFO_SIZE) {
        ss_set_last_error(VW_ERROR_INVALID_PARAMETER);
        R[0] = 0;
        return;
    }
    p = (uint8_t *)vw_guest(pwi, VW_WINDOWINFO_SIZE, 1);
    R[1] = hwnd;
    R[2] = (uint64_t)(uintptr_t)(p + 4);
    ss_imp_GetWindowRect();
    ok = R[0];
    if (!ok) {
        R[0] = 0;
        return;
    }
    R[1] = hwnd;
    R[2] = (uint64_t)(uintptr_t)(p + 20);
    ss_imp_GetClientRect();
    R[1] = hwnd;
    R[2] = VW_GWL_STYLE;
    ss_imp_GetWindowLongPtrW();
    style = (uint32_t)R[0];
    memcpy(p + 36, &style, 4);
    R[1] = hwnd;
    R[2] = VW_GWL_EXSTYLE;
    ss_imp_GetWindowLongPtrW();
    style = (uint32_t)R[0];
    memcpy(p + 40, &style, 4);
    memset(p + 44, 0, VW_WINDOWINFO_SIZE - 44);
    R[0] = 1;
}

/* user32!SendMessageTimeoutW: LRESULT SendMessageTimeoutW(HWND, UINT, WPARAM, LPARAM, UINT fuFlags, UINT uTimeout, PDWORD_PTR lpdwResult). A window of this thread gets the message as SendMessageW
 * sends it, and the send returns at once. Learn: the call is zero when it fails, and then lpdwResult is not written. An hWnd that is not a live window (SendMessageW's own failure, 0 and
 * ERROR_INVALID_WINDOW_HANDLE 1400) is therefore this call's failure; the test is made here, because SendMessageW's 0 is also a result.
 * HWND_BROADCAST stops the run by name, as SendMessageW stops for it (decision 0119): the top-level windows are not modelled, so no failure or result is made up for it, and SendMessageW is not reached.
 * A window of another guest thread stops the run by name too: SendMessageW queues the message for that thread and waits until the thread processes it (ss_thread_wait_sent), and that wait
 * does not honour uTimeout. Giving up at uTimeout would leave the queued message pointing at the sender's stack, so no 0 with ERROR_TIMEOUT is made up.
 * Otherwise the result goes to lpdwResult and the call is nonzero. */
void ss_imp_SendMessageTimeoutW(void)
{
    uint64_t hwnd = R[1], result_at = ss_arg(7), r;

    if (hwnd == VW_HWND_BROADCAST) ss_stop("SendMessageTimeoutW", "hWnd is HWND_BROADCAST (0xffff): sending to all top-level windows is not modelled (decision 0119)");
    if (!ss_win_hwnd_is_live(hwnd)) {
        ss_set_last_error(VW_ERROR_INVALID_WINDOW_HANDLE);
        R[0] = 0;
        return;
    }
    if (ss_win_hwnd_is_on_other_thread(hwnd)) ss_stop("SendMessageTimeoutW", "hWnd belongs to another guest thread: the uTimeout of a cross-thread send is not modelled (ss_thread_wait_sent does not time out)");
    ss_imp_SendMessageW();
    r = R[0];
    if (result_at) ss_st(result_at, 8, r);
    R[0] = 1;
}

/* ---- wininet ---- */

/* wininet!InternetCrackUrlW: BOOL InternetCrackUrlW(LPCWSTR lpszUrl, DWORD dwUrlLength, DWORD dwFlags, LPURL_COMPONENTSW). The runtime has no URL parser: FALSE and ERROR_INVALID_PARAMETER for every URL (the URL is not examined). */
void ss_imp_InternetCrackUrlW(void)
{
    ss_set_last_error(VW_ERROR_INVALID_PARAMETER);
    R[0] = 0;
}

/* ---- winmm ---- */

/* winmm!midiInMessage: MMRESULT midiInMessage(HMIDIIN, UINT uMsg, DWORD_PTR dw1, DWORD_PTR dw2). The driver messages are not modelled (ss_winmm.c has the MIDI calls): MMSYSERR_NOTSUPPORTED for every message (the handle is not examined). */
void ss_imp_midiInMessage(void)
{
    R[0] = VW_MMSYSERR_NOTSUPPORTED;
}

/* winmm!midiOutMessage: MMRESULT midiOutMessage(HMIDIOUT, UINT uMsg, DWORD_PTR dw1, DWORD_PTR dw2). MMSYSERR_NOTSUPPORTED for every message, as midiInMessage. */
void ss_imp_midiOutMessage(void)
{
    R[0] = VW_MMSYSERR_NOTSUPPORTED;
}
