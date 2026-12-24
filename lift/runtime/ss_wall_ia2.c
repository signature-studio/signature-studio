/* Walls of the second wave of user operations (decision 0191, PROVISIONAL). See ss_wall_ia2.h. */
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_imports.h"
#include "ss_env.h"
#include "ss_realmod.h"
#include "ss_wall_ia2.h"
#include "ss_open_url.h"
#include "ss_win.h"
#include "ss_thread.h"
#include "ss_input.h"
#include "ss_gdc.h"
#include "ss_locale.h"

/* ---- user32!GetKeyNameTextW (wall ia2-W18) ----
 * Learn (winuser.h, "GetKeyNameTextW function"): lParam "the second parameter of the keyboard message": bits 16-23 the scan code, bit 24 "whether the key is an extended key, such as the right-hand ALT and CTRL
 * keys", bit 25 a "do not care" bit that "the application calling this function sets ... to indicate that the function should not distinguish between left and right CTRL and SHIFT keys, for example"; lpString
 * receives "a null-terminated string", the return value is "the length of the string, in characters, not counting the terminating null character", 0 on failure. Remarks: "The format of the key-name string depends
 * on the current keyboard layout. The keyboard layout maintains a list of names in the form of character strings for keys with names longer than a single character ... The name of a character key is the character
 * itself." The virtual machine's layout is the US layout (decision 0016, S-us-layout): the names are the strings of aKeyNames[] and aKeyNamesExt[] of Microsoft's sample layout kbdus.c (microsoft/Windows-driver-samples,
 * input/layout/kbdus/kbdus.c, "Only the names of Extended, NumPad, Dead and Non-Printable keys are here. (Keys producing printable characters are named by that character)"; MS-PL; the file read for this decision has
 * SHA-256 5a271ed235e0034fd4be0d919e22d90d795fc1a4cc07f44f749f0d4375fc3f96). A key that produces a character is named by the character it produces without a modifier (a letter: the upper case letter, Learn: "Character keys that
 * are mapped to the 'A'..'Z' virtual-key codes are translated to the ... characters 'A'..'Z'"; a digit or an OEM key: the column "no modifier" of kbdus.c's aVkToWch2 / aVkToWch3 / aVkToWch4). The scan code of each such
 * key is the one MapVirtualKeyW of ss_input.c gives (set 1; the printable block of the PC keyboard, S-ia2-scan-set1: not read from a Microsoft page here, it is the table ss_input.c already uses).
 * Choices without a source (S-ia2-keyname-*): (1) the "do not care" bit makes the right Ctrl / Shift / Alt (scan 0x1D, 0x2A, 0x36, 0x38, extended or not) answer the name of the left key ("Ctrl", "Shift", "Alt"); the page
 * names Ctrl and Shift, Alt by analogy; (2) a key that has no name in these tables (and no character) stops by name: the page gives no failure code for it; (3) a buffer that cannot hold the name and its terminating NUL
 * stops by name: the page says only that the parameter "should be equal to the size of the buffer". */
typedef struct { uint8_t scan; const char *name; } keyname_t;
static const keyname_t names_plain[] = {
    { 0x01, "Esc" }, { 0x0e, "Backspace" }, { 0x0f, "Tab" }, { 0x1c, "Enter" }, { 0x1d, "Ctrl" }, { 0x2a, "Shift" }, { 0x36, "Right Shift" }, { 0x37, "Num *" }, { 0x38, "Alt" }, { 0x39, "Space" },
    { 0x3a, "Caps Lock" }, { 0x3b, "F1" }, { 0x3c, "F2" }, { 0x3d, "F3" }, { 0x3e, "F4" }, { 0x3f, "F5" }, { 0x40, "F6" }, { 0x41, "F7" }, { 0x42, "F8" }, { 0x43, "F9" }, { 0x44, "F10" },
    { 0x45, "Pause" }, { 0x46, "Scroll Lock" }, { 0x47, "Num 7" }, { 0x48, "Num 8" }, { 0x49, "Num 9" }, { 0x4a, "Num -" }, { 0x4b, "Num 4" }, { 0x4c, "Num 5" }, { 0x4d, "Num 6" }, { 0x4e, "Num +" },
    { 0x4f, "Num 1" }, { 0x50, "Num 2" }, { 0x51, "Num 3" }, { 0x52, "Num 0" }, { 0x53, "Num Del" }, { 0x54, "Sys Req" }, { 0x57, "F11" }, { 0x58, "F12" }, { 0x7c, "F13" }, { 0x7d, "F14" }, { 0x7e, "F15" },
    { 0x7f, "F16" }, { 0x80, "F17" }, { 0x81, "F18" }, { 0x82, "F19" }, { 0x83, "F20" }, { 0x84, "F21" }, { 0x85, "F22" }, { 0x86, "F23" }, { 0x87, "F24" },
};
static const keyname_t names_ext[] = {
    { 0x1c, "Num Enter" }, { 0x1d, "Right Ctrl" }, { 0x35, "Num /" }, { 0x37, "Prnt Scrn" }, { 0x38, "Right Alt" }, { 0x45, "Num Lock" }, { 0x46, "Break" }, { 0x47, "Home" }, { 0x48, "Up" }, { 0x49, "Page Up" },
    { 0x4b, "Left" }, { 0x4d, "Right" }, { 0x4f, "End" }, { 0x50, "Down" }, { 0x51, "Page Down" }, { 0x52, "Insert" }, { 0x53, "Delete" }, { 0x54, "<00>" }, { 0x56, "Help" }, { 0x5b, "Left Windows" },
    { 0x5c, "Right Windows" }, { 0x5d, "Application" },
};
/* scan 0x02.. : the character of the key without a modifier (US layout) */
static const char main_row_1[] = "1234567890-=";          /* 0x02 .. 0x0D */
static const char main_row_2[] = "QWERTYUIOP[]";          /* 0x10 .. 0x1B */
static const char main_row_3[] = "ASDFGHJKL;'`";          /* 0x1E .. 0x29 */
static const char main_row_4[] = "ZXCVBNM,./";            /* 0x2C .. 0x35 */

static int key_char(unsigned scan)
{
    if (scan >= 0x02 && scan <= 0x0d) return main_row_1[scan - 0x02];
    if (scan >= 0x10 && scan <= 0x1b) return main_row_2[scan - 0x10];
    if (scan >= 0x1e && scan <= 0x29) return main_row_3[scan - 0x1e];
    if (scan == 0x2b) return '\\';
    if (scan >= 0x2c && scan <= 0x35) return main_row_4[scan - 0x2c];
    return 0;
}

void ss_imp_GetKeyNameTextW(void)
{
    static const char api[] = "GetKeyNameTextW";
    uint32_t lp = (uint32_t)R[1];
    uint64_t buf = R[2];
    int32_t cch = (int32_t)R[8];
    unsigned scan = (lp >> 16) & 0xFFu, ext = (lp >> 24) & 1u, dontcare = (lp >> 25) & 1u;
    const char *name = NULL;
    char one[2] = { 0, 0 };
    size_t i, n;

    if (dontcare && (scan == 0x1d || scan == 0x2a || scan == 0x36 || scan == 0x38)) {
        name = scan == 0x1d ? "Ctrl" : scan == 0x38 ? "Alt" : "Shift";
    } else if (ext) {
        for (i = 0; i < sizeof names_ext / sizeof names_ext[0]; i++) if (names_ext[i].scan == scan) name = names_ext[i].name;
    } else {
        for (i = 0; i < sizeof names_plain / sizeof names_plain[0]; i++) if (names_plain[i].scan == scan) name = names_plain[i].name;
        if (name == NULL && key_char(scan)) { one[0] = (char)key_char(scan); name = one; }
    }
    if (name == NULL) ss_stop(api, "the scan code / extended flag has no name in the tables of the US layout (kbdus.c) and produces no character here: the page gives no failure code");
    if (buf == 0) ss_stop(api, "lpString is NULL: the page gives no behaviour");
    n = strlen(name);
    if (cch < 0 || (size_t)cch < n + 1) ss_stop(api, "cchSize cannot hold the key name and its NUL: the page gives no behaviour");
    for (i = 0; i < n; i++) ss_st(buf + 2 * i, 2, (uint8_t)name[i]);
    ss_st(buf + 2 * n, 2, 0);
    R[0] = n;
}


/* ---- kernel32!LoadLibraryW with a relative path (wall ia2-W21: the channel rack's settings icon asks for "Python\\Python312.dll") ----
 * Learn (LoadLibraryW): a relative name with a path is searched by the standard search order; "If the function fails, the return value is NULL. To get extended error information, call GetLastError"; System Error Codes:
 * ERROR_MOD_NOT_FOUND 126 "The specified module could not be found." The product's installer does not hold Python312.dll (docs/investigations/external-modules-usage.md, section 3: python312.dll, "Python\" prepended: no
 * EXTRACTFILE entry), the virtual volume holds no module file, so the module is not found: NULL and 126. Only the names of this list are answered so; any other name with a path stops as before (S-ia2-loadlib-path:
 * a CHOICE of the list; a real machine that has the file would load a third-party module that is not lifted). (Decision 0284: no longer behind the layer-4 marker row; every shipped configuration had it.) */
int ss_ia2_path_absent(const uint16_t *u, size_t n)
{
    static const char *const absent[] = { "python\\python312.dll" };
    size_t k, i;

    for (k = 0; k < sizeof absent / sizeof absent[0]; k++) {
        size_t m = strlen(absent[k]);
        if (n != m) continue;
        for (i = 0; i < m; i++) {
            uint16_t c = u[i];
            if (c >= 'A' && c <= 'Z') c = (uint16_t)(c - 'A' + 'a');
            if (c != (uint16_t)(unsigned char)absent[k][i]) break;
        }
        if (i == m) return 1;
    }
    return 0;
}

/* ---- user32!MessageBoxW (wall ia2-W28: Tools > Riff machine) ----
 * int f(HWND hWnd rcx, LPCWSTR lpText rdx, LPCWSTR lpCaption r8, UINT uType r9d). Learn (winuser.h, "MessageBox function"): "Displays a modal dialog box that contains a system icon, a set of buttons, and a brief
 * application-specific message"; uType: the buttons MB_OK 0x0, MB_OKCANCEL 0x1, MB_ABORTRETRYIGNORE 0x2, MB_YESNOCANCEL 0x3, MB_YESNO 0x4, MB_RETRYCANCEL 0x5, MB_CANCELTRYCONTINUE 0x6 (+ MB_HELP 0x4000 adds Help); the default
 * button MB_DEFBUTTON1 0x0, MB_DEFBUTTON2 0x100, MB_DEFBUTTON3 0x200, MB_DEFBUTTON4 0x300; the return value is the ID of the button the user chose: IDOK 1, IDCANCEL 2, IDABORT 3, IDRETRY 4, IDIGNORE 5, IDYES 6, IDNO 7, IDHELP 9,
 * IDTRYAGAIN 10, IDCONTINUE 11. The buttons of each type, in the order they are shown, are the ones the Remarks and the constant list give. A default-button index beyond the buttons of the type is the first button (the pages give no rule).
 * Learn (MessageBox, hWnd): the owner window is disabled while the box is shown and enabled again when it closes; a NULL hWnd is left as it is, and so is a window that is already disabled.
 * Issue #2566 (S-msgbox-host; S-msgbox-look: CHOICES WITHOUT A SOURCE for the look, the page gives no layout): the box is a host window of ss_win.c (ss_win_host_create), owned by hWnd, with no guest window procedure and the caption as its window text (the window table lists it as the title). Its frame, caption,
 * text (one line per "\n", not wrapped) and buttons are drawn with the GDI of ss_gdi.c. The box waits in the cooperative loop of ss_win_drag_next_msg / ss_win_drag_dispatch, so the audio and the other threads go on: a message of another
 * window is dispatched as it is. The answer: a left click on a button (the press and the release on the same button, as a push button answers; a release elsewhere answers nothing), Enter = the default button, Escape = IDCANCEL, else IDNO, else IDOK (a type with none of the three ignores Escape). The box has the keyboard focus while it is shown, and the window that had it gets it back when the box closes. Tab moves the focus to the next button (after the last one, the first; the page gives no rule) and Space answers the focused button, which starts on the default button (Issue #2518). Tab and Space are key-down messages only, so Alt+Tab and Alt+Space stay with the system. The focused button has a 1-pixel frame inside its edge (a CHOICE: the page gives no look). The MB_HELP button is not modelled.
 * An OS worker thread (ss_is_os_worker: an audio thread that ss_thread_spawn_os made a pthread) cannot make the box: the window table belongs to the owner thread (thread 0). The box is sent to thread 0
 * instead (message_box_on_worker): the worker waits for the answer, which is the ID of the button, as a blocked Win32 call does. Without a thread scheduler nothing can be sent: the answer is 0 (failure) and one line goes to stderr.
 * The engine's notice (ss_msgbox_notice) is not sent: an audio thread does not wait for a box, and it is written to stderr instead.
 * The last error is not touched. */
static void msg_ascii(char *out, size_t cap, uint64_t p)
{
    size_t i = 0;

    if (p == 0) { snprintf(out, cap, "(NULL)"); return; }
    for (; i + 1 < cap; i++) {
        uint16_t c = (uint16_t)ss_ld(p + 2 * i, 2);
        if (c == 0) break;
        out[i] = c >= 0x20 && c < 0x7f ? (char)c : (c == '\n' ? '/' : '?');
    }
    out[i] = 0;
}

/* ---- the box (Issue #2566): see the comment of ss_imp_MessageBoxW ----
 * The limits are CHOICES (the page gives none): a text is cut at MB_TEXT_MAX units, a caption at MB_CAP_MAX, and the lines after the MB_LINES_MAX-th are not drawn (no marker is shown). */
#define MB_TEXT_MAX 1024u
#define MB_CAP_MAX 256u
#define MB_LINES_MAX 16u
#define MB_W 420
#define MB_CAP_H 24
#define MB_LINE_H 18
#define MB_BODY_TOP 12
#define MB_BTN_W 84
#define MB_BTN_H 26
#define MB_BTN_GAP 8
#define MB_PAD 12
#define MB_CHAR_W 7
#define MB_WM_PAINT 0x000Fu
#define MB_WM_KEYDOWN 0x0100u
#define MB_WM_SYSKEYDOWN 0x0104u  /* the same keys with Alt held (ss_input.c translate_key) */
#define MB_WM_LBUTTONDOWN 0x0201u
#define MB_WM_LBUTTONUP 0x0202u
#define MB_VK_RETURN 0x0Du
#define MB_VK_ESCAPE 0x1Bu
#define MB_VK_TAB 0x09u
#define MB_VK_SPACE 0x20u
#define MB_BRUSH_WHITE 0u     /* GetStockObject: WHITE_BRUSH */
#define MB_BRUSH_LTGRAY 1u    /* LTGRAY_BRUSH */
#define MB_BRUSH_BLACK 4u     /* BLACK_BRUSH */

extern void ss_imp_GetDC(void) __attribute__((weak));
extern void ss_imp_ReleaseDC(void) __attribute__((weak));
extern void ss_imp_GetStockObject(void) __attribute__((weak));
extern void ss_imp_FillRect(void) __attribute__((weak));
extern void ss_imp_TextOutW(void) __attribute__((weak));

/* the buttons of each type (MB_OK ... MB_CANCELTRYCONTINUE) in the order they are shown, and their count */
static const uint8_t mb_btn[7][3] = { { 1, 0, 0 }, { 1, 2, 0 }, { 3, 4, 5 }, { 6, 7, 2 }, { 6, 7, 0 }, { 4, 2, 0 }, { 2, 10, 11 } };
static const uint8_t mb_nbtn[7] = { 1, 2, 3, 3, 2, 2, 3 };

typedef struct {
    uint32_t kind, def, focus, nlines, h;
    uint32_t ls[MB_LINES_MAX], ln[MB_LINES_MAX];    /* line k is the units [ls[k], ls[k] + ln[k]) of the text */
} mb_box;

static const char *mb_label(uint32_t id)
{
    switch (id) {
    case 1: return "OK";
    case 2: return "Cancel";
    case 3: return "Abort";
    case 4: return "Retry";
    case 5: return "Ignore";
    case 6: return "Yes";
    case 7: return "No";
    case 10: return "Try Again";
    default: return "Continue";
    }
}

/* the answer of Escape: IDCANCEL, else IDNO, else IDOK; 0 when the type has none of the three */
static uint32_t mb_escape_id(uint32_t kind)
{
    static const uint32_t want[3] = { 2, 7, 1 };
    uint32_t k, n;

    for (k = 0; k < 3; k++) {
        for (n = 0; n < mb_nbtn[kind]; n++) if (mb_btn[kind][n] == want[k]) return want[k];
    }
    return 0;
}

static size_t wlen(const uint16_t *s)
{
    size_t n = 0;

    while (s[n]) n++;
    return n;
}

/* a button label (ASCII, mb_label) as UTF-16 units; at most cap units are written */
static size_t mb_wide(uint16_t *out, size_t cap, const char *s)
{
    size_t i = 0;

    for (; i < cap && s[i] != '\0'; i++) out[i] = (uint16_t)(unsigned char)s[i];
    return i;
}

static void mb_layout(mb_box *b, uint32_t kind, uint32_t def, const uint16_t *text)
{
    size_t i = 0, start = 0;

    b->kind = kind;
    b->def = def;
    b->focus = def;
    b->nlines = 0;
    for (;;) {
        if (text[i] == '\n' || text[i] == 0) {
            if (b->nlines < MB_LINES_MAX) {
                b->ls[b->nlines] = (uint32_t)start;
                b->ln[b->nlines] = (uint32_t)(i - start);
                b->nlines++;
            }
            if (text[i] == 0) break;
            start = i + 1;
        }
        i++;
    }
    b->h = MB_CAP_H + MB_BODY_TOP + b->nlines * MB_LINE_H + MB_PAD + MB_BTN_H + MB_PAD;
}

static int mb_button_x(uint32_t kind, uint32_t i)
{
    int n = mb_nbtn[kind];
    int total = n * MB_BTN_W + (n - 1) * MB_BTN_GAP;

    return (MB_W - total) / 2 + (int)i * (MB_BTN_W + MB_BTN_GAP);
}

static int mb_button_y(const mb_box *b)
{
    return (int)b->h - MB_PAD - MB_BTN_H;
}

/* the ID of the button under the client point (x, y), 0 when there is none */
static uint32_t mb_hit(const mb_box *b, int x, int y)
{
    uint32_t i;

    for (i = 0; i < mb_nbtn[b->kind]; i++) {
        int bx = mb_button_x(b->kind, i), by = mb_button_y(b);

        if (x >= bx && x < bx + MB_BTN_W && y >= by && y < by + MB_BTN_H) return mb_btn[b->kind][i];
    }
    return 0;
}

static void mb_fill(uint64_t dc, uint64_t hbr, int l, int t, int r, int bt)
{
    static uint8_t rc[16];
    uint64_t prc = (uint64_t)(uintptr_t)rc;

    ss_st(prc, 4, (uint32_t)l);
    ss_st(prc + 4, 4, (uint32_t)t);
    ss_st(prc + 8, 4, (uint32_t)r);
    ss_st(prc + 12, 4, (uint32_t)bt);
    R[1] = dc;
    R[2] = prc;
    R[8] = hbr;
    ss_imp_FillRect();
}

/* the 1-pixel frame of the rectangle [l, t, r, bt): four fills of the brush */
static void mb_frame(uint64_t dc, uint64_t hbr, int l, int t, int r, int bt)
{
    mb_fill(dc, hbr, l, t, r, t + 1);
    mb_fill(dc, hbr, l, bt - 1, r, bt);
    mb_fill(dc, hbr, l, t, l + 1, bt);
    mb_fill(dc, hbr, r - 1, t, r, bt);
}

static void mb_text(uint64_t dc, int x, int y, const uint16_t *s, size_t n)
{
    static uint64_t frame[8];
    static uint16_t units[MB_TEXT_MAX + 1];
    uint64_t sv4 = R[4];

    memcpy(units, s, n * sizeof units[0]);
    units[n] = 0;
    memset(frame, 0, sizeof frame);
    frame[5] = n;   /* the fifth argument of TextOutW (cchString) is on the guest stack, at R[4] + 0x28 */
    R[4] = (uint64_t)(uintptr_t)frame;
    R[1] = dc;
    R[2] = (uint32_t)x;
    R[8] = (uint32_t)y;
    R[9] = (uint64_t)(uintptr_t)units;
    ss_imp_TextOutW();
    R[4] = sv4;
}

/* The paint of the box: the frame, the caption (in the caption bar), the lines of the text and the buttons, in this order. The registers of the caller are kept. No guest code runs in a paint, so the static
 * buffers of mb_fill and mb_text are never in use twice at once. */
static void mb_paint(const char *api, uint64_t host, const mb_box *b, const uint16_t *text, const uint16_t *cap)
{
    uint64_t sv[6] = { R[0], R[1], R[2], R[4], R[8], R[9] };
    uint64_t dc, white, ltgray, black;
    uint32_t i;

    if (!ss_imp_GetDC || !ss_imp_ReleaseDC || !ss_imp_GetStockObject || !ss_imp_FillRect || !ss_imp_TextOutW) ss_stop(api, "no GDI is linked (ss_gdi.c): the message box cannot be drawn");
    R[1] = host;
    ss_imp_GetDC();
    dc = R[0];
    R[1] = MB_BRUSH_WHITE;
    ss_imp_GetStockObject();
    white = R[0];
    R[1] = MB_BRUSH_LTGRAY;
    ss_imp_GetStockObject();
    ltgray = R[0];
    R[1] = MB_BRUSH_BLACK;
    ss_imp_GetStockObject();
    black = R[0];
    mb_fill(dc, black, 0, 0, MB_W, (int)b->h);
    mb_fill(dc, white, 1, 1, MB_W - 1, (int)b->h - 1);
    mb_fill(dc, ltgray, 1, 1, MB_W - 1, MB_CAP_H);
    mb_text(dc, 8, 4, cap, wlen(cap));
    for (i = 0; i < b->nlines; i++) mb_text(dc, 12, MB_CAP_H + MB_BODY_TOP + (int)i * MB_LINE_H, text + b->ls[i], b->ln[i]);
    for (i = 0; i < mb_nbtn[b->kind]; i++) {
        int bx = mb_button_x(b->kind, i), by = mb_button_y(b);
        const char *lab = mb_label(mb_btn[b->kind][i]);
        uint16_t u[24];
        size_t n = mb_wide(u, sizeof u / sizeof u[0], lab);

        mb_fill(dc, black, bx - 1, by - 1, bx + MB_BTN_W + 1, by + MB_BTN_H + 1);
        mb_fill(dc, ltgray, bx, by, bx + MB_BTN_W, by + MB_BTN_H);
        if (i == b->focus) mb_frame(dc, black, bx + 3, by + 3, bx + MB_BTN_W - 3, by + MB_BTN_H - 3);
        mb_text(dc, bx + (MB_BTN_W - (int)n * MB_CHAR_W) / 2, by + (MB_BTN_H - 14) / 2, u, n);
    }
    R[1] = host;
    R[2] = dc;
    ss_imp_ReleaseDC();
    R[0] = sv[0];
    R[1] = sv[1];
    R[2] = sv[2];
    R[4] = sv[3];
    R[8] = sv[4];
    R[9] = sv[5];
}

/* what a box's host window shows: the box, its text and its caption (the painter of ss_win_host_create gets it as its context). The window keeps the pointer for as long as it lives, so the view is a heap block of its own
 * (message_box), and the text and the caption are copies: the guest's strings are not kept. */
typedef struct { mb_box b; uint16_t text[MB_TEXT_MAX + 1], cap[MB_CAP_MAX + 1]; } mb_view;

static void mb_paint_host(const char *api, uint64_t host, void *ctx)
{
    const mb_view *v = ctx;

    mb_paint(api, host, &v->b, v->text, v->cap);
}

/* a window of the table that is not destroyed (ss_win_get finds a destroyed one too, with live 0) */
static int mb_live(uint64_t h)
{
    ss_win_view v;

    return ss_win_get(h, &v) && v.live;
}

/* The modal loop: the host window of the box is made, the box is activated and takes the keyboard focus (the focus it replaces is kept for the exit), the owner is disabled (when it is a window that is enabled), and
 * the messages are retrieved cooperatively until a button is chosen. Messages of other windows go to ss_win_drag_dispatch as they are. A quit (WM_QUIT), or the loss of the host (a guest procedure that runs in the loop
 * destroyed the owner, and the host with it), ends the box with the Escape answer (or the default button). A button is pressed by a WM_LBUTTONDOWN on it (pressed) and answered by the WM_LBUTTONUP on the same button only. Tab moves the focus (a repaint, ss_win_host_invalidate) and Space answers the focused button (Issue #2518). On exit the owner is enabled, the host is destroyed and the focus goes back to the window that had it when it is still
 * live. The state is local to the call: a box may be shown inside another (a message of the outer box's loop may run a guest window procedure that calls MessageBox). A WM_PAINT goes to ss_win_drag_dispatch, whichever window it is for:
 * a host window is painted by its own box (mb_paint_host), so an outer box that has not been painted yet is painted by the nested loop too. */
static uint32_t mb_run(const char *api, uint64_t owner, mb_view *view)
{
    mb_box *b = &view->b;
    ss_win_view ov;
    uint64_t host, disabled = 0, prev;
    uint32_t answer = mb_escape_id(b->kind), pressed = 0;
    int done = 0;
    int32_t x = (SS_GDC_HORZRES - MB_W) / 2, y = (SS_GDC_VERTRES - (int32_t)b->h) / 2;

    if (answer == 0) answer = mb_btn[b->kind][b->def];
    host = ss_win_host_create(api, owner, x, y, MB_W, (int32_t)b->h, mb_paint_host, view);
    ss_win_host_set_text(host, view->cap);
    ss_win_input_activate(api, host, 1u);
    prev = ss_win_host_focus(api, host);
    if (owner != 0 && ss_win_get(owner, &ov) && ov.live && !(ov.style & SS_WS_DISABLED)) disabled = owner;
    if (disabled) ss_win_host_enable(disabled, 0);
    while (!done && mb_live(host)) {
        ss_win_drag_msg m;
        uint32_t id = 0;

        if (!ss_win_drag_next_msg(api, &m)) break;
        if (m.hwnd != host || m.msg == MB_WM_PAINT) {
            ss_win_drag_dispatch(api, &m);
            continue;
        }
        if (m.msg == MB_WM_LBUTTONDOWN) {
            pressed = mb_hit(b, (int16_t)(m.lp & 0xFFFFu), (int16_t)((m.lp >> 16) & 0xFFFFu));
        } else if (m.msg == MB_WM_LBUTTONUP) {
            uint32_t up = mb_hit(b, (int16_t)(m.lp & 0xFFFFu), (int16_t)((m.lp >> 16) & 0xFFFFu));

            if (up != 0 && up == pressed) id = up;
            pressed = 0;
        } else if ((m.msg == MB_WM_KEYDOWN || m.msg == MB_WM_SYSKEYDOWN) && (m.wp & 0xFFFFu) == MB_VK_RETURN) {
            id = mb_btn[b->kind][b->def];
        } else if ((m.msg == MB_WM_KEYDOWN || m.msg == MB_WM_SYSKEYDOWN) && (m.wp & 0xFFFFu) == MB_VK_ESCAPE) {
            id = mb_escape_id(b->kind);
        } else if (m.msg == MB_WM_KEYDOWN && (m.wp & 0xFFFFu) == MB_VK_TAB) {
            b->focus = (b->focus + 1) % mb_nbtn[b->kind];
            ss_win_host_invalidate(host);
        } else if (m.msg == MB_WM_KEYDOWN && (m.wp & 0xFFFFu) == MB_VK_SPACE) {
            id = mb_btn[b->kind][b->focus];
        }
        if (id != 0) {
            answer = id;
            done = 1;
        }
    }
    if (disabled && mb_live(disabled)) ss_win_host_enable(disabled, 1);
    if (mb_live(host)) ss_win_host_destroy(host);
    if (prev != 0) ss_win_host_focus(api, prev);
    return answer;
}

/* the request an OS worker sends to the owner thread (message_box_on_worker): the strings stay on the worker's stack, which holds until the answer is given */
typedef struct {
    const char *api;
    uint64_t owner;
    uint32_t type;
    const uint16_t *text, *cap;
} mb_request;

static uint32_t message_box(const char *api, uint64_t owner, uint32_t type, const uint16_t *text, const uint16_t *cap);

/* the box of a guest call on an OS worker thread: a request with no window is sent to thread 0, which shows the box in its own message retrieval (ss_win_process_sent -> ss_msgbox_serve_sent)
 * and returns the answer through the sent message; the worker is blocked until then (ss_thread_wait_sent). A button set the page does not list is refused here (0 and a stderr line), since the owner thread would stop the run for it. */
static uint32_t message_box_on_worker(const char *api, uint64_t owner, uint32_t type, const uint16_t *text, const uint16_t *cap)
{
    mb_request req = { api, owner, type, text, cap };
    ss_sent sm;

    if ((type & 0xFu) > 6) {
        fprintf(stderr, "fle: %s not shown (uType holds a button set that the page does not list)\n", api);
        return 0;
    }
    if (!ss_thread_send || !ss_thread_wait_sent) {
        fprintf(stderr, "fle: %s not shown (an OS worker thread cannot make the owner's window, and no thread scheduler is linked to send the box to the owner thread)\n", api);
        return 0;
    }
    memset(&sm, 0, sizeof sm);
    sm.lp = (uint64_t)(uintptr_t)&req;
    ss_thread_send(0u, &sm);
    ss_thread_wait_sent(api, &sm, 0u);
    return (uint32_t)sm.result;
}

static uint32_t message_box(const char *api, uint64_t owner, uint32_t type, const uint16_t *text, const uint16_t *cap)
{
    uint32_t kind = type & 0xFu, def = (type >> 8) & 3u, answer;
    mb_view *view;

    if (ss_is_os_worker) return message_box_on_worker(api, owner, type, text, cap);
    if (kind > 6) ss_stop(api, "uType holds a button set that the page does not list");
    if (def >= mb_nbtn[kind]) def = 0;
    view = malloc(sizeof *view);
    if (view == NULL) ss_stop(api, "out of memory");
    memcpy(view->text, text, sizeof view->text);
    memcpy(view->cap, cap, sizeof view->cap);
    mb_layout(&view->b, kind, def, view->text);
    answer = mb_run(api, owner, view);
    free(view);
    return answer;
}

/* a guest string of MessageBoxW (UTF-16 units, at most cap; NULL is the empty text) */
static void wide_read(uint16_t *out, size_t cap, uint64_t p)
{
    size_t i = 0;

    for (; p != 0 && i < cap; i++) {
        uint16_t c = (uint16_t)ss_ld(p + 2u * i, 2);

        if (c == 0) break;
        out[i] = c;
    }
    out[i] = 0;
}

/* a guest string of MessageBoxA: its ANSI bytes up to the NUL (at most cap of them), converted in CP_ACP as MultiByteToWideChar converts them (ss_acp_to_wide, ss_locale.c) */
static void ansi_read(uint16_t *out, size_t cap, uint64_t p)
{
    uint8_t bytes[MB_TEXT_MAX];
    size_t i = 0;
    int64_t n;

    for (; p != 0 && i < cap; i++) {
        uint8_t c = (uint8_t)ss_ld(p + i, 1);

        if (c == 0) break;
        bytes[i] = c;
    }
    n = ss_acp_to_wide(bytes, i, out);
    out[n] = 0;
}

void ss_imp_MessageBoxW(void)
{
    uint16_t text[MB_TEXT_MAX + 1], cap[MB_CAP_MAX + 1];

    wide_read(text, MB_TEXT_MAX, R[2]);
    wide_read(cap, MB_CAP_MAX, R[8]);
    R[0] = message_box("MessageBoxW", R[1], (uint32_t)R[9], text, cap);
}

/* the owner thread's side of message_box_on_worker: ss_win_process_sent hands the request here (a sent message with hwnd 0) and the answer is the result of the sent message */
void ss_msgbox_serve_sent(ss_sent *s)
{
    const mb_request *q = (const mb_request *)(uintptr_t)s->lp;

    s->result = message_box(q->api, q->owner, q->type, q->text, q->cap);
}

/* The engine's own OK-box notice (ADR-010): the ASCII text and the caption "Signature Studio", shown as MessageBoxW shows its box, with no owner. route_listed (ss_dsound.c) calls it from a guest import.
 * A guest thread on the host thread shows the box there. On an OS worker thread (a listed device refused by pthread-worker.ts, so route_listed gets here too) the box is not sent to the owner thread (see message_box_on_worker),
 * and a notice is not a reason to stop the run: the text goes to stderr. */
void ss_msgbox_notice(const char *text)
{
    uint16_t u[MB_TEXT_MAX + 1], cap[MB_CAP_MAX + 1];
    size_t n, c;

    if (ss_is_os_worker) {
        fprintf(stderr, "fle: notice not shown (an OS worker thread cannot make the owner's window): %s\n", text);
        return;
    }
    n = mb_wide(u, MB_TEXT_MAX, text);
    c = mb_wide(cap, MB_CAP_MAX, "Signature Studio");

    u[n] = 0;
    cap[c] = 0;
    (void)message_box("MessageBoxW", 0, 0, u, cap);
}

/* WEB-07: a storage write of the page that was not kept. The page only asks (ss_msgbox_storage_notice_request: a flag, sigengine_idle.c ss_g3_storage_notice, called from JS while the engine is suspended, so no box is made there);
 * the guest takes the request at its next message retrieval (ss_imp_GetMessageW / ss_imp_PeekMessageW in ss_win.c) and shows the notice there, on its own stack, as a guest's MessageBox would. */
static volatile int storage_notice_due;

void ss_msgbox_storage_notice_request(void)
{
    storage_notice_due = 1;
}

int ss_msgbox_storage_notice_take(void)
{
    if (!storage_notice_due) return 0;
    storage_notice_due = 0;
    ss_msgbox_notice("A change was not kept: the browser's storage (OPFS) failed.");
    return 1;
}

/* user32!MessageBoxA (wall ia2-W28's ANSI form, Issue #1512: LAMEenc_x64.dll's beWriteInfoTag calls it): the same box as MessageBoxW, with the text and the caption read as ANSI bytes. */
void ss_imp_MessageBoxA(void)
{
    uint16_t text[MB_TEXT_MAX + 1], cap[MB_CAP_MAX + 1];

    ansi_read(text, MB_TEXT_MAX, R[2]);
    ansi_read(cap, MB_CAP_MAX, R[8]);
    R[0] = message_box("MessageBoxA", R[1], (uint32_t)R[9], text, cap);
}

/* ---- shell32!ShellExecuteW (wall ia2-W16 of decision 0171, met again by Help and Tools > Cloud items) ----
 * HINSTANCE f(HWND hwnd rcx, LPCWSTR lpOperation rdx, LPCWSTR lpFile r8, LPCWSTR lpParameters r9, LPCWSTR lpDirectory [5], INT nShowCmd [6]). Learn (shellapi.h, "ShellExecuteW function"): "Performs an operation on a specified
 * file"; the return value is "a value greater than 32 if successful, or an error value that is less than or equal to 32": 0 out of memory, ERROR_FILE_NOT_FOUND / SE_ERR_FNF 2, ERROR_PATH_NOT_FOUND / SE_ERR_PNF 3, ERROR_BAD_FORMAT 11,
 * SE_ERR_ACCESSDENIED 5, SE_ERR_OOM 8, SE_ERR_SHARE 26, SE_ERR_ASSOCINCOMPLETE 27, SE_ERR_DDETIMEOUT 28, SE_ERR_DDEFAIL 29, SE_ERR_DDEBUSY 30, SE_ERR_NOASSOC 31 ("There is no application associated with the given file name
 * extension"), SE_ERR_DLLNOTFOUND 32. S-ia2-shellexecute-noassoc (a CHOICE WITHOUT A SOURCE): the virtual machine has no program for a URL or a file type (its registry holds no association: decision 0129) and no process is ever
 * started; the call answers SE_ERR_NOASSOC (31) and writes one line with the verb, the file and the parameters on stderr. This is NOT 'the browser opened': the engine sees a failure and reacts to it. A host that
 * opens URLs would replace it. A NULL lpFile stops (the page gives no behaviour). */
static int par_has_restartfl(const char *s)
{
    static const char needle[] = "/restartfl";
    size_t i, j;

    for (i = 0; s[i]; i++) {
        for (j = 0; needle[j]; j++) {
            char c = s[i + j];
            if (c >= 'A' && c <= 'Z') c = (char)(c + ('a' - 'A'));
            if (c != needle[j]) break;
        }
        if (needle[j] == '\0') return 1;
    }
    return 0;
}

void ss_imp_ShellExecuteW(void)
{
    char op[40], file[300], par[200];
    uint64_t started;

    if (R[8] == 0) ss_stop("ShellExecuteW", "lpFile is NULL: the page gives no behaviour");
    /* Issue #1499 (Phase B): the path of the table's program (PluginManager.exe) is started as a thread of this engine instead (ss_realmod.c, S-ia2-program-start); the answer is a value above 32 */
    if (SS_REALMOD_PRESENT() && ss_realmod_shell_program("ShellExecuteW", R[2], R[8], R[9], &started)) {
        R[0] = 33;
        return;
    }
    /* External browser bridge: http(s):// URIs and .url [InternetShortcut] files open on the host browser page (returns 42 > 32). */
    if (ss_shell_try_open_url_w("ShellExecuteW", R[2], R[8])) {
        R[0] = SS_OPEN_URL_HINST;
        return;
    }
    msg_ascii(op, sizeof op, R[2]);
    msg_ascii(file, sizeof file, R[8]);
    msg_ascii(par, sizeof par, R[9]);
    /* Belt-and-suspenders alongside ss_hle_restart_fl: FL language-change restart passes /restartfl to ShellExecuteW. */
    if (par_has_restartfl(par)) {
        fprintf(stderr, "ss: restart-requested\n");
        fflush(stderr);
        R[0] = 33;
        return;
    }
    fprintf(stderr, "fle: ShellExecuteW NOT CARRIED OUT (no association in the virtual machine; S-ia2-shellexecute-noassoc): verb \"%s\", file \"%s\", parameters \"%s\"; answered SE_ERR_NOASSOC (31)\n", op, file, par);
    R[0] = 31;
}

/* ---- ole32!DoDragDrop (wall ia2-W24: OLE modal drag-and-drop for Playlist Picker, Browser, and drop targets) ----
 * HRESULT f(LPDATAOBJECT pDataObj rcx, LPDROPSOURCE pDropSource rdx, DWORD dwOKEffects r8d, LPDWORD pdwEffect r9).
 * Learn (ole2.h, "DoDragDrop function"): runs a modal drag loop that captures mouse input, resolves the registered
 * IDropTarget window under the pointer (skipping click-through layered windows like TDragThumbForm), invokes
 * IDropTarget::DragEnter / DragOver / DragLeave / Drop and IDropSource::GiveFeedback / QueryContinueDrag, dispatches
 * non-drag messages (WM_PAINT / WM_TIMER / posted app messages) while yielding cooperatively to overlay threads, and
 * returns DRAGDROP_S_DROP (0x00040100) with *pdwEffect set or DRAGDROP_S_CANCEL (0x00040101) without modifying *pdwEffect. */
#define SS_DRAGDROP_S_DROP   0x00040100u
#define SS_DRAGDROP_S_CANCEL 0x00040101u
#define SS_E_INVALIDARG_HR   0x80070057u
#define SS_DROPEFFECT_NONE   0u

#define SS_MK_LBUTTON_       0x0001u
#define SS_MK_RBUTTON_       0x0002u
#define SS_MK_SHIFT_         0x0004u
#define SS_MK_CONTROL_       0x0008u
#define SS_MK_MBUTTON_       0x0010u
#define SS_MK_ALT_           0x0020u

extern uint64_t ss_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9) __attribute__((weak));
extern uint64_t ss_call_guest_args(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9,
                                    const uint64_t *extra, unsigned n_extra) __attribute__((weak));
extern uint64_t ss_ole_dragdrop_target(uint64_t hwnd) __attribute__((weak));
extern void ss_win_drag_capture(const char *api, int on) __attribute__((weak));
extern int ss_win_drag_next_msg(const char *api, ss_win_drag_msg *out);
extern void ss_win_drag_dispatch(const char *api, const ss_win_drag_msg *m);
extern uint64_t ss_win_input_hit(int32_t x, int32_t y) __attribute__((weak));
extern int ss_win_input_view(uint64_t h, ss_win_iview *v) __attribute__((weak));
extern void ss_win_pointer_get(int32_t *x, int32_t *y) __attribute__((weak));
extern uint64_t ss_input_key_state(uint32_t vk, int async) __attribute__((weak));

typedef struct {
    uint64_t data_obj;
    uint64_t drop_src;
    uint32_t ok_effects;
    uint64_t cur_hwnd;
    uint64_t cur_target;
    uint32_t cur_effect;
    int32_t last_x, last_y;
    int have_pos;
} ole_drag_state;

static uint64_t dd_vt_fn(uint64_t obj, unsigned slot)
{
    uint64_t vt = ss_ld(obj, 8);

    return ss_ld(vt + 8u * (uint64_t)slot, 8);
}

static uint32_t dd_call1(uint64_t obj, unsigned slot)
{
    return (uint32_t)ss_call_guest(dd_vt_fn(obj, slot), obj, 0, 0, 0);
}

static uint32_t dd_query_continue(uint64_t src, int esc, uint32_t ks)
{
    return (uint32_t)ss_call_guest(dd_vt_fn(src, 3u), src, esc ? 1u : 0u, ks, 0);
}

static uint32_t dd_give_feedback(uint64_t src, uint32_t effect)
{
    return (uint32_t)ss_call_guest(dd_vt_fn(src, 4u), src, effect, 0, 0);
}

static uint32_t dd_enter_or_drop(uint64_t target, unsigned slot, uint64_t data_obj, uint32_t ks, uint64_t pt64, uint32_t *eff)
{
    uint64_t saved_sp = R[4];
    uint64_t eff_va = (saved_sp - 16u) & ~UINT64_C(15);
    uint64_t extra[1];
    uint32_t hr;

    R[4] = eff_va;
    ss_st(eff_va, 4, *eff);
    extra[0] = eff_va;
    hr = (uint32_t)ss_call_guest_args(dd_vt_fn(target, slot), target, data_obj, ks, pt64, extra, 1u);
    *eff = (uint32_t)ss_ld(eff_va, 4);
    R[4] = saved_sp;
    return hr;
}

static uint32_t dd_drag_over(uint64_t target, uint32_t ks, uint64_t pt64, uint32_t *eff)
{
    uint64_t saved_sp = R[4];
    uint64_t eff_va = (saved_sp - 16u) & ~UINT64_C(15);
    uint32_t hr;

    R[4] = eff_va;
    ss_st(eff_va, 4, *eff);
    hr = (uint32_t)ss_call_guest(dd_vt_fn(target, 4u), target, ks, pt64, eff_va);
    *eff = (uint32_t)ss_ld(eff_va, 4);
    R[4] = saved_sp;
    return hr;
}

static uint32_t dd_key_state(void)
{
    uint32_t ks = 0;

    if (!ss_input_key_state) return 0;
    if (ss_input_key_state(0x01u, 0) & 0x8000u) ks |= SS_MK_LBUTTON_;
    if (ss_input_key_state(0x02u, 0) & 0x8000u) ks |= SS_MK_RBUTTON_;
    if (ss_input_key_state(0x10u, 0) & 0x8000u) ks |= SS_MK_SHIFT_;
    if (ss_input_key_state(0x11u, 0) & 0x8000u) ks |= SS_MK_CONTROL_;
    if (ss_input_key_state(0x04u, 0) & 0x8000u) ks |= SS_MK_MBUTTON_;
    if (ss_input_key_state(0x12u, 0) & 0x8000u) ks |= SS_MK_ALT_;
    return ks;
}

static uint64_t dd_find_target(int32_t x, int32_t y, uint64_t *out_hwnd)
{
    uint64_t h;
    ss_win_iview v;
    unsigned depth;

    if (out_hwnd) *out_hwnd = 0;
    if (!ss_win_input_hit || !ss_win_input_view || !ss_ole_dragdrop_target) return 0;
    h = ss_win_input_hit(x, y);
    if (h == 0 || !ss_win_input_view(h, &v) || !v.enabled) return 0;
    for (depth = 0; h != 0 && depth < 64u; depth++) {
        uint64_t t = ss_ole_dragdrop_target(h);

        if (t != 0) {
            if (out_hwnd) *out_hwnd = h;
            return t;
        }
        if (!ss_win_input_view(h, &v)) break;
        h = v.parent;
    }
    return 0;
}

static void dd_update(ole_drag_state *ds, int32_t ptx, int32_t pty, uint32_t ks)
{
    uint64_t new_hwnd = 0;
    uint64_t new_target = dd_find_target(ptx, pty, &new_hwnd);
    uint64_t pt64 = ((uint64_t)(uint32_t)ptx) | ((uint64_t)(uint32_t)pty << 32);

    if (new_hwnd != ds->cur_hwnd || new_target != ds->cur_target) {
        if (ds->cur_target != 0) {
            (void)dd_call1(ds->cur_target, 5u); /* IDropTarget::DragLeave */
            (void)dd_call1(ds->cur_target, 2u); /* IUnknown::Release */
        }
        ds->cur_hwnd = new_hwnd;
        ds->cur_target = new_target;
        ds->cur_effect = SS_DROPEFFECT_NONE;
        if (ds->cur_target != 0) {
            uint32_t eff = ds->ok_effects;
            uint32_t hr;

            (void)dd_call1(ds->cur_target, 1u); /* IUnknown::AddRef */
            hr = dd_enter_or_drop(ds->cur_target, 3u, ds->data_obj, ks, pt64, &eff);
            ds->cur_effect = ((int32_t)hr >= 0) ? (eff & ds->ok_effects) : SS_DROPEFFECT_NONE;
        }
    } else if (ds->cur_target != 0) {
        uint32_t eff = ds->ok_effects;
        uint32_t hr = dd_drag_over(ds->cur_target, ks, pt64, &eff);

        ds->cur_effect = ((int32_t)hr >= 0) ? (eff & ds->ok_effects) : SS_DROPEFFECT_NONE;
    } else {
        ds->cur_effect = SS_DROPEFFECT_NONE;
    }
    (void)dd_give_feedback(ds->drop_src, ds->cur_effect);
    ds->last_x = ptx;
    ds->last_y = pty;
    ds->have_pos = 1;
}

void ss_imp_DoDragDrop(void)
{
    static const char api[] = "DoDragDrop";
    static int in_drag;
    uint64_t data_obj = R[1];
    uint64_t drop_src = R[2];
    uint32_t ok_effects = (uint32_t)R[8];
    uint64_t pdw_effect = R[9];
    ole_drag_state ds;
    int32_t ptx = 0, pty = 0;
    uint32_t ks, qhr, result;

    if (drop_src == 0) ss_stop(api, "pDropSource is NULL: the page gives no behaviour (E_INVALIDARG is a guess)");
    if (pdw_effect == 0) ss_stop(api, "pdwEffect is NULL: the page gives no behaviour");
    if (data_obj == 0) {
        R[0] = SS_E_INVALIDARG_HR;
        return;
    }
    if (in_drag || !ss_call_guest || !ss_call_guest_args || !ss_ole_dragdrop_target || !ss_win_drag_capture) {
        R[0] = SS_DRAGDROP_S_CANCEL;
        return;
    }

    in_drag = 1;
    memset(&ds, 0, sizeof ds);
    ds.data_obj = data_obj;
    ds.drop_src = drop_src;
    ds.ok_effects = ok_effects;

    ss_win_drag_capture(api, 1);
    if (ss_win_pointer_get) ss_win_pointer_get(&ptx, &pty);
    ks = dd_key_state();
    dd_update(&ds, ptx, pty, ks);
    qhr = dd_query_continue(drop_src, 0, ks);

    while (qhr == 0) {
        ss_win_drag_msg m;

        if (!ss_win_drag_next_msg(api, &m)) {
            qhr = SS_DRAGDROP_S_CANCEL;
            break;
        }
        if (m.msg == 0x0200u /* WM_MOUSEMOVE */ || m.msg == 0x00A0u /* WM_NCMOUSEMOVE */) {
            ptx = m.ptx;
            pty = m.pty;
            ks = dd_key_state();
            dd_update(&ds, ptx, pty, ks);
            qhr = dd_query_continue(drop_src, 0, ks);
        } else if ((m.msg >= 0x0201u && m.msg <= 0x0209u) || (m.msg >= 0x020Bu && m.msg <= 0x020Eu) || (m.msg >= 0x00A1u && m.msg <= 0x00ADu)) {
            uint64_t hit_hwnd = 0;

            ptx = m.ptx;
            pty = m.pty;
            ks = dd_key_state();
            (void)dd_find_target(ptx, pty, &hit_hwnd);
            if (!ds.have_pos || ptx != ds.last_x || pty != ds.last_y || hit_hwnd != ds.cur_hwnd) {
                uint32_t pre_ks = ks;

                if (m.msg == 0x0202u || m.msg == 0x00A2u) pre_ks |= SS_MK_LBUTTON_;
                else if (m.msg == 0x0205u || m.msg == 0x00A5u) pre_ks |= SS_MK_RBUTTON_;
                else if (m.msg == 0x0208u || m.msg == 0x00A8u) pre_ks |= SS_MK_MBUTTON_;
                dd_update(&ds, ptx, pty, pre_ks);
            }
            qhr = dd_query_continue(drop_src, 0, ks);
        } else if (m.msg == 0x020Au /* WM_MOUSEWHEEL */) {
            continue;
        } else if (m.msg >= 0x0100u && m.msg <= 0x0109u) {
            int is_key_down = (m.msg == 0x0100u || m.msg == 0x0104u);
            int is_key_up = (m.msg == 0x0101u || m.msg == 0x0105u);
            int esc = is_key_down && ((m.wp & 0xFFFFu) == 0x1Bu /* VK_ESCAPE */);

            ks = dd_key_state();
            if (esc) {
                qhr = dd_query_continue(drop_src, 1, ks);
            } else if (is_key_down || is_key_up) {
                dd_update(&ds, ptx, pty, ks);
                qhr = dd_query_continue(drop_src, 0, ks);
            }
        } else if (m.msg == 0x001Fu /* WM_CANCELMODE */) {
            ks = dd_key_state();
            qhr = dd_query_continue(drop_src, 1, ks);
            if (qhr == 0) qhr = SS_DRAGDROP_S_CANCEL;
        } else {
            ss_win_drag_dispatch(api, &m);
        }
    }

    ss_win_drag_capture(api, 0);

    if (qhr == SS_DRAGDROP_S_DROP) {
        if (ds.cur_target != 0 && ds.cur_effect != SS_DROPEFFECT_NONE) {
            uint32_t eff = ok_effects;
            uint64_t pt64 = ((uint64_t)(uint32_t)ptx) | ((uint64_t)(uint32_t)pty << 32);
            uint32_t dhr = dd_enter_or_drop(ds.cur_target, 6u, data_obj, ks, pt64, &eff);

            (void)dd_call1(ds.cur_target, 2u); /* IUnknown::Release */
            ds.cur_target = 0;
            if ((int32_t)dhr >= 0) {
                ss_st(pdw_effect, 4, eff & ok_effects);
                result = SS_DRAGDROP_S_DROP;
            } else {
                ss_st(pdw_effect, 4, SS_DROPEFFECT_NONE);
                result = dhr;
            }
        } else {
            if (ds.cur_target != 0) {
                (void)dd_call1(ds.cur_target, 5u); /* IDropTarget::DragLeave */
                (void)dd_call1(ds.cur_target, 2u); /* IUnknown::Release */
                ds.cur_target = 0;
            }
            ss_st(pdw_effect, 4, SS_DROPEFFECT_NONE);
            result = SS_DRAGDROP_S_DROP;
        }
    } else {
        if (ds.cur_target != 0) {
            (void)dd_call1(ds.cur_target, 5u); /* IDropTarget::DragLeave */
            (void)dd_call1(ds.cur_target, 2u); /* IUnknown::Release */
            ds.cur_target = 0;
        }
        result = qhr;
    }

    in_drag = 0;
    R[0] = result;
}

