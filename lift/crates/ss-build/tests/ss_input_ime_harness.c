/* Issue #1947 / #2251: the IME composition routing of ss_input.c (translate_text, translate_key, ss_input_translate, ss_input_defproc), run natively. The window table and the thread queue are stubs: two windows
 * (a button and a TQuickEdit text field), the focus on one of them, and the messages that ss_input_synth hands out. ss_input_ime.rs compiles this file with ss_input.c. */
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_sys.h"
#include "ss_thread.h"
#include "ss_win.h"
#include "ss_input.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

#define WIN_BUTTON 0x1000u
#define WIN_EDIT   0x2000u
/* a detached window (hosted) of the group 1: its root is ROOT_HOSTED, and the desktop has no window there */
#define WIN_HOSTED 0x3000u
#define ROOT_HOSTED (SS_WIN_HANDLE_BASE + 4u)
#define WM_KEYDOWN_ 0x0100u
#define WM_KEYUP_   0x0101u
#define WM_CHAR_    0x0102u

uint64_t R[16];
static uint64_t focus_hwnd;
static enum ss_f12_scope f12_scope;
static unsigned workspace_shown;
/* the last message that TranslateMessage posted (ss_thread_post), and how many it posted since the call was made */
static uint32_t posted_msg;
static uint64_t posted_wp;
static unsigned nposted;

uint64_t ss_sys_clock_ticks(void) { return 1000000u; }
void ss_stop(const char *api, const char *why) { fprintf(stderr, "ss_stop %s %s\n", api, why); exit(2); }
void ss_set_last_error(uint32_t code) { (void)code; }
void ss_warn(const char *api, uint64_t value) { (void)api; (void)value; }
int ss_win_api_trace_on(void) { return 0; }
void ss_win_trace_wndproc(const char *phase, const char *api, uint64_t h, uint32_t msg, uint64_t wp, uint64_t lp, uint64_t result, int has_result) { (void)phase; (void)api; (void)h; (void)msg; (void)wp; (void)lp; (void)result; (void)has_result; }
void ss_win_input_note(const char *what, uint32_t target_lid) { (void)what; (void)target_lid; }

int ss_win_input_view(uint64_t hwnd, ss_win_iview *v)
{
    if (hwnd != WIN_BUTTON && hwnd != WIN_EDIT && hwnd != WIN_HOSTED) return 0;
    memset(v, 0, sizeof *v);
    v->live = 1;
    v->enabled = 1;
    v->visible = 1;
    v->owner = 0;
    v->lid = hwnd == WIN_EDIT ? 2u : hwnd == WIN_HOSTED ? 3u : 1u;
    snprintf(v->cls, sizeof v->cls, "%s", hwnd == WIN_BUTTON ? "TButton" : "TQuickEdit");
    v->cx = 100;
    v->cy = 20;
    return 1;
}
uint64_t ss_win_input_key_target(unsigned *thread) { *thread = 0; return focus_hwnd; }
enum ss_f12_scope ss_win_input_f12_scope(uint64_t target, uint64_t *main, unsigned *shown)
{
    CHECK(target == focus_hwnd);
    *main = WIN_BUTTON;
    *shown = workspace_shown;
    return f12_scope;
}
int ss_win_detached_view(uint64_t hwnd, int32_t *x, int32_t *y, unsigned *thread)
{
    if (hwnd != ROOT_HOSTED) return 0;
    *x = 0;
    *y = 0;
    *thread = 0;
    return 1;
}
uint32_t ss_win_detached_group(uint64_t hwnd, int *hosted)
{
    *hosted = hwnd == WIN_HOSTED;
    return hwnd == WIN_HOSTED ? 1u : 0u;
}
int ss_win_detached_host(uint64_t hwnd, int hosted) { (void)hwnd; (void)hosted; return 0; }
void ss_win_detached_resize(uint64_t hwnd, int32_t w, int32_t h) { (void)hwnd; (void)w; (void)h; }
uint64_t ss_win_input_send(const char *api, uint64_t hwnd, uint32_t msg, uint64_t wp, uint64_t lp) { (void)api; (void)hwnd; (void)msg; (void)wp; (void)lp; return 0; }
uint64_t ss_win_input_capture_any(unsigned *thread) { *thread = 0; return 0; }
uint64_t ss_win_input_hit(int32_t x, int32_t y) { (void)x; (void)y; return 0; }
unsigned ss_win_input_hit_list(int32_t x, int32_t y, uint64_t *out, unsigned max) { (void)x; (void)y; (void)out; (void)max; return 0; }
unsigned ss_win_input_hit_group(uint64_t root, int32_t x, int32_t y, uint64_t *out, unsigned max) { (void)root; (void)x; (void)y; (void)out; (void)max; return 0; }
int ss_win_input_call_hooks(int id, unsigned thread, int ncode, uint64_t wp, uint64_t lp, const void *blob, unsigned len, uint64_t *result) { (void)id; (void)thread; (void)ncode; (void)wp; (void)lp; (void)blob; (void)len; (void)result; return 0; }
void ss_win_input_showwindow(const char *api, uint64_t hwnd, int cmd) { (void)api; (void)hwnd; (void)cmd; }
unsigned ss_win_input_remaximize(int32_t dw, int32_t dh) { (void)dw; (void)dh; return 0; }
uint64_t ss_win_input_active(void) { return 0; }
void ss_win_input_activate(const char *api, uint64_t hwnd, uint64_t how) { (void)api; (void)hwnd; (void)how; }
unsigned ss_win_input_toplevels(uint64_t *handles, unsigned max) { (void)handles; (void)max; return 0; }
void ss_win_pointer_set(int32_t x, int32_t y) { (void)x; (void)y; }
void ss_win_pointer_get(int32_t *x, int32_t *y) { *x = 0; *y = 0; }
void ss_win_host_pointer_set(int32_t x, int32_t y) { (void)x; (void)y; }
void ss_win_pointer_reclamp(void) { }

ss_tqueue *ss_thread_queue(unsigned idx, int create) { (void)idx; (void)create; return NULL; }
void ss_thread_wake_check(void) { }
int ss_thread_post(unsigned idx, uint64_t hwnd, uint32_t msg, uint64_t wp, uint64_t lp) { (void)idx; (void)hwnd; (void)lp; posted_msg = msg; posted_wp = wp; nposted++; return 1; }
unsigned ss_thread_current(void) { return 0; }
int ss_thread_in_message_wait(unsigned idx) { (void)idx; return 0; }
void ss_thread_log_locks(const char *what) { (void)what; }

static ss_tmsg got[64];
static unsigned ngot;

static void drain(void)
{
    ss_tmsg m;

    ngot = 0;
    while (ss_input_synth(0, 0, 0, 0, 1, SS_QS_KEY, &m)) {
        CHECK(ngot < 64u);
        got[ngot++] = m;
    }
}

static void expect_none(const char *what)
{
    drain();
    if (ngot != 0) {
        fprintf(stderr, "FAIL %s: %u messages, first msg 0x%x wp 0x%llx\n", what, ngot, got[0].msg, (unsigned long long)got[0].wp);
        exit(1);
    }
}

/* the message loop of the guest, one message at a time: TranslateMessage on it (the guest's MSG is a host struct: native build); the WM_CHAR it posted (its wParam), 0 when none is made */
static uint64_t translate(const ss_tmsg *m)
{
    unsigned char buf[64];
    uint64_t made;

    memset(buf, 0, sizeof buf);
    memcpy(buf + SS_MSG_OFF_HWND, &m->hwnd, sizeof m->hwnd);
    memcpy(buf + SS_MSG_OFF_MESSAGE, &m->msg, sizeof m->msg);
    memcpy(buf + SS_MSG_OFF_WPARAM, &m->wp, sizeof m->wp);
    memcpy(buf + SS_MSG_OFF_LPARAM, &m->lp, sizeof m->lp);
    nposted = 0;
    made = (uint64_t)ss_input_translate("TranslateMessage", (uint64_t)(uintptr_t)buf);
    CHECK(made == nposted);
    return made ? posted_wp : 0;
}

/* a key-down of the focus window and its TranslateMessage: the WM_CHAR made (its wParam), 0 when none is made */
static uint64_t key_down(uint64_t vk, uint32_t scan, uint32_t flags)
{
    ss_tmsg m;

    CHECK(ss_input_host_key(SS_IN_KDOWN, (uint32_t)vk, scan, (int)flags));
    CHECK(ss_input_synth(0, 0, 0, 0, 1, SS_QS_KEY, &m) == 1);
    CHECK(m.msg == WM_KEYDOWN_ && m.hwnd == focus_hwnd);
    if (translate(&m) == 0) return 0;
    CHECK(posted_msg == WM_CHAR_);
    return posted_wp;
}

static void key_up(uint64_t vk, uint32_t scan)
{
    ss_tmsg m;

    CHECK(ss_input_host_key(SS_IN_KUP, (uint32_t)vk, scan, 0));
    CHECK(ss_input_synth(0, 0, 0, 0, 1, SS_QS_KEY, &m) == 1);
    CHECK(m.msg == WM_KEYUP_ && m.hwnd == focus_hwnd);
}

/* a composition, its update, its commit and a cancel in the window h (the button and the text field alike): the take-away Backspace of each unit that is replaced or ended, and the unit as WM_CHAR */
static void composition_in(uint64_t h)
{
    focus_hwnd = h;
    CHECK(ss_input_host_text(SS_TXT_COMPOSE, 0x306Bu, 1));
    drain();
    CHECK(ngot == 1u && got[0].hwnd == h && got[0].msg == WM_CHAR_ && got[0].wp == 0x306Bu);
    CHECK(ss_input_host_text(SS_TXT_COMPOSE, 0x3088u, 1));
    drain();
    CHECK(ngot == 2u && got[0].hwnd == h && got[0].msg == WM_KEYDOWN_ && got[0].wp == 0x08u);
    CHECK(got[1].hwnd == h && got[1].msg == WM_CHAR_ && got[1].wp == 0x3088u);
    CHECK(ss_input_host_text(SS_TXT_CANCEL, 0, 1));
    drain();
    CHECK(ngot == 1u && got[0].hwnd == h && got[0].msg == WM_KEYDOWN_ && got[0].wp == 0x08u);
    CHECK(ss_input_host_text(SS_TXT_COMMIT, 0x3044u, 1));
    drain();
    CHECK(ngot == 1u && got[0].hwnd == h && got[0].msg == WM_CHAR_ && got[0].wp == 0x3044u);
    CHECK(ss_input_host_text(SS_TXT_COMMIT, 0x306Bu, 0));
    drain();
    CHECK(ngot == 1u && got[0].hwnd == h && got[0].msg == WM_CHAR_ && got[0].wp == 0x306Bu);
    CHECK(ss_input_host_text(SS_TXT_CANCEL, 0, 1));
    expect_none("a cancel with no composition");
}

/* a composition that moves to another focus window: the first window takes the units it was given away (one VK_BACK each, none stays there), the second window takes the new composition.
 * A focus change between the units of one operation does the same for the units already given to the first window */
static void composition_follows_the_focus(void)
{
    focus_hwnd = WIN_EDIT;
    CHECK(ss_input_host_text(SS_TXT_COMPOSE, 0x306Bu, 1));
    drain();
    CHECK(ngot == 1u && got[0].hwnd == WIN_EDIT && got[0].msg == WM_CHAR_ && got[0].wp == 0x306Bu);
    focus_hwnd = WIN_BUTTON;
    CHECK(ss_input_host_text(SS_TXT_COMPOSE, 0x3088u, 1));
    drain();
    CHECK(ngot == 2u && got[0].hwnd == WIN_EDIT && got[0].msg == WM_KEYDOWN_ && got[0].wp == 0x08u);
    CHECK(got[1].hwnd == WIN_BUTTON && got[1].msg == WM_CHAR_ && got[1].wp == 0x3088u);
    CHECK(ss_input_host_text(SS_TXT_CANCEL, 0, 1));
    drain();
    CHECK(ngot == 1u && got[0].hwnd == WIN_BUTTON && got[0].msg == WM_KEYDOWN_ && got[0].wp == 0x08u);

    focus_hwnd = WIN_EDIT;
    CHECK(ss_input_host_text(SS_TXT_COMPOSE, 0x306Bu, 1));
    drain();
    CHECK(ngot == 1u && got[0].hwnd == WIN_EDIT && got[0].msg == WM_CHAR_ && got[0].wp == 0x306Bu);
    focus_hwnd = WIN_BUTTON;
    CHECK(ss_input_host_text(SS_TXT_COMPOSE, 0x3088u, 0));
    drain();
    CHECK(ngot == 2u && got[0].hwnd == WIN_EDIT && got[0].msg == WM_KEYDOWN_ && got[0].wp == 0x08u);
    CHECK(got[1].hwnd == WIN_BUTTON && got[1].msg == WM_CHAR_ && got[1].wp == 0x3088u);
    CHECK(ss_input_host_text(SS_TXT_CANCEL, 0, 1));
    drain();
    CHECK(ngot == 1u && got[0].hwnd == WIN_BUTTON && got[0].msg == WM_KEYDOWN_ && got[0].wp == 0x08u);
}

/* the focus moves to a detached window while the composition is open in the desktop's text field: the desktop's cancel (its canvas lost the focus) comes with no window, since key_target gives 0 for a
 * hosted focus, and the composition is still taken away where it was typed, one VK_BACK per unit. The desktop's later units reach no window; the detached window composes on its own root */
static void composition_leaves_for_a_detached_focus(void)
{
    focus_hwnd = WIN_EDIT;
    CHECK(ss_input_host_text(SS_TXT_COMPOSE, 0x306Bu, 1));
    drain();
    CHECK(ngot == 1u && got[0].hwnd == WIN_EDIT && got[0].msg == WM_CHAR_ && got[0].wp == 0x306Bu);
    CHECK(ss_input_host_text(SS_TXT_COMPOSE, 0x3088u, 0));
    drain();
    CHECK(ngot == 1u && got[0].hwnd == WIN_EDIT && got[0].msg == WM_CHAR_ && got[0].wp == 0x3088u);
    focus_hwnd = WIN_HOSTED;
    CHECK(ss_input_host_text(SS_TXT_CANCEL, 0, 1));
    drain();
    CHECK(ngot == 2u && got[0].hwnd == WIN_EDIT && got[0].msg == WM_KEYDOWN_ && got[0].wp == 0x08u);
    CHECK(got[1].hwnd == WIN_EDIT && got[1].msg == WM_KEYDOWN_ && got[1].wp == 0x08u);
    CHECK(ss_input_host_text(SS_TXT_COMPOSE, 0x3044u, 1));
    expect_none("a desktop unit while a detached window has the focus");

    CHECK(ss_input_host_detached(ROOT_HOSTED, SS_IN_TEXT, SS_TXT_COMPOSE, 0x3088u, 1));
    drain();
    CHECK(ngot == 1u && got[0].hwnd == WIN_HOSTED && got[0].msg == WM_CHAR_ && got[0].wp == 0x3088u);
    focus_hwnd = WIN_EDIT;
    CHECK(ss_input_host_text(SS_TXT_COMPOSE, 0x3044u, 1));
    drain();
    CHECK(ngot == 2u && got[0].hwnd == WIN_HOSTED && got[0].msg == WM_KEYDOWN_ && got[0].wp == 0x08u);
    CHECK(got[1].hwnd == WIN_EDIT && got[1].msg == WM_CHAR_ && got[1].wp == 0x3044u);
    CHECK(ss_input_host_text(SS_TXT_CANCEL, 0, 1));
    drain();
    CHECK(ngot == 1u && got[0].hwnd == WIN_EDIT && got[0].msg == WM_KEYDOWN_ && got[0].wp == 0x08u);
}

/* a detached root's unit while the desktop keeps the focus is withheld, and the desktop's composition stays where it is until its own cancel */
static void detached_unit_keeps_the_desktop_composition(void)
{
    focus_hwnd = WIN_EDIT;
    CHECK(ss_input_host_text(SS_TXT_COMPOSE, 0x306Bu, 1));
    drain();
    CHECK(ngot == 1u && got[0].hwnd == WIN_EDIT && got[0].msg == WM_CHAR_ && got[0].wp == 0x306Bu);
    CHECK(ss_input_host_detached(ROOT_HOSTED, SS_IN_TEXT, SS_TXT_COMPOSE, 0x3088u, 1));
    expect_none("a detached root's unit while the desktop has the focus");
    CHECK(ss_input_host_text(SS_TXT_CANCEL, 0, 1));
    drain();
    CHECK(ngot == 1u && got[0].hwnd == WIN_EDIT && got[0].msg == WM_KEYDOWN_ && got[0].wp == 0x08u);
}

/* the keys an IME took (SS_IN_KEY_IME) are withheld from the window that holds the composition only: the others get them as keys */
static void ime_keys_wait_for_the_composition(void)
{
    focus_hwnd = WIN_EDIT;
    CHECK(ss_input_host_text(SS_TXT_COMPOSE, 0x306Bu, 1));
    drain();
    CHECK(ngot == 1u && got[0].hwnd == WIN_EDIT && got[0].msg == WM_CHAR_);
    CHECK(ss_input_host_key(SS_IN_KDOWN, 0x41u, 0x1eu, 2));
    CHECK(ss_input_host_key(SS_IN_KUP, 0x41u, 0x1eu, 2));
    expect_none("an IME key in the window with the composition");
    CHECK(ss_input_host_text(SS_TXT_COMMIT, 0x306Bu, 1));
    drain();
    CHECK(ngot == 2u && got[0].msg == WM_KEYDOWN_ && got[0].wp == 0x08u && got[1].msg == WM_CHAR_ && got[1].wp == 0x306Bu);
    CHECK(ss_input_host_key(SS_IN_KDOWN, 0x41u, 0x1eu, 0));
    drain();
    CHECK(ngot == 1u && got[0].hwnd == WIN_EDIT && got[0].msg == WM_KEYDOWN_ && got[0].wp == 0x41u);
    CHECK(ss_input_host_key(SS_IN_KUP, 0x41u, 0x1eu, 0));
    drain();
    CHECK(ngot == 1u && got[0].msg == WM_KEYUP_);
    focus_hwnd = WIN_BUTTON;
    CHECK(ss_input_host_key(SS_IN_KDOWN, 0x41u, 0x1eu, 2));
    drain();
    CHECK(ngot == 1u && got[0].hwnd == WIN_BUTTON && got[0].msg == WM_KEYDOWN_ && got[0].wp == 0x41u);
    CHECK(ss_input_host_key(SS_IN_KUP, 0x41u, 0x1eu, 2));
    drain();
    CHECK(ngot == 1u && got[0].hwnd == WIN_BUTTON && got[0].msg == WM_KEYUP_);
}

/* a composition ends with its commit or its cancel, in any window (a button too): after that the window gets the IME keys again, Space and Enter with their characters */
static void composition_end_releases_ime_keys(void)
{
    focus_hwnd = WIN_BUTTON;
    CHECK(ss_input_host_text(SS_TXT_COMPOSE, 0x306Bu, 1));
    drain();
    CHECK(ngot == 1u && got[0].hwnd == WIN_BUTTON && got[0].msg == WM_CHAR_ && got[0].wp == 0x306Bu);
    CHECK(ss_input_host_text(SS_TXT_COMMIT, 0x306Bu, 1));
    drain();
    CHECK(ngot == 2u && got[0].msg == WM_KEYDOWN_ && got[0].wp == 0x08u && got[1].msg == WM_CHAR_ && got[1].wp == 0x306Bu);
    CHECK(key_down(0x20u, 0x39u, 2u) == 0x20u);
    key_up(0x20u, 0x39u);
    CHECK(ss_input_host_text(SS_TXT_COMPOSE, 0x3044u, 1));
    drain();
    CHECK(ngot == 1u && got[0].hwnd == WIN_BUTTON && got[0].msg == WM_CHAR_ && got[0].wp == 0x3044u);
    CHECK(ss_input_host_text(SS_TXT_CANCEL, 0, 1));
    drain();
    CHECK(ngot == 1u && got[0].msg == WM_KEYDOWN_ && got[0].wp == 0x08u);
    CHECK(key_down(0x0Du, 0x1Cu, 2u) == '\r');
    key_up(0x0Du, 0x1Cu);
}

/* the first key of a composition arrives before compositionstart (keyCode 229, so the flag is set) in a window that holds no composition: it reaches the window as a key, but TranslateMessage
 * makes no letter from it (the composed text comes as text records); Space, Enter and Escape keep their characters (they confirm, cancel or delete in a window with no composition) */
static void ime_key_types_no_letter_without_a_composition(void)
{
    focus_hwnd = WIN_BUTTON;
    CHECK(key_down(0x41u, 0x1Eu, 2u) == 0);
    key_up(0x41u, 0x1Eu);
    CHECK(key_down(0x20u, 0x39u, 2u) == 0x20u);
    key_up(0x20u, 0x39u);
    CHECK(key_down(0x0Du, 0x1Cu, 2u) == '\r');
    key_up(0x0Du, 0x1Cu);
    CHECK(key_down(0x1Bu, 0x01u, 2u) == 0x1Bu);
    key_up(0x1Bu, 0x01u);
    CHECK(key_down(0x42u, 0x30u, 0u) == 'b');
    key_up(0x42u, 0x30u);
}

/* a dead key (keymap.ts keyPolicy: an IME key with no unit) types no character of its physical key (the DE accent key is the US '=' code 0xBB): the accent comes as the commit of the browser's composition */
static void dead_key_types_no_character(void)
{
    focus_hwnd = WIN_EDIT;
    CHECK(key_down(0xBBu, 0x0Du, 2u) == 0);
    key_up(0xBBu, 0x0Du);
    CHECK(ss_input_host_text(SS_TXT_COMMIT, 0xE9u, 1));
    drain();
    CHECK(ngot == 1u && got[0].hwnd == WIN_EDIT && got[0].msg == WM_CHAR_ && got[0].wp == 0xE9u);
}

/* the state of a key follows it whichever window gets its messages: an IME key-down in a button, its key-up withheld in the text field that composes, leaves no key down behind */
static void key_state_across_focus(void)
{
    focus_hwnd = WIN_BUTTON;
    CHECK(ss_input_host_key(SS_IN_KDOWN, 0x42u, 0x30u, 2));
    drain();
    CHECK(ngot == 1u && got[0].hwnd == WIN_BUTTON && got[0].msg == WM_KEYDOWN_);
    focus_hwnd = WIN_EDIT;
    CHECK(ss_input_host_text(SS_TXT_COMPOSE, 0x3044u, 1));
    drain();
    CHECK(ngot == 1u && got[0].hwnd == WIN_EDIT && got[0].msg == WM_CHAR_);
    CHECK(ss_input_host_key(SS_IN_KUP, 0x42u, 0x30u, 2));
    expect_none("an IME key-up in the window with the composition");
    CHECK(ss_input_host_text(SS_TXT_COMMIT, 0x3044u, 1));
    drain();
    CHECK(ngot == 2u);
    CHECK(ss_input_host_key(SS_IN_KDOWN, 0x42u, 0x30u, 0));
    drain();
    CHECK(ngot == 1u && got[0].hwnd == WIN_EDIT && got[0].msg == WM_KEYDOWN_ && got[0].wp == 0x42u);
    CHECK((got[0].lp & (1u << 30)) == 0);
    key_up(0x42u, 0x30u);
}

/* the characters a key makes follow what the page sends (keymap.ts keyTyped): the typed unit (ss_input.h SS_IN_KEY_UNIT_SHIFT) is the WM_CHAR, a key without one keeps the US layout, and the
 * page's CapsLock state (SS_IN_KEY_LOCKS / SS_IN_KEY_CAPS) is the toggle the US fallback reads */
static void typed_characters(void)
{
    focus_hwnd = WIN_EDIT;
    CHECK(key_down(0xA0u, 0x2Au, 0u) == 0);
    CHECK(key_down(0x32u, 0x03u, 0x22u << 8) == 0x22u);
    key_up(0x32u, 0x03u);
    key_up(0xA0u, 0x2Au);
    CHECK(key_down(0x61u, 0x4Fu, ((uint32_t)'1' << 8)) == '1');
    key_up(0x61u, 0x4Fu);
    CHECK(key_down(0x41u, 0x1Eu, 16u | 4u) == 'A');
    key_up(0x41u, 0x1Eu);
    CHECK(key_down(0x42u, 0x30u, 16u) == 'b');
    key_up(0x42u, 0x30u);
    CHECK(key_down(0x43u, 0x2Eu, 0u) == 'c');
    key_up(0x43u, 0x2Eu);
}

/* The protocol contract of keymap.ts keyInfo: the virtual key of a key record is the one the page names, so the engine's key state and its WM_CHAR follow the layout.
 * On a DE keyboard the key at the physical Y position that types z is VK_Z (0x5A) with the scan code of that position (0x15). Ctrl+Z is that VK_Z with no character typed,
 * so TranslateMessage makes the control character of the letter (0x1A). On an AZERTY keyboard the key at the physical M position types ',' and takes the spare VK 0x5E (keymap.ts
 * SPARE_VK): the character comes from its unit, and a spare VK names no key of the US table, so the engine makes no letter from it. */
static void label_vk_names_the_key(void)
{
    ss_tmsg m;

    focus_hwnd = WIN_EDIT;
    CHECK(key_down(0xA2u, 0x1Du, 0u) == 0);
    CHECK(ss_input_host_key(SS_IN_KDOWN, 0x5Au, 0x15u, 0));
    CHECK(ss_input_synth(0, 0, 0, 0, 1, SS_QS_KEY, &m) == 1);
    CHECK(m.msg == WM_KEYDOWN_ && m.hwnd == focus_hwnd && m.wp == 0x5Au);
    CHECK(translate(&m) == 0x1Au && posted_msg == WM_CHAR_);
    key_up(0x5Au, 0x15u);
    key_up(0xA2u, 0x1Du);
    CHECK(key_down(0x5Au, 0x15u, (uint32_t)'z' << 8) == 'z');
    key_up(0x5Au, 0x15u);
    CHECK(key_down(0x5Eu, 0x32u, (uint32_t)',' << 8) == ',');
    key_up(0x5Eu, 0x32u);
    CHECK(key_down(0x5Eu, 0x32u, 0u) == 0);
    key_up(0x5Eu, 0x32u);
}

/* DefWindowProcW of the composition messages, in any focus window: the default IME window is not drawn in this model, so the default processing is handled with the result 0 (a window whose
 * procedure forwards them to DefWindowProc keeps running: no ss_stop) */
static void ime_messages_default_processing(void)
{
    static const uint32_t msgs[] = { SS_WM_IME_STARTCOMPOSITION, SS_WM_IME_COMPOSITION, SS_WM_IME_ENDCOMPOSITION };
    static const uint64_t hwnds[] = { WIN_BUTTON, WIN_EDIT };
    unsigned i, j;

    for (i = 0; i < sizeof msgs / sizeof msgs[0]; i++) {
        for (j = 0; j < sizeof hwnds / sizeof hwnds[0]; j++) {
            uint64_t res = 99u;

            CHECK(ss_input_defproc("DefWindowProcW", hwnds[j], msgs[i], 0, 0, &res) == 1);
            CHECK(res == 0u);
        }
    }
}

static void f12_edge(int kind)
{
    CHECK(ss_input_host_key(kind, 0x7Bu, 0, 0));
    drain();
}

static void f12_routes_dismissal_hide_and_restore(void)
{
    focus_hwnd = WIN_EDIT;
    f12_scope = SS_F12_PLUGIN_LIST;
    f12_edge(SS_IN_KDOWN);
    CHECK(ngot == 1 && got[0].hwnd == WIN_EDIT && got[0].msg == WM_KEYDOWN_ && got[0].wp == 0x1Bu);
    f12_edge(SS_IN_KDOWN);
    CHECK(ngot == 0);
    /* The list dismissed during key down: its release must not reach the workspace. */
    focus_hwnd = WIN_BUTTON;
    f12_scope = SS_F12_WORKSPACE;
    f12_edge(SS_IN_KUP);
    CHECK(ngot == 0 && ss_input_key_state(0x7Bu, 0) == 0);

    workspace_shown = SS_F12_PLAYLIST | SS_F12_RACK | SS_F12_MIXER;
    f12_edge(SS_IN_KDOWN);
    CHECK(ngot == 1 && got[0].msg == WM_KEYDOWN_ && got[0].wp == 0x7Bu);
    workspace_shown = 0;
    f12_edge(SS_IN_KDOWN);
    CHECK(ngot == 0);
    f12_edge(SS_IN_KUP);
    CHECK(ngot == 1 && got[0].msg == WM_KEYUP_ && got[0].wp == 0x7Bu);

    f12_edge(SS_IN_KDOWN);
    CHECK(ngot == 6);
    const uint32_t keys[] = { 0x74u, 0x78u, 0x75u };
    for (unsigned i = 0; i < 3; i++) {
        CHECK(got[i * 2].hwnd == WIN_BUTTON && got[i * 2].msg == WM_KEYDOWN_ && got[i * 2].wp == keys[i]);
        CHECK(got[i * 2 + 1].hwnd == WIN_BUTTON && got[i * 2 + 1].msg == WM_KEYUP_ && got[i * 2 + 1].wp == keys[i]);
    }
    f12_edge(SS_IN_KUP);
    CHECK(ngot == 0);

    /* An already visible panel must not be toggled off, and a panel not in
     * the earlier snapshot must not be opened. */
    workspace_shown = SS_F12_PLAYLIST | SS_F12_RACK;
    f12_edge(SS_IN_KDOWN);
    CHECK(ngot == 1 && got[0].wp == 0x7Bu);
    f12_edge(SS_IN_KUP);
    workspace_shown = SS_F12_PLAYLIST;
    f12_edge(SS_IN_KDOWN);
    CHECK(ngot == 2 && got[0].wp == 0x75u && got[1].wp == 0x75u);
    f12_edge(SS_IN_KUP);
    CHECK(ngot == 0);

    /* The first press records the three panels and the guest hides them. Still every panel is shown at the second press, so nothing is hidden: it is the guest's hide again, not a reopen, and it is not consumed. */
    workspace_shown = SS_F12_PLAYLIST | SS_F12_RACK | SS_F12_MIXER;
    f12_edge(SS_IN_KDOWN);
    CHECK(ngot == 1 && got[0].msg == WM_KEYDOWN_ && got[0].wp == 0x7Bu);
    f12_edge(SS_IN_KUP);
    CHECK(ngot == 1 && got[0].msg == WM_KEYUP_ && got[0].wp == 0x7Bu);
    f12_edge(SS_IN_KDOWN);
    CHECK(ngot == 1 && got[0].msg == WM_KEYDOWN_ && got[0].wp == 0x7Bu);
    f12_edge(SS_IN_KUP);
    CHECK(ngot == 1 && got[0].msg == WM_KEYUP_ && got[0].wp == 0x7Bu);

    /* Other dialogs keep the guest's ordinary F12. */
    f12_scope = SS_F12_OTHER;
    focus_hwnd = WIN_EDIT;
    f12_edge(SS_IN_KDOWN);
    CHECK(ngot == 1 && got[0].hwnd == WIN_EDIT && got[0].wp == 0x7Bu);
    f12_edge(SS_IN_KUP);
    CHECK(ngot == 1 && got[0].hwnd == WIN_EDIT && got[0].msg == WM_KEYUP_);
}

int main(int argc, char **argv)
{
    if (argc == 2 && strcmp(argv[1], "f12") == 0) {
        f12_routes_dismissal_hide_and_restore();
        return 0;
    }
    composition_in(WIN_BUTTON);
    composition_in(WIN_EDIT);
    composition_follows_the_focus();
    composition_leaves_for_a_detached_focus();
    detached_unit_keeps_the_desktop_composition();
    ime_keys_wait_for_the_composition();
    composition_end_releases_ime_keys();
    ime_key_types_no_letter_without_a_composition();
    key_state_across_focus();
    dead_key_types_no_character();
    typed_characters();
    label_vk_names_the_key();
    ime_messages_default_processing();
    printf("ok ss_input IME composition routing\n");
    return 0;
}
