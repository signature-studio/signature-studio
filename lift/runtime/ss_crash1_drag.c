/* Decision 0209 (crash1): shell32's file drag-and-drop family. See ss_crash1_drag.h for the pages. */
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_imports.h"
#include "ss_env.h"
#include "ss_glob.h"
#include "ss_thread.h"
#include "ss_win.h"
#include "ss_input.h"
#include "ss_crash1_drag.h"

#define SS_DROP_MAX 32u
#define SS_DROP_HEADER 20u

static struct { uint64_t h; void (*release)(uint64_t); } ss_drops[SS_DROP_MAX];

int ss_drop_register(uint64_t hdrop, void (*release)(uint64_t))
{
    unsigned i;

    if (hdrop == 0) return 0;
    for (i = 0; i < SS_DROP_MAX; i++)
        if (ss_drops[i].h == hdrop) { ss_drops[i].release = release; return 1; }
    for (i = 0; i < SS_DROP_MAX; i++)
        if (ss_drops[i].h == 0) { ss_drops[i].h = hdrop; ss_drops[i].release = release; return 1; }
    return 0;
}

int ss_drop_is_live(uint64_t hdrop)
{
    unsigned i;

    for (i = 0; i < SS_DROP_MAX; i++)
        if (hdrop != 0 && ss_drops[i].h == hdrop) return 1;
    return 0;
}

/* The DROPFILES block at `hdrop` (read through ss_ld, so the guest address rules of the build apply). */
typedef struct { uint32_t pfiles; int32_t x, y; uint32_t fnc, fwide; } ss_dropfiles;

static void ss_read_dropfiles(uint64_t h, ss_dropfiles *d)
{
    d->pfiles = (uint32_t)ss_ld(h, 4);
    d->x = (int32_t)(uint32_t)ss_ld(h + 4, 4);
    d->y = (int32_t)(uint32_t)ss_ld(h + 8, 4);
    d->fnc = (uint32_t)ss_ld(h + 12, 4);
    d->fwide = (uint32_t)ss_ld(h + 16, 4);
}

/* The unit (or byte) at index k of the file list. */
static uint32_t ss_drop_unit(uint64_t h, const ss_dropfiles *d, uint64_t k)
{
    return d->fwide ? (uint32_t)ss_ld(h + d->pfiles + 2u * k, 2) : (uint32_t)ss_ld(h + d->pfiles + k, 1);
}

/* shell32!DragAcceptFiles: sets or clears WS_EX_ACCEPTFILES on the window; a handle that is not a live window changes nothing. No result, no error. */
void ss_imp_DragAcceptFiles(void)
{
    uint64_t hwnd = R[1];
    uint32_t accept = (uint32_t)R[2] != 0;

    (void)ss_win_set_exstyle_bits(hwnd, SS_WS_EX_ACCEPTFILES, accept ? SS_WS_EX_ACCEPTFILES : 0u);
}

/* The file list of the live handle `h`, as DragQueryFileW (ansi 0) and DragQueryFileA (ansi 1) answer it. iFile 0xFFFFFFFF gives the number of files. Another
 * index gives the length of that file's name (out NULL), or copies the name with its NUL to `out`, at most cch characters. The A form writes one byte a character:
 * a name with a unit above ASCII is not converted here (the code page is not modelled), so it stops. */
static uint32_t ss_drop_query(const char *api, uint64_t h, uint32_t idx, uint64_t out, uint32_t cch, int ansi)
{
    uint64_t k, start = 0, len = 0, count = 0, j;
    unsigned unit = ansi ? 1u : 2u;
    ss_dropfiles d;
    int found = 0;

    if (!ss_drop_is_live(h)) return 0;
    ss_read_dropfiles(h, &d);
    /* walk the double null-terminated list: names are runs up to a NUL; an empty run ends the list */
    for (k = 0;; ) {
        uint64_t b = k;
        uint32_t u;

        while ((u = ss_drop_unit(h, &d, k)) != 0) {
            if (!d.fwide && u >= 0x80u) ss_stop(api, "an ANSI file list with a byte of 0x80 or above: the code page conversion of the list is not done (DROPFILES.fWide is 0)");
            k++;
        }
        if (k == b) break;
        if (count == idx) { start = b; len = k - b; found = 1; }
        count++;
        k++;
    }
    if (idx == 0xFFFFFFFFu) return (uint32_t)count;
    if (!found) return 0;
    if (ansi) {
        for (j = 0; j < len; j++)
            if (ss_drop_unit(h, &d, start + j) >= 0x80u) ss_stop(api, "a file name with a unit above ASCII: the code page conversion of the name is not done");
    }
    if (out == 0) return (uint32_t)len;
    if (cch == 0) return 0;
    {
        uint64_t n = len < (uint64_t)cch - 1u ? len : (uint64_t)cch - 1u;

        for (j = 0; j < n; j++) ss_st(out + unit * j, unit, ss_drop_unit(h, &d, start + j));
        ss_st(out + unit * n, unit, 0);
        return (uint32_t)n;
    }
}

void ss_imp_DragQueryFileW(void)
{
    R[0] = ss_drop_query("DragQueryFileW", R[1], (uint32_t)R[2], R[8], (uint32_t)R[9], 0);
}

void ss_imp_DragQueryFileA(void)
{
    R[0] = ss_drop_query("DragQueryFileA", R[1], (uint32_t)R[2], R[8], (uint32_t)R[9], 1);
}

void ss_imp_DragQueryPoint(void)
{
    uint64_t h = R[1], ppt = R[2];
    ss_dropfiles d;

    if (!ss_drop_is_live(h) || ppt == 0) {
        R[0] = 0;
        return;
    }
    ss_read_dropfiles(h, &d);
    ss_st(ppt, 4, (uint32_t)d.x);
    ss_st(ppt + 4, 4, (uint32_t)d.y);
    R[0] = d.fnc ? 0u : 1u;
}

/* Ends the registration of the live handle `h` and calls its release; a handle that is not live does nothing. */
static void ss_drop_end(uint64_t h)
{
    unsigned i;

    for (i = 0; i < SS_DROP_MAX; i++) {
        if (h != 0 && ss_drops[i].h == h) {
            void (*rel)(uint64_t) = ss_drops[i].release;
            ss_drops[i].h = 0;
            ss_drops[i].release = NULL;
            if (rel) rel(h);
            return;
        }
    }
}

void ss_imp_DragFinish(void)
{
    ss_drop_end(R[1]);
}

/* The release of a DROPFILES block that ss_drop_files_post made: the GMEM_FIXED block of GlobalAlloc. */
static void ss_drop_block_free(uint64_t hdrop)
{
    (void)ss_glob_fixed_release(hdrop);
}

/* The IDropTarget of an OS file drop (ss_wall_ia2.c DoDragDrop makes the same calls for a guest drag). Learn IDropTarget: DragEnter, DragOver and Drop
 * take (grfKeyState, pt, pdwEffect); the effect is a DWORD that the target reads (the allowed effects) and writes (the effect it chooses).
 * The allowed effect is COPY only: the files are copied to the volume, nothing is moved. The key state is 0: the host's buttons are not read for an OS drop. */
#define SS_DROPEFFECT_NONE 0u
#define SS_DROPEFFECT_COPY 1u

extern uint64_t ss_ole_dragdrop_target(uint64_t hwnd) __attribute__((weak));
extern uint64_t ss_ole_hdrop_object_new(uint64_t hdrop, void (*release)(uint64_t)) __attribute__((weak));
extern void ss_ole_hdrop_object_release(uint64_t obj) __attribute__((weak));
extern uint64_t ss_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9) __attribute__((weak));
extern uint64_t ss_call_guest_args(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9,
                                    const uint64_t *extra, unsigned n_extra) __attribute__((weak));

static uint64_t drop_vt_fn(uint64_t obj, unsigned slot)
{
    return ss_ld(ss_ld(obj, 8) + 8u * (uint64_t)slot, 8);
}

/* The window at (x, y) of WindowFromPoint's hit test and its parents, up to the first one with a registered IDropTarget (the walk of ss_wall_ia2.c dd_find_target).
 * 0 when there is none, or when the calls of the target cannot be made. */
static uint64_t drop_find_target(int32_t x, int32_t y)
{
    uint64_t h;
    ss_win_iview v;
    unsigned depth;

    if (!ss_ole_dragdrop_target || !ss_ole_hdrop_object_new || !ss_ole_hdrop_object_release || !ss_call_guest || !ss_call_guest_args) return 0;
    h = ss_win_input_hit(x, y);
    if (h == 0 || !ss_win_input_view(h, &v) || !v.enabled) return 0;
    for (depth = 0; h != 0 && depth < 64u; depth++) {
        uint64_t t = ss_ole_dragdrop_target(h);

        if (t != 0) return t;
        if (!ss_win_input_view(h, &v)) break;
        h = v.parent;
    }
    return 0;
}

/* DragEnter (slot 3) and Drop (slot 6): (this, pDataObj, grfKeyState, pt, pdwEffect); the effect is written in the guest, at a stack slot below R[4]. */
static uint32_t drop_call_with_effect(uint64_t target, unsigned slot, uint64_t data_obj, uint64_t pt64, uint32_t *eff)
{
    uint64_t saved_sp = R[4];
    uint64_t eff_va = (saved_sp - 16u) & ~UINT64_C(15);
    uint64_t extra[1];
    uint32_t hr;

    R[4] = eff_va;
    ss_st(eff_va, 4, *eff);
    extra[0] = eff_va;
    hr = (uint32_t)ss_call_guest_args(drop_vt_fn(target, slot), target, data_obj, 0, pt64, extra, 1u);
    *eff = (uint32_t)ss_ld(eff_va, 4);
    R[4] = saved_sp;
    return hr;
}

/* DragOver (slot 4): (this, grfKeyState, pt, pdwEffect). */
static uint32_t drop_over(uint64_t target, uint64_t pt64, uint32_t *eff)
{
    uint64_t saved_sp = R[4];
    uint64_t eff_va = (saved_sp - 16u) & ~UINT64_C(15);
    uint32_t hr;

    R[4] = eff_va;
    ss_st(eff_va, 4, *eff);
    hr = (uint32_t)ss_call_guest(drop_vt_fn(target, 4u), target, 0, pt64, eff_va);
    *eff = (uint32_t)ss_ld(eff_va, 4);
    R[4] = saved_sp;
    return hr;
}

/* The calls of an OS file drop on `target`: AddRef, DragEnter, DragOver, then Drop (the effect is not none), or DragLeave (it is none); Release.
 * The IDataObject takes ownership of the DROPFILES block `h` on successful creation. */
static int drop_deliver(uint64_t target, int32_t x, int32_t y, uint64_t h)
{
    uint64_t data_obj = ss_ole_hdrop_object_new(h, ss_drop_end);
    uint64_t pt64 = (uint64_t)(uint32_t)x | ((uint64_t)(uint32_t)y << 32);
    uint32_t eff = SS_DROPEFFECT_COPY, hr;

    if (data_obj == 0) return 0;
    (void)ss_call_guest(drop_vt_fn(target, 1u), target, 0, 0, 0);
    hr = drop_call_with_effect(target, 3u, data_obj, pt64, &eff);
    eff = ((int32_t)hr >= 0) ? (eff & SS_DROPEFFECT_COPY) : SS_DROPEFFECT_NONE;
    if (eff != SS_DROPEFFECT_NONE) {
        eff = SS_DROPEFFECT_COPY;
        hr = drop_over(target, pt64, &eff);
        eff = ((int32_t)hr >= 0) ? (eff & SS_DROPEFFECT_COPY) : SS_DROPEFFECT_NONE;
    }
    if (eff != SS_DROPEFFECT_NONE) {
        eff = SS_DROPEFFECT_COPY;
        (void)drop_call_with_effect(target, 6u, data_obj, pt64, &eff);
    } else {
        (void)ss_call_guest(drop_vt_fn(target, 5u), target, 0, 0, 0);
    }
    (void)ss_call_guest(drop_vt_fn(target, 2u), target, 0, 0, 0);
    ss_ole_hdrop_object_release(data_obj);
    return 1;
}

/* Host side (ss_crash1_drag.h). The list is checked first: an empty name must end it and must be the only one.
 * A registered IDropTarget (RegisterDragDrop) of the window under the point, or of a parent of it, gets the drop (drop_deliver) and no WM_DROPFILES;
 * otherwise the window must accept files (WS_EX_ACCEPTFILES) and gets WM_DROPFILES. */
int ss_drop_files_post(int32_t x, int32_t y, const uint16_t *list, uint32_t units)
{
    uint64_t hwnd = 0, h, k, target;
    uint64_t sv[3] = { R[0], R[1], R[2] };
    ss_win_view v;
    int32_t ox = 0, oy = 0;
    int client = 0, accepts = 0;

    if (!list || units < 2u) return 0;
    if (list[0] == 0 && units != 2u) return 0;
    for (k = 0; k + 2u < units; k++)
        if (list[k] == 0 && list[k + 1u] == 0) return 0;
    if (list[units - 2u] != 0 || list[units - 1u] != 0) return 0;
    hwnd = ss_win_window_from_point(x, y);
    client = hwnd != 0 && ss_win_client_origin(hwnd, &ox, &oy);
    accepts = client && ss_win_get(hwnd, &v) && (v.exstyle & SS_WS_EX_ACCEPTFILES) != 0;
    target = drop_find_target(x, y);
    if (!accepts && target == 0) return 0;

    R[1] = 0u;
    R[2] = SS_DROP_HEADER + 2u * (uint64_t)units;
    ss_imp_GlobalAlloc();
    h = R[0];
    R[0] = sv[0];
    R[1] = sv[1];
    R[2] = sv[2];
    if (h == 0) return 0;
    ss_st(h + 0, 4, SS_DROP_HEADER);
    ss_st(h + 4, 4, (uint32_t)(x - ox));
    ss_st(h + 8, 4, (uint32_t)(y - oy));
    ss_st(h + 12, 4, 0);
    ss_st(h + 16, 4, 1);
    for (k = 0; k < units; k++) ss_st(h + SS_DROP_HEADER + 2u * k, 2, list[k]);
    if (!ss_drop_register(h, ss_drop_block_free)) {
        ss_drop_block_free(h);
        return 0;
    }
    if (target != 0 && drop_deliver(target, x, y, h)) return 1;
    if (!accepts || !ss_thread_post || !ss_thread_post(v.owner, hwnd, SS_WM_DROPFILES, h, 0)) {
        ss_drop_end(h);
        return 0;
    }
    return 1;
}
