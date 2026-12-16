/* Issue #1947: the IME text routing of ss_input.c (translate_text, translate_key), run natively. The window table and the thread queue are stubs: two windows (a button and a
 * TQuickEdit text field), the focus on one of them, and the messages that ss_input_synth hands out. ss_input_ime.rs compiles this file with ss_input.c. */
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
#define WM_KEYDOWN_ 0x0100u
#define WM_KEYUP_   0x0101u
#define WM_CHAR_    0x0102u

uint64_t R[16];
static uint64_t focus_hwnd;

uint64_t ss_sys_clock_ticks(void) { return 1000000u; }
void ss_stop(const char *api, const char *why) { fprintf(stderr, "ss_stop %s %s\n", api, why); exit(2); }
void ss_warn(const char *api, uint64_t value) { (void)api; (void)value; }
int ss_win_api_trace_on(void) { return 0; }
void ss_win_trace_wndproc(const char *phase, const char *api, uint64_t h, uint32_t msg, uint64_t wp, uint64_t lp, uint64_t result, int has_result) { (void)phase; (void)api; (void)h; (void)msg; (void)wp; (void)lp; (void)result; (void)has_result; }
void ss_win_input_note(const char *what, uint32_t target_lid) { (void)what; (void)target_lid; }

int ss_win_input_view(uint64_t hwnd, ss_win_iview *v)
{
    if (hwnd != WIN_BUTTON && hwnd != WIN_EDIT) return 0;
    memset(v, 0, sizeof *v);
    v->live = 1;
    v->enabled = 1;
    v->visible = 1;
    v->owner = 0;
    v->lid = hwnd == WIN_EDIT ? 2u : 1u;
    snprintf(v->cls, sizeof v->cls, "%s", hwnd == WIN_EDIT ? "TQuickEdit" : "TButton");
    v->cx = 100;
    v->cy = 20;
    return 1;
}
uint64_t ss_win_input_key_target(unsigned *thread) { *thread = 0; return focus_hwnd; }
int ss_win_detached_view(uint64_t hwnd, int32_t *x, int32_t *y, unsigned *thread) { (void)hwnd; (void)x; (void)y; (void)thread; return 0; }
uint32_t ss_win_detached_group(uint64_t hwnd, int *hosted) { (void)hwnd; *hosted = 0; return 0; }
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
int ss_thread_post(unsigned idx, uint64_t hwnd, uint32_t msg, uint64_t wp, uint64_t lp) { (void)idx; (void)hwnd; (void)msg; (void)wp; (void)lp; return 0; }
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

static void non_text_window(void)
{
    focus_hwnd = WIN_BUTTON;
    CHECK(ss_input_host_text(SS_TXT_COMPOSE, 0x306Bu, 1));
    CHECK(ss_input_host_text(SS_TXT_COMPOSE, 0x3088u, 1));
    CHECK(ss_input_host_text(SS_TXT_CANCEL, 0, 1));
    expect_none("a composition in a window that is no text field");
    CHECK(ss_input_host_text(SS_TXT_COMPOSE, 0x3044u, 1));
    CHECK(ss_input_host_text(SS_TXT_COMMIT, 0x3044u, 1));
    CHECK(ss_input_host_text(SS_TXT_COMMIT, 0x306Bu, 0));
    expect_none("a commit in a window that is no text field");
    CHECK(ss_input_host_text(SS_TXT_CANCEL, 0, 1));
    expect_none("a cancel in a window that is no text field");
    CHECK(ss_input_host_key(SS_IN_KDOWN, 0x41u, 0x1eu, 2));
    CHECK(ss_input_host_key(SS_IN_KUP, 0x41u, 0x1eu, 2));
    drain();
    CHECK(ngot == 2u);
    CHECK(got[0].hwnd == WIN_BUTTON && got[0].msg == WM_KEYDOWN_ && got[0].wp == 0x41u);
    CHECK(got[1].hwnd == WIN_BUTTON && got[1].msg == WM_KEYUP_ && got[1].wp == 0x41u);
}

static void text_window(void)
{
    focus_hwnd = WIN_EDIT;
    CHECK(ss_input_host_text(SS_TXT_COMPOSE, 0x306Bu, 1));
    drain();
    CHECK(ngot == 1u && got[0].hwnd == WIN_EDIT && got[0].msg == WM_CHAR_ && got[0].wp == 0x306Bu);
    CHECK(ss_input_host_text(SS_TXT_COMPOSE, 0x3088u, 1));
    drain();
    CHECK(ngot == 2u && got[0].msg == WM_KEYDOWN_ && got[0].wp == 0x08u);
    CHECK(got[1].msg == WM_CHAR_ && got[1].wp == 0x3088u);
    CHECK(ss_input_host_text(SS_TXT_CANCEL, 0, 1));
    drain();
    CHECK(ngot == 1u && got[0].msg == WM_KEYDOWN_ && got[0].wp == 0x08u);
    CHECK(ss_input_host_text(SS_TXT_COMMIT, 0x3044u, 1));
    drain();
    CHECK(ngot == 1u && got[0].msg == WM_CHAR_ && got[0].wp == 0x3044u);
    CHECK(ss_input_host_key(SS_IN_KDOWN, 0x41u, 0x1eu, 2));
    CHECK(ss_input_host_key(SS_IN_KUP, 0x41u, 0x1eu, 2));
    expect_none("an IME key in a text field");
    CHECK(ss_input_host_key(SS_IN_KDOWN, 0x41u, 0x1eu, 0));
    drain();
    CHECK(ngot == 1u && got[0].msg == WM_KEYDOWN_ && got[0].wp == 0x41u);
}

/* the state of a key follows it whichever window gets its messages: an IME key-up in a text field after its key-down in a button leaves no key down behind */
static void key_state_across_focus(void)
{
    focus_hwnd = WIN_BUTTON;
    CHECK(ss_input_host_key(SS_IN_KDOWN, 0x42u, 0x30u, 2));
    drain();
    CHECK(ngot == 1u && got[0].hwnd == WIN_BUTTON && got[0].msg == WM_KEYDOWN_);
    focus_hwnd = WIN_EDIT;
    CHECK(ss_input_host_key(SS_IN_KUP, 0x42u, 0x30u, 2));
    expect_none("an IME key-up in a text field");
    CHECK(ss_input_host_key(SS_IN_KDOWN, 0x42u, 0x30u, 0));
    drain();
    CHECK(ngot == 1u && got[0].hwnd == WIN_EDIT && got[0].msg == WM_KEYDOWN_ && got[0].wp == 0x42u);
    CHECK((got[0].lp & (1u << 30)) == 0);
}

int main(void)
{
    non_text_window();
    text_window();
    key_state_across_focus();
    printf("ok ss_input IME text routing\n");
    return 0;
}
