/* Decision 0141 (PROVISIONAL): the read-only view of the engine for the browser front end (see ss_appview.h). Reads the window table and the cursor state through the accessors that already exist
 * (ss_win_input_*, ss_gdi_cursor_current, ss_cursor_image_idc_of) and two small ones added to ss_win.c; changes nothing. */
#include <stddef.h>
#include <stdint.h>
#include <string.h>

#ifdef __EMSCRIPTEN__
#include <emscripten.h>
#else
#define EMSCRIPTEN_KEEPALIVE
#endif

#include "ss_runtime.h"
#include "ss_cursor.h"
#include "ss_gdi.h"
#include "ss_input.h"
#include "ss_appview.h"
#include "ss_res.h"
#include "ss_screen.h"

/* the layout app/src/engine/appview.ts reads (app/test/unit/appview.test.ts reads these lines and compares them with its constants) */
_Static_assert(sizeof(ss_av_window) == 208, "AV_WINDOW_BYTES");
_Static_assert(offsetof(ss_av_window, x) == 16 && offsetof(ss_av_window, style) == 32 && offsetof(ss_av_window, cls) == 48 && offsetof(ss_av_window, title) == 80, "window fields");
_Static_assert(offsetof(ss_av_state, seq) == 16 && offsetof(ss_av_state, cursor) == 20 && offsetof(ss_av_state, pointer_x) == 32 && offsetof(ss_av_state, n_windows) == 44 && offsetof(ss_av_state, screen_w) == 48 && offsetof(ss_av_state, screen_h) == 52, "header fields");
_Static_assert(offsetof(ss_av_state, windows) == 68 && offsetof(ss_av_state, cursor_shown) == 60, "AV_HEADER_BYTES");

extern uint64_t ss_gdi_cursor_current(void) __attribute__((weak));
extern int32_t ss_gdi_cursor_display_count(void) __attribute__((weak));
extern int ss_cursor_is_shared_handle(uint64_t h) __attribute__((weak));
extern int ss_gdi_kind(uint64_t h) __attribute__((weak));
extern int ss_cursor_picture(uint64_t h, ss_cursor_pic *out, const char **why) __attribute__((weak));
extern int ss_gdi_cursor_picture(uint64_t h, ss_cursor_pic *out, const char **why) __attribute__((weak));

_Static_assert(sizeof(ss_cursor_pic_state) == 256, "CURSOR_PICTURE_BYTES");
_Static_assert(offsetof(ss_cursor_pic_state, ordinal) == 36 && offsetof(ss_cursor_pic_state, rgba_addr) == 56 && offsetof(ss_cursor_pic_state, raw_addr) == 60 && offsetof(ss_cursor_pic_state, name) == 64 && offsetof(ss_cursor_pic_state, why) == 128, "cursor picture fields");

static void copy_ascii(char *dst, unsigned cap, const char *src)
{
    unsigned k;

    for (k = 0; k + 1u < cap && src[k]; k++) dst[k] = src[k];
    dst[k] = 0;
}

/* Decision 0260 (PROVISIONAL), #1392: the picture of the cursor with the low 32 bits `handle` (ss_appview.h): a cursor made by CreateIconIndirect from its bitmaps (ss_gdi.c), else a
 * cursor loaded from a module (the resource, ss_res.c). Read by the worker for each handle that the osstate names. */
EMSCRIPTEN_KEEPALIVE const ss_cursor_pic_state *ss_cursor_picture_poll(uint32_t handle)
{
    static ss_cursor_pic_state st;
    ss_cursor_pic pic;
    const char *why = "this build has no cursor picture (ss_cursor_picture)";
    int made = ss_gdi_kind && ss_gdi_kind((uint64_t)handle) == SS_GDI_KIND_ICONCUR;
    int ok;

    memset(&st, 0, sizeof st);
    st.magic = SS_CP_MAGIC;
    st.handle = handle;
    if (made) ok = ss_gdi_cursor_picture != NULL && ss_gdi_cursor_picture((uint64_t)handle, &pic, &why);
    else ok = ss_cursor_picture != NULL && ss_cursor_picture((uint64_t)handle, &pic, &why);
    if (ok) {
        st.ok = 1;
        st.width = pic.width;
        st.height = pic.height;
        st.hot_x = pic.hot_x;
        st.hot_y = pic.hot_y;
        st.cursor_id = pic.cursor_id;
        st.named = pic.named;
        st.ordinal = pic.ordinal;
        st.invert = pic.invert;
        st.alpha = pic.alpha;
        st.transparent = pic.transparent;
        st.opaque = pic.opaque;
        st.rgba_addr = (uint32_t)(uintptr_t)pic.rgba;
        st.raw_addr = (uint32_t)(uintptr_t)pic.raw;
        memcpy(st.name, pic.name, sizeof st.name);
    } else {
        copy_ascii(st.why, sizeof st.why, why);
    }
    return &st;
}

EMSCRIPTEN_KEEPALIVE const ss_av_state *ss_av_poll(void)
{
    static ss_av_state st, prev;
    static uint32_t seq;
    uint64_t hs[SS_AV_MAX_WINDOWS], cur, active, focus, capture;
    unsigned n, k, ft = 0, ct = 0;

    memset(&st, 0, sizeof st);
    st.magic = SS_AV_MAGIC;
    st.version = SS_AV_VERSION;
    st.entry_size = (uint32_t)sizeof(ss_av_window);
    st.max_windows = SS_AV_MAX_WINDOWS;
    cur = ss_gdi_cursor_current ? ss_gdi_cursor_current() : 0;
    st.cursor = (uint32_t)cur;
    if (cur) {
        st.cursor_idc = ss_cursor_image_idc_of(cur);
        st.cursor_shared = st.cursor_idc == 0 && ss_cursor_is_shared_handle && ss_cursor_is_shared_handle(cur) ? 1u : 0u;
        st.cursor_made = st.cursor_idc == 0 && st.cursor_shared == 0 && ss_gdi_kind && ss_gdi_kind(cur) == SS_GDI_KIND_ICONCUR ? 1u : 0u;
    }
    st.cursor_shown = !ss_gdi_cursor_display_count || ss_gdi_cursor_display_count() >= 0 ? 1u : 0u;
    ss_win_pointer_get(&st.pointer_x, &st.pointer_y);
    st.pending_events = ss_input_host_pending();
    st.screen_w = ss_screen_w();
    st.screen_h = ss_screen_h();
    active = ss_win_input_active();
    focus = ss_win_input_key_target(&ft);
    capture = ss_win_input_capture_any(&ct);
    n = ss_win_input_toplevels(hs, SS_AV_MAX_WINDOWS);
    for (k = 0; k < n; k++) {
        ss_win_iview v;
        ss_av_window *w = &st.windows[st.n_windows];
        uint32_t owner = 0;

        if (!ss_win_input_view(hs[k], &v)) continue;
        w->lid = v.lid;
        w->hwnd = (uint32_t)hs[k];
        w->flags = (v.visible ? SS_AV_W_VISIBLE : 0u) | (v.enabled ? SS_AV_W_ENABLED : 0u) | ((v.exstyle & 0x8u) ? SS_AV_W_TOPMOST : 0u);
        if (active == hs[k]) w->flags |= SS_AV_W_ACTIVE;
        if (focus) {
            ss_win_iview fv;

            if (ss_win_input_view(focus, &fv) && fv.root == hs[k]) w->flags |= SS_AV_W_FOCUS;
        }
        if (capture) {
            ss_win_iview cv;

            if (ss_win_input_view(capture, &cv) && cv.root == hs[k]) w->flags |= SS_AV_W_CAPTURE;
        }
        w->x = v.ox;
        w->y = v.oy;
        w->width = v.cx;
        w->height = v.cy;
        w->style = v.style;
        w->exstyle = v.exstyle;
        w->thread = v.owner;
        copy_ascii(w->cls, SS_AV_CLASS_BYTES, v.cls);
        ss_win_input_text(hs[k], w->title, SS_AV_TITLE_BYTES, &owner);
        w->owner_lid = owner;
        st.n_windows++;
    }
    if (memcmp(&st, &prev, sizeof st) != 0) {
        prev = st;
        seq++;
    }
    st.seq = seq;
    return &st;
}
