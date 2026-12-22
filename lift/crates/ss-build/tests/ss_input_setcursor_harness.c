/* Issue #2345 (#2301): the default processing of WM_SETCURSOR (ss_input.c, ss_input_defproc) for the eight sizing borders, run natively. The window table is a stub: one window with a class cursor, and
 * SetCursor (ss_imp_SetCursor) records the handle it is given. ss_input_setcursor.rs compiles this file with ss_input.c and ss_cursor.c. */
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
#include "ss_cursor.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

#define WIN_SIZABLE  0x1000u
#define CLASS_CURSOR 0x00005000u
#define HT_CAPTION_  2u          /* Learn WM_NCHITTEST: HTCAPTION, not in ss_input.h */

uint64_t R[16];
static uint64_t sent;            /* the handle SetCursor was given (R[1]) */
static unsigned nset;            /* how many times SetCursor was called */

void ss_imp_SetCursor(void) { sent = R[1]; nset++; }

uint64_t ss_sys_clock_ticks(void) { return 1000000u; }
void ss_stop(const char *api, const char *why) { fprintf(stderr, "ss_stop %s %s\n", api, why); exit(2); }
void ss_warn(const char *api, uint64_t value) { (void)api; (void)value; }
int ss_win_api_trace_on(void) { return 0; }
void ss_win_trace_wndproc(const char *phase, const char *api, uint64_t h, uint32_t msg, uint64_t wp, uint64_t lp, uint64_t result, int has_result) { (void)phase; (void)api; (void)h; (void)msg; (void)wp; (void)lp; (void)result; (void)has_result; }
void ss_win_input_note(const char *what, uint32_t target_lid) { (void)what; (void)target_lid; }

int ss_win_input_view(uint64_t hwnd, ss_win_iview *v)
{
    if (hwnd != WIN_SIZABLE) return 0;
    memset(v, 0, sizeof *v);
    v->live = 1;
    v->enabled = 1;
    v->visible = 1;
    v->owner = 0;
    v->lid = 1u;
    snprintf(v->cls, sizeof v->cls, "%s", "TForm");
    v->style = SS_WS_THICKFRAME;
    v->cx = 100;
    v->cy = 100;
    v->hcursor = CLASS_CURSOR;
    return 1;
}
uint64_t ss_win_input_key_target(unsigned *thread) { *thread = 0; return 0; }
enum ss_f12_scope ss_win_input_f12_scope(uint64_t target, uint64_t *main, unsigned *shown) { (void)target; (void)main; (void)shown; return SS_F12_OTHER; }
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
void ss_win_pointer_rel(int32_t dx, int32_t dy) { (void)dx; (void)dy; }
void ss_win_pointer_reclamp(void) { }

ss_tqueue *ss_thread_queue(unsigned idx, int create) { (void)idx; (void)create; return NULL; }
void ss_thread_wake_check(void) { }
int ss_thread_post(unsigned idx, uint64_t hwnd, uint32_t msg, uint64_t wp, uint64_t lp) { (void)idx; (void)hwnd; (void)msg; (void)wp; (void)lp; return 1; }
unsigned ss_thread_current(void) { return 0; }
int ss_thread_in_message_wait(unsigned idx) { (void)idx; return 0; }
void ss_thread_log_locks(const char *what) { (void)what; }

/* WM_SETCURSOR of the window with the point (ht) in lp, through the default processing: the handle SetCursor was given, and how many times it was called */
static uint64_t set_cursor(uint32_t ht, unsigned *calls)
{
    uint64_t res = 99u;

    nset = 0;
    sent = 0;
    CHECK(ss_input_defproc("DefWindowProcW", WIN_SIZABLE, SS_WM_SETCURSOR, WIN_SIZABLE, ((uint64_t)0x0200u << 16) | (uint16_t)ht, &res) == 1);
    *calls = nset;
    return res == 1u ? sent : 0;
}

static void sizing_borders(void)
{
    static const struct { uint32_t ht; uint32_t idc; } edges[] = {
        { SS_HTLEFT, SS_CURSOR_IDC_SIZEWE },
        { SS_HTRIGHT, SS_CURSOR_IDC_SIZEWE },
        { SS_HTTOP, SS_CURSOR_IDC_SIZENS },
        { SS_HTBOTTOM, SS_CURSOR_IDC_SIZENS },
        { SS_HTTOPLEFT, SS_CURSOR_IDC_SIZENWSE },
        { SS_HTBOTTOMRIGHT, SS_CURSOR_IDC_SIZENWSE },
        { SS_HTTOPRIGHT, SS_CURSOR_IDC_SIZENESW },
        { SS_HTBOTTOMLEFT, SS_CURSOR_IDC_SIZENESW },
    };
    unsigned i;

    for (i = 0; i < sizeof edges / sizeof edges[0]; i++) {
        unsigned calls = 0;
        uint64_t h = set_cursor((uint32_t)edges[i].ht, &calls);
        uint64_t want = ss_cursor_image_handle_of(edges[i].idc);

        CHECK(calls == 1u);
        CHECK(want != 0u);
        CHECK(h == want);
        CHECK(ss_cursor_image_idc_of(h) == edges[i].idc);
    }
}

static void other_points_keep_their_cursor(void)
{
    unsigned calls = 0;
    uint64_t h;

    h = set_cursor(SS_HTCLIENT, &calls);
    CHECK(calls == 1u && h == CLASS_CURSOR);
    h = set_cursor(HT_CAPTION_, &calls);
    CHECK(calls == 1u && h == ss_cursor_handle_of(SS_CURSOR_IDC_ARROW));
    h = set_cursor((uint32_t)SS_HTNOWHERE, &calls);
    CHECK(calls == 1u && h == ss_cursor_handle_of(SS_CURSOR_IDC_ARROW));
    h = set_cursor((uint16_t)SS_HTERROR, &calls);
    CHECK(calls == 1u && h == ss_cursor_handle_of(SS_CURSOR_IDC_ARROW));
}

int main(void)
{
    sizing_borders();
    other_points_keep_their_cursor();
    printf("ok ss_input WM_SETCURSOR sizing borders\n");
    return 0;
}
