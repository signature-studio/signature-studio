/* Decision 0136 (PROVISIONAL): comctl32!_TrackMouseEvent (the wall of decision 0128 at WM_MOUSEMOVE). The tracking state and the messages are in ss_input.c; this file reads and writes the TRACKMOUSEEVENT.
 * Learn (commctrl/nf-commctrl-_trackmouseevent): "Posts messages when the mouse pointer leaves a window or hovers over a window for a specified amount of time. This function calls TrackMouseEvent if it exists,
 * otherwise it emulates it"; "If the function succeeds, the return value is nonzero. If the function fails, return value is zero" (winuser TrackMouseEvent: "To get extended error information, call GetLastError").
 * TRACKMOUSEEVENT { DWORD cbSize; DWORD dwFlags; HWND hwndTrack; DWORD dwHoverTime } = 24 bytes on x64 (4 + 4 + 8 + 4 + 4 padding). */
#include <stdint.h>
#include <stdio.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_imports.h"
#include "ss_win.h"
#include "ss_input.h"

#define TME_SIZE 24u
#define TME_VALID (SS_TME_HOVER | SS_TME_LEAVE | SS_TME_NONCLIENT | SS_TME_QUERY | SS_TME_CANCEL)

void ss_imp__TrackMouseEvent(void)
{
    static const char api[] = "_TrackMouseEvent";
    uint64_t p = R[1];
    uint32_t cb, flags, hover;
    uint64_t h;
    ss_input_track_t q;

    if (p == 0) ss_stop(api, "lpEventTrack is NULL: the page gives no behaviour");
    cb = (uint32_t)ss_ld(p, 4);
    flags = (uint32_t)ss_ld(p + 4, 4);
    h = ss_ld(p + 8, 8);
    hover = (uint32_t)ss_ld(p + 16, 4);
    if (ss_win_api_trace_on()) fprintf(stderr, "window-api: _TrackMouseEvent flags=%#x hwnd=%#llx hover=%u\n", flags, (unsigned long long)h, hover);
    /* S-tme-invalid: the pages name no failure value beyond "zero"; a cbSize that is not the structure size and a flag that is not one of the five documented fail with ERROR_INVALID_PARAMETER (87), an
     * hwndTrack that is not a live window with ERROR_INVALID_WINDOW_HANDLE (1400) (the codes are choices). */
    if (cb != TME_SIZE || (flags & ~TME_VALID) != 0) {
        ss_set_last_error(SS_W32_ERR_INVALID_PARAMETER);
        R[0] = 0;
        return;
    }
    if (!ss_input_track(flags, h, hover, &q)) {
        ss_set_last_error(SS_ERROR_INVALID_WINDOW_HANDLE);
        R[0] = 0;
        return;
    }
    if (flags & SS_TME_QUERY) {
        ss_st(p + 4, 4, q.flags);
        ss_st(p + 8, 8, q.hwnd);
        ss_st(p + 16, 4, q.hover_ms);
    }
    R[0] = 1;
}
