/* Decision 0136 (PROVISIONAL): the input round trip. The "system's input thread" of the virtual machine: the hardware events that the host (a script in a native run, the browser's pointer and key events in a wasm
 * run) feeds in are queued here and turned into the messages Windows makes of them when the owning thread retrieves them (hit test, WM_NCHITTEST, WM_SETCURSOR, WM_MOUSEACTIVATE, the button, move and key
 * messages, WM_MOUSELEAVE / WM_MOUSEHOVER of comctl32!_TrackMouseEvent). Same convention as ss_imports.h for the rows: arguments in R[1] (rcx), R[2] (rdx), R[8] (r8), R[9] (r9), the Win32 return value in R[0].
 * Nothing here reads the host: the events, their order and their time (the virtual clock) are what the host passes.
 *
 * Window-table access: ss_win.c holds the table; the accessors below (ss_win_input_*) are defined there at the end of the file. ss_thread.c asks ss_input_has_event / ss_input_next_tick (weak). */
#ifndef SS_INPUT_H
#define SS_INPUT_H

#include <stdint.h>
#include <stdio.h>

#include "ss_thread.h"

#ifdef SS_INPUT_IMPL
#define SS_INPUT_REF
#else
#define SS_INPUT_REF __attribute__((weak))
#endif

/* ---- what the host feeds in ---- */
enum { SS_IN_MOVE = 1, SS_IN_BDOWN = 2, SS_IN_BUP = 3, SS_IN_WHEEL = 4, SS_IN_KDOWN = 5, SS_IN_KUP = 6, SS_IN_DISPLAY = 7, SS_IN_SYSCMD = 8,
       SS_IN_DETACHED_SIZE = 9, SS_IN_DETACHED_CLOSE = 10, SS_IN_DETACHED_HOST = 11, SS_IN_TEXT = 12, SS_IN_HWHEEL = 13, SS_IN_MOVE_REL = 14 };
#define SS_IN_BTN_L 0u
#define SS_IN_BTN_R 1u
#define SS_IN_BTN_M 2u
/* A mouse event at the screen point (x, y) of the virtual screen (0..1919, 0..1079; a point outside is clamped). kind MOVE; BDOWN / BUP with data = SS_IN_BTN_*; WHEEL with data = the signed delta (a multiple
 * of WHEEL_DELTA = 120); HWHEEL (Issue #2324) with data = the signed delta of the horizontal wheel, the same unit, positive = tilted to the right (Learn WM_MOUSEHWHEEL). Returns 1 when queued, 0 when the event queue is full or the kind is unknown. The pointer position and the button state of GetCursorPos / GetAsyncKeyState change at once.
 * Issue #2252 (PROVISIONAL): kind MOVE_REL is a motion, not a point: x and y are the change of the pointer since the last report (the browser's movementX / movementY under pointer lock). The guest position
 * moves by it (ss_win_pointer_rel), past the desktop edge while captured and hidden. Buttons retain the last absolute host point and add no motion while the guest cursor is hidden. */
int ss_input_host_mouse(int kind, int32_t x, int32_t y, int32_t data);
/* A key event: kind KDOWN / KUP, the virtual-key code, the scan code (0 = from the US table), extended = bit 0: bit 24 of lParam (the extended key); bit 1 (Issue #1947): the key an IME took, which the
 * window that holds the IME composition gets no message for (ss_input.c translate_key; the other windows get the key); bit 2 / bit 3: CapsLock / NumLock on, taken when bit 4 is set (the page knows the lock state);
 * bits 8-23: the UTF-16 code unit the key types (0 = none). A KDOWN with a unit makes its WM_CHAR from that unit (ss_input_translate), so JIS symbols and the keypad's digits come as the page reads them.
 * A KDOWN of a key that is down is an auto-repeat. */
#define SS_IN_KEY_EXT 1u
#define SS_IN_KEY_IME 2u
#define SS_IN_KEY_CAPS 4u
#define SS_IN_KEY_NUM 8u
#define SS_IN_KEY_LOCKS 16u
#define SS_IN_KEY_UNIT_SHIFT 8u
int ss_input_host_key(int kind, uint32_t vk, uint32_t scan, int extended);
/* Issue #1947 / #2251 (PROVISIONAL): the text of an IME composition or of text typed without a key, for the focus window of the desktop, whatever its class. op SS_TXT_COMPOSE is the composition string now (it replaces the composition shown
 * before), SS_TXT_COMMIT the text that stays, SS_TXT_CANCEL drops the composition (no unit); unit is one UTF-16 code unit; first = 1 on the first unit of an operation, which takes the composition shown before away first.
 * Each unit is posted as WM_CHAR (wParam the code unit, Learn WM_CHAR), the way a typed character is; the composition shown is taken away with one Backspace press per unit (WM_KEYDOWN VK_BACK, whose
 * WM_CHAR 0x08 the guest's TranslateMessage makes). Returns 1 when queued, 0 when op is unknown or the queue is full (ss_input.c translate_text). */
#define SS_TXT_COMPOSE 1
#define SS_TXT_COMMIT  2
#define SS_TXT_CANCEL  3
int ss_input_host_text(int op, uint32_t unit, int first);
/* The same text for a detached guest root (ss_input_host_detached with kind SS_IN_TEXT, a = op, b = unit, c = first): it goes to the focus window of that root, as its keys do. */
/* Decision 0212 (screen1, PROVISIONAL, opt-in): the display changed to w x h pixels (the browser window was resized). Queued with the input; when the GUI thread (thread 0) retrieves messages the new size becomes the size of the virtual
 * screen (ss_screen.h) and every top-level window is SENT WM_DISPLAYCHANGE (wParam the colour depth in bits, lParam LOWORD width / HIWORD height) and then WM_SETTINGCHANGE (wParam SPI_SETWORKAREA, lParam 0). Returns 1 when queued, 0 when
 * the queue is full or the size is outside the limits of ss_screen.h. Nothing is moved by the runtime: what the guest does with the message is the guest's. */
int ss_input_host_display(uint32_t w, uint32_t h);
/* Decision 0267 (alpha10, PROVISIONAL): the TASK BAR of the virtual machine. The host (the page) shows a button for each window that has one and, when the user presses it, tells the machine what the task bar tells a window in Windows:
 * ss_win_taskbar_buttons lists the buttons (top-level, visible, WS_EX_APPWINDOW or unowned without WS_EX_TOOLWINDOW; creation order; ss_taskbar_button below; no class name, no window kind); ss_input_host_syscommand(hwnd, cmd)
 * queues WM_SYSCOMMAND with wParam = cmd and lParam 0 for the window (cmd one of SC_MINIMIZE 0xF020, SC_MAXIMIZE 0xF030, SC_CLOSE 0xF060, SC_RESTORE 0xF120; the task bar's restore of a minimized window is SC_RESTORE). The message is SENT
 * to the window when its thread next retrieves messages (like the display change above), so the window procedure sees it as it does from the shell; DefWindowProcW turns SC_MINIMIZE / SC_MAXIMIZE / SC_RESTORE into ShowWindow and
 * SC_CLOSE into WM_CLOSE (Learn WM_SYSCOMMAND). Returns 1 when queued; 0 when `hwnd` is not a live top-level window, `cmd` is none of the four, or the event queue is full. */
typedef struct { uint64_t hwnd; uint32_t iconic; uint32_t zoomed; uint32_t lid; uint32_t pad; } ss_taskbar_button;
unsigned ss_win_taskbar_buttons(ss_taskbar_button *out, unsigned max);
/* Issue #1597: detached roots, including hidden roots. Reparenting or destruction removes the root from the snapshot. HWNDs in this table fit in 32 bits. */
typedef struct { uint32_t lid, hwnd; int32_t x, y; uint32_t w, h, visible; } ss_detached_window;
unsigned ss_win_detached_windows(ss_detached_window *out, unsigned max);
uint32_t ss_win_detached_group(uint64_t hwnd, int *hosted);
int ss_win_detached_view(uint64_t hwnd, int32_t *x, int32_t *y, unsigned *thread);
int ss_win_detached_host(uint64_t hwnd, int hosted);
void ss_win_detached_resize(uint64_t hwnd, int32_t w, int32_t h);
int ss_input_host_detached(uint64_t hwnd, int kind, int32_t a, int32_t b, int32_t c);
int ss_input_host_syscommand(uint64_t hwnd, uint32_t cmd);
/* The number of events not yet turned into messages. */
unsigned ss_input_host_pending(void);
/* Decision 0280, L1c (PROVISIONAL): 1 when every event that the host queued has been taken out of the queue and every message made of it has been retrieved, and the thread that retrieved the last one waits in its message loop again (the guest has handled the input and is waiting for the next one); a read only, no state is changed */
int ss_input_settled(void);

/* ---- what the runtime asks (weak in the callers) ---- */
int ss_input_has_event(unsigned thread) SS_INPUT_REF;                         /* an event for the thread is waiting (or a hover is due) */
uint64_t ss_input_next_tick(unsigned thread) SS_INPUT_REF;                    /* the earliest hover due time of a window of the thread (virtual ticks), 0 = none */
int ss_input_synth(unsigned t, uint64_t fh, uint32_t fmin, uint32_t fmax, int remove, uint32_t qs, ss_tmsg *out) SS_INPUT_REF;   /* input messages for GetMessage / PeekMessage; 1 = *out filled */
int ss_input_defproc(const char *api, uint64_t hwnd, uint32_t msg, uint64_t wp, uint64_t lp, uint64_t *result) SS_INPUT_REF;      /* DefWindowProcW default of the mouse, key and IME composition messages; 1 = handled */
int ss_input_translate(const char *api, uint64_t pmsg) SS_INPUT_REF;          /* TranslateMessage: 1 when a character message was posted */
void ss_input_note_message(unsigned thread, uint32_t time, int32_t ptx, int32_t pty) SS_INPUT_REF;                                  /* the message GetMessage / PeekMessage just returned */
uint64_t ss_input_key_state(uint32_t vk, int async) SS_INPUT_REF;             /* GetKeyState / GetAsyncKeyState value */
void ss_input_pointer(int32_t *x, int32_t *y) SS_INPUT_REF;                   /* the pointer position */
void ss_input_window_gone(uint64_t hwnd) SS_INPUT_REF;                        /* a window was destroyed or hidden: drop its tracking */
/* comctl32!_TrackMouseEvent's state (ss_comctl.c is the API): TME_* in flags; returns 1 and fills *out for TME_QUERY */
typedef struct { uint32_t flags; uint64_t hwnd; uint32_t hover_ms; } ss_input_track_t;
int ss_input_track(uint32_t flags, uint64_t hwnd, uint32_t hover_ms, ss_input_track_t *query);
/* the WM_TIMER log (the delivery times of the window timers, for the G3 record) */
typedef struct { uint64_t hwnd, id; uint32_t period_ms; uint64_t due_ticks, delivered_ticks; } ss_timer_log_t;
unsigned ss_win_timer_log_count(void);
int ss_win_timer_log_get(unsigned i, ss_timer_log_t *out);

/* ---- ss_win.c accessors ---- */
typedef struct {
    int live, enabled, visible;
    unsigned owner;
    uint32_t style, exstyle, class_style;
    int32_t ox, oy, cx, cy;          /* the client origin on the screen and the size */
    uint64_t parent, root, hcursor;  /* the parent window (0 = top-level), the top-level ancestor, the class cursor */
    uint32_t lid;                    /* the logical window id (the trace) */
    char cls[40];                    /* the class name, ASCII (the trace) */
} ss_win_iview;
int ss_win_input_view(uint64_t hwnd, ss_win_iview *v);
int ss_win_input_call_hooks(int id, unsigned thread, int ncode, uint64_t wp, uint64_t lp, const void *blob, unsigned len, uint64_t *result);   /* decision 0323: the WH_MOUSE / WH_KEYBOARD chain of the thread; 1 = a hook was called */
unsigned ss_win_input_hit_list(int32_t x, int32_t y, uint64_t *out, unsigned max);   /* decision 0323: the visible windows that contain the point, children before their parent, top sibling first (the first one is what ss_win_input_hit gives); the count */
unsigned ss_win_input_hit_group(uint64_t root, int32_t x, int32_t y, uint64_t *out, unsigned max);
uint64_t ss_win_input_hit(int32_t x, int32_t y);                 /* the first window of ss_win_input_hit_list (decision 0324: a disabled pop-up is found, the window beneath a disabled child is), 0 = none */
uint64_t ss_win_input_send(const char *api, uint64_t hwnd, uint32_t msg, uint64_t wp, uint64_t lp);
void ss_win_input_showwindow(const char *api, uint64_t hwnd, int cmd);   /* decision 0267: the ShowWindow that DefWindowProcW makes of WM_SYSCOMMAND SC_MINIMIZE / SC_MAXIMIZE / SC_RESTORE */
unsigned ss_win_input_remaximize(int32_t dw, int32_t dh);        /* decision 0212: the zoomed top-level windows grow by the change of the screen; returns how many moved */
uint64_t ss_win_input_capture_any(unsigned *thread);             /* the window that holds the mouse capture of some thread, 0 = none */
uint64_t ss_win_input_active(void);                              /* the active window of the foreground thread, 0 = none */
uint64_t ss_win_input_key_target(unsigned *thread);              /* the focus window of the foreground thread (else its active window), 0 = none */
/* Issue #2307: application shortcut scopes, not a change to Win32 focus routing. */
enum ss_f12_scope { SS_F12_OTHER, SS_F12_PLUGIN_LIST, SS_F12_WORKSPACE };
#define SS_F12_PLAYLIST (1u << 0)
#define SS_F12_RACK     (1u << 1)
#define SS_F12_MIXER    (1u << 2)
enum ss_f12_scope ss_win_input_f12_scope(uint64_t target, uint64_t *main, unsigned *shown);
void ss_win_input_activate(const char *api, uint64_t hwnd, uint64_t how);   /* activate the top-level window of hwnd (WM_NCACTIVATE, WM_ACTIVATE how) */
unsigned ss_win_input_toplevels(uint64_t *handles, unsigned max);   /* decision 0141: the live top-level windows in z-order, top first (read-only) */
void ss_win_input_text(uint64_t hwnd, char *out, unsigned cap, uint32_t *owner_lid);   /* decision 0141: the window text (UTF-8) and the lid of its owner window (0 = none) */
int ss_win_host_timer(uint64_t hwnd, uint64_t id, uint32_t ms);   /* a timer for a window of the table made by the host (a probe, not a guest call) */
void ss_win_pointer_set(int32_t x, int32_t y);
void ss_win_pointer_get(int32_t *x, int32_t *y);
void ss_win_host_pointer_set(int32_t x, int32_t y);
void ss_win_pointer_rel(int32_t dx, int32_t dy);
void ss_win_pointer_reclamp(void);
uint64_t ss_class_hcursor_of(uint16_t atom);                     /* ss_class.c */

#define SS_WM_CONTEXTMENU    0x007Bu
#define SS_WM_RBUTTONDOWN    0x0204u
#define SS_WM_RBUTTONUP      0x0205u
#define SS_WM_NCRBUTTONUP    0x00A5u
#define SS_WM_NCHITTEST      0x0084u
#define SS_WM_SETCURSOR      0x0020u
#define SS_WM_MOUSEACTIVATE  0x0021u
#define SS_WM_NCMOUSEMOVE    0x00A0u
#define SS_WM_MOUSEMOVE      0x0200u
#define SS_WM_LBUTTONDOWN    0x0201u
#define SS_WM_MOUSEWHEEL     0x020Au
#define SS_WM_MOUSEHWHEEL    0x020Eu   /* Learn WM_MOUSEHWHEEL (winuser.h value): wParam HIWORD the signed delta, positive to the right */
#define SS_WM_NCMOUSELEAVE   0x02A2u
#define SS_WM_MOUSEHOVER     0x02A1u
#define SS_WM_MOUSELEAVE     0x02A3u
#define SS_WM_KEYDOWN        0x0100u
#define SS_WM_KEYUP          0x0101u
#define SS_WM_CHAR           0x0102u
#define SS_WM_SYSKEYDOWN     0x0104u
#define SS_WM_SYSKEYUP       0x0105u
#define SS_WM_SYSCHAR        0x0106u
#define SS_WM_SYSCOMMAND     0x0112u
#define SS_WM_IME_STARTCOMPOSITION 0x010Du   /* Learn WM_IME_STARTCOMPOSITION (winuser.h value) */
#define SS_WM_IME_ENDCOMPOSITION   0x010Eu
#define SS_WM_IME_COMPOSITION      0x010Fu
#define SS_WM_DISPLAYCHANGE  0x007Eu   /* Learn WM_DISPLAYCHANGE (winuser.h value) */
#define SS_WM_SETTINGCHANGE  0x001Au   /* Learn WM_SETTINGCHANGE; WM_WININICHANGE is the same number */
#define SS_SPI_SETWORKAREA   0x002Fu
#define SS_HTERROR           (-2)
#define SS_HTTRANSPARENT     (-1)
#define SS_HTNOWHERE         0
#define SS_HTCLIENT          1
/* the sizing codes (Learn WM_NCHITTEST, the values of winuser.h; #1390) */
#define SS_HTLEFT            10
#define SS_HTRIGHT           11
#define SS_HTTOP             12
#define SS_HTTOPLEFT         13
#define SS_HTTOPRIGHT        14
#define SS_HTBOTTOM          15
#define SS_HTBOTTOMLEFT      16
#define SS_HTBOTTOMRIGHT     17
#define SS_MA_ACTIVATE       1u
#define SS_MA_ACTIVATEANDEAT 2u
#define SS_MA_NOACTIVATE     3u
#define SS_MA_NOACTIVATEANDEAT 4u
#define SS_TME_HOVER         0x00000001u
#define SS_TME_LEAVE         0x00000002u
#define SS_TME_NONCLIENT     0x00000010u
#define SS_TME_QUERY         0x40000000u
#define SS_TME_CANCEL        0x80000000u
#define SS_HOVER_DEFAULT     0xFFFFFFFFu
#define SS_QS_INPUT_BITS     0x0007u


/* Decision 0171 (PROVISIONAL): user32!SetKeyboardState: BOOL f(LPBYTE rcx); copies 256 bytes into the table that GetKeyState and GetKeyboardState read. user32!GetKeyboardState: BOOL f(PBYTE rcx). See ss_input.c. */
void ss_imp_SetKeyboardState(void);
void ss_imp_GetKeyboardState(void);

#endif
