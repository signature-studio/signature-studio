/* Decision 0142 (PROVISIONAL; docs/decisions/0142-window-visible-region.md): the visible region of a window and the diagnostics of the pixel calls that write into it.
 * ss_visrgn.c is pure C over the rectangles of ss_raster.h (ss_rrect: [x0, x1) x [y0, y1)); the window table (ss_win.c) hands it the windows, it never reads the table itself.
 * Every function that other runtime files call is declared weak there, so a test link that leaves this file out behaves as before decision 0142. */
#ifndef SS_VISRGN_H
#define SS_VISRGN_H

#include <stdint.h>
#include <stdio.h>

#include "ss_raster.h"

/* ---- the region: a set of disjoint rectangles (decision 0123: a region is a set of rectangles; nothing else is modelled) ----
 * [x0, x1) x [y0, y1) in the surface coordinates of ss_raster.h. The union of the rectangles is the region; an empty rectangle is never held. A function that can run out of room returns 0 and leaves the region as it was. */
#define SS_VISRGN_MAX 128u
typedef struct {
    uint32_t n;
    ss_rrect r[SS_VISRGN_MAX];
} ss_visrgn;
void ss_visrgn_set_rect(ss_visrgn *v, ss_rrect r);                         /* v = r (empty: n = 0) */
int ss_visrgn_subtract(ss_visrgn *v, ss_rrect s);                          /* v = v minus s */
void ss_visrgn_intersect_rect(ss_visrgn *v, ss_rrect c);                   /* v = v intersect c */
int ss_visrgn_intersect(ss_visrgn *a, const ss_visrgn *b);                 /* a = a intersect b */
ss_rrect ss_visrgn_bounds(const ss_visrgn *v);                             /* the tightest rectangle around v (empty when n = 0) */
int ss_visrgn_contains(const ss_visrgn *v, int64_t x, int64_t y);
int ss_visrgn_equal_rect(const ss_visrgn *v, ss_rrect r);                  /* v is exactly the one rectangle r */

/* The window table's side (ss_win.c): the visible region of the DC of window `hwnd` for the clip flags below, in the surface coordinates of the top-level window. 1 and the region; 0 when the window is not in the
 * table; -1 when the region needs more than SS_VISRGN_MAX rectangles. */
int ss_win_dc_region(uint64_t hwnd, uint32_t clip_flags, ss_visrgn *out);
/* The same, but only the part of the region that lies inside `within` (surface coordinates; NULL: all of it). (A - B) intersect R = (A intersect R) - B, so the answer is the same set as ss_win_dc_region's cut to R; but the children and
 * siblings that do not touch R subtract nothing, so the region needs only the rectangles that lie inside R. A DC made by BeginPaint draws only inside the update rectangle (decision 0240). */
int ss_win_dc_region_within(uint64_t hwnd, uint32_t clip_flags, const ss_rrect *within, ss_visrgn *out);

/* What the clipping of a DC excludes. clip_children: the visible child windows of the window; clip_siblings: the visible sibling windows above it in the z-order; parent_clip: the DC takes the visible region of the
 * PARENT window (the window's own clip_siblings is not used; the parent's clip_children is ignored). */
#define SS_VR_CLIPCHILDREN 1u
#define SS_VR_CLIPSIBLINGS 2u
#define SS_VR_PARENTCLIP   4u
/* The clip flags of a DC: from_getdcex = the DC came from GetDCEx with the flags `dcx` (else GetDC, GetWindowDC or BeginPaint: `dcx` is 0), the class style and the window style. See the decision for each rule and its source. */
uint32_t ss_visrgn_dc_flags(int from_getdcex, uint32_t dcx, uint32_t class_style, uint32_t wstyle);


#endif
