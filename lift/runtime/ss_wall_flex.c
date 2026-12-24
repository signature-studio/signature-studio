/* Answers to the imports that the FLEX plugin's DLLs (FLEX_x64.dll, engine_x64.dll, engineV2_x64.dll) name and that no row answered before Issue #2889 (IMP-01).
 * The rows are the FLEX section at the end of harness/seeds/ship6-imports.txt. Each function answers what Win32 answers on this emulated machine: no speaker,
 * no dialog, no touch device, no debugger, no Direct3D 9 device, no enhanced metafile, no timer. A function that is the same call as
 * a W function with no string argument delegates to it (the A variant of the same API, or the same call with the 32-bit argument form). A function whose
 * real answer needs a feature this runtime does not have returns its documented failure value and GetLastError = ERROR_CALL_NOT_IMPLEMENTED (120); a
 * function whose answer is a text in the ANSI form (the ANSI text of a menu item, a class name, a dialog item) is one of these. wsprintfW formats its
 * conversions, and stops by name for the ones it does not format. */
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_imports.h"
#include "ss_env.h"
#include "ss_spi.h"

#define ERROR_CALL_NOT_IMPLEMENTED 120u   /* winerror.h */
#define WF_MSG_MESSAGE_OFF 8u             /* MSG.message (ss_win.h SS_MSG_OFF_MESSAGE) */
#define ERROR_INVALID_HANDLE 6u           /* winerror.h */
#define ERROR_INVALID_WINDOW_HANDLE 1400u /* winerror.h */
#define MMSYSERR_INVALPARAM 11u           /* mmsystem.h */
#define SS_HR_E_NOTIMPL 0x80004001u       /* winerror.h (ss_ole.c has the same value) */
#define SS_HR_E_FAIL 0x80004005u
#define SS_HR_E_INVALIDARG 0x80070057u
#define SS_INVALID_FILE_ATTRIBUTES 0xFFFFFFFFu

void ss_imp_GetFileAttributesW(void);
void ss_imp_lstrcatW(void);
void ss_imp_GetWindowLongPtrW(void);
void ss_imp_SetWindowLongPtrW(void);
void ss_imp_PostMessageW(void);
void ss_imp_PeekMessageW(void);
void ss_imp_SetWindowsHookExW(void);
void ss_imp_LoadCursorW(void);
void ss_imp_SystemParametersInfoW(void);

/* A failure with no further answer: the value and the error code of the Win32 function (GetLastError is not set by the functions that name none). */
#define FAIL(code, value) do { ss_set_last_error(code); R[0] = (value); } while (0)

/* ---- advapi32, d3d9, dbghelp, gdi32 ---- */

void ss_imp_RegQueryValueExA(void)
{
    R[0] = ERROR_CALL_NOT_IMPLEMENTED;
}

/* d3d9!Direct3DCreate9: IDirect3D9* Direct3DCreate9(UINT SDKVersion). No Direct3D 9 runtime here: NULL (the page: "If the function fails, the return value is NULL"). */
void ss_imp_Direct3DCreate9(void)
{
    R[0] = 0;
}

void ss_imp_StackWalk64(void)
{
    FAIL(ERROR_CALL_NOT_IMPLEMENTED, 0);
}

void ss_imp_SymInitialize(void)
{
    FAIL(ERROR_CALL_NOT_IMPLEMENTED, 0);
}

void ss_imp_SymFromAddr(void)
{
    FAIL(ERROR_CALL_NOT_IMPLEMENTED, 0);
}

void ss_imp_SymGetLineFromAddr64(void)
{
    FAIL(ERROR_CALL_NOT_IMPLEMENTED, 0);
}

void ss_imp_SymGetModuleBase64(void)
{
    FAIL(ERROR_CALL_NOT_IMPLEMENTED, 0);
}

void ss_imp_SymFunctionTableAccess64(void)
{
    FAIL(ERROR_CALL_NOT_IMPLEMENTED, 0);
}

/* gdi32!CloseEnhMetaFile: no enhanced-metafile DC exists here (CreateEnhMetaFileW answers NULL), so every HDC is not one: NULL with ERROR_INVALID_HANDLE. */
void ss_imp_CloseEnhMetaFile(void)
{
    FAIL(ERROR_INVALID_HANDLE, 0);
}

void ss_imp_CreateEnhMetaFileW(void)
{
    FAIL(ERROR_CALL_NOT_IMPLEMENTED, 0);
}

void ss_imp_GetObjectA(void)
{
    FAIL(ERROR_CALL_NOT_IMPLEMENTED, 0);
}

/* ---- kernel32 ---- */

/* kernel32!Beep: BOOL Beep(DWORD dwFreq, DWORD dwDuration). No speaker here: the call succeeds and no tone is played. */
void ss_imp_Beep(void)
{
    R[0] = 1;
}

void ss_imp_FormatMessageA(void)
{
    FAIL(ERROR_CALL_NOT_IMPLEMENTED, 0);
}

void ss_imp_GetLogicalDriveStringsA(void)
{
    FAIL(ERROR_CALL_NOT_IMPLEMENTED, 0);
}

void ss_imp_GetModuleHandleExA(void)
{
    FAIL(ERROR_CALL_NOT_IMPLEMENTED, 0);
}

void ss_imp_GetTimeFormatW(void)
{
    FAIL(ERROR_CALL_NOT_IMPLEMENTED, 0);
}

void ss_imp_GetVolumeInformationA(void)
{
    FAIL(ERROR_CALL_NOT_IMPLEMENTED, 0);
}

void ss_imp_HeapQueryInformation(void)
{
    FAIL(ERROR_CALL_NOT_IMPLEMENTED, 0);
}

void ss_imp_SetConsoleCtrlHandler(void)
{
    FAIL(ERROR_CALL_NOT_IMPLEMENTED, 0);
}

void ss_imp_SetThreadAffinityMask(void)
{
    FAIL(ERROR_CALL_NOT_IMPLEMENTED, 0);
}

void ss_imp_TerminateThread(void)
{
    FAIL(ERROR_CALL_NOT_IMPLEMENTED, 0);
}

/* ---- ole32 ---- */

/* ole32!IsAccelerator: BOOL f(HACCEL, int, LPMSG, LPWORD). No accelerator table is created here, so no key is an accelerator: FALSE. */
void ss_imp_IsAccelerator(void)
{
    R[0] = 0;
}

void ss_imp_OleDraw(void)
{
    R[0] = SS_HR_E_NOTIMPL;
}

void ss_imp_OleSetMenuDescriptor(void)
{
    R[0] = SS_HR_E_NOTIMPL;
}

/* ---- shell32, shlwapi ---- */

/* shell32!SHBrowseForFolderW: PIDLIST_ABSOLUTE f(LPBROWSEINFOW). The folder dialog cannot be shown: NULL, as for a cancelled dialog. */
void ss_imp_SHBrowseForFolderW(void)
{
    R[0] = 0;
}

/* shell32!SHFileOperationW: int f(LPSHFILEOPSTRUCTW). A non-zero value is the failure (the page: "zero if successful"). */
void ss_imp_SHFileOperationW(void)
{
    R[0] = ERROR_CALL_NOT_IMPLEMENTED;
}

/* shfolder/shell32!SHGetFolderPathA: the body is ss_env_folder_path_a (ss_filedlg.c, the same folder table as SHGetFolderPathW, Issue #3044). */
void ss_imp_SHGetFolderPathA(void)
{
    ss_env_folder_path_a("SHGetFolderPathA");
}

void ss_imp_SHOpenFolderAndSelectItems(void)
{
    R[0] = SS_HR_E_NOTIMPL;
}

/* shlwapi!PathFileExistsW: BOOL f(LPCWSTR pszPath): the same file test as GetFileAttributesW (every path the VFS knows answers it). */
void ss_imp_PathFileExistsW(void)
{
    ss_imp_GetFileAttributesW();
    R[0] = (uint32_t)R[0] != SS_INVALID_FILE_ATTRIBUTES;
}

/* shlwapi!StrCatW: LPWSTR f(LPWSTR psz1, LPCWSTR psz2): the same call as lstrcatW (it returns psz1). */
void ss_imp_StrCatW(void)
{
    ss_imp_lstrcatW();
}

/* shlwapi!StrCpyW: LPWSTR f(LPWSTR psz1, LPCWSTR psz2): copies psz2 with its terminator into psz1 and returns psz1. */
void ss_imp_StrCpyW(void)
{
    uint64_t d = R[1], s = R[2], k;

    for (k = 0;; k++) {
        uint64_t c = ss_ld(s + 2u * k, 2);
        ss_st(d + 2u * k, 2, c);
        if (c == 0) break;
    }
    R[0] = d;
}

/* ---- user32 ---- */

/* user32!AppendMenuA and InsertMenuA: the menu item text is ANSI text, and it is not converted here (ss_crash1_menu.c reads the item text as W, for
 * InsertMenuW and AppendMenuW only). A documented exception: the call fails with ERROR_CALL_NOT_IMPLEMENTED. */
void ss_imp_AppendMenuA(void)
{
    FAIL(ERROR_CALL_NOT_IMPLEMENTED, 0);
}

void ss_imp_InsertMenuA(void)
{
    FAIL(ERROR_CALL_NOT_IMPLEMENTED, 0);
}

/* user32!CopyRect: BOOL f(RECT* dst, const RECT* src): four 32-bit fields copied. A NULL pointer fails (FALSE). */
void ss_imp_CopyRect(void)
{
    uint64_t dst = R[1], src = R[2];
    unsigned k;

    if (dst == 0 || src == 0) {
        R[0] = 0;
        return;
    }
    for (k = 0; k < 4; k++) ss_st(dst + 4u * k, 4, ss_ld(src + 4u * k, 4));
    R[0] = 1;
}

void ss_imp_CreateIconFromResourceEx(void)
{
    FAIL(ERROR_CALL_NOT_IMPLEMENTED, 0);
}

/* user32!DialogBoxIndirectParamA: INT_PTR f(...): a dialog box cannot run here, so the function fails with -1 (the page: "If the function fails, the return
 * value is -1"). */
void ss_imp_DialogBoxIndirectParamA(void)
{
    FAIL(ERROR_CALL_NOT_IMPLEMENTED, (uint64_t)-1);
}

/* user32!EndDialog and SendDlgItemMessageA: no dialog box exists, so no window handle names one. */
void ss_imp_EndDialog(void)
{
    FAIL(ERROR_INVALID_WINDOW_HANDLE, 0);
}

void ss_imp_SendDlgItemMessageA(void)
{
    FAIL(ERROR_INVALID_WINDOW_HANDLE, 0);
}

/* user32!EnumDisplaySettingsA: the DEVMODEA of this form has a CHAR device name, not the WCHAR name of the DEVMODEW that ss_monitor.c fills, so the W
 * answer cannot be given here: a documented exception. */
void ss_imp_EnumDisplaySettingsA(void)
{
    FAIL(ERROR_CALL_NOT_IMPLEMENTED, 0);
}

/* user32!GetClassNameA: the ANSI form of GetClassNameW (ss_win.c). The window's class name is copied as ANSI text, which this runtime does not convert
 * here: a documented exception (as AppendMenuA). */
void ss_imp_GetClassNameA(void)
{
    FAIL(ERROR_CALL_NOT_IMPLEMENTED, 0);
}

/* user32!GetWindowLongW/A and SetWindowLongW/A: the 32-bit forms of the pointer-sized calls. The index and the new value are LONG (sign-extended), and the
 * result is a LONG. The same window table answers them as GetWindowLongPtrW and SetWindowLongPtrW. */
void ss_imp_GetWindowLongW(void)
{
    R[2] = (uint64_t)(int64_t)(int32_t)R[2];
    ss_imp_GetWindowLongPtrW();
    R[0] = (uint64_t)(int64_t)(int32_t)R[0];
}

void ss_imp_GetWindowLongA(void)
{
    ss_imp_GetWindowLongW();
}

void ss_imp_SetWindowLongW(void)
{
    R[2] = (uint64_t)(int64_t)(int32_t)R[2];
    R[8] = (uint64_t)(int64_t)(int32_t)R[8];
    ss_imp_SetWindowLongPtrW();
    R[0] = (uint64_t)(int64_t)(int32_t)R[0];
}

void ss_imp_SetWindowLongA(void)
{
    ss_imp_SetWindowLongW();
}

void ss_imp_GetWindowLongPtrA(void)
{
    ss_imp_GetWindowLongPtrW();
}

void ss_imp_SetWindowLongPtrA(void)
{
    ss_imp_SetWindowLongPtrW();
}

/* user32!LoadCursorA: an integer resource (MAKEINTRESOURCE, the high word zero) is the same call as LoadCursorW. A name string is not read here. */
void ss_imp_LoadCursorA(void)
{
    if ((R[2] >> 16) != 0) {
        FAIL(ERROR_CALL_NOT_IMPLEMENTED, 0);
        return;
    }
    ss_imp_LoadCursorW();
}

/* The messages whose wParam or lParam points to a string (the Learn page of each message, the standard set below WM_USER): the A form passes
 * ANSI text, which the W functions read as UTF-16. The list is the messages of that kind that are posted or retrieved here; a message that
 * is not in it is passed on as the W form passes it. A message of the application (WM_USER and above) has the application's own layout. */
static int wf_string_message(uint32_t msg)
{
    switch (msg) {
    case 0x000C:   /* WM_SETTEXT */
    case 0x001A:   /* WM_SETTINGCHANGE, WM_WININICHANGE */
    case 0x001B:   /* WM_DEVMODECHANGE */
    case 0x004E:   /* WM_NOTIFY (the NMHDR and the text of its notification) */
    case 0x00C2:   /* EM_REPLACESEL */
    case 0x0143:   /* CB_ADDSTRING */
    case 0x014A:   /* CB_INSERTSTRING */
    case 0x0180:   /* LB_ADDSTRING */
    case 0x0181:   /* LB_INSERTSTRING */
        return 1;
    default:
        return 0;
    }
}

/* user32!PeekMessageA and PostMessageA: the MSG and the message have the same layout in the A and the W form. A message of wf_string_message
 * is not answered: PostMessageA fails with ERROR_CALL_NOT_IMPLEMENTED (nothing is posted). PeekMessageA stops the run when the message it
 * retrieves is one: the message has already left the queue (PM_REMOVE) when the check runs, so no failure value can be returned for it. */
void ss_imp_PeekMessageA(void)
{
    uint64_t msg = R[1];

    ss_imp_PeekMessageW();
    if (R[0] != 0 && wf_string_message((uint32_t)ss_ld(msg + WF_MSG_MESSAGE_OFF, 4)))
        ss_stop("PeekMessageA", "the message retrieved is a string message (ANSI text in the A form, not converted): not answered");
}

void ss_imp_PostMessageA(void)
{
    if (wf_string_message((uint32_t)R[2])) {
        FAIL(ERROR_CALL_NOT_IMPLEMENTED, 0);
        return;
    }
    ss_imp_PostMessageW();
}

/* user32!SetWindowsHookExA: the hook kinds and checks are SetWindowsHookExW's (ss_win.c answers WH_MOUSE, WH_KEYBOARD and WH_CALLWNDPROC only).
 * The messages that a WH_CALLWNDPROC hook receives are not filtered by wf_string_message: the hook is called with the message the sender gave,
 * so an ANSI string message through such a hook is not converted here. */
void ss_imp_SetWindowsHookExA(void)
{
    ss_imp_SetWindowsHookExW();
}

/* user32!RegisterClipboardFormatA: the format name is ANSI text. It is not converted here (the code page is not modelled; the W form, in
 * ss_user_nowin.c, reads the UTF-16 name). A documented exception: the call fails with ERROR_CALL_NOT_IMPLEMENTED. */
void ss_imp_RegisterClipboardFormatA(void)
{
    FAIL(ERROR_CALL_NOT_IMPLEMENTED, 0);
}

/* user32!SystemParametersInfoA: the action decides the layout of pvParam. SPI_GETICONTITLELOGFONT and SPI_GETNONCLIENTMETRICS fill a structure
 * whose ANSI form is shorter (the LOGFONTA face name, the NONCLIENTMETRICSA fonts): the W answer would overrun it, so they fail with
 * ERROR_CALL_NOT_IMPLEMENTED (a documented exception). Every other action has no text in pvParam: the call is SystemParametersInfoW's. */
void ss_imp_SystemParametersInfoA(void)
{
    uint32_t action = (uint32_t)R[1];

    if (action == SS_SPI_GETICONTITLELOGFONT || action == SS_SPI_GETNONCLIENTMETRICS) {
        FAIL(ERROR_CALL_NOT_IMPLEMENTED, 0);
        return;
    }
    ss_imp_SystemParametersInfoW();
}

void ss_imp_TrackMouseEvent(void)
{
    FAIL(ERROR_CALL_NOT_IMPLEMENTED, 0);
}

/* user32!IsProcessDPIAware: BOOL f(void). The process is not DPI aware (no manifest asks for it): FALSE. */
void ss_imp_IsProcessDPIAware(void)
{
    R[0] = 0;
}

/* The touch and gesture functions: no touch or gesture device here. The BOOL ones fail with ERROR_CALL_NOT_IMPLEMENTED, the HRESULT ones answer E_NOTIMPL,
 * and a gesture handle never exists (ERROR_INVALID_HANDLE). */
void ss_imp_CloseGestureInfoHandle(void)
{
    FAIL(ERROR_INVALID_HANDLE, 0);
}

void ss_imp_GetGestureInfo(void)
{
    FAIL(ERROR_CALL_NOT_IMPLEMENTED, 0);
}

void ss_imp_SetGestureConfig(void)
{
    FAIL(ERROR_CALL_NOT_IMPLEMENTED, 0);
}

void ss_imp_RegisterTouchWindow(void)
{
    FAIL(ERROR_CALL_NOT_IMPLEMENTED, 0);
}

void ss_imp_EvaluateProximityToRect(void)
{
    R[0] = SS_HR_E_NOTIMPL;
}

void ss_imp_PackTouchHitTestingProximityEvaluation(void)
{
    R[0] = SS_HR_E_NOTIMPL;
}

void ss_imp_RegisterTouchHitTestingWindow(void)
{
    R[0] = SS_HR_E_NOTIMPL;
}

/* ---- uxtheme, version, winmm, wtsapi32 ---- */

/* uxtheme!BeginBufferedPaint: no paint buffer is made here, so the answer is NULL (the page: "If the function fails, the return value is NULL") and the caller
 * paints into its own DC. The other buffer functions take a NULL buffer, which is an invalid argument. */
void ss_imp_BeginBufferedPaint(void)
{
    FAIL(ERROR_CALL_NOT_IMPLEMENTED, 0);
}

void ss_imp_BufferedPaintSetAlpha(void)
{
    R[0] = SS_HR_E_INVALIDARG;
}

void ss_imp_EndBufferedPaint(void)
{
    R[0] = SS_HR_E_INVALIDARG;
}

/* uxtheme!BufferedPaintUnInit: nothing was set up for a paint buffer, so the uninitialise succeeds (S_OK). */
void ss_imp_BufferedPaintUnInit(void)
{
    R[0] = 0;
}

/* version!VerQueryValueA: the ANSI form of the version-resource query (VerQueryValueW is ss_vfs.c's): not answered here. */
void ss_imp_VerQueryValueA(void)
{
    FAIL(ERROR_CALL_NOT_IMPLEMENTED, 0);
}

/* winmm!timeSetEvent: the page answers the timer identifier, or NULL on failure. No timer is run here, so NULL. winmm!timeKillEvent: no timer was made,
 * so every identifier is invalid (MMSYSERR_INVALPARAM). */
void ss_imp_timeSetEvent(void)
{
    R[0] = 0;
}

void ss_imp_timeKillEvent(void)
{
    R[0] = MMSYSERR_INVALPARAM;
}

/* wtsapi32!WTSUnRegisterSessionNotification: no session notification was registered (no terminal services here): FALSE. */
void ss_imp_WTSUnRegisterSessionNotification(void)
{
    FAIL(ERROR_CALL_NOT_IMPLEMENTED, 0);
}

/* user32!wsprintfW: int f(LPWSTR buf, LPCWSTR fmt, ...). Learn: the function copies the formatted text to buf, with a terminating null, and returns the
 * number of characters copied without it. The variadic arguments start at the third (ss_arg(3) is r8). The conversions answered: %d %i %u %x %X %c %s, with
 * the flags '-' and '0', a width, and the length modifiers h and l (read and ignored). %s takes a UTF-16 string (wsprintfW's form). A NULL format, and any
 * other conversion or flag, stops by name (the same as FormatMessageW's unanswered flags). The UTF-16 literals of FLEX_x64.dll contain %p, %.8X and
 * %In, which this does not answer; whether FLEX passes them to wsprintfW is not shown (they may be the Format strings of its Delphi code), so
 * the stop stays. */
struct wf_out {
    uint64_t buf;
    uint64_t n;
};

static void wf_put(struct wf_out *o, uint16_t c)
{
    ss_st(o->buf + 2u * o->n, 2, c);
    o->n++;
}

static void wf_stop(const char *why) __attribute__((noreturn));
static void wf_stop(const char *why)
{
    ss_stop("wsprintfW", why);
}

/* Fills from `len` units up to `width` units. */
static void wf_pad(struct wf_out *o, unsigned len, unsigned width, uint16_t fill)
{
    for (; len < width; len++) wf_put(o, fill);
}

/* An ASCII text of a number or a name, in the flags' form: '-' pads on the right, '0' pads with zeros after a sign. */
static void wf_text(struct wf_out *o, const char *s, unsigned width, int left, int zero)
{
    unsigned len = (unsigned)strlen(s), k;

    if (left) {
        for (k = 0; s[k]; k++) wf_put(o, (uint16_t)(unsigned char)s[k]);
        wf_pad(o, len, width, ' ');
        return;
    }
    if (!zero) {
        wf_pad(o, len, width, ' ');
        for (k = 0; s[k]; k++) wf_put(o, (uint16_t)(unsigned char)s[k]);
        return;
    }
    if (s[0] == '-') {
        wf_put(o, '-');
        s++;
    }
    wf_pad(o, len, width, '0');
    for (k = 0; s[k]; k++) wf_put(o, (uint16_t)(unsigned char)s[k]);
}

void ss_imp_wsprintfW(void)
{
    struct wf_out o = { R[1], 0 };
    uint64_t fmt = R[2];
    unsigned ai = 3, width;
    int left, zero;
    uint64_t k = 0;

    if (fmt == 0) wf_stop("a NULL format");
    for (;;) {
        uint16_t c = (uint16_t)ss_ld(fmt + 2u * k, 2);
        char num[32];

        k++;
        if (c == 0) break;
        if (c != '%') {
            wf_put(&o, c);
            continue;
        }
        left = 0;
        zero = 0;
        for (;;) {
            c = (uint16_t)ss_ld(fmt + 2u * k, 2);
            if (c == '-') left = 1;
            else if (c == '0') zero = 1;
            else break;
            k++;
        }
        width = 0;
        while (c >= '0' && c <= '9') {
            width = width * 10u + (c - '0');
            k++;
            c = (uint16_t)ss_ld(fmt + 2u * k, 2);
        }
        while (c == 'h' || c == 'l') {
            k++;
            c = (uint16_t)ss_ld(fmt + 2u * k, 2);
        }
        k++;
        switch (c) {
        case '%':
            wf_put(&o, '%');
            break;
        case 'd':
        case 'i':
            snprintf(num, sizeof num, "%d", (int32_t)ss_arg(ai++));
            wf_text(&o, num, width, left, zero);
            break;
        case 'u':
            snprintf(num, sizeof num, "%u", (uint32_t)ss_arg(ai++));
            wf_text(&o, num, width, left, zero);
            break;
        case 'x':
            snprintf(num, sizeof num, "%x", (uint32_t)ss_arg(ai++));
            wf_text(&o, num, width, left, zero);
            break;
        case 'X':
            snprintf(num, sizeof num, "%X", (uint32_t)ss_arg(ai++));
            wf_text(&o, num, width, left, zero);
            break;
        case 'c':
            if (!left) wf_pad(&o, 1, width, ' ');
            wf_put(&o, (uint16_t)ss_arg(ai++));
            if (left) wf_pad(&o, 1, width, ' ');
            break;
        case 's': {
            uint64_t p = ss_arg(ai++);
            uint64_t len = 0, j;

            if (p == 0) {
                wf_text(&o, "(null)", width, left, 0);
                break;
            }
            while (ss_ld(p + 2u * len, 2) != 0) len++;
            if (!left) wf_pad(&o, (unsigned)len, width, ' ');
            for (j = 0; j < len; j++) wf_put(&o, (uint16_t)ss_ld(p + 2u * j, 2));
            if (left) wf_pad(&o, (unsigned)len, width, ' ');
            break;
        }
        default:
            wf_stop("a conversion that is not answered");
        }
    }
    ss_st(o.buf + 2u * o.n, 2, 0);
    R[0] = o.n;
}
