/* The browser build's idle and input (decision 0128 G3, PROVISIONAL; rewritten by decision 0136). Harness only, wasm only: compiled and linked by build_nmod_wasm.sh FRUITY=1; lift/runtime has the local edits of
 * decision 0136 (ss_input.c, the idle hook of ss_thread.c under SS_THREAD_IDLE_HOOK).
 *
 * ss_thread_idle_hook(now, next, &advance_to) (called by the scheduler on the JSPI stack of the thread that parked last, when the first thread waits for input with an empty queue and no other thread can run):
 *   - with an input script (env SS_G3_SCRIPT: harness/sigengine_g3.c) the script drives it exactly as in the native run;
 *   - otherwise the async JS import ss_idle_wait(now, next) (harness/web/fruity/ss_idle_lib.js) suspends this JSPI stack until the page decides: the Worker's event loop runs meanwhile, and that is what returns control to
 *     the browser (G3). The answer is a double: < 0 the page ended the session; 0 input events were queued by the exports below (and/or the clock was moved by ss_g3_clock_to); > 0 the virtual clock is to be moved to
 *     that many ticks (the scheduler never skips a deadline: ss_thread.c clamps it to `next`).
 * The exports (called by the Worker while the engine is suspended; the engine and the exports run one at a time on the one wasm thread): ss_g3_mouse, ss_g3_key, ss_g3_clock_to, ss_g3_snapshot, ss_g3_timers,
 * ss_g3_ticks, ss_g3_pending, ss_g3_window_api_trace (C-6). The runtime turns the queued raw events into messages when the owning thread retrieves them (runtime/ss_input.c): the page makes no message. */
#ifndef __EMSCRIPTEN__
#error "sigengine_idle.c is the wasm build of the FRUITY-on harness (build_nmod_wasm.sh FRUITY=1)"
#endif
#include <emscripten.h>
#include <inttypes.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#include "a4.h"
#include "ss_crash1_drag.h"
#include "ss_desk.h"
#include "ss_input.h"
#include "ss_sys.h"
#include "ss_thread.h"
#include "ss_vfs.h"
#include "ss_win.h"
#include "ss_webview2.h"
#include "ss_wall_ia2.h"

void fruity_surface_idle_event(unsigned idle_no);
void fruity_surface_idle_sync(void);   /* decision 0145: the layered-window words of the surface table, before the page looks */
void g3_snapshot(const char *name);
void g3_timer_log(FILE *f);
int g3_script_idle(uint64_t now, uint64_t next, uint64_t *adv);
void ss_sys_clock_advance_to(uint64_t ticks);
/* the async import (a WebAssembly.Suspending function under -sJSPI; harness/web/fruity/ss_idle_lib.js) */
double ss_idle_wait(double now_ticks, double next_ticks);
/* Issue #1383: the virtual registry's HKCU tree is kept by the page (runtime/ss_reg.c, reg_journal and ss_reg_restore_saved). These two are the registry's hooks into the page's library
 * (ss_idle_lib.js: ss_js_reg_put, ss_js_reg_saved; plain synchronous imports). The runtime reaches them weakly, as it reaches ss_input_ring_poll. */
void ss_js_reg_put(const uint8_t *buf, uint32_t len);
uint32_t ss_js_reg_saved(uint8_t *buf, uint32_t cap);
void ss_reg_page_put(const uint8_t *buf, uint32_t len) { ss_js_reg_put(buf, len); }
uint32_t ss_reg_page_saved(uint8_t *buf, uint32_t cap) { return ss_js_reg_saved(buf, cap); }

/* Metadata enumeration never opens a file. Data operations can suspend on a cache miss to acquire an OPFS access handle. */
int ss_js_opfs_entry(unsigned id, uint16_t *path, uint64_t *size, uint64_t *filetime);
int ss_js_opfs_io(unsigned op, unsigned id, uint64_t off, void *buf, size_t len);
int ss_js_opfs_create(const uint16_t *path, size_t len);
int ss_js_opfs_move(const uint16_t *old, size_t old_len, const uint16_t *path, size_t len);

/* The host callbacks number their files from 0 (ss_vfs.c passes its host ID - 1); the page's IDs are 1-based, 0 is no file (app/src/engine/wasm-runtime.ts). */
#define OPFS_PAGE_ID(id) ((id) + 1u)
static int opfs_read(void *ctx, unsigned id, uint64_t off, void *buf, size_t len)
{ (void)ctx; return ss_js_opfs_io(0, OPFS_PAGE_ID(id), off, buf, len); }
static int opfs_write(void *ctx, unsigned id, uint64_t off, const void *buf, size_t len, int replace)
{ (void)ctx; return ss_js_opfs_io(replace ? 8 : 1, OPFS_PAGE_ID(id), off, (void *)buf, len); }
static int opfs_truncate(void *ctx, unsigned id, uint64_t size)
{ (void)ctx; return ss_js_opfs_io(2, OPFS_PAGE_ID(id), size, NULL, 0); }
static int opfs_flush(void *ctx, unsigned id)
{ (void)ctx; return ss_js_opfs_io(3, OPFS_PAGE_ID(id), 0, NULL, 0); }
static int opfs_close(void *ctx, unsigned id, int commit)
{ (void)ctx; return ss_js_opfs_io(4, OPFS_PAGE_ID(id), commit, NULL, 0); }
static int opfs_remove(void *ctx, unsigned id)
{ (void)ctx; return ss_js_opfs_io(5, OPFS_PAGE_ID(id), 0, NULL, 0); }
static int opfs_open(void *ctx, unsigned id, uint64_t *size)
{ (void)ctx; return ss_js_opfs_io(7, OPFS_PAGE_ID(id), 0, size, sizeof *size); }
static int opfs_move(void *ctx, unsigned id, const uint16_t *path, size_t len)
{ (void)ctx; return ss_js_opfs_io(6, OPFS_PAGE_ID(id), 0, (void *)path, len); }
static int opfs_move_tree(void *ctx, const uint16_t *old, size_t old_len, const uint16_t *path, size_t len)
{ (void)ctx; return ss_js_opfs_move(old, old_len, path, len); }
static int opfs_replace(void *ctx, unsigned replaced, unsigned replacement)
{ (void)ctx; return ss_js_opfs_io(9, OPFS_PAGE_ID(replaced), OPFS_PAGE_ID(replacement), NULL, 0); }
static int opfs_create(void *ctx, const uint16_t *path, size_t len)
{ (void)ctx; return ss_js_opfs_create(path, len); }

void ss_opfs_mount(void)
{
    static const ss_vfs_host_io io = {
        .read = opfs_read, .write = opfs_write, .truncate = opfs_truncate,
        .create = opfs_create, .flush = opfs_flush, .close = opfs_close,
        .remove = opfs_remove, .open = opfs_open, .move = opfs_move, .move_tree = opfs_move_tree,
        .replace = opfs_replace,
    };
    unsigned id;
    ss_vfs_host_set_io(&io, NULL);
    for (id = 0;; id++) {
        uint16_t path[260];
        uint64_t size, filetime;
        int kind = ss_js_opfs_entry(OPFS_PAGE_ID(id), path, &size, &filetime), rc;
        if (!kind) break;
        if (kind == 1) rc = ss_vfs_put_host_file(path, id, size, 0x20, filetime);
        else rc = ss_vfs_make_dirs(path);
        if (rc) fprintf(stderr, "OPFS mount: entry %u not registered (%d)\n", id, rc);
    }
}
/* Issue #1395: CompareStringW's comparisons that the runtime's model does not decide (runtime/ss_locale.c ss_cmp_page; the page's collator, ss_js_collate). */
int32_t ss_js_collate(uint32_t flags, const uint16_t *s1, uint32_t n1, const uint16_t *s2, uint32_t n2);
int32_t ss_cmp_page(uint32_t flags, const uint16_t *s1, uint32_t n1, const uint16_t *s2, uint32_t n2) { return ss_js_collate(flags, s1, n1, s2, n2); }
/* Issue #1395: kernel32!NormalizeString Unicode normalization (runtime/ss_locale.c ss_norm_page; ss_idle_lib.js ss_js_normalize). */
int32_t ss_js_normalize(uint32_t form, const uint16_t *src, uint32_t src_len, uint16_t *dst, uint32_t dst_cap);
int32_t ss_norm_page(uint32_t form, const uint16_t *src, uint32_t src_len, uint16_t *dst, uint32_t dst_cap) { return ss_js_normalize(form, src, src_len, dst, dst_cap); }

/* RING-POLL-BEGIN (tests/gpu7_ring_poll.rs cuts the text between these two markers out of this file and compiles it natively with fake imports) */
/* Decision 0280 (PROVISIONAL): the page's input ring, read by the scheduler. ss_js_input_poll (ss_idle_lib.js; a plain synchronous import) copies up to `max` records of the Worker's ring into `buf` (8 words each: 0 type 1 mouse / 2 key / 3 display, 1 kind, 2..4 the values of the event as for ss_g3_mouse / ss_g3_key / ss_g3_display, 5 the page's sequence number, 6 the answer of the runtime, 7 unused) and returns the count (0 when
 * the ring is empty: one Atomics.load pair); the runtime queues each with the SAME functions the exports use, writes 1 (queued) or 0 (refused) into word 6, and tells the Worker with ss_js_input_done. No wasm export is called from JS, so nothing re-enters the engine.
 * Issue #1947: type 5 is a text unit (1 op, 2 the UTF-16 unit, 3 first; ss_input_host_text). */
int ss_js_input_poll(uint32_t *buf, int max);
void ss_js_input_done(uint32_t *buf, int n);
#define SS_RING_REC 8
#define SS_RING_MAX 16

/* Decision 0280, L1c (PROVISIONAL): word SS_RING_MAX * SS_RING_REC after the records = ss_input_settled() as it was at this scheduler point (before the records of this call are queued): 1 when the guest has handled what the page sent so far and the thread that handled it waits in its message loop again; the Worker reads it to decide which present may answer an input */
void ss_input_ring_poll(void) {
    static uint32_t buf[SS_RING_MAX * SS_RING_REC + 1];
    int n, i;

    buf[SS_RING_MAX * SS_RING_REC] = (uint32_t)ss_input_settled();
    n = ss_js_input_poll(buf, SS_RING_MAX);

    for (i = 0; i < n; i++) {
        uint32_t *r = buf + (size_t)i * SS_RING_REC;
        int res = 0;

        if (r[0] == 1u) res = ss_input_host_mouse((int)r[1], (int32_t)r[2], (int32_t)r[3], (int32_t)r[4]);
        else if (r[0] == 2u) res = ss_input_host_key((int)r[1], r[2], r[3], (int)r[4]);
        else if (r[0] == 3u) res = ss_input_host_display(r[2], r[3]);
        else if (r[0] == 4u) res = ss_input_host_detached(r[2], (int)r[1], (int32_t)r[3], (int32_t)r[4], (int32_t)r[6]);
        else if (r[0] == 5u) res = ss_input_host_text((int)r[1], r[2], (int)r[3]);
        r[6] = (uint32_t)res;
    }
    if (n > 0) ss_js_input_done(buf, n);
}
/* RING-POLL-END */


static unsigned idle_no, snap_calls;

/* Issue #1578: a slice end inside a callback of the runtime offers the desk's compose (ss_thread.c, only while no window table is being written).
 * Provided synchronously by env.ss_js_desk_poll in app/src/engine/wasm-runtime.ts. */
extern void ss_js_desk_poll(void);
void ss_desk_poll_in_callback(void) { ss_js_desk_poll(); }

int ss_thread_idle_hook(uint64_t now, uint64_t next, uint64_t *advance_to) {
    double d;
    int r;
    ss_wv2_pump();   /* Issue #1362: the navigation events of a page that has loaded are fired here, on the thread that waits */
    r = g3_script_idle(now, next, advance_to);
    if (r >= 0) return r;
    idle_no++;
    fruity_surface_idle_sync();
    d = ss_idle_wait((double)now, (double)next);
    if (d < 0) return 0;
    if (d == 0) return 1;
    *advance_to = (uint64_t)d;
    return 2;
}

/* Issue #1362 / Multi-WebView2 isolation: the page has loaded the document of the WebView2 navigation (called while the engine waits; the events are fired at its next idle) */
EMSCRIPTEN_KEEPALIVE void ss_g3_wv2_loaded_id(unsigned id) { ss_wv2_page_loaded_id((uint32_t)id); }
/* WEB-07: a storage write of the page that was not kept (app/src/engine/storage-notice.ts) asks for the engine's notice (ss_msgbox_notice, ADR-010). Only the request is made here: the guest shows the box at its next message retrieval (ss_msgbox_storage_notice_take, ss_wall_ia2.c) */
EMSCRIPTEN_KEEPALIVE void ss_g3_storage_notice(void) { ss_msgbox_storage_notice_request(); }
EMSCRIPTEN_KEEPALIVE int ss_g3_mouse(int kind, int x, int y, int data) { return ss_input_host_mouse(kind, x, y, data); }
EMSCRIPTEN_KEEPALIVE int ss_g3_key(int kind, unsigned vk, unsigned scan, int ext) { return ss_input_host_key(kind, vk, scan, ext); }
/* decision 0212: the display changed to w x h (lift/runtime/ss_input.h ss_input_host_display); 1 = queued */
EMSCRIPTEN_KEEPALIVE int ss_g3_display(unsigned w, unsigned h) { return ss_input_host_display(w, h); }
/* Issue #1947: one UTF-16 unit of text (lift/runtime/ss_input.h ss_input_host_text); 1 = queued. Called by the Worker when the idle path takes a record of the ring. */
EMSCRIPTEN_KEEPALIVE int ss_g3_text(int op, unsigned unit, int first) { return ss_input_host_text(op, unit, first); }
/* Issue #2252 (prerequisite): a file drop of the page at the screen point (x, y). The list is `units` UTF-16 units in the linear memory (sig-engine.ts dropFiles makes it with malloc and frees it after the call; ss_drop_files_post copies it into a DROPFILES block).
 * 1 = WM_DROPFILES is posted to the window there, 0 = refused (lift/runtime/ss_crash1_drag.h). */
EMSCRIPTEN_KEEPALIVE int ss_g3_drop_files(int x, int y, const uint16_t *list, unsigned units) { return ss_drop_files_post(x, y, list, units); }
/* Issue #1402: the page's measured rate of requestAnimationFrame, put at an idle: DwmFlush's frames and EnumDisplaySettingsW's frequency follow it from the next call (1 = taken, 0 = refused: outside 24..1000) */
EMSCRIPTEN_KEEPALIVE int ss_g3_hz(unsigned hz) { return ss_display_hz_put(hz); }
/* Issue #1402: the number of DwmFlush calls so far (the page reads it at each idle, for the rate the guest is paced at) */
EMSCRIPTEN_KEEPALIVE double ss_g3_dwm_count(void) { return (double)ss_thread_dwm_flushes(); }
/* Issue #1548: the number of writes to the windows' surfaces so far (ss_desk_wrote; a write whose pixels did not change counts too) */
EMSCRIPTEN_KEEPALIVE double ss_g3_wrote_count(void) { return (double)ss_desk_wrote_count(); }
/* Issue #1548: the sites of the first writes (ss_desk.c): their number, and the address in the linear memory of record i (0 when there is none) */
EMSCRIPTEN_KEEPALIVE double ss_g3_write_sites(void) { return (double)ss_desk_write_sites(); }
EMSCRIPTEN_KEEPALIVE uint32_t ss_g3_write_site(unsigned i) { return (uint32_t)(uintptr_t)ss_desk_write_site(i); }
/* decision 0267 (alpha10): the task bar of the host. ss_g3_taskbar_iconic: the logical window id (lid) of the first task bar button whose window is minimized, 0 when there is none (the page shows its restore button while this is
 * nonzero; the lid is the one of the window table and of the G3 record); ss_g3_taskbar_syscommand: the task bar tells that window a system command (SC_RESTORE 0xF120, SC_MINIMIZE 0xF020, SC_MAXIMIZE 0xF030, SC_CLOSE 0xF060);
 * 1 = queued (the window procedure gets WM_SYSCOMMAND when its thread next retrieves messages), 0 = refused (no such window, not a top-level window, another command, or the event queue is full). */
EMSCRIPTEN_KEEPALIVE unsigned ss_g3_taskbar_iconic(void) {
    ss_taskbar_button tb[16];
    unsigned n = ss_win_taskbar_buttons(tb, 16), k;
    for (k = 0; k < n; k++) if (tb[k].iconic) return tb[k].lid;
    return 0;
}
EMSCRIPTEN_KEEPALIVE int ss_g3_taskbar_syscommand(unsigned lid, unsigned cmd) { return ss_input_host_syscommand(SS_WIN_HANDLE_BASE + 4u * (uint64_t)lid, cmd); }
/* Issue #1597: the snapshot of detached roots, read by sig-engine.ts. */
static ss_detached_window g3_detached[SS_DESK_MAX_WINDOWS];
EMSCRIPTEN_KEEPALIVE unsigned ss_g3_detached_scan(void) {
    return ss_win_detached_windows(g3_detached, SS_DESK_MAX_WINDOWS);
}
EMSCRIPTEN_KEEPALIVE const ss_detached_window *ss_g3_detached_table(void) {
    return g3_detached;
}
EMSCRIPTEN_KEEPALIVE int ss_g3_detached_input(unsigned hwnd, int kind, int a, int b, int c) {
    return ss_input_host_detached(hwnd, kind, a, b, c);
}
/* Issue #1385: the logical window id of the FL Studio main window: the first task bar button, in creation order, whose text names FL Studio (0: none). The page asks the engine to close it when the page is
 * left (pagehide), on the road of ss_g3_taskbar_syscommand (SC_CLOSE): FL closes its files then, and the files it keeps open are recorded (the page's journal). */
EMSCRIPTEN_KEEPALIVE unsigned ss_g3_main_window(void) {
    ss_taskbar_button tb[16];
    unsigned n = ss_win_taskbar_buttons(tb, 16), k;
    char text[256];
    for (k = 0; k < n; k++) {
        uint32_t owner = 0;
        ss_win_input_text(tb[k].hwnd, text, sizeof text, &owner);
        if (strstr(text, "FL Studio") != NULL) return tb[k].lid;
    }
    return 0;
}
EMSCRIPTEN_KEEPALIVE int ss_g3_pending(void) { return (int)ss_input_host_pending(); }
EMSCRIPTEN_KEEPALIVE double ss_g3_ticks(void) { return (double)ss_sys_clock_ticks(); }
/* the clock moves to `ticks` (never backwards) before an event is queued: the time a wall-clock page has let pass while the engine was idle */
EMSCRIPTEN_KEEPALIVE void ss_g3_clock_to(double ticks) {
    uint64_t t = (uint64_t)ticks;
    if (t > ss_sys_clock_ticks()) ss_sys_clock_advance_to(t);
}
/* the "g3-snap:" block on stdout and every live surface as a Module.fleSurfaceEvent (kind 3) for the page's canvases */
EMSCRIPTEN_KEEPALIVE void ss_g3_snapshot(void) {
    snap_calls++;
    g3_snapshot("page");
    fruity_surface_idle_event(snap_calls);
}
/* a timer made by the host for the window with logical id `lid` (a probe of the G3 record, not a call of the guest: runtime ss_win_host_timer) */
EMSCRIPTEN_KEEPALIVE int ss_g3_probe_timer(unsigned lid, unsigned id, unsigned ms) { return ss_win_host_timer(SS_WIN_HANDLE_BASE + 4u * (uint64_t)lid, id, ms); }
EMSCRIPTEN_KEEPALIVE void ss_g3_timers(void) { g3_timer_log(stdout); fflush(stdout); }
/* Issue #1384 (a test aid, called by the measuring tool only): the window with logical id `lid` and its visible descendants are drawn again (ss_win_redraw_tree); the engine paints them at its next message loop */
EMSCRIPTEN_KEEPALIVE void ss_g3_redraw_tree(unsigned lid) { ss_win_redraw_tree(SS_WIN_HANDLE_BASE + 4u * (uint64_t)lid); }
/* C-6 (#1310, a test aid): the window-API trace (window-api: lines on stderr, ss_win.c) on (1) or off (0). Off until the page turns it on, so a start-up writes none of them */
EMSCRIPTEN_KEEPALIVE void ss_g3_window_api_trace(int on) { ss_win_api_trace_set(on); }

/* the export of decision 0128 (a message by window id), kept because the link line names it: the allow-list is the one of decision 0128 */
EMSCRIPTEN_KEEPALIVE int ss_host_post_input(unsigned lid, unsigned msg, unsigned wparam, unsigned lparam) {
    uint64_t h = SS_WIN_HANDLE_BASE + 4u * (uint64_t)lid;
    ss_win_dcq q;
    ss_win_view v;
    if (msg != 0x0200 && msg != 0x0201 && msg != 0x0202) return -1;
    if (!ss_win_dc_query(h, &q) || q.lid != lid || !ss_win_get(h, &v) || !v.live) return -2;
    return ss_thread_post(v.owner, h, msg, wparam, lparam) ? 1 : -3;
}
