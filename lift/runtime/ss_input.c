/* Decision 0136 (PROVISIONAL): the input round trip (see ss_input.h). The host queues raw events (ss_input_host_*); the thread that owns the target window turns them into messages when it retrieves them
 * (GetMessageW / PeekMessageW call ss_input_synth after the posted messages): the order of Learn "About Messages and Message Queues" (sent, posted, input, sent, WM_PAINT, WM_TIMER). Every number that a Learn
 * page does not give is a choice WITHOUT A SOURCE, marked S-... (listed with the withdrawal condition in docs/decisions/0136-input-roundtrip-and-timers.md). Learn pages read:
 *   WM_NCHITTEST (inputdev/wm-nchittest), WM_SETCURSOR (menurc/wm-setcursor), WM_MOUSEACTIVATE, WM_MOUSEMOVE, WM_LBUTTONDOWN, WM_MOUSELEAVE, WM_MOUSEHOVER, TrackMouseEvent, TRACKMOUSEEVENT, _TrackMouseEvent,
 *   WM_KEYDOWN, WM_CHAR, GetDoubleClickTime, GetMessageTime, GetMessagePos, MessageBeep (quoted below where they decide a value). */
#define SS_INPUT_IMPL 1
#include <inttypes.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_imports.h"
#include "ss_sys.h"
#include "ss_gdc.h"
#include "ss_screen.h"
#include "ss_thread.h"
#include "ss_win.h"
#include "ss_cursor.h"
#include "ss_input.h"
#include "ss_sysmetrics.h"

void ss_imp_SetCursor(void) __attribute__((weak));
static uint64_t clk(void) { return ss_sys_clock_ticks(); }
/* ------------------------------------------------------------------------------------------------------------- the key and button state */
#define VK_LBUTTON_ 0x01u
#define VK_RBUTTON_ 0x02u
#define VK_MBUTTON_ 0x04u
#define VK_SHIFT_   0x10u
#define VK_CONTROL_ 0x11u
#define VK_MENU_    0x12u
#define VK_CAPITAL_ 0x14u
#define VK_ESCAPE_  0x1Bu
#define VK_F4_      0x73u
#define VK_F5_      0x74u
#define VK_F6_      0x75u
#define VK_F8_      0x77u
#define VK_F9_      0x78u
#define VK_F10_     0x79u
#define VK_F12_     0x7Bu
#define VK_NUMLOCK_ 0x90u
#define VK_SCROLL_  0x91u
#define VK_LSHIFT_  0xA0u
#define VK_RSHIFT_  0xA1u
#define VK_LCONTROL_ 0xA2u
#define VK_RCONTROL_ 0xA3u
#define VK_LMENU_   0xA4u
#define VK_RMENU_   0xA5u

static uint8_t key_async[256];     /* GetAsyncKeyState: the hardware state at the time of the ss_input_host_* call (bit 7 down, bit 0 toggled) */
static uint8_t key_sync[256];      /* GetKeyState / GetKeyboardState: "changes as a thread reads key messages from its message queue" (Learn GetKeyState): set when the message is made */

static void set_key(uint8_t *t, uint32_t vk, int down)
{
    uint32_t g = 0;

    if (vk > 255) return;
    if (down && !(t[vk] & 0x80) && (vk == VK_CAPITAL_ || vk == VK_NUMLOCK_ || vk == VK_SCROLL_)) t[vk] ^= 1u;
    t[vk] = (uint8_t)((t[vk] & 1u) | (down ? 0x80u : 0u));
    /* the generic codes follow their left / right keys (Learn GetKeyState: VK_SHIFT, VK_CONTROL, VK_MENU and VK_LSHIFT ... are accepted) */
    if (vk == VK_LSHIFT_ || vk == VK_RSHIFT_) g = VK_SHIFT_;
    else if (vk == VK_LCONTROL_ || vk == VK_RCONTROL_) g = VK_CONTROL_;
    else if (vk == VK_LMENU_ || vk == VK_RMENU_) g = VK_MENU_;
    if (g) {
        int any = (t[g == VK_SHIFT_ ? VK_LSHIFT_ : g == VK_CONTROL_ ? VK_LCONTROL_ : VK_LMENU_] & 0x80) || (t[g == VK_SHIFT_ ? VK_RSHIFT_ : g == VK_CONTROL_ ? VK_RCONTROL_ : VK_RMENU_] & 0x80);

        t[g] = (uint8_t)((t[g] & 1u) | (any ? 0x80u : 0u));
    }
}

/* Learn GetKeyState: "If the high-order bit is 1, the key is down; otherwise, it is up. If the low-order bit is 1, the key is toggled." The result is a SHORT: bit 15 and bit 0. Learn GetAsyncKeyState: the same layout
 * for the state "at the time of the call" (the hardware state). The mouse buttons are virtual keys 1, 2 and 4 in both. */
uint64_t ss_input_key_state(uint32_t vk, int async)
{
    const uint8_t *t = async ? key_async : key_sync;
    uint8_t s;

    vk &= 0xFFu;
    s = t[vk];
    return (uint64_t)(((s & 0x80u) ? 0x8000u : 0u) | (s & 1u));
}

static uint32_t mk_flags(void)
{
    uint32_t f = 0;

    if (key_async[VK_LBUTTON_] & 0x80) f |= 0x0001u;
    if (key_async[VK_RBUTTON_] & 0x80) f |= 0x0002u;
    if (key_async[VK_SHIFT_] & 0x80) f |= 0x0004u;
    if (key_async[VK_CONTROL_] & 0x80) f |= 0x0008u;
    if (key_async[VK_MBUTTON_] & 0x80) f |= 0x0010u;
    return f;
}

/* The US scan codes (set 1) of the virtual keys (S-us-layout; see MapVirtualKeyW below). */
static const uint8_t scan_of_vk[256] = {
    [0x08] = 0x0E, [0x09] = 0x0F, [0x0D] = 0x1C, [0x10] = 0x2A, [0x11] = 0x1D, [0x12] = 0x38, [0x14] = 0x3A, [0x1B] = 0x01, [0x20] = 0x39, [0x21] = 0x49, [0x22] = 0x51, [0x23] = 0x4F, [0x24] = 0x47,
    [0x25] = 0x4B, [0x26] = 0x48, [0x27] = 0x4D, [0x28] = 0x50, [0x2D] = 0x52, [0x2E] = 0x53,
    ['0'] = 0x0B, ['1'] = 0x02, ['2'] = 0x03, ['3'] = 0x04, ['4'] = 0x05, ['5'] = 0x06, ['6'] = 0x07, ['7'] = 0x08, ['8'] = 0x09, ['9'] = 0x0A,
    ['A'] = 0x1E, ['B'] = 0x30, ['C'] = 0x2E, ['D'] = 0x20, ['E'] = 0x12, ['F'] = 0x21, ['G'] = 0x22, ['H'] = 0x23, ['I'] = 0x17, ['J'] = 0x24, ['K'] = 0x25, ['L'] = 0x26, ['M'] = 0x32,
    ['N'] = 0x31, ['O'] = 0x18, ['P'] = 0x19, ['Q'] = 0x10, ['R'] = 0x13, ['S'] = 0x1F, ['T'] = 0x14, ['U'] = 0x16, ['V'] = 0x2F, ['W'] = 0x11, ['X'] = 0x2D, ['Y'] = 0x15, ['Z'] = 0x2C,
    [0x70] = 0x3B, [0x71] = 0x3C, [0x72] = 0x3D, [0x73] = 0x3E, [0x74] = 0x3F, [0x75] = 0x40, [0x76] = 0x41, [0x77] = 0x42, [0x78] = 0x43, [0x79] = 0x44, [0x7A] = 0x57, [0x7B] = 0x58,
    [0xA0] = 0x2A, [0xA1] = 0x36, [0xA2] = 0x1D, [0xA3] = 0x1D, [0xA4] = 0x38, [0xA5] = 0x38,
    [0xBA] = 0x27, [0xBB] = 0x0D, [0xBC] = 0x33, [0xBD] = 0x0C, [0xBE] = 0x34, [0xBF] = 0x35, [0xC0] = 0x29, [0xDB] = 0x1A, [0xDC] = 0x2B, [0xDD] = 0x1B, [0xDE] = 0x28,
};

/* ------------------------------------------------------------------------------------------------------------- the pointer */
void ss_input_pointer(int32_t *x, int32_t *y) { ss_win_pointer_get(x, y); }

/* ------------------------------------------------------------------------------------------------------------- the raw event queue */
typedef struct {
    int kind;
    int32_t x, y;           /* the pointer at the event (screen) */
    int32_t data;           /* button / wheel delta */
    uint32_t vk, scan;
    int ext, repeat;
    int ime;                /* Issue #1947: a key an IME took (ss_input.h): the window that holds the composition gets no message for it */
    uint32_t unit;          /* the UTF-16 code unit the page says the key types (ss_input.h SS_IN_KEY_UNIT_SHIFT); 0 = none */
    int locks, caps, num;   /* the page's CapsLock / NumLock state for this event (ss_input.h SS_IN_KEY_LOCKS) */
    uint32_t mk;            /* MK_* flags at the event (the keys and buttons the host held when it fed the event in) */
    uint64_t hwnd;          /* taskbar target or detached presentation root (0 for desktop hardware input) */
    uint64_t ticks;
} hwev;
#define EV_MAX 512u
static hwev evq[EV_MAX];
static unsigned ev_head, ev_n;
static unsigned last_consumer = (unsigned)-1;   /* decision 0280, L1c: the thread that last took a host event out of the queue or retrieved a message made of one */
/* Issue #1947 / #2251: the composition shown in the window ime_hwnd, in UTF-16 units (the units that the next SS_TXT_COMPOSE / SS_TXT_COMMIT / SS_TXT_CANCEL with first takes away). ime_hwnd is 0 when no
 * composition is open; a commit or a cancel closes it, and only an open composition withholds the IME keys from its window (translate_key) */
static uint64_t ime_hwnd;
static unsigned ime_len;
/* Issue #2251: the unit the page typed with the key-down of each virtual key, while the key is down (hwev.unit, translate_key); ss_input_translate makes the WM_CHAR from it. Only one key message is made at a time
 * (ss_input_synth takes the next event when the queue of messages is empty), so the entry is the key's own when its TranslateMessage runs. kdown_ime: the key-down was one an IME took (its text comes as text records) */
static uint32_t kdown_unit[256];
static uint8_t kdown_ime[256];

#define OUT_MAX 128u   /* Issue #1947: one text event takes away a composition of ime_len units (one WM_KEYDOWN VK_BACK each) and then posts its unit. Known limit: a take-away of more than 127 units
                        * overflows this queue and out_push drops the rest (a rename box's composition is a few units; the messages are not chunked across calls) */
static struct { ss_tmsg m[OUT_MAX]; unsigned head, n; unsigned thread; } outq;

static uint32_t lparam_xy(int32_t x, int32_t y) { return ((uint32_t)(uint16_t)y << 16) | (uint32_t)(uint16_t)x; }
static int ev_thread(const hwev *e, unsigned *thread);

/* Learn GetQueueStatus / MsgWaitForMultipleObjects: QS_MOUSEMOVE, QS_MOUSEBUTTON and QS_KEY say "new input" in the queue of the thread the event is for (WaitMessage and MsgWait return for them). */
static void note_changebits(const hwev *e)
{
    unsigned t;
    ss_tqueue *q;

    if (!ev_thread(e, &t)) return;
    q = ss_thread_queue(t, 1);
    if (q) q->changebits |= e->kind == SS_IN_MOVE ? SS_QS_MOUSEMOVE : (e->kind == SS_IN_KDOWN || e->kind == SS_IN_KUP || e->kind == SS_IN_TEXT) ? SS_QS_KEY : SS_QS_MOUSEBUTTON;
}

static int host_mouse(uint64_t hwnd, int kind, int32_t x, int32_t y, int32_t data)
{
    hwev *e;
    unsigned b;

    if (kind != SS_IN_MOVE && kind != SS_IN_BDOWN && kind != SS_IN_BUP && kind != SS_IN_WHEEL && kind != SS_IN_HWHEEL) return 0;
    /* S-pointer-clamp: the pointer cannot leave the virtual screen (the page of SetCursorPos adjusts a point outside the clip rectangle; the screen is the rectangle, as ss_win.c's setter does) */
    if (!hwnd) {
        if (x < 0) x = 0;
        if (y < 0) y = 0;
        if (x > SS_GDC_HORZRES - 1) x = SS_GDC_HORZRES - 1;
        if (y > SS_GDC_VERTRES - 1) y = SS_GDC_VERTRES - 1;
        ss_win_host_pointer_set(x, y);
        ss_win_pointer_get(&x, &y);
    } else {
        ss_win_pointer_set(x, y);
    }
    if (kind == SS_IN_MOVE && ev_n > 0) {
        hwev *tail = &evq[(ev_head + ev_n - 1u) % EV_MAX];

        if (tail->kind == SS_IN_MOVE && tail->hwnd == hwnd && tail->mk == mk_flags()) {
            tail->x = x;
            tail->y = y;
            tail->ticks = clk();
            return 1;
        }
    }
    if (!hwnd && kind == SS_IN_MOVE && ev_n == 0 && outq.n == 1u) {
        ss_tmsg *m = &outq.m[outq.head];
        ss_win_iview v;

        int hosted;

        (void)ss_win_detached_group(m->hwnd, &hosted);
        if (!hosted && m->msg == SS_WM_MOUSEMOVE && m->wp == mk_flags() && ss_win_input_view(m->hwnd, &v)) {
            m->lp = lparam_xy(x - v.ox, y - v.oy);
            m->ptx = x;
            m->pty = y;
            m->time = (uint32_t)(clk() / SS_TICKS_PER_MS);
            return 1;
        }
    }
    if (ev_n >= EV_MAX) return 0;
    if (kind == SS_IN_BDOWN || kind == SS_IN_BUP) {
        b = data == (int32_t)SS_IN_BTN_R ? VK_RBUTTON_ : data == (int32_t)SS_IN_BTN_M ? VK_MBUTTON_ : VK_LBUTTON_;
        set_key(key_async, b, kind == SS_IN_BDOWN);
    }
    e = &evq[(ev_head + ev_n) % EV_MAX];
    memset(e, 0, sizeof *e);
    e->kind = kind;
    e->hwnd = hwnd;
    e->x = x;
    e->y = y;
    e->data = data;
    e->mk = mk_flags();
    e->ticks = clk();
    ev_n++;
    note_changebits(e);
    ss_thread_wake_check();
    return 1;
}

int ss_input_host_mouse(int kind, int32_t x, int32_t y, int32_t data) { return host_mouse(0, kind, x, y, data); }

static int host_key(uint64_t hwnd, int kind, uint32_t vk, uint32_t scan, int extended)
{
    hwev *e;

    if (kind != SS_IN_KDOWN && kind != SS_IN_KUP) return 0;
    if (ev_n >= EV_MAX || vk == 0 || vk > 255) return 0;
    e = &evq[(ev_head + ev_n) % EV_MAX];
    memset(e, 0, sizeof *e);
    e->kind = kind;
    e->hwnd = hwnd;
    ss_win_pointer_get(&e->x, &e->y);
    e->vk = vk;
    e->scan = scan;
    e->ext = (extended & SS_IN_KEY_EXT) != 0;
    e->ime = (extended & SS_IN_KEY_IME) != 0;
    e->locks = (extended & SS_IN_KEY_LOCKS) != 0;
    e->caps = (extended & SS_IN_KEY_CAPS) != 0;
    e->num = (extended & SS_IN_KEY_NUM) != 0;
    e->unit = ((uint32_t)extended >> SS_IN_KEY_UNIT_SHIFT) & 0xFFFFu;
    e->repeat = kind == SS_IN_KDOWN && (key_async[vk] & 0x80) != 0;     /* a key that is down and goes down again: auto-repeat */
    e->ticks = clk();
    set_key(key_async, vk, kind == SS_IN_KDOWN);
    ev_n++;
    note_changebits(e);
    ss_thread_wake_check();
    return 1;
}

int ss_input_host_key(int kind, uint32_t vk, uint32_t scan, int extended) { return host_key(0, kind, vk, scan, extended); }

/* Issue #1947: a text unit (ss_input.h SS_TXT_*) is queued like a key: its target is the key target when it is taken (translate_text). `ext` carries `first`, `vk` the code unit.
 * hwnd is the detached root the unit is for (0 = the desktop, ss_input_host_text); a detached root's unit goes to the focus window of that root, as its keys do (key_target). */
static int host_text(uint64_t hwnd, int op, uint32_t unit, int first)
{
    hwev *e;

    if (op != SS_TXT_COMPOSE && op != SS_TXT_COMMIT && op != SS_TXT_CANCEL) return 0;
    if (ev_n >= EV_MAX) return 0;
    e = &evq[(ev_head + ev_n) % EV_MAX];
    memset(e, 0, sizeof *e);
    e->kind = SS_IN_TEXT;
    e->hwnd = hwnd;
    e->data = op;
    e->vk = unit & 0xFFFFu;
    e->ext = first != 0;
    ss_win_pointer_get(&e->x, &e->y);
    e->ticks = clk();
    ev_n++;
    note_changebits(e);
    ss_thread_wake_check();
    return 1;
}

int ss_input_host_text(int op, uint32_t unit, int first) { return host_text(0, op, unit, first); }

int ss_input_host_detached(uint64_t hwnd, int kind, int32_t a, int32_t b, int32_t c)
{
    int32_t x, y;
    unsigned thread;
    hwev *e;

    if (kind == SS_IN_DETACHED_HOST) return ss_win_detached_host(hwnd, a != 0);
    if (!ss_win_detached_view(hwnd, &x, &y, &thread)) return 0;
    if (kind >= SS_IN_MOVE && kind <= SS_IN_WHEEL) {
        if (a < 0 || a > INT16_MAX || b < 0 || b > INT16_MAX) return 0;
        return host_mouse(hwnd, kind, x + a, y + b, c);
    }
    if (kind == SS_IN_KDOWN || kind == SS_IN_KUP) return host_key(hwnd, kind, (uint32_t)a, (uint32_t)b, c);
    if (kind == SS_IN_TEXT) return host_text(hwnd, a, (uint32_t)b, c);
    if (kind != SS_IN_DETACHED_CLOSE && kind != SS_IN_DETACHED_SIZE) return 0;
    if (kind == SS_IN_DETACHED_SIZE && (a < 1 || (uint32_t)a > SS_SCREEN_MAX_W || b < 1 || (uint32_t)b > SS_SCREEN_MAX_H)) return 0;
    if (ev_n >= EV_MAX) return 0;
    e = &evq[(ev_head + ev_n) % EV_MAX];
    memset(e, 0, sizeof *e);
    e->hwnd = hwnd;
    e->kind = kind;
    e->x = a;
    e->y = b;
    ev_n++;
    note_changebits(e);
    ss_thread_wake_check();
    return 1;
}

unsigned ss_input_host_pending(void) { return ev_n; }

int ss_input_host_display(uint32_t w, uint32_t h)
{
    hwev *e;

    if (w < SS_SCREEN_MIN_W || w > SS_SCREEN_MAX_W || h < SS_SCREEN_MIN_H || h > SS_SCREEN_MAX_H) return 0;
    if (ev_n >= EV_MAX) return 0;
    e = &evq[(ev_head + ev_n) % EV_MAX];
    memset(e, 0, sizeof *e);
    e->kind = SS_IN_DISPLAY;
    e->x = (int32_t)w;
    e->y = (int32_t)h;
    e->ticks = clk();
    ev_n++;
    note_changebits(e);
    ss_thread_wake_check();
    return 1;
}

/* Decision 0267 (alpha10): see ss_input.h. The event is for the thread that owns the window (ev_thread); the system command is sent when that thread retrieves messages (translate: apply_syscmd). */
int ss_input_host_syscommand(uint64_t hwnd, uint32_t cmd)
{
    hwev *e;
    ss_win_iview v;

    if (cmd != 0xF020u && cmd != 0xF030u && cmd != 0xF060u && cmd != 0xF120u) return 0;
    if (!ss_win_input_view(hwnd, &v) || v.parent) return 0;
    if (ev_n >= EV_MAX) return 0;
    e = &evq[(ev_head + ev_n) % EV_MAX];
    memset(e, 0, sizeof *e);
    e->kind = SS_IN_SYSCMD;
    e->hwnd = hwnd;
    e->data = (int32_t)cmd;
    e->ticks = clk();
    ev_n++;
    note_changebits(e);
    ss_thread_wake_check();
    return 1;
}

/* ------------------------------------------------------------------------------------------------------------- tracking (TrackMouseEvent), the window under the cursor */
#define TRK_MAX 256u
typedef struct {
    int used;
    uint64_t hwnd;
    uint32_t flags;           /* TME_HOVER, TME_LEAVE, TME_NONCLIENT */
    uint32_t hover_ms;        /* the actual time-out (never HOVER_DEFAULT) */
    uint64_t hover_due;       /* virtual ticks, 0 = no hover timer */
    int32_t ax, ay;           /* the hover rectangle's centre (screen) */
} trk;
static trk trks[TRK_MAX];
static uint64_t cursor_win;   /* the window the pointer was in at the last translated move */

/* S-hover-defaults: Learn TRACKMOUSEEVENT: "The system default hover time-out is initially the menu drop-down time, which is 400 milliseconds"; "The system default hover rectangle is the same as the double-click rectangle"
 * (SM_CXDOUBLECLK x SM_CYDOUBLECLK; the page gives no size: 4 x 4 pixels, the value ss_sysmetrics.c answers for SM_CXDOUBLECLK, is used, centred on the point where the hover began). */
#define HOVER_DEFAULT_MS 400u
#define HOVER_RECT_W 4
#define HOVER_RECT_H 4

static trk *trk_find(uint64_t h)
{
    unsigned k;

    for (k = 0; k < TRK_MAX; k++)
        if (trks[k].used && trks[k].hwnd == h) return &trks[k];
    return NULL;
}

static void trk_drop(trk *t) { memset(t, 0, sizeof *t); }

void ss_input_window_gone(uint64_t hwnd)
{
    trk *t = trk_find(hwnd);

    if (t) trk_drop(t);
    if (cursor_win == hwnd) cursor_win = 0;
}

/* Is the pointer over window h: the deepest visible window at the pointer is h. Learn TrackMouseEvent: "If the mouse is not over the specified window or area, a leave notification is generated immediately and no
 * further tracking is performed" (S-over: "over" is the window found by the hit test of the pointer, so a child under the pointer takes it from its parent, as it does for the messages). */
static int pointer_over(uint64_t h)
{
    int32_t x, y;

    ss_win_pointer_get(&x, &y);
    return ss_win_input_hit(x, y) == h;
}

/* comctl32!_TrackMouseEvent / user32!TrackMouseEvent. Learn TRACKMOUSEEVENT: TME_CANCEL "The caller wants to cancel a prior tracking request. The caller should also specify the type of tracking that it wants to
 * cancel"; TME_HOVER "If the caller requests hover tracking while hover tracking is already active, the hover timer will be reset. This flag is ignored if the mouse pointer is not over the specified window or area";
 * TME_LEAVE "If the mouse is not over the specified window or area, a leave notification is generated immediately and no further tracking is performed"; TME_QUERY "The function fills in the structure instead of
 * treating it as a tracking request ... the hover time-out returned is always the actual time-out and not HOVER_DEFAULT". Returns 1 on success; 0 and the last error set by the caller on an invalid window. */
int ss_input_track(uint32_t flags, uint64_t hwnd, uint32_t hover_ms, ss_input_track_t *query)
{
    ss_win_iview v;
    trk *t;
    unsigned owner;

    if (!ss_win_input_view(hwnd, &v)) return 0;
    owner = v.owner;
    t = trk_find(hwnd);
    if (flags & SS_TME_QUERY) {
        memset(query, 0, sizeof *query);
        query->hwnd = t ? t->hwnd : 0;
        query->flags = t ? t->flags : 0;
        query->hover_ms = t && (t->flags & SS_TME_HOVER) ? t->hover_ms : 0;
        return 1;
    }
    if (flags & SS_TME_CANCEL) {
        if (t) {
            t->flags &= ~(flags & (SS_TME_HOVER | SS_TME_LEAVE));
            if (flags & SS_TME_HOVER) t->hover_due = 0;
            if (!(t->flags & (SS_TME_HOVER | SS_TME_LEAVE))) trk_drop(t);
        }
        return 1;
    }
    if ((flags & SS_TME_LEAVE) && !pointer_over(hwnd)) {
        /* the leave notification is generated at once, and "no further tracking is performed" (hover included) */
        (void)ss_thread_post(owner, hwnd, (flags & SS_TME_NONCLIENT) ? SS_WM_NCMOUSELEAVE : SS_WM_MOUSELEAVE, 0, 0);
        if (t) trk_drop(t);
        return 1;
    }
    if (!t) {
        unsigned k;

        for (k = 0; k < TRK_MAX; k++)
            if (!trks[k].used) {
                t = &trks[k];
                break;
            }
        if (!t) {
            ss_warn("TrackMouseEvent", 0);
            t = &trks[0];
        }
        memset(t, 0, sizeof *t);
        t->used = 1;
        t->hwnd = hwnd;
    }
    t->flags = (t->flags & ~SS_TME_NONCLIENT) | (flags & (SS_TME_HOVER | SS_TME_LEAVE | SS_TME_NONCLIENT));
    if ((flags & SS_TME_HOVER) && pointer_over(hwnd)) {
        int32_t x, y;

        t->hover_ms = hover_ms == SS_HOVER_DEFAULT ? HOVER_DEFAULT_MS : hover_ms;
        ss_win_pointer_get(&x, &y);
        t->ax = x;
        t->ay = y;
        t->hover_due = clk() + (uint64_t)t->hover_ms * SS_TICKS_PER_MS;     /* "the hover timer will be reset" */
    } else {
        t->flags &= ~SS_TME_HOVER;                                         /* "This flag is ignored if the mouse pointer is not over the specified window" */
        t->hover_due = 0;
    }
    if (!(t->flags & (SS_TME_HOVER | SS_TME_LEAVE))) trk_drop(t);
    return 1;
}

uint64_t ss_input_next_tick(unsigned thread)
{
    unsigned k;
    uint64_t best = 0;
    ss_win_iview v;

    for (k = 0; k < TRK_MAX; k++) {
        if (!trks[k].used || !trks[k].hover_due) continue;
        if (!ss_win_input_view(trks[k].hwnd, &v) || v.owner != thread) continue;
        if (!best || trks[k].hover_due < best) best = trks[k].hover_due;
    }
    return best;
}

/* ------------------------------------------------------------------------------------------------------------- translation of a raw event into messages */
/* The messages made for one thread, in order, before the retrieval call picks one (a message that PM_NOREMOVE leaves stays here; declared near evq). */

/* 1 when the message is made (in outq, or posted to the other thread), 0 when it is dropped (the queue is full) */
static int out_push(unsigned thread, uint64_t hwnd, uint32_t msg, uint64_t wp, uint64_t lp, uint64_t ticks, int32_t px, int32_t py)
{
    ss_tmsg *m;

    /* Never mix messages for two different owner threads inside the single-thread outq (e.g. WM_MOUSELEAVE
     * for thread 0 when moving into PluginManager on thread N): route the mismatched thread directly via post. */
    if (outq.n > 0 && outq.thread != thread) {
        return ss_thread_post ? ss_thread_post(thread, hwnd, msg, wp, lp) != 0 : 0;
    }
    if (outq.n >= OUT_MAX) return 0;
    outq.thread = thread;
    m = &outq.m[(outq.head + outq.n) % OUT_MAX];
    memset(m, 0, sizeof *m);
    m->hwnd = hwnd;
    m->msg = msg;
    m->wp = wp;
    m->lp = lp;
    m->time = (uint32_t)(ticks / SS_TICKS_PER_MS);
    m->ptx = px;
    m->pty = py;
    outq.n++;
    return 1;
}

/* The window that gets the mouse event: the capture window if some window has the capture, else the window at the point. Learn WM_MOUSEMOVE: "If the mouse is not captured, the message is posted to the window that contains
 * the cursor. Otherwise, the message is posted to the window that has captured the mouse." Decision 0324 (replaces S-disabled-drops of decision 0136): the window is the first of ss_win_input_hit_list, which skips a
 * disabled child (the window beneath it gets the event) and finds a disabled pop-up or top-level window itself; translate_mouse answers that one with WM_SETCURSOR(HTERROR) and gives it no mouse message (Wine 10.0,
 * window_from_point and process_mouse_message, UNOFFICIAL; Learn WindowFromPoint "does not retrieve a handle to a hidden or disabled window"; the page of mouse input says nothing about a click on a disabled window). */
static uint64_t mouse_target(uint64_t root, int32_t x, int32_t y, unsigned *thread, int *captured)
{
    unsigned ct;
    uint64_t c = ss_win_input_capture_any(&ct);
    ss_win_iview v;
    uint64_t h = 0;

    *captured = 0;
    if (c) {
        int hosted;
        uint32_t group = ss_win_detached_group(c, &hosted);

        if (root ? !hosted || SS_WIN_HANDLE_BASE + 4u * (uint64_t)group != root : hosted) c = 0;
    }
    if (c) {
        *captured = 1;
        *thread = ct;
        return c;
    }
    if (root) (void)ss_win_input_hit_group(root, x, y, &h, 1);
    else h = ss_win_input_hit(x, y);
    if (!h || !ss_win_input_view(h, &v)) {
        return 0;
    }
    *thread = v.owner;
    return h;
}

static uint64_t key_target(uint64_t root, unsigned *thread)
{
    uint64_t h = ss_win_input_key_target(thread);
    int hosted;
    uint32_t group = ss_win_detached_group(h, &hosted);
    ss_win_iview v;

    if (!root) return hosted ? 0 : h;
    if (hosted && SS_WIN_HANDLE_BASE + 4u * (uint64_t)group == root) return h;
    if (!ss_win_input_view(root, &v) || !v.visible || !v.enabled) return 0;
    *thread = v.owner;
    return root;
}

static int send_hittest(const char *api, uint64_t h, int32_t x, int32_t y)
{
    return (int16_t)(uint16_t)ss_win_input_send(api, h, SS_WM_NCHITTEST, 0, lparam_xy(x, y));
}

/* #1390: the default answer of DefWindowProc to WM_NCHITTEST for a sizable window (WS_THICKFRAME, not maximised, not minimised), used only when the window's own procedure does not answer. Windows draws the frame outside the
 * client area; this model's windows have no frame (decision 0123, S-nc-zero), so the border is the band inside the window, SM_CXSIZEFRAME + SM_CXPADDEDBORDER (ss_sysmetrics.h) wide at the DPI of the screen. Learn WM_NCHITTEST: the sizing
 * codes are the eight directions; a corner is the square where two bands meet. Returns the sizing code of the point (x, y) in v, or 0 when v has no border or the point is not in one. */
static int sizing_ht(const ss_win_iview *v, int32_t x, int32_t y)
{
    int32_t b = (int32_t)(((uint32_t)(SS_SM_SIZEFRAME_96 + SS_SM_PADDEDBORDER_96) * ss_screen_dpi() + 48u) / 96u);
    int l, r, t, bt;

    if (!(v->style & SS_WS_THICKFRAME) || (v->style & (SS_WS_MAXIMIZE | SS_WS_MINIMIZE))) return 0;
    if (x < v->ox || y < v->oy || x >= v->ox + v->cx || y >= v->oy + v->cy) return 0;
    l = x < v->ox + b;
    r = x >= v->ox + v->cx - b;
    t = y < v->oy + b;
    bt = y >= v->oy + v->cy - b;
    if (t && l) return SS_HTTOPLEFT;
    if (t && r) return SS_HTTOPRIGHT;
    if (bt && l) return SS_HTBOTTOMLEFT;
    if (bt && r) return SS_HTBOTTOMRIGHT;
    if (l) return SS_HTLEFT;
    if (r) return SS_HTRIGHT;
    if (t) return SS_HTTOP;
    if (bt) return SS_HTBOTTOM;
    return 0;
}

/* S-setcursor-sizing (a choice): a sizing border (the codes of sizing_ht) shows the sizing cursor of its direction, as DefWindowProc does on Windows. The page gives the arrow only for a point outside the
 * client area and names no cursor for a border. Returns the handle of the cursor (ss_cursor.h), or 0 for any other code. */
static uint64_t sizing_cursor(uint32_t ht)
{
    switch (ht) {
    case SS_HTLEFT:
    case SS_HTRIGHT: return ss_cursor_image_handle_of(SS_CURSOR_IDC_SIZEWE);
    case SS_HTTOP:
    case SS_HTBOTTOM: return ss_cursor_image_handle_of(SS_CURSOR_IDC_SIZENS);
    case SS_HTTOPLEFT:
    case SS_HTBOTTOMRIGHT: return ss_cursor_image_handle_of(SS_CURSOR_IDC_SIZENWSE);
    case SS_HTTOPRIGHT:
    case SS_HTBOTTOMLEFT: return ss_cursor_image_handle_of(SS_CURSOR_IDC_SIZENESW);
    default: return 0;
    }
}

/* The thread the head event is for. */
static int ev_thread(const hwev *e, unsigned *thread)
{
    int cap;

    if (e->hwnd && e->kind != SS_IN_SYSCMD) {
        int32_t x, y;

        if (!ss_win_detached_view(e->hwnd, &x, &y, thread)) return 0;
        if (e->kind == SS_IN_DETACHED_CLOSE || e->kind == SS_IN_DETACHED_SIZE) return 1;
    }
    if (e->kind == SS_IN_KDOWN || e->kind == SS_IN_KUP || e->kind == SS_IN_TEXT) return key_target(e->hwnd, thread) != 0;
    if ((e->kind == SS_IN_WHEEL || e->kind == SS_IN_HWHEEL) && !e->hwnd) return ss_win_input_key_target(thread) != 0;
    if (e->kind == SS_IN_DISPLAY) {   /* decision 0212: a system event, for the GUI thread: every window of this guest is owned by thread 0 (S-display-thread, a choice) */
        *thread = 0;
        return 1;
    }
    if (e->kind == SS_IN_SYSCMD) {    /* decision 0267: for the thread that owns the window; a window that is gone has no target (the event is dropped) */
        ss_win_iview v;

        if (!ss_win_input_view(e->hwnd, &v)) return 0;
        *thread = v.owner;
        return 1;
    }
    return mouse_target(e->hwnd, e->x, e->y, thread, &cap) != 0;
}

int ss_input_settled(void)
{
    if (ev_n || outq.n) return 0;
    return last_consumer == (unsigned)-1 || ss_thread_in_message_wait(last_consumer);
}

int ss_input_has_event(unsigned thread)
{
    unsigned t;
    uint64_t now = clk();
    ss_win_iview v;
    unsigned k;

    if (outq.n && outq.thread == thread) return 1;
    for (k = 0; k < TRK_MAX; k++)
        if (trks[k].used && trks[k].hover_due && trks[k].hover_due <= now && ss_win_input_view(trks[k].hwnd, &v) && v.owner == thread) return 1;
    if (!ev_n) return 0;
    if (!ev_thread(&evq[ev_head], &t)) {
        /* the event goes to no window: it is consumed by the next retrieval of thread 0 (S-no-target: dropped there) */
        return thread == 0;
    }
    return t == thread;
}

/* True when the next hardware input awaiting `thread` is strictly a pointer move (not a button, wheel, key, hover, or display event). */
int ss_input_next_is_move(unsigned thread)
{
    unsigned t, k;
    uint64_t now;
    ss_win_iview v;

    if (outq.n) return outq.thread == thread && outq.m[outq.head].msg == SS_WM_MOUSEMOVE;
    if (!ev_n || evq[ev_head].kind != SS_IN_MOVE) return 0;
    now = clk();
    for (k = 0; k < TRK_MAX; k++)
        if (trks[k].used && trks[k].hover_due && trks[k].hover_due <= now && ss_win_input_view(trks[k].hwnd, &v) && v.owner == thread) return 0;
    return ev_thread(&evq[ev_head], &t) && t == thread;
}

static const uint32_t btn_down[3] = { 0x0201u, 0x0204u, 0x0207u };      /* WM_LBUTTONDOWN, WM_RBUTTONDOWN, WM_MBUTTONDOWN (winuser.h: not on the Learn pages read) */
static uint64_t last_click_ticks, last_click_win;
static int32_t last_click_x, last_click_y;
static int last_click_btn = -1;
/* S-doubleclick-time: GetDoubleClickTime has no default on its page ("the current double-click time", at most 5000 ms): 500 ms is the value used. The double-click rectangle is 4 x 4 (SM_CXDOUBLECLK). */
#define DOUBLE_CLICK_MS 500u

/* Learn WM_PARENTNOTIFY (inputmsg/wm-parentnotify): sent to the ancestors of a child window while the child is WS_CHILD and has no WS_EX_NOPARENTNOTIFY ("All child windows, except those that have the WS_EX_NOPARENTNOTIFY
 * extended window style, send this message to their parent windows"; "This message is also sent to all ancestor windows of the child window, including the top-level window"). The same loop as Wine 10.0's
 * send_parent_notify (win32u/message.c). The point is given in screen coordinates and goes to each ancestor in its own client coordinates. */
static void send_parent_notify(uint64_t hwnd, uint32_t event, int32_t sx, int32_t sy)
{
    ss_win_iview v, pv;
    unsigned guard;

    for (guard = 0; guard < 64; guard++) {
        if (!ss_win_input_view(hwnd, &v)) break;
        if (!(v.style & 0x40000000u)) break;                                  /* WS_CHILD */
        if (v.exstyle & 0x00000004u) break;                                   /* WS_EX_NOPARENTNOTIFY */
        if (!v.parent || !ss_win_input_view(v.parent, &pv)) break;
        hwnd = v.parent;
        (void)ss_win_input_send("input", hwnd, 0x0210u, event & 0xFFFFu, lparam_xy(sx - pv.ox, sy - pv.oy));
    }
}

/* the pointer left every window: the leave notification of the window it was in */
static void pointer_over_nothing(const hwev *e)
{
    if (e->kind == SS_IN_MOVE && cursor_win) {
        trk *tr = trk_find(cursor_win);
        ss_win_iview ov;

        if (tr && (tr->flags & SS_TME_LEAVE) && ss_win_input_view(cursor_win, &ov)) {
            out_push(ov.owner, cursor_win, (tr->flags & SS_TME_NONCLIENT) ? SS_WM_NCMOUSELEAVE : SS_WM_MOUSELEAVE, 0, 0, e->ticks, e->x, e->y);
            trk_drop(tr);
        }
        cursor_win = 0;
    }
}

/* Decision 0323 (replaces S-httransparent of decision 0136, which dropped the event). Learn WM_NCHITTEST, HTTRANSPARENT: "In a window currently covered by another window in the same thread (the message will be sent to
 * underlying windows in the same thread until one of them returns a code that is not HTTRANSPARENT)". The windows that contain the point are walked in the order of Wine 10.0's window_from_point (win32u/window.c,
 * UNOFFICIAL: the list of ss_win_input_hit_list, a child before its parent, a sibling below after the whole of the one above): each one that belongs to the thread of the first one is sent WM_NCHITTEST; the first
 * answer that is not HTTRANSPARENT decides the window and the hit-test code; a window of another thread is not asked (Wine: HTCLIENT, "the hit test is only sent to windows of the current thread"). A disabled
 * window ends the walk with HTERROR (decision 0324: window_from_point checks WS_DISABLED before it sends WM_NCHITTEST, for the first window as for the others). When every window answers HTTRANSPARENT
 * there is no window (Wine: the result is NULL). `first` is the window mouse_target found, `thread` its thread. Returns the window (0 = none) and its hit-test code in *ht. */
#define HIT_LIST_MAX 64u
static uint64_t hit_walk(uint64_t root, int32_t x, int32_t y, uint64_t first, unsigned thread, int *ht)
{
    uint64_t list[HIT_LIST_MAX];
    unsigned n, k;
    ss_win_iview fv;
    int r;

    if (ss_win_input_view(first, &fv) && !fv.enabled) {
        *ht = SS_HTERROR;
        return first;
    }
    r = send_hittest("input", first, x, y);
    *ht = r;
    if (r != SS_HTTRANSPARENT) return first;      /* the common case: the first window decides (no list is made) */
    *ht = SS_HTNOWHERE;
    n = root ? ss_win_input_hit_group(root, x, y, list, HIT_LIST_MAX) : ss_win_input_hit_list(x, y, list, HIT_LIST_MAX);
    for (k = 0; k < n && list[k] != first; k++) {}
    for (k++; k < n; k++) {                         /* the windows after `first` in the list */
        ss_win_iview cv;

        if (!ss_win_input_view(list[k], &cv)) continue;          /* a window that went away while an earlier one handled WM_NCHITTEST */
        if (!cv.enabled) {
            *ht = SS_HTERROR;
            return list[k];
        }
        if (cv.owner != thread) {
            *ht = SS_HTCLIENT;
            return list[k];
        }
        r = send_hittest("input", list[k], x, y);
        if (r != SS_HTTRANSPARENT) {
            *ht = r;
            return list[k];
        }
    }
    return 0;
}

/* C-6 (#1346): one line for a mouse event that is translated while the window-API trace is on: the window the event was first given to (the capture window when one holds the capture), the window it went to
 * (0 = none), the hit-test code (WM_NCHITTEST's answer; -1 when no window was found), whether a window holds the capture, and the pointer. */
static void hit_line(const hwev *e, uint64_t first, uint64_t w, int ht, int cap)
{
    const char *what = e->kind == SS_IN_MOVE ? "move" : e->kind == SS_IN_BDOWN ? "down" : "up";

    fprintf(stderr, "hit: %s btn=%d first=%#" PRIx64 " final=%#" PRIx64 " ht=%d captured=%d ptr=%d,%d\n", what, (int)e->data, first, w, ht, cap, (int)e->x, (int)e->y);
}

/* C-6 (#2780): one line for a wheel event that is translated while the window-API trace is on: the window the event was first given to (the capture window when one holds the capture, 0 = none), the window it
 * went to (0 = dropped), the hit-test code (WM_NCHITTEST's answer; -1 when no WM_NCHITTEST was asked: no window was found, or a window holds the capture), whether a window holds the capture, and the delta and the pointer. */
static void wheel_line(const hwev *e, uint64_t first, uint64_t w, int ht, int cap)
{
    fprintf(stderr, "hit: %s delta=%d first=%#" PRIx64 " final=%#" PRIx64 " ht=%d captured=%d ptr=%d,%d\n", e->kind == SS_IN_HWHEEL ? "hwheel" : "wheel", (int)e->data, first, w, ht, cap, (int)e->x, (int)e->y);
}

static void translate_mouse(const hwev *e)
{
    unsigned tt = 0;
    int cap = 0;
    uint64_t w = mouse_target(e->hwnd, e->x, e->y, &tt, &cap);
    uint64_t first = w;
    ss_win_iview v;
    int ht = -1;
    uint64_t t = e->ticks;
    uint32_t mk = e->mk;

    if (!w || !ss_win_input_view(w, &v)) {
        if (ss_win_api_trace_on()) hit_line(e, first, 0, ht, cap);
        pointer_over_nothing(e);
        return;
    }
    if (cap) {
        /* Win32 spec: never send WM_NCHITTEST while mouse capture is active (prevents reentrant drag/knob breakage). */
        ht = SS_HTCLIENT;
    } else {
        w = hit_walk(e->hwnd, e->x, e->y, w, tt, &ht);
        if (!w || !ss_win_input_view(w, &v)) {
            if (ss_win_api_trace_on()) hit_line(e, first, 0, ht, cap);
            pointer_over_nothing(e);
            return;
        }
        if (ht == SS_HTERROR) {
            /* decision 0324: the window under the pointer is disabled. Wine 10.0 process_mouse_message: "if hittest == HTERROR || HTNOWHERE: send_message(WM_SETCURSOR, hwnd, MAKELONG(hittest, msg->message)); the message is dropped".
             * The message number is the client message the event would have made (the button's down / up message, WM_MOUSEMOVE). The window the pointer was in gets its leave notification as before. */
            uint32_t cm = e->kind == SS_IN_MOVE ? SS_WM_MOUSEMOVE : btn_down[e->data == (int32_t)SS_IN_BTN_R ? 1u : e->data == (int32_t)SS_IN_BTN_M ? 2u : 0u] + (e->kind == SS_IN_BUP ? 1u : 0u);

            pointer_over_nothing(e);
            (void)ss_win_input_send("input", w, SS_WM_SETCURSOR, w, ((uint64_t)cm << 16) | (uint16_t)SS_HTERROR);
            return;
        }
    }
    if (ss_win_api_trace_on()) hit_line(e, first, w, ht, cap);
    /* S-capture-client: while a window has the capture it gets the client messages (WM_MOUSEMOVE, WM_LBUTTONDOWN ... with coordinates relative to its client area, negative or beyond its size when the pointer is outside)
     * whatever WM_NCHITTEST answered (Learn WM_MOUSEMOVE: "the message is posted to the window that has captured the mouse"; the page says nothing of a non-client message to it). */
    if (cap) ht = SS_HTCLIENT;
    if (e->kind == SS_IN_MOVE) {
        trk *tr;

        if (cursor_win != w) {
            trk *old = cursor_win ? trk_find(cursor_win) : NULL;
            ss_win_iview ov;

            if (old && (old->flags & SS_TME_LEAVE) && ss_win_input_view(cursor_win, &ov)) {
                uint32_t lmsg = (old->flags & SS_TME_NONCLIENT) ? SS_WM_NCMOUSELEAVE : SS_WM_MOUSELEAVE;
                if (ov.owner != v.owner && ss_thread_post) (void)ss_thread_post(ov.owner, cursor_win, lmsg, 0, 0);
                else out_push(ov.owner, cursor_win, lmsg, 0, 0, e->ticks, e->x, e->y);
                trk_drop(old);
            } else if (old) {
                old->hover_due = 0;
            }
            cursor_win = w;
        }
        tr = trk_find(w);
        if (tr && (tr->flags & SS_TME_HOVER)) {
            /* Learn TrackMouseEvent Remarks: the pointer "is considered to be hovering when it stays within a specified rectangle for a specified period of time": a move out of the rectangle restarts the time */
            if (e->x < tr->ax - HOVER_RECT_W / 2 || e->x > tr->ax + HOVER_RECT_W / 2 || e->y < tr->ay - HOVER_RECT_H / 2 || e->y > tr->ay + HOVER_RECT_H / 2) {
                tr->ax = e->x;
                tr->ay = e->y;
                tr->hover_due = t + (uint64_t)tr->hover_ms * SS_TICKS_PER_MS;
            }
        }
        if (!cap) (void)ss_win_input_send("input", w, SS_WM_SETCURSOR, w, ((uint64_t)SS_WM_MOUSEMOVE << 16) | (uint16_t)ht);
        if (ht == SS_HTCLIENT) out_push(v.owner, w, SS_WM_MOUSEMOVE, mk, lparam_xy(e->x - v.ox, e->y - v.oy), t, e->x, e->y);
        else out_push(v.owner, w, SS_WM_NCMOUSEMOVE, (uint64_t)(int64_t)ht, lparam_xy(e->x, e->y), t, e->x, e->y);
        return;
    }
    if (e->kind == SS_IN_BDOWN || e->kind == SS_IN_BUP) {
        unsigned b = e->data == (int32_t)SS_IN_BTN_R ? 1u : e->data == (int32_t)SS_IN_BTN_M ? 2u : 0u;
        uint32_t msg = btn_down[b] + (e->kind == SS_IN_BUP ? 1u : 0u);
        uint32_t vkb = b == 1u ? VK_RBUTTON_ : b == 2u ? VK_MBUTTON_ : VK_LBUTTON_;

        if (e->kind == SS_IN_BDOWN) {
            if (!cap) {
                /* Learn WM_PARENTNOTIFY: sent to the parent of a child window, and "to all ancestor windows of the child window, including the top-level window", when the user clicks a mouse button over the child
                 * (unless the child has WS_EX_NOPARENTNOTIFY); the notification is the button-down message even for a double click or a non-client click (Wine 10.0 and the page agree: wParam LOWORD the event,
                 * lParam the point in the client coordinates of the ancestor being notified). It comes before WM_MOUSEACTIVATE (Wine 10.0, win_act.c scenario 4). */
                send_parent_notify(w, btn_down[b], e->x, e->y);
                /* Learn WM_MOUSEACTIVATE: "Sent when the cursor is in an inactive window and the user presses a mouse button": wParam the top-level parent, lParam the hit-test value and the mouse message. A child window
                 * is never the active window, so a click on a child of the active top-level window sends it too (the page: "The parent window receives this message only if the child window passes it to the
                 * DefWindowProc function"; Wine 10.0 sends it whenever the clicked window is not the active window and its top-level window is not a WS_CHILD). */
                uint64_t act = v.root ? v.root : w;
                ss_win_iview rv;

                if (ss_win_input_active() != w && ss_win_input_view(act, &rv) && (rv.style & (0x80000000u | 0x40000000u)) != 0x40000000u) {
                    uint64_t r = ss_win_input_send("input", w, SS_WM_MOUSEACTIVATE, act, ((uint64_t)msg << 16) | (uint16_t)ht);

                    if (r == 0) r = SS_MA_ACTIVATE;                                                                         /* Wine 10.0: an answer of 0 is taken as MA_ACTIVATE (not on the Learn page: UNOFFICIAL) */
                    if (r == SS_MA_ACTIVATE || r == SS_MA_ACTIVATEANDEAT) ss_win_input_activate("input", w, 2u);          /* WA_CLICKACTIVE */
                    if (r == SS_MA_ACTIVATEANDEAT || r == SS_MA_NOACTIVATEANDEAT) return;                                  /* "discards the mouse message" */
                }
                (void)ss_win_input_send("input", w, SS_WM_SETCURSOR, w, ((uint64_t)msg << 16) | (uint16_t)ht);
            }
            /* double click: the class has CS_DBLCLKS (0x8), the same button and window, within the double-click time and rectangle */
            if (ht == SS_HTCLIENT && (v.class_style & 0x8u) && last_click_btn == (int)b && last_click_win == w && t - last_click_ticks <= (uint64_t)DOUBLE_CLICK_MS * SS_TICKS_PER_MS &&
                e->x >= last_click_x - 2 && e->x <= last_click_x + 2 && e->y >= last_click_y - 2 && e->y <= last_click_y + 2) {
                msg += 2u;
                last_click_btn = -1;
            } else {
                last_click_btn = (int)b;
                last_click_win = w;
                last_click_ticks = t;
                last_click_x = e->x;
                last_click_y = e->y;
            }
        }
        set_key(key_sync, vkb, e->kind == SS_IN_BDOWN);
        if (ht == SS_HTCLIENT) out_push(v.owner, w, msg, mk, lparam_xy(e->x - v.ox, e->y - v.oy), t, e->x, e->y);
        else out_push(v.owner, w, msg - 0x0200u + 0x00A0u, (uint64_t)(int64_t)ht, lparam_xy(e->x, e->y), t, e->x, e->y);
        return;
    }
}

/* Issue #2324: msg is WM_MOUSEWHEEL or WM_MOUSEHWHEEL; both take the same route (the window under the pointer, else the focus window) and the same wParam and lParam. */
static void translate_wheel(const hwev *e, uint32_t msg)
{
    unsigned tt = 0;
    int cap = 0, ht = -1;
    uint64_t w = mouse_target(e->hwnd, e->x, e->y, &tt, &cap);
    uint64_t first = w;
    ss_win_iview v;

    /* Windows 10/11 wheel-under-cursor routing: prefer the hovered enabled window at (e->x, e->y) so scrollable
     * panels like Settings -> General scroll even when keyboard focus is elsewhere; fall back to focus window. */
    if (w && !cap) {
        w = hit_walk(e->hwnd, e->x, e->y, w, tt, &ht);
        if (ht == SS_HTERROR) w = 0;
    }
    if (!w || !ss_win_input_view(w, &v)) {
        w = key_target(e->hwnd, &tt);
        if (!w || !ss_win_input_view(w, &v)) {
            if (ss_win_api_trace_on()) wheel_line(e, first, 0, ht, cap);
            return;
        }
    }
    if (ss_win_api_trace_on()) wheel_line(e, first, w, ht, cap);
    out_push(v.owner, w, msg, ((uint64_t)(uint16_t)(int16_t)e->data << 16) | e->mk, lparam_xy(e->x, e->y), e->ticks, e->x, e->y);
}

/* Issue #2307: F12 reaches the list, but the guest list only responds to its
 * dismissal shortcut (Escape). On the main form the native F12 hides the
 * workspace but does not remember it. Reopen using the guest's own view
 * commands so VCL's form state and the window table stay in sync. */
static struct {
    uint64_t main, escape_target;
    unsigned restore;
    int handled_down, suppress_repeat;
} f12;

static void f12_key_message(const hwev *e, unsigned thread, uint64_t w, uint32_t vk, int down)
{
    uint32_t lp = 1u | ((uint32_t)scan_of_vk[vk] << 16) | (down ? 0u : 0xC0000000u);

    kdown_unit[vk] = 0;
    kdown_ime[vk] = 0;
    out_push(thread, w, down ? SS_WM_KEYDOWN : SS_WM_KEYUP, vk, lp, e->ticks, e->x, e->y);
}

static int translate_f12(const hwev *e, uint64_t w, unsigned thread)
{
    uint64_t main = 0;
    unsigned shown = 0;

    if (e->kind == SS_IN_KUP) {
        int handled = f12.handled_down;

        /* The Escape release follows its press only while the list still has the focus. A list that closed on the press has lost it, and the main form must not get a release it never saw a press of. */
        if (f12.escape_target == w && w) f12_key_message(e, thread, w, VK_ESCAPE_, 0);
        f12.escape_target = 0;
        f12.handled_down = 0;
        f12.suppress_repeat = 0;
        return handled;
    }
    if (e->repeat) return f12.suppress_repeat;
    if ((key_sync[VK_SHIFT_] | key_sync[VK_CONTROL_] | key_sync[VK_MENU_]) & 0x80) return 0;

    switch (ss_win_input_f12_scope(w, &main, &shown)) {
    case SS_F12_PLUGIN_LIST:
        f12.handled_down = 1;
        f12.suppress_repeat = 1;
        f12.escape_target = w;
        f12_key_message(e, thread, w, VK_ESCAPE_, 1);
        return 1;
    case SS_F12_WORKSPACE: {
        /* a panel the last hide took away and that is not shown now: the press reopens it (the hide was the guest's, so nothing is consumed while every panel is shown) */
        unsigned hidden = f12.restore & ~shown;
        static const struct { unsigned panel; uint32_t key; } views[] = {
            { SS_F12_PLAYLIST, VK_F5_ }, { SS_F12_MIXER, VK_F9_ }, { SS_F12_RACK, VK_F6_ },
        };

        f12.suppress_repeat = 1;
        if (f12.main == main && hidden) {
            f12.restore = 0;
            f12.handled_down = 1;
            for (unsigned i = 0; i < sizeof views / sizeof views[0]; i++) {
                if (!(hidden & views[i].panel)) continue;
                f12_key_message(e, thread, main, views[i].key, 1);
                f12_key_message(e, thread, main, views[i].key, 0);
            }
            return 1;
        }
        f12.main = main;
        f12.restore = shown;
        return 0;    /* the guest handles the initial hide */
    }
    default:
        return 0;
    }
}

static void translate_key(const hwev *e)
{
    unsigned tt = 0;
    uint64_t w = key_target(e->hwnd, &tt);
    ss_win_iview v;
    uint32_t vk = e->vk, msg, sc = e->scan, lp;
    int down = e->kind == SS_IN_KDOWN, alt, prev;
    char what[48];

    snprintf(what, sizeof what, "key %s vk=%#x", down ? "down" : "up", (unsigned)e->vk);
    kdown_unit[e->vk & 0xFFu] = down ? e->unit : 0u;   /* before the early return: a key whose window is gone must not leave its unit for a later key message */
    kdown_ime[e->vk & 0xFFu] = down && e->ime;
    if (!w || !ss_win_input_view(w, &v)) {
        ss_win_input_note(what, 0);
        return;
    }
    if (sc == 0) sc = scan_of_vk[e->vk & 0xFFu];
    prev = (key_sync[vk] & 0x80) != 0;
    alt = (key_sync[VK_MENU_] & 0x80) != 0;
    /* Learn WM_KEYDOWN: wParam the virtual-key code; lParam bits 0-15 repeat count, 16-23 scan code, 24 extended-key flag, 29 context code "always 0 for a WM_KEYDOWN", 30 previous key state, 31 transition state "always 0
     * for a WM_KEYDOWN". The system keys (WM_SYSKEYDOWN, Learn: "a key that is pressed when the ALT key is down" and F10) have bit 29 = 1 while Alt is down. */
    if (vk == VK_LSHIFT_ || vk == VK_RSHIFT_) vk = VK_SHIFT_;
    else if (vk == VK_LCONTROL_ || vk == VK_RCONTROL_) vk = VK_CONTROL_;
    else if (vk == VK_LMENU_ || vk == VK_RMENU_) vk = VK_MENU_;
    msg = down ? SS_WM_KEYDOWN : SS_WM_KEYUP;
    /* Issue #2335: Alt+F8 is a WM_KEYDOWN as F8 alone is (the guest opens the plugin list on the WM_KEYDOWN of F8). This departs from the Learn rule above for F8 only; the other keys with Alt keep the system keys, and Alt+F4 (the system command) and F10 stay system keys */
    if ((alt && !(key_sync[VK_CONTROL_] & 0x80) && e->vk != VK_F8_) || e->vk == VK_F10_ || e->vk == VK_LMENU_ || e->vk == VK_RMENU_ || e->vk == VK_MENU_) msg = down ? SS_WM_SYSKEYDOWN : SS_WM_SYSKEYUP;
    lp = 1u | ((sc & 0xFFu) << 16) | (e->ext ? 1u << 24 : 0u);
    if (alt && (msg == SS_WM_SYSKEYDOWN || msg == SS_WM_SYSKEYUP) && e->vk != VK_F10_) lp |= 1u << 29;
    if (prev) lp |= 1u << 30;
    if (!down) lp |= (1u << 30) | (1u << 31);
    /* the key state follows the key whatever window gets the message (GetKeyState), so a key-up in another window still clears it; Issue #2251: an IME key gets no message in the window that holds the composition (translate_text gives its text) */
    set_key(key_sync, e->vk, down);
    /* the toggles follow the page's keyboard (set_key toggles them on a key-down by its own count; the page's state is the truth when it sends one) */
    if (e->locks) {
        key_sync[VK_CAPITAL_] = (uint8_t)((key_sync[VK_CAPITAL_] & ~1u) | (e->caps ? 1u : 0u));
        key_sync[VK_NUMLOCK_] = (uint8_t)((key_sync[VK_NUMLOCK_] & ~1u) | (e->num ? 1u : 0u));
    }
    if (e->ime && ime_hwnd == w) return;
    ss_win_input_note(what, v.lid);
    if (vk == VK_F12_ && translate_f12(e, w, v.owner)) return;
    out_push(v.owner, w, msg, vk, lp, e->ticks, e->x, e->y);
}

/* The composition shown in ime_hwnd is taken away (translate_text): one Backspace press per unit, in the window it was typed in while that window is still there, and the composition is closed either way. */
static void ime_take_away(const hwev *e)
{
    ss_win_iview old;
    unsigned k;

    if (ss_win_input_view(ime_hwnd, &old))
        for (k = 0; k < ime_len; k++)
            out_push(old.owner, ime_hwnd, SS_WM_KEYDOWN, 0x08u, 1u | (0x0Eu << 16), e->ticks, e->x, e->y);
    ime_len = 0;
    ime_hwnd = 0;
}

/* A text unit that no window gets (ss_input_synth drops it: ev_thread finds no window, as key_target gives 0 for a desktop unit while a detached window has the focus, or for a detached root's unit while its root is
 * hidden or the focus is elsewhere) takes the composition away too, unless the focus window still holds it: a composition's text never stays in a window that lost the focus unfinished. */
static void text_no_window(const hwev *e)
{
    unsigned tt = 0;

    if (ime_hwnd != ss_win_input_key_target(&tt)) ime_take_away(e);
}

/* Issue #1947 / #2251: a text unit becomes WM_CHAR for the focus window, one per UTF-16 code unit, whatever the window's class (the two-class text field restriction of #1947 is gone: the composition
 * goes to the window that has the focus). The composition shown in the window (ime_len units) is taken away first when an operation starts (ext = first): a composition is replaced at each update and taken away by its
 * cancel or its commit. The take-away is one Backspace press per unit as the keyboard makes it: a WM_KEYDOWN VK_BACK only, whose WM_CHAR 0x08 the guest's TranslateMessage makes (translate_key does the same for a real
 * Backspace), so each unit deletes once. A focus window that changed takes the composition away where it was typed (ime_take_away), and the composition goes on in the focus window (text_no_window for a unit no window gets). */
static void translate_text(const hwev *e)
{
    unsigned tt = 0;
    uint64_t w = key_target(e->hwnd, &tt);
    ss_win_iview v;
    unsigned k;

    if (!w || !ss_win_input_view(w, &v)) {
        text_no_window(e);
        return;
    }
    if (ime_hwnd != 0 && ime_hwnd != w) {
        ime_take_away(e);
        ime_hwnd = w;
    }
    if (e->ext) {
        if (ime_hwnd == w)
            for (k = 0; k < ime_len; k++)
                out_push(v.owner, w, SS_WM_KEYDOWN, 0x08u, 1u | (0x0Eu << 16), e->ticks, e->x, e->y);
        ime_len = 0;
        ime_hwnd = w;
    }
    if (e->data == SS_TXT_CANCEL) {
        ime_hwnd = 0;
        return;
    }
    /* only a unit that is made counts: the take-away of the next operation then deletes no more than the guest holds */
    if (out_push(v.owner, w, SS_WM_CHAR, e->vk, 1u, e->ticks, e->x, e->y) && e->data == SS_TXT_COMPOSE) ime_len++;
    /* a commit ends the composition: from here the window gets the IME keys again (translate_key), so ime_hwnd names a composition that is open and nothing else */
    if (e->data == SS_TXT_COMMIT) ime_hwnd = 0;
}

static void translate_one(const hwev *e)
{
    switch (e->kind) {
    case SS_IN_MOVE: case SS_IN_BDOWN: case SS_IN_BUP: translate_mouse(e); break;
    case SS_IN_WHEEL: translate_wheel(e, SS_WM_MOUSEWHEEL); break;
    case SS_IN_HWHEEL: translate_wheel(e, SS_WM_MOUSEHWHEEL); break;
    case SS_IN_KDOWN: case SS_IN_KUP: translate_key(e); break;
    case SS_IN_TEXT: translate_text(e); break;
    default: break;
    }
}

/* The messages of the hover timers that are due (Learn WM_MOUSEHOVER: "Posted to a window when the cursor hovers over the client area of the window for the period of time specified in a prior call to
 * TrackMouseEvent"; "Hover tracking stops when WM_MOUSEHOVER is generated"). */
static void hover_due(unsigned t)
{
    unsigned k;
    uint64_t now = clk();
    ss_win_iview v;

    for (k = 0; k < TRK_MAX; k++) {
        trk *tr = &trks[k];

        if (!tr->used || !tr->hover_due || tr->hover_due > now) continue;
        if (!ss_win_input_view(tr->hwnd, &v) || v.owner != t) continue;
        if (pointer_over(tr->hwnd)) {
            int32_t x, y;

            ss_win_pointer_get(&x, &y);
            out_push(t, tr->hwnd, SS_WM_MOUSEHOVER, mk_flags(), lparam_xy(x - v.ox, y - v.oy), now, x, y);
        }
        tr->flags &= ~SS_TME_HOVER;
        tr->hover_due = 0;
        if (!(tr->flags & SS_TME_LEAVE)) trk_drop(tr);
    }
}

static unsigned thr_msg_last_time[256];
static int32_t thr_msg_last_x[256], thr_msg_last_y[256];

void ss_input_note_message(unsigned thread, uint32_t time, int32_t ptx, int32_t pty)
{
    if (thread >= 256u) return;
    thr_msg_last_time[thread] = time;
    thr_msg_last_x[thread] = ptx;
    thr_msg_last_y[thread] = pty;
}

/* Decision 0212: the display changed. Windows (Learn WM_DISPLAYCHANGE: "Sent to all windows when the display resolution has changed"; wParam "The new image depth of the display, in bits per pixel", lParam "The low-order word
 * specifies the horizontal resolution of the screen. The high-order word specifies the vertical resolution"; WM_SETTINGCHANGE: sent to all top-level windows for a changed system-wide setting, wParam the SPI_* value, here
 * SPI_SETWORKAREA because the work area is the monitor (ss_monitor.h)). The screen takes the new size first (what the guest reads when it handles the message is already the new size). Both messages are SENT to the top-level windows
 * in z-order, top first (a choice: the page gives no order, S-display-order); the 16-bit words of lParam hold the sizes of ss_screen.h (at most 7680 and 4320). The pointer is brought inside the new screen. A size equal to the
 * current one sends nothing. */
static void apply_display(const hwev *e)
{
    uint64_t hs[64];
    unsigned n, k;
    uint32_t w = (uint32_t)e->x, h = (uint32_t)e->y, ow = ss_screen_w(), oh = ss_screen_h();

    if (w == ow && h == oh) return;
    if (!ss_screen_set(w, h)) return;
    ss_win_pointer_reclamp();
    n = ss_win_input_toplevels(hs, 64);
    /* Issue #1348: the engine's log of the change (the DPI is not changed: FL keeps the scale and the DPI it started with, and WM_DPICHANGED is not sent) */
    fprintf(stderr, "input: WM_DISPLAYCHANGE %ux%u dpi %u to %u top-level windows\n", w, h, (unsigned)ss_screen_dpi(), (unsigned)n);
    ss_thread_log_locks("display-change");
    for (k = 0; k < n; k++) (void)ss_win_input_send("display-change", hs[k], SS_WM_DISPLAYCHANGE, SS_GDC_BITSPIXEL, ((uint64_t)h << 16) | w);
    for (k = 0; k < n; k++) (void)ss_win_input_send("display-change", hs[k], SS_WM_SETTINGCHANGE, SS_SPI_SETWORKAREA, 0);
    (void)ss_win_input_remaximize((int32_t)w - (int32_t)ow, (int32_t)h - (int32_t)oh);
}

/* decision 0218 (ship3). The queue above holds the messages that were made from the host's input events, each with the window it was made for AT THE TIME IT WAS MADE (the translation runs ahead of the retrieval: a key
 * down and its key up are made one after the other). Windows decides a hardware message's window when the message is retrieved: Learn About Keyboard Input: "the system posts keyboard messages to the message queue
 * of the foreground thread that created the window with the keyboard focus"; Learn WM_KEYUP / WM_KEYDOWN: "to the window with the keyboard focus", "If no window has the keyboard focus, the active window receives". The real
 * case: Enter closes a dialog (the VCL destroys it while it handles the key down); the key up of the same key was made for the dialog and reached the guest as a message for a window that is gone (the guest asked
 * IsWindowUnicode of it: FALSE: SendMessageA, which has no row: "unsupported instruction at 0x4253a0", W32 of decision 0191). Here a message whose window is no longer a live window of its thread gets the window
 * that has the focus now when it is a keyboard message, and is dropped when it is not (Wine 10.0 server queue_cleanup_window removes the messages of a destroyed window; UNOFFICIAL). Nothing else changes: a message
 * for a live window is returned as it was. Returns 0 when the message is to be dropped. */
static int outq_target_alive(ss_tmsg *m, unsigned t)
{
    ss_win_iview v;
    unsigned tt = 0;
    uint64_t h;

    if (ss_win_input_view(m->hwnd, &v)) return 1;
    if (m->msg >= 0x0100u && m->msg <= 0x0109u) {                                        /* WM_KEYDOWN .. WM_SYSDEADCHAR */
        h = ss_win_input_key_target(&tt);
        if (h != 0 && tt == t) {
            m->hwnd = h;
            return 1;
        }
    }
    return 0;
}

/* Decision 0323: the WH_MOUSE and WH_KEYBOARD hooks (ss_win.c ss_win_input_call_hooks has the pages). Called where GetMessage / PeekMessage of thread t is about to return the hardware message *m: a mouse message
 * (WM_MOUSEMOVE .. WM_MOUSEHWHEEL, and the non-client WM_NCMOUSEMOVE .. WM_NCXBUTTONDBLCLK) calls the WH_MOUSE chain with wParam = the message, lParam = a MOUSEHOOKSTRUCT(Ex) (pt = the screen position, hwnd, wHitTestCode =
 * the hit-test code [HTCLIENT for a client message, wParam for a non-client one], dwExtraInfo = 0, mouseData = the message's wParam: Wine 10.0 gives the Ex form to every hook, UNOFFICIAL); a key message (WM_KEYDOWN, WM_KEYUP,
 * WM_SYSKEYDOWN, WM_SYSKEYUP) calls the WH_KEYBOARD chain with wParam = the virtual-key code and lParam = the message's lParam. nCode is HC_ACTION (0) when the message is being removed and HC_NOREMOVE (3) for a peek.
 * A nonzero answer discards the message (Learn: "to prevent the system from passing the message to the target window procedure"). Returns 1 then. WM_CHAR and the like are made by TranslateMessage from a posted
 * message and do not pass through a hook (Learn KeyboardProc: WM_KEYUP / WM_KEYDOWN). A hook procedure that retrieves messages itself does not run the hooks again (the guard). */
#define SS_WH_KEYBOARD_ 2
#define SS_WH_MOUSE_ 7
#define SS_HC_ACTION_ 0
#define SS_HC_NOREMOVE_ 3
static int in_input_hook;
static int input_hook_swallows(unsigned t, const ss_tmsg *m, int remove)
{
    uint64_t res = 0;
    int ncode = remove ? SS_HC_ACTION_ : SS_HC_NOREMOVE_, called;

    if (in_input_hook) return 0;
    if ((m->msg >= 0x0200u && m->msg <= 0x020Eu) || (m->msg >= 0x00A0u && m->msg <= 0x00ADu)) {
        uint8_t hs[40];
        uint32_t ht = m->msg >= 0x00A0u && m->msg <= 0x00ADu ? (uint32_t)m->wp : (uint32_t)SS_HTCLIENT;
        uint32_t md = (uint32_t)m->wp;

        memset(hs, 0, sizeof hs);
        memcpy(hs + 0, &m->ptx, 4);
        memcpy(hs + 4, &m->pty, 4);
        memcpy(hs + 8, &m->hwnd, 8);
        memcpy(hs + 16, &ht, 4);
        memcpy(hs + 32, &md, 4);
        in_input_hook = 1;
        called = ss_win_input_call_hooks(SS_WH_MOUSE_, t, ncode, m->msg, 0, hs, sizeof hs, &res);
        in_input_hook = 0;
        return called && res != 0;
    }
    if (m->msg >= 0x0100u && m->msg <= 0x0105u && m->msg != 0x0102u && m->msg != 0x0103u) {   /* WM_KEYDOWN, WM_KEYUP, WM_SYSKEYDOWN, WM_SYSKEYUP (not WM_CHAR, WM_DEADCHAR) */
        in_input_hook = 1;
        called = ss_win_input_call_hooks(SS_WH_KEYBOARD_, t, ncode, m->wp & 0xFFFFu, m->lp, NULL, 0, &res);
        in_input_hook = 0;
        return called && res != 0;
    }
    return 0;
}

/* C-6 (#1310): one line on stderr for a right button message that a thread takes out of its queue: input: WM_RBUTTONDOWN|WM_RBUTTONUP <window> <screen x>,<screen y> client=<x>,<y> (the client point is lParam). */
static void note_rbutton(const ss_tmsg *m)
{
    fprintf(stderr, "input: %s %#" PRIx64 " %d,%d client=%d,%d\n", m->msg == SS_WM_RBUTTONUP ? "WM_RBUTTONUP" : "WM_RBUTTONDOWN", m->hwnd, m->ptx, m->pty,
            (int)(int16_t)(uint16_t)m->lp, (int)(int16_t)(uint16_t)(m->lp >> 16));
}

/* Called by GetMessageW and PeekMessageW of thread t after the posted queue found nothing. */
int ss_input_synth(unsigned t, uint64_t fh, uint32_t fmin, uint32_t fmax, int remove, uint32_t qs, ss_tmsg *out)
{
    unsigned guard = 0, k;

    if (!(qs & SS_QS_INPUT_BITS)) return 0;
    hover_due(t);
    for (;;) {
        if (outq.n == 0) {
            unsigned et;

            if (!ev_n || guard++ > EV_MAX) return 0;
            if (!ev_thread(&evq[ev_head], &et)) {
                if (evq[ev_head].kind == SS_IN_KDOWN || evq[ev_head].kind == SS_IN_KUP) {
                    ss_win_input_note("key event dropped: no target", 0);
                    /* the message is lost, the key is not: a key-up that finds no window still ends the key's state, so a modifier cannot stay down (the page sends the key-up of every key it holds, app/src/input/tracker.ts) */
                    set_key(key_sync, evq[ev_head].vk, evq[ev_head].kind == SS_IN_KDOWN);
                    if (evq[ev_head].vk == VK_F12_ && evq[ev_head].kind == SS_IN_KUP)
                        (void)translate_f12(&evq[ev_head], 0, 0);
                }
                if (evq[ev_head].kind == SS_IN_TEXT) text_no_window(&evq[ev_head]);
                ev_head = (ev_head + 1u) % EV_MAX;       /* S-no-target: an event for no window is dropped */
                ev_n--;
                continue;
            }
            if (et != t) return 0;
            {
                hwev e = evq[ev_head];

                ev_head = (ev_head + 1u) % EV_MAX;
                ev_n--;
                last_consumer = t;
                /* S-mousemove-coalesce: a move that is directly followed by another move is dropped (Windows combines consecutive WM_MOUSEMOVE messages; the Learn pages read do not say how) */
                if (e.kind == SS_IN_MOVE && ev_n && evq[ev_head].kind == SS_IN_MOVE && e.hwnd == evq[ev_head].hwnd) continue;
                if (e.kind == SS_IN_DISPLAY) { apply_display(&e); continue; }
                if (e.kind == SS_IN_SYSCMD) { (void)ss_win_input_send("task-bar", e.hwnd, SS_WM_SYSCOMMAND, (uint64_t)(uint32_t)e.data, 0); continue; }
                if (e.kind == SS_IN_DETACHED_SIZE) { ss_win_detached_resize(e.hwnd, e.x, e.y); continue; }
                if (e.kind == SS_IN_DETACHED_CLOSE) {
                    (void)ss_win_detached_host(e.hwnd, 0);
                    (void)ss_win_input_send("browser-window-close", e.hwnd, SS_WM_SYSCOMMAND, 0xF060u, 0);
                    continue;
                }
                translate_one(&e);
            }
            continue;
        }
        if (outq.thread != t) return 0;
        if (fmin == 0 && fmax == 0) fmax = 0xFFFFFFFFu;
        for (k = 0; k < outq.n; k++) {
            ss_tmsg *m = &outq.m[(outq.head + k) % OUT_MAX];

            if (!outq_target_alive(m, t)) {
                unsigned j;

                for (j = k; j + 1 < outq.n; j++) outq.m[(outq.head + j) % OUT_MAX] = outq.m[(outq.head + j + 1) % OUT_MAX];
                outq.n--;
                k--;
                continue;
            }
            if (m->msg < fmin || m->msg > fmax) continue;
            if (fh != 0 && fh != UINT64_MAX && m->hwnd != fh) continue;
            *out = *m;
            last_consumer = t;
            if (remove) {
                unsigned j;

                for (j = k; j + 1 < outq.n; j++) outq.m[(outq.head + j) % OUT_MAX] = outq.m[(outq.head + j + 1) % OUT_MAX];
                outq.n--;
            }
            /* decision 0323: the hook runs after the message has left the queue when it is removed (Wine: "if remove is TRUE, remove message first before calling hooks to avoid recursive hook calls") */
            if (input_hook_swallows(t, out, remove)) {
                if (!remove) {
                    unsigned j;

                    for (j = k; j + 1 < outq.n; j++) outq.m[(outq.head + j) % OUT_MAX] = outq.m[(outq.head + j + 1) % OUT_MAX];
                    outq.n--;
                }
                k--;
                continue;
            }
            if (remove && (out->msg == SS_WM_RBUTTONDOWN || out->msg == SS_WM_RBUTTONUP)) note_rbutton(out);
            return 1;
        }
        return 0;
    }
}

/* ------------------------------------------------------------------------------------------------------------- DefWindowProcW, TranslateMessage */
static int32_t sx16(uint64_t v) { return (int32_t)(int16_t)(uint16_t)v; }

/* Learn WM_CONTEXTMENU: the message goes to `target` with wParam = `child` (the window the button was released in; kept when the message is passed to the parent) and the cursor position in screen coordinates
 * in lParam. The line on stderr is the one the C-6 measurement reads (input: WM_CONTEXTMENU <target> <x>,<y> child=<window>). */
static void contextmenu_send(const char *api, uint64_t target, uint64_t child, int32_t sx, int32_t sy)
{
    fprintf(stderr, "input: WM_CONTEXTMENU %#" PRIx64 " %d,%d child=%#" PRIx64 "\n", target, sx, sy, child);
    (void)ss_win_input_send(api, target, SS_WM_CONTEXTMENU, child, lparam_xy(sx, sy));
}

int ss_input_defproc(const char *api, uint64_t hwnd, uint32_t msg, uint64_t wp, uint64_t lp, uint64_t *result)
{
    ss_win_iview v;

    if (!ss_win_input_view(hwnd, &v)) return 0;
    ss_win_trace_wndproc("def", api, hwnd, msg, wp, lp, 0, 0);
    switch (msg) {
    case 0x004Au:   /* WM_COPYDATA (decision 0144) */
        /* Learn WM_COPYDATA: "If the receiving application processes this message, it should return TRUE; otherwise, it should return FALSE." The default window procedure processes nothing: FALSE. The VCL's
         * TWinControl.DefaultHandler (what the engine's own handler f_11d1c80 ends with) overwrites the handler's result with this value, as on Windows. S-g8a-copydata-default. */
        *result = 0;
        return 1;
    case SS_WM_NCHITTEST: {
        /* Learn WM_NCHITTEST: "The return value of the DefWindowProc function is one of the following values, indicating the position of the cursor hot spot". The model's windows have no frame (decision 0123, S-nc-zero):
         * the point is in the client area (HTCLIENT) when it lies inside the window's rectangle, else HTNOWHERE (S-nchittest-client). #1390: inside the sizing border of a sizable window (sizing_ht) the answer is its sizing code. */
        int32_t x = sx16(lp), y = sx16(lp >> 16);
        int sz;

        if (!(x >= v.ox && y >= v.oy && x < v.ox + v.cx && y < v.oy + v.cy)) {
            *result = (uint64_t)SS_HTNOWHERE;
            return 1;
        }
        sz = sizing_ht(&v, x, y);
        *result = (uint64_t)(sz ? sz : SS_HTCLIENT);
        return 1;
    }
    case SS_WM_SETCURSOR: {
        /* Learn WM_SETCURSOR: "The DefWindowProc function passes the WM_SETCURSOR message to a parent window before processing. If the parent window returns TRUE, further processing is halted ... The DefWindowProc function
         * also uses this message to set the cursor to an arrow if it is not in the client area, or to the registered class cursor if it is in the client area." The page gives no result for the default processing:
         * S-setcursor-result: TRUE when the cursor was set, FALSE when not. */
        uint32_t ht = (uint32_t)(lp & 0xFFFFu);
        uint64_t arrow = SS_CURSOR_HANDLE_BASE + 4u, sizing = sizing_cursor(ht), cur;

        if (v.parent && ss_win_input_send(api, v.parent, SS_WM_SETCURSOR, wp, lp)) {
            *result = 1;
            return 1;
        }
        cur = ht == (uint32_t)SS_HTCLIENT ? v.hcursor : sizing ? sizing : arrow;
        if (cur && ss_imp_SetCursor) {
            uint64_t sv[2] = { R[0], R[1] };

            R[1] = cur;
            ss_imp_SetCursor();
            R[0] = sv[0];
            R[1] = sv[1];
            *result = 1;
        } else {
            *result = 0;
        }
        return 1;
    }
    case SS_WM_MOUSEACTIVATE: {
        /* Learn WM_MOUSEACTIVATE: "The DefWindowProc function passes the message to a child window's parent window before any processing occurs. The parent window determines whether to activate the child window."
         * S-mouseactivate-default: a non-zero answer of the parent is the answer; else MA_ACTIVATE (the page lists the four values; the default one is not named), MA_NOACTIVATE for WS_EX_NOACTIVATE. */
        uint64_t r = v.parent ? ss_win_input_send(api, v.parent, SS_WM_MOUSEACTIVATE, wp, lp) : 0;

        *result = r ? r : (v.exstyle & 0x08000000u) ? SS_MA_NOACTIVATE : SS_MA_ACTIVATE;
        return 1;
    }
    case SS_WM_MOUSEWHEEL:
        /* Learn WM_MOUSEWHEEL: "The DefWindowProc function propagates the message to the window's parent." */
        *result = v.parent ? ss_win_input_send(api, v.parent, msg, wp, lp) : 0;
        return 1;
    case 0x0087u:
        /* Learn WM_GETDLGCODE: "Sent to the window procedure associated with a control ... the control can respond to the WM_GETDLGCODE message to indicate the types of input it wants to process itself"; the return
         * value is a set of DLGC_* flags. The page gives no result of the DEFAULT processing: S-getdlgcode-zero: 0 (no DLGC flag: the window asks for no input of its own beyond the default handling), the
         * answer of a window that is not a control. Reached by the keyboard path (the VCL asks for the code of the focus window before it handles a key message; wall of decision 0136). */
        *result = 0;
        return 1;
    case SS_WM_SYSCOMMAND:
        /* S-syscommand: SC_CLOSE (0xF060) becomes WM_CLOSE ("Closes the window", Learn WM_SYSCOMMAND). Decision 0267 (alpha10): SC_MINIMIZE (0xF020 "Minimizes the window"), SC_MAXIMIZE (0xF030 "Maximizes the window") and SC_RESTORE
         * (0xF120 "Restores the window to its normal position and size") are what DefWindowProc turns into ShowWindow(SW_MINIMIZE / SW_MAXIMIZE / SW_RESTORE) (Wine 10.0, UNOFFICIAL: the same message sequence as the ShowWindow call, with no check of
         * WS_MINIMIZEBOX / WS_MAXIMIZEBOX: harness/alpha10/syscmd_seq.c); the other commands (SC_SIZE, SC_MOVE ... a model without a frame) have no effect. The command is the wParam without its low four bits ("the four low-order bits are used internally"). */
        if (ss_win_api_trace_on()) fprintf(stderr, "window-api: WM_SYSCOMMAND %#" PRIx64 " cmd=%#x api=%s\n", hwnd, (unsigned)(wp & 0xFFF0u), api);   /* Issue #2659: the trace line only */
        switch (wp & 0xFFF0u) {
        case 0xF060u: (void)ss_win_input_send(api, hwnd, 0x0010u, 0, 0); break;
        case 0xF020u: ss_win_input_showwindow(api, hwnd, 6 /* SW_MINIMIZE */); break;
        case 0xF030u: ss_win_input_showwindow(api, hwnd, 3 /* SW_MAXIMIZE */); break;
        case 0xF120u: ss_win_input_showwindow(api, hwnd, 9 /* SW_RESTORE */); break;
        default: break;
        }
        *result = 0;
        return 1;
    case SS_WM_SYSKEYDOWN:
        /* Alt+F4: the default processing of WM_SYSKEYDOWN makes the system command (Learn WM_SYSKEYDOWN: "To enable the system menu ... DefWindowProc"). S-altf4. */
        if (wp == VK_F4_ && (lp & (1u << 29))) (void)ss_win_input_send(api, hwnd, SS_WM_SYSCOMMAND, 0xF060u, 0);
        *result = 0;
        return 1;
    case SS_WM_RBUTTONUP:
    case SS_WM_NCRBUTTONUP: {
        /* Learn WM_CONTEXTMENU, Remarks: "DefWindowProc generates the WM_CONTEXTMENU message when it processes the WM_RBUTTONUP or WM_NCRBUTTONUP message". The message goes to the window that processed the
         * button up (hwnd) with wParam = hwnd: its own window procedure sees it first (C-6, #1346: the message used to go straight to the parent, so a child's procedure never got it). What that procedure
         * passes to DefWindowProc reaches the parent (WM_CONTEXTMENU below). lParam is the cursor position in screen coordinates. For WM_RBUTTONUP lParam is client-relative; for WM_NCRBUTTONUP it is
         * already screen-relative. Return value "If an application processes this message, it should return zero". */
        int32_t sx, sy;

        if (msg == SS_WM_RBUTTONUP) {
            sx = sx16(lp) + v.ox;
            sy = sx16(lp >> 16) + v.oy;
        } else {
            sx = sx16(lp);
            sy = sx16(lp >> 16);
        }
        contextmenu_send(api, hwnd, hwnd, sx, sy);
        *result = 0;
        return 1;
    }
    case SS_WM_CONTEXTMENU:
        /* Learn WM_CONTEXTMENU, Remarks: "If a window does not display a shortcut menu it should pass this message to the DefWindowProc function. If a window is a child window, DefWindowProc sends the message to the
         * parent. Otherwise, DefWindowProc displays a default shortcut menu if the specified position is in the window's caption." The model has no frame and no default shortcut menu (decision 0123, no caption
         * area): a top-level window does nothing. wParam (the window the button was released in) and lParam (the screen position) go to the parent unchanged. */
        if (v.parent) contextmenu_send(api, v.parent, wp, sx16(lp), sx16(lp >> 16));
        *result = 0;
        return 1;
    case SS_WM_IME_STARTCOMPOSITION:
    case SS_WM_IME_COMPOSITION:
    case SS_WM_IME_ENDCOMPOSITION:
        /* Learn WM_IME_STARTCOMPOSITION, WM_IME_COMPOSITION and WM_IME_ENDCOMPOSITION: "This message has no return value"; DefWindowProc "processes the message by passing it to the default IME window". The
         * default IME window draws the composition window, and this model draws no IME window: the composition comes as WM_CHAR units (translate_text). The default processing therefore does nothing and answers 0,
         * so a window whose procedure forwards these messages keeps running (Issue #2251). */
        *result = 0;
        return 1;
    default:
        break;
    }
    /* messages whose default processing has no effect in this model: the mouse and key messages of a window (Learn: "If an application processes this message, it should return zero"; the pages give no result of
     * the default processing, S-mouse-default-zero), WM_MOUSEHOVER / WM_MOUSELEAVE / WM_NCMOUSELEAVE */
    if ((msg >= 0x0200u && msg <= 0x0209u) || (msg >= 0x0100u && msg <= 0x0109u && msg != SS_WM_SYSKEYDOWN) || msg == SS_WM_MOUSEHOVER || msg == SS_WM_MOUSELEAVE || msg == SS_WM_NCMOUSELEAVE ||
        (msg >= 0x00A0u && msg <= 0x00A9u) || msg == 0x0211u || msg == 0x0212u || msg == 0x0216u || msg == 0x0128u) {
        *result = 0;
        return 1;
    }
    return 0;
}

/* The US keyboard layout (S-us-layout): a virtual key to the character it makes. Learn WM_CHAR: "Posted to the window with the keyboard focus when a WM_KEYDOWN message is translated by the TranslateMessage
 * function"; the page does not give a layout, and no keyboard layout data is on the pages read: the US layout (the input locale 0x0409 of decision 0063) is used. */
static uint32_t vk_to_char(uint32_t vk, int shift, int ctrl, int caps)
{
    uint32_t c = 0;

    if (vk >= 'A' && vk <= 'Z') {
        c = vk + ((shift ^ caps) ? 0u : 0x20u);
        if (ctrl) c = vk - 'A' + 1u;
        return c;
    }
    if (vk >= '0' && vk <= '9') {
        static const char sh[] = ")!@#$%^&*(";

        return shift ? (uint32_t)(unsigned char)sh[vk - '0'] : vk;
    }
    switch (vk) {
    case 0x20: return ' ';
    case 0x0D: return '\r';
    case 0x09: return '\t';
    case 0x08: return '\b';
    case 0x1B: return 0x1Bu;
    case 0xBA: return shift ? ':' : ';';
    case 0xBB: return shift ? '+' : '=';
    case 0xBC: return shift ? '<' : ',';
    case 0xBD: return shift ? '_' : '-';
    case 0xBE: return shift ? '>' : '.';
    case 0xBF: return shift ? '?' : '/';
    case 0xC0: return shift ? '~' : '`';
    case 0xDB: return shift ? '{' : '[';
    case 0xDC: return shift ? '|' : '\\';
    case 0xDD: return shift ? '}' : ']';
    case 0xDE: return shift ? '"' : '\'';
    default: return 0;
    }
}

/* user32!TranslateMessage: BOOL f(const MSG *rcx). Learn: key messages (WM_KEYDOWN, WM_KEYUP, WM_SYSKEYDOWN, WM_SYSKEYUP) are translated into character messages "posted to the calling thread's message queue", nonzero when a
 * character message is posted, zero otherwise; WM_KEYUP and WM_SYSKEYUP are not translated into a character message that is posted (only the key-down ones); the message is not modified. */
int ss_input_translate(const char *api, uint64_t pmsg)
{
    uint64_t h = ss_ld(pmsg + SS_MSG_OFF_HWND, 8), wp = ss_ld(pmsg + SS_MSG_OFF_WPARAM, 8), lp = ss_ld(pmsg + SS_MSG_OFF_LPARAM, 8);
    uint32_t msg = (uint32_t)ss_ld(pmsg + SS_MSG_OFF_MESSAGE, 4), c, vk = (uint32_t)wp & 0xFFu;
    int shift = (key_sync[VK_SHIFT_] & 0x80) != 0, ctrl = (key_sync[VK_CONTROL_] & 0x80) != 0, caps = (key_sync[VK_CAPITAL_] & 1) != 0;
    ss_win_iview v;

    (void)api;
    if (msg != SS_WM_KEYDOWN && msg != SS_WM_SYSKEYDOWN) return 0;
    if (!h || !ss_win_input_view(h, &v)) return 0;
    /* the character the page says the key typed (translate_key) is the one made; a key that typed none gets the US layout's character of its virtual key. An IME key makes none of a letter, a digit or a symbol
     * (its text comes as text records, translate_text; the US letter would be typed on top of the composed text, and the first key of a composition comes before its composition does). Space, Enter, Escape and
     * Backspace keep theirs in a window with no composition (they confirm, cancel or delete there; the window that holds the composition gets no message for an IME key: translate_key) */
    c = kdown_unit[vk];
    if (c == 0 && (!kdown_ime[vk] || vk == 0x20u || vk == 0x0Du || vk == 0x1Bu || vk == 0x08u)) c = vk_to_char(vk, shift, ctrl, caps);
    if (c == 0) return 0;
    (void)ss_thread_post(v.owner, h, msg == SS_WM_KEYDOWN ? SS_WM_CHAR : SS_WM_SYSCHAR, c, lp & 0x7FFFFFFFu);
    return 1;
}

/* ------------------------------------------------------------------------------------------------------------- the user32 rows */
/* user32!GetMessageTime: LONG f(void). Learn: "the message time for the last message retrieved by the GetMessage function ... the elapsed time, in milliseconds, from the time the system was started to the time the
 * message was created (that is, placed in the thread's message queue)". The time of the thread's last retrieved message (0 before any); PeekMessageW is counted like GetMessageW (S-lastmsg-peek: the page names GetMessage). */
void ss_imp_GetMessageTime(void)
{
    unsigned t = ss_thread_current ? ss_thread_current() : 0u;

    R[0] = t < 256u ? thr_msg_last_time[t] : 0u;
}

/* user32!GetMessagePos: DWORD f(void). Learn: "the cursor position for the last message retrieved by the GetMessage function"; x the low short, y the high short. */
void ss_imp_GetMessagePos(void)
{
    unsigned t = ss_thread_current ? ss_thread_current() : 0u;

    R[0] = t < 256u ? lparam_xy(thr_msg_last_x[t], thr_msg_last_y[t]) : 0u;
}

/* user32!GetMessageExtraInfo: LPARAM f(void). The value SetMessageExtraInfo set; nothing sets it here and no device gives one: 0 (S-extrainfo-zero). */
void ss_imp_GetMessageExtraInfo(void) { R[0] = 0; }

/* user32!GetDoubleClickTime: UINT f(void). See S-doubleclick-time. */
void ss_imp_GetDoubleClickTime(void) { R[0] = DOUBLE_CLICK_MS; }

/* user32!GetKeyboardState: BOOL f(PBYTE lpKeyState rcx). Learn: copies the status of the 256 virtual keys to the buffer; the state is the thread's (as of its key messages): key_sync. Nonzero on success; a NULL buffer: 0 and
 * ERROR_NOACCESS... the page names no code: the call stops (S-no-null-buffer). */
void ss_imp_GetKeyboardState(void)
{
    uint64_t p = R[1];
    unsigned k;

    if (p == 0) ss_stop("GetKeyboardState", "lpKeyState is NULL: the page gives no behaviour");
    for (k = 0; k < 256u; k++) ss_st(p + k, 1, key_sync[k]);
    R[0] = 1;
}

/* Decision 0171 (PROVISIONAL, wall ia1-W2: the toolbar's Shift/Ctrl/Alt buttons): user32!SetKeyboardState: BOOL f(LPBYTE lpKeyState rcx). Learn: "Copies an array of keyboard key states into the calling thread's
 * keyboard input-state table. This is the same table accessed by the GetKeyboardState and GetKeyState functions. Changes made to this table do not affect keyboard input to any other thread"; nonzero on success.
 * The table is key_sync (GetKeyState, GetKeyboardState); key_async (GetAsyncKeyState, the hardware) is not touched, and nothing is posted. A NULL buffer: the page gives no behaviour, the call stops (as GetKeyboardState does). */
void ss_imp_SetKeyboardState(void)
{
    uint64_t p = R[1];
    unsigned k;

    if (p == 0) ss_stop("SetKeyboardState", "lpKeyState is NULL: the page gives no behaviour");
    for (k = 0; k < 256u; k++) key_sync[k] = (uint8_t)ss_ld(p + k, 1);
    R[0] = 1;
}

/* user32!MapVirtualKeyW: UINT f(UINT uCode ecx, UINT uMapType edx). Learn: MAPVK_VK_TO_VSC (0), MAPVK_VSC_TO_VK (1), MAPVK_VK_TO_CHAR (2), MAPVK_VSC_TO_VK_EX (3), MAPVK_VK_TO_VSC_EX (4); 0 when there is no
 * translation. The US layout, scan code set 1 (S-us-layout): letters, digits, the function keys, the editing keys; every other code maps to 0. */

void ss_imp_MapVirtualKeyW(void)
{
    uint32_t code = (uint32_t)R[1], type = (uint32_t)R[2], k;

    switch (type) {
    case 0: case 4:
        R[0] = code < 256u ? scan_of_vk[code] : 0u;
        return;
    case 1: case 3:
        for (k = 1; k < 256u; k++)
            if (scan_of_vk[k] == (code & 0xFFu) && scan_of_vk[k]) {
                R[0] = k;
                return;
            }
        R[0] = 0;
        return;
    case 2:
        R[0] = vk_to_char(code, 0, 0, 0) & 0xFFu;
        if (code >= 'A' && code <= 'Z') R[0] = code;     /* the page: the character is the unshifted one, "uppercase" for a letter */
        return;
    default:
        ss_stop("MapVirtualKeyW", "uMapType is not one of the five MAPVK values of the page");
    }
}

/* user32!MessageBeep: BOOL f(UINT uType ecx). Learn: "Plays a waveform sound"; nonzero on success. There is no sound device: nothing is played and the call succeeds (S-beep-silent). */
void ss_imp_MessageBeep(void) { R[0] = 1; }
