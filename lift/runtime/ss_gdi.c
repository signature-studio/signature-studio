/* The virtual GDI object table (docs/decisions/0054-virtual-gdi-objects.md; the pages read are listed there and in
 * docs/investigations/gdi-objects-caller.md). Single guest thread. A slot is {never issued, live, deleted}; a deleted slot is
 * never reused. A case the Microsoft pages leave open, an object kind this table does not hold, and every argument the guest
 * does not use, stops the run through ss_stop (ss_env.h). Nothing here reads the host: no display, no resource file, no
 * clock, no thread other than the id of the calling one. */
#define _GNU_SOURCE
#include <inttypes.h>
#include <malloc.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

#include "ss_runtime.h"
#include "ss_host.h"
#include "ss_imports.h"
#include "ss_env.h"
#include "ss_gdi.h"
#include "ss_gdc.h"
#include "ss_desk.h"
#include "ss_layered.h"
#include "ss_raster.h"
#include "ss_visrgn.h"
#include "ss_win.h"
#include "ss_sysmetrics.h"
#include "ss_callback.h"
#include "ss_spi.h"

int ss_desk_is_scene_mode(void) __attribute__((weak));

static int64_t ss_gdi_owner_tid;

static void ss_gdi_check_thread(const char *api)
{
    int64_t tid = (int64_t)ss_host_tid();

    if (ss_gdi_owner_tid == 0) ss_gdi_owner_tid = tid;
    if (tid != ss_gdi_owner_tid) ss_stop(api, "called from a second thread, not supported");
}

/* Issue #3046: a request this runtime does not answer (a palette colour, an unmodelled style) returns the failure value of its page
 * (fail_value) with ERROR_NOT_SUPPORTED, and prints one "fle-warn:" line for the first such request of each API (ss_warn_once). */
static void gdi_unsupported(const char *api, const char *why, uint64_t fail_value)
{
    ss_warn_once(api, why);
    ss_set_last_error(SS_W32_ERR_NOT_SUPPORTED);
    R[0] = fail_value;
}

/* Issue #3046: an hdc that is NULL, deleted or not a DC of this runtime is an invalid handle: the call returns its failure value (the caller) with ERROR_INVALID_HANDLE. */
static void invalid_dc(const char *api, const char *why)
{
    ss_warn_once(api, why);
    ss_set_last_error(SS_W32_ERR_INVALID_HANDLE);
}

#define ST_NEVER   0u
#define ST_LIVE    1u
#define ST_DELETED 2u

/* Decision 0108: the state of a memory DC (the handles of what is selected into it and the two colours) and of a DIB section (the
 * block of pixels that the guest gets a pointer to, the format and the colour table). Both hang off gdi_obj.ext. */
/* Decision 0126 (PROVISIONAL): the application-defined clipping region of a DC (Learn GetClipRgn: "an application-defined clipping region is a clipping region identified by the SelectClipRgn function") as a
 * set of rectangles in DEVICE units ("The SelectClipRgn function assumes that the coordinates for a region are specified in device units"), the normal form of decision 0123 (at most 64). has = 0: there is none. */
/* Decision 0229 (ref1, PROVISIONAL): the clip and the regions are no longer limited to 64 rectangles (decision 0123 and 0126 had a fixed array of 64 per clip and per region, and 192 cells per combine; the reference project's
 * playlist reaches a CombineRgn(DIFF) of a 52-rectangle region with one rectangle whose result has more than 192 cells). They are heap arrays that grow; the only limit is memory. */
typedef struct { int32_t l, t, r, b; } gdi_crect;
typedef struct {
    int has;
    uint32_t n, cap;
    gdi_crect *r;                           /* cap entries (NULL while cap is 0); the first n are the region */
} gdi_clip;

static void clip_reserve(gdi_clip *c, uint32_t n)
{
    if (n > c->cap) {
        uint32_t nc = c->cap ? c->cap : 4u;
        gdi_crect *p;

        while (nc < n) nc *= 2u;
        p = (gdi_crect *)realloc(c->r, (size_t)nc * sizeof *p);
        if (!p) ss_stop("clip", "out of memory");
        c->r = p;
        c->cap = nc;
    }
}

static void clip_copy(gdi_clip *d, const gdi_clip *s)
{
    clip_reserve(d, s->n);
    if (s->n) memcpy(d->r, s->r, (size_t)s->n * sizeof *d->r);
    d->has = s->has;
    d->n = s->n;
}

static void clip_free(gdi_clip *c)
{
    free(c->r);
    c->r = NULL;
    c->n = c->cap = 0;
    c->has = 0;
}

typedef struct {
    uint64_t bmp, brush, pen, font, pal;    /* decision 0111: one state of the DC stack (SaveDC): the objects selected, the graphic modes ... */
    uint32_t bk_mode, rop2, map_mode, stretch, text, bk;
    int32_t pos[2], worg[2], vorg[2], borg[2];
    gdi_clip clip;                          /* decision 0126: the SaveDC page lists the region among the saved items */
} gdi_dcsave;

typedef struct {
    uint64_t bmp, brush, pen, font, pal;    /* handles of the objects selected into the DC */
    uint64_t placeholder;                   /* the 1-by-1 monochrome bitmap the DC was created with */
    uint32_t text, bk;                      /* COLORREF */
    uint32_t bk_mode, rop2, map_mode, stretch;       /* decision 0111: the graphic modes (ss_gdi.h: the defaults of a new DC) */
    int32_t pos[2], worg[2], vorg[2], borg[2];       /* current position, window origin, viewport origin, brush origin (x, y) */
    gdi_dcsave *stack;                      /* SaveDC: stack[0 .. depth - 1], the state numbers are 1 .. depth */
    uint32_t depth, cap;
    gdi_clip clip;                          /* decision 0126: the application-defined clipping region (device units) */
} gdi_dc;

typedef struct {
    uint8_t *bits;                          /* zero-filled block, stride * |height| bytes; the guest writes it, this runtime never does */
    uint32_t width, bpp, comp, stride, ncolors;
    int32_t height;                         /* as in the header: negative = top-down */
    uint32_t xppm, yppm, clrused, clrimp;   /* decision 0113: biXPelsPerMeter, biYPelsPerMeter, biClrUsed and biClrImportant as the guest passed them (GetObject echoes them) */
    uint32_t masks[3];                      /* BI_BITFIELDS only */
    uint32_t clr[256];                      /* RGBQUAD of the colour table as blue | green << 8 | red << 16 | reserved << 24 (bpp <= 8 only) */
} gdi_dib;

/* Decision 0126 (PROVISIONAL): a device-dependent bitmap keeps pixels. A colour one (CreateCompatibleBitmap of the screen or of a DC with a colour bitmap) is a 32-bit BGRX block (the format of the virtual display,
 * ss_gdc.h BITSPIXEL 32 and PLANES 1: the pages say a DDB has "the color organization of that device context"); a monochrome one (CreateBitmap with 1 plane and 1 bit, and the 1-by-1 bitmap of a new memory DC) a
 * 1-bit block with the colour table black and white (the pages: "a bit value of zero represents a black pixel and a bit value of 1 represents a white pixel"). The block is made when the bitmap is first drawn into
 * or read (S-ddb-lazy: no memory for a bitmap the guest only measures) and starts as zero bytes (S-ddb-init: black; the CreateBitmap page says "the contents of the new bitmap are undefined"). */
typedef struct {
    uint8_t *bits;
    uint32_t stride;
} gdi_ddb;

typedef struct {
    uint8_t state;
    uint8_t kind;
    uint32_t pal[SS_GDI_PALETTE_ENTRIES];  /* palettes only: peRed | peGreen << 8 | peBlue << 16 | peFlags << 24 */
    uint8_t lf[SS_GDI_LOGFONTW_SIZE];      /* created fonts only (decision 0066): the copy of the guest's LOGFONTW */
    uint32_t bm[4];                         /* created bitmaps only (decision 0106): width, height, planes, bit count */
    uint8_t fmt;                            /* bitmaps: SS_GDI_BMP_* (0 = monochrome, the CreateBitmap form); default objects: which one */
    uint8_t flags;                          /* GF_* */
    uint32_t sel;                           /* number of DCs the object is selected into at this moment (decision 0108) */
    uint32_t u[6];                          /* brush: style, COLORREF; icon or cursor: fIcon, xHotspot, yHotspot, width, height of the mask, has colour bitmap */
    void *ext;                              /* memory DC: gdi_dc; DIB section: gdi_dib; device-dependent bitmap: gdi_ddb (decision 0126, made on first use) */
    uint64_t key;                           /* decision 0118: an icon of LoadIconW(hInstance, name) (GF_MODICON): the VA of its RT_GROUP_ICON data, the identity of the group in its image */
} gdi_obj;

#define GF_PLACEHOLDER 1u                   /* the 1-by-1 monochrome bitmap of a memory DC */
#define GF_DELETE_PENDING 8u                /* #1382: a bitmap whose DeleteObject was refused while it was selected into a DC; freed when it is no longer selected (bitmap_pending_free) */
#define GF_OPAQUE_PAL  2u                   /* a halftone palette: the entries are an implementation detail (the page), none are kept */
#define GF_MODICON     4u                   /* decision 0118: a shared icon loaded from a module's RT_GROUP_ICON by LoadIconW(hInstance, name) (kind SS_GDI_KIND_ICON) */

static gdi_obj *objs;
static uint64_t objs_n, objs_cap, objs_live, pal_live, font_live, bmp_live, dc_live, brush_live, pen_live;
static uint64_t cur_cursor;                 /* decision 0111: the handle SetCursor set last (0: none) */
static int32_t show_count;                  /* decision 0111: the display count of ShowCursor (0: Learn's initial count when a mouse is installed) */
static uint64_t dc_default[4];              /* decision 0108: handles of the default brush, pen, font and palette (0 until the first memory DC) */

static gdi_obj *slot_get(const char *api, uint64_t slot)
{
    if (slot >= SS_GDI_REGION_SIZE / 4u - 2u) ss_stop(api, "GDI handle region exhausted");
    if (slot >= objs_cap) {
        uint64_t nc = objs_cap ? objs_cap * 2 : 64;
        gdi_obj *n;

        while (nc <= slot) nc *= 2;
        n = (gdi_obj *)realloc(objs, nc * sizeof *objs);
        if (!n) ss_stop(api, "out of memory");
        objs = n;
        for (uint64_t i = objs_cap; i < nc; i++) memset(&objs[i], 0, sizeof objs[i]);   /* ST_NEVER, SS_GDI_KIND_NONE, no selection */
        objs_cap = nc;
    }
    if (slot >= objs_n) objs_n = slot + 1;
    return &objs[slot];
}

static uint64_t slot_handle(uint64_t slot) { return SS_GDI_HANDLE_BASE + 4u * (slot + 1u); }

/* The slot of a value that this table issued at some time (live or deleted), or -1. */
static int64_t slot_of(uint64_t h)
{
    uint64_t off, i;

    if (h <= SS_GDI_HANDLE_BASE || h >= SS_GDI_HANDLE_BASE + SS_GDI_REGION_SIZE) return -1;
    off = h - SS_GDI_HANDLE_BASE;
    if (off % 4u) return -1;
    i = off / 4u - 1u;
    if (i >= objs_n || objs[i].state == ST_NEVER) return -1;
    return (int64_t)i;
}

static void issue(gdi_obj *o, uint8_t kind)
{
    o->kind = kind;
    o->state = ST_LIVE;
    objs_live++;
}

int ss_gdi_kind(uint64_t h)
{
    int64_t i = slot_of(h);

    return i >= 0 && objs[i].state == ST_LIVE ? objs[i].kind : SS_GDI_KIND_NONE;
}

uint64_t ss_gdi_live_count(void) { return objs_live; }
uint64_t ss_gdi_palette_live_count(void) { return pal_live; }
uint64_t ss_gdi_font_live_count(void) { return font_live; }
uint64_t ss_gdi_bitmap_live_count(void) { return bmp_live; }

int ss_gdi_bitmap_info(uint64_t h, uint32_t out[4])
{
    int64_t s = slot_of(h);

    if (ss_gdi_kind(h) != SS_GDI_KIND_BITMAP) return 0;
    for (uint32_t i = 0; i < 4; i++) out[i] = objs[s].bm[i];
    return 1;
}

int ss_gdi_font_logfont(uint64_t h, uint8_t out[SS_GDI_LOGFONTW_SIZE])
{
    int64_t s = slot_of(h);

    if (ss_gdi_kind(h) != SS_GDI_KIND_FONT) return 0;
    for (uint32_t i = 0; i < SS_GDI_LOGFONTW_SIZE; i++) out[i] = objs[s].lf[i];
    return 1;
}

uint32_t ss_gdi_palette_count(uint64_t h)
{
    int64_t s = slot_of(h);

    return ss_gdi_kind(h) == SS_GDI_KIND_PALETTE && !(objs[s].flags & GF_OPAQUE_PAL) ? SS_GDI_PALETTE_ENTRIES : 0;
}

uint32_t ss_gdi_palette_entry(uint64_t h, uint32_t i)
{
    int64_t s = slot_of(h);

    if (ss_gdi_kind(h) != SS_GDI_KIND_PALETTE || (objs[s].flags & GF_OPAQUE_PAL) || i >= SS_GDI_PALETTE_ENTRIES) return 0;
    return objs[s].pal[i];
}

/* ---- decision 0108 (PROVISIONAL): memory DCs, DIB sections, brushes, selection ---------------------------------------------------------
 * A memory DC is an object of this table (kind SS_GDI_KIND_DC; the CreateCompatibleDC page: "you can also call DeleteObject with the HDC to
 * delete the DC"). It holds the handles of what is selected into it, two colours, and a 1-by-1 monochrome placeholder bitmap (the page: "its
 * display surface is exactly one monochrome pixel wide and one monochrome pixel high"). Every selected object counts the DCs it is selected
 * into (DeleteObject: zero "if the specified handle is ... currently selected into a DC").
 * The pixels: only a DIB section has any, in a block the guest gets a pointer to (CreateDIBSection). A device-dependent bitmap keeps its size and
 * format and no pixels (decision 0106). Every operation that would write or read pixels through a DC stops by name (BitBlt, PatBlt, FillRect,
 * GetDIBits): the bytes GDI writes are not on the pages. */

static gdi_obj *live_obj(uint64_t h)
{
    int64_t i = slot_of(h);

    return i >= 0 && objs[i].state == ST_LIVE ? &objs[i] : NULL;
}

/* Decision 0174 (PROVISIONAL): the slot of a deleted object is reused, after a delay. Before, every created object took a slot for good (224 bytes in objs[] and, from a region's slot up, 1,028 bytes in the region
 * table) and an engine that creates regions while it plays filled the table: about 1.25 KB per object, to SS_GDI_REGION_SIZE / 4 slots and then "GDI handle region exhausted". Learn "GDI Objects": at most 65,536 GDI handles
 * per session and a per-process quota (GDIProcessHandleQuota, 256 to 65,536), a destroyer function "invalidates the object handle", so a Windows process cannot have issued more handles than that and must reuse the
 * entries of deleted objects; the page gives no reuse rule (when a value comes back: choice S-1 of the decision).
 * The handle VALUE format is not changed (SS_GDI_HANDLE_BASE + 4 * (slot + 1)); the slot is reused first-in first-out and only once SS_GDI_REUSE_AFTER deleted slots are waiting, so a stale handle of the last
 * SS_GDI_REUSE_AFTER deleted objects is still told from a live one (DeleteObject 0, the stops on a deleted handle), and a run that deletes fewer objects is identical to the earlier behaviour. */
#define SS_GDI_REUSE_AFTER 32768u
static uint64_t *dead_q;                    /* ring of the slots of deleted objects, oldest first */
static uint64_t dead_head, dead_n, dead_cap;

static void rgn_forget(uint64_t slot);

static void slot_release(uint64_t slot)
{
    rgn_forget(slot);
    if (slot < SS_GDI_FIRST_CREATED_SLOT) return;
    if (dead_n == dead_cap) {
        uint64_t nc = dead_cap ? dead_cap * 2 : 1024, *n;

        n = (uint64_t *)malloc(nc * sizeof *n);
        if (!n) return;                     /* out of memory: the slot is simply not reused */
        for (uint64_t k = 0; k < dead_n; k++) n[k] = dead_q[(dead_head + k) % dead_cap];
        free(dead_q);
        dead_q = n;
        dead_head = 0;
        dead_cap = nc;
    }
    dead_q[(dead_head + dead_n) % dead_cap] = slot;
    dead_n++;
}

static uint64_t new_slot(const char *api)
{
    uint64_t slot;

    if (dead_n > SS_GDI_REUSE_AFTER) {
        slot = dead_q[dead_head];
        dead_head = (dead_head + 1) % dead_cap;
        dead_n--;
        memset(&objs[slot], 0, sizeof objs[slot]);   /* ST_NEVER, SS_GDI_KIND_NONE, no selection: as a slot that was never used */
        return slot;
    }
    slot = objs_n < SS_GDI_FIRST_CREATED_SLOT ? SS_GDI_FIRST_CREATED_SLOT : objs_n;
    slot_get(api, slot);
    return slot;
}

enum { DCK_NONE, DCK_SCREEN, DCK_MEM, DCK_DELETED };

/* What a DC handle is: a DC of GetDC(NULL), a live memory DC (*out set when out is not NULL), a deleted memory DC, or none of these. */
static int dc_class(uint64_t h, gdi_dc **out)
{
    int64_t i;

    if (ss_gdc_is_live(h)) return DCK_SCREEN;
    i = slot_of(h);
    if (i < 0 || objs[i].kind != SS_GDI_KIND_DC) return DCK_NONE;
    if (objs[i].state == ST_DELETED) return DCK_DELETED;
    if (out) *out = (gdi_dc *)objs[i].ext;
    return DCK_MEM;
}

static gdi_dc *need_mem_dc(const char *api, uint64_t h, const char *screen_why);
static gdi_dc *screen_state(const char *api, uint64_t h);
static void default_objects(const char *api);
static void sel_add(uint64_t h);
static void sel_drop(uint64_t h);
static void bitmap_pending_free(gdi_obj *o);

/* #1382: at a stop of CreateDIBSection (the wasm memory is full), the pixel blocks alive, the malloc's use and the guest return address, in one line of the stop. */
void ss_raster_mem(uint64_t *n, uint64_t *bytes);
static void mem_why(char *buf, size_t size)
{
    uint64_t k, live = 0, dib_n = 0, dib_b = 0, pend_n = 0, pend_b = 0, sel_n = 0, sel_b = 0, ddb_n = 0, ddb_b = 0, sur_n = 0, sur_b = 0;
#pragma GCC diagnostic push
#pragma GCC diagnostic ignored "-Wdeprecated-declarations"
    struct mallinfo mi = mallinfo();
#pragma GCC diagnostic pop

    for (k = 0; k < objs_n; k++) {
        gdi_obj *o = &objs[k];
        uint64_t b;

        if (o->state != ST_LIVE) continue;
        live++;
        if (o->kind != SS_GDI_KIND_BITMAP || !o->ext) continue;
        if (o->fmt == SS_GDI_BMP_DIB) {
            gdi_dib *d = (gdi_dib *)o->ext;
            b = (uint64_t)d->stride * (uint64_t)(d->height < 0 ? -(int64_t)d->height : (int64_t)d->height);
            dib_n++;
            dib_b += b;
            if (o->flags & GF_DELETE_PENDING) { pend_n++; pend_b += b; }
            if (o->sel) { sel_n++; sel_b += b; }
        } else {
            gdi_ddb *d = (gdi_ddb *)o->ext;
            ddb_n++;
            ddb_b += (uint64_t)d->stride * o->bm[1];
        }
    }
    ss_raster_mem(&sur_n, &sur_b);
    snprintf(buf, size, "out of memory (guest return address %#llx): live handles %llu; DIB %llu blocks %llu bytes (pending delete %llu/%llu, selected %llu/%llu); DDB %llu blocks %llu bytes; window surfaces %llu blocks %llu bytes; malloc in use %llu bytes, free %llu bytes",
             (unsigned long long)ss_ld(R[4], 8), (unsigned long long)live, (unsigned long long)dib_n, (unsigned long long)dib_b, (unsigned long long)pend_n, (unsigned long long)pend_b,
             (unsigned long long)sel_n, (unsigned long long)sel_b, (unsigned long long)ddb_n, (unsigned long long)ddb_b, (unsigned long long)sur_n, (unsigned long long)sur_b,
             (unsigned long long)mi.uordblks, (unsigned long long)mi.fordblks);
}

static gdi_dc *need_mem_dc(const char *api, uint64_t h, const char *screen_why)
{
    gdi_dc *dc = NULL;

    switch (dc_class(h, &dc)) {
    case DCK_MEM: return dc;
    case DCK_SCREEN: ss_stop(api, screen_why);
    default:
        invalid_dc(api, "hdc is not a live DC of this runtime (NULL, deleted, a number never issued or another kind of handle): ERROR_INVALID_HANDLE (assumption)");
        return NULL;
    }
}

/* Decision 0126: the state of a DC that is drawn on: a memory DC's, or the state of a live window / screen DC (ss_gdi.c keeps one per GetDC handle). */
static gdi_dc *drawn_dc(const char *api, uint64_t h, const char *why)
{
    if (ss_gdc_is_live(h)) return screen_state(api, h);
    return need_mem_dc(api, h, why);
}


/* The four default objects of a memory DC. The pages say that a DC starts with "a set of default objects" ("there is no default bitmap") and do
 * not say which ones (decision 0108, a choice): four hidden objects that every memory DC starts with, so that a guest that saves the previous
 * handle of SelectObject or SelectPalette can select it back. They are created with the first memory DC. */
static void default_objects(const char *api)
{
    uint64_t s[4];

    if (dc_default[0]) return;
    for (uint32_t i = 0; i < 4; i++) s[i] = new_slot(api);
    for (uint32_t i = 0; i < 4; i++) {
        gdi_obj *o = &objs[s[i]];

        o->fmt = (uint8_t)i;
        issue(o, SS_GDI_KIND_DEFAULT);
        dc_default[i] = slot_handle(s[i]);
    }
}

static void sel_drop(uint64_t h)
{
    gdi_obj *o = live_obj(h);

    if (o && o->sel) o->sel--;
}

static void sel_add(uint64_t h)
{
    gdi_obj *o = live_obj(h);

    if (o) o->sel++;
}

static void obj_kill(gdi_obj *o)
{
    o->state = ST_DELETED;
    o->kind = SS_GDI_KIND_NONE;
    objs_live--;
    slot_release((uint64_t)(o - objs));
}

static void dib_release(gdi_obj *o)
{
    gdi_dib *d = (gdi_dib *)o->ext;

    if (d) free(d->bits);
    free(d);
    o->ext = NULL;
}

static void ddb_release(gdi_obj *o)
{
    gdi_ddb *d = (gdi_ddb *)o->ext;

    if (d) free(d->bits);
    free(d);
    o->ext = NULL;
}

/* #1382: a bitmap whose DeleteObject was refused (the page's 0: it is selected into a DC) is freed when the last DC lets go of it. The guest drops the handle at once: the destructor
 * of f_6aff60 calls DeleteObject on the bitmap and only then DeleteDC on the DC that holds it, and zeroes both handles after. A bitmap that Windows keeps alive for good would hold its
 * pixels for the rest of the run (25 MB per theme switch at this size), and the wasm heap has no room for that. The return value of the refused call stays 0. */
static void bitmap_pending_free(gdi_obj *o)
{
    o->flags &= (uint8_t)~GF_DELETE_PENDING;
    bmp_live--;
    if (o->fmt == SS_GDI_BMP_DIB) dib_release(o);
    else ddb_release(o);
    obj_kill(o);
}

/* Deletes the memory DC in objs[i]: the objects selected into it are no longer selected (they are not deleted: the SelectObject page asks the
 * application to select the original objects back and nothing in the pages says that the DC deletes what is selected into it), the placeholder
 * goes with the DC. The slot keeps its kind so that a second DeleteDC is told from a handle that was never a DC. */
static void dc_destroy(int64_t i)
{
    gdi_dc *dc = (gdi_dc *)objs[i].ext;
    gdi_obj *bo = live_obj(dc->bmp);
    int64_t ph;

    sel_drop(dc->bmp);
    if (bo && bo->sel == 0 && (bo->flags & GF_DELETE_PENDING)) bitmap_pending_free(bo);
    sel_drop(dc->brush);
    sel_drop(dc->pen);
    sel_drop(dc->font);
    sel_drop(dc->pal);
    ph = slot_of(dc->placeholder);
    if (ph >= 0 && objs[ph].state == ST_LIVE) {
        ddb_release(&objs[ph]);
        obj_kill(&objs[ph]);
        bmp_live--;
    }
    for (uint32_t k = 0; k < dc->depth; k++) clip_free(&dc->stack[k].clip);
    clip_free(&dc->clip);
    free(dc->stack);
    free(dc);
    objs[i].ext = NULL;
    objs[i].state = ST_DELETED;
    objs_live--;
    dc_live--;
    slot_release((uint64_t)i);
}

uint64_t ss_gdi_dc_live_count(void) { return dc_live; }
uint64_t ss_gdi_brush_live_count(void) { return brush_live; }

/* Issue #2914: 1 for a DC of this runtime that is live (a DC of GetDC or GetWindowDC that is not released, the screen DC of GetDC(NULL) included, or a memory DC not deleted), 0 for any other value. Nothing is stopped. */
int ss_gdi_dc_is_live(uint64_t h)
{
    int k = dc_class(h, NULL);

    return k == DCK_SCREEN || k == DCK_MEM;
}

int ss_gdi_dc_state(uint64_t h, uint64_t sel[5], uint32_t col[2])
{
    gdi_obj *o = live_obj(h);
    gdi_dc *dc;

    if (!o || o->kind != SS_GDI_KIND_DC) return 0;
    dc = (gdi_dc *)o->ext;
    sel[0] = dc->bmp;
    sel[1] = dc->brush;
    sel[2] = dc->pen;
    sel[3] = dc->font;
    sel[4] = dc->pal;
    col[0] = dc->text;
    col[1] = dc->bk;
    return 1;
}

uint64_t ss_gdi_dc_placeholder(uint64_t h)
{
    gdi_obj *o = live_obj(h);

    return o && o->kind == SS_GDI_KIND_DC ? ((gdi_dc *)o->ext)->placeholder : 0;
}

uint64_t ss_gdi_default_object(uint32_t which) { return which < 4 ? dc_default[which] : 0; }

uint32_t ss_gdi_selected_count(uint64_t h)
{
    gdi_obj *o = live_obj(h);

    return o ? o->sel : 0;
}

int ss_gdi_bitmap_format(uint64_t h)
{
    gdi_obj *o = live_obj(h);

    return o && o->kind == SS_GDI_KIND_BITMAP ? (int)o->fmt : -1;
}

/* A live DIB section: 1 and the pointer to its bits in *bits, out = width, |height|, bit count, compression, stride, number of colour table entries. */
int ss_gdi_dib_info(uint64_t h, uint64_t *bits, uint32_t out[6])
{
    gdi_obj *o = live_obj(h);
    gdi_dib *d;

    if (!o || o->kind != SS_GDI_KIND_BITMAP || o->fmt != SS_GDI_BMP_DIB) return 0;
    d = (gdi_dib *)o->ext;
    *bits = (uint64_t)(size_t)d->bits;
    out[0] = d->width;
    out[1] = d->height < 0 ? (uint32_t)(-(int64_t)d->height) : (uint32_t)d->height;
    out[2] = d->bpp;
    out[3] = d->comp;
    out[4] = d->stride;
    out[5] = d->ncolors;
    return 1;
}

uint32_t ss_gdi_dib_color(uint64_t h, uint32_t i)
{
    gdi_obj *o = live_obj(h);
    gdi_dib *d;

    if (!o || o->kind != SS_GDI_KIND_BITMAP || o->fmt != SS_GDI_BMP_DIB) return 0;
    d = (gdi_dib *)o->ext;
    return i < d->ncolors ? d->clr[i] : 0;
}

int ss_gdi_brush_info(uint64_t h, uint32_t out[2])
{
    gdi_obj *o = live_obj(h);

    if (!o || o->kind != SS_GDI_KIND_BRUSH) return 0;
    out[0] = o->u[0];
    out[1] = o->u[1];
    return 1;
}

int ss_gdi_iconcur_info(uint64_t h, uint32_t out[6])
{
    gdi_obj *o = live_obj(h);

    if (!o || o->kind != SS_GDI_KIND_ICONCUR) return 0;
    for (uint32_t i = 0; i < 6; i++) out[i] = o->u[i];
    return 1;
}

/* gdi32!CreatePalette: HPALETTE f(const LOGPALETTE *plpal rcx). Learn (CreatePalette): the return value is a handle to a logical
 * palette, NULL on failure; LOGPALETTE is {WORD palVersion; WORD palNumEntries; PALETTEENTRY palPalEntry[1]} with each entry
 * four bytes {peRed, peGreen, peBlue, peFlags}. The pages say nothing about a NULL pointer, a palVersion, or a count of zero, so
 * only the guest's form is accepted: palVersion 0x300 and 16 entries; anything else stops. The entries are copied (the guest's
 * buffer is its stack). Every call returns a new handle; the last error is left alone. */
void ss_imp_CreatePalette(void)
{
    static const char api[] = "CreatePalette";
    uint64_t p = R[1], slot;
    uint32_t ver, n, e[SS_GDI_PALETTE_ENTRIES];
    gdi_obj *o;

    ss_gdi_check_thread(api);
    if (p == 0) {
        ss_warn_once(api, "plpal is NULL: the page does not define it: NULL (the failure value of the return, no error code given)");
        R[0] = 0;
        return;
    }
    ver = (uint32_t)ss_ld(p, 2);
    n = (uint32_t)ss_ld(p + 2u, 2);
    if (ver != SS_GDI_PALETTE_VERSION) {
        ss_warn_once(api, "palVersion is not 0x300 (the only value the guest passes; the page gives none): NULL (the failure value of the return, no error code given)");
        R[0] = 0;
        return;
    }
    if (n != SS_GDI_PALETTE_ENTRIES) {
        ss_warn_once(api, "palNumEntries is not 16 (the only count the guest passes): NULL (the failure value of the return, no error code given)");
        R[0] = 0;
        return;
    }
    for (uint32_t i = 0; i < n; i++) e[i] = (uint32_t)ss_ld(p + 4u + 4u * i, 4);
    slot = objs_n < SS_GDI_FIRST_CREATED_SLOT ? SS_GDI_FIRST_CREATED_SLOT : objs_n;
    o = slot_get(api, slot);
    for (uint32_t i = 0; i < n; i++) o->pal[i] = e[i];
    issue(o, SS_GDI_KIND_PALETTE);
    pal_live++;
    R[0] = slot_handle(slot);
}

/* gdi32!CreateFontIndirectW: HFONT f(const LOGFONTW *lplf rcx) (decision 0066). Learn (CreateFontIndirectW): "creates a logical font
 * that has the specified characteristics"; the return value is a handle to a logical font, NULL on failure; "When you no longer
 * need the font, call the DeleteObject function". The page gives no GetLastError for the failure and says nothing about a NULL
 * lplf or about field values it would reject, so NULL returns NULL with a warning (ss_warn_once) and every other content is accepted as is (the font mapper
 * runs when a font is selected, which this runtime does not do). The 92 bytes are copied (the guest's buffer is its stack). Every
 * call returns a new handle; the last error is left alone. */
void ss_imp_CreateFontIndirectW(void)
{
    static const char api[] = "CreateFontIndirectW";
    uint64_t p = R[1], slot;
    uint32_t w[SS_GDI_LOGFONTW_SIZE / 4];
    gdi_obj *o;

    ss_gdi_check_thread(api);
    if (p == 0) {
        ss_warn_once(api, "lplf is NULL: the page does not define this call: NULL (the failure value of the return, no error code given)");
        R[0] = 0;
        return;
    }
    for (uint32_t i = 0; i < SS_GDI_LOGFONTW_SIZE / 4; i++) w[i] = (uint32_t)ss_ld(p + 4u * i, 4);
    slot = objs_n < SS_GDI_FIRST_CREATED_SLOT ? SS_GDI_FIRST_CREATED_SLOT : objs_n;
    o = slot_get(api, slot);
    for (uint32_t i = 0; i < SS_GDI_LOGFONTW_SIZE / 4; i++) {
        o->lf[4 * i] = (uint8_t)w[i];
        o->lf[4 * i + 1] = (uint8_t)(w[i] >> 8);
        o->lf[4 * i + 2] = (uint8_t)(w[i] >> 16);
        o->lf[4 * i + 3] = (uint8_t)(w[i] >> 24);
    }
    issue(o, SS_GDI_KIND_FONT);
    font_live++;
    R[0] = slot_handle(slot);
}

/* gdi32!CreateBitmap: HBITMAP f(int nWidth ecx, int nHeight edx, UINT nPlanes r8d, UINT nBitCount r9d, const VOID *lpBits [rsp+0x28])
 * (decision 0106, PROVISIONAL). Learn (CreateBitmap): "creates a bitmap with the specified width, height, and color format (color planes and
 * bits-per-pixel)"; lpBits "If this parameter is NULL, then the contents of the new bitmap are undefined"; the expected buffer is
 * cj = (((nWidth * nPlanes * nBitCount + 15) >> 4) << 1) * nHeight; the return value is a handle to a bitmap, NULL on failure; the one error
 * the page names is ERROR_INVALID_BITMAP ("The calculated size of the bitmap is less than zero"); "If an application sets the nWidth or nHeight
 * parameters to zero, CreateBitmap returns the handle to a 1-by-1 pixel, monochrome bitmap"; "When you no longer need the bitmap, call the
 * DeleteObject function". Answered: the guest's form (a cursor mask: nPlanes 1, nBitCount 1, lpBits NULL) with a nWidth and nHeight that are not
 * negative and whose cj is below 2^31; a zero nWidth or nHeight gives the 1-by-1 monochrome bitmap the page names (the guest's first call passes 0
 * and 0: decision 0106). The table keeps width, height, planes and bit count and no pixels (undefined contents cannot be read back, and a function
 * that would read them, such as SelectObject with BitBlt or GetBitmapBits, is not answered). Every other form stops by name: a negative size,
 * another format, a non-NULL lpBits. Each call returns a new handle; the last error is left alone. Only the low DWORD of rcx, rdx, r8 and r9 is an argument (int, int, UINT, UINT). */
/* Decision 0132 (PROVISIONAL), wall 18: CreateBitmap's lpBits (after bitmap_bits below). */
static void ddb_init_bits(const char *api, gdi_obj *o, uint64_t bits);

void ss_imp_CreateBitmap(void)
{
    static const char api[] = "CreateBitmap";
    int32_t w = (int32_t)(uint32_t)R[1], h = (int32_t)(uint32_t)R[2];
    uint32_t planes = (uint32_t)R[8], bpp = (uint32_t)R[9];
    uint64_t bits = ss_arg(5), slot, cj;
    gdi_obj *o;
    int zero_dim = 0;

    ss_gdi_check_thread(api);
    if (w < 0 || h < 0) ss_stop(api, "nWidth or nHeight is negative: the page does not define it (its ERROR_INVALID_BITMAP is for a calculated size below zero, not implemented)");
    if (planes != 1 || bpp != 1) ss_stop(api, "nPlanes and nBitCount are not 1 and 1: only the monochrome mask of the guest's cursor is answered");
    cj = (((uint64_t)(uint32_t)w * planes * bpp + 15u) >> 4 << 1) * (uint64_t)(uint32_t)h;
    if (cj >= UINT64_C(0x80000000)) ss_stop(api, "the calculated size of the bitmap is 2 GiB or more: the page's ERROR_INVALID_BITMAP rule is not implemented");
    if (w == 0 || h == 0) {
        w = h = 1;   /* the page: a zero width or height gives "the handle to a 1-by-1 pixel, monochrome bitmap" */
        zero_dim = 1;
    }
    slot = objs_n < SS_GDI_FIRST_CREATED_SLOT ? SS_GDI_FIRST_CREATED_SLOT : objs_n;
    o = slot_get(api, slot);
    o->bm[0] = (uint32_t)w;
    o->bm[1] = (uint32_t)h;
    o->bm[2] = planes;
    o->bm[3] = bpp;
    issue(o, SS_GDI_KIND_BITMAP);
    bmp_live++;
    R[0] = slot_handle(slot);
    if (bits != 0 && !zero_dim) ddb_init_bits(api, o, bits);
}

/* GetObjectW on a bitmap (decision 0108, PROVISIONAL; decision 0106 stopped on every bitmap). Learn (GetObjectW): a bitmap gives a BITMAP; "a bitmap
 * created by calling CreateDIBSection" gives "DIBSECTION, if cbBuffer is set to sizeof(DIBSECTION), or BITMAP, if cbBuffer is set to sizeof(BITMAP)", and
 * "the bmBits member ... will contain a pointer to the bitmap's bit values"; "if hgdiobj is a handle to a bitmap created by any other means, GetObject returns
 * only the width, height, and color format information"; the return value is "the number of bytes stored into the buffer"; "The address of lpvObject must be
 * on a 4-byte boundary; otherwise, GetObject fails" (zero). Learn (BITMAP): bmType "must be zero", bmWidthBytes "must be divisible by 2". Answered: a
 * device-dependent bitmap with c >= sizeof(BITMAP) = 32 (32 bytes are stored, 32 is returned: bmWidthBytes is the CreateBitmap page's ((w * planes * bpp + 15) >> 4)
 * << 1, bmBits is 0 because the page gives no bit pointer for it: a choice), and a DIB section with c == 32 (bmWidthBytes is the stride of the BITMAPINFOHEADER page,
 * bmBits the pointer the guest got). pv NULL answers the byte count the same call would store (32, or 104 for a DIB section with c == 104), and stores nothing:
 * the page's "if lpvObject is NULL, the return value is the number of bytes required" (Learn GetObject). Stops: c below 32, a DIB section with
 * c >= sizeof(DIBSECTION) = 104 (biSizeImage, biClrUsed, biClrImportant, dsBitfields and dsOffset are not on the pages), a DIB section with another c.
 * Nothing is stored before a stop. A pv that is not 4-byte aligned returns 0.
 * Decision 0113 wall 5 (PROVISIONAL; PM decision 2 of 0108 kept this a stop "until reached", and the guest's Delphi CopyBitmap reached it with c = 104): a DIB
 * section with c == 104 stores the 104 bytes of a DIBSECTION and returns 104 (c above 104 and the other values still stop). dsBm is the BITMAP above. What the pages
 * give: dsBmih is "information about the color format of the DIB" (BITMAPINFOHEADER: biSize 40, biPlanes 1); dshSection is NULL because hSection was NULL (CreateDIBSection and
 * DIBSECTION pages); dsOffset "has no meaning" then; dsBitfields is "only valid when the BitCount member ... has a value greater than 8" and the three masks of a BI_BITFIELDS
 * DIB are the ones the guest passed (BITMAPINFOHEADER: "three DWORD color masks (red, green, and blue)"). What no page gives is what GetObject stores, so these are choices
 * without a source: dsBmih is the header the guest passed (biHeight with its sign, biCompression, biXPelsPerMeter, biYPelsPerMeter, biClrUsed, biClrImportant as given) with
 * biSizeImage = |biHeight| * stride (the BITMAPINFOHEADER page's formula; CreateDIBSection here accepts only 0 or that value); dsBitfields of a BI_RGB DIB of 16 bits is
 * RGB 555 (the BITMAPINFOHEADER page: "always RGB 555"; the masks 0x7C00, 0x03E0, 0x001F are the 5-5-5 layout, red first) and of 32 bits is 0x00FF0000, 0x0000FF00, 0x000000FF
 * (no page gives them: the 8-8-8 layout, a choice); 8 bits and less: zeros; a BI_RGB DIB of 24 bits stops (no page gives masks for it);
 * dsOffset, dshSection and the 8 padding bytes of the structure are 0. */
static void get_bitmap(const char *api, const gdi_obj *o, uint32_t c, uint64_t pv)
{
    uint32_t w = o->bm[0], h = o->bm[1], planes = o->bm[2], bpp = o->bm[3], wb;
    uint64_t bits = 0;
    char why[200];

    if (c < SS_GDI_BITMAP_SIZE) {
        snprintf(why, sizeof why, "handle is a bitmap: c is 0x%x, below sizeof(BITMAP) = 0x20: the page does not say what is stored for a smaller c", (unsigned)c);
        ss_stop(api, why);
    }
    if (o->fmt == SS_GDI_BMP_DIB) {
        const gdi_dib *d = (const gdi_dib *)o->ext;

        if (c > SS_GDI_DIBSECTION_SIZE)
            ss_stop(api, "handle is a DIB section and c is above sizeof(DIBSECTION) = 0x68: the page names sizeof(BITMAP) and sizeof(DIBSECTION) only");
        if (c == SS_GDI_DIBSECTION_SIZE) {
            uint32_t mk[3] = { d->masks[0], d->masks[1], d->masks[2] };

            if (d->comp == SS_GDI_BI_RGB && d->bpp == 24)
                ss_stop(api, "handle is a 24-bit BI_RGB DIB section and c asks for a DIBSECTION: no page gives dsBitfields for it (decision 0113)");
            if (d->comp == SS_GDI_BI_RGB && d->bpp == 16) { mk[0] = 0x7C00u; mk[1] = 0x03E0u; mk[2] = 0x001Fu; }
            if (d->comp == SS_GDI_BI_RGB && d->bpp == 32) { mk[0] = 0x00FF0000u; mk[1] = 0x0000FF00u; mk[2] = 0x000000FFu; }
            if (pv == 0) {
                R[0] = SS_GDI_DIBSECTION_SIZE;
                return;
            }
            if (pv & 3u) {
                R[0] = 0;
                return;
            }
            ss_st(pv, 4, 0);
            ss_st(pv + 4u, 4, d->width);
            ss_st(pv + 8u, 4, o->bm[1]);
            ss_st(pv + 12u, 4, d->stride);
            ss_st(pv + 16u, 2, 1);
            ss_st(pv + 18u, 2, d->bpp);
            ss_st(pv + 20u, 4, 0);
            ss_st(pv + 24u, 8, (uint64_t)(size_t)d->bits);
            ss_st(pv + 32u, 4, SS_GDI_BMIH_SIZE);
            ss_st(pv + 36u, 4, d->width);
            ss_st(pv + 40u, 4, (uint32_t)d->height);
            ss_st(pv + 44u, 2, 1);
            ss_st(pv + 46u, 2, d->bpp);
            ss_st(pv + 48u, 4, d->comp);
            ss_st(pv + 52u, 4, (uint64_t)d->stride * (uint64_t)o->bm[1]);
            ss_st(pv + 56u, 4, d->xppm);
            ss_st(pv + 60u, 4, d->yppm);
            ss_st(pv + 64u, 4, d->clrused);
            ss_st(pv + 68u, 4, d->clrimp);
            ss_st(pv + 72u, 4, mk[0]);
            ss_st(pv + 76u, 4, mk[1]);
            ss_st(pv + 80u, 4, mk[2]);
            ss_st(pv + 84u, 4, 0);
            ss_st(pv + 88u, 8, 0);
            ss_st(pv + 96u, 4, 0);
            ss_st(pv + 100u, 4, 0);
            R[0] = SS_GDI_DIBSECTION_SIZE;
            return;
        }
        if (c != SS_GDI_BITMAP_SIZE) {
            snprintf(why, sizeof why, "handle is a DIB section and c is 0x%x, neither sizeof(BITMAP) = 0x20 nor sizeof(DIBSECTION) = 0x68: the page names those two", (unsigned)c);
            ss_stop(api, why);
        }
        wb = d->stride;
        bits = (uint64_t)(size_t)d->bits;
    } else {
        wb = (uint32_t)((((uint64_t)w * planes * bpp + 15u) >> 4) << 1);
    }
    if (pv == 0) {
        /* Learn (GetObject): with lpvObject NULL the return value is the number of bytes the call would store (BITMAP, 32) */
        R[0] = SS_GDI_BITMAP_SIZE;
        return;
    }
    if (pv & 3u) {
        R[0] = 0;
        return;
    }
    ss_st(pv, 4, 0);
    ss_st(pv + 4u, 4, w);
    ss_st(pv + 8u, 4, h);
    ss_st(pv + 12u, 4, wb);
    ss_st(pv + 16u, 2, planes);
    ss_st(pv + 18u, 2, bpp);
    ss_st(pv + 20u, 4, 0);
    ss_st(pv + 24u, 8, bits);
    R[0] = SS_GDI_BITMAP_SIZE;
}

/* The LOGFONTW of the system font (decision 0066), as GetObjectW has always answered it and as the text calls read it (decision 0236):
 * lfHeight -12 at the 96 DPI of 100% (SS_SPI_FONT_HEIGHT_96, not SS_SPI_FONT_HEIGHT: the page's ratio does not change this answer), lfWeight 400,
 * lfFaceName "Segoe UI", every other field 0. SystemParametersInfoW answers its own 92 bytes (ss_spi.c build_font: lfCharSet 1, lfQuality 5, and
 * the height of the page's ratio); the two are not merged, since that would change an answer GetObjectW already gives. */
static void system_logfont(uint8_t lf[SS_GDI_LOGFONTW_SIZE])
{
    static const char face[] = SS_SPI_FONT_FACE;
    int32_t ht = SS_SPI_FONT_HEIGHT_96;
    uint32_t wt = SS_SPI_FONT_WEIGHT, k;

    memset(lf, 0, SS_GDI_LOGFONTW_SIZE);
    memcpy(lf + 0, &ht, 4);
    memcpy(lf + 16, &wt, 4);
    for (k = 0; k < sizeof face - 1u && SS_GDI_LF_FACENAME + 2u * k + 1u < SS_GDI_LOGFONTW_SIZE; k++)
        lf[SS_GDI_LF_FACENAME + 2u * k] = (uint8_t)face[k];
}

/* gdi32!GetObjectW: int f(HANDLE h rcx, int c edx, LPVOID pv r8) (decision 0068). Learn (GetObjectW): "If hgdiobj is a handle to a
 * font, the LOGFONT that is returned is the LOGFONT used to create the font"; with a valid pv the return value is "the number of
 * bytes stored into the buffer", with pv NULL "the number of bytes required", zero on failure. Answered: a live created font
 * (CreateFontIndirectW), c == 0x5c (sizeof(LOGFONTW), the guest's call at 0x5c0c0f) and pv not NULL: the 92 bytes of the copy are
 * stored at pv and 92 is returned. Only the low DWORD of rdx is c (an int). The last error and every register but rax are left
 * alone. Everything else stops, and nothing is stored before a stop: a handle this table never issued or deleted, the stock brushes
 * and pens (a stock font answers system_logfont, decision 0236), a palette, an icon, a c that is not 0x5c (the page does not say what is stored for a
 * smaller or a larger c), a NULL pv (the page gives the byte count for it, the guest never asks). The page does not say which of
 * these fail, so none returns zero. */
void ss_imp_GetObjectW(void)
{
    static const char api[] = "GetObjectW";
    uint64_t h = R[1], pv = R[8];
    uint32_t c = (uint32_t)R[2];
    int64_t s;
    gdi_obj *o;

    ss_gdi_check_thread(api);
    s = slot_of(h);
    if (s < 0) {
        R[0] = 0;
        return;
    }
    o = &objs[s];
    if (o->state == ST_DELETED) {
        R[0] = 0;
        return;
    }
    switch (o->kind) {
    case SS_GDI_KIND_FONT: break;
    case SS_GDI_KIND_STOCK_FONT: {
        uint8_t lf[SS_GDI_LOGFONTW_SIZE];
        uint32_t n = c < SS_GDI_LOGFONTW_SIZE ? c : SS_GDI_LOGFONTW_SIZE;
        uint32_t k;
        if (pv == 0) { R[0] = SS_GDI_LOGFONTW_SIZE; return; }
        system_logfont(lf);
        for (k = 0; k < n; k++) ss_st(pv + k, 1, lf[k]);
        R[0] = n;
        return;
    }
    case SS_GDI_KIND_PALETTE:
        if (pv == 0) { R[0] = 2; return; }
        if (c < 2) { R[0] = 0; return; }
        ss_st(pv, 2, SS_GDI_PALETTE_ENTRIES);
        R[0] = 2;
        return;
    case SS_GDI_KIND_BITMAP: get_bitmap(api, o, c, pv); return;
    default:
        ss_warn(api, 0);
        R[0] = 0;
        return;
    }
    if (pv == 0) {
        R[0] = SS_GDI_LOGFONTW_SIZE;
        return;
    }
    {
        uint32_t n = c < SS_GDI_LOGFONTW_SIZE ? c : SS_GDI_LOGFONTW_SIZE;
        for (uint32_t i = 0; i < n; i++) ss_st(pv + i, 1, o->lf[i]);
        R[0] = n;
    }
}

void ss_imp_DeleteObject(void)
{
    static const char api[] = "DeleteObject";
    uint64_t h = R[1];
    int64_t i;
    gdi_obj *o;

    ss_gdi_check_thread(api);
    if (h == 0) {
        R[0] = 0;
        return;
    }
    i = slot_of(h);
    if (i < 0) {
        R[0] = 0;
        return;
    }
    o = &objs[i];
    if (o->state == ST_DELETED) {
        R[0] = 0;
        return;
    }
    if (o->kind == SS_GDI_KIND_DC) {
        dc_destroy(i);
        R[0] = 1;
        return;
    }
    if (o->kind == SS_GDI_KIND_STOCK_FONT || o->kind == SS_GDI_KIND_STOCK_BRUSH || o->kind == SS_GDI_KIND_STOCK_PEN ||
        o->kind == SS_GDI_KIND_DEFAULT || (o->kind == SS_GDI_KIND_BITMAP && (o->flags & GF_PLACEHOLDER))) {
        /* MSDN: deleting a stock/default object is harmless (no-op). */
        R[0] = 1;
        return;
    }
    if (o->kind != SS_GDI_KIND_PALETTE && o->kind != SS_GDI_KIND_FONT && o->kind != SS_GDI_KIND_BITMAP && o->kind != SS_GDI_KIND_BRUSH && o->kind != SS_GDI_KIND_PEN && o->kind != SS_GDI_KIND_REGION) {
        R[0] = 0;
        return;
    }
    if (o->sel) {
        if (o->kind == SS_GDI_KIND_BITMAP) o->flags |= GF_DELETE_PENDING;
        R[0] = 0;
        return;
    }
    if (o->kind == SS_GDI_KIND_PALETTE) pal_live--;
    else if (o->kind == SS_GDI_KIND_BITMAP) {
        bmp_live--;
        if (o->fmt == SS_GDI_BMP_DIB) dib_release(o);
        else ddb_release(o);
    } else if (o->kind == SS_GDI_KIND_BRUSH) brush_live--;
    else if (o->kind == SS_GDI_KIND_PEN) pen_live--;
    else font_live--;
    o->state = ST_DELETED;
    o->kind = SS_GDI_KIND_NONE;
    objs_live--;
    slot_release((uint64_t)i);
    R[0] = 1;
}

/* gdi32!GetStockObject: HGDIOBJ f(int i ecx). Learn (GetStockObject): the return value is a handle to the requested logical
 * object, NULL on failure. Answered: NULL_BRUSH 5, BLACK_PEN 7, SYSTEM_FONT 13 (the guest's call sites; the numbers are
 * unofficial, ss_gdi.h) and, decision 0126, the other stock brushes (WHITE 0, LTGRAY 1, GRAY 2, DKGRAY 3, BLACK 4) and pens (WHITE 6, NULL 8): the SDK's numbers, UNOFFICIAL. A stock object has one handle for every call (choice). Every other index stops: the pages say nothing
 * about an index outside the list (the NULL return is for "fails", and no index is documented to fail). Only the low DWORD of
 * rcx is the index (an int). */
void ss_imp_GetStockObject(void)
{
    static const char api[] = "GetStockObject";
    uint32_t idx = (uint32_t)R[1];
    uint8_t kind;
    gdi_obj *o;
    char why[160];

    ss_gdi_check_thread(api);
    switch (idx) {
    case 0: case 1: case 2: case 3: case 4:
    case SS_GDI_STOCK_NULL_BRUSH: kind = SS_GDI_KIND_STOCK_BRUSH; break;
    case 6: case SS_GDI_STOCK_BLACK_PEN: case 8: kind = SS_GDI_KIND_STOCK_PEN; break;
    case SS_GDI_STOCK_SYSTEM_FONT: kind = SS_GDI_KIND_STOCK_FONT; break;
    default:
        snprintf(why, sizeof why, "index %u is not answered (answered: the brushes 0 to 5, the pens 6 to 8 and the system font 13)", (unsigned)idx);
        ss_stop(api, why);
    }
    o = slot_get(api, idx);
    if (o->state == ST_NEVER) {
        issue(o, kind);
        o->fmt = (uint8_t)idx;      /* decision 0126: the index says which stock brush or pen it is (the colour of a drawing call) */
    }
    R[0] = slot_handle(idx);
}

/* user32!LoadIconW: HICON f(HINSTANCE hInstance rcx, LPCWSTR lpIconName rdx). Learn (LoadIconW): with hInstance NULL, lpIconName
 * is the IDI_ identifier of a predefined system icon; the return value is a handle to the icon, NULL on failure; "LoadIcon loads
 * the icon resource only if it has not been loaded; otherwise, it retrieves a handle to the existing resource" (one handle for
 * every call). Learn (About Icons): IDI_APPLICATION is MAKEINTRESOURCE(32512). Only that one is answered. A non-NULL hInstance
 * needs the resources of a module, another identifier needs another icon: both stop. The whole 64 bits of rdx are compared (a
 * value that is not 32512 as a pointer is a name, not an identifier). The last error is left alone.
 * Decision 0069 (provisional): hInstance NULL and lpIconName a string (not IS_INTRESOURCE: a bit above the low 16 is set) that is
 * exactly L"MAINICON" (read through ss_ld, at most SS_GDI_ICON_NAME_MAX_UNITS units) returns NULL; Learn gives NULL for a
 * failure and does not say what this form returns. Any other string, or a string without a NUL in the first 16 units, stops. */
/* Decision 0118 wall 8 (PROVISIONAL; decision 0069 stopped on it): LoadIconW(hInstance, name) with hInstance the lifted DLL or a real module loads an icon from that image's
 * RT_GROUP_ICON of that name (integer id or string; ss_icon_group_pick in the resource file, a weak reference like the ones above: a build without it keeps the old stop).
 * Learn (LoadIconW): "If hInstance is non-NULL, lpIconName specifies the icon resource either by name or ordinal"; "LoadIcon loads the icon resource only if it has not been
 * loaded; otherwise, it retrieves a handle to the existing resource" (the same group of the same image gives the same handle); "searches the icon resource for the icon most
 * appropriate for the current display"; "can only load an icon whose size conforms to the SM_CXICON and SM_CYICON system metric values" (32 x 32, ss_sysmetrics.h); the display
 * depth is SS_GDC_BITSPIXEL (ss_gdc.h). The handle is a shared icon (kind SS_GDI_KIND_ICON, flag GF_MODICON): it keeps the group's identity, the size and depth of the chosen
 * entry and the hot spot GetIconInfo reports; no pixels. A name the module has no group for stops (the page names no error code for a failed load, and none is made up).
 * The handle values are the table's (decision 0054: one region, 4 * (slot + 1)). */
extern int ss_icon_group_pick(const char *api, uint64_t base, uint64_t name, uint32_t cx, uint32_t cy, uint32_t depth, uint64_t out[5]) __attribute__((weak));

static void load_icon_of_module(const char *api)
{
    uint64_t out[5], slot, i;
    gdi_obj *o;
    uint32_t w, h, d;

    if (ss_icon_group_pick == NULL) ss_stop(api, "hInstance is not NULL: icon resources of a module are not implemented (only IDI_APPLICATION is)");
    if (!ss_icon_group_pick(api, R[1], R[2], SS_SM_CXICON, SS_SM_CYICON, SS_GDC_BITSPIXEL, out))
        ss_stop(api, "the module has no RT_GROUP_ICON of that name: the page names no error code for a failed load (decision 0118)");
    for (i = 0; i < objs_n; i++)
        if (objs[i].state == ST_LIVE && objs[i].kind == SS_GDI_KIND_ICON && (objs[i].flags & GF_MODICON) && objs[i].key == out[0]) {
            R[0] = slot_handle(i);
            return;
        }
    w = (uint32_t)out[1];
    h = (uint32_t)out[2];
    d = (uint32_t)out[3];
    slot = new_slot(api);
    o = &objs[slot];
    o->flags = GF_MODICON;
    o->key = out[0];
    o->u[0] = 1;                            /* fIcon */
    o->u[1] = w / 2u;                       /* the page: the hot spot of an icon "is always in the center of the icon" (a reading: pixel (w / 2, h / 2)) */
    o->u[2] = h / 2u;
    o->u[3] = w;
    o->u[4] = d > 1u ? h : 2u * h;          /* ICONINFO: a colour icon's mask is the size of the icon; a monochrome icon's mask is twice the height and hbmColor is NULL */
    o->u[5] = d > 1u;
    issue(o, SS_GDI_KIND_ICON);
    R[0] = slot_handle(slot);
}

void ss_imp_LoadIconW(void)
{
    static const char api[] = "LoadIconW";
    static const char mainicon[] = "MAINICON";
    gdi_obj *o;

    ss_gdi_check_thread(api);
    if (R[1] != 0) {
        load_icon_of_module(api);
        return;
    }
    if ((R[2] >> 16) != 0) {
        uint64_t p = R[2];
        unsigned n = 0;
        int same = 1;

        for (;;) {
            uint16_t c;

            if (n >= SS_GDI_ICON_NAME_MAX_UNITS) ss_stop(api, "lpIconName is a string longer than 16 UTF-16 units: not answered");
            c = (uint16_t)ss_ld(p + 2u * n, 2);
            if (c == 0) break;
            if (n < sizeof mainicon - 1 && c != (uint16_t)(uint8_t)mainicon[n]) same = 0;
            n++;
        }
        if (n != sizeof mainicon - 1) same = 0;
        if (!same) ss_stop(api, "lpIconName is a string other than L\"MAINICON\": not answered");
        R[0] = 0;
        return;
    }
    if (R[2] != SS_GDI_IDI_APPLICATION) ss_stop(api, "lpIconName is not IDI_APPLICATION (MAKEINTRESOURCE(32512)): not answered");
    o = slot_get(api, SS_GDI_ICON_SLOT);
    if (o->state == ST_NEVER) issue(o, SS_GDI_KIND_ICON);
    R[0] = slot_handle(SS_GDI_ICON_SLOT);
}

/* ---- Font resources (Issue #2991, OTT.vst3): gdi32!AddFontResourceExW and RemoveFontResourceExW (PROVISIONAL) ----
 * Learn (AddFontResourceExW): "adds the font resource from the specified file to the system font table"; fl "FR_PRIVATE" (0x10): the font is loaded
 * only for the calling process; "FR_NOT_ENUM" (0x20): the font is not enumerated by the EnumFontFamilies functions; pdv is reserved. "If the function
 * succeeds, the return value specifies the number of fonts added. If the function fails, the return value is zero. To get extended error information,
 * call GetLastError." Learn (RemoveFontResourceExW): "removes the fonts in the specified file from the system font table"; nonzero on success.
 * Answered: the file is read through the virtual volume (ss_vfs_path_read); its bytes are not kept. The count is the number of fonts in the file: 1
 * for a TrueType (0x00010000, 'true') or OpenType ('OTTO') font, numFonts of a TrueType collection ('ttcf'). A missing file gives zero with
 * ERROR_FILE_NOT_FOUND (CHOICE: the page names no code for the failure). Each add keeps one entry (the name and fl). RemoveFontResourceExW removes the
 * first entry with the same name (case folded, as everywhere in this runtime) and the same fl, and returns TRUE; with no entry it returns FALSE and
 * leaves the last error alone (CHOICE: the page names no code). The family name in the file is not read: a text lookup answers by lfFaceName alone
 * (text_row_for). A face with no substitute row stops by name (its metrics are not modelled), and a face whose name matches a substitute row is drawn
 * with that row. EnumFontFamiliesExW stops while a registered font without FR_NOT_ENUM is present (the family would be missing from its answer).
 * Stops: lpszFilename NULL, fl with a bit other than FR_PRIVATE and FR_NOT_ENUM, pdv not NULL, a name of 1023 or more units, no virtual volume, a
 * file that is not a TrueType, OpenType or collection font, a collection with numFonts 0, out of memory. */
extern int ss_vfs_path_read(const uint16_t *wpath, uint64_t off, void *dst, size_t len, uint64_t *size) __attribute__((weak));

#define SS_GDI_FR_PRIVATE            0x10u
#define SS_GDI_FR_NOT_ENUM           0x20u
#define SS_GDI_FONT_NAME_MAX         1024u
#define SS_GDI_ERROR_FILE_NOT_FOUND_ 2u

typedef struct {
    uint16_t *name;
    uint32_t fl;
} gdi_font_res;

static gdi_font_res *font_res;
static size_t font_res_n, font_res_cap;

/* A font request the page does not define returns 0 with ERROR_INVALID_PARAMETER (assumption; Issue #3046) and one warning line. */
static int font_res_bad(const char *api, const char *why)
{
    ss_warn_once(api, why);
    ss_set_last_error(SS_W32_ERR_INVALID_PARAMETER);
    R[0] = 0;
    return 0;
}

/* The guest's NUL-terminated UTF-16 file name into w, after the checks of the arguments. Returns 0 (the call has failed and R[0] is set) for a NULL name,
 * an fl bit other than FR_PRIVATE and FR_NOT_ENUM, or a non-zero pdv. */
static int font_res_args(const char *api, uint64_t name, uint32_t fl, uint64_t pdv, uint16_t w[SS_GDI_FONT_NAME_MAX])
{
    size_t n = 0;

    if (name == 0) return font_res_bad(api, "lpszFilename is NULL: 0, ERROR_INVALID_PARAMETER (assumption)");
    if ((fl & ~(SS_GDI_FR_PRIVATE | SS_GDI_FR_NOT_ENUM)) != 0) return font_res_bad(api, "fl has a bit other than FR_PRIVATE and FR_NOT_ENUM: 0, ERROR_INVALID_PARAMETER (assumption)");
    if (pdv != 0) return font_res_bad(api, "pdv is not NULL (reserved): 0, ERROR_INVALID_PARAMETER (assumption)");
    for (;;) {
        if (n == SS_GDI_FONT_NAME_MAX - 1) ss_stop(api, "lpszFilename is 1023 units or longer: not modelled");
        w[n] = (uint16_t)ss_ld(name + 2u * n, 2);
        if (w[n] == 0) return 1;
        n++;
    }
}

static int font_res_same(const uint16_t *a, const uint16_t *b)
{
    for (; *a && *b; a++, b++) {
        if (ss_w_fold(*a) != ss_w_fold(*b)) return 0;
    }
    return *a == *b;
}

static int font_res_enumerable(void)
{
    for (size_t i = 0; i < font_res_n; i++) {
        if ((font_res[i].fl & SS_GDI_FR_NOT_ENUM) == 0) return 1;
    }
    return 0;
}

/* The number of fonts in the file at w: 1 for a TrueType or OpenType font, numFonts for a TrueType collection. Other content stops. */
static uint32_t font_res_fonts(const char *api, const uint16_t *w)
{
    uint8_t h[12];
    uint64_t size = 0;
    uint32_t tag;

    if (!ss_vfs_path_read(w, 0, h, sizeof h, &size) || size < sizeof h) ss_stop(api, "the file is shorter than a font header: not modelled");
    tag = (uint32_t)h[0] << 24 | (uint32_t)h[1] << 16 | (uint32_t)h[2] << 8 | h[3];
    if (tag == 0x00010000u || tag == 0x74727565u || tag == 0x4F54544Fu) return 1;
    if (tag == 0x74746366u) {
        uint32_t n = (uint32_t)h[8] << 24 | (uint32_t)h[9] << 16 | (uint32_t)h[10] << 8 | h[11];

        if (n == 0) ss_stop(api, "a TrueType collection with numFonts 0: not modelled");
        return n;
    }
    ss_stop(api, "the file is not a TrueType, OpenType or collection font: not modelled");
    return 0;
}

static void font_res_push(const char *api, const uint16_t *w, uint32_t fl)
{
    size_t len = 0;
    uint16_t *name;
    gdi_font_res *t;

    while (w[len]) len++;
    name = malloc((len + 1) * sizeof *name);
    if (name == NULL) ss_stop(api, "out of memory for the name of a font resource");
    memcpy(name, w, (len + 1) * sizeof *name);
    if (font_res_n == font_res_cap) {
        size_t cap = font_res_cap ? 2 * font_res_cap : 4;

        t = realloc(font_res, cap * sizeof *t);
        if (t == NULL) {
            free(name);
            ss_stop(api, "out of memory for the font resource table");
        }
        font_res = t;
        font_res_cap = cap;
    }
    font_res[font_res_n].name = name;
    font_res[font_res_n].fl = fl;
    font_res_n++;
}

void ss_imp_AddFontResourceExW(void)
{
    static const char api[] = "AddFontResourceExW";
    uint16_t w[SS_GDI_FONT_NAME_MAX];
    uint32_t fl = (uint32_t)R[2];
    uint64_t size = 0;

    ss_gdi_check_thread(api);
    if (!font_res_args(api, R[1], fl, R[8], w)) return;
    if (ss_vfs_path_read == NULL) ss_stop(api, "no virtual file system is linked: the font file cannot be read");
    if (!ss_vfs_path_read(w, 0, NULL, 0, &size)) {
        ss_set_last_error(SS_GDI_ERROR_FILE_NOT_FOUND_);
        R[0] = 0;
        return;
    }
    R[0] = font_res_fonts(api, w);
    font_res_push(api, w, fl);
}

void ss_imp_RemoveFontResourceExW(void)
{
    static const char api[] = "RemoveFontResourceExW";
    uint16_t w[SS_GDI_FONT_NAME_MAX];
    uint32_t fl = (uint32_t)R[2];
    size_t i;

    ss_gdi_check_thread(api);
    if (!font_res_args(api, R[1], fl, R[8], w)) return;
    for (i = 0; i < font_res_n; i++) {
        if (font_res[i].fl == fl && font_res_same(font_res[i].name, w)) break;
    }
    if (i == font_res_n) {
        R[0] = 0;
        return;
    }
    free(font_res[i].name);
    memmove(&font_res[i], &font_res[i + 1], (font_res_n - i - 1) * sizeof *font_res);
    font_res_n--;
    R[0] = 1;
}

/* gdi32!EnumFontFamiliesExW (decision 0098, PROVISIONAL). Learn (EnumFontFamiliesExW): "enumerates all uniquely-named fonts in the system that match
 * the font characteristics specified by the LOGFONT structure"; lfCharSet "If set to DEFAULT_CHARSET, the function enumerates all uniquely-named fonts
 * in all character sets"; lfFaceName "If set to an empty string, the function enumerates one font in each available typeface name. If set to a valid
 * typeface name, the function enumerates all fonts with the specified name"; lfPitchAndFamily "Must be set to zero"; dwFlags "is not used and must
 * be zero"; "The return value is the last value returned by the callback function." Learn (EnumFontFamExProc): "The return value must be a nonzero
 * value to continue enumeration; to stop enumeration, it must return zero." Learn (ENUMLOGFONTEXW): { LOGFONTW elfLogFont; WCHAR elfFullName[64];
 * WCHAR elfStyle[32]; WCHAR elfScript[32] }.
 * The only font of this environment is the system font of decision 0066 (the face "Segoe UI", weight 400). The call for all families, or for that
 * family by name (ASCII case folding, as everywhere in this runtime), calls the callback once with: elfLogFont lfWeight 400 and lfFaceName the face,
 * elfFullName the face, FontType TRUETYPE_FONTTYPE; elfStyle, elfScript, lfCharSet and the other members are undecided and written as 0 (the guest's
 * callback reads lfFaceName only). The NEWTEXTMETRICEXW is all 0. One call, so the enumeration cannot be stopped early.
 * The device context must be one that GetDC(NULL) handed out and that is not released (decision 0053). The last error is left alone.
 * Stops: hdc not a live virtual DC, lpLogfont or lpProc NULL, dwFlags not 0, lfPitchAndFamily not 0, lfCharSet other than DEFAULT_CHARSET, a face
 * name other than the empty string and the face. */
extern uint64_t ss_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9) __attribute__((weak));

void ss_imp_EnumFontFamiliesExW(void)
{
    static const char api[] = "EnumFontFamiliesExW";
    static const char face[] = SS_SPI_FONT_FACE;
    uint64_t hdc = R[1], lf = R[2], proc = R[8], param = R[9];
    uint64_t sp = R[4];
    uint64_t elfe, ntme, cb;
    uint32_t flags = (uint32_t)ss_arg(5);
    unsigned i, n;
    int match = 1;

    ss_gdi_check_thread(api);
    if (font_res_enumerable()) ss_stop(api, "a font added by AddFontResourceExW (without FR_NOT_ENUM) is not enumerated here: its family is not modelled");
    if (!ss_gdc_is_live(hdc) || lf == 0 || proc == 0) {
        R[0] = 0;
        return;
    }
    (void)flags;
    n = (unsigned)sizeof face - 1u;
    if ((uint16_t)ss_ld(lf + SS_GDI_LF_FACENAME, 2) != 0) {
        for (i = 0; i <= n && match; i++) {
            uint16_t c = (uint16_t)ss_ld(lf + SS_GDI_LF_FACENAME + 2u * i, 2);

            if (i < n) match = ss_w_fold(c) == ss_w_fold((uint16_t)(uint8_t)face[i]);
            else match = c == 0;
        }
    }
    if (!match) {
        /* MSDN: no font matched the requested typeface name; return 1 without calling callback. */
        R[0] = 1;
        return;
    }
    if (ss_call_guest == NULL) ss_stop(api, "the guest callback mechanism is not linked");

    elfe = (sp - 0x200) & ~UINT64_C(15);
    ntme = elfe + 0x160;
    for (i = 0; i < SS_GDI_ENUMLOGFONTEXW_SIZE; i += 4) ss_st(elfe + i, 4, 0);
    for (i = 0; i < SS_GDI_NEWTEXTMETRICEXW_SIZE; i += 4) ss_st(ntme + i, 4, 0);
    ss_st(elfe + SS_GDI_LF_WEIGHT, 4, SS_SPI_FONT_WEIGHT);
    for (i = 0; i < n; i++) {
        ss_st(elfe + SS_GDI_LF_FACENAME + 2u * i, 2, (uint8_t)face[i]);
        ss_st(elfe + SS_GDI_ELF_FULLNAME + 2u * i, 2, (uint8_t)face[i]);
    }
    R[4] = elfe;
    cb = ss_call_guest(proc, elfe, ntme, SS_GDI_TRUETYPE_FONTTYPE, param);
    R[4] = sp;
    R[0] = (uint32_t)cb;
}

/* ---- decision 0108 (PROVISIONAL): the memory DC, DIB section, brush and selection answers (the model is described above, before CreatePalette) ---- */

/* gdi32!CreateCompatibleDC: HDC f(HDC hdc rcx). Learn (CreateCompatibleDC): "creates a memory device context (DC) compatible with the specified device"; "If this handle is
 * NULL, the function creates a memory DC compatible with the application's current screen"; "When the memory DC is created, its display surface is exactly one monochrome
 * pixel wide and one monochrome pixel high"; "all attributes are set to normal default values"; the return value is the handle to a memory DC, NULL on failure. Answered:
 * hdc NULL or a DC that GetDC(NULL) handed out (this environment has one virtual display, decision 0053): a new memory DC with its own placeholder bitmap selected, the four
 * default objects (ss_gdi.h; the pages do not say which objects a new DC holds), text colour black and background colour white (choices: no page gives the initial colours).
 * Every call returns a new handle, never reused. A memory DC as hdc, a deleted DC and every other value stop: the page defines the failure value and no case that fails. */
void ss_imp_CreateCompatibleDC(void)
{
    static const char api[] = "CreateCompatibleDC";
    uint64_t h = R[1], s_dc, s_bm;
    gdi_dc *dc;
    gdi_obj *o, *p;

    ss_gdi_check_thread(api);
    if (h != 0) {
        switch (dc_class(h, NULL)) {
        case DCK_SCREEN: break;
        case DCK_MEM: ss_stop(api, "hdc is a memory DC: a DC compatible with a memory DC (the format of the bitmap selected into it) is not modelled, only NULL and a DC of GetDC(NULL) are");
        default:
            invalid_dc(api, "hdc is not a live DC of this runtime (a number never issued, deleted or another kind of handle): NULL, ERROR_INVALID_HANDLE (assumption)");
            R[0] = 0;
            return;
        }
    }
    default_objects(api);
    s_dc = new_slot(api);
    s_bm = new_slot(api);
    dc = (gdi_dc *)calloc(1, sizeof *dc);
    if (!dc) ss_stop(api, "out of memory");
    o = &objs[s_dc];
    p = &objs[s_bm];
    p->bm[0] = p->bm[1] = p->bm[2] = p->bm[3] = 1;
    p->fmt = SS_GDI_BMP_MONO;
    p->flags = GF_PLACEHOLDER;
    p->sel = 1;
    issue(p, SS_GDI_KIND_BITMAP);
    bmp_live++;
    dc->bmp = dc->placeholder = slot_handle(s_bm);
    dc->brush = dc_default[SS_GDI_DEFAULT_BRUSH];
    dc->pen = dc_default[SS_GDI_DEFAULT_PEN];
    dc->font = dc_default[SS_GDI_DEFAULT_FONT];
    dc->pal = dc_default[SS_GDI_DEFAULT_PALETTE];
    sel_add(dc->brush);
    sel_add(dc->pen);
    sel_add(dc->font);
    sel_add(dc->pal);
    dc->text = SS_GDI_DC_TEXT_COLOR;
    dc->bk = SS_GDI_DC_BK_COLOR;
    dc->bk_mode = SS_GDI_OPAQUE;           /* decision 0111: the Display Device Context Defaults page; position and origins are (0, 0) from calloc */
    dc->rop2 = SS_GDI_R2_COPYPEN;
    dc->map_mode = SS_GDI_MM_TEXT;
    dc->stretch = SS_GDI_BLACKONWHITE;
    o->ext = dc;
    issue(o, SS_GDI_KIND_DC);
    dc_live++;
    R[0] = slot_handle(s_dc);
}

/* gdi32!DeleteDC: BOOL f(HDC hdc rcx). Learn (DeleteDC): "deletes the specified device context (DC)"; nonzero on success, zero on failure; "An application must not delete a
 * DC whose handle was obtained by calling the GetDC function. Instead, it must call the ReleaseDC function". Answered: a live memory DC is deleted (what is selected into it
 * is not deleted, only unselected; the placeholder goes with the DC) and the result is 1; NULL and a memory DC that is already deleted are not valid handles: 0. A DC of
 * GetDC(NULL) stops (the page says not to, and not what happens); every other value stops. */
void ss_imp_DeleteDC(void)
{
    static const char api[] = "DeleteDC";
    uint64_t h = R[1];

    ss_gdi_check_thread(api);
    if (h == 0) {
        R[0] = 0;
        return;
    }
    switch (dc_class(h, NULL)) {
    case DCK_MEM: break;
    case DCK_DELETED: R[0] = 0; return;
    case DCK_SCREEN: ss_stop(api, "hdc is a DC of GetDC(NULL): the page says an application must not delete one (ReleaseDC is the call) and not what the call returns if it does");
    default:
        ss_warn_once(api, "hdc is not a DC of this runtime (a number never issued or another kind of handle): 0, ERROR_INVALID_HANDLE (assumption)");
        ss_set_last_error(SS_W32_ERR_INVALID_HANDLE);
        R[0] = 0;
        return;
    }
    dc_destroy(slot_of(h));
    R[0] = 1;
}

/* gdi32!SelectObject: HGDIOBJ f(HDC hdc rcx, HGDIOBJ h rdx). Learn (SelectObject): "selects an object into the specified device context (DC). The new object replaces the
 * previous object of the same type"; the objects are a bitmap, a brush, a font, a pen or a region; "Bitmaps can only be selected into memory DC's. A single bitmap cannot be
 * selected into more than one DC at the same time"; "If the selected object is not a region and the function succeeds, the return value is a handle to the object being
 * replaced"; "If an error occurs and the selected object is not a region, the return value is NULL". Answered: a bitmap (also a DIB section), a brush (stock, default or made by
 * CreateBrushIndirect), a pen (stock or default) or a font (stock, default or made by CreateFontIndirectW) into a memory DC: the object is selected, the previous object of that
 * type is returned (the first call of a new DC returns the placeholder or the default object). A bitmap that is selected into another DC: NULL. A bitmap into a DC of
 * GetDC(NULL): NULL (the page lists memory DCs). Stops: any other object into a DC of GetDC(NULL) (its state is not modelled), a palette (SelectPalette is the call; the page's
 * list has none), a DC, an icon, a handle that was never issued or is deleted (the page names NULL for "an error" and not which handles are errors). A NULL hdc or h is NULL
 * (the page's error value, no code named: ss_warn_once, assumption). The last error is left alone. */
void ss_imp_SelectObject(void)
{
    static const char api[] = "SelectObject";
    uint64_t hdc = R[1], h = R[2], prev, *at;
    gdi_dc *dc = NULL;
    gdi_obj *o;
    int64_t i;

    ss_gdi_check_thread(api);
    if (hdc == 0 || h == 0) {
        ss_warn_once(api, "hdc or h is NULL: the page names NULL for an error and no code: NULL (assumption)");
        R[0] = 0;
        return;
    }
    i = slot_of(h);
    if (i < 0) ss_stop(api, "h was not issued by this runtime's GDI table (NULL, a DC, a cursor or a number never issued): the page names NULL for an error and not which handles are errors");
    o = &objs[i];
    if (o->state == ST_DELETED) ss_stop(api, "h was deleted by DeleteObject: the page does not say what the call returns for it");
    switch (dc_class(hdc, &dc)) {
    case DCK_MEM: break;
    case DCK_SCREEN:
        if (o->kind == SS_GDI_KIND_BITMAP) {
            R[0] = 0;
            return;
        }
        dc = screen_state(api, hdc);      /* decision 0126: a window or screen DC holds a brush, a pen and a font: the objects are selected into the state of this GetDC handle */
        break;
    default:
        invalid_dc(api, "hdc is not a live DC of this runtime (NULL, deleted, a number never issued or another kind of handle): NULL, ERROR_INVALID_HANDLE (assumption)");
        R[0] = 0;
        return;
    }
    switch (o->kind) {
    case SS_GDI_KIND_BITMAP:
        if (o->sel && dc->bmp != h) {
            R[0] = 0;
            return;
        }
        at = &dc->bmp;
        break;
    case SS_GDI_KIND_STOCK_BRUSH:
    case SS_GDI_KIND_BRUSH: at = &dc->brush; break;
    case SS_GDI_KIND_STOCK_PEN:
    case SS_GDI_KIND_PEN: at = &dc->pen; break;
    case SS_GDI_KIND_FONT:
    case SS_GDI_KIND_STOCK_FONT: at = &dc->font; break;
    case SS_GDI_KIND_DEFAULT:
        if (o->fmt == SS_GDI_DEFAULT_BRUSH) at = &dc->brush;
        else if (o->fmt == SS_GDI_DEFAULT_PEN) at = &dc->pen;
        else if (o->fmt == SS_GDI_DEFAULT_FONT) at = &dc->font;
        else ss_stop(api, "h is a palette: the page's list of objects has none, SelectPalette is the call");
        break;
    case SS_GDI_KIND_PALETTE: ss_stop(api, "h is a palette: the page's list of objects has none, SelectPalette is the call");
    case SS_GDI_KIND_DC: ss_stop(api, "h is a DC: the page's list of objects has none");
    case SS_GDI_KIND_ICON:
    case SS_GDI_KIND_ICONCUR: ss_stop(api, "h is an icon or a cursor: the page's list of objects has none");
    default: ss_stop(api, "h is of a kind this table does not describe");
    }
    prev = *at;
    if (prev != h) {
        sel_drop(prev);
        sel_add(h);
        *at = h;
    }
    R[0] = prev;
}

/* gdi32!SelectPalette: HPALETTE f(HDC hdc rcx, HPALETTE hPal rdx, BOOL bForceBkgd r8). Learn (SelectPalette): "selects the specified logical palette into a device context";
 * "If the function succeeds, the return value is a handle to the device context's previous logical palette. If the function fails, the return value is NULL"; "If the hdc
 * parameter is a memory device context, this parameter [bForceBkgd] is ignored"; a palette can be selected into more than one DC "only if device contexts are compatible"
 * (all the DCs of this environment are). Answered: a live palette (CreatePalette, CreateHalftonePalette, or the default palette of a memory DC) into a memory DC: the previous
 * palette is returned (the default palette on the first call). Stops: a DC of GetDC(NULL) (its palette is not modelled). A hPal that is not a live palette of this table (a number never
 * issued, deleted, or another kind of object) is NULL with ERROR_INVALID_HANDLE and ss_warn_once (Issue #3046).
 * Decision 0113 wall 7 (PROVISIONAL; decision 0108 stopped on it): hPal NULL on a memory DC returns NULL, the page's failure value, and changes nothing. The page does not say
 * what a NULL hPal does ("a handle to the logical palette to be selected"; it names NULL only as the failure value, and a successful call returns the previous palette, which
 * is never NULL here): a choice without a source. The guest (ILTools' Delphi TBitmap draw, after StretchDIBits) restores a saved palette that is 0 and ignores the result.
 * The last error is left alone (the page names none). */
void ss_imp_SelectPalette(void)
{
    static const char api[] = "SelectPalette";
    uint64_t h = R[2], prev;
    gdi_dc *dc;
    gdi_obj *o;

    ss_gdi_check_thread(api);
    dc = drawn_dc(api, R[1], "hdc is a DC of GetDC(NULL): its logical palette is not modelled (only memory DCs are)");
    if (!dc) {
        R[0] = 0;
        return;
    }
    if (h == 0) {
        R[0] = 0;
        return;
    }
    o = live_obj(h);
    if (!o || (o->kind != SS_GDI_KIND_PALETTE && !(o->kind == SS_GDI_KIND_DEFAULT && o->fmt == SS_GDI_DEFAULT_PALETTE))) {
        ss_warn_once(api, "hPal is not a live palette of this runtime (NULL, a number never issued, deleted, or another kind of object): NULL, ERROR_INVALID_HANDLE (assumption)");
        ss_set_last_error(SS_W32_ERR_INVALID_HANDLE);
        R[0] = 0;
        return;
    }
    prev = dc->pal;
    if (prev != h) {
        sel_drop(prev);
        sel_add(h);
        dc->pal = h;
    }
    R[0] = prev;
}

/* gdi32!CreateCompatibleBitmap: HBITMAP f(HDC hdc rcx, int cx edx, int cy r8d). Learn (CreateCompatibleBitmap): "The color format of the bitmap ... matches the color format of
 * the device identified by the hdc parameter"; for a memory DC "the format of the bitmap returned ... differs": "When a memory device context is created, it initially has a 1-by-1
 * monochrome bitmap selected into it. If this memory device context is used in CreateCompatibleBitmap, the bitmap that is created is a monochrome bitmap"; "If an application sets
 * the nWidth or nHeight parameters to zero, CreateCompatibleBitmap returns the handle to a 1-by-1 pixel, monochrome bitmap"; "If a DIB section ... is selected into the device
 * context identified by the hdc parameter, CreateCompatibleBitmap creates a DIB section"; the return value is a handle to the compatible bitmap, NULL on failure. Answered: hdc a DC of
 * GetDC(NULL): a colour bitmap of the virtual display (ss_gdc.h: 32 bits, 1 plane); hdc a memory DC with a monochrome or a colour bitmap selected: a bitmap of the same format; a zero
 * cx or cy: the 1-by-1 monochrome bitmap. The table keeps size and format and no pixels (decision 0106). Stops: a DIB section selected into hdc, a negative size, a size of 2 GiB
 * or more (no page rule). hdc NULL or not a live DC: NULL, ERROR_INVALID_HANDLE and ss_warn_once (Issue #3046). */
void ss_imp_CreateCompatibleBitmap(void)
{
    static const char api[] = "CreateCompatibleBitmap";
    int32_t cx = (int32_t)(uint32_t)R[2], cy = (int32_t)(uint32_t)R[8];
    uint64_t slot, bytes;
    uint32_t bpp;
    uint8_t fmt;
    gdi_dc *dc = NULL;
    gdi_obj *o;

    ss_gdi_check_thread(api);
    switch (dc_class(R[1], &dc)) {
    case DCK_SCREEN: fmt = SS_GDI_BMP_COLOR; break;
    case DCK_MEM: {
        gdi_obj *b = live_obj(dc->bmp);

        if (!b) ss_stop(api, "the bitmap selected into hdc is gone");
        if (b->fmt == SS_GDI_BMP_DIB) ss_stop(api, "a DIB section is selected into hdc: the page says the result is then a DIB section, which CreateCompatibleBitmap does not make here (decision 0108)");
        fmt = b->fmt;
        break;
    }
    default:
        invalid_dc(api, "hdc is not a live DC of this runtime (NULL, deleted, a number never issued or another kind of handle): NULL, ERROR_INVALID_HANDLE (assumption)");
        R[0] = 0;
        return;
    }
    if (cx < 0 || cy < 0) ss_stop(api, "cx or cy is negative: the page does not define it");
    if (cx == 0 || cy == 0) {
        cx = cy = 1;
        fmt = SS_GDI_BMP_MONO;
    }
    bpp = fmt == SS_GDI_BMP_COLOR ? SS_GDC_BITSPIXEL : 1;
    bytes = ((((uint64_t)(uint32_t)cx * bpp + 15u) >> 4) << 1) * (uint64_t)(uint32_t)cy;
    if (bytes >= UINT64_C(0x80000000)) ss_stop(api, "the size of the bitmap is 2 GiB or more: the page gives no rule for it");
    slot = new_slot(api);
    o = &objs[slot];
    o->bm[0] = (uint32_t)cx;
    o->bm[1] = (uint32_t)cy;
    o->bm[2] = SS_GDC_PLANES;
    o->bm[3] = bpp;
    o->fmt = fmt;
    issue(o, SS_GDI_KIND_BITMAP);
    bmp_live++;
    R[0] = slot_handle(slot);
}

static int std_masks(uint32_t bpp, const uint32_t m[3])
{
    if (bpp == 16) return (m[0] == 0x7C00u && m[1] == 0x03E0u && m[2] == 0x001Fu) || (m[0] == 0xF800u && m[1] == 0x07E0u && m[2] == 0x001Fu);
    return bpp == 32 && m[0] == 0x00FF0000u && m[1] == 0x0000FF00u && m[2] == 0x000000FFu;
}

/* gdi32!CreateDIBSection: HBITMAP f(HDC hdc rcx, const BITMAPINFO *pbmi rdx, UINT usage r8d, VOID **ppvBits r9, HANDLE hSection [rsp+0x28], DWORD offset [rsp+0x30]).
 * Learn (CreateDIBSection): "creates a DIB that applications can write to directly. The function gives you a pointer to the location of the bitmap bit values"; "If hSection is NULL,
 * the system allocates memory for the DIB"; the return value is a handle to the new DIB with *ppvBits pointing to the bit values, NULL with *ppvBits NULL on failure (ERROR_INVALID_PARAMETER
 * for "one or more of the input parameters is invalid"); "The system closes the handle to that memory when you later delete the DIB by calling DeleteObject". Learn (BITMAPINFOHEADER):
 * stride = ((((biWidth * biBitCount) + 31) & ~31) >> 3), biSizeImage = abs(biHeight) * stride, "can be set to 0 for uncompressed RGB bitmaps"; a positive biHeight is bottom-up and a
 * negative one top-down; "If biCompression equals BI_RGB and the bitmap uses 8 bpp or less, the bitmap has a color table immediately following the BITMAPINFOHEADER ... biClrUsed ... If
 * biClrUsed is zero, the array contains the maximum number of colors for the given bitdepth; that is, 2^biBitCount colors"; BI_BITFIELDS is "Valid for 16-bpp and 32-bpp bitmaps" and three
 * DWORD masks follow the header; "For 16-bpp bitmaps, if biCompression equals BI_RGB, the format is always RGB 555".
 * Answered: hdc not read (the page uses it only for DIB_PAL_COLORS, so any value is accepted), usage DIB_RGB_COLORS, hSection NULL, ppvBits not NULL, a BITMAPINFOHEADER of 40 bytes with biPlanes 1, biWidth above 0,
 * biHeight not 0, biBitCount 1, 4, 8, 16, 24 or 32, biCompression BI_RGB (or BI_BITFIELDS for 16 and 32 bits with the masks of RGB 555, RGB 565 or the 8-8-8 layout), biSizeImage 0 or the
 * computed size, and a block of stride * |biHeight| bytes below 2 GiB. The block is calloc'd (ZERO-FILLED: a choice, no page gives the initial bytes), its address is stored at *ppvBits, the
 * colour table of 8 bpp and less is copied from pbmi. Every other case the pages leave open (a NULL argument, an unmodelled flag or header) is NULL with the last error and a warning (Issue #3046); the stops left are the 2 GiB size and out of memory. */
void ss_imp_CreateDIBSection(void)
{
    static const char api[] = "CreateDIBSection";
    uint64_t pbmi = R[2], ppv = R[9], slot, stride, nabs, bytes;
    uint32_t usage = (uint32_t)R[8], size, planes, bpp, comp, simg, clrused, ncol = 0, masks[3] = { 0, 0, 0 }, maxc;
    int32_t w, h;
    gdi_dib *d;
    gdi_obj *o;
    uint8_t *bits;
    char why[200];

    ss_gdi_check_thread(api);
    if (usage != SS_GDI_DIB_RGB_COLORS) {
        snprintf(why, sizeof why, "usage is %u, not DIB_RGB_COLORS (0): DIB_PAL_COLORS needs the logical palette of the DC (decision 0108): NULL, ERROR_NOT_SUPPORTED", (unsigned)usage);
        gdi_unsupported(api, why, 0);
        return;
    }
    if (pbmi == 0) {
        ss_warn_once(api, "pbmi is NULL: the page does not define it: NULL, ERROR_INVALID_PARAMETER (assumption)");
        ss_set_last_error(SS_W32_ERR_INVALID_PARAMETER);
        R[0] = 0;
        return;
    }
    if (ppv == 0) {
        ss_warn_once(api, "ppvBits is NULL: the page does not define it: NULL, ERROR_INVALID_PARAMETER (assumption)");
        ss_set_last_error(SS_W32_ERR_INVALID_PARAMETER);
        R[0] = 0;
        return;
    }
    if (ss_arg(5) != 0) {
        gdi_unsupported(api, "hSection is not NULL: a DIB over a file-mapping object is not modelled (decision 0108): NULL, ERROR_NOT_SUPPORTED", 0);
        return;
    }
    size = (uint32_t)ss_ld(pbmi, 4);
    w = (int32_t)(uint32_t)ss_ld(pbmi + 4u, 4);
    h = (int32_t)(uint32_t)ss_ld(pbmi + 8u, 4);
    planes = (uint32_t)ss_ld(pbmi + 12u, 2);
    bpp = (uint32_t)ss_ld(pbmi + 14u, 2);
    comp = (uint32_t)ss_ld(pbmi + 16u, 4);
    simg = (uint32_t)ss_ld(pbmi + 20u, 4);
    clrused = (uint32_t)ss_ld(pbmi + 32u, 4);
    if (size != SS_GDI_BMIH_SIZE) {
        snprintf(why, sizeof why, "biSize is %u, not 40 (BITMAPINFOHEADER): the core, V4 and V5 headers are not modelled: NULL, ERROR_NOT_SUPPORTED", (unsigned)size);
        gdi_unsupported(api, why, 0);
        return;
    }
    if (planes != 1) {
        ss_warn_once(api, "biPlanes is not 1: the page says it must be 1: NULL, ERROR_INVALID_PARAMETER (assumption)");
        ss_set_last_error(SS_W32_ERR_INVALID_PARAMETER);
        R[0] = 0;
        return;
    }
    if (w <= 0 || h == 0) {
        ss_warn_once(api, "biWidth is not above 0 or biHeight is 0: the page does not define it: NULL, ERROR_INVALID_PARAMETER (assumption)");
        ss_set_last_error(SS_W32_ERR_INVALID_PARAMETER);
        R[0] = 0;
        return;
    }
    if (bpp != 1 && bpp != 4 && bpp != 8 && bpp != 16 && bpp != 24 && bpp != 32) {
        snprintf(why, sizeof why, "biBitCount is %u: only 1, 4, 8, 16, 24 and 32 are modelled: NULL, ERROR_NOT_SUPPORTED", (unsigned)bpp);
        gdi_unsupported(api, why, 0);
        return;
    }
    if (comp != SS_GDI_BI_RGB && !(comp == SS_GDI_BI_BITFIELDS && (bpp == 16 || bpp == 32))) {
        snprintf(why, sizeof why, "biCompression is %u: only BI_RGB, and BI_BITFIELDS for 16 and 32 bits, are modelled: NULL, ERROR_NOT_SUPPORTED", (unsigned)comp);
        gdi_unsupported(api, why, 0);
        return;
    }
    stride = (((uint64_t)(uint32_t)w * bpp + 31u) & ~UINT64_C(31)) >> 3;
    nabs = h < 0 ? (uint64_t)(-(int64_t)h) : (uint64_t)h;
    bytes = stride * nabs;
    if (bytes >= UINT64_C(0x80000000)) ss_stop(api, "the size of the bits is 2 GiB or more: the page gives no rule for it");
    if (simg != 0 && simg != bytes) {
        ss_warn_once(api, "biSizeImage is neither 0 nor stride * |biHeight|: the page does not say what the call does with another value: NULL, ERROR_INVALID_PARAMETER (assumption)");
        ss_set_last_error(SS_W32_ERR_INVALID_PARAMETER);
        R[0] = 0;
        return;
    }
    if (comp == SS_GDI_BI_BITFIELDS) {
        for (uint32_t i = 0; i < 3; i++) masks[i] = (uint32_t)ss_ld(pbmi + SS_GDI_BMIH_SIZE + 4u * i, 4);
        if (!std_masks(bpp, masks)) {
            gdi_unsupported(api, "the BI_BITFIELDS masks are not RGB 555, RGB 565 (16 bits) or 8-8-8 (32 bits): the page does not say which masks are valid: NULL, ERROR_NOT_SUPPORTED", 0);
            return;
        }
    } else if (bpp <= 8) {
        maxc = 1u << bpp;
        ncol = clrused ? clrused : maxc;
        if (ncol > maxc) {
            ss_warn_once(api, "biClrUsed is above 2^biBitCount: the page does not define it: NULL, ERROR_INVALID_PARAMETER (assumption)");
            ss_set_last_error(SS_W32_ERR_INVALID_PARAMETER);
            R[0] = 0;
            return;
        }
    }
    if (!ss_host_size_fits(bytes)) ss_stop(api, "out of memory");
    bits = (uint8_t *)calloc(1, (size_t)bytes);
    d = (gdi_dib *)calloc(1, sizeof *d);
    if (!bits || !d) {
        char why[480];

        mem_why(why, sizeof why);
        ss_stop(api, why);
    }
    d->bits = bits;
    d->width = (uint32_t)w;
    d->height = h;
    d->bpp = bpp;
    d->comp = comp;
    d->stride = (uint32_t)stride;
    d->ncolors = ncol;
    d->xppm = (uint32_t)ss_ld(pbmi + 24u, 4);
    d->yppm = (uint32_t)ss_ld(pbmi + 28u, 4);
    d->clrused = clrused;
    d->clrimp = (uint32_t)ss_ld(pbmi + 36u, 4);
    for (uint32_t i = 0; i < 3; i++) d->masks[i] = masks[i];
    for (uint32_t i = 0; i < ncol; i++) d->clr[i] = (uint32_t)ss_ld(pbmi + SS_GDI_BMIH_SIZE + 4u * i, 4);
    slot = new_slot(api);
    o = &objs[slot];
    o->bm[0] = (uint32_t)w;
    o->bm[1] = (uint32_t)nabs;
    o->bm[2] = 1;
    o->bm[3] = bpp;
    o->fmt = SS_GDI_BMP_DIB;
    o->ext = d;
    issue(o, SS_GDI_KIND_BITMAP);
    bmp_live++;
    ss_st(ppv, 8, (uint64_t)(size_t)bits);
    R[0] = slot_handle(slot);
}

/* gdi32!GetDIBColorTable / gdi32!SetDIBColorTable: UINT f(HDC hdc rcx, UINT iStart edx, UINT cEntries r8d, RGBQUAD *prgbq r9). Learn (GetDIBColorTable): "retrieves RGB (red, green,
 * blue) color values from a range of entries in the color table of the DIB section bitmap that is currently selected into a specified device context"; (SetDIBColorTable) "sets RGB
 * color values in a range of entries in the color table of the DIB that is currently selected into a specified device context"; the return value is "the number of color table entries
 * that the function retrieves" ("sets"), zero if the function fails; "DIB section bitmaps with a biBitCount value greater than eight do not have a color table". Answered: a memory DC
 * with a DIB section of 8 bits or less selected: min(cEntries, entries - iStart) entries are copied (0 when iStart is not below the number of entries) and that number is returned (the
 * clamp is a reading of "the number of ... entries that the function retrieves"). No DIB section selected (a DC of GetDC(NULL), a memory DC holding a device-dependent bitmap or the
 * placeholder, NULL) or a DIB section of more than 8 bits: 0, the failure value (the pages name "must be selected" and no colour table). Stops: prgbq NULL, a deleted DC, any other handle. */
static void dib_color_table(const char *api, int set)
{
    uint64_t hdc = R[1], prgbq = R[9];
    uint32_t start = (uint32_t)R[2], count = (uint32_t)R[8], n;
    gdi_dc *dc = NULL;
    gdi_obj *b;
    gdi_dib *d;

    ss_gdi_check_thread(api);
    if (hdc == 0) {
        R[0] = 0;
        return;
    }
    switch (dc_class(hdc, &dc)) {
    case DCK_SCREEN: R[0] = 0; return;
    case DCK_MEM: break;
    default:
        invalid_dc(api, "hdc is not a live DC of this runtime (NULL, deleted, a number never issued or another kind of handle): 0, ERROR_INVALID_HANDLE (assumption)");
        R[0] = 0;
        return;
    }
    b = live_obj(dc->bmp);
    if (!b || b->fmt != SS_GDI_BMP_DIB) {
        R[0] = 0;
        return;
    }
    d = (gdi_dib *)b->ext;
    if (d->bpp > 8) {
        R[0] = 0;
        return;
    }
    if (prgbq == 0) {
        ss_warn_once(api, "prgbq is NULL: the page does not define it: 0 entries set (the failure value of the return, no error code given)");
        R[0] = 0;
        return;
    }
    n = start >= d->ncolors ? 0 : (count < d->ncolors - start ? count : d->ncolors - start);
    for (uint32_t i = 0; i < n; i++) {
        if (set) d->clr[start + i] = (uint32_t)ss_ld(prgbq + 4u * i, 4);
        else ss_st(prgbq + 4u * i, 4, d->clr[start + i]);
    }
    R[0] = n;
}

void ss_imp_GetDIBColorTable(void) { dib_color_table("GetDIBColorTable", 0); }
void ss_imp_SetDIBColorTable(void) { dib_color_table("SetDIBColorTable", 1); }

/* Decision 0126 (PROVISIONAL), wall 56: a COLORREF with the high-order byte 2 is a PALETTERGB specifier. Learn (PALETTERGB): "returns a palette-relative red, green, blue (RGB) specifier consisting of 2 in the high-order byte and
 * an RGB value in the three low-order bytes"; "If an output device does not support a system palette, the system uses the palette-relative RGB as though it were a conventional RGB value returned by the RGB macro". This
 * environment's display is not a palette device (ss_gdc.h: SIZEPALETTE 0, "valid only if the device driver sets the RC_PALETTE bit"), so the specifier is the RGB value in its three low bytes (the guest passes 0x02FF00FF for
 * a transparent colour key, wall 56). The high byte 1 (PALETTEINDEX: "a logical-palette index specifier") and every other high byte still stop. The number 2 is the macro's own on the page (the mingw-w64 header gives the same). */
#define SS_COLORREF_PALETTERGB_HI 2u

static int color_plain(uint32_t c, uint32_t *rgb)
{
    if ((c >> 24) == 0) {
        *rgb = c;
        return 1;
    }
    if ((c >> 24) == SS_COLORREF_PALETTERGB_HI) {
        *rgb = c & 0x00FFFFFFu;
        return 1;
    }
    return 0;
}

/* gdi32!SetTextColor / gdi32!SetBkColor: COLORREF f(HDC hdc rcx, COLORREF color edx). Learn (SetTextColor): "sets the text color for the specified device context"; the return value is "a color
 * reference for the previous text color as a COLORREF value", CLR_INVALID on failure; (SetBkColor) "sets the current background color to the specified color value, or to the nearest
 * physical color if the device cannot represent the specified color value"; the return value "specifies the previous background color". Answered: a memory DC and a colour whose high byte is 0
 * (a plain RGB value 0x00bbggrr): the colour is stored as it is (every 24-bit colour is representable on the virtual 32-bit display, the memory DC's 1-by-1 monochrome placeholder is a
 * choice not argued here) and the previous one is returned (the first call returns the initial colour, a choice: ss_gdi.h). Stops: a DC of GetDC(NULL) (its colours are not modelled), a colour
 * with a nonzero high byte (PALETTEINDEX and PALETTERGB need a palette), a handle that is not a live memory DC. */
static void set_dc_color(const char *api, int bk)
{
    uint32_t c = (uint32_t)R[2], *at, rgb;
    gdi_dc *dc;

    ss_gdi_check_thread(api);
    dc = drawn_dc(api, R[1], "hdc is a DC of GetDC(NULL): its colours are not modelled (only memory DCs are)");
    if (!dc) {
        R[0] = 0xFFFFFFFFu;                 /* CLR_INVALID: the page's failure value */
        return;
    }
    if (!color_plain(c, &rgb)) {
        gdi_unsupported(api, "the colour has a high-order byte other than 0 and 2 (PALETTEINDEX needs a palette this DC does not have): CLR_INVALID, ERROR_NOT_SUPPORTED", 0xFFFFFFFFu);
        return;
    }
    c = rgb;
    at = bk ? &dc->bk : &dc->text;
    R[0] = *at;
    *at = c;
}

void ss_imp_SetTextColor(void) { set_dc_color("SetTextColor", 0); }
void ss_imp_SetBkColor(void) { set_dc_color("SetBkColor", 1); }

/* gdi32!CreateBrushIndirect: HBRUSH f(const LOGBRUSH *plbrush rcx). Learn (CreateBrushIndirect): "creates a logical brush that has the specified style, color, and pattern"; the return value
 * "identifies a logical brush", NULL on failure; "When you no longer need the brush, call the DeleteObject function". Learn (LOGBRUSH): { UINT lbStyle; COLORREF lbColor; ULONG_PTR lbHatch }; "If
 * lbStyle is the BS_HOLLOW or BS_PATTERN style, lbColor is ignored"; "If lbStyle is BS_HATCHED or BS_SOLID, lbColor is a COLORREF color value". Answered: BS_SOLID (0) with a colour whose high byte is
 * 0, and BS_HOLLOW (1, also named BS_NULL): a new brush handle; the table keeps the style and (for BS_SOLID) the colour, lbHatch is not read. Every other style (hatched and the pattern styles, which need
 * hatch bitmaps and pixels), a NULL plbrush and a BS_SOLID colour with a nonzero high byte (palette forms) stop. The last error is left alone. */
void ss_imp_CreateBrushIndirect(void)
{
    static const char api[] = "CreateBrushIndirect";
    uint64_t p = R[1], slot;
    uint32_t style, color;
    gdi_obj *o;
    char why[200];

    ss_gdi_check_thread(api);
    if (p == 0) {
        ss_warn_once(api, "plbrush is NULL: the page does not define it: NULL, ERROR_INVALID_PARAMETER (assumption)");
        ss_set_last_error(SS_W32_ERR_INVALID_PARAMETER);
        R[0] = 0;
        return;
    }
    style = (uint32_t)ss_ld(p, 4);
    color = (uint32_t)ss_ld(p + 4u, 4);
    if (style != SS_GDI_BS_SOLID && style != SS_GDI_BS_HOLLOW) {
        snprintf(why, sizeof why, "lbStyle is %u: only BS_SOLID (0) and BS_HOLLOW (1) are answered, the hatched and pattern styles need patterns and pixels (decision 0108): NULL, ERROR_NOT_SUPPORTED", (unsigned)style);
        gdi_unsupported(api, why, 0);
        return;
    }
    if (style == SS_GDI_BS_SOLID && !color_plain(color, &color)) {
        gdi_unsupported(api, "lbColor has a high-order byte other than 0 and 2 (PALETTEINDEX needs a palette): NULL, ERROR_NOT_SUPPORTED", 0);
        return;
    }
    slot = new_slot(api);
    o = &objs[slot];
    o->u[0] = style;
    o->u[1] = style == SS_GDI_BS_SOLID ? color : 0;
    issue(o, SS_GDI_KIND_BRUSH);
    brush_live++;
    R[0] = slot_handle(slot);
}

/* gdi32!CreateHalftonePalette: HPALETTE f(HDC hdc rcx). Learn (CreateHalftonePalette): "creates a halftone palette for the specified device context (DC)"; the return value is "a handle to a logical halftone
 * palette", zero on failure; "The exact color entries are an implementation detail and are not guaranteed to be identical across devices or Windows versions"; "When you no longer need the palette, call the
 * DeleteObject function". Answered: hdc a live DC (a DC of GetDC(NULL) or a memory DC): a new palette handle. The table keeps NO entries and no count (the page gives none): the palette can be selected
 * (SelectPalette) and deleted, and asking for its count or entries (GetObjectW, GetPaletteEntries) stops. Every other hdc stops. */
void ss_imp_CreateHalftonePalette(void)
{
    static const char api[] = "CreateHalftonePalette";
    uint64_t slot;
    int k;
    gdi_obj *o;

    ss_gdi_check_thread(api);
    k = dc_class(R[1], NULL);
    if (k != DCK_SCREEN && k != DCK_MEM) {
        ss_warn_once(api, "hdc is not a live DC of this runtime (NULL, deleted, a number never issued or another kind of handle): NULL, ERROR_INVALID_HANDLE (assumption)");
        ss_set_last_error(SS_W32_ERR_INVALID_HANDLE);
        R[0] = 0;
        return;
    }
    slot = new_slot(api);
    o = &objs[slot];
    o->flags = GF_OPAQUE_PAL;
    issue(o, SS_GDI_KIND_PALETTE);
    pal_live++;
    R[0] = slot_handle(slot);
}

/* user32!GetSysColor: DWORD f(int nIndex ecx). Learn (GetSysColor): "retrieves the current color of the specified display element"; the table lists the elements and their numbers and gives NO colour value
 * for any (the page's colour table is for the Aquatic contrast theme); "If the nIndex parameter is out of range, the return value is zero". Decision 0123 item 2 (provisional): the indices 0..30 answer the
 * default colours of Windows 10/11 with the light theme, in the COLORREF form 0x00BBGGRR; any other index (below 0 or above 30, taken as a signed 32-bit int) answers 0 as the page says. EVERY VALUE OF THE
 * TABLE IS A CHOICE WITHOUT A SOURCE (decision 0123, list S-colour): taken from the default HKCU\Control Panel\Colors values that a web forum page publishes for Windows 11 (not a Microsoft page), except COLOR_HIGHLIGHT
 * (13): 0 120 215 (a search-result snippet of a Windows 10 page; the forum page says 51 153 255, which is used for COLOR_MENUHILIGHT 29). Index 25 has no element in the page and answers 0. COLOR_WINDOWTEXT (8) stays 0
 * (black, decision 0108). Withdrawn when a measurement on a real Windows gives other values. Stateless: no thread rule. */
static const uint32_t sys_colors[SS_GDI_SYS_COLOR_COUNT] = {
    /*  0 COLOR_SCROLLBAR               */ 0x00C8C8C8u, /*  1 COLOR_BACKGROUND (DESKTOP)    */ 0x00000000u, /*  2 COLOR_ACTIVECAPTION           */ 0x00D1B499u,
    /*  3 COLOR_INACTIVECAPTION         */ 0x00DBCDBFu, /*  4 COLOR_MENU                    */ 0x00F0F0F0u, /*  5 COLOR_WINDOW                  */ 0x00FFFFFFu,
    /*  6 COLOR_WINDOWFRAME             */ 0x00646464u, /*  7 COLOR_MENUTEXT                */ 0x00000000u, /*  8 COLOR_WINDOWTEXT              */ 0x00000000u,
    /*  9 COLOR_CAPTIONTEXT             */ 0x00000000u, /* 10 COLOR_ACTIVEBORDER            */ 0x00B4B4B4u, /* 11 COLOR_INACTIVEBORDER          */ 0x00FCF7F4u,
    /* 12 COLOR_APPWORKSPACE            */ 0x00ABABABu, /* 13 COLOR_HIGHLIGHT               */ 0x00D77800u, /* 14 COLOR_HIGHLIGHTTEXT           */ 0x00FFFFFFu,
    /* 15 COLOR_BTNFACE (3DFACE)        */ 0x00F0F0F0u, /* 16 COLOR_BTNSHADOW (3DSHADOW)    */ 0x00A0A0A0u, /* 17 COLOR_GRAYTEXT                */ 0x006D6D6Du,
    /* 18 COLOR_BTNTEXT                 */ 0x00000000u, /* 19 COLOR_INACTIVECAPTIONTEXT     */ 0x00000000u, /* 20 COLOR_BTNHIGHLIGHT (3DHILIGHT)*/ 0x00FFFFFFu,
    /* 21 COLOR_3DDKSHADOW              */ 0x00696969u, /* 22 COLOR_3DLIGHT                 */ 0x00E3E3E3u, /* 23 COLOR_INFOTEXT                */ 0x00000000u,
    /* 24 COLOR_INFOBK                  */ 0x00E1FFFFu, /* 25 (no element in Learn)         */ 0x00000000u, /* 26 COLOR_HOTLIGHT                */ 0x00CC6600u,
    /* 27 COLOR_GRADIENTACTIVECAPTION   */ 0x00EAD1B9u, /* 28 COLOR_GRADIENTINACTIVECAPTION */ 0x00F2E4D7u, /* 29 COLOR_MENUHILIGHT             */ 0x00FF9933u,
    /* 30 COLOR_MENUBAR                 */ 0x00F0F0F0u,
};

void ss_imp_GetSysColor(void)
{
    int32_t idx = (int32_t)(uint32_t)R[1];

    R[0] = (idx >= 0 && idx < SS_GDI_SYS_COLOR_COUNT) ? sys_colors[idx] : 0u;
}

/* ---- Decision 0260 (PROVISIONAL), #1392: the picture of a cursor made by CreateIconIndirect ---- */
/* Learn (CreateIconIndirect): "The system copies the bitmaps in the ICONINFO structure before creating the icon or cursor", so the pixels are read at that call and kept with the cursor. Per pixel six
 * bytes: a (the AND bit), nz (the XOR value is not 0), then the XOR colour r, g, b (a palette entry for a bitmap of 1, 4 or 8 bits, the colour of 24 or 32 bits), al (the alpha byte of 32 bits, else 0).
 * A monochrome cursor (hbmColor NULL) has a mask twice the height: its top half is the AND mask and its bottom half the XOR mask (Learn ICONINFO). A DIB with a positive height is turned (its
 * bottom row is the top row of the picture). A form that is not read (BI_RGB only; 1, 4, 8, 24 or 32 bits) leaves the cursor without a picture, and the reason is kept.
 * The alpha byte of a 32-bit colour bitmap is kept too (per pixel the sixth byte): when one of them is not 0 the cursor is drawn with the alpha (ss_cursor.h). */
typedef struct {
    uint32_t w, h, hx, hy;
    uint8_t *raw;                           /* w * h * 6 bytes; NULL when the form is not read */
    const char *why;                        /* the reason when raw is NULL */
    int alpha;                              /* 1: the colour bitmap is 32 bits and an alpha byte is not 0 */
} gdi_cpic;

static const uint8_t *cpic_row(const ss_rsurf *v, uint32_t row)
{
    uint32_t mem = v->bottom_up ? v->height - 1u - row : row;

    return v->bits + (size_t)mem * v->stride;
}

/* The XOR value of pixel x of image row `row` of a view: out[0] = 1 when the value is not 0; out[1..3] = red, green, blue; out[4] = the alpha byte (32 bits only, else 0). 0 with *why when the form is not read. */
static int cpic_xor(const ss_rsurf *v, uint32_t x, uint32_t row, uint8_t out[5], const char **why)
{
    const uint8_t *p = cpic_row(v, row);
    uint32_t idx = 0, c = 0;

    out[4] = 0;
    switch (v->bpp) {
    case 1: idx = (p[x >> 3] >> (7u - (x & 7u))) & 1u; break;
    case 4: idx = (x & 1u) ? (p[x >> 1] & 15u) : (p[x >> 1] >> 4); break;
    case 8: idx = p[x]; break;
    case 24: c = p[3u * x] | ((uint32_t)p[3u * x + 1] << 8) | ((uint32_t)p[3u * x + 2] << 16); break;
    case 32: c = p[4u * x] | ((uint32_t)p[4u * x + 1] << 8) | ((uint32_t)p[4u * x + 2] << 16); out[4] = p[4u * x + 3]; break;
    default: *why = "a bitmap of this bit count is not read (1, 4, 8, 24 or 32 bits only)"; return 0;
    }
    if (v->bpp <= 8u) {
        if (!v->clr || idx >= v->ncolors) { *why = "a pixel names a colour table entry that does not exist"; return 0; }
        c = v->clr[idx];
        out[0] = idx != 0;
    } else {
        out[0] = c != 0;
    }
    out[1] = (uint8_t)(c >> 16);
    out[2] = (uint8_t)(c >> 8);
    out[3] = (uint8_t)c;
    return 1;
}

static gdi_cpic *cpic_make(uint64_t hmask, uint64_t hcolor, uint32_t hx, uint32_t hy)
{
    ss_rsurf mv, cv;
    gdi_cpic *p = (gdi_cpic *)calloc(1, sizeof *p);
    const char *why = NULL;
    uint32_t w, mh, h, x, y, any_alpha = 0;
    uint8_t xo[5];

    if (!p) return NULL;
    p->hx = hx;
    p->hy = hy;
    if (!ss_gdi_bitmap_view(hmask, &mv) || mv.bpp != 1u || mv.comp != 0u) {
        p->why = "hbmMask is not a 1-bit bitmap of a form this model reads";
        return p;
    }
    w = mv.width;
    mh = mv.height;
    if (hcolor == 0) {
        if (mh < 2u || (mh & 1u)) {
            p->why = "hbmMask of a monochrome cursor has an odd height";
            return p;
        }
        h = mh / 2u;
    } else {
        if (!ss_gdi_bitmap_view(hcolor, &cv) || cv.comp != 0u || cv.width != w || cv.height != mh) {
            p->why = "hbmColor is not a bitmap of a form this model reads (BI_RGB, the size of hbmMask)";
            return p;
        }
        h = mh;
    }
    if (w == 0u || h == 0u || w > SS_CURSOR_PIC_MAX || h > SS_CURSOR_PIC_MAX) {
        p->why = "the cursor is empty or larger than 256 pixels: not read";
        return p;
    }
    p->raw = (uint8_t *)malloc((size_t)w * h * 6u);
    if (!p->raw) {
        p->why = "no memory for the picture of the cursor";
        return p;
    }
    p->w = w;
    p->h = h;
    for (y = 0; y < h; y++) {
        const uint8_t *mrow = cpic_row(&mv, y);

        for (x = 0; x < w; x++) {
            uint8_t *d = p->raw + 6u * (y * w + x);
            int ok = hcolor == 0 ? cpic_xor(&mv, x, h + y, xo, &why) : cpic_xor(&cv, x, y, xo, &why);

            if (!ok) {
                free(p->raw);
                p->raw = NULL;
                p->why = why;
                return p;
            }
            d[0] = (mrow[x >> 3] >> (7u - (x & 7u))) & 1u;
            d[1] = xo[0];
            d[2] = xo[1];
            d[3] = xo[2];
            d[4] = xo[3];
            d[5] = xo[4];
            any_alpha |= xo[4];
        }
    }
    p->alpha = hcolor != 0 && cv.bpp == 32u && any_alpha != 0;
    return p;
}

static void cpic_release(gdi_obj *o)
{
    gdi_cpic *p = (gdi_cpic *)o->ext;

    if (p) free(p->raw);
    free(p);
    o->ext = NULL;
}

/* the rule of the decision (as ss_res.c, ss_cursor.h): with alpha, the alpha byte; else AND 0, the XOR colour, opaque; AND 1 and XOR 0, transparent; AND 1 and XOR not 0, opaque black (the screen is inverted there: no CSS form) */
static uint8_t cpic_rgba[SS_CURSOR_PIC_MAX * SS_CURSOR_PIC_MAX * 4];

int ss_gdi_cursor_picture(uint64_t h, ss_cursor_pic *out, const char **why)
{
    gdi_obj *o = live_obj(h);
    const gdi_cpic *p;
    uint32_t i, n;

    if (!o || o->kind != SS_GDI_KIND_ICONCUR) {
        *why = "the handle is not a live cursor made by CreateIconIndirect";
        return 0;
    }
    if (o->u[0]) {
        *why = "an icon made by CreateIconIndirect: its picture is not read (a cursor's hot spot is the one it gives)";
        return 0;
    }
    p = (const gdi_cpic *)o->ext;
    if (!p) {
        *why = "the cursor was made without its picture (no memory for it)";
        return 0;
    }
    if (!p->raw) {
        *why = p->why ? p->why : "the cursor's bitmaps are not read";
        return 0;
    }
    memset(out, 0, sizeof *out);
    out->width = p->w;
    out->height = p->h;
    out->hot_x = p->hx;
    out->hot_y = p->hy;
    out->named = 2;
    out->alpha = p->alpha;
    n = p->w * p->h;
    for (i = 0; i < n; i++) {
        const uint8_t *s = p->raw + 6u * i;
        uint8_t *d = cpic_rgba + 4u * i;

        if (p->alpha) {
            d[0] = s[2];
            d[1] = s[3];
            d[2] = s[4];
            d[3] = s[5];
            if (s[5] == 0) out->transparent++;
            else if (s[5] == 255) out->opaque++;
        } else if (!s[0]) {
            d[0] = s[2];
            d[1] = s[3];
            d[2] = s[4];
            d[3] = 255;
            out->opaque++;
        } else if (s[1]) {
            d[0] = 0;
            d[1] = 0;
            d[2] = 0;
            d[3] = 255;
            out->invert++;
        } else {
            d[0] = 0;
            d[1] = 0;
            d[2] = 0;
            d[3] = 0;
            out->transparent++;
        }
    }
    out->rgba = cpic_rgba;
    out->raw = p->raw;
    return 1;
}

/* user32!CreateIconIndirect: HICON f(PICONINFO piconinfo rcx). Learn (CreateIconIndirect): "creates an icon or cursor from an ICONINFO structure"; "The system copies the bitmaps in the ICONINFO structure
 * before creating the icon or cursor. Because the system may temporarily select the bitmaps in a device context, the hbmMask and hbmColor members of the ICONINFO structure should not already be selected into
 * a device context. The application must continue to manage the original bitmaps and delete them"; Learn (ICONINFO): fIcon TRUE is an icon and FALSE a cursor; "If this structure defines an icon, the hot spot
 * is always in the center of the icon, and this member is ignored"; hbmMask is "the icon monochrome mask bitmap"; "For monochrome icons, the hbmMask is twice the height of the icon ..., and hbmColor is NULL.
 * Also, in this case the height should be an even multiple of two. For color icons, the hbmMask and hbmColor bitmaps are the same size". Answered: a live monochrome mask bitmap (1 plane, 1 bit) and either
 * hbmColor NULL with an even mask height or a live hbmColor of the same size as the mask, neither selected into a DC: a new icon or cursor handle. The table keeps fIcon, the hot spot, the mask size and whether
 * a colour bitmap was given; it keeps no pixels (so the icon cannot be drawn: no drawing API is answered). The original bitmaps stay and are deleted by the guest. Stops: NULL, a mask that is not a monochrome
 * bitmap, a colour bitmap of another size, an odd mask height with hbmColor NULL, a bitmap selected into a DC (the page says "should not", not what happens), a handle that is not a live bitmap. */
void ss_imp_CreateIconIndirect(void)
{
    static const char api[] = "CreateIconIndirect";
    uint64_t p = R[1], hmask, hcolor, slot;
    uint32_t ficon, hx, hy;
    int has_color;
    gdi_obj *m, *c, *o;

    ss_gdi_check_thread(api);
    if (p == 0) {
        ss_warn_once(api, "piconinfo is NULL: the page does not define it: NULL, ERROR_INVALID_PARAMETER (assumption)");
        ss_set_last_error(SS_W32_ERR_INVALID_PARAMETER);
        R[0] = 0;
        return;
    }
    ficon = (uint32_t)ss_ld(p, 4);
    hx = (uint32_t)ss_ld(p + 4u, 4);
    hy = (uint32_t)ss_ld(p + 8u, 4);
    hmask = ss_ld(p + 16u, 8);
    hcolor = ss_ld(p + 24u, 8);
    m = live_obj(hmask);
    if (!m || m->kind != SS_GDI_KIND_BITMAP) {
        ss_warn_once(api, "hbmMask is not a live bitmap of this runtime (NULL or another value): NULL, ERROR_INVALID_HANDLE (assumption)");
        ss_set_last_error(SS_W32_ERR_INVALID_HANDLE);
        R[0] = 0;
        return;
    }
    if (m->bm[2] != 1 || m->bm[3] != 1) {
        ss_warn_once(api, "hbmMask is not a monochrome bitmap (1 plane, 1 bit): the page calls it the icon monochrome mask: NULL, ERROR_INVALID_PARAMETER (assumption)");
        ss_set_last_error(SS_W32_ERR_INVALID_PARAMETER);
        R[0] = 0;
        return;
    }
    if (m->sel) {
        gdi_unsupported(api, "hbmMask is selected into a DC: the page says it should not be and not what the call does then: NULL, ERROR_NOT_SUPPORTED", 0);
        return;
    }
    has_color = hcolor != 0;
    if (has_color) {
        c = live_obj(hcolor);
        if (!c || c->kind != SS_GDI_KIND_BITMAP) {
            ss_warn_once(api, "hbmColor is not NULL and not a live bitmap of this runtime: NULL, ERROR_INVALID_HANDLE (assumption)");
            ss_set_last_error(SS_W32_ERR_INVALID_HANDLE);
            R[0] = 0;
            return;
        }
        if (c->sel) {
            gdi_unsupported(api, "hbmColor is selected into a DC: the page says it should not be and not what the call does then: NULL, ERROR_NOT_SUPPORTED", 0);
            return;
        }
        if (c->bm[0] != m->bm[0] || c->bm[1] != m->bm[1]) {
            ss_warn_once(api, "hbmColor and hbmMask differ in size: the page says that for a colour icon they are the same size: NULL, ERROR_INVALID_PARAMETER (assumption)");
            ss_set_last_error(SS_W32_ERR_INVALID_PARAMETER);
            R[0] = 0;
            return;
        }
    } else if (m->bm[1] & 1u) {
        ss_warn_once(api, "hbmColor is NULL and the height of hbmMask is odd: the page says the mask of a monochrome icon is twice the height of the icon: NULL, ERROR_INVALID_PARAMETER (assumption)");
        ss_set_last_error(SS_W32_ERR_INVALID_PARAMETER);
        R[0] = 0;
        return;
    }
    slot = new_slot(api);
    o = &objs[slot];
    m = live_obj(hmask);
    o->u[0] = ficon != 0;
    o->u[1] = hx;
    o->u[2] = hy;
    o->u[3] = m->bm[0];
    o->u[4] = m->bm[1];
    o->u[5] = (uint32_t)has_color;
    issue(o, SS_GDI_KIND_ICONCUR);
    if (!o->u[0]) o->ext = cpic_make(hmask, hcolor, hx, hy);   /* #1392 (decision 0260): the pixels of a cursor, read now */
    R[0] = slot_handle(slot);
}

/* ---- Decision 0126 (PROVISIONAL): the pixel model of the GDI calls (docs/decisions/0126-pixel-model-and-walls.md). Supersedes the pixel operations of decision 0111 (which wrote DIB sections only, and stopped for a
 * device-dependent bitmap, a window DC and a screen DC). A drawing call has a DESTINATION that is
 *   - a memory DC: the bitmap selected into it (a DIB section: its own block; a device-dependent bitmap: its block, made on first use; the 1-by-1 placeholder too), clipped to the bitmap;
 *   - a DC of a window or of the screen (GetDC(NULL), GetDC(hWnd), GetWindowDC, GetDCEx, BeginPaint): the DRAWING SURFACE OF THE TOP-LEVEL WINDOW (R10 of docs/investigations/detach-window.md; ss_raster.c), at
 *     the origin of the window in it, clipped to the rectangle of the window's client area (or of the whole window for GetWindowDC) intersected with the client areas of its parents; the screen DC draws on the
 *     surface of the desktop (1920 x 1080), a window that is not visible (it or a parent lacks WS_VISIBLE) has an empty visible region: the call is counted and discards its output (S-draw-hidden).
 * The clip is one rectangle (decision 0123: regions are sets of rectangles; the clip regions of a DC are still named stops, so no region reaches a drawing call).
 * Learn pages (fetched 2026-10-31, learn/index.tsv): FillRect, PatBlt, BitBlt, StretchBlt, StretchDIBits, SetDIBitsToDevice, GetPixel, SetPixel, SetPixelV, GetBitmapBits, SetBitmapBits, GetDIBits, SetDIBits,
 * LineTo, MoveToEx, Rectangle, FrameRect, InvertRect, DrawEdge, DrawFrameControl, CreatePen, SetROP2, SetStretchBltMode, Ternary and Binary Raster Operations, Lines, Device-Dependent Bitmaps. */

/* System Error Codes: 87 ERROR_INVALID_PARAMETER "The parameter is incorrect." (the pages of SetPixel, SetDIBits and StretchBlt name it for a failure; PatBlt and BitBlt give no code: S-err-param of decision 0126) */
#define SS_GDI_ERROR_INVALID_PARAMETER_ 87u

/* weak: a link without ss_win.c (the unit tests of this file) has no window table */
void ss_win_lock_attempted(uint64_t hwnd) __attribute__((weak));
/* weak too (decision 0126): a unit-test link of this file without ss_win.c has no window table, so a window / screen DC stops by name */
int ss_win_dc_query(uint64_t hwnd, ss_win_dcq *out) __attribute__((weak));
int ss_win_dc_query_ex(uint64_t hwnd, uint32_t dcx, ss_win_dcq *out) __attribute__((weak));   /* decision 0319 section 13 */
int ss_win_frame_margins(uint64_t hwnd, int32_t m[4]) __attribute__((weak));   /* decision 0244 */
/* weak too (decision 0142): without ss_visrgn.c / the window table's region function a window DC is clipped to its client rectangle and the client rectangles of its parents only, as before */
int ss_win_dc_region(uint64_t hwnd, uint32_t clip_flags, ss_visrgn *out) __attribute__((weak));
int ss_win_dc_region_within(uint64_t hwnd, uint32_t clip_flags, const ss_rrect *within, ss_visrgn *out) __attribute__((weak));
uint32_t ss_visrgn_dc_flags(int from_getdcex, uint32_t dcx, uint32_t class_style, uint32_t wstyle) __attribute__((weak));
void ss_visrgn_intersect_rect(ss_visrgn *v, ss_rrect c) __attribute__((weak));
int ss_visrgn_intersect(ss_visrgn *a, const ss_visrgn *b) __attribute__((weak));   /* decision 0247 */
ss_rrect ss_visrgn_bounds(const ss_visrgn *v) __attribute__((weak));
int ss_visrgn_equal_rect(const ss_visrgn *v, ss_rrect r) __attribute__((weak));
int ss_visrgn_subtract(ss_visrgn *v, ss_rrect s) __attribute__((weak));   /* the scroll of a DC (0319-scrolldc-model) takes the uncovered area with it */

typedef struct {
    ss_rsurf s;                            /* the pixels */
    ss_rrect clip;                         /* in the coordinates of s */
    int is_window;                          /* a window or screen DC: the surface of a top-level window */
    int hidden;                             /* a window that is not visible: nothing is written */
    uint32_t lid;                           /* is_window: the logical id of the top-level window (0 = the desktop) */
    uint64_t hwnd;                          /* is_window: the window of the DC (0 = the screen) */
    int32_t org[2];                         /* is_window: the origin of the DC in the surface (the window's client origin, or 0 for a whole-window DC) */
    int whole_window;
    int has_app_clip;                       /* the pieces in `pieces` are the clip (surface coordinates, each inside `clip`): an application-defined clipping region (SelectClipRgn), the visible region of the window when it is not one rectangle, or both */
    uint32_t npieces;
    int has_vis;                            /* decision 0142: the visible region of a window DC is not the one rectangle `clip`: it is `vis` (the pieces of apply_app_clip come from it) */
    int32_t ext[2];                         /* the extent of the DC: its bitmap, its window's client area or the screen */
    ss_visrgn vis;                         /* kept at the end with `pieces`: get_target0 clears only what comes before */
    ss_rrect pieces[SS_VISRGN_MAX];
} target;

static void pixel_stop(const char *api, const char *pre, const char *reason) __attribute__((noreturn));

static void pixel_stop(const char *api, const char *pre, const char *reason)
{
    char why[420];

    snprintf(why, sizeof why, "%s: %s (decision 0126)", pre, reason);
    ss_stop(api, why);
}

static uint32_t dib_rows(const gdi_dib *d) { return d->height < 0 ? (uint32_t)(-(int64_t)d->height) : (uint32_t)d->height; }

static void dib_view(const gdi_dib *d, ss_rsurf *v)
{
    memset(v, 0, sizeof *v);
    v->bits = d->bits;
    v->width = d->width;
    v->height = dib_rows(d);
    v->stride = d->stride;
    v->bpp = d->bpp;
    v->comp = d->comp;
    for (int i = 0; i < 3; i++) v->masks[i] = d->masks[i];
    v->ncolors = d->ncolors;
    v->clr = d->clr;
    v->bottom_up = d->height > 0;
    v->keep_x = 1;
}

static const uint32_t ddb_mono_table[2] = { 0x00000000u, 0x00FFFFFFu };      /* RGBQUAD of black and white: blue | green << 8 | red << 16 */

/* The pixel block of a device-dependent bitmap (S-ddb-lazy): made on the first call that draws into it or reads it. A colour bitmap is 32-bit BGRX top-down; a monochrome one is a 1-bit block with a black and a white
 * entry. Each row is padded to a multiple of 4 bytes (S-ddb-stride: the CreateBitmap page's WORD alignment of the guest's buffer is not the layout of the block, which the guest cannot see). */
static int ddb_view(gdi_obj *o, ss_rsurf *v)
{
    gdi_ddb *d = (gdi_ddb *)o->ext;
    uint32_t w = o->bm[0], h = o->bm[1], bpp = o->bm[3];

    if (!d) {
        uint64_t stride = (((uint64_t)w * bpp + 31u) & ~UINT64_C(31)) >> 3, bytes = stride * h;

        if (bytes >= UINT64_C(0x80000000) || !ss_host_size_fits(bytes)) return 0;
        d = (gdi_ddb *)calloc(1, sizeof *d);
        if (!d) return 0;
        d->bits = (uint8_t *)calloc(1, (size_t)bytes);
        if (!d->bits) {
            free(d);
            return 0;
        }
        d->stride = (uint32_t)stride;
        o->ext = d;
    }
    memset(v, 0, sizeof *v);
    v->bits = d->bits;
    v->width = w;
    v->height = h;
    v->stride = d->stride;
    v->bpp = bpp;
    if (bpp == 1) {
        v->ncolors = 2;
        v->clr = ddb_mono_table;
    }
    return 1;
}

/* Decision 0140: the pixels of the bitmap selected into the memory DC `h` (UpdateLayeredWindow reads its source through this; ss_layered.c). 1 and the view in *out; 0 when h is not a live memory DC with a bitmap. */
int ss_gdi_memdc_surface(uint64_t h, ss_rsurf *out)
{
    gdi_dc *dc = NULL;
    gdi_obj *b;

    if (dc_class(h, &dc) != DCK_MEM) return 0;
    b = live_obj(dc->bmp);
    if (!b || b->kind != SS_GDI_KIND_BITMAP) return 0;
    if (b->fmt == SS_GDI_BMP_DIB) dib_view((const gdi_dib *)b->ext, out);
    else if (!ddb_view(b, out)) return 0;
    return 1;
}

void ss_gdi_gfx_wrote(const ss_gfx_target *t, ss_rrect r, const char *api)
{
    if (!t->window) return;
    ss_r_clip(&r, &t->clip);
    if (r.x0 < r.x1 && r.y0 < r.y1) ss_raster_wrote(ss_raster_surface_peek(t->lid), r, api);
}

/* Decision 0319 section 14 (alpha1, PROVISIONAL): the pixels of the bitmap `hbm` (a DIB section or a device-dependent bitmap; mt3's design, docs/decisions/0313 section 11.3: ImageList_Add reads its source through this). 1 and the view in *out; 0 when
 * `hbm` is not a live bitmap. A device-dependent bitmap that was never drawn into has its (zero) pixel block made now (S-ddb-lazy). */
int ss_gdi_bitmap_view(uint64_t hbm, ss_rsurf *out)
{
    gdi_obj *b = live_obj(hbm);

    if (!b || b->kind != SS_GDI_KIND_BITMAP) return 0;
    if (b->fmt == SS_GDI_BMP_DIB) {
        dib_view((const gdi_dib *)b->ext, out);
        return 1;
    }
    return ddb_view(b, out);
}

/* The reason of a DC that cannot be drawn on, written to `why` (the target functions answer 0). */
static int target_fail(char *why, size_t whyn, const char *reason)
{
    snprintf(why, whyn, "%s", reason);
    return 0;
}

/* The surface of a window or screen target: the pixels of its top-level window (t->lid, the extent in q) and the clip of the target in them. */
static int target_surface(target *t, const ss_gdc_info *gi, const ss_win_dcq *q, char *why, size_t whyn)
{
    int32_t w = q->root_cx, ht = q->root_cy;
    ss_rsurf *surf;

    t->is_window = 1;
    surf = ss_raster_window_surface(t->lid, (uint32_t)(w > 0 ? w : 0), (uint32_t)(ht > 0 ? ht : 0));
    if (!surf) {
        if (w <= 0 || ht <= 0) {
            /* a window with no area has an empty surface and an empty visible region: nothing can be drawn */
            memset(&t->s, 0, sizeof t->s);
            t->hidden = 1;
            return 1;
        }
        return target_fail(why, whyn, "the drawing surface of the top-level window cannot be made (a size above 16384 or no memory)");
    }
    t->s = *surf;
    {
        /* decision 0244: a window whose frame is extended into the client area (DwmExtendFrameIntoClientArea) has a surface whose fourth byte is an alpha that the DWM composes (ss_desk.c), so a plain SRCCOPY from a 32-bit
         * DIB copies it like it copies the unused byte between two DIB sections (keep_x, decision 0111). Another window's surface has no such byte. */
        int32_t fm[4];

        if (gi->kind != SS_GDC_K_SCREEN && ss_win_frame_margins && ss_win_frame_margins(q->root, fm)) t->s.keep_x = 1;
    }
    ss_r_clip(&t->clip, &(ss_rrect){ 0, 0, (int64_t)t->s.width, (int64_t)t->s.height });
    return 1;
}

/* The target of a window DC (or of the window itself, for a Direct2D HWND render target: gi.kind SS_GDC_K_WINDOW, no paint rectangle): its origin, its clip and its visible region (decision 0142). */
static int target_window(const ss_gdc_info *gi, target *t, char *why, size_t whyn)
{
    ss_win_dcq q;

    if (!ss_win_dc_query) return target_fail(why, whyn, "no window table is linked: a window DC has no surface");
    if (!(ss_win_dc_query_ex ? ss_win_dc_query_ex(gi->hwnd, gi->from_ex ? gi->flags : 0u, &q) : ss_win_dc_query(gi->hwnd, &q))) return target_fail(why, whyn, "the window of the DC is gone");   /* decision 0319 section 13: a GetDCEx DC with DCX_LOCKWINDOWUPDATE draws during LockWindowUpdate */
    t->hwnd = gi->hwnd;
    t->lid = q.root_lid;
    t->ext[0] = q.cx;
    t->ext[1] = q.cy;
    t->whole_window = gi->kind == SS_GDC_K_WINDOW;
    t->org[0] = q.org_x;
    t->org[1] = q.org_y;
    if (t->whole_window) {
        t->clip.x0 = q.org_x;
        t->clip.y0 = q.org_y;
        t->clip.x1 = q.org_x + q.cx;
        t->clip.y1 = q.org_y + q.cy;
    } else {
        t->clip.x0 = q.clip_l;
        t->clip.y0 = q.clip_t;
        t->clip.x1 = q.clip_r;
        t->clip.y1 = q.clip_b;
    }
    t->hidden = !q.visible;
    /* Decision 0142: the visible region of the window's DC: its rectangle minus the visible children (WS_CLIPCHILDREN) and the visible siblings above it (WS_CLIPSIBLINGS), kept inside the parents; BeginPaint clips to
     * the update region. When the window is not visible the old rule (the call is discarded and counted) stays. */
    if (q.visible && ss_win_dc_region && ss_visrgn_dc_flags) {
        uint32_t vflags = ss_visrgn_dc_flags((int)gi->from_ex, gi->from_ex ? gi->flags : 0u, gi->class_style, q.style);
        /* a DC made by BeginPaint draws only inside the update rectangle (the intersection below): the region is made for that rectangle alone, so that the children and siblings elsewhere do not count against the room of a region (decision 0240) */
        ss_rrect pr = { (int64_t)gi->paint[0] + q.org_x, (int64_t)gi->paint[1] + q.org_y, (int64_t)gi->paint[2] + q.org_x, (int64_t)gi->paint[3] + q.org_y };
        int rr = gi->paint_valid && ss_win_dc_region_within ? ss_win_dc_region_within(gi->hwnd, vflags, &pr, &t->vis) : ss_win_dc_region(gi->hwnd, vflags, &t->vis);

        if (rr < 0) return target_fail(why, whyn, "the visible region of the window has more rectangles than this runtime keeps (decision 0142)");
        if (rr > 0) {
            if (gi->paint_valid) {
                ss_visrgn_intersect_rect(&t->vis, pr);
                if (gi->paint_np > 1) {
                    /* decision 0247 (alpha3): the update region of the PAINTSTRUCT is more than one rectangle (Learn BeginPaint: the DC is clipped "to exclude any area outside the update region"): the visible region is cut by the pieces */
                    ss_visrgn pr_;

                    pr_.n = gi->paint_np;
                    for (uint32_t k = 0; k < gi->paint_np; k++)
                        pr_.r[k] = (ss_rrect){ (int64_t)gi->pp[k][0] + q.org_x, (int64_t)gi->pp[k][1] + q.org_y, (int64_t)gi->pp[k][2] + q.org_x, (int64_t)gi->pp[k][3] + q.org_y };
                    if (ss_visrgn_intersect && !ss_visrgn_intersect(&t->vis, &pr_)) return target_fail(why, whyn, "the visible region of the window cut by the update region has more rectangles than this runtime keeps (decision 0247)");
                }
            }
            t->clip = ss_visrgn_bounds(&t->vis);
            t->has_vis = !ss_visrgn_equal_rect(&t->vis, t->clip);
        }
    }
    return target_surface(t, gi, &q, why, whyn);
}

/* The target of a drawing call: the DC `h` (a memory DC or a window / screen DC). Answers 0 when the target is set; otherwise the Win32 error code of the refusal (ERROR_INVALID_HANDLE for a NULL, deleted or unknown handle, else ERROR_NOT_SUPPORTED) with the reason in `why`. An out-of-memory stops the run; `pre` names the arguments in that stop. */
static int target_try(const char *api, const char *pre, uint64_t h, const char *role, target *t, char *why, size_t whyn, uint32_t *err)
{
    gdi_dc *dc = NULL;

    memset(t, 0, offsetof(target, vis));
    t->vis.n = 0;
    *err = SS_W32_ERR_NOT_SUPPORTED;
    switch (dc_class(h, &dc)) {
    case DCK_MEM: {
        gdi_obj *b = live_obj(dc->bmp);

        if (!b || b->kind != SS_GDI_KIND_BITMAP) pixel_stop(api, pre, "the bitmap selected into the DC is gone");
        if (b->fmt == SS_GDI_BMP_DIB) dib_view((const gdi_dib *)b->ext, &t->s);
        else if (!ddb_view(b, &t->s)) pixel_stop(api, pre, "out of memory for the pixels of a device-dependent bitmap");
        t->clip = ss_r_bounds(&t->s);
        t->ext[0] = (int32_t)t->s.width;
        t->ext[1] = (int32_t)t->s.height;
        return 1;
    }
    case DCK_SCREEN: {
        ss_gdc_info gi;
        ss_win_dcq q;


        if (!ss_gdc_dc_info(h, &gi)) break;
        if (gi.kind != SS_GDC_K_SCREEN) return target_window(&gi, t, why, whyn);
        if (!ss_win_dc_query) return target_fail(why, whyn, "no window table is linked: the screen DC has no surface");
        ss_win_dc_query(SS_DESKTOP_HANDLE, &q);
        t->lid = 0;
        t->clip.x0 = 0;
        t->clip.y0 = 0;
        t->clip.x1 = q.root_cx;
        t->clip.y1 = q.root_cy;
        t->org[0] = t->org[1] = 0;
        t->ext[0] = q.root_cx;
        t->ext[1] = q.root_cy;
        return target_surface(t, &gi, &q, why, whyn);
    }
    default:
        break;
    }
    snprintf(why, whyn, "%s is not a live DC of this runtime (NULL, deleted, a number never issued or another kind of handle): ERROR_INVALID_HANDLE (assumption)", role);
    *err = SS_W32_ERR_INVALID_HANDLE;
    return 0;
}

/* Issue #3046: a target that cannot be drawn on is warned once (ss_warn_once) and sets the last error; the caller answers its failure value. */
static void target_refused(const char *api, const char *why, uint32_t err)
{
    ss_warn_once(api, why);
    ss_set_last_error(err);
}

static int get_target0(const char *api, const char *pre, uint64_t h, const char *role, target *t)
{
    char why[420];
    uint32_t err;

    if (target_try(api, pre, h, role, t, why, sizeof why, &err)) return 1;
    target_refused(api, why, err);
    return 0;
}

/* Decision 0126: the application-defined clip region of the DC `dc` (device units of the DC: the origin of the DC in its surface is added) intersected with the visible rectangle of the target: `has_app_clip` and the
 * pieces. A region with no piece (an empty one) leaves nothing to draw. `dc` is NULL for a window itself: the visible region alone is the clip. */
static int apply_app_clip(const gdi_dc *dc, target *t, char *why, size_t whyn)
{
    uint32_t k;

    t->has_app_clip = 0;
    t->npieces = 0;
    if (!dc || !dc->clip.has) {
        if (t->has_vis) {
            /* decision 0142: the visible region alone is the clip */
            t->has_app_clip = 1;
            for (k = 0; k < t->vis.n; k++) t->pieces[t->npieces++] = t->vis.r[k];
        }
        return 1;
    }
    t->has_app_clip = 1;
    for (k = 0; k < dc->clip.n; k++) {
        ss_rrect r = { (int64_t)dc->clip.r[k].l + t->org[0], (int64_t)dc->clip.r[k].t + t->org[1], (int64_t)dc->clip.r[k].r + t->org[0], (int64_t)dc->clip.r[k].b + t->org[1] };

        ss_r_clip(&r, &t->clip);
        if (ss_r_empty(&r)) continue;
        if (!t->has_vis) {
            t->pieces[t->npieces++] = r;
            continue;
        }
        /* decision 0142: the application-defined piece cut by each piece of the visible region (both are disjoint sets, so the cuts are disjoint) */
        for (uint32_t v = 0; v < t->vis.n; v++) {
            ss_rrect q = r;

            ss_r_clip(&q, &t->vis.r[v]);
            if (ss_r_empty(&q)) continue;
            if (t->npieces == SS_VISRGN_MAX) return target_fail(why, whyn, "the application-defined clipping region cut by the visible region of the window has more pieces than this runtime keeps (decision 0142)");
            t->pieces[t->npieces++] = q;
        }
    }
    return 1;
}

/* The DC whose application-defined clipping region applies to the target of `h`: a memory DC, or the attribute state of a window / screen DC. */
static gdi_dc *app_clip_dc(uint64_t h)
{
    gdi_dc *dc = NULL;

    if (dc_class(h, &dc) != DCK_MEM) dc = screen_state("pixel", h);
    return dc;
}

static int get_target(const char *api, const char *pre, uint64_t h, const char *role, target *t)
{
    char why[420];

    if (!get_target0(api, pre, h, role, t)) return 0;
    if (apply_app_clip(app_clip_dc(h), t, why, sizeof why)) return 1;
    target_refused(api, why, SS_W32_ERR_NOT_SUPPORTED);
    return 0;
}

/* The target of the Direct2D / GDI+ calls (ss_d2d.c, ss_gdiplus.c): the DC `h`, or with `hwnd` the window `h` itself. It has the clip of the drawing calls of this file (the visible region of
 * a window, decision 0142, and the application-defined region, decision 0126): the pieces in out->pieces when out->has_pieces, else the rectangle out->clip. A DC that cannot be drawn on
 * answers 0 with the reason warned once (ss_warn_once); only an out-of-memory stops the run. */
int ss_gdi_gfx_target(uint64_t h, int hwnd, ss_gfx_target *out)
{
    static const char api[] = "ss_gdi_gfx_target";
    target t;
    ss_gdc_info gi;
    char why[420];

    memset(out, 0, sizeof *out);
    if (hwnd) {
        memset(&gi, 0, sizeof gi);
        memset(&t, 0, offsetof(target, vis));
        t.vis.n = 0;
        gi.kind = SS_GDC_K_WINDOW;
        gi.hwnd = h;
        if (!target_window(&gi, &t, why, sizeof why)) {
            target_refused(api, why, SS_W32_ERR_NOT_SUPPORTED);
            return 0;
        }
    } else if (!get_target0(api, "the DC", h, "the DC", &t)) {
        return 0;
    }
    if (!apply_app_clip(hwnd ? NULL : app_clip_dc(h), &t, why, sizeof why)) {
        target_refused(api, why, SS_W32_ERR_NOT_SUPPORTED);
        return 0;
    }
    if (!t.is_window && !ss_r_direct(&t.s)) return 0;
    if (t.is_window && (!t.s.width || !t.s.height)) return 0;
    out->surf = t.s;
    out->clip = t.hidden ? (ss_rrect){0} : t.clip;
    out->x = t.org[0];
    out->y = t.org[1];
    out->lid = t.lid;
    out->window = t.is_window;
    out->width = t.ext[0] > 0 ? (uint32_t)t.ext[0] : 0u;
    out->height = t.ext[1] > 0 ? (uint32_t)t.ext[1] : 0u;
    out->has_pieces = t.has_app_clip;
    out->npieces = t.npieces;
    memcpy(out->pieces, t.pieces, sizeof t.pieces[0] * t.npieces);
    return 1;
}

uint32_t ss_gdi_gfx_clip(const ss_gfx_target *t, const ss_rrect **list)
{
    if (!t->has_pieces) {
        *list = &t->clip;
        return 1;
    }
    *list = t->pieces;
    return t->npieces;
}

int ss_gdi_gfx_inside(const ss_gfx_target *t, int64_t x, int64_t y)
{
    if (!t->has_pieces) return 1;
    for (uint32_t i = 0; i < t->npieces; i++)
        if (x >= t->pieces[i].x0 && x < t->pieces[i].x1 && y >= t->pieces[i].y0 && y < t->pieces[i].y1) return 1;
    return 0;
}

/* The attribute state of the DC of a target: a memory DC's, or the screen state of a window / screen DC (ss_gdi.c keeps one for every live GetDC handle: the attribute calls made it, or the defaults). */
static gdi_dc *target_attrs(uint64_t h)
{
    gdi_dc *dc = NULL;

    if (dc_class(h, &dc) == DCK_MEM) return dc;
    return screen_state("pixel", h);
}

static void mode_check(const char *api, const char *pre, const gdi_dc *dc, const char *role)
{
    char why[200];

    if (dc->map_mode != SS_GDI_MM_TEXT) {
        snprintf(why, sizeof why, "%s is in mapping mode %u, not MM_TEXT: the extents of the other modes are not on the pages", role, (unsigned)dc->map_mode);
        pixel_stop(api, pre, why);
    }
}

/* The device point of the logical point (x, y) of the DC in surface coordinates: Dx = Lx - WOx + VOx (MM_TEXT, decision 0111) plus the origin of the DC in its surface. */
static ss_rrect dev_rect(const gdi_dc *dc, const target *t, int64_t x, int64_t y, int64_t w, int64_t h)
{
    ss_rrect r;

    r.x0 = x - dc->worg[0] + dc->vorg[0] + t->org[0];
    r.y0 = y - dc->worg[1] + dc->vorg[1] + t->org[1];
    r.x1 = r.x0 + w;
    r.y1 = r.y0 + h;
    return r;
}

/* The clip pieces of a target: without an application-defined clipping region the one visible rectangle, with one the pieces of the region inside it (disjoint, the normal form of decision 0123: a pixel is drawn at most
 * once, which a XOR or an invert needs). EACH_CLIP runs a statement once per piece with CL_ naming the piece. A copy inside ONE surface that spans several pieces (the source read after the destination was written) is
 * not exact when the pieces are visited one after the other; the pieces are visited in order and the case is stated in the decision (S-clip-overlap). */
static uint32_t clip_pieces(const target *t, const ss_rrect **list)
{
    if (!t->has_app_clip) {
        *list = &t->clip;
        return 1;
    }
    *list = t->pieces;
    return t->npieces;
}

/* a point of the target's clip: inside the rectangle and, when there are pieces (an application-defined region or the visible region of a window that is not one rectangle), inside one of them (decision 0142: GetPixel and
 * SetPixel used the rectangle only) */
static int target_has_point(const target *t, int64_t x, int64_t y)
{
    if (x < t->clip.x0 || x >= t->clip.x1 || y < t->clip.y0 || y >= t->clip.y1) return 0;
    if (!t->has_app_clip) return 1;
    for (uint32_t i = 0; i < t->npieces; i++)
        if (x >= t->pieces[i].x0 && x < t->pieces[i].x1 && y >= t->pieces[i].y0 && y < t->pieces[i].y1) return 1;
    return 0;
}

#define EACH_CLIP(T, ...) do { const ss_rrect *cl_; uint32_t nc_ = clip_pieces(&(T), &cl_); for (uint32_t ci_ = 0; ci_ < nc_; ci_++) { const ss_rrect *CL_ = &cl_[ci_]; __VA_ARGS__; } } while (0)

/* The pixels were written by `api`: a window surface records it (and the first non-background pixel is the evidence). The first write of a window that is not visible is discarded and counted instead. */
static int target_live(const char *api, const target *t)
{
    if (t->is_window && t->hidden) {
        ss_raster_discarded(api, t->lid);
        if (t->hwnd && ss_win_lock_attempted) ss_win_lock_attempted(t->hwnd);       /* LockWindowUpdate: the extent of the attempt is recorded, the unlock invalidates it */
        return 0;
    }
    return 1;
}


static void target_wrote(const char *api, const target *t, ss_rrect r, uint64_t n)
{
    if (t->is_window && n) {
        ss_rrect c = t->clip;

        ss_r_clip(&r, &c);
        ss_raster_wrote(ss_raster_surface_peek(t->lid), r, api);
    }
}

/* Decision 0245 (alpha2): the plain copies into a WINDOW surface compare what they write (ss_raster.c, ss_r_changed): blit_begin before the ss_r_blit calls, blit_end before target_wrote. A copy that left the surface as it was
 * (the guest draws the same picture again) reports 0 pixels, so the compositor is not told; one that changed it reports the rows that differed. A memory DC is not compared (nothing is told to anyone about it). */
static int blit_begin(const target *t)
{
    if (!t->is_window) return 0;
    ss_r_changed_begin();
    return 1;
}
static int blit_begin_rect(const target *t)
{
    if (!t->is_window) return 0;
    if (ss_desk_is_scene_mode && ss_desk_is_scene_mode()) {
        ss_r_diff_begin();
        return 2;
    }
    ss_r_changed_begin();
    return 1;
}
static void blit_end(int begun, ss_rrect *dr, uint64_t *n)
{
    ss_rrect w = *dr;

    if (!begun) return;
    if (!ss_r_changed(&w)) *n = 0;
    else *dr = w;
}
static void blit_finish(int chk, const char *api, const target *t, ss_rrect dr, uint64_t n)
{
    if (chk == 2) {
        ss_rrect rects[SS_R_DIFF_MAX];
        int nr = ss_r_diff_end(rects, SS_R_DIFF_MAX);

        if (nr < 0) {
            target_wrote(api, t, dr, n);
        } else {
            for (int k = 0; k < nr; k++) target_wrote(api, t, rects[k], 1u);
        }
        return;
    }
    blit_end(chk, &dr, &n);
    target_wrote(api, t, dr, n);
}

/* The colour of a brush: a live solid brush made by CreateBrushIndirect or CreateSolidBrush; the stock brushes WHITE_BRUSH, LTGRAY_BRUSH, GRAY_BRUSH, DKGRAY_BRUSH, BLACK_BRUSH are solid (S-stock-brush-colour: the
 * pages give no colours; the Win32 names give white and black, the grays are 0xC0C0C0, 0x808080, 0x404040 as the values of the SDK headers' documentation of the 1990s: a choice); NULL_BRUSH / HOLLOW_BRUSH, a hatched or
 * pattern brush stop (they are in the stop condition (d') of decision 0126). The DEFAULT brush of a DC is WHITE_BRUSH (Display Device Context Defaults: "Brush WHITE_BRUSH"). `*hollow` = 1: the brush paints nothing
 * (NULL_BRUSH: the page "Null brush (equivalent to HOLLOW_BRUSH)"); a hollow brush is valid for PatBlt and FillRect and leaves the destination unchanged (S-hollow-fill). */
static uint32_t brush_color(const char *api, const char *pre, uint64_t hbr, int hbr_is_arg, int *hollow)
{
    gdi_obj *o = live_obj(hbr);

    *hollow = 0;
    if (hbr_is_arg && hbr >= 1u && hbr <= SS_GDI_SYS_COLOR_COUNT) return sys_colors[hbr - 1u];       /* a system colour index plus 1 (FillRect page; the table of decision 0123) */
    if (!o) {
        if (hbr_is_arg) {
            char epre[120];
            snprintf(epre, sizeof epre, "%s (hbr 0x%" PRIx64 ")", pre, hbr);
            pixel_stop(api, epre, "hbr is not a live brush of this runtime nor a system colour index plus 1 (0 to 30)");
        }
        pixel_stop(api, pre, "the brush selected into the DC is gone");
    }
    switch (o->kind) {
    case SS_GDI_KIND_BRUSH:
        if (o->u[0] == SS_GDI_BS_PATTERN) pixel_stop(api, pre, "the brush is a pattern brush (CreatePatternBrush): the pixels of a pattern fill are not implemented (decision 0132, S-patternbrush)");
        if (o->u[0] != SS_GDI_BS_SOLID) {
            *hollow = 1;
            return 0;
        }
        return o->u[1];
    case SS_GDI_KIND_STOCK_BRUSH:
        if (o->fmt == SS_GDI_STOCK_NULL_BRUSH) {
            *hollow = 1;
            return 0;
        }
        switch (o->fmt) {
        case 0: return 0xFFFFFFu;
        case 1: return 0xC0C0C0u;
        case 2: return 0x808080u;
        case 3: return 0x404040u;
        default: return 0x000000u;
        }
    case SS_GDI_KIND_DEFAULT:
        if (o->fmt == SS_GDI_DEFAULT_BRUSH) return 0xFFFFFFu;
        pixel_stop(api, pre, "the handle is not a brush");
    default: pixel_stop(api, pre, "the handle is not a brush");
    }
}

/* ---- the raster-operation argument ---- */

/* Validate the guest's ROP before looking up any drawing surfaces. */
static int ternary(const char *api, uint32_t rop, int has_source, uint32_t *idx)
{
    const char *why;

    if (!ss_r_rop3_valid(rop & ~UINT32_C(0x40000000), idx))
        why = "unknown ternary raster-operation code: ERROR_INVALID_PARAMETER";
    else if (!has_source && ss_r_idx_uses_source(*idx))
        why = "the raster operation requires a source: ERROR_INVALID_PARAMETER";
    else
        return 1;

    ss_set_last_error(SS_GDI_ERROR_INVALID_PARAMETER_);
    ss_warn_once(api, why);
    return 0;
}

/* The pattern colour of a ternary operation that uses the brush, taken from the brush selected into the DC. A hollow brush with a pattern operation: nothing is painted (S-hollow-fill). */
static int pattern_of(const char *api, const char *pre, uint32_t idx, const gdi_dc *dc, uint32_t *pat)
{
    int hollow;

    *pat = 0;
    if (!ss_r_idx_uses_pattern(idx)) return 1;
    *pat = brush_color(api, pre, dc->brush, 0, &hollow);
    return !hollow;
}

static void fill_check(const char *api, const char *pre, const target *t, const char *role)
{
    char why[200];

    if (t->hidden) return;
    if (!ss_r_writable(&t->s)) {
        snprintf(why, sizeof why, "%s: the pixel format is not a 24- or 32-bit RGB form or a monochrome one: the colour-to-pixel mapping of the other forms (palette index, 5-5-5 / 5-6-5) is not on the pages", role);
        pixel_stop(api, pre, why);
    }
}

static int source_ok(const char *api, const char *pre, const target *t, const char *role)
{
    char why[200];

    if (!ss_r_readable(&t->s)) {
        snprintf(why, sizeof why, "%s has a pixel format that cannot be read (16 bits per pixel: the 5-5-5 and 5-6-5 layouts have no page for the conversion to a colour)", role);
        pixel_stop(api, pre, why);
    }
    return 1;
}

/* gdi32!BitBlt: BOOL f(HDC hdc rcx, int x edx, int y r8d, int cx r9d, int cy [5], HDC hdcSrc [6], int x1 [7], int y1 [8], DWORD rop [9]). Learn (BitBlt): "performs a bit-block transfer of the color data corresponding
 * to a rectangle of pixels from the specified source device context into a destination device context"; rop is "a raster-operation code" (the 256 of the Ternary Raster Operations page; CAPTUREBLT "Includes any windows
 * that are layered on top of your window", NOMIRRORBITMAP); "BitBlt only does clipping on the destination DC"; "If the color formats of the source and destination device contexts do not match, the BitBlt function
 * converts the source color format to match the destination format"; the return value is nonzero on success. Answered (decision 0126): any of the 256 codes; the destination is a memory DC or a window / screen DC (above);
 * the source is a memory DC or a window / screen DC (it reads the surface of its top-level window); both in MM_TEXT. A source rectangle (cx, cy) that is not inside the source bitmap or surface: the part outside is not
 * read: the destination pixels that would take it are left unchanged (S-source-outside: the page says only that clipping is done on the destination; the colour of a pixel outside the source is not on the pages). A negative
 * cx or cy: failure, 0 (S-negative-extent: the page says nothing; the guest never does it). The unused byte of a 32-bit pixel follows decision 0111. A pattern operation uses the brush selected into the destination DC
 * (solid brushes only). */
static void blit_call(const char *api, const char *pre, uint64_t hdst, int64_t x, int64_t y, int64_t cx, int64_t cy, uint64_t hsrc, int64_t x1, int64_t y1, uint32_t rop, int stretch, int64_t sw, int64_t sh)
{
    target td, ts;
    gdi_dc *dd, *sd;
    ss_rrect dr, sr;
    int chk = 0;   /* decision 0245: ss_r_changed_begin was called */
    uint32_t idx, pat = 0;
    uint64_t n = 0;
    int us;

    if (!ternary(api, rop, 1, &idx)) {
        R[0] = 0;
        return;
    }
    us = ss_r_idx_uses_source(idx);
    if (!get_target(api, pre, hdst, "hdc", &td)) { R[0] = 0; return; }
    dd = target_attrs(hdst);
    mode_check(api, pre, dd, "hdc");
    fill_check(api, pre, &td, "hdc");
    if (us) {
        if (!get_target(api, pre, hsrc, "hdcSrc", &ts)) { R[0] = 0; return; }
        sd = target_attrs(hsrc);
        mode_check(api, pre, sd, "hdcSrc");
        source_ok(api, pre, &ts, "hdcSrc");
    } else {
        memset(&ts, 0, sizeof ts);
        sd = dd;
    }
    if (!pattern_of(api, pre, idx, dd, &pat)) {
        R[0] = 1;
        return;
    }
    /* decision 0126 (S-mono-convert): the colours of the conversion between a monochrome and a colour surface are the text colour (zero bits: "foreground") and the background colour (one bits) of the DC with colour. The DC with
     * colour is the destination for a monochrome source and the source for a monochrome destination (the page StretchBlt: "The foreground and background colors of the device context with color are used"). */
    if (us && ts.s.bpp == 1 && td.s.bpp != 1) {
        ts.s.conv_set = 1;
        ts.s.conv_fg = dd->text;
        ts.s.conv_bg = dd->bk;
    }
    if (us && td.s.bpp == 1 && ts.s.bpp != 1) {
        td.s.mono_key_set = 1;
        td.s.mono_key = sd->bk;
    }
    if (cx < 0 || cy < 0 || (stretch && (sw == 0 || sh == 0) && us)) {
        if (!stretch) {
            ss_set_last_error(SS_GDI_ERROR_INVALID_PARAMETER_);
            R[0] = 0;
            return;
        }
    }
    if (!target_live(api, &td)) {
        R[0] = 1;
        return;
    }
    dr = dev_rect(dd, &td, x, y, cx, cy);
    if (!stretch) {
        sr = us ? dev_rect(sd, &ts, x1, y1, cx, cy) : dr;
        if (cx == 0 || cy == 0) {
            R[0] = 1;
            return;
        }
        if (us) {
            /* the part of the source rectangle outside the source (or outside its visible part: the window case) is not read: the destination keeps its pixels there (S-source-outside) */
            ss_rrect srcbounds = ts.is_window ? ts.clip : ss_r_bounds(&ts.s), in = sr, dest_in;

            ss_r_clip(&in, &srcbounds);
            if (ss_r_empty(&in)) {
                R[0] = 1;
                return;
            }
            dest_in.x0 = dr.x0 + (in.x0 - sr.x0);
            dest_in.y0 = dr.y0 + (in.y0 - sr.y0);
            dest_in.x1 = dest_in.x0 + (in.x1 - in.x0);
            dest_in.y1 = dest_in.y0 + (in.y1 - in.y0);
            n = 0;
            chk = blit_begin_rect(&td);
            EACH_CLIP(td, n += ss_r_blit(&td.s, CL_, dest_in.x0, dest_in.y0, in.x1 - in.x0, in.y1 - in.y0, &ts.s, in.x0, in.y0, idx, pat));
            dr = dest_in;
        } else {
            n = 0;
            EACH_CLIP(td, n += ss_r_rop_rect(&td.s, CL_, dr, idx, pat));
        }
    } else {
        ss_rrect sr2;
        int64_t ssx = x1, ssy = y1;

        sr2 = us ? dev_rect(sd, &ts, ssx, ssy, sw, sh) : dr;
        if (cx == 0 || cy == 0 || (us && (sw == 0 || sh == 0))) {
            R[0] = 1;
            return;
        }
        if (us) {
            int64_t lx = sw < 0 ? sr2.x0 + sw : sr2.x0, ly = sh < 0 ? sr2.y0 + sh : sr2.y0, ex = sw < 0 ? sr2.x0 : sr2.x0 + sw, ey = sh < 0 ? sr2.y0 : sr2.y0 + sh;
            ss_rrect srcbounds = ts.is_window ? ts.clip : ss_r_bounds(&ts.s);

            if (lx < srcbounds.x0 || ly < srcbounds.y0 || ex > srcbounds.x1 || ey > srcbounds.y1)
                pixel_stop(api, pre, "the source rectangle is not inside the source: a stretched copy of a partly missing source has no rule on the pages (BitBlt clips the destination only)");
            n = 0;
            /* decision 0126: the same size and the same direction is a plain copy (BitBlt's path: a SRCCOPY between two surfaces of one format is a byte copy, the unused byte of a 32-bit pixel included, decision 0111);
             * a different size or a mirror is stretched (S-stretch-groups) */
            if ((cx < 0 ? -cx : cx) == (sw < 0 ? -sw : sw) && (cy < 0 ? -cy : cy) == (sh < 0 ? -sh : sh) && (cx < 0) == (sw < 0) && (cy < 0) == (sh < 0)) {
                chk = blit_begin_rect(&td);
                EACH_CLIP(td, n += ss_r_blit(&td.s, CL_, cx < 0 ? dr.x0 + cx : dr.x0, cy < 0 ? dr.y0 + cy : dr.y0, cx < 0 ? -cx : cx, cy < 0 ? -cy : cy, &ts.s, sw < 0 ? sr2.x0 + sw : sr2.x0, sh < 0 ? sr2.y0 + sh : sr2.y0, idx, pat));
            } else {
                EACH_CLIP(td, n += ss_r_stretch(&td.s, CL_, dr.x0, dr.y0, cx, cy, &ts.s, sr2.x0, sr2.y0, sw, sh, idx, pat, dd->stretch));
            }
        } else {
            n = 0;
            EACH_CLIP(td, n += ss_r_rop_rect(&td.s, CL_, dr, idx, pat));
        }
    }
    blit_finish(chk, api, &td, dr, n);
    R[0] = 1;
}

void ss_imp_BitBlt(void)
{
    static const char api[] = "BitBlt";
    int32_t x = (int32_t)(uint32_t)R[2], y = (int32_t)(uint32_t)R[8], cx = (int32_t)(uint32_t)R[9], cy = (int32_t)(uint32_t)ss_arg(5);
    int32_t x1 = (int32_t)(uint32_t)ss_arg(7), y1 = (int32_t)(uint32_t)ss_arg(8);
    uint32_t rop = (uint32_t)ss_arg(9);

    ss_gdi_check_thread(api);
    blit_call(api, "pixel transfer between DCs", R[1], x, y, cx, cy, ss_arg(6), x1, y1, rop, 0, 0, 0);
}

/* AlphaBlend applies the BLENDFUNCTION formula to RGB and, when the destination has alpha, to A too. Without AC_SRC_ALPHA the source has no per-pixel alpha (CHOICE: use opaque source alpha before applying SCA).
 * With AC_SRC_ALPHA, reuse the desktop compositor's premultiplied over for each channel. CHOICE: round to nearest and keep the unused fourth byte of a BGRX-only destination. */
static uint32_t alpha_px(uint32_t s, uint32_t d, uint32_t sca, int premul, int dst_alpha)
{
    uint32_t a = premul ? s >> 24 : 255u, out = 0, c;

    for (c = 0; c < 24; c += 8) {
        uint32_t sv = (s >> c) & 0xFFu, dv = (d >> c) & 0xFFu, v;

        if (premul) v = ss_desk_over_premul_byte(sv, dv, a, sca);
        else v = (sv * sca + dv * (255u - sca) + 127u) / 255u;
        out |= v << c;
    }
    if (dst_alpha) return out | (ss_desk_over_premul_byte(a, d >> 24, a, sca) << 24);
    return out | (d & 0xFF000000u);
}

/* Read a direct pixel without reading the next pixel or the padding of a 24-bit row. */
static uint32_t alpha_read_px(const uint8_t *p, uint32_t bytes)
{
    uint32_t v = p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16);

    if (bytes == 4) v |= (uint32_t)p[3] << 24;
    return v;
}

static void alpha_fail(void)
{
    ss_set_last_error(SS_GDI_ERROR_INVALID_PARAMETER_);   /* CHOICE: the page names no error code for AlphaBlend's FALSE (as ss_layered.c's S-ulw-error-*) */
    R[0] = 0;
}

/* msimg32!AlphaBlend (Issue #1820): BOOL f(HDC hdcDest rcx, int xoriginDest edx, int yoriginDest r8d, int wDest r9d, int hDest [5], HDC hdcSrc [6], int xoriginSrc [7], int yoriginSrc [8], int wSrc [9], int hSrc [10],
 * BLENDFUNCTION ftn [11], passed by value: BlendOp, BlendFlags, SourceConstantAlpha and AlphaFormat are the bytes of its low 32 bits, from the low byte up). Learn (AlphaBlend): "displays bitmaps that have transparent or
 * semitransparent pixels"; TRUE on success, FALSE on failure. The rules of the page: a negative width or height fails; the source rectangle must lie completely inside the source; the same surface with overlapping rectangles fails;
 * the source is stretched to the destination rectangle (COLORONCOLOR, the only mode the page keeps); no mirroring. BLENDFUNCTION (ss_layered.c): BlendOp AC_SRC_OVER only, BlendFlags zero, and AC_SRC_ALPHA needs a 32-bit source.
 * FALSE for these and for the rules above, with ERROR_INVALID_PARAMETER (CHOICE: the page gives no error code). An AlphaFormat bit the pages do not define, and a source or destination that is not a direct 24- or 32-bit surface, stop by name.
 * The DCs' origins (SetWindowOrgEx, SetViewportOrgEx) and the surface origin of a window DC are applied as in BitBlt (dev_rect); a DC that is not in MM_TEXT stops by name (mode_check, decision 0126). Destination column i reads source
 * column i * wSrc / wDest (CHOICE: the page gives no sample positions; i counts from the left edge of the whole destination rectangle, so a part clipped away does not move the source). CHOICE for zero extents: an empty source fails,
 * a valid source onto an empty destination succeeds. A hidden destination discards a valid draw as in ss_gdi_dc_blend32 (CHOICE). The written rectangle is reported as in ss_gdi_dc_blend32. */
void ss_imp_AlphaBlend(void)
{
    static const char api[] = "AlphaBlend";
    static const char pre[] = "msimg32 AlphaBlend";
    uint64_t hdst = R[1], hsrc = ss_arg(6), ftn = ss_arg(11);
    int64_t xd = (int32_t)(uint32_t)R[2], yd = (int32_t)(uint32_t)R[8], wd = (int32_t)(uint32_t)R[9], hd = (int32_t)(uint32_t)ss_arg(5);
    int64_t xs = (int32_t)(uint32_t)ss_arg(7), ys = (int32_t)(uint32_t)ss_arg(8), ws = (int32_t)(uint32_t)ss_arg(9), hs = (int32_t)(uint32_t)ss_arg(10);
    uint32_t op = (uint32_t)ftn & 0xFFu, flags = ((uint32_t)ftn >> 8) & 0xFFu, sca = ((uint32_t)ftn >> 16) & 0xFFu, afmt = ((uint32_t)ftn >> 24) & 0xFFu;
    int premul;
    gdi_dc *dd, *sd;
    ss_rrect rd, rs, srcbounds;
    target td, ts;

    ss_gdi_check_thread(api);
    if (flags != 0 || op != SS_AC_SRC_OVER) {
        alpha_fail();
        return;
    }
    if (afmt & ~SS_AC_SRC_ALPHA) pixel_stop(api, pre, "AlphaFormat has a bit other than AC_SRC_ALPHA: the pages define no other value");
    if (wd < 0 || hd < 0 || ws < 0 || hs < 0) {
        alpha_fail();
        return;
    }
    premul = afmt == SS_AC_SRC_ALPHA;
    if (!get_target(api, pre, hdst, "hdcDest", &td)) { R[0] = 0; return; }
    if (!get_target0(api, pre, hsrc, "hdcSrc", &ts)) { R[0] = 0; return; }
    dd = target_attrs(hdst);
    mode_check(api, pre, dd, "hdcDest");
    sd = target_attrs(hsrc);
    mode_check(api, pre, sd, "hdcSrc");
    /* a window with no area has no surface (get_target0): its source rectangle is not inside it */
    if (!ts.s.bits || ws == 0 || hs == 0 || (premul && ts.s.bpp != 32)) {
        alpha_fail();
        return;
    }
    if (!ss_r_direct(&ts.s)) pixel_stop(api, pre, "the source is not a direct 24- or 32-bit surface: its conversion to the destination format is not modelled");
    rd = dev_rect(dd, &td, xd, yd, wd, hd);
    rs = dev_rect(sd, &ts, xs, ys, ws, hs);
    srcbounds = ss_r_bounds(&ts.s);
    if (rs.x0 < srcbounds.x0 || rs.y0 < srcbounds.y0 || rs.x1 > srcbounds.x1 || rs.y1 > srcbounds.y1) {
        alpha_fail();
        return;
    }
    if (wd == 0 || hd == 0) {
        R[0] = 1;
        return;
    }
    if (td.s.bits == ts.s.bits && rd.x0 < rs.x1 && rs.x0 < rd.x1 && rd.y0 < rs.y1 && rs.y0 < rd.y1) {
        alpha_fail();
        return;
    }
    if (!target_live(api, &td)) {
        R[0] = 1;
        return;
    }
    if (!ss_r_direct(&td.s)) pixel_stop(api, pre, "the destination is not a direct 24- or 32-bit surface: its conversion from the source format is not modelled");
    {
        ss_rrect dr = rd, c = ss_r_bounds(&td.s), bnd = { 0, 0, 0, 0 };
        uint32_t db = td.s.bpp / 8u, sb = ts.s.bpp / 8u;
        /* CHOICE: 32-bit DIBs and extended-frame surfaces carry alpha; ordinary window surfaces and DDBs are BGRX. */
        int dst_alpha = db == 4 && td.s.keep_x;
        uint64_t n = 0;
        int have = 0;
        int64_t i, j;

        /* only the destination pixels inside the surface and the clip are visited (a huge wDest or hDest costs its visible part); i and j stay the indexes in the whole rectangle, so the source of a pixel does not move */
        ss_r_clip(&c, &td.clip);
        ss_r_clip(&dr, &c);
        for (j = dr.y0 - rd.y0; j < dr.y1 - rd.y0; j++) {
            int64_t dy = rd.y0 + j, sy = rs.y0 + j * hs / hd;

            for (i = dr.x0 - rd.x0; i < dr.x1 - rd.x0; i++) {
                int64_t dx = rd.x0 + i, sx = rs.x0 + i * ws / wd;
                uint8_t *p;
                const uint8_t *s;
                uint32_t d;

                if (!target_has_point(&td, dx, dy)) continue;
                p = ss_r_row(&td.s, (uint32_t)dy) + db * (size_t)dx;
                s = ss_r_row(&ts.s, (uint32_t)sy) + sb * (size_t)sx;
                d = alpha_px(alpha_read_px(s, sb), alpha_read_px(p, db), sca, premul, dst_alpha);
                memcpy(p, &d, db);
                n++;
                if (!have) { bnd.x0 = dx; bnd.y0 = dy; bnd.x1 = dx + 1; bnd.y1 = dy + 1; have = 1; }
                if (dx < bnd.x0) bnd.x0 = dx;
                if (dy < bnd.y0) bnd.y0 = dy;
                if (dx + 1 > bnd.x1) bnd.x1 = dx + 1;
                if (dy + 1 > bnd.y1) bnd.y1 = dy + 1;
            }
        }
        if (n) target_wrote(api, &td, bnd, n);
    }
    R[0] = 1;
}

/* Decision 0319 section 14 (alpha1, PROVISIONAL): the 32-bit pixels of a rectangle of a DC, for the drag image of ImageList_DragEnter / DragMove / DragShowNolock (ss_imagelist.c). Device units of the DC (a window DC from
 * GetDCEx: its origin; a memory DC: its bitmap). Only the part inside what a drawing call reaches through this DC (the visible region, the clip) is read or written: `valid[j * w + i]` = 1 for such a pixel. ss_gdi_dc_blend32:
 * the pixels are first saved (`saved`, the 32 bits of the surface including the unused fourth byte), then `argb` (B, G, R, A bytes, straight alpha; NULL: nothing is drawn) is laid over them with the alpha A * alpha_const / 255
 * (src-over: out = (src * a + dst * (255 - a)) / 255 per colour byte); the fourth byte of the surface is kept. ss_gdi_dc_put32 writes `px` (32 bits as they are) where valid is 1: the restore of the saved background. Both
 * return 0 for a target that is not a 32-bit surface that can be written (the caller stops by name), 1 otherwise (also for a window that is not visible: nothing is read or written, valid is all 0). */
int ss_gdi_dc_blend32(const char *api, uint64_t hdc, int32_t x, int32_t y, int32_t w, int32_t h, const uint32_t *argb, uint32_t alpha_const, uint32_t *saved, uint8_t *valid)
{
    target t;
    int32_t i, j;
    uint64_t n = 0;
    ss_rrect bnd = { 0, 0, 0, 0 };
    int have = 0;

    if (w <= 0 || h <= 0) return 1;
    if (valid) memset(valid, 0, (size_t)w * (size_t)h);
    if (!get_target(api, "drawing the drag image", hdc, "hdc", &t)) return 1;
    if (!target_live(api, &t)) return 1;
    if (!ss_r_direct(&t.s) || t.s.bpp != 32) return 0;
    for (j = 0; j < h; j++) {
        for (i = 0; i < w; i++) {
            int64_t sx = (int64_t)x + i + (t.is_window ? t.org[0] : 0), sy = (int64_t)y + j + (t.is_window ? t.org[1] : 0);
            uint8_t *p;
            uint32_t d;
            size_t k = (size_t)j * (size_t)w + (size_t)i;

            if (sx < 0 || sy < 0 || sx >= (int64_t)t.s.width || sy >= (int64_t)t.s.height || !target_has_point(&t, sx, sy)) continue;
            p = ss_r_row(&t.s, (uint32_t)sy) + 4u * (size_t)sx;
            memcpy(&d, p, 4);
            if (saved) saved[k] = d;
            if (valid) valid[k] = 1;
            if (argb) {
                uint32_t a = ((argb[k] >> 24) & 0xFFu) * alpha_const / 255u, c;

                if (a != 0) {
                    for (c = 0; c < 3; c++) {
                        uint32_t sv = (argb[k] >> (8u * c)) & 0xFFu, dv = p[c];

                        p[c] = (uint8_t)((sv * a + dv * (255u - a) + 127u) / 255u);
                    }
                    n++;
                    if (!have) { bnd.x0 = sx; bnd.y0 = sy; bnd.x1 = sx + 1; bnd.y1 = sy + 1; have = 1; }
                    if (sx < bnd.x0) bnd.x0 = sx;
                    if (sy < bnd.y0) bnd.y0 = sy;
                    if (sx + 1 > bnd.x1) bnd.x1 = sx + 1;
                    if (sy + 1 > bnd.y1) bnd.y1 = sy + 1;
                }
            }
        }
    }
    if (n) target_wrote(api, &t, bnd, n);
    return 1;
}

int ss_gdi_dc_put32(const char *api, uint64_t hdc, int32_t x, int32_t y, int32_t w, int32_t h, const uint32_t *px, const uint8_t *valid)
{
    target t;
    int32_t i, j;
    uint64_t n = 0;
    ss_rrect bnd = { 0, 0, 0, 0 };
    int have = 0;

    if (w <= 0 || h <= 0) return 1;
    if (!get_target(api, "restoring the background of the drag image", hdc, "hdc", &t)) return 1;
    if (!target_live(api, &t)) return 1;
    if (!ss_r_direct(&t.s) || t.s.bpp != 32) return 0;
    for (j = 0; j < h; j++) {
        for (i = 0; i < w; i++) {
            int64_t sx = (int64_t)x + i + (t.is_window ? t.org[0] : 0), sy = (int64_t)y + j + (t.is_window ? t.org[1] : 0);
            size_t k = (size_t)j * (size_t)w + (size_t)i;

            if (!valid[k] || sx < 0 || sy < 0 || sx >= (int64_t)t.s.width || sy >= (int64_t)t.s.height || !target_has_point(&t, sx, sy)) continue;
            memcpy(ss_r_row(&t.s, (uint32_t)sy) + 4u * (size_t)sx, &px[k], 4);
            n++;
            if (!have) { bnd.x0 = sx; bnd.y0 = sy; bnd.x1 = sx + 1; bnd.y1 = sy + 1; have = 1; }
            if (sx < bnd.x0) bnd.x0 = sx;
            if (sy < bnd.y0) bnd.y0 = sy;
            if (sx + 1 > bnd.x1) bnd.x1 = sx + 1;
            if (sy + 1 > bnd.y1) bnd.y1 = sy + 1;
        }
    }
    if (n) target_wrote(api, &t, bnd, n);
    return 1;
}

int ss_gdi_blit_bgra(uint64_t hdc, int32_t dx, int32_t dy, int32_t dw, int32_t dh,
                     const uint8_t *bgra, uint32_t img_w, uint32_t img_h,
                     int32_t sx, int32_t sy, int32_t sw, int32_t sh)
{
    static const char api[] = "IPicture::Render";
    static const char pre[] = "rendering a decoded picture onto a DC";
    target t;
    gdi_dc *dc;
    ss_rsurf img;
    ss_rrect dr;
    int chk = 0;
    uint64_t n = 0;

    if (!bgra || img_w == 0 || img_h == 0 || dw == 0 || dh == 0) return 1;
    if (sw <= 0 || sh <= 0 || sx < 0 || sy < 0 ||
        (uint64_t)sx + (uint64_t)sw > (uint64_t)img_w || (uint64_t)sy + (uint64_t)sh > (uint64_t)img_h) return 0;
    ss_gdi_check_thread(api);
    if (!get_target(api, pre, hdc, "hdc", &t)) return 0;
    dc = target_attrs(hdc);
    if (!target_live(api, &t)) return 1;
    if (!ss_r_direct(&t.s)) return 0;
    memset(&img, 0, sizeof img);
    img.bits = (uint8_t *)(uintptr_t)bgra;
    img.width = img_w;
    img.height = img_h;
    img.stride = img_w * 4u;
    img.bpp = 32u;
    img.comp = 0u;
    img.bottom_up = 0;
    img.keep_x = 1;
    dr = dev_rect(dc, &t, dx, dy, dw, dh);
    if (dw == sw && dh == sh && dw > 0 && dh > 0) {
        chk = blit_begin_rect(&t);
        EACH_CLIP(t, n += ss_r_blit(&t.s, CL_, dr.x0, dr.y0, dw, dh, &img, sx, sy, SS_R_SRCCOPY_IDX, 0));
    } else {
        uint32_t mode = dc->stretch ? dc->stretch : SS_GDI_HALFTONE;
        EACH_CLIP(t, n += ss_r_stretch(&t.s, CL_, dr.x0, dr.y0, dw, dh, &img, sx, sy, sw, sh, SS_R_SRCCOPY_IDX, 0, mode));
        /* ss_r_stretch writes BGRX (alpha byte = 0); restore opaque alpha (0xFF) on 32-bit DIB targets
         * to match IPicture::Render opaque bitmap semantics (matching 1:1 ss_r_blit for decoded JPEGs). */
        if (n > 0 && t.s.bpp == 32u && t.s.keep_x) {
            ss_rrect fill = dr;
            ss_rrect sb = ss_r_bounds(&t.s);
            ss_r_clip(&fill, &sb);
            if (!ss_r_empty(&fill)) {
                for (int64_t py = fill.y0; py < fill.y1; py++) {
                    uint8_t *row = ss_r_row(&t.s, (uint32_t)py);
                    for (int64_t px = fill.x0; px < fill.x1; px++) {
                        if (target_has_point(&t, px, py)) row[(size_t)px * 4u + 3u] = 0xFFu;
                    }
                }
            }
        }
    }
    blit_finish(chk, api, &t, dr, n);
    return 1;
}

/* gdi32!PatBlt: BOOL f(HDC hdc rcx, int x edx, int y r8d, int w r9d, int h [5], DWORD rop [6]). Learn (PatBlt): "paints the specified rectangle using the brush that is currently selected into the specified device
 * context. The brush color and the surface color or colors are combined by using the specified raster operation"; PATCOPY, PATINVERT, DSTINVERT, BLACKNESS, WHITENESS; "an operation code that refers to a source
 * rectangle cannot be used" (failure, 0, with ERROR_INVALID_PARAMETER: S-patblt-source); the return value is nonzero on success. Answered: every ternary code that uses no source (the sixteen of the page's table that
 * do not mention S), in MM_TEXT, on any target above. A negative w or h is failure, 0 (S-negative-extent); a zero one paints nothing and returns 1. */
void ss_imp_PatBlt(void)
{
    static const char api[] = "PatBlt";
    static const char pre[] = "painting a rectangle with the selected brush";
    int32_t x = (int32_t)(uint32_t)R[2], y = (int32_t)(uint32_t)R[8], w = (int32_t)(uint32_t)R[9], h = (int32_t)(uint32_t)ss_arg(5);
    uint32_t rop = (uint32_t)ss_arg(6), idx, pat = 0;
    target t;
    gdi_dc *dc;
    ss_rrect r;
    uint64_t n;

    ss_gdi_check_thread(api);
    if (!ternary(api, rop, 0, &idx)) {
        R[0] = 0;
        return;
    }
    if (!get_target(api, pre, R[1], "hdc", &t)) { R[0] = 0; return; }
    dc = target_attrs(R[1]);
    mode_check(api, pre, dc, "hdc");
    fill_check(api, pre, &t, "hdc");
    if (!pattern_of(api, pre, idx, dc, &pat)) {
        R[0] = 1;
        return;
    }
    if (w < 0 || h < 0) {
        ss_set_last_error(SS_GDI_ERROR_INVALID_PARAMETER_);
        R[0] = 0;
        return;
    }
    R[0] = 1;
    if (w == 0 || h == 0 || !target_live(api, &t)) return;
    r = dev_rect(dc, &t, x, y, w, h);
    n = 0;
    EACH_CLIP(t, n += ss_r_rop_rect(&t.s, CL_, r, idx, pat));
    target_wrote(api, &t, r, n);
}

/* user32!FillRect: int f(HDC hDC rcx, const RECT *lprc rdx, HBRUSH hbr r8). Learn (FillRect): "fills a rectangle by using the specified brush. This function includes the left and top borders, but excludes the right
 * and bottom borders"; the rectangle is in logical coordinates; hbr "may be either a handle to a logical brush or a color value" (a system colour index plus 1: "FillRect(hdc, &rect, (HBRUSH) (COLOR_WINDOW+1))"); the
 * return value is nonzero on success. Answered (decision 0126): a solid or stock brush, or COLOR_xxx + 1 for the 31 system colours of decision 0123; any target above; an empty or inverted rectangle paints nothing and
 * returns 1 (a READING of the half-open set). A hollow brush paints nothing (S-hollow-fill). The fill is PATCOPY: the raster operation of the DC (SetROP2) is not used by FillRect (S-fillrect-copy). */
void ss_imp_FillRect(void)
{
    static const char api[] = "FillRect";
    static const char pre[] = "filling a rectangle with a brush";
    uint64_t prc = R[2], hbr = R[8];
    int32_t l, t_, rt, b;
    uint32_t cref;
    int hollow;
    target t;
    gdi_dc *dc;
    ss_rrect r;
    uint64_t n;

    ss_gdi_check_thread(api);
    if (!get_target(api, pre, R[1], "hDC", &t)) { R[0] = 0; return; }
    dc = target_attrs(R[1]);
    mode_check(api, pre, dc, "hDC");
    fill_check(api, pre, &t, "hDC");
    if (prc == 0) {
        ss_warn_once(api, "lprc is NULL: the page does not define it: 0, ERROR_INVALID_PARAMETER (assumption)");
        ss_set_last_error(SS_W32_ERR_INVALID_PARAMETER);
        R[0] = 0;
        return;
    }
    cref = brush_color(api, pre, hbr, 1, &hollow);
    l = (int32_t)(uint32_t)ss_ld(prc, 4);
    t_ = (int32_t)(uint32_t)ss_ld(prc + 4u, 4);
    rt = (int32_t)(uint32_t)ss_ld(prc + 8u, 4);
    b = (int32_t)(uint32_t)ss_ld(prc + 12u, 4);
    R[0] = 1;
    if (hollow || !target_live(api, &t)) return;
    r = dev_rect(dc, &t, l, t_, 0, 0);
    r.x1 = r.x0 + ((int64_t)rt - l);
    r.y1 = r.y0 + ((int64_t)b - t_);
    n = 0;
    EACH_CLIP(t, n += ss_r_rop_rect(&t.s, CL_, r, SS_R_PATCOPY_IDX, cref));
    target_wrote(api, &t, r, n);
}

/* user32!ScrollDC: BOOL f(HDC hDC rcx, int dx edx, int dy r8d, const RECT *lprcScroll r9, const RECT *lprcClip [5], HRGN hrgnUpdate [6], LPRECT lprcUpdate [7]). Decision 0319 (alpha1, PROVISIONAL; PM 07:5x, O9).
 * Learn (ScrollDC): "scrolls a rectangle of bits horizontally and vertically"; dx, dy "in device units" (negative: left, up); lprcScroll "the bits to be scrolled. The only bits affected by the scroll operation are bits in the
 * intersection of this rectangle and the rectangle specified by lprcClip. If lprcScroll is NULL, the entire client area is used"; lprcClip "the only bits that will be painted are the bits that remain inside this rectangle after the
 * scroll operation has been completed. If lprcClip is NULL, the entire client area is used"; hrgnUpdate "the region uncovered by the scrolling process. ScrollDC defines this region; it is not necessarily a rectangle";
 * lprcUpdate "the rectangle bounding the scrolling update region ... in client coordinates, regardless of the mapping mode"; "If lprcUpdate is NULL, the system does not compute the update rectangle. If both hrgnUpdate and
 * lprcUpdate are NULL, the system does not compute the update region"; the return value is nonzero on success. ScrollDC does not invalidate anything (the page: the uncovered region is for the caller to use, e.g. with InvalidateRgn).
 * Model (the same as ScrollWindowEx's ss_win_scroll in ss_win.c, which the Wine 10 probes of docs/0319 section 1.5 fix; for ScrollDC the probes are in section 6.6): the bits that exist are the DC's own clip (the visible region of a window
 * DC with its clip style, and the clipping region of SelectClipRgn: what drawing through this DC reaches); the bits of (scroll rectangle inside them) move by (dx, dy) into (clip rectangle inside them); what the scroll rectangle held
 * there and the move did not cover is the uncovered area. The rectangles are device units of the DC (client coordinates of a client DC); a memory DC's "client area" is its bitmap. A window that is not visible has no bits
 * that exist: nothing moves and the uncovered area is empty. A format that is not a whole number of bytes per pixel (a monochrome bitmap) stops by name. */
void ss_imp_ScrollDC(void)
{
    static const char api[] = "ScrollDC";
    static const char pre[] = "scrolling the bits of a DC";
    uint64_t hdc = R[1], prc_scroll = R[9], prc_clip = ss_arg(5), hrgn = ss_arg(6), prc_update = ss_arg(7);
    int32_t dx = (int32_t)(uint32_t)R[2], dy = (int32_t)(uint32_t)R[8], ox = 0, oy = 0;
    target t;
    ss_rrect kext, sr, cr, bnd;
    ss_visrgn vis, src, dgeo, unc, tmp;
    const ss_rrect *cl;
    uint32_t nc, k, bpp;
    uint64_t npx = 0;
    int chk;

    ss_gdi_check_thread(api);
    if (!get_target(api, pre, hdc, "hDC", &t)) { R[0] = 0; return; }
    if (t.is_window) {
        ss_gdc_info gi;

        ox = t.org[0]; oy = t.org[1];
        if (!ss_gdc_dc_info(hdc, &gi)) pixel_stop(api, pre, "the DC is not live");
        if (gi.kind == SS_GDC_K_SCREEN) kext = t.clip;
        else { kext.x0 = ox; kext.y0 = oy; kext.x1 = (int64_t)ox + gi.cx; kext.y1 = (int64_t)oy + gi.cy; }
    } else {
        kext = ss_r_bounds(&t.s);
    }
    if (prc_scroll != 0) {
        sr.x0 = (int64_t)(int32_t)(uint32_t)ss_ld(prc_scroll, 4) + ox; sr.y0 = (int64_t)(int32_t)(uint32_t)ss_ld(prc_scroll + 4u, 4) + oy;
        sr.x1 = (int64_t)(int32_t)(uint32_t)ss_ld(prc_scroll + 8u, 4) + ox; sr.y1 = (int64_t)(int32_t)(uint32_t)ss_ld(prc_scroll + 12u, 4) + oy;
    } else sr = kext;
    if (prc_clip != 0) {
        cr.x0 = (int64_t)(int32_t)(uint32_t)ss_ld(prc_clip, 4) + ox; cr.y0 = (int64_t)(int32_t)(uint32_t)ss_ld(prc_clip + 4u, 4) + oy;
        cr.x1 = (int64_t)(int32_t)(uint32_t)ss_ld(prc_clip + 8u, 4) + ox; cr.y1 = (int64_t)(int32_t)(uint32_t)ss_ld(prc_clip + 12u, 4) + oy;
    } else cr = kext;
    if (!ss_r_direct(&t.s) || (t.s.bpp & 7u) != 0) pixel_stop(api, pre, "the pixels of this surface (a monochrome or palette format) cannot be moved byte-wise: not modelled");
    bpp = t.s.bpp / 8u;
    memset(&vis, 0, sizeof vis);
    if (!(t.is_window && t.hidden)) {
        nc = clip_pieces(&t, &cl);
        if (nc > SS_VISRGN_MAX) {
            ss_rrect u = cl[0];
            for (k = 1; k < nc; k++) {
                if (cl[k].x0 < u.x0) u.x0 = cl[k].x0;
                if (cl[k].y0 < u.y0) u.y0 = cl[k].y0;
                if (cl[k].x1 > u.x1) u.x1 = cl[k].x1;
                if (cl[k].y1 > u.y1) u.y1 = cl[k].y1;
            }
            if (u.x1 > u.x0 && u.y1 > u.y0) vis.r[vis.n++] = u;
        } else {
            for (k = 0; k < nc; k++) if (cl[k].x1 > cl[k].x0 && cl[k].y1 > cl[k].y0) vis.r[vis.n++] = cl[k];
        }
    }
    src = vis;
    ss_visrgn_intersect_rect(&src, sr);
    dgeo = src;
    for (k = 0; k < dgeo.n; k++) { dgeo.r[k].x0 += dx; dgeo.r[k].x1 += dx; dgeo.r[k].y0 += dy; dgeo.r[k].y1 += dy; }
    ss_visrgn_intersect_rect(&dgeo, cr);
    ss_visrgn_intersect(&dgeo, &vis);
    unc = src;
    ss_visrgn_intersect_rect(&unc, cr);
    for (k = 0; k < dgeo.n; k++) {
        if (!ss_visrgn_subtract(&unc, dgeo.r[k])) {
            ss_rrect ub = ss_visrgn_bounds(&unc);
            unc.n = (ub.x1 > ub.x0 && ub.y1 > ub.y0) ? 1u : 0u;
            if (unc.n) unc.r[0] = ub;
            break;
        }
    }
    if (dgeo.n && (dx != 0 || dy != 0)) {
        uint8_t *buf, *p;
        size_t total = 0;

        for (k = 0; k < dgeo.n; k++) total += (size_t)(dgeo.r[k].x1 - dgeo.r[k].x0) * (size_t)(dgeo.r[k].y1 - dgeo.r[k].y0) * bpp;
        buf = (uint8_t *)malloc(total);
        if (!buf) ss_stop(api, "out of memory");
        bnd = dgeo.r[0];
        p = buf;
        for (k = 0; k < dgeo.n; k++) {          /* gather first, then write: the source and the destination may overlap */
            int64_t y, w = dgeo.r[k].x1 - dgeo.r[k].x0;

            for (y = dgeo.r[k].y0; y < dgeo.r[k].y1; y++) {
                memcpy(p, ss_r_row(&t.s, (uint32_t)(y - dy)) + (size_t)(dgeo.r[k].x0 - dx) * bpp, (size_t)w * bpp);
                p += (size_t)w * bpp;
            }
            if (dgeo.r[k].x0 < bnd.x0) bnd.x0 = dgeo.r[k].x0;
            if (dgeo.r[k].y0 < bnd.y0) bnd.y0 = dgeo.r[k].y0;
            if (dgeo.r[k].x1 > bnd.x1) bnd.x1 = dgeo.r[k].x1;
            if (dgeo.r[k].y1 > bnd.y1) bnd.y1 = dgeo.r[k].y1;
        }
        chk = target_live(api, &t) ? blit_begin(&t) : 0;
        p = buf;
        for (k = 0; k < dgeo.n; k++) {
            int64_t y, w = dgeo.r[k].x1 - dgeo.r[k].x0;

            for (y = dgeo.r[k].y0; y < dgeo.r[k].y1; y++) {
                memcpy(ss_r_row(&t.s, (uint32_t)y) + (size_t)dgeo.r[k].x0 * bpp, p, (size_t)w * bpp);
                p += (size_t)w * bpp;
            }
            npx += (uint64_t)w * (uint64_t)(dgeo.r[k].y1 - dgeo.r[k].y0);
        }
        free(buf);
        blit_end(chk, &bnd, &npx);
        target_wrote(api, &t, bnd, npx);
    }
    if (hrgn != 0) {
        int32_t pc[64][4];
        uint32_t un = unc.n;

        if (un > 64u) {
            ss_rrect ub = ss_visrgn_bounds(&unc);
            pc[0][0] = (int32_t)(ub.x0 - ox); pc[0][1] = (int32_t)(ub.y0 - oy); pc[0][2] = (int32_t)(ub.x1 - ox); pc[0][3] = (int32_t)(ub.y1 - oy);
            un = (ub.x1 > ub.x0 && ub.y1 > ub.y0) ? 1u : 0u;
        } else {
            for (k = 0; k < un; k++) { pc[k][0] = (int32_t)(unc.r[k].x0 - ox); pc[k][1] = (int32_t)(unc.r[k].y0 - oy); pc[k][2] = (int32_t)(unc.r[k].x1 - ox); pc[k][3] = (int32_t)(unc.r[k].y1 - oy); }
        }
        if (!ss_gdi_region_set_pieces(hrgn, (const int32_t (*)[4])pc, un)) {
            ss_warn(api, 0);
            R[0] = 0;
            return;
        }
    }
    if (prc_update != 0) {
        int32_t z[4] = { 0, 0, 0, 0 };

        if (unc.n) {
            tmp = unc;
            bnd = ss_visrgn_bounds(&tmp);
            z[0] = (int32_t)(bnd.x0 - ox); z[1] = (int32_t)(bnd.y0 - oy); z[2] = (int32_t)(bnd.x1 - ox); z[3] = (int32_t)(bnd.y1 - oy);
        }
        ss_st(prc_update, 4, (uint32_t)z[0]); ss_st(prc_update + 4u, 4, (uint32_t)z[1]); ss_st(prc_update + 8u, 4, (uint32_t)z[2]); ss_st(prc_update + 12u, 4, (uint32_t)z[3]);
    }
    R[0] = 1;
}

/* user32!InvertRect: BOOL f(HDC hDC rcx, const RECT *lprc rdx). Learn (InvertRect): "inverts a rectangle in a window by performing a logical NOT operation on the color values for each pixel in the rectangle's
 * interior"; "Calling InvertRect twice for the same rectangle restores the display to its previous colors"; the rectangle is in logical coordinates; nonzero on success. Answered: DSTINVERT of the rectangle [left, right) x
 * [top, bottom) (the half-open rule of the other rectangle calls is a READING: the page does not say which edges "the interior" includes: S-invertrect-edges). */
void ss_imp_InvertRect(void)
{
    static const char api[] = "InvertRect";
    static const char pre[] = "inverting a rectangle";
    uint64_t prc = R[2];
    int32_t l, t_, rt, b;
    target t;
    gdi_dc *dc;
    ss_rrect r;
    uint64_t n;

    ss_gdi_check_thread(api);
    if (!get_target(api, pre, R[1], "hDC", &t)) { R[0] = 0; return; }
    dc = target_attrs(R[1]);
    mode_check(api, pre, dc, "hDC");
    fill_check(api, pre, &t, "hDC");
    if (prc == 0) {
        ss_warn_once(api, "lprc is NULL: the page does not define it: 0, ERROR_INVALID_PARAMETER (assumption)");
        ss_set_last_error(SS_W32_ERR_INVALID_PARAMETER);
        R[0] = 0;
        return;
    }
    l = (int32_t)(uint32_t)ss_ld(prc, 4);
    t_ = (int32_t)(uint32_t)ss_ld(prc + 4u, 4);
    rt = (int32_t)(uint32_t)ss_ld(prc + 8u, 4);
    b = (int32_t)(uint32_t)ss_ld(prc + 12u, 4);
    R[0] = 1;
    if (!target_live(api, &t)) return;
    r = dev_rect(dc, &t, l, t_, 0, 0);
    r.x1 = r.x0 + ((int64_t)rt - l);
    r.y1 = r.y0 + ((int64_t)b - t_);
    n = 0;
    EACH_CLIP(t, n += ss_r_rop_rect(&t.s, CL_, r, SS_R_DSTINVERT_IDX, 0u));
    target_wrote(api, &t, r, n);
}

/* gdi32!RealizePalette: UINT f(HDC hdc rcx). Learn (RealizePalette): "maps palette entries from the current logical palette to the system palette"; the return value is "the number of entries in the logical palette
 * mapped to the system palette"; "If the device context is a memory DC, the color table for the bitmap selected into the DC is modified". The count and the modified table depend on the system palette and the
 * selected bitmap, which are not modelled. */
void ss_imp_RealizePalette(void)
{
    static const char api[] = "RealizePalette";

    ss_gdi_check_thread(api);
    ss_stop(api, "the number of entries mapped to the system palette, and the colour table of the selected bitmap that a memory DC modifies, are not given by the page (decision 0108)");
}

/* ---- decision 0111 (PROVISIONAL): DC attributes, the DC stack, pens, solid brushes, palette entries, icons and cursors, the named stops (docs/decisions/0111-gdi-bulk.md) ----
 * The initial value of every attribute below is the one of the Learn page "Display Device Context Defaults", read as the "normal default values" of the CreateCompatibleDC page. Every call
 * checks the thread like the older ones and leaves the last error alone. A screen DC (GetDC(NULL)) has no attribute state here: the calls stop by name, like SetTextColor does. */

static const char screen_dc_why[] = "hdc is a DC of GetDC(NULL): its attributes are not modelled (only memory DCs are)";

/* ---- decision 0121 (PROVISIONAL, PM's decision 1): the attributes of a screen DC (GetDC(NULL)) ----
 * A screen DC of GetDC(NULL) now has the attribute state of the memory DC (gdi_dc), with the same initial values: Learn (Display Device Context Defaults): "Upon first creating a display device
 * context, the system assigns default values for the attributes ... Background mode OPAQUE, Brush origin (0,0), Current pen position (0,0), Drawing mode R2_COPYPEN, Mapping mode MM_TEXT, Stretch mode
 * BLACKONWHITE, Viewport extent (1,1), Viewport origin (0,0), Window extent (1,1), Window origin (0,0)"; "Changes to the attribute values of a common, parent, or window device context are not permanent. When an
 * application releases these device contexts, the current selections, such as mapping mode and clipping region, are lost as the context is returned to the cache": the state belongs to ONE GetDC handle, a
 * new GetDC starts again from the defaults, and ReleaseDC discards it (ss_gdi_screen_released, called by ss_gdc.c through a weak reference). Only the attribute calls of this section use it (the 14
 * functions that stopped with screen_dc_why): setting and querying. Nothing is drawn: the pixel operations, SelectObject, SelectPalette, SetTextColor, SetBkColor and GetClipBox still stop for a screen DC
 * (the objects, the two colours and the visible area are not modelled for it: the page gives their defaults as "WHITE_BRUSH", "Text color setting from Control Panel (typically, black)" and so on). The
 * selected-object and colour fields of the state stay 0 and are never read for a screen DC. */
static gdi_dc **scr_dc;                     /* by the index of the handle (ss_gdc.h: SS_GDC_HANDLE_BASE + 4 * (i + 1)); lazily made */
static uint64_t scr_cap;

static gdi_dc *screen_state(const char *api, uint64_t h)
{
    uint64_t i = (h - SS_GDC_HANDLE_BASE) / 4u - 1u;

    if (i >= scr_cap) {
        uint64_t nc = scr_cap ? scr_cap * 2 : 16;
        gdi_dc **n;

        while (nc <= i) nc *= 2;
        n = (gdi_dc **)realloc(scr_dc, nc * sizeof *n);
        if (!n) ss_stop(api, "out of memory");
        for (uint64_t k = scr_cap; k < nc; k++) n[k] = NULL;
        scr_dc = n;
        scr_cap = nc;
    }
    if (!scr_dc[i]) {
        gdi_dc *dc = (gdi_dc *)calloc(1, sizeof *dc);

        if (!dc) ss_stop(api, "out of memory");
        dc->bk_mode = SS_GDI_OPAQUE;
        dc->rop2 = SS_GDI_R2_COPYPEN;
        dc->map_mode = SS_GDI_MM_TEXT;
        dc->stretch = SS_GDI_BLACKONWHITE;
        /* decision 0126: a window or screen DC is drawn on, so it holds the default objects (WHITE_BRUSH, BLACK_PEN, SYSTEM_FONT, DEFAULT_PALETTE: Display Device Context Defaults) and the two colours of a new DC */
        default_objects(api);
        dc->brush = dc_default[SS_GDI_DEFAULT_BRUSH];
        dc->pen = dc_default[SS_GDI_DEFAULT_PEN];
        dc->font = dc_default[SS_GDI_DEFAULT_FONT];
        dc->pal = dc_default[SS_GDI_DEFAULT_PALETTE];
        sel_add(dc->brush);
        sel_add(dc->pen);
        sel_add(dc->font);
        sel_add(dc->pal);
        dc->text = SS_GDI_DC_TEXT_COLOR;
        dc->bk = SS_GDI_DC_BK_COLOR;
        scr_dc[i] = dc;
    }
    return scr_dc[i];
}

void ss_gdi_screen_released(uint64_t h)
{
    uint64_t i = (h - SS_GDC_HANDLE_BASE) / 4u - 1u;

    if (i < scr_cap && scr_dc[i]) {
        sel_drop(scr_dc[i]->brush);
        sel_drop(scr_dc[i]->pen);
        sel_drop(scr_dc[i]->font);
        sel_drop(scr_dc[i]->pal);
        free(scr_dc[i]->stack);
        free(scr_dc[i]);
        scr_dc[i] = NULL;
    }
}

/* The DC of an attribute call: a live screen DC (its own state) or a live memory DC; every other handle stops as before. */
static gdi_dc *need_attr_dc(const char *api, uint64_t h)
{
    if (ss_gdc_is_live(h)) return screen_state(api, h);
    return need_mem_dc(api, h, screen_dc_why);
}

/* Decision 0125 (PROVISIONAL), wall 52: an attribute call with hdc NULL FAILS: the return value is the page's failure value (zero for every call that uses attr_dc: the pages of SetWindowOrgEx, SetViewportOrgEx,
 * MoveToEx, GetCurrentPositionEx, SetBkMode, SetROP2, SetMapMode, SetStretchBltMode, GetStretchBltMode, LPtoDP, SetBrushOrgEx, GetBrushOrgEx, SaveDC and RestoreDC say "if the function fails, the return value is
 * zero") and nothing is written through the POINT pointer. The pages do not say that a NULL hdc is a failure and give no GetLastError for it: READING (a NULL DC cannot be the DC of anything), and the last error
 * ERROR_INVALID_HANDLE (6, System Error Codes: "The handle is invalid.") is a CHOICE WITHOUT A SOURCE (S-hdc-null). Why the guest passes NULL: the Delphi TBitmap image (f_6b9120) that is made without a DIB section
 * and without a DC (its pixels are a heap block) has the DC 0 at [image + 0x424], and the canvas code of f_820440 sets the window origin of that DC and does not read the result (measured by gdb and read from the
 * instructions, docs/decisions/0125-window-dc-and-walls.md). Every other handle that is not a live DC still stops as before. Returns 1 when `*out` is set, 0 when the call has failed (R[0] is set). */
#define SS_GDI_ERROR_INVALID_HANDLE 6u

/* Decision 0129 (PROVISIONAL), wall 3 (S-hdc-deleted): an attribute call with the handle of a memory DC that DeleteDC has deleted FAILS in the same way (0, last error 6) instead of stopping. The guest (f_5c3db0, a TCanvas
 * whose Handle field still holds a DC that the bitmap canvas released: DeleteDC at f_6aff60) calls GetCurrentPositionEx on it and reads the POINT only. The pages say "if the function fails, the return value is zero" and
 * do not say what a deleted handle gives; the choice reads a deleted DC as no DC, like the NULL one. Withdrawn when a measurement on a real Windows gives another value. The drawing calls (drawn_dc) still stop. */
static int attr_dc(const char *api, uint64_t h, gdi_dc **out)
{
    if (h == 0 || dc_class(h, NULL) == DCK_DELETED) {
        ss_set_last_error(SS_GDI_ERROR_INVALID_HANDLE);
        R[0] = 0;
        return 0;
    }
    *out = need_attr_dc(api, h);
    if (!*out) {
        R[0] = 0;
        return 0;
    }
    return 1;
}

static void write_point(uint64_t p, int32_t x, int32_t y)
{
    ss_st(p, 4, (uint32_t)x);
    ss_st(p + 4u, 4, (uint32_t)y);
}

/* gdi32!MoveToEx: BOOL f(HDC hdc rcx, int x edx, int y r8d, LPPOINT lppt r9). Learn (MoveToEx): "updates the current position to the specified point and optionally returns the previous
 * position"; x and y are logical units; lppt "receives the previous current position. If this parameter is a NULL pointer, the previous position is not returned"; the return value is nonzero on
 * success. The initial position is (0, 0) (Display Device Context Defaults: "Current pen position (0,0)"). The position is kept in logical units, as given. */
void ss_imp_MoveToEx(void)
{
    static const char api[] = "MoveToEx";
    int32_t x = (int32_t)(uint32_t)R[2], y = (int32_t)(uint32_t)R[8];
    uint64_t lppt = R[9];
    gdi_dc *dc;

    ss_gdi_check_thread(api);
    if (!attr_dc(api, R[1], &dc)) return;
    if (lppt) write_point(lppt, dc->pos[0], dc->pos[1]);
    dc->pos[0] = x;
    dc->pos[1] = y;
    R[0] = 1;
}

/* gdi32!GetCurrentPositionEx: BOOL f(HDC hdc rcx, LPPOINT lppt rdx). Learn: "retrieves the current position in logical coordinates"; nonzero on success. A NULL lppt has no result on the page: FALSE and ERROR_INVALID_PARAMETER (assumption). */
void ss_imp_GetCurrentPositionEx(void)
{
    static const char api[] = "GetCurrentPositionEx";
    uint64_t lppt = R[2];
    gdi_dc *dc;

    ss_gdi_check_thread(api);
    if (!attr_dc(api, R[1], &dc)) return;
    if (lppt == 0) {
        ss_warn_once(api, "lppt is NULL: the page does not define it (decision 0111): FALSE, ERROR_INVALID_PARAMETER (assumption)");
        ss_set_last_error(SS_W32_ERR_INVALID_PARAMETER);
        R[0] = 0;
        return;
    }
    write_point(lppt, dc->pos[0], dc->pos[1]);
    R[0] = 1;
}

/* gdi32!SetBkMode: int f(HDC hdc rcx, int mode edx). Learn (SetBkMode): mode is OPAQUE or TRANSPARENT; "the return value specifies the previous background mode"; zero on failure. The initial mode is
 * OPAQUE (the example on the page: "Reset the background mode to its default. SetBkMode(hdc, OPAQUE);"; Display Device Context Defaults). Another value stops (the page lists two). */
void ss_imp_SetBkMode(void)
{
    static const char api[] = "SetBkMode";
    uint32_t mode = (uint32_t)R[2];
    gdi_dc *dc;
    char why[120];

    ss_gdi_check_thread(api);
    if (!attr_dc(api, R[1], &dc)) return;
    if (mode != SS_GDI_OPAQUE && mode != SS_GDI_TRANSPARENT) {
        snprintf(why, sizeof why, "mode is %u, neither OPAQUE (2) nor TRANSPARENT (1): the page lists these two", (unsigned)mode);
        ss_stop(api, why);
    }
    R[0] = dc->bk_mode;
    dc->bk_mode = mode;
}

/* gdi32!SetROP2: int f(HDC hdc rcx, int rop2 edx). Learn (SetROP2): the mix mode is one of the 16 R2_ names (R2_BLACK ... R2_XORPEN); "the return value specifies the previous mix mode"; zero on failure.
 * The initial mode is R2_COPYPEN (Display Device Context Defaults: "Drawing mode R2_COPYPEN"). The numbers 1 to 16 are from the SDK header (UNOFFICIAL); another value stops. */
void ss_imp_SetROP2(void)
{
    static const char api[] = "SetROP2";
    uint32_t rop2 = (uint32_t)R[2];
    gdi_dc *dc;
    char why[120];

    ss_gdi_check_thread(api);
    if (!attr_dc(api, R[1], &dc)) return;
    if (rop2 < SS_GDI_R2_BLACK || rop2 > SS_GDI_R2_WHITE) {
        snprintf(why, sizeof why, "rop2 is %u, not one of the 16 mix modes (1 to 16)", (unsigned)rop2);
        ss_stop(api, why);
    }
    R[0] = dc->rop2;
    dc->rop2 = rop2;
}

/* gdi32!SetMapMode: int f(HDC hdc rcx, int iMode edx). Learn (SetMapMode): iMode is one of MM_ANISOTROPIC, MM_HIENGLISH, MM_HIMETRIC, MM_ISOTROPIC, MM_LOENGLISH, MM_LOMETRIC, MM_TEXT, MM_TWIPS (the numbers 1 to 8
 * are from the SDK header: UNOFFICIAL); "the return value identifies the previous mapping mode"; zero on failure. The initial mode is MM_TEXT (the page Default Transformations: "MM_TEXT (the default
 * page-space to device-space transformation)"). The mode is kept; the extents that the page says the system sets for the six fixed modes are NOT (they depend on the device size, which the pages give
 * no value for): every call that needs the transformation (LPtoDP, GetClipBox, the pixel operations) stops unless the mode is MM_TEXT. Another value stops. */
void ss_imp_SetMapMode(void)
{
    static const char api[] = "SetMapMode";
    uint32_t mode = (uint32_t)R[2];
    gdi_dc *dc;
    char why[120];

    ss_gdi_check_thread(api);
    if (!attr_dc(api, R[1], &dc)) return;
    if (mode < SS_GDI_MM_TEXT || mode > SS_GDI_MM_ANISOTROPIC) {
        snprintf(why, sizeof why, "iMode is %u, not one of the 8 mapping modes (1 to 8)", (unsigned)mode);
        ss_stop(api, why);
    }
    R[0] = dc->map_mode;
    dc->map_mode = mode;
}

/* gdi32!SetStretchBltMode / GetStretchBltMode: int f(HDC hdc rcx, int mode edx) / int f(HDC hdc rcx). Learn (SetStretchBltMode): mode is BLACKONWHITE, COLORONCOLOR, HALFTONE, STRETCH_ANDSCANS (same as
 * BLACKONWHITE), STRETCH_DELETESCANS (same as COLORONCOLOR), STRETCH_HALFTONE (same as HALFTONE), STRETCH_ORSCANS (same as WHITEONBLACK) or WHITEONBLACK; "the return value is the previous stretching
 * mode"; zero on failure. "Additional stretching modes might also be available depending on the capabilities of the device driver": a value outside 1 to 4 stops, it is not called invalid. Learn
 * (GetStretchBltMode): "the return value is the current stretching mode". The initial mode is BLACKONWHITE (Display Device Context Defaults: "Stretch mode BLACKONWHITE"). */
void ss_imp_SetStretchBltMode(void)
{
    static const char api[] = "SetStretchBltMode";
    uint32_t mode = (uint32_t)R[2];
    gdi_dc *dc;
    char why[160];

    ss_gdi_check_thread(api);
    if (!attr_dc(api, R[1], &dc)) return;
    if (mode < SS_GDI_BLACKONWHITE || mode > SS_GDI_HALFTONE) {
        snprintf(why, sizeof why, "mode is %u, not one of the 4 modes of the page (1 to 4): the page allows driver-specific modes and says nothing of them", (unsigned)mode);
        ss_stop(api, why);
    }
    R[0] = dc->stretch;
    dc->stretch = mode;
}

void ss_imp_GetStretchBltMode(void)
{
    static const char api[] = "GetStretchBltMode";
    gdi_dc *dc;

    ss_gdi_check_thread(api);
    if (!attr_dc(api, R[1], &dc)) return;
    R[0] = dc->stretch;
}

/* gdi32!SetWindowOrgEx / SetViewportOrgEx: BOOL f(HDC hdc rcx, int x edx, int y r8d, LPPOINT lppt r9); GetWindowOrgEx: BOOL f(HDC hdc rcx, LPPOINT lppt rdx). Learn (SetWindowOrgEx): "specifies which window point
 * maps to the viewport origin (0,0)"; lppt "receives the previous origin of the window, in logical units. If lpPoint is NULL, this parameter is not used"; nonzero on success. (SetViewportOrgEx): "specifies
 * which device point maps to the window origin (0,0)"; the previous origin is returned "in device coordinates". (GetWindowOrgEx): "retrieves the x-coordinates and y-coordinates of the window origin".
 * Both origins start at (0, 0) (Mapping Modes and Translations: "When no translation is in effect (this is the default)"; Display Device Context Defaults). They are independent of the mapping mode ("Origins
 * are specified in absolute units that the current mapping mode does not affect"). */
static void set_org(const char *api, int viewport)
{
    int32_t x = (int32_t)(uint32_t)R[2], y = (int32_t)(uint32_t)R[8];
    uint64_t lppt = R[9];
    gdi_dc *dc;
    int32_t *at;

    ss_gdi_check_thread(api);
    if (!attr_dc(api, R[1], &dc)) return;
    at = viewport ? dc->vorg : dc->worg;
    if (lppt) write_point(lppt, at[0], at[1]);
    at[0] = x;
    at[1] = y;
    R[0] = 1;
}

void ss_imp_SetWindowOrgEx(void) { set_org("SetWindowOrgEx", 0); }
void ss_imp_SetViewportOrgEx(void) { set_org("SetViewportOrgEx", 1); }

void ss_imp_GetWindowOrgEx(void)
{
    static const char api[] = "GetWindowOrgEx";
    uint64_t lppt = R[2];
    gdi_dc *dc;

    ss_gdi_check_thread(api);
    if (!attr_dc(api, R[1], &dc)) return;
    if (lppt == 0) {
        ss_warn_once(api, "lppoint is NULL: the page does not define it (decision 0111): FALSE, ERROR_INVALID_PARAMETER (assumption)");
        ss_set_last_error(SS_W32_ERR_INVALID_PARAMETER);
        R[0] = 0;
        return;
    }
    write_point(lppt, dc->worg[0], dc->worg[1]);
    R[0] = 1;
}

/* gdi32!LPtoDP: BOOL f(HDC hdc rcx, LPPOINT lppt rdx, int c r8d). Learn (LPtoDP): "converts logical coordinates into device coordinates. The conversion depends on the mapping mode of the device context, the
 * settings of the origins and extents for the window and viewport, and the world transformation"; it fails "if the logical coordinates exceed 32 bits, or if the converted device coordinates exceed 27
 * bits" (then "the results for all the points are undefined"). Answered: MM_TEXT, where the extents are 1 and 1, so the page's formula Dx = (Lx - WOx) * VEx / WEx + VOx is Lx - WOx + VOx. All c points are
 * converted in place; c must be positive and every converted coordinate must fit 27 bits plus sign (-2^27 .. 2^27 - 1: a READING of "exceed 27 bits"), otherwise the call stops (it does not return 0:
 * the page calls the results undefined). Another mapping mode stops (the extents of the fixed modes are not on the pages), except MM_LOMETRIC and MM_HIMETRIC of a screen DC (decision 0121, below).
 * A NULL lppt stops. */
void ss_imp_LPtoDP(void)
{
    static const char api[] = "LPtoDP";
    uint64_t p = R[2];
    int32_t c = (int32_t)(uint32_t)R[8];
    gdi_dc *dc;
    int64_t lim = INT64_C(1) << 27;
    char why[160];
    int screen;
    int64_t we[2] = { 1, 1 }, ve[2] = { 1, 1 };         /* the extents of the page's formula (MM_TEXT: 1 and 1) */

    ss_gdi_check_thread(api);
    screen = ss_gdc_is_live(R[1]);
    if (!attr_dc(api, R[1], &dc)) return;
    if (dc->map_mode != SS_GDI_MM_TEXT) {
        if (screen && (dc->map_mode == SS_GDI_MM_LOMETRIC || dc->map_mode == SS_GDI_MM_HIMETRIC)) {
            /* decision 0121 (PROVISIONAL): the extents of the two metric modes of a screen DC, from the physical size of the virtual display (ss_gdc.h): one logical unit is 0.1 mm
             * (MM_LOMETRIC, 2) or 0.01 mm (MM_HIMETRIC, 3) of the physical screen, so the window extent is HORZSIZE * 10 (or * 100) units, likewise VERTSIZE, for the viewport extent
             * HORZRES pixels (VERTRES), and the y axis points up (the viewport extent is negative). READING: the page "Mapping Modes and Translations" says what a unit is and that
             * "the extents are set by the system when SetMapMode is called", and gives no number; that the extents come from HORZSIZE/HORZRES (and not from 96 / 254 directly, which
             * differs for y: 1080 / 2860 against 96 / 254) is a choice without a source (unofficial corroboration: Wine's win32u set_map_mode does the same with the HORZSIZE and
             * HORZRES of the device). The guest asks MM_HIMETRIC (edx = 3 at 0x6f642d; the numbers are those of [MS-WMF] "MapMode Enumeration"); MM_LOMETRIC has the same rule with the
             * factor 10 and is answered for the same reason (the PM's decision 1 names it) without a guest call that needs it. The other fixed modes of the page stop by name. */
            int64_t k = dc->map_mode == SS_GDI_MM_LOMETRIC ? 10 : 100;

            we[0] = (int64_t)SS_GDC_HORZSIZE * k;
            we[1] = (int64_t)SS_GDC_VERTSIZE * k;
            ve[0] = SS_GDC_HORZRES;
            ve[1] = -(int64_t)SS_GDC_VERTRES;
        } else {
            snprintf(why, sizeof why, "the mapping mode is %u, not MM_TEXT%s: the extents of the other modes are not on the pages", (unsigned)dc->map_mode,
                     screen ? " (a screen DC answers MM_LOMETRIC and MM_HIMETRIC too)" : "");
            ss_stop(api, why);
        }
    }
    if (p == 0) {
        ss_warn_once(api, "lppt is NULL: the page does not define it (decision 0111): FALSE, ERROR_INVALID_PARAMETER (assumption)");
        ss_set_last_error(SS_W32_ERR_INVALID_PARAMETER);
        R[0] = 0;
        return;
    }
    if (c <= 0) {
        ss_warn_once(api, "c is not positive: the page does not define it (decision 0111): FALSE, ERROR_INVALID_PARAMETER (assumption)");
        ss_set_last_error(SS_W32_ERR_INVALID_PARAMETER);
        R[0] = 0;
        return;
    }
    for (int pass = 0; pass < 2; pass++) {
        for (int32_t i = 0; i < c; i++) {
            int64_t d[2];

            for (int a = 0; a < 2; a++) {
                int64_t l = (int64_t)(int32_t)(uint32_t)ss_ld(p + 8u * (uint64_t)i + 4u * (uint64_t)a, 4);
                int64_t n = (l - (a ? dc->worg[1] : dc->worg[0])) * ve[a], q = n / we[a], r = n % we[a];

                /* rounding of the quotient: to the nearest, a half away from zero (a CHOICE WITHOUT A SOURCE, decision 0121: the page says "complex floating-point arithmetic" and gives no rule;
                 * MulDiv's page states this rule for its own result). For MM_TEXT the extents are 1 and the quotient is exact. */
                if (2 * (r < 0 ? -r : r) >= we[a]) q += n < 0 ? -1 : 1;
                d[a] = q + (a ? dc->vorg[1] : dc->vorg[0]);
            }
            if (d[0] < -lim || d[0] >= lim || d[1] < -lim || d[1] >= lim) ss_stop(api, "a converted coordinate exceeds 27 bits: the page calls the results undefined");
            if (pass) write_point(p + 8u * (uint64_t)i, (int32_t)d[0], (int32_t)d[1]);
        }
    }
    R[0] = 1;
}

/* gdi32!SetBrushOrgEx: BOOL f(HDC hdc rcx, int x edx, int y r8d, LPPOINT lppt r9); GetBrushOrgEx: BOOL f(HDC hdc rcx, LPPOINT lppt rdx). Learn (SetBrushOrgEx): "sets the brush origin that GDI assigns to the next
 * brush an application selects into the specified device context"; "If this value is greater than the brush width, its value is reduced using the modulus operator"; lppt "receives the previous brush
 * origin ... can be NULL"; "The default brush origin coordinates are (0,0)". (GetBrushOrgEx): "retrieves the current brush origin"; "The brush origin is a set of coordinates with values between 0 and
 * 7". Answered: x and y from 0 to 7, stored as given; a value outside stops (the reduction needs the brush size, which the pages do not give for every brush). */
void ss_imp_SetBrushOrgEx(void)
{
    static const char api[] = "SetBrushOrgEx";
    int32_t x = (int32_t)(uint32_t)R[2], y = (int32_t)(uint32_t)R[8];
    uint64_t lppt = R[9];
    gdi_dc *dc;

    ss_gdi_check_thread(api);
    if (!attr_dc(api, R[1], &dc)) return;
    /* MSDN: coordinates outside 0..7 are reduced modulo the brush size (8x8 default). */
    x = ((x % 8) + 8) % 8;
    y = ((y % 8) + 8) % 8;
    if (lppt) write_point(lppt, dc->borg[0], dc->borg[1]);
    dc->borg[0] = x;
    dc->borg[1] = y;
    R[0] = 1;
}

void ss_imp_GetBrushOrgEx(void)
{
    static const char api[] = "GetBrushOrgEx";
    uint64_t lppt = R[2];
    gdi_dc *dc;

    ss_gdi_check_thread(api);
    if (!attr_dc(api, R[1], &dc)) return;
    if (lppt == 0) {
        ss_warn_once(api, "lppt is NULL: the page does not define it (decision 0111): FALSE, ERROR_INVALID_PARAMETER (assumption)");
        ss_set_last_error(SS_W32_ERR_INVALID_PARAMETER);
        R[0] = 0;
        return;
    }
    write_point(lppt, dc->borg[0], dc->borg[1]);
    R[0] = 1;
}

/* gdi32!SaveDC: int f(HDC hdc rcx); RestoreDC: BOOL f(HDC hdc rcx, int nSavedDC edx). Learn (SaveDC): "saves the current state of the specified device context (DC) by copying data describing selected objects and
 * graphic modes (such as the bitmap, brush, palette, font, pen, region, drawing mode, and mapping mode) to a context stack"; "the return value identifies the saved state", zero on failure. Learn (RestoreDC):
 * "restores a device context (DC) to the specified state ... by popping state information off a stack"; "If this parameter is positive, nSavedDC represents a specific instance of the state to be restored.
 * If this parameter is negative, nSavedDC represents an instance relative to the current state. For example, -1 restores the most recently saved state"; "Each DC maintains a stack of saved states ... After a
 * state is restored, the saved state is destroyed and cannot be reused. Furthermore, any states saved after the restored state was created are also destroyed"; nonzero on success, zero on failure.
 * Answered: SaveDC pushes a state and returns its number, 1 for the first (a CHOICE: the page says "identifies"); RestoreDC with n > 0 restores state n, with n < 0 the state |n| below the top, and pops it and
 * the ones above; a number that names no saved state returns 0 (the page's failure value); 0 stops. What is saved and restored: the five selected objects and the graphic modes (background, drawing, mapping, stretching)
 * and the window and viewport origins (a READING: they are the translation of the mapping mode). The pages do not say whether the text colour, the background colour, the current position and the brush origin are
 * part of a state: if one of them differs from the saved state at RestoreDC, the call stops. A saved object that was deleted since, or a saved bitmap that another DC holds now, stops (the pages do not say). */
static void dc_snapshot(const gdi_dc *dc, gdi_dcsave *s)
{
    s->bmp = dc->bmp;
    s->brush = dc->brush;
    s->pen = dc->pen;
    s->font = dc->font;
    s->pal = dc->pal;
    s->bk_mode = dc->bk_mode;
    s->rop2 = dc->rop2;
    s->map_mode = dc->map_mode;
    s->stretch = dc->stretch;
    s->text = dc->text;
    s->bk = dc->bk;
    clip_copy(&s->clip, &dc->clip);
    for (int i = 0; i < 2; i++) {
        s->pos[i] = dc->pos[i];
        s->worg[i] = dc->worg[i];
        s->vorg[i] = dc->vorg[i];
        s->borg[i] = dc->borg[i];
    }
}

void ss_imp_SaveDC(void)
{
    static const char api[] = "SaveDC";
    gdi_dc *dc;

    ss_gdi_check_thread(api);
    if (!attr_dc(api, R[1], &dc)) return;
    if (dc->depth == dc->cap) {
        uint32_t nc = dc->cap ? dc->cap * 2u : 4u;
        gdi_dcsave *n;

        if (nc > 0x100000u) ss_stop(api, "the DC stack is deeper than 1,048,576 states");
        n = (gdi_dcsave *)realloc(dc->stack, (size_t)nc * sizeof *n);
        if (!n) ss_stop(api, "out of memory");
        memset(n + dc->cap, 0, (size_t)(nc - dc->cap) * sizeof *n);   /* decision 0229: the clip of a state is a heap array: the new states start empty */
        dc->stack = n;
        dc->cap = nc;
    }
    dc_snapshot(dc, &dc->stack[dc->depth]);
    dc->depth++;
    R[0] = dc->depth;
}

static void restore_object(const char *api, uint64_t *at, uint64_t want, int is_bitmap)
{
    gdi_obj *o;

    if (*at == want) return;
    o = live_obj(want);
    if (!o) ss_stop(api, "an object of the saved state was deleted since: the pages do not say what RestoreDC does then");
    if (is_bitmap && o->sel) ss_stop(api, "the bitmap of the saved state is selected into another DC now: the pages do not say what RestoreDC does then");
    sel_drop(*at);
    sel_add(want);
    *at = want;
}

void ss_imp_RestoreDC(void)
{
    static const char api[] = "RestoreDC";
    int32_t n = (int32_t)(uint32_t)R[2];
    gdi_dc *dc;
    const gdi_dcsave *s;
    int64_t idx;

    ss_gdi_check_thread(api);
    if (!attr_dc(api, R[1], &dc)) return;
    if (n == 0) ss_stop(api, "nSavedDC is 0: the page defines positive and negative numbers only");
    idx = n > 0 ? (int64_t)n - 1 : (int64_t)dc->depth + n;
    if (idx < 0 || idx >= (int64_t)dc->depth) {
        R[0] = 0;
        return;
    }
    s = &dc->stack[idx];
    if (dc->text != s->text || dc->bk != s->bk) ss_stop(api, "the text colour or the background colour differs from the saved state: the pages do not say whether RestoreDC restores colours");
    if (dc->pos[0] != s->pos[0] || dc->pos[1] != s->pos[1]) ss_stop(api, "the current position differs from the saved state: the pages do not say whether RestoreDC restores it");
    if (dc->borg[0] != s->borg[0] || dc->borg[1] != s->borg[1]) ss_stop(api, "the brush origin differs from the saved state: the pages do not say whether RestoreDC restores it");
    restore_object(api, &dc->bmp, s->bmp, 1);
    restore_object(api, &dc->brush, s->brush, 0);
    restore_object(api, &dc->pen, s->pen, 0);
    restore_object(api, &dc->font, s->font, 0);
    restore_object(api, &dc->pal, s->pal, 0);
    dc->bk_mode = s->bk_mode;
    dc->rop2 = s->rop2;
    dc->map_mode = s->map_mode;
    dc->stretch = s->stretch;
    clip_copy(&dc->clip, &s->clip);
    for (int i = 0; i < 2; i++) {
        dc->worg[i] = s->worg[i];
        dc->vorg[i] = s->vorg[i];
    }
    for (uint32_t k = (uint32_t)idx; k < dc->depth; k++) clip_free(&dc->stack[k].clip);
    dc->depth = (uint32_t)idx;
    R[0] = 1;
}

/* gdi32!GdiFlush: BOOL f(void). Learn (GdiFlush): "flushes the calling thread's current batch"; "If all functions in the current batch succeed, the return value is nonzero". This runtime does not batch: every
 * call has completed or stopped the run before it returns, so the batch holds no failed call: 1. */
void ss_imp_GdiFlush(void)
{
    static const char api[] = "GdiFlush";

    ss_gdi_check_thread(api);
    R[0] = 1;
}

/* gdi32!GetClipBox: int f(HDC hdc rcx, LPRECT lprect rdx). Learn (GetClipBox): "retrieves the dimensions of the tightest bounding rectangle that can be drawn around the current visible area on the device. The visible
 * area is defined by the current clipping region or clip path, as well as any overlapping windows"; the rectangle is in logical units ("GetClipBox returns logical coordinates based on the given device context"); the
 * return value is NULLREGION (1, "Region is empty"), SIMPLEREGION (2, "Region is a single rectangle"), COMPLEXREGION (3, "Region is more than one rectangle") or ERROR (0). Answered: a memory DC in MM_TEXT. The visible
 * area is the bitmap selected into the DC (a READING of the memory DC page: "an array large enough to store color information for the specified rectangle of pixels") cut by the DC's application-defined clipping
 * region when it has one (decisions 0123 and 0126: SelectClipRgn, IntersectClipRect ...; decision 0148: before it, the box was the whole bitmap whatever the region was, so a guest that draws "into its clip box" drew
 * over the whole surface); no window overlaps a memory DC. The device box (the tightest rectangle around the pieces of the region inside the bitmap) is mapped back to logical units (Lx = Dx + WOx - VOx). The type is
 * NULLREGION when no piece is left (the rectangle is then all zero: S-clipbox-null-rect, the page does not say what lprect holds), SIMPLEREGION for one piece (or no region), COMPLEXREGION for more. A NULL lprect
 * stops. Another mapping mode and a screen DC stop. */
void ss_imp_GetClipBox(void)
{
    static const char api[] = "GetClipBox";
    uint64_t p = R[2];
    gdi_dc *dc;
    gdi_obj *b;
    int64_t l, t, r, bt, wd, ht;
    uint32_t type = SS_GDI_SIMPLEREGION;
    char why[120];

    ss_gdi_check_thread(api);
    dc = need_mem_dc(api, R[1], "hdc is a DC of GetDC(NULL): its visible area (the screen minus overlapping windows) is not modelled (only memory DCs are)");
    if (!dc) {
        R[0] = 0;
        return;
    }
    if (dc->map_mode != SS_GDI_MM_TEXT) {
        snprintf(why, sizeof why, "the mapping mode is %u, not MM_TEXT: the extents of the other modes are not on the pages", (unsigned)dc->map_mode);
        ss_stop(api, why);
    }
    if (p == 0) {
        ss_warn_once(api, "lprect is NULL: the page does not define it (decision 0111): ERROR (0), ERROR_INVALID_PARAMETER (assumption)");
        ss_set_last_error(SS_W32_ERR_INVALID_PARAMETER);
        R[0] = 0;
        return;
    }
    b = live_obj(dc->bmp);
    if (!b || b->kind != SS_GDI_KIND_BITMAP) ss_stop(api, "the bitmap selected into the DC is gone");
    wd = (int64_t)b->bm[0];
    ht = (int64_t)b->bm[1];
    l = 0;
    t = 0;
    r = wd;
    bt = ht;
    if (dc->clip.has) {
        uint32_t used = 0;

        l = INT64_MAX;
        t = INT64_MAX;
        r = INT64_MIN;
        bt = INT64_MIN;
        for (uint32_t i = 0; i < dc->clip.n; i++) {
            int64_t pl = dc->clip.r[i].l < 0 ? 0 : dc->clip.r[i].l, pt = dc->clip.r[i].t < 0 ? 0 : dc->clip.r[i].t;
            int64_t pr = dc->clip.r[i].r > wd ? wd : dc->clip.r[i].r, pb = dc->clip.r[i].b > ht ? ht : dc->clip.r[i].b;

            if (pr <= pl || pb <= pt) continue;
            used++;
            if (pl < l) l = pl;
            if (pt < t) t = pt;
            if (pr > r) r = pr;
            if (pb > bt) bt = pb;
        }
        type = used == 0 ? SS_GDI_NULLREGION : used == 1 ? SS_GDI_SIMPLEREGION : 3u;
        if (used == 0) l = t = r = bt = 0;
    }
    if (type != SS_GDI_NULLREGION) {
        l += (int64_t)dc->worg[0] - dc->vorg[0];
        t += (int64_t)dc->worg[1] - dc->vorg[1];
        r += (int64_t)dc->worg[0] - dc->vorg[0];
        bt += (int64_t)dc->worg[1] - dc->vorg[1];
    }
    if (l < INT32_MIN || t < INT32_MIN || r > INT32_MAX || bt > INT32_MAX) ss_stop(api, "the logical rectangle does not fit 32 bits");
    ss_st(p, 4, (uint32_t)(int32_t)l);
    ss_st(p + 4u, 4, (uint32_t)(int32_t)t);
    ss_st(p + 8u, 4, (uint32_t)(int32_t)r);
    ss_st(p + 12u, 4, (uint32_t)(int32_t)bt);
    R[0] = type;
}

/* gdi32!UnrealizeObject: BOOL f(HGDIOBJ h rcx). Learn (UnrealizeObject): "resets the origin of a brush or resets a logical palette"; "If hgdiobj is a brush, UnrealizeObject does nothing, and the function returns TRUE";
 * for a palette it "directs the system to realize the palette as though it had not previously been realized" (this runtime never realizes a palette: RealizePalette stops, so there is nothing to reset); "should not be
 * used with stock objects"; nonzero on success. Answered: a live brush made by CreateBrushIndirect or CreateSolidBrush, and a live palette made by CreatePalette or CreateHalftonePalette: 1. A handle that
 * is not a live object is 0 with ERROR_INVALID_HANDLE; a stock object, the default objects of a memory DC and every other live object are 0 with ERROR_NOT_SUPPORTED (the page gives no result for them).
 * Each prints one "fle-warn:" line (Issue #3046). */
void ss_imp_UnrealizeObject(void)
{
    static const char api[] = "UnrealizeObject";
    gdi_obj *o;

    ss_gdi_check_thread(api);
    o = live_obj(R[1]);
    if (!o) {
        ss_warn_once(api, "h is not a live object of this runtime (NULL, deleted, or a number never issued): 0, ERROR_INVALID_HANDLE (assumption)");
        ss_set_last_error(SS_W32_ERR_INVALID_HANDLE);
        R[0] = 0;
        return;
    }
    if (o->kind != SS_GDI_KIND_BRUSH && o->kind != SS_GDI_KIND_PALETTE) {
        gdi_unsupported(api, "h is not a brush or a palette made by the guest: the page says not to use a stock object and defines brushes and palettes only: 0, ERROR_NOT_SUPPORTED", 0);
        return;
    }
    R[0] = 1;
}

/* gdi32!CreateSolidBrush: HBRUSH f(COLORREF color ecx). Learn (CreateSolidBrush): "creates a logical brush that has the specified solid color"; the return value "identifies a logical brush", NULL on failure; "When you
 * no longer need the HBRUSH object, call the DeleteObject function". Answered: a colour whose high byte is 0 (0x00bbggrr; the palette forms need a palette): a new brush of the kind of CreateBrushIndirect, BS_SOLID. */
void ss_imp_CreateSolidBrush(void)
{
    static const char api[] = "CreateSolidBrush";
    uint32_t color = (uint32_t)R[1];
    uint64_t slot;
    gdi_obj *o;

    ss_gdi_check_thread(api);
    if (!color_plain(color, &color)) {
        gdi_unsupported(api, "color has a high-order byte other than 0 and 2 (PALETTEINDEX needs a palette): NULL, ERROR_NOT_SUPPORTED", 0);
        return;
    }
    slot = new_slot(api);
    o = &objs[slot];
    o->u[0] = SS_GDI_BS_SOLID;
    o->u[1] = color;
    issue(o, SS_GDI_KIND_BRUSH);
    brush_live++;
    R[0] = slot_handle(slot);
}

/* gdi32!CreatePenIndirect: HPEN f(const LOGPEN *plpen rcx). Learn (CreatePenIndirect): "creates a logical cosmetic pen that has the style, width, and color specified in a structure"; the return value is a handle,
 * NULL on failure; "When you no longer need the pen, call the DeleteObject function". Learn (LOGPEN): { UINT lopnStyle; POINT lopnWidth; COLORREF lopnColor } = 16 bytes; the styles are PS_SOLID, PS_DASH, PS_DOT,
 * PS_DASHDOT, PS_DASHDOTDOT, PS_NULL, PS_INSIDEFRAME (0 to 6: SDK header, UNOFFICIAL); "If the x member is NULL, then the pen is one pixel wide on raster devices"; "The y member ... isn't used". Answered: a
 * style from 0 to 6, a width x that is not negative, a colour whose high byte is 0: a new pen (kind SS_GDI_KIND_PEN) that SelectObject selects and DeleteObject deletes; nothing is drawn with it (LineTo and the
 * other drawing calls stop by name). Another style (PS_USERSTYLE, PS_ALTERNATE, the geometric pens of ExtCreatePen), a negative width, a palette colour and NULL stop. */
void ss_imp_CreatePenIndirect(void)
{
    static const char api[] = "CreatePenIndirect";
    uint64_t p = R[1], slot;
    uint32_t style, color;
    int32_t width;
    gdi_obj *o;
    char why[140];

    ss_gdi_check_thread(api);
    if (p == 0) {
        ss_warn_once(api, "plpen is NULL: the page does not define it: NULL, ERROR_INVALID_PARAMETER (assumption)");
        ss_set_last_error(SS_W32_ERR_INVALID_PARAMETER);
        R[0] = 0;
        return;
    }
    style = (uint32_t)ss_ld(p, 4);
    width = (int32_t)(uint32_t)ss_ld(p + 4u, 4);
    color = (uint32_t)ss_ld(p + 12u, 4);
    if (style > SS_GDI_PS_INSIDEFRAME) {
        snprintf(why, sizeof why, "lopnStyle is %u: only PS_SOLID to PS_INSIDEFRAME (0 to 6) are answered: NULL, ERROR_NOT_SUPPORTED", (unsigned)style);
        gdi_unsupported(api, why, 0);
        return;
    }
    if (width < 0) {
        ss_warn_once(api, "lopnWidth.x is negative: the page does not define it: NULL, ERROR_INVALID_PARAMETER (assumption)");
        ss_set_last_error(SS_W32_ERR_INVALID_PARAMETER);
        R[0] = 0;
        return;
    }
    if (!color_plain(color, &color)) {
        gdi_unsupported(api, "lopnColor has a high-order byte other than 0 and 2 (PALETTEINDEX needs a palette): NULL, ERROR_NOT_SUPPORTED", 0);
        return;
    }
    slot = new_slot(api);
    o = &objs[slot];
    o->u[0] = style;
    o->u[1] = (uint32_t)width;
    o->u[2] = color;
    issue(o, SS_GDI_KIND_PEN);
    pen_live++;
    R[0] = slot_handle(slot);
}

/* gdi32!GetPaletteEntries: UINT f(HPALETTE hpal rcx, UINT iStart edx, UINT cEntries r8d, LPPALETTEENTRY pPalEntries r9). Learn (GetPaletteEntries): "retrieves a specified range of palette entries from the given logical
 * palette"; the return value is "the number of entries retrieved from the logical palette", zero on failure; "If the nEntries parameter specifies more entries than exist in the palette, the remaining members of the
 * PALETTEENTRY structure are not altered". Learn (PALETTEENTRY): four bytes peRed, peGreen, peBlue, peFlags. Answered: a live palette made by CreatePalette (its 16 entries are kept) and a non-NULL pPalEntries:
 * min(cEntries, 16 - iStart) entries from iStart are copied (4 bytes each) and that number returned (0 when iStart is 16 or more). The page's sentence about a NULL handle or pointer is garbled (it returns the number of
 * entries in the palette for one of them): a NULL hpal or pPalEntries is 0 with a warning (Issue #3046). A halftone palette (its entries are an implementation detail), the default palette of a memory DC and any other handle stop. */
void ss_imp_GetPaletteEntries(void)
{
    static const char api[] = "GetPaletteEntries";
    uint64_t h = R[1], out = R[9];
    uint32_t start = (uint32_t)R[2], count = (uint32_t)R[8], n = 0;
    gdi_obj *o;

    ss_gdi_check_thread(api);
    if (h == 0) {
        ss_warn_once(api, "hpal is NULL: the page's sentence for it is garbled and defines no result (decision 0111): 0 entries, ERROR_INVALID_HANDLE (assumption)");
        ss_set_last_error(SS_W32_ERR_INVALID_HANDLE);
        R[0] = 0;
        return;
    }
    if (out == 0) {
        ss_warn_once(api, "pPalEntries is NULL: the page's sentence for it is garbled and defines no result (decision 0111): 0 entries, ERROR_INVALID_PARAMETER (assumption)");
        ss_set_last_error(SS_W32_ERR_INVALID_PARAMETER);
        R[0] = 0;
        return;
    }
    o = live_obj(h);
    if (!o || o->kind != SS_GDI_KIND_PALETTE) ss_stop(api, "hpal is not a live palette made by CreatePalette: the default palette of a memory DC and the other handles have no entries here");
    if (o->flags & GF_OPAQUE_PAL) ss_stop(api, "hpal is a halftone palette: the page says its entries are an implementation detail");
    if (start < SS_GDI_PALETTE_ENTRIES) {
        n = SS_GDI_PALETTE_ENTRIES - start;
        if (count < n) n = count;
    }
    for (uint32_t i = 0; i < n; i++) ss_st(out + 4u * i, 4, o->pal[start + i]);
    R[0] = n;
}

/* ss_cursor.c is linked in the full runtime; a build without it has no standard cursor, so SetCursor stops on one (a weak reference, like ss_call_guest above). */
extern uint32_t ss_cursor_image_idc_of(uint64_t h) __attribute__((weak));
/* ss_cursor.c (decision 0113 wall 8): the shared cursors of LoadCursorW, LoadImageW(NULL, ...) and LoadImageW(hInst, id, ...) of the lifted DLL and the real modules; weak like the one above. */
extern int ss_cursor_is_shared_handle(uint64_t h) __attribute__((weak));

/* user32!DestroyIcon / DestroyCursor: BOOL f(HICON hIcon rcx). Learn (DestroyIcon): "destroys an icon and frees any memory the icon occupied"; "It is only necessary to call DestroyIcon for icons and cursors created with
 * ... CreateIconIndirect"; "Do not use this function to destroy a shared icon"; nonzero on success, zero on failure. Learn (DestroyCursor): "destroys a nonshared cursor. Do not use this function to destroy a shared
 * cursor"; "The cursor must not be in use". Answered: a live icon or cursor made by CreateIconIndirect that is not the current cursor of SetCursor: it is deleted and 1 is returned (its handle stays invalid and is
 * never reused); DestroyCursor takes a cursor (fIcon FALSE) only, DestroyIcon either. NULL and an icon or cursor that is already destroyed are not valid handles: 0. A shared handle (LoadIconW, LoadCursorW,
 * LoadImageW), the current cursor, an icon given to DestroyCursor and every other handle stop (the pages give no result for them).
 * Decision 0113 wall 8 (PROVISIONAL; decision 0111 stopped on it): DestroyCursor of a standard cursor of the virtual cursor table (ss_cursor.h: LoadCursorW, LoadImageW) or of a cursor that
 * LoadImageW(LR_SHARED) loaded from a module (ss_cursor_is_shared_handle: the lifted DLL or a real module; the guest's Delphi TScreen.DeleteCursor passed 0x7FDA5008 = id 32763 of ILTools) -- the shared
 * cursors -- returns 1 and does nothing: the page says not to use the function on a shared cursor and gives no result, the DestroyIcon page says a shared icon "is valid as long as the module from
 * which it was loaded remains in memory", so the cursor stays valid; the return value 1 is a choice without a source (the guest, a Delphi TScreen.DeleteCursor, ignores it). DestroyIcon of
 * such a cursor, and every other form above, still stop. */
static void destroy_icon_or_cursor(const char *api, int cursor_only)
{
    uint64_t h = R[1];
    int64_t i;
    gdi_obj *o;

    ss_gdi_check_thread(api);
    if (h == 0) {
        R[0] = 0;
        return;
    }
    i = slot_of(h);
    if (i < 0 && ss_cursor_is_shared_handle != NULL && ss_cursor_is_shared_handle(h)) {
        R[0] = 1;
        return;
    }
    if (i < 0) ss_stop(api, "hIcon was not issued by this runtime's GDI table (a shared cursor, a window, another kind of handle or a number never issued): the page defines no result for it");
    o = &objs[i];
    if (o->kind == SS_GDI_KIND_ICONCUR && o->state == ST_DELETED) {
        R[0] = 0;
        return;
    }
    if (o->state == ST_DELETED || o->kind == SS_GDI_KIND_NONE) ss_stop(api, "hIcon is a deleted object of another kind: the page defines no result for it");
    if (!cursor_only && o->kind == SS_GDI_KIND_ICON) {
        /* Shared module icon loaded by LoadIconW/LoadImageW: on Windows DestroyIcon is a no-op returning TRUE. */
        R[0] = 1;
        return;
    }
    if (o->kind != SS_GDI_KIND_ICONCUR) ss_stop(api, "hIcon is not an icon or cursor made by CreateIconIndirect: the page says not to destroy a shared icon or cursor and gives no result for one");
    if (cursor_only && o->u[0]) ss_stop(api, "hCursor is an icon (fIcon TRUE): DestroyCursor is defined for cursors, DestroyIcon for icons (decision 0111)");
    if (h == cur_cursor) ss_stop(api, "the handle is the current cursor of SetCursor: the page says the cursor must not be in use and gives no result for one that is");
    o->state = ST_DELETED;                  /* the kind stays (like a deleted DC): a second call is told from a handle that never was an icon */
    cpic_release(o);                        /* #1392: the picture of a cursor made by CreateIconIndirect goes with it */
    objs_live--;
    slot_release((uint64_t)i);
    R[0] = 1;
}

void ss_imp_DestroyIcon(void) { destroy_icon_or_cursor("DestroyIcon", 0); }
void ss_imp_DestroyCursor(void) { destroy_icon_or_cursor("DestroyCursor", 1); }

/* user32!GetIconInfo: BOOL f(HICON hIcon rcx, PICONINFO piconinfo rdx). Learn (GetIconInfo): "retrieves information about the specified icon or cursor"; "GetIconInfo creates bitmaps for the hbmMask and hbmColor or
 * members of ICONINFO. The calling application must manage these bitmaps and delete them with DeleteObject call"; nonzero on success. Learn (ICONINFO): fIcon TRUE for an icon, FALSE for a cursor; "If this structure
 * defines an icon, the hot spot is always in the center of the icon". Answered: a live cursor made by CreateIconIndirect (fIcon FALSE): fIcon, the hot spot it was given, and two new bitmaps of this table, like
 * the ones CreateBitmap and CreateCompatibleBitmap make (no pixels): hbmMask a monochrome bitmap of the size of the mask given at creation, hbmColor (only if a colour bitmap was given) a colour bitmap of the
 * virtual display's format and the same size (the page gives neither format: a READING). An icon made by CreateIconIndirect (fIcon TRUE: the hot spot "in the center" is not given as a number) and a shared handle stop; a NULL piconinfo returns 0 with ERROR_INVALID_PARAMETER, and a NULL hIcon returns 0 with ERROR_INVALID_HANDLE (assumption).
 * Decision 0118 wall 8 (PROVISIONAL): the shared icon of LoadIconW(hInstance, name) (GF_MODICON) is answered: fIcon TRUE, the hot spot (w / 2, h / 2) taken from the page's "always in the center" (a READING; the
 * page gives no number and says the member is ignored for an icon), hbmMask a monochrome bitmap and, for a colour icon, hbmColor a colour bitmap of the virtual display's format, both the size of the chosen entry (the ICONINFO page:
 * "the hbmMask and hbmColor bitmaps are the same size, each of which is the size of the icon"); for a monochrome entry hbmMask is twice the height and hbmColor NULL. New bitmaps every call, to be deleted by the guest. */
void ss_imp_GetIconInfo(void)
{
    static const char api[] = "GetIconInfo";
    uint64_t h = R[1], p = R[2], sm, sc = 0;
    gdi_obj *o, *m, *c;
    uint32_t w, ht;
    int has_color;

    ss_gdi_check_thread(api);
    if (p == 0) {
        ss_warn_once(api, "piconinfo is NULL: the page does not define it: 0, ERROR_INVALID_PARAMETER (assumption)");
        ss_set_last_error(SS_W32_ERR_INVALID_PARAMETER);
        R[0] = 0;
        return;
    }
    if (h == 0) {
        ss_warn_once(api, "hIcon is NULL: the page does not define it: 0, ERROR_INVALID_HANDLE (assumption)");
        ss_set_last_error(SS_W32_ERR_INVALID_HANDLE);
        R[0] = 0;
        return;
    }
    o = live_obj(h);
    if (!o || (o->kind != SS_GDI_KIND_ICONCUR && !(o->kind == SS_GDI_KIND_ICON && (o->flags & GF_MODICON)))) ss_stop(api, "hIcon is not an icon or cursor made by CreateIconIndirect (a shared handle, a deleted object or another kind): the page defines no result for it");
    if (o->u[0] && o->kind == SS_GDI_KIND_ICONCUR) ss_stop(api, "hIcon is an icon (fIcon TRUE): its hot spot is 'always in the center' on the page, with no number (decision 0111)");
    w = o->u[3];
    ht = o->u[4];
    has_color = (int)o->u[5];
    sm = new_slot(api);
    m = &objs[sm];
    m->bm[0] = w;
    m->bm[1] = ht;
    m->bm[2] = 1;
    m->bm[3] = 1;
    m->fmt = SS_GDI_BMP_MONO;
    issue(m, SS_GDI_KIND_BITMAP);
    bmp_live++;
    if (has_color) {
        sc = new_slot(api);
        c = &objs[sc];
        c->bm[0] = w;
        c->bm[1] = ht;
        c->bm[2] = SS_GDC_PLANES;
        c->bm[3] = SS_GDC_BITSPIXEL;
        c->fmt = SS_GDI_BMP_COLOR;
        issue(c, SS_GDI_KIND_BITMAP);
        bmp_live++;
    }
    o = live_obj(h);
    ss_st(p, 4, o->u[0]);
    ss_st(p + 4u, 4, o->u[1]);
    ss_st(p + 8u, 4, o->u[2]);
    ss_st(p + 12u, 4, 0);
    ss_st(p + 16u, 8, slot_handle(sm));
    ss_st(p + 24u, 8, has_color ? slot_handle(sc) : 0);
    R[0] = 1;
}

/* user32!SetCursor: HCURSOR f(HCURSOR hCursor rcx); GetCursor: HCURSOR f(void); ShowCursor: int f(BOOL bShow ecx). Learn (SetCursor): "The cursor must have been created by either the CreateCursor or the
 * CreateIconIndirect function, or loaded by either the LoadCursor or the LoadImage function. If this parameter is NULL, the cursor is removed from the screen"; "The return value is the handle to the previous cursor,
 * if there was one. If there was no previous cursor, the return value is NULL". Learn (GetCursor): "the handle to the current cursor. If there is no cursor, the return value is NULL". Learn (ShowCursor): "If bShow is
 * TRUE, the display count is incremented by one. If bShow is FALSE, the display count is decremented by one"; "the return value specifies the new display counter"; "If a mouse is installed, the initial display count is
 * 0" (GetSystemMetrics(SM_MOUSEPRESENT) is 1 here: decision 0057). Answered: SetCursor with NULL, a standard cursor of LoadCursorW or LoadImageW (ss_cursor.h) or a live icon or cursor of CreateIconIndirect: it
 * becomes the current cursor and the previous one (NULL at the start: no cursor was ever set) is returned; GetCursor returns the current one; ShowCursor counts from 0. Any other handle stops. */
void ss_imp_SetCursor(void)
{
    static const char api[] = "SetCursor";
    uint64_t h = R[1], prev;
    int standard = ss_cursor_image_idc_of != NULL && h != 0 && ss_cursor_image_idc_of(h) != 0;

    /* decision 0125 (wall 54): a cursor that LoadCursorW or LoadImageW loaded from a module (the shared handle forms of ss_cursor.h) is a cursor "loaded by either the LoadCursor or the LoadImage function" (the page) */
    if (!standard && h != 0 && ss_cursor_is_shared_handle != NULL && ss_cursor_is_shared_handle(h)) standard = 1;
    ss_gdi_check_thread(api);
    if (h != 0 && !standard && ss_gdi_kind(h) != SS_GDI_KIND_ICONCUR)
        ss_stop(api, "hCursor is not a cursor of LoadCursorW, LoadImageW or CreateIconIndirect (an icon of LoadIconW, a deleted handle, another kind of handle): the page lists those four sources");
    prev = cur_cursor;
    cur_cursor = h;
    if (ss_win_api_trace_on()) fprintf(stderr, "window-api: SetCursor %#" PRIx64 " idc=%u prev=%#" PRIx64 "\n", h, (h != 0 && ss_cursor_image_idc_of != NULL) ? (unsigned)ss_cursor_image_idc_of(h) : 0u, prev);
    R[0] = prev;
}

void ss_imp_GetCursor(void)
{
    static const char api[] = "GetCursor";

    ss_gdi_check_thread(api);
    R[0] = cur_cursor;
}

void ss_imp_ShowCursor(void)
{
    static const char api[] = "ShowCursor";

    ss_gdi_check_thread(api);
    if ((uint32_t)R[1]) show_count++;
    else show_count--;
    R[0] = (uint32_t)show_count;
}

/* The inspection functions of decision 0111 (ss_gdi.h). */
int ss_gdi_dc_attr(uint64_t h, int32_t out[13])
{
    gdi_obj *o = live_obj(h);
    const gdi_dc *dc;

    if (!o || o->kind != SS_GDI_KIND_DC) return 0;
    dc = (const gdi_dc *)o->ext;
    out[0] = (int32_t)dc->bk_mode;
    out[1] = (int32_t)dc->rop2;
    out[2] = (int32_t)dc->map_mode;
    out[3] = (int32_t)dc->stretch;
    out[4] = dc->pos[0];
    out[5] = dc->pos[1];
    out[6] = dc->worg[0];
    out[7] = dc->worg[1];
    out[8] = dc->vorg[0];
    out[9] = dc->vorg[1];
    out[10] = dc->borg[0];
    out[11] = dc->borg[1];
    out[12] = (int32_t)dc->depth;
    return 1;
}

uint32_t ss_gdi_screen_states(void)
{
    uint32_t n = 0;

    for (uint64_t i = 0; i < scr_cap; i++) n += scr_dc[i] != NULL;
    return n;
}

int ss_gdi_screen_attr(uint64_t h, int32_t out[13])
{
    const gdi_dc *dc;

    if (!ss_gdc_is_live(h)) return 0;
    dc = screen_state("ss_gdi_screen_attr", h);
    out[0] = (int32_t)dc->bk_mode;
    out[1] = (int32_t)dc->rop2;
    out[2] = (int32_t)dc->map_mode;
    out[3] = (int32_t)dc->stretch;
    out[4] = dc->pos[0];
    out[5] = dc->pos[1];
    out[6] = dc->worg[0];
    out[7] = dc->worg[1];
    out[8] = dc->vorg[0];
    out[9] = dc->vorg[1];
    out[10] = dc->borg[0];
    out[11] = dc->borg[1];
    out[12] = (int32_t)dc->depth;
    return 1;
}

int ss_gdi_pen_info(uint64_t h, uint32_t out[3])
{
    gdi_obj *o = live_obj(h);

    if (!o || o->kind != SS_GDI_KIND_PEN) return 0;
    out[0] = o->u[0];
    out[1] = o->u[1];
    out[2] = o->u[2];
    return 1;
}

uint64_t ss_gdi_pen_live_count(void) { return pen_live; }
uint64_t ss_gdi_cursor_current(void) { return cur_cursor; }
int32_t ss_gdi_cursor_display_count(void) { return show_count; }

/* The memory-DC answer of gdi32!GetDeviceCaps (decision 0111, OPTIONAL: ss_gdc.c calls it only when the hook of g1-optional-getdevicecaps.diff is applied). Learn (CreateCompatibleBitmap, memory DCs): the bitmap
 * selected into a memory DC gives it its colour format ("an array large enough to store color information", the format of the bitmap); Learn (GetDeviceCaps): BITSPIXEL "Number of adjacent color bits for each
 * pixel" (16 for a 15 or 16 bit device), PLANES "Number of color planes", LOGPIXELSX / LOGPIXELSY "Number of pixels per logical inch". READING: a memory DC reports the bits and the planes of the bitmap
 * selected into it, and the virtual screen's LOGPIXELSX / LOGPIXELSY (ss_gdc.h, SS_SCREEN_PX_DPI). The pages say HORZRES, VERTRES and the others describe the screen: every other index stops by name.
 * Returns 0 when h is not a live memory DC (the caller goes on with its own rules). */
int ss_gdi_memdc_caps(uint64_t h, uint32_t idx, int32_t *out)
{
    static const char api[] = "GetDeviceCaps";
    gdi_dc *dc = NULL;
    gdi_obj *b;
    char why[260];

    if (dc_class(h, &dc) != DCK_MEM) return 0;
    b = live_obj(dc->bmp);
    if (!b || b->kind != SS_GDI_KIND_BITMAP) ss_stop(api, "the bitmap selected into the memory DC is gone");
    if (idx == SS_GDC_IDX_BITSPIXEL) {
        *out = (int32_t)b->bm[3];
        return 1;
    }
    if (idx == SS_GDC_IDX_PLANES) {
        *out = (int32_t)b->bm[2];
        return 1;
    }
    if (idx == SS_GDC_IDX_LOGPIXELSX) {
        *out = SS_GDC_LOGPIXELSX;
        return 1;
    }
    if (idx == SS_GDC_IDX_LOGPIXELSY) {
        *out = SS_GDC_LOGPIXELSY;
        return 1;
    }
    snprintf(why, sizeof why, "index %u of a memory DC: the page describes the screen for it (only BITSPIXEL 12, PLANES 14, LOGPIXELSX 88 and LOGPIXELSY 90 are answered; decision 0111)", (unsigned)idx);
    ss_stop(api, why);
}


/* The named stops. Each is a call whose result the pages leave to the rasterizer, the font files, the regions, the system or the metafile format: the run stops with the name, the reason and the decision, and no
 * value is made up (decision 0111, class C). The functions are listed in the order of the rows of imports_table.rs. */
#define GDI_WHY_DRAW   "drawing with the selected pen and brush needs the rasterizer: the page gives the effect, not the pixels GDI writes"
#define GDI_WHY_PIXEL  "this pixel transfer or read-back is not one of FillRect, PatBlt and BitBlt(SRCCOPY) between DIB sections: the conversions and the bytes GDI writes are not on the pages, and a device-dependent bitmap keeps no pixels"
#define GDI_WHY_GLYPH  "glyph rasterization needs the font files and the rasterizer: not modelled"
#define GDI_WHY_REGION "clip regions and region objects are not modelled: BitBlt, PatBlt and FillRect assume that no clip region exists"
#define GDI_WHY_PAL    "the system palette and the colour matching of palettes are not on the pages for this virtual display"
#define GDI_WHY_ORG    "the final translation origin of a memory DC is not on the page"
#define GDI_WHY_META   "metafile data and playback are not modelled"
#define GDI_STOP(Name, Why) void ss_imp_##Name(void) { ss_stop(#Name, Why " (decision 0111)"); }

GDI_STOP(RoundRect, GDI_WHY_DRAW)
GDI_STOP(Ellipse, GDI_WHY_DRAW)
GDI_STOP(Pie, GDI_WHY_DRAW)
GDI_STOP(Chord, GDI_WHY_DRAW)
GDI_STOP(Arc, GDI_WHY_DRAW)
GDI_STOP(ArcTo, GDI_WHY_DRAW)
GDI_STOP(AngleArc, GDI_WHY_DRAW)
GDI_STOP(Polyline, GDI_WHY_DRAW)
GDI_STOP(Polygon, GDI_WHY_DRAW)
GDI_STOP(PolyBezier, GDI_WHY_DRAW)
GDI_STOP(PolyBezierTo, GDI_WHY_DRAW)
GDI_STOP(ExtFloodFill, GDI_WHY_DRAW)
GDI_STOP(FrameRgn, GDI_WHY_DRAW)
/* ---- Decision 0126: the DIB transfers, the pixel calls, the pen and the rectangles (the part of the model that follows the Learn pages named in the block comment above) ---- */

/* The image of a DIB passed by the guest (BITMAPINFO + bits) as a surface view: a 40-byte BITMAPINFOHEADER, one plane, 1, 4, 8, 24 or 32 bits (8 and less with a colour table of iUsage DIB_RGB_COLORS), BI_RGB (or
 * BI_BITFIELDS with the 8-8-8 masks for 32 bits). Anything else is a request this runtime does not answer (JPEG and PNG are the stop (d') of decision 0126 and fail here, Issue #3046): the failure is set
 * (ss_warn_once, ERROR_NOT_SUPPORTED or ERROR_INVALID_PARAMETER), R[0] is 0 and the function returns 0, and the caller returns 0 as the page says. Only a 2 GiB image stops (a resource limit, as out of memory).
 * `ct` receives the colour table (256 entries). Returns 1 when `v` is set. */
static int dib_image(const char *api, uint64_t pbmi, uint64_t bits, uint32_t usage, uint32_t start, uint32_t clines, int whole, ss_rsurf *v, uint32_t ct[256], int32_t *height_out)
{
    uint32_t size, bpp, comp, ncol = 0, clrused, masks[3] = { 0, 0, 0 };
    int32_t w, h;
    uint64_t stride, nabs, bytes, ctab;

    size = (uint32_t)ss_ld(pbmi, 4);
    w = (int32_t)(uint32_t)ss_ld(pbmi + 4u, 4);
    h = (int32_t)(uint32_t)ss_ld(pbmi + 8u, 4);
    bpp = (uint32_t)ss_ld(pbmi + 14u, 2);
    comp = (uint32_t)ss_ld(pbmi + 16u, 4);
    clrused = (uint32_t)ss_ld(pbmi + 32u, 4);
    if (size != SS_GDI_BMIH_SIZE) {
        gdi_unsupported(api, "biSize is not 40: the core, V4 and V5 headers (and JPEG or PNG data) are not modelled (stop condition (d') of decision 0126): 0, ERROR_NOT_SUPPORTED", 0);
        return 0;
    }
    if ((uint32_t)ss_ld(pbmi + 12u, 2) != 1 || w <= 0 || h == 0) {
        ss_warn_once(api, "biPlanes is not 1, biWidth is not above 0 or biHeight is 0: the page does not define it: 0, ERROR_INVALID_PARAMETER (assumption)");
        ss_set_last_error(SS_W32_ERR_INVALID_PARAMETER);
        R[0] = 0;
        return 0;
    }
    if (bpp != 1 && bpp != 4 && bpp != 8 && bpp != 24 && bpp != 32) {
        gdi_unsupported(api, "biBitCount is not 1, 4, 8, 24 or 32: the 16-bit forms (5-5-5, 5-6-5) have no page for the conversion to a colour: 0, ERROR_NOT_SUPPORTED", 0);
        return 0;
    }
    if (comp != SS_GDI_BI_RGB && !(comp == SS_GDI_BI_BITFIELDS && bpp == 32)) {
        gdi_unsupported(api, "biCompression is not BI_RGB (or BI_BITFIELDS for 32 bits): compressed and RLE images are not modelled: 0, ERROR_NOT_SUPPORTED", 0);
        return 0;
    }
    if (usage != SS_GDI_DIB_RGB_COLORS) {
        gdi_unsupported(api, "iUsage is not DIB_RGB_COLORS: DIB_PAL_COLORS needs the logical palette of the DC: 0, ERROR_NOT_SUPPORTED", 0);
        return 0;
    }
    ctab = pbmi + SS_GDI_BMIH_SIZE;
    if (comp == SS_GDI_BI_BITFIELDS) {
        for (uint32_t i = 0; i < 3; i++) masks[i] = (uint32_t)ss_ld(ctab + 4u * i, 4);
        if (masks[0] != 0x00FF0000u || masks[1] != 0x0000FF00u || masks[2] != 0x000000FFu) {
            gdi_unsupported(api, "the BI_BITFIELDS masks are not the 8-8-8 layout: the other layouts have no page for the conversion to a colour: 0, ERROR_NOT_SUPPORTED", 0);
            return 0;
        }
    } else if (bpp <= 8) {
        uint32_t maxc = 1u << bpp;

        ncol = clrused ? clrused : maxc;
        if (ncol > maxc) {
            ss_warn_once(api, "biClrUsed is above 2^biBitCount: the page does not define it: 0, ERROR_INVALID_PARAMETER (assumption)");
            ss_set_last_error(SS_W32_ERR_INVALID_PARAMETER);
            R[0] = 0;
            return 0;
        }
        for (uint32_t i = 0; i < ncol; i++) ct[i] = (uint32_t)ss_ld(ctab + 4u * i, 4);
    }
    stride = (((uint64_t)(uint32_t)w * bpp + 31u) & ~UINT64_C(31)) >> 3;
    nabs = h < 0 ? (uint64_t)(-(int64_t)h) : (uint64_t)h;
    bytes = stride * nabs;
    if (bytes >= UINT64_C(0x80000000)) ss_stop(api, "the image is 2 GiB or more: the page gives no rule for it");
    (void)start;
    (void)clines;
    (void)whole;
    (void)ss_addr(bits, 1, 0);
    (void)ss_addr(bits + bytes - 1u, 1, 0);
    memset(v, 0, sizeof *v);
    v->bits = (uint8_t *)ss_addr(bits, 1, 0);
    v->width = (uint32_t)w;
    v->height = (uint32_t)nabs;
    v->stride = (uint32_t)stride;
    v->bpp = bpp;
    v->comp = comp;
    for (int i = 0; i < 3; i++) v->masks[i] = masks[i];
    v->ncolors = ncol;
    v->clr = ct;
    v->bottom_up = h > 0;
    v->keep_x = 1;   /* the guest's image is a DIB like a DIB section: a same-format SRCCOPY copies the unused byte too (decision 0111 wall 6, the memcpy of StretchDIBits) */
    *height_out = h;
    return 1;
}

/* gdi32!StretchDIBits: int f(HDC hdc rcx, int xDest edx, int yDest r8d, int DestWidth r9d, int DestHeight [5], int xSrc [6], int ySrc [7], int SrcWidth [8], int SrcHeight [9], const VOID *lpBits [10], const
 * BITMAPINFO *lpbmi [11], UINT iUsage [12], DWORD rop [13]). Learn (StretchDIBits): "copies the color data for a rectangle of pixels in a DIB, JPEG, or PNG image to the specified destination rectangle. If the
 * destination rectangle is larger than the source rectangle, this function stretches the rows and columns of color data to fit the destination rectangle. If the destination rectangle is smaller than the source
 * rectangle, this function compresses the rows and columns by using the specified raster operation"; rop is "a raster-operation code that specifies how the source pixels, the destination device context's current
 * brush, and the destination pixels are to be combined"; "the return value is the number of scan lines copied. Note that this value can be negative for mirrored content"; "If the function fails, or no scan lines are
 * copied, the return value is 0"; "The origin of a bottom-up DIB is the lower-left corner; the origin of a top-down DIB is the upper-left corner"; "StretchDIBits creates a mirror image of a bitmap if the signs of the
 * nSrcWidth and nDestWidth parameters, or if the signs of the nSrcHeight and nDestHeight parameters differ". Answered (decision 0126): a 1-, 4-, 8-, 24- or 32-bit DIB (BI_RGB; 32 bits also BI_BITFIELDS 8-8-8) of
 * iUsage DIB_RGB_COLORS, any ternary code, any target of get_target; the source rectangle is (xSrc, ySrc, SrcWidth, SrcHeight) in the image with the image's own origin (the lower-left corner of a bottom-up DIB: ySrc
 * counts up from the bottom row, as the page's origin sentence says, a READING of how ySrc is read); a source rectangle not inside the image: the part outside is not read, the destination keeps its pixels there
 * (S-source-outside). The return value is the number of scan lines (DestHeight, or its absolute value when the source and destination heights have the same sign: the page's "negative for mirrored" is read as the
 * sign of the mirror, S-stretchdibits-return); 0 when nothing was copied. */
void ss_imp_StretchDIBits(void)
{
    static const char api[] = "StretchDIBits";
    int32_t xd = (int32_t)(uint32_t)R[2], yd = (int32_t)(uint32_t)R[8], wd = (int32_t)(uint32_t)R[9], hd = (int32_t)(uint32_t)ss_arg(5);
    int32_t xs = (int32_t)(uint32_t)ss_arg(6), ys = (int32_t)(uint32_t)ss_arg(7), ws = (int32_t)(uint32_t)ss_arg(8), hs = (int32_t)(uint32_t)ss_arg(9);
    uint64_t bits = ss_arg(10), pbmi = ss_arg(11);
    uint32_t usage = (uint32_t)ss_arg(12), rop = (uint32_t)ss_arg(13), idx, pat = 0, ct[256];
    int32_t hdr_h;
    target t;
    gdi_dc *dc;
    ss_rsurf img;
    ss_rrect dr;
    int chk = 0;   /* decision 0245: ss_r_changed_begin was called */
    int64_t sx0, sy0, nrows;
    uint64_t n;
    static const char pre[] = "pixel transfer from a DIB";

    ss_gdi_check_thread(api);
    if (!ternary(api, rop, 1, &idx)) {
        R[0] = 0;
        return;
    }
    if (!get_target(api, pre, R[1], "hdc", &t)) { R[0] = 0; return; }
    dc = target_attrs(R[1]);
    mode_check(api, pre, dc, "hdc");
    fill_check(api, pre, &t, "hdc");
    if (pbmi == 0 || bits == 0) {
        ss_warn_once(api, "lpBits or lpbmi is NULL: the page does not define it: 0, ERROR_INVALID_PARAMETER (assumption)");
        ss_set_last_error(SS_W32_ERR_INVALID_PARAMETER);
        R[0] = 0;
        return;
    }
    if (!dib_image(api, pbmi, bits, usage, 0, 0, 0, &img, ct, &hdr_h)) {
        R[0] = 0;
        return;
    }
    if (!pattern_of(api, pre, idx, dc, &pat)) {
        R[0] = 0;
        return;
    }
    if (wd == 0 || hd == 0 || ws == 0 || hs == 0) {
        R[0] = 0;
        return;
    }
    if (!target_live(api, &t)) {
        R[0] = (uint32_t)(hd < 0 ? -hd : hd);
        return;
    }
    nrows = (int64_t)img.height;
    /* the source rectangle in image rows from the top: a bottom-up image counts ySrc from its lower-left corner (the page's origin sentence) */
    sx0 = ws < 0 ? (int64_t)xs + ws : xs;
    sy0 = hs < 0 ? (int64_t)ys + hs : ys;
    if (img.bottom_up) sy0 = nrows - ((int64_t)(hs < 0 ? -(int64_t)hs : hs) + (hs < 0 ? (int64_t)ys + hs : (int64_t)ys));
    {
        int64_t aw = ws < 0 ? -(int64_t)ws : ws, ah = hs < 0 ? -(int64_t)hs : hs;
        int64_t ex = sx0 + aw, ey = sy0 + ah;
        ss_rrect in = { sx0, sy0, ex, ey }, whole = { 0, 0, (int64_t)img.width, nrows };

        dr = dev_rect(dc, &t, xd, yd, wd, hd);
        if (sx0 < whole.x0 || sy0 < whole.y0 || ex > whole.x1 || ey > whole.y1) {
            /* the source rectangle is partly outside the image: only a 1:1 copy has a defined place for the part that is inside (S-source-outside); a stretched one stops */
            if ((wd < 0 ? -(int64_t)wd : wd) != aw || (hd < 0 ? -(int64_t)hd : hd) != ah) {
                char epre[260];
                snprintf(epre, sizeof epre, "pixel transfer from a DIB (StretchDIBits rop 0x%x, iUsage %u, %d x %d to (%d, %d) from %d x %d at (%d, %d))", (unsigned)rop, (unsigned)usage, (int)wd, (int)hd, (int)xd, (int)yd, (int)ws, (int)hs, (int)xs, (int)ys);
                pixel_stop(api, epre, "the source rectangle is not inside the image and the copy is stretched: which destination pixels it covers is not on the page");
            }
            ss_r_clip(&in, &whole);
            if (ss_r_empty(&in)) {
                R[0] = 0;
                return;
            }
            n = 0;
            chk = blit_begin_rect(&t);
            EACH_CLIP(t, n += ss_r_blit(&t.s, CL_, dr.x0 + (in.x0 - sx0), dr.y0 + (in.y0 - sy0), in.x1 - in.x0, in.y1 - in.y0, &img, in.x0, in.y0, idx, pat));
            blit_finish(chk, api, &t, dr, n);
            R[0] = (uint32_t)(int32_t)(in.y1 - in.y0);
            return;
        }
        if ((wd < 0 ? -(int64_t)wd : wd) == aw && (hd < 0 ? -(int64_t)hd : hd) == ah && (wd < 0) == (ws < 0) && (hd < 0) == (hs < 0)) {
            n = 0;
            chk = blit_begin_rect(&t);
            EACH_CLIP(t, n += ss_r_blit(&t.s, CL_, wd < 0 ? dr.x0 + wd : dr.x0, hd < 0 ? dr.y0 + hd : dr.y0, aw, ah, &img, sx0, sy0, idx, pat));
        } else {
            n = 0;
            EACH_CLIP(t, n += ss_r_stretch(&t.s, CL_, dr.x0, dr.y0, wd, hd, &img, sx0 + (ws < 0 ? aw : 0), sy0 + (hs < 0 ? ah : 0), ws, hs, idx, pat, dc->stretch));
        }
    }
    blit_finish(chk, api, &t, dr, n);
    R[0] = (uint32_t)(int32_t)((hd < 0) != (hs < 0) ? -(hd < 0 ? -hd : hd) : (hd < 0 ? -hd : hd));
}

/* gdi32!SetDIBitsToDevice: int f(HDC hdc rcx, int xDest edx, int yDest r8d, DWORD w r9d, DWORD h [5], int xSrc [6], int ySrc [7], UINT StartScan [8], UINT cLines [9], const VOID *lpvBits [10], const BITMAPINFO
 * *lpbmi [11], UINT ColorUse [12]). Learn (SetDIBitsToDevice): "sets the pixels in the specified rectangle on the device that is associated with the destination device context using color data from a DIB, JPEG, or PNG
 * image"; (xSrc, ySrc) is "the lower-left corner of the image"; "StartScan: the starting scan line in the image", "cLines: the number of DIB scan lines contained in the array pointed to by the lpvBits parameter";
 * "If zero scan lines are set (such as when dwHeight is 0) or the function fails, the function returns zero"; the return value is "the number of scan lines set". "The values of the uStartScan and cScanLines parameters
 * identify the portion of the bitmap contained in the lpvBits array" (banding). Answered: the whole image given (StartScan 0 and cLines = |biHeight|: S-banding: a banded call stops: the page gives the geometry of
 * a band in words only), a 1-, 4-, 8-, 24- or 32-bit DIB of DIB_RGB_COLORS, the destination rectangle (xDest, yDest, w, h) at the lower-left source corner (xSrc, ySrc) of the image: the rows of the image from its bottom
 * (for a bottom-up one) or counted up from its last row (for a top-down one: the page's origin sentence). The copy is SRCCOPY, 1:1; the number of scan lines set is the number of rows written (clipped ones count). */
void ss_imp_SetDIBitsToDevice(void)
{
    static const char api[] = "SetDIBitsToDevice";
    int32_t xd = (int32_t)(uint32_t)R[2], yd = (int32_t)(uint32_t)R[8];
    uint32_t w = (uint32_t)R[9], h = (uint32_t)ss_arg(5);
    int32_t xs = (int32_t)(uint32_t)ss_arg(6), ys = (int32_t)(uint32_t)ss_arg(7);
    uint32_t start = (uint32_t)ss_arg(8), nl = (uint32_t)ss_arg(9), usage = (uint32_t)ss_arg(12), ct[256];
    uint64_t bits = ss_arg(10), pbmi = ss_arg(11);
    int32_t hdr_h;
    target t;
    gdi_dc *dc;
    ss_rsurf img;
    ss_rrect dr;
    int chk = 0;   /* decision 0245: ss_r_changed_begin was called */
    int64_t top_row, nrows;
    uint64_t n = 0;
    static const char pre[] = "pixel transfer from a DIB";

    ss_gdi_check_thread(api);
    if (!get_target(api, pre, R[1], "hdc", &t)) { R[0] = 0; return; }
    dc = target_attrs(R[1]);
    mode_check(api, pre, dc, "hdc");
    fill_check(api, pre, &t, "hdc");
    if (pbmi == 0 || bits == 0) {
        ss_warn_once(api, "lpvBits or lpbmi is NULL: the page does not define it: 0, ERROR_INVALID_PARAMETER (assumption)");
        ss_set_last_error(SS_W32_ERR_INVALID_PARAMETER);
        R[0] = 0;
        return;
    }
    if (!dib_image(api, pbmi, bits, usage, start, nl, 1, &img, ct, &hdr_h)) {
        R[0] = 0;
        return;
    }
    nrows = (int64_t)img.height;
    if (start != 0 || (int64_t)nl != nrows) {
        gdi_unsupported(api, "StartScan is not 0 or cLines is not all the rows of the image: a banded call is not modelled (S-banding): 0, ERROR_NOT_SUPPORTED", 0);
        return;
    }
    R[0] = 0;
    if (w == 0 || h == 0 || !target_live(api, &t)) return;
    /* the source rectangle: x from xSrc; y counts up from the lower-left corner of the image, so the rows [ys, ys + h) from the bottom are the image rows [nrows - ys - h, nrows - ys) from the top */
    top_row = nrows - (int64_t)ys - (int64_t)h;
    dr = dev_rect(dc, &t, xd, yd, w, h);
    {
        ss_rrect in = { xs, top_row, (int64_t)xs + w, top_row + h }, whole = { 0, 0, (int64_t)img.width, nrows };
        int64_t ox = in.x0, oy = in.y0;

        ss_r_clip(&in, &whole);
        if (ss_r_empty(&in)) return;
        n = 0;
        chk = blit_begin_rect(&t);
        EACH_CLIP(t, n += ss_r_blit(&t.s, CL_, dr.x0 + (in.x0 - ox), dr.y0 + (in.y0 - oy), in.x1 - in.x0, in.y1 - in.y0, &img, in.x0, in.y0, SS_R_SRCCOPY_IDX, 0));
        R[0] = (uint32_t)(in.y1 - in.y0);
    }
    blit_finish(chk, api, &t, dr, n);
}

/* gdi32!StretchBlt: BOOL f(HDC hdcDest rcx, int xDest edx, int yDest r8d, int wDest r9d, int hDest [5], HDC hdcSrc [6], int xSrc [7], int ySrc [8], int wSrc [9], int hSrc [10], DWORD rop [11]). Learn (StretchBlt):
 * "copies a bitmap from a source rectangle into a destination rectangle, stretching or compressing the bitmap to fit the dimensions of the destination rectangle, if necessary. The system stretches or compresses the
 * bitmap according to the stretching mode currently set in the destination device context"; "The color data for pattern or destination pixels is merged after the stretching or compression occurs"; "If the specified
 * raster operation requires a brush, the system uses the brush currently selected into the destination device context"; "The destination coordinates are transformed by using the transformation currently specified for
 * the destination device context; the source coordinates ... for the source device context"; "StretchBlt creates a mirror image of a bitmap if the signs of the nWidthSrc and nWidthDest parameters or if the nHeightSrc
 * and nHeightDest parameters differ"; nonzero on success. Answered: every ternary code, DCs as BitBlt; the pixel rule of stretching is S-stretch-groups and S-stretch-halftone (ss_raster.c). A zero extent paints nothing
 * and returns 1 (S-negative-extent: not on the page). */
void ss_imp_StretchBlt(void)
{
    static const char api[] = "StretchBlt";
    int32_t x = (int32_t)(uint32_t)R[2], y = (int32_t)(uint32_t)R[8], wd = (int32_t)(uint32_t)R[9], hd = (int32_t)(uint32_t)ss_arg(5);
    int32_t xs = (int32_t)(uint32_t)ss_arg(7), ys = (int32_t)(uint32_t)ss_arg(8), ws = (int32_t)(uint32_t)ss_arg(9), hs = (int32_t)(uint32_t)ss_arg(10);
    uint32_t rop = (uint32_t)ss_arg(11);
    char pre[220];

    ss_gdi_check_thread(api);
    snprintf(pre, sizeof pre, "pixel transfer between DCs (StretchBlt rop 0x%x, %d x %d to (%d, %d) from %d x %d at (%d, %d))", (unsigned)rop, (int)wd, (int)hd, (int)x, (int)y, (int)ws, (int)hs, (int)xs, (int)ys);
    blit_call(api, pre, R[1], x, y, wd, hd, ss_arg(6), xs, ys, rop, 1, ws, hs);
}

/* ---- single pixels ---- */

/* gdi32!GetPixel: COLORREF f(HDC hdc rcx, int x edx, int y r8d). Learn (GetPixel): "retrieves the red, green, blue (RGB) color value of the pixel at the specified coordinates"; "If the pixel is outside of the current
 * clipping region, the return value is CLR_INVALID (0xFFFFFFFF)"; "A bitmap must be selected within the device context, otherwise, CLR_INVALID is returned on all pixels". Answered: any readable target; a pixel outside
 * the clip (the bitmap, or the visible rectangle of a window) gives CLR_INVALID. The window that is not visible has an empty visible region: CLR_INVALID too (S-draw-hidden). */
void ss_imp_GetPixel(void)
{
    static const char api[] = "GetPixel";
    int32_t x = (int32_t)(uint32_t)R[2], y = (int32_t)(uint32_t)R[8];
    target t;
    gdi_dc *dc;
    ss_rrect r;
    static const char pre[] = "reading a pixel";

    ss_gdi_check_thread(api);
    if (!get_target(api, pre, R[1], "hdc", &t)) { R[0] = 0xFFFFFFFFu; return; }
    dc = target_attrs(R[1]);
    mode_check(api, pre, dc, "hdc");
    source_ok(api, pre, &t, "hdc");
    r = dev_rect(dc, &t, x, y, 1, 1);
    if (t.hidden || !target_has_point(&t, r.x0, r.y0)) {
        R[0] = 0xFFFFFFFFu;
        return;
    }
    R[0] = ss_r_get(&t.s, (uint32_t)r.x0, (uint32_t)r.y0);
}

/* gdi32!SetPixel / SetPixelV: COLORREF f(HDC hdc rcx, int x edx, int y r8d, COLORREF color r9d) / BOOL f(...). Learn (SetPixel): "sets the pixel at the specified coordinates to the specified color"; "the return
 * value is the RGB value that the function sets the pixel to. This value may differ from the color specified by crColor; that occurs when an exact match for the specified color cannot be found. If the function fails,
 * the return value is -1" (ERROR_INVALID_PARAMETER); "The function fails if the pixel coordinates lie outside of the current clipping region". (SetPixelV): "sets the pixel at the specified coordinates to the closest
 * approximation of the specified color. The point must be in the clipping region and the visible part of the device surface"; nonzero on success, zero on failure. Answered: a direct target (24- or 32-bit): the pixel
 * is set to the colour exactly (the 24-bit colours are all representable on a 24- or 32-bit surface: a READING), the result is that colour; a monochrome bitmap and the other formats stop (the nearest colour of a 1-bit
 * or palette surface is not on the pages). A pixel outside the clip: SetPixel returns -1 with last error 87, SetPixelV returns 0. A colour with a nonzero high byte (a palette form) stops. */
static void set_pixel(const char *api, int v)
{
    int32_t x = (int32_t)(uint32_t)R[2], y = (int32_t)(uint32_t)R[8];
    uint32_t color = (uint32_t)R[9];
    target t;
    gdi_dc *dc;
    ss_rrect r;
    static const char pre[] = "setting a pixel";

    ss_gdi_check_thread(api);
    if (!get_target(api, pre, R[1], "hdc", &t)) { R[0] = v ? 0 : 0xFFFFFFFFu; return; }
    dc = target_attrs(R[1]);
    mode_check(api, pre, dc, "hdc");
    fill_check(api, pre, &t, "hdc");
    if (!color_plain(color, &color)) pixel_stop(api, pre, "the colour has a high-order byte other than 0 and 2 (PALETTEINDEX needs a palette): the page does not describe it for this call");
    r = dev_rect(dc, &t, x, y, 1, 1);
    if (t.hidden || !target_has_point(&t, r.x0, r.y0)) {
        if (v) {
            R[0] = 0;
        } else {
            ss_set_last_error(SS_GDI_ERROR_INVALID_PARAMETER_);
            R[0] = 0xFFFFFFFFu;
        }
        return;
    }
    ss_r_put(&t.s, (uint32_t)r.x0, (uint32_t)r.y0, color);
    target_wrote(api, &t, r, 1);
    R[0] = v ? 1u : color;
}

void ss_imp_SetPixel(void) { set_pixel("SetPixel", 0); }
void ss_imp_SetPixelV(void) { set_pixel("SetPixelV", 1); }

/* ---- bitmap bits ---- */

/* The device-dependent bitmap handle `h` and its view, or NULL and the caller returns its failure value (0). The pages say "device-dependent bitmap" and
 * "This must be a compatible bitmap (DDB)": a handle that is not a live bitmap is ERROR_INVALID_HANDLE, a DIB section is ERROR_NOT_SUPPORTED (Issue #3046).
 * Out of memory stops. */
static gdi_obj *ddb_arg(const char *api, const char *pre, uint64_t h, ss_rsurf *v)
{
    gdi_obj *o = live_obj(h);

    if (!o || o->kind != SS_GDI_KIND_BITMAP) {
        ss_warn_once(api, "the handle is not a live bitmap of this runtime (NULL, deleted, a number never issued or another kind of handle): 0, ERROR_INVALID_HANDLE (assumption)");
        ss_set_last_error(SS_W32_ERR_INVALID_HANDLE);
        return NULL;
    }
    if (o->fmt == SS_GDI_BMP_DIB) {
        ss_warn_once(api, "the handle is a DIB section: the page asks for a device-dependent bitmap: 0, ERROR_NOT_SUPPORTED (assumption)");
        ss_set_last_error(SS_W32_ERR_NOT_SUPPORTED);
        return NULL;
    }
    if (!ddb_view(o, v)) pixel_stop(api, pre, "out of memory for the pixels of a device-dependent bitmap");
    return o;
}

/* gdi32!GetBitmapBits: LONG f(HBITMAP hbit rcx, LONG cb edx, LPVOID lpvBits r8) (and SetBitmapBits: LONG f(HBITMAP hbm rcx, DWORD cb edx, const VOID *pvBits r8): written with it, not a row of the response table: no module of the chain
 * imports it, decision 0126). Learn (GetBitmapBits): "copies the bitmap bits of a
 * specified device-dependent bitmap into a buffer"; cb is "the number of bytes to copy"; "the return value is the number of bytes copied to the buffer"; zero on failure. (SetBitmapBits): "sets the bits of color data
 * for a bitmap to the specified values"; "the return value is the number of bytes used in setting the bitmap bits"; "The array identified by lpBits must be WORD aligned" (CreateBitmap: each scan line "must be word
 * aligned"). The layout of the bytes is the WORD-aligned one of CreateBitmap's cj formula (rows padded to 16 bits): the block of the model is DWORD-aligned (S-ddb-stride), so the bytes are converted row by row between
 * the two strides. The pixel format of a colour bitmap is 32 bits BGRX (S-ddb-format), of a monochrome one 1 bit, the leftmost pixel in the most significant bit (the page Bitmap Storage for the DIB; a READING for
 * the DDB). cb above the bitmap's size is clamped to it (S-bitmapbits-clamp: the pages say "the number of bytes to copy"). */
static uint64_t ddb_word_stride(const gdi_obj *o) { return (((uint64_t)o->bm[0] * o->bm[2] * o->bm[3] + 15u) >> 4) << 1; }

static void bitmap_bits(const char *api, int set)
{
    uint64_t h = R[1], buf = R[8], cb = (uint32_t)R[2], total, ws, left, done = 0;
    ss_rsurf v;
    gdi_obj *o;
    char pre[90];

    ss_gdi_check_thread(api);
    snprintf(pre, sizeof pre, "%s of bitmap 0x%" PRIx64 ", %u bytes", api, h, (unsigned)cb);
    o = ddb_arg(api, pre, h, &v);
    if (!o) {
        R[0] = 0;
        return;
    }
    if (buf == 0) {
        ss_warn_once(api, "the buffer is NULL: the page does not define it: 0, ERROR_INVALID_PARAMETER (assumption)");
        ss_set_last_error(SS_W32_ERR_INVALID_PARAMETER);
        R[0] = 0;
        return;
    }
    ws = ddb_word_stride(o);
    total = ws * o->bm[1];
    if (cb > total) cb = total;
    if (!set && (int32_t)(uint32_t)R[2] < 0) {
        R[0] = 0;
        return;
    }
    if (cb == 0) {
        R[0] = 0;
        return;
    }
    (void)ss_addr(buf, 1, set ? 0 : 1);
    (void)ss_addr(buf + cb - 1u, 1, set ? 0 : 1);
    left = cb;
    for (uint32_t row = 0; row < o->bm[1] && left > 0; row++) {
        uint64_t take = ws < left ? ws : left;
        uint8_t *mem = v.bits + (uint64_t)row * v.stride;

        if (set) {
            uint64_t inrow = ((uint64_t)o->bm[0] * o->bm[3] + 7u) >> 3;

            for (uint64_t k = 0; k < take && k < inrow; k++) mem[k] = (uint8_t)ss_ld(buf + done + k, 1);
        } else {
            for (uint64_t k = 0; k < take; k++) ss_st(buf + done + k, 1, k < v.stride ? mem[k] : 0u);
        }
        done += take;
        left -= take;
    }
    R[0] = done;
}

/* Decision 0132 (PROVISIONAL), wall 18: CreateBitmap with lpBits != NULL (it was a stop: "initial pixels are not implemented"). Learn (CreateBitmap): lpBits "A pointer to an array of color data used to set the colors in a
 * rectangle of pixels. Each scan line in the rectangle must be word aligned (scan lines that are not word aligned must be padded with zeros). The buffer size expected, cj, can be calculated using the formula: cj = (((nWidth
 * * nPlanes * nBitCount + 15) >> 4) << 1) * nHeight"; "If this parameter is NULL, then the contents of the new bitmap are undefined"; "If the bitmap is monochrome, zeros represent the foreground color and ones represent the
 * background color for the destination device context". The bitmap of this runtime that CreateBitmap makes is monochrome only (1 plane, 1 bit), so the initial bits are the bytes of SetBitmapBits (above): the same word-aligned rows,
 * copied into the bitmap's 1-bit block (the leftmost pixel in the most significant bit, S-ddb-format). The whole cj bytes are read (the page says the buffer "expected" is cj); a zero width or height (the 1-by-1 bitmap) takes none. */
static void ddb_init_bits(const char *api, gdi_obj *o, uint64_t bits)
{
    ss_rsurf v;
    uint64_t ws, total, inrow;

    if (!ddb_view(o, &v)) ss_stop(api, "out of memory for the pixels of a device-dependent bitmap");
    ws = ddb_word_stride(o);
    total = ws * o->bm[1];
    inrow = ((uint64_t)o->bm[0] * o->bm[3] + 7u) >> 3;
    (void)ss_addr(bits, 1, 0);
    (void)ss_addr(bits + total - 1u, 1, 0);
    for (uint32_t row = 0; row < o->bm[1]; row++) {
        uint8_t *mem = v.bits + (uint64_t)row * v.stride;

        for (uint64_t k = 0; k < inrow; k++) mem[k] = (uint8_t)ss_ld(bits + (uint64_t)row * ws + k, 1);
    }
}

void ss_imp_GetBitmapBits(void) { bitmap_bits("GetBitmapBits", 0); }

/* gdi32!CreatePatternBrush: HBRUSH f(HBITMAP hbm rcx). Decision 0132 (PROVISIONAL), wall 19 (the guest makes the 8-by-8 monochrome bitmap of CreateBitmap with initial bits, then this). Learn (CreatePatternBrush): "creates a logical
 * brush with the specified bitmap pattern. The bitmap can be a DIB section bitmap ... or it can be a device-dependent bitmap"; the return value "identifies a logical brush", NULL on failure; "A pattern brush is a bitmap that the
 * system uses to paint the interiors of filled shapes"; "it can select that brush into any device context by calling the SelectObject function"; "You can delete a pattern brush without affecting the associated bitmap by using
 * the DeleteObject function. Therefore, you can then use this bitmap to create any number of pattern brushes"; "A brush created by using a monochrome (1 bit per pixel) bitmap has the text and background colors of the device
 * context to which it is drawn. Pixels represented by a 0 bit are drawn with the current text color; pixels represented by a 1 bit are drawn with the current background color". Answered: hbm a live device-dependent bitmap of
 * 8 x 8 pixels, 1 plane, 1 bit (the guest's): a new brush handle of the kind of CreateBrushIndirect with style BS_PATTERN; the table keeps a COPY of the eight rows (S-patternbrush-copy: a choice without a source; the page does not say
 * whether later writes to the bitmap reach the brush). The page does not say how a pattern is laid on the surface (the brush origin, SetBrushOrgEx, is the Learn page's) and no pixel of a pattern fill is written: a fill, PatBlt or
 * BitBlt with a pattern operation that uses such a brush stops by name (brush_color). Every other bitmap (a colour one, another size, a DIB section) returns NULL with ERROR_NOT_SUPPORTED, and a handle that is not a live bitmap
 * returns NULL with ERROR_INVALID_HANDLE; each prints one "fle-warn:" line per API (Issue #3046). The page names no error code for either, so both codes are this runtime's choice. */
void ss_imp_CreatePatternBrush(void)
{
    static const char api[] = "CreatePatternBrush";
    uint64_t h = R[1], slot;
    gdi_obj *o, *b;
    ss_rsurf v;
    uint32_t rows[2] = { 0, 0 };

    ss_gdi_check_thread(api);
    o = live_obj(h);
    if (!o || o->kind != SS_GDI_KIND_BITMAP) { ss_warn_once(api, "hbm is not a live bitmap of this runtime: NULL, ERROR_INVALID_HANDLE"); ss_set_last_error(SS_W32_ERR_INVALID_HANDLE); R[0] = 0; return; }
    if (o->fmt == SS_GDI_BMP_DIB || o->bm[0] != 8 || o->bm[1] != 8 || o->bm[2] != 1 || o->bm[3] != 1) {
        ss_warn_once(api, "hbm is not the 8 by 8 monochrome device-dependent bitmap this runtime answers (a DIB section, another size, or colour): NULL, ERROR_NOT_SUPPORTED (Issue #3046)");
        ss_set_last_error(SS_W32_ERR_NOT_SUPPORTED);
        R[0] = 0;
        return;
    }
    if (!ddb_view(o, &v)) ss_stop(api, "out of memory for the pixels of a device-dependent bitmap");
    for (uint32_t row = 0; row < 8; row++) rows[row >> 2] |= (uint32_t)v.bits[(uint64_t)row * v.stride] << (8u * (row & 3u));
    slot = new_slot(api);
    b = &objs[slot];
    b->u[0] = SS_GDI_BS_PATTERN;
    b->u[1] = 0;
    b->u[2] = rows[0];
    b->u[3] = rows[1];
    issue(b, SS_GDI_KIND_BRUSH);
    brush_live++;
    R[0] = slot_handle(slot);
}
void ss_imp_SetBitmapBits(void) { bitmap_bits("SetBitmapBits", 1); }

/* ---- pens and lines ---- */

/* The pen selected into a DC as a colour and a width: a pen made by CreatePen / CreatePenIndirect (kind PEN: style, width, COLORREF), the stock pens (WHITE_PEN 6, BLACK_PEN 7, NULL_PEN 8: Learn GetStockObject names
 * them; their colours white and black are the names') and the DEFAULT pen of a DC (BLACK_PEN: Display Device Context Defaults "Pen BLACK_PEN"). `*invisible` = PS_NULL. Only cosmetic one-pixel solid pens are drawn
 * (Learn CreatePenIndirect "a logical cosmetic pen"; LOGPEN: "If the x member is NULL, then the pen is one pixel wide on raster devices"; the widths above 1, and PS_DASH to PS_DASHDOTDOT, stop: S-pen-width,
 * S-pen-dashes: the pixels of a wide line and of the dash pattern are not on the pages). PS_INSIDEFRAME of width <= 1 is solid (CreatePen: "The pen is solid"). */
static uint32_t pen_color(const char *api, const char *pre, uint64_t hpen, int *invisible)
{
    gdi_obj *o = live_obj(hpen);

    *invisible = 0;
    if (!o) pixel_stop(api, pre, "the pen selected into the DC is gone");
    switch (o->kind) {
    case SS_GDI_KIND_PEN:
        if (o->u[0] == SS_GDI_PS_NULL) {
            *invisible = 1;
            return 0;
        }
        if (o->u[0] != SS_GDI_PS_SOLID && o->u[0] != SS_GDI_PS_INSIDEFRAME) pixel_stop(api, pre, "the pen is dashed or dotted (PS_DASH to PS_DASHDOTDOT): the dash pattern is not on the pages (S-pen-dashes)");
        if (o->u[1] > 1u) pixel_stop(api, pre, "the pen is wider than one pixel: the pixels of a wide line are not on the pages (S-pen-width)");
        return o->u[2];
    case SS_GDI_KIND_STOCK_PEN:
        if (o->fmt == 8) {
            *invisible = 1;
            return 0;
        }
        return o->fmt == 6 ? 0xFFFFFFu : 0x000000u;
    case SS_GDI_KIND_DEFAULT:
        if (o->fmt == SS_GDI_DEFAULT_PEN) return 0x000000u;
        pixel_stop(api, pre, "the handle is not a pen");
    default: pixel_stop(api, pre, "the handle is not a pen");
    }
}

/* gdi32!LineTo: BOOL f(HDC hdc rcx, int x edx, int y r8d). Learn (LineTo): "draws a line from the current position up to, but not including, the specified point"; "The line is drawn by using the current pen and, if
 * the pen is a geometric pen, the current brush"; "If LineTo succeeds, the current position is set to the specified ending point"; nonzero on success. Learn (Lines): "The pixel located at the starting point is always
 * included in the line, and the pixel located at the ending point is always excluded". The pixels between the two ends are S-line-dda (ss_raster.c). The colour is combined with the destination by the drawing mode
 * of the DC (SetROP2, Binary Raster Operations: R2_COPYPEN by default). A PS_NULL pen draws nothing and the position still moves. */
void ss_imp_LineTo(void)
{
    static const char api[] = "LineTo";
    int32_t x = (int32_t)(uint32_t)R[2], y = (int32_t)(uint32_t)R[8];
    target t;
    gdi_dc *dc;
    ss_rrect a, b;
    int inv;
    uint32_t col;
    uint64_t n = 0;
    static const char pre[] = "drawing a line";

    ss_gdi_check_thread(api);
    if (!get_target(api, pre, R[1], "hdc", &t)) { R[0] = 0; return; }
    dc = target_attrs(R[1]);
    mode_check(api, pre, dc, "hdc");
    fill_check(api, pre, &t, "hdc");
    col = pen_color(api, pre, dc->pen, &inv);
    a = dev_rect(dc, &t, dc->pos[0], dc->pos[1], 0, 0);
    b = dev_rect(dc, &t, x, y, 0, 0);
    if (!inv && target_live(api, &t)) {
        int64_t adx = b.x0 > a.x0 ? b.x0 - a.x0 : a.x0 - b.x0, ady = b.y0 > a.y0 ? b.y0 - a.y0 : a.y0 - b.y0;

        if ((adx > ady ? adx : ady) > SS_R_LINE_MAX) pixel_stop(api, pre, "the line is longer than 1,048,576 pixels: a limit of this runtime");
        n = 0;
        EACH_CLIP(t, n += ss_r_line(&t.s, CL_, a.x0, a.y0, b.x0, b.y0, col, dc->rop2));
        {
            ss_rrect bb = { a.x0 < b.x0 ? a.x0 : b.x0, a.y0 < b.y0 ? a.y0 : b.y0, (a.x0 > b.x0 ? a.x0 : b.x0) + 1, (a.y0 > b.y0 ? a.y0 : b.y0) + 1 };

            target_wrote(api, &t, bb, n);
        }
    }
    dc->pos[0] = x;
    dc->pos[1] = y;
    R[0] = 1;
}

/* gdi32!Rectangle: BOOL f(HDC hdc rcx, int left edx, int top r8d, int right r9d, int bottom [5]). Learn (Rectangle): "draws a rectangle. The rectangle is outlined by using the current pen and filled by using
 * the current brush"; "The current position is neither used nor updated by Rectangle"; "The rectangle that is drawn excludes the bottom and right edges"; "If a PS_NULL pen is used, the dimensions of the rectangle
 * are 1 pixel less in height and 1 pixel less in width"; nonzero on success. Answered: a one-pixel cosmetic pen: the outline is the pixels of the border of [left, right) x [top, bottom) (the page's exclusion of the
 * bottom and right edges, read as the pen covering the rows left, top, right - 1, bottom - 1 and the columns of them), the interior [left + 1, right - 1) x [top + 1, bottom - 1) is filled with the brush (solid,
 * stock, hollow = nothing: a PS_NULL pen fills [left, right - 1) x [top, bottom - 1) as the page says "1 pixel less"); the outline is drawn with the pen colour and the DC's drawing mode, the fill is PATCOPY. A
 * rectangle with right <= left or bottom <= top draws nothing (S-rectangle-empty: the page does not say). */
void ss_imp_Rectangle(void)
{
    static const char api[] = "Rectangle";
    int32_t l = (int32_t)(uint32_t)R[2], t_ = (int32_t)(uint32_t)R[8], r = (int32_t)(uint32_t)R[9], b = (int32_t)(uint32_t)ss_arg(5);
    target t;
    gdi_dc *dc;
    ss_rrect q, in;
    int inv, hollow;
    uint32_t pen, fill;
    uint64_t n = 0;
    static const char pre[] = "drawing a rectangle";

    ss_gdi_check_thread(api);
    if (!get_target(api, pre, R[1], "hdc", &t)) { R[0] = 0; return; }
    dc = target_attrs(R[1]);
    mode_check(api, pre, dc, "hdc");
    fill_check(api, pre, &t, "hdc");
    pen = pen_color(api, pre, dc->pen, &inv);
    fill = brush_color(api, pre, dc->brush, 0, &hollow);
    R[0] = 1;
    if (r <= l || b <= t_ || !target_live(api, &t)) return;
    q = dev_rect(dc, &t, l, t_, (int64_t)r - l, (int64_t)b - t_);
    if (inv) {
        in = q;
        in.x1 -= 1;
        in.y1 -= 1;
        if (!hollow) EACH_CLIP(t, n += ss_r_rop_rect(&t.s, CL_, in, SS_R_PATCOPY_IDX, fill));
    } else {
        ss_rrect top = { q.x0, q.y0, q.x1, q.y0 + 1 }, bot = { q.x0, q.y1 - 1, q.x1, q.y1 }, lef = { q.x0, q.y0 + 1, q.x0 + 1, q.y1 - 1 }, rig = { q.x1 - 1, q.y0 + 1, q.x1, q.y1 - 1 };

        in.x0 = q.x0 + 1;
        in.y0 = q.y0 + 1;
        in.x1 = q.x1 - 1;
        in.y1 = q.y1 - 1;
        if (!hollow) EACH_CLIP(t, n += ss_r_rop_rect(&t.s, CL_, in, SS_R_PATCOPY_IDX, fill));
        EACH_CLIP(t, n += ss_r_mix_rect(&t.s, CL_, top, dc->rop2, pen));
        if (q.y1 - q.y0 > 1) EACH_CLIP(t, n += ss_r_mix_rect(&t.s, CL_, bot, dc->rop2, pen));
        EACH_CLIP(t, n += ss_r_mix_rect(&t.s, CL_, lef, dc->rop2, pen));
        if (q.x1 - q.x0 > 1) EACH_CLIP(t, n += ss_r_mix_rect(&t.s, CL_, rig, dc->rop2, pen));
    }
    target_wrote(api, &t, q, n);
}

/* user32!FrameRect: int f(HDC hDC rcx, const RECT *lprc rdx, HBRUSH hbr r8). Learn (FrameRect): "draws a border around the specified rectangle by using the specified brush. The width and height of the border are
 * always one logical unit"; "If the bottom member of the RECT structure is less than the top member, or if the right member is less than the left member, the function does not draw the rectangle"; the brush "must
 * have been created by using the CreateHatchBrush, CreatePatternBrush, or CreateSolidBrush function, or retrieved by using the GetStockObject function" (a system colour index plus 1 is not a brush here: it stops with
 * the other forms the page does not allow); nonzero on success. Answered: the border of [left, right) x [top, bottom) is the rows top and bottom - 1 and the columns left and right - 1 inside it, in the brush colour
 * (PATCOPY). A rectangle of width or height 0 draws nothing (the page's rule says only "less than"; for equal edges the border has no pixel: a READING). */
void ss_imp_FrameRect(void)
{
    static const char api[] = "FrameRect";
    uint64_t prc = R[2], hbr = R[8];
    int32_t l, t_, rt, b;
    uint32_t col;
    int hollow;
    target t;
    gdi_dc *dc;
    ss_rrect q;
    uint64_t n = 0;
    static const char pre[] = "drawing a frame";

    ss_gdi_check_thread(api);
    if (!get_target(api, pre, R[1], "hDC", &t)) { R[0] = 0; return; }
    dc = target_attrs(R[1]);
    mode_check(api, pre, dc, "hDC");
    fill_check(api, pre, &t, "hDC");
    if (prc == 0) {
        ss_warn_once(api, "lprc is NULL: the page does not define it: 0, ERROR_INVALID_PARAMETER (assumption)");
        ss_set_last_error(SS_W32_ERR_INVALID_PARAMETER);
        R[0] = 0;
        return;
    }
    if (hbr == 0) {
        ss_warn_once(api, "hbr is NULL: the page asks for a brush and defines no result for NULL: 0, ERROR_INVALID_HANDLE (assumption)");
        ss_set_last_error(SS_W32_ERR_INVALID_HANDLE);
        R[0] = 0;
        return;
    }
    if (hbr <= SS_GDI_SYS_COLOR_COUNT) pixel_stop(api, pre, "hbr is a system colour index plus 1: the page asks for a brush");
    col = brush_color(api, pre, hbr, 0, &hollow);
    l = (int32_t)(uint32_t)ss_ld(prc, 4);
    t_ = (int32_t)(uint32_t)ss_ld(prc + 4u, 4);
    rt = (int32_t)(uint32_t)ss_ld(prc + 8u, 4);
    b = (int32_t)(uint32_t)ss_ld(prc + 12u, 4);
    R[0] = 1;
    if (hollow || rt <= l || b <= t_ || !target_live(api, &t)) return;
    q = dev_rect(dc, &t, l, t_, (int64_t)rt - l, (int64_t)b - t_);
    {
        ss_rrect top = { q.x0, q.y0, q.x1, q.y0 + 1 }, bot = { q.x0, q.y1 - 1, q.x1, q.y1 }, lef = { q.x0, q.y0 + 1, q.x0 + 1, q.y1 - 1 }, rig = { q.x1 - 1, q.y0 + 1, q.x1, q.y1 - 1 };

        EACH_CLIP(t, n += ss_r_rop_rect(&t.s, CL_, top, SS_R_PATCOPY_IDX, col));
        if (q.y1 - q.y0 > 1) EACH_CLIP(t, n += ss_r_rop_rect(&t.s, CL_, bot, SS_R_PATCOPY_IDX, col));
        EACH_CLIP(t, n += ss_r_rop_rect(&t.s, CL_, lef, SS_R_PATCOPY_IDX, col));
        if (q.x1 - q.x0 > 1) EACH_CLIP(t, n += ss_r_rop_rect(&t.s, CL_, rig, SS_R_PATCOPY_IDX, col));
    }
    target_wrote(api, &t, q, n);
}

/* gdi32!CreatePen: HPEN f(int iStyle ecx, int cWidth edx, COLORREF color r8d) (a row of decision 0126, appended: FLEngine imports it, no other module does). Learn (CreatePen): the styles are PS_SOLID .. PS_INSIDEFRAME; "If nWidth is zero, the pen is a
 * single pixel wide"; "CreatePen returns a pen with the specified width but with the PS_SOLID style if you specify a width greater than one for the following styles: PS_DASH, PS_DOT, PS_DASHDOT, PS_DASHDOTDOT"; NULL on
 * failure. Answered: style 0 to 6, width not negative, colour with a zero high byte: the pen of CreatePenIndirect with the same arguments, the dashed styles of width above 1 become PS_SOLID as the page says. */
void ss_imp_CreatePen(void)
{
    static const char api[] = "CreatePen";
    int32_t style = (int32_t)(uint32_t)R[1], width = (int32_t)(uint32_t)R[2];
    uint32_t color = (uint32_t)R[8];
    uint64_t slot;
    gdi_obj *o;
    char why[140];

    ss_gdi_check_thread(api);
    if (style < 0 || style > SS_GDI_PS_INSIDEFRAME) {
        snprintf(why, sizeof why, "iStyle is %d: only PS_SOLID to PS_INSIDEFRAME (0 to 6) are answered: NULL, ERROR_NOT_SUPPORTED", (int)style);
        gdi_unsupported(api, why, 0);
        return;
    }
    if (width < 0) {
        ss_warn_once(api, "cWidth is negative: the page does not define it: NULL, ERROR_INVALID_PARAMETER (assumption)");
        ss_set_last_error(SS_W32_ERR_INVALID_PARAMETER);
        R[0] = 0;
        return;
    }
    if (!color_plain(color, &color)) {
        gdi_unsupported(api, "color has a high-order byte other than 0 and 2 (PALETTEINDEX needs a palette): NULL, ERROR_NOT_SUPPORTED", 0);
        return;
    }
    if (width > 1 && style >= 1 && style <= 4) style = SS_GDI_PS_SOLID;
    slot = new_slot(api);
    o = &objs[slot];
    o->u[0] = (uint32_t)style;
    o->u[1] = (uint32_t)width;
    o->u[2] = color;
    issue(o, SS_GDI_KIND_PEN);
    pen_live++;
    R[0] = slot_handle(slot);
}

/* ---- GetDIBits and SetDIBits ---- */

/* gdi32!SetDIBits: int f(HDC hdc rcx, HBITMAP hbm rdx, UINT start r8d, UINT cLines r9d, const VOID *lpBits [5], const BITMAPINFO *lpbmi [6], UINT ColorUse [7]). Learn (SetDIBits): "sets the pixels in a compatible
 * bitmap (DDB) using the color data found in the specified DIB"; hbm "must be a compatible bitmap (DDB)" and "must not be selected into a device context when the application calls this function"; start is "the starting
 * scan line for the device-independent color data in the array pointed to by the lpvBits parameter", cLines "the number of scan lines found in the array"; "The device context ... is used only if the DIB_PAL_COLORS
 * constant is set"; the return value is "the number of scan lines copied", zero on failure (ERROR_INVALID_PARAMETER); "The origin for bottom-up DIBs is the lower-left corner of the bitmap; the origin for top-down
 * DIBs is the upper-left corner of the bitmap". Answered: a device-dependent bitmap that is not selected into a DC (selected: 0 and last error 87, S-selected-ddb: the page says "must not"), a 1-, 4-, 8-, 24- or 32-bit DIB
 * of DIB_RGB_COLORS; the scan lines [start, start + cLines) of the DIB (counted from the lower-left corner for a bottom-up one, from the top for a top-down one, the page's origin sentence) are converted to the bitmap's
 * format and stored at the same rows of the bitmap (the rows of the bitmap are counted from its top: a READING: the bitmap has the orientation of its device, top-down); the width of the DIB and of the bitmap must
 * be equal (S-setdibits-width: the page does not say what a different width does). The return value is the number of scan lines stored. */
void ss_imp_SetDIBits(void)
{
    static const char api[] = "SetDIBits";
    uint64_t hbm = R[2], bits = ss_arg(5), pbmi = ss_arg(6);
    uint32_t start = (uint32_t)R[8], nl = (uint32_t)R[9], usage = (uint32_t)ss_arg(7), ct[256];
    int32_t hdr_h;
    ss_rsurf v, img;
    gdi_obj *o;
    uint32_t done = 0;
    char pre[160];

    ss_gdi_check_thread(api);
    snprintf(pre, sizeof pre, "SetDIBits of bitmap 0x%" PRIx64 " (start %u, cLines %u, usage %u)", hbm, (unsigned)start, (unsigned)nl, (unsigned)usage);
    R[0] = 0;
    if (pbmi == 0 || bits == 0) {
        ss_warn_once(api, "lpvBits or lpbmi is NULL: the page does not define it: 0, ERROR_INVALID_PARAMETER (assumption)");
        ss_set_last_error(SS_W32_ERR_INVALID_PARAMETER);
        return;
    }
    o = ddb_arg(api, pre, hbm, &v);
    if (!o) return;
    if (!ss_r_direct(&v) && v.bpp != 1) {
        gdi_unsupported(api, "the bitmap has a format that cannot be written: 0, ERROR_NOT_SUPPORTED", 0);
        return;
    }
    if (!dib_image(api, pbmi, bits, usage, start, nl, 0, &img, ct, &hdr_h)) return;
    if (o->sel) {
        ss_set_last_error(SS_GDI_ERROR_INVALID_PARAMETER_);
        return;
    }
    if (img.width != v.width) {
        gdi_unsupported(api, "the width of the DIB differs from the width of the bitmap: the page does not say what is stored: 0, ERROR_NOT_SUPPORTED", 0);
        return;
    }
    if ((uint64_t)start + nl > img.height) {
        ss_set_last_error(SS_GDI_ERROR_INVALID_PARAMETER_);
        return;
    }
    for (uint32_t k = 0; k < nl; k++) {
        uint32_t dib_line = start + k;
        uint32_t src_row = img.bottom_up ? img.height - 1u - dib_line : dib_line;
        uint32_t dst_row = img.bottom_up ? v.height - 1u - dib_line : dib_line;     /* the bitmap's rows from its top; a bottom-up DIB line n is the n-th row from the bottom of the bitmap (the page's origin sentence) */

        if (dst_row >= v.height) break;
        for (uint32_t x = 0; x < v.width; x++) {
            uint32_t c = ss_r_get(&img, x, src_row);

            if (v.bpp == 1) {
                uint8_t *p = ss_r_row(&v, dst_row) + (x >> 3);
                uint8_t m = (uint8_t)(0x80u >> (x & 7u));

                if (c == 0xFFFFFFu) *p |= m;        /* S-ddb-mono-convert: white is 1, every other colour is 0 (the page StretchBlt: "pixels that match the background color to white ... all other pixels to black" is the opposite rule for the DC's colours) */
                else *p &= (uint8_t)~m;
            } else {
                ss_r_put(&v, x, dst_row, c);
            }
        }
        done++;
    }
    R[0] = done;
}

/* gdi32!GetDIBits: int f(HDC hdc rcx, HBITMAP hbm rdx, UINT start r8d, UINT cLines r9d, LPVOID lpvBits [5], LPBITMAPINFO lpbmi [6], UINT usage [7]). Learn (GetDIBits): "retrieves the bits of the specified compatible
 * bitmap and copies them into a buffer as a DIB using the specified format"; hbm "must be a compatible bitmap (DDB)" and "must not be selected into a device context"; "If the lpvBits parameter is NULL, the function
 * passes the dimensions and format of the bitmap to the BITMAPINFO structure"; "If the lpvBits parameter is non-NULL and the function succeeds, the return value is the number of scan lines copied from the
 * bitmap"; "If the lpvBits parameter is NULL and GetDIBits successfully fills the BITMAPINFO structure, the return value is nonzero"; "If lpvBits is NULL and the bit count member of BITMAPINFO is initialized to zero,
 * GetDIBits fills in a BITMAPINFOHEADER ... without the color table"; "If the lpvBits parameter is a valid pointer, the first six members of the BITMAPINFOHEADER structure must be initialized to specify the size and
 * format of the DIB"; "If the requested format for the DIB matches its internal format, the RGB values for the bitmap are copied. If the requested format doesn't match the internal format, a color table is
 * synthesized" (1 bpp: black and white; 4 and 8 bpp: tables the pages describe in words: not modelled; 24 bpp: none). Answered: a DDB not selected into a DC; (1) lpvBits NULL and biBitCount 0: the header is filled
 * (biSize 40, biWidth, biHeight = the positive height of a bottom-up image, biPlanes 1, biBitCount of the bitmap, BI_RGB, biSizeImage 0, the rest 0) and 1 is returned; (2) lpvBits given and a requested 24- or 32-bit
 * BI_RGB DIB (biBitCount 24 or 32, biPlanes 1, biWidth equal to the bitmap's, biHeight not 0): the lines [start, start + cLines) are written (bottom-up for a positive height, top-down for a negative one) and their
 * number returned; a monochrome bitmap converted to a 24- or 32-bit DIB gives black (bit 0) and white (bit 1) (S-ddb-mono-convert). Every other request is not modelled (the colour tables of 4 and 8 bits, a different width, DIB_PAL_COLORS): it returns 0 with ERROR_NOT_SUPPORTED and prints its "fle-warn:" line (Issue #3046). */
void ss_imp_GetDIBits(void)
{
    static const char api[] = "GetDIBits";
    uint64_t hbm = R[2], bits = ss_arg(5), pbmi = ss_arg(6);
    uint32_t start = (uint32_t)R[8], nl = (uint32_t)R[9], usage = (uint32_t)ss_arg(7);
    ss_rsurf v;
    gdi_obj *o;
    char pre[160];

    ss_gdi_check_thread(api);
    snprintf(pre, sizeof pre, "GetDIBits of bitmap 0x%" PRIx64 " (start %u, cLines %u, lpvBits %s, usage %u)", hbm, (unsigned)start, (unsigned)nl, bits ? "given" : "NULL", (unsigned)usage);
    o = ddb_arg(api, pre, hbm, &v);
    if (!o) {
        R[0] = 0;
        return;
    }
    if (pbmi == 0) {
        ss_warn_once(api, "lpbmi is NULL: the page does not define it: 0, ERROR_INVALID_PARAMETER (assumption)");
        ss_set_last_error(SS_W32_ERR_INVALID_PARAMETER);
        R[0] = 0;
        return;
    }
    if (usage != SS_GDI_DIB_RGB_COLORS) {
        gdi_unsupported(api, "usage is not DIB_RGB_COLORS: DIB_PAL_COLORS needs the logical palette of the DC: 0, ERROR_NOT_SUPPORTED", 0);
        return;
    }
    if (o->sel) {
        ss_set_last_error(SS_GDI_ERROR_INVALID_PARAMETER_);
        R[0] = 0;
        return;
    }
    if ((uint32_t)ss_ld(pbmi, 4) != SS_GDI_BMIH_SIZE) {
        gdi_unsupported(api, "biSize is not 40: the core header is not modelled: 0, ERROR_NOT_SUPPORTED", 0);
        return;
    }
    if (bits == 0) {
        if ((uint32_t)ss_ld(pbmi + 14u, 2) != 0) {
            gdi_unsupported(api, "lpvBits is NULL and biBitCount is not 0: the synthesized colour table of the page is not modelled: 0, ERROR_NOT_SUPPORTED", 0);
            return;
        }
        ss_st(pbmi + 4u, 4, v.width);
        ss_st(pbmi + 8u, 4, v.height);                 /* a positive height: a bottom-up DIB, the form of a DDB's rows from the bottom (the page's lower-left origin) */
        ss_st(pbmi + 12u, 2, 1);
        ss_st(pbmi + 14u, 2, v.bpp);
        ss_st(pbmi + 16u, 4, 0);
        ss_st(pbmi + 20u, 4, 0);
        for (uint64_t k = 24; k < 40; k += 4) ss_st(pbmi + k, 4, 0);
        R[0] = 1;
        return;
    }
    {
        uint32_t bpp = (uint32_t)ss_ld(pbmi + 14u, 2), comp = (uint32_t)ss_ld(pbmi + 16u, 4), w = (uint32_t)ss_ld(pbmi + 4u, 4);
        int32_t h = (int32_t)(uint32_t)ss_ld(pbmi + 8u, 4);
        uint64_t stride;
        uint32_t rows, done = 0;

        if ((bpp != 24 && bpp != 32) || comp != SS_GDI_BI_RGB || (uint32_t)ss_ld(pbmi + 12u, 2) != 1 || h == 0) {
            gdi_unsupported(api, "the requested DIB is not a 24- or 32-bit BI_RGB one of one plane: the colour tables synthesized for the other formats are not modelled: 0, ERROR_NOT_SUPPORTED", 0);
            return;
        }
        if (w != v.width) {
            gdi_unsupported(api, "biWidth differs from the width of the bitmap: the page does not say what is copied: 0, ERROR_NOT_SUPPORTED", 0);
            return;
        }
        stride = (((uint64_t)w * bpp + 31u) & ~UINT64_C(31)) >> 3;
        rows = h < 0 ? (uint32_t)(-(int64_t)h) : (uint32_t)h;
        if ((uint64_t)start + nl > v.height || nl > rows) {
            ss_set_last_error(SS_GDI_ERROR_INVALID_PARAMETER_);
            R[0] = 0;
            return;
        }
        (void)ss_addr(bits, 1, 1);
        (void)ss_addr(bits + stride * (h > 0 ? (uint64_t)start + nl : nl) - 1u, 1, 1);
        for (uint32_t k = 0; k < nl; k++) {
            uint32_t bm_row = start + k;                        /* the bitmap's row from its top; a bottom-up DIB's line n is the n-th row from the bottom */
            uint32_t src_row = h > 0 ? v.height - 1u - bm_row : bm_row;
            uint64_t line = h > 0 ? (uint64_t)bm_row : (uint64_t)k;     /* memory line of the buffer */
            uint64_t dst = bits + line * stride;

            if (src_row >= v.height) break;
            for (uint32_t x = 0; x < v.width; x++) {
                uint32_t c = ss_r_get(&v, x, src_row);

                ss_st(dst + (uint64_t)x * (bpp / 8u), 1, (c >> 16) & 0xFFu);
                ss_st(dst + (uint64_t)x * (bpp / 8u) + 1u, 1, (c >> 8) & 0xFFu);
                ss_st(dst + (uint64_t)x * (bpp / 8u) + 2u, 1, c & 0xFFu);
                if (bpp == 32) ss_st(dst + (uint64_t)x * 4u + 3u, 1, 0);
            }
            done++;
        }
        R[0] = done;
    }
}

/* gdi32!MaskBlt: BOOL f(HDC hdcDest rcx, int xDest edx, int yDest r8d, int width r9d, int height [5], HDC hdcSrc [6], int xSrc [7], int ySrc [8], HBITMAP hbmMask [9], int xMask [10], int yMask [11], DWORD rop [12]).
 * Learn (MaskBlt): "combines the color data for the source and destination bitmaps using the specified mask and raster operation"; rop: "The background raster operation code is stored in the high-order byte of the
 * high-order word of this value; the foreground raster operation code is stored in the low-order byte of the high-order word of this value; the low-order word of this value is ignored" (MAKEROP4); "A value of 1 in
 * the mask specified by hbmMask indicates that the foreground raster operation code ... should be applied at that location. A value of 0 ... the background"; hdcSrc "must be zero if the dwRop parameter specifies a
 * raster operation that does not include a source"; "If the raster operations require a source, the mask rectangle must cover the source rectangle. If it does not, the function will fail. If the raster operations do
 * not require a source, the mask rectangle must cover the destination rectangle. If it does not, the function will fail"; "If the mask bitmap is not a monochrome bitmap, an error occurs"; "If no mask bitmap is supplied,
 * this function behaves exactly like BitBlt, using the foreground raster operation code"; "MaskBlt uses device-dependent bitmaps"; nonzero on success. Answered (decision 0126): a monochrome device-dependent mask (or NULL
 * = BitBlt with the foreground code), the destination and the source as BitBlt; failure (0, last error 87: S-err-param) when the mask is not monochrome or does not cover the rectangle; a source rectangle partly outside
 * the source leaves the destination unchanged there as in BitBlt (S-source-outside). */
void ss_imp_MaskBlt(void)
{
    static const char api[] = "MaskBlt";
    int32_t x = (int32_t)(uint32_t)R[2], y = (int32_t)(uint32_t)R[8], w = (int32_t)(uint32_t)R[9], h = (int32_t)(uint32_t)ss_arg(5);
    uint64_t hsrc = ss_arg(6), hmask = ss_arg(9);
    int32_t xs = (int32_t)(uint32_t)ss_arg(7), ys = (int32_t)(uint32_t)ss_arg(8), xm = (int32_t)(uint32_t)ss_arg(10), ym = (int32_t)(uint32_t)ss_arg(11);
    uint32_t rop = (uint32_t)ss_arg(12), fg_i, bg_i, pat = 0;
    uint32_t fgcode = rop & 0x00FF0000u, bgcode = rop & 0xFF000000u;
    target td, ts;
    gdi_dc *dd, *sd;
    gdi_obj *mo = NULL;
    ss_rsurf mv;
    ss_rrect dr, sr, in, dest_in;
    int us;
    uint64_t n;
    char pre[240];

    ss_gdi_check_thread(api);
    snprintf(pre, sizeof pre, "masked pixel transfer (MaskBlt rop 0x%x, %d x %d to (%d, %d) from (%d, %d), mask 0x%" PRIx64 " at (%d, %d))", (unsigned)rop, (int)w, (int)h, (int)x, (int)y, (int)xs, (int)ys, hmask, (int)xm, (int)ym);
    /* "the low-order word of this value is ignored, and should be zero": the guest passes 0x0029 there (wall 58; the word of the foreground code 0xAA with its low word 0x0029: the guest's MAKEROP4 carries the low word of the code of the page); it is ignored as the page says */
    fg_i = fgcode >> 16;
    bg_i = bgcode >> 24;
    us = ss_r_idx_uses_source(fg_i) || ss_r_idx_uses_source(bg_i);
    if (!get_target(api, pre, R[1], "hdcDest", &td)) { R[0] = 0; return; }
    dd = target_attrs(R[1]);
    mode_check(api, pre, dd, "hdcDest");
    fill_check(api, pre, &td, "hdcDest");
    if (us) {
        if (!get_target(api, pre, hsrc, "hdcSrc", &ts)) { R[0] = 0; return; }
        sd = target_attrs(hsrc);
        mode_check(api, pre, sd, "hdcSrc");
        source_ok(api, pre, &ts, "hdcSrc");
    } else {
        memset(&ts, 0, sizeof ts);
        sd = dd;
    }
    if (us && ts.s.bpp == 1 && td.s.bpp != 1) {
        ts.s.conv_set = 1;
        ts.s.conv_fg = dd->text;
        ts.s.conv_bg = dd->bk;
    }
    if (us && td.s.bpp == 1 && ts.s.bpp != 1) {
        td.s.mono_key_set = 1;
        td.s.mono_key = sd->bk;
    }
    if ((ss_r_idx_uses_pattern(fg_i) || ss_r_idx_uses_pattern(bg_i))) {
        int hollow;

        pat = brush_color(api, pre, dd->brush, 0, &hollow);
        if (hollow) pixel_stop(api, pre, "the raster operation uses the brush and the brush is hollow: not modelled for MaskBlt");
    }
    if (hmask == 0) {
        /* "If no mask bitmap is supplied, this function behaves exactly like BitBlt, using the foreground raster operation code" */
        blit_call(api, pre, R[1], x, y, w, h, hsrc, xs, ys, ss_r_rop3_code(fg_i), 0, 0, 0);
        return;
    }
    mo = live_obj(hmask);
    if (!mo || mo->kind != SS_GDI_KIND_BITMAP) pixel_stop(api, pre, "hbmMask is not a live bitmap of this runtime");
    if (mo->fmt == SS_GDI_BMP_DIB || mo->bm[3] != 1 || mo->bm[2] != 1) {
        ss_set_last_error(SS_GDI_ERROR_INVALID_PARAMETER_);      /* "If the mask bitmap is not a monochrome bitmap, an error occurs" */
        R[0] = 0;
        return;
    }
    if (!ddb_view(mo, &mv)) pixel_stop(api, pre, "out of memory for the pixels of a device-dependent bitmap");
    R[0] = 1;
    if (w < 0 || h < 0 || w == 0 || h == 0) {
        if (w < 0 || h < 0) {
            ss_set_last_error(SS_GDI_ERROR_INVALID_PARAMETER_);
            R[0] = 0;
        }
        return;
    }
    if (xm < 0 || ym < 0 || (int64_t)xm + w > (int64_t)mv.width || (int64_t)ym + h > (int64_t)mv.height) {
        ss_set_last_error(SS_GDI_ERROR_INVALID_PARAMETER_);      /* "the mask rectangle must cover the source rectangle ... If it does not, the function will fail" */
        R[0] = 0;
        return;
    }
    if (!target_live(api, &td)) return;
    dr = dev_rect(dd, &td, x, y, w, h);
    if (us) {
        ss_rrect srcbounds = ts.is_window ? ts.clip : ss_r_bounds(&ts.s);

        sr = dev_rect(sd, &ts, xs, ys, w, h);
        in = sr;
        ss_r_clip(&in, &srcbounds);
        if (ss_r_empty(&in)) return;
        dest_in.x0 = dr.x0 + (in.x0 - sr.x0);
        dest_in.y0 = dr.y0 + (in.y0 - sr.y0);
        dest_in.x1 = dest_in.x0 + (in.x1 - in.x0);
        dest_in.y1 = dest_in.y0 + (in.y1 - in.y0);
        n = 0;
        EACH_CLIP(td, n += ss_r_maskblt(&td.s, CL_, dest_in.x0, dest_in.y0, in.x1 - in.x0, in.y1 - in.y0, &ts.s, in.x0, in.y0, &mv, (int64_t)xm + (in.x0 - sr.x0), (int64_t)ym + (in.y0 - sr.y0), fg_i, bg_i, pat));
        dr = dest_in;
    } else {
        n = 0;
        EACH_CLIP(td, n += ss_r_maskblt(&td.s, CL_, dr.x0, dr.y0, w, h, NULL, 0, 0, &mv, xm, ym, fg_i, bg_i, pat));
    }
    target_wrote(api, &td, dr, n);
}
GDI_STOP(CreateDIBitmap, GDI_WHY_PIXEL)
/* Decision 0129 (stop condition (d'), the first call of a text-drawing API): the stop is the same named stop, but the harness may first record who called and with what (ss_text_hook, weak: a link without
 * it stops exactly as before). The record needs the font that is selected into the DC: ss_gdi_dc_font returns the handle (0 when hdc is not a DC of this table); ss_gdi_font_logfont gives the LOGFONTW of a
 * created font (a stock or default font has none there: 0; tf_for_dc measures those with the system LOGFONTW, decision 0236). Nothing here changes what the call answers: it still stops by name. */
void ss_text_hook(const char *api, uint64_t hdc) __attribute__((weak));
uint64_t ss_gdi_dc_font(uint64_t hdc)
{
    gdi_dc *dc = NULL;

    switch (dc_class(hdc, &dc)) {
    case DCK_SCREEN: return screen_state("ss_gdi_dc_font", hdc)->font;
    case DCK_MEM: return dc->font;
    default: return 0;
    }
}
#define GDI_TEXT_STOP(Name, Why) void ss_imp_##Name(void) { if (ss_text_hook) ss_text_hook(#Name, R[1]); ss_stop(#Name, Why " (decision 0111)"); }
extern int ss_vfs_peek_file(const uint16_t *wpath, const uint8_t **data, uint64_t *size) __attribute__((weak));

/* ---- Text metrics and extents from the substitute font (#1711) ----
 * GetTextMetricsW, GetTextExtentPoint32W and GetTextExtentPointW answer from the TrueType tables (head, hhea, hmtx, OS/2, cmap) of the
 * substitute that the seed holds for the face of the DC's font (lift/harness/seeds/os-fonts/README.md). The choices here are PROVISIONAL,
 * each one where the pages give no value:
 *  - the face: the family names of text_seed_rows, each the Windows name of the file the README gives (arial.ttf is Arial, and so on).
 *    Any other face of a created font has no substitute on the table (Segoe UI, MS Sans Serif): it stops by name. The system font (the stock
 *    SYSTEM_FONT and the default font of a DC, decision 0236) is measured with the Arial substitute (tf_for_dc), at the em size of its LOGFONTW.
 *  - the faces: the Regular face, and for lfWeight 600 or more the bold face of the row (Arial and Tahoma have one: the row's bold file). A face
 *    with no bold file (Lucida Console, MS Gothic, Malgun Gothic, Microsoft YaHei) stops by name for bold. lfItalic stops by name (no italic
 *    face on the table); lfWidth other than 0 (stretched widths) and lfHeight 0 (the default height) stop too.
 *  - lfHeight below 0 is the em size in pixels (MM_TEXT); above 0 it is the cell height, and the em size follows from the OS/2 win metrics.
 *  - every value is round(v * ppem / unitsPerEm), halves away from zero (unhinted advances; hinting is not modelled). The width of a string
 *    is the sum of its rounded advances.
 *  - a character that the font does not map (cmap format 4, glyph 0) stops by name: no width is made up.
 *  - lfCharSet: ANSI or DEFAULT (the charset of the face is reported then), or the charset of the face (the CJK faces).
 *  - an OS/2 table of version below 2 has no usFirstCharIndex, usLastCharIndex, usDefaultChar and usBreakChar: those are 0x20, 0xFF, 0x3F, 0x20.
 *  - the pitch bit of tmPitchAndFamily names a variable pitch (the winGDI.h naming): it is set unless post.isFixedPitch is nonzero. */
typedef struct {
    const char *face;
    const char *file;
    const char *bold;                          /* the bold face of the file (lfWeight 600 or more), or NULL: no bold face on the table */
    uint8_t charset;
} text_seed_row;

static const text_seed_row text_seed_rows[] = {
    { "Arial", "arial.ttf", "arialbd.ttf", 0 },           /* LiberationSans-Regular.ttf and -Bold.ttf, metric-compatible with Arial (S-font-arial) */
    { "Tahoma", "tahoma.ttf", "tahomabd.ttf", 0 },        /* DejaVuSans.ttf and DejaVuSans-Bold.ttf (S-font-tahoma) */
    { "Lucida Console", "lucon.ttf", NULL, 0 },           /* DejaVuSansMono.ttf, the monospaced face (S-font-lucon) */
    { "MS Gothic", "msgothic.ttc", NULL, 128 },           /* NotoSansCJKjp-subset-msgothic.ttc (S-font-msgothic): SHIFTJIS_CHARSET */
    { "Malgun Gothic", "malgun.ttf", NULL, 129 },         /* NotoSansCJKkr-subset-malgun.ttf (M5): HANGUL_CHARSET */
    { "Microsoft YaHei", "msyh.ttc", NULL, 134 },         /* NotoSansCJKsc-subset-msyh.ttc (M5): GB2312_CHARSET */
};

typedef struct {
    const uint8_t *b;                          /* points into the volume or owned */
    uint8_t *owned;                            /* only for a streamed font, released by the text call */
    uint64_t n;
    uint64_t head, hhea, hmtx, os2, post, cmap4;    /* offsets in b of the tables and of the format-4 cmap subtable */
    uint64_t glyf, loca;                            /* the outlines (tf_outlines: read only when a glyph is drawn) */
    int long_loca;
    uint32_t nhm, upem;
    int32_t ppem;
    uint8_t charset;
} text_font;

static const uint8_t *tf_at(const char *api, const text_font *f, uint64_t off, uint64_t len)
{
    if (off > f->n || f->n - off < len) ss_stop(api, "the substitute font is shorter than its tables say (the seed file is damaged)");
    return f->b + off;
}

static uint64_t tf_be(const uint8_t *p, unsigned len)
{
    uint64_t v = 0;

    for (unsigned i = 0; i < len; i++) v = (v << 8) | p[i];
    return v;
}

static uint64_t tf_u(const char *api, const text_font *f, uint64_t off, unsigned len) { return tf_be(tf_at(api, f, off, len), len); }

static uint64_t tf_table(const char *api, const text_font *f, const char *tag)
{
    uint64_t base = 0, nt;
    char why[80];

    if (f->n >= 4 && memcmp(f->b, "ttcf", 4) == 0) base = tf_u(api, f, 12, 4);
    nt = tf_u(api, f, base + 4, 2);
    for (uint64_t i = 0; i < nt; i++) {
        const uint8_t *r = tf_at(api, f, base + 12 + 16 * i, 16);
        if (memcmp(r, tag, 4) == 0) {
            uint64_t off = tf_be(r + 8, 4);

            tf_at(api, f, off, tf_be(r + 12, 4));
            return off;
        }
    }
    snprintf(why, sizeof why, "the substitute font has no %s table (the seed file is damaged)", tag);
    ss_stop(api, why);
}

static uint64_t tf_cmap4(const char *api, const text_font *f, uint64_t cm)
{
    uint64_t nsub = tf_u(api, f, cm + 2, 2), sub = 0;

    for (uint64_t i = 0; i < nsub; i++) {
        const uint8_t *r = tf_at(api, f, cm + 4 + 8 * i, 8);
        uint64_t pid = tf_be(r, 2), eid = tf_be(r + 2, 2), off = cm + tf_be(r + 4, 4);

        if (pid == 3 && eid == 1) { sub = off; break; }
        if (pid == 0 && sub == 0) sub = off;
    }
    if (sub == 0) ss_stop(api, "the substitute font has no Unicode cmap subtable");
    if (tf_u(api, f, sub, 2) != 4) ss_stop(api, "the Unicode cmap of the substitute font is not format 4 (not modelled)");
    return sub;
}

static void tf_open(const char *api, const uint8_t *b, uint64_t n, text_font *f)
{
    f->b = b;
    f->n = n;
    f->head = tf_table(api, f, "head");
    f->hhea = tf_table(api, f, "hhea");
    f->hmtx = tf_table(api, f, "hmtx");
    f->os2 = tf_table(api, f, "OS/2");
    f->post = tf_table(api, f, "post");
    f->cmap4 = tf_cmap4(api, f, tf_table(api, f, "cmap"));
    f->upem = (uint32_t)tf_u(api, f, f->head + 18, 2);
    f->nhm = (uint32_t)tf_u(api, f, f->hhea + 34, 2);
    if (f->upem == 0 || f->nhm == 0) ss_stop(api, "the substitute font has no units per em or no horizontal metrics (the seed file is damaged)");
}

/* The glyph of a UTF-16 unit (cmap format 4, segment search), 0 when the font does not map it. */
static uint32_t tf_glyph(const char *api, const text_font *f, uint32_t c)
{
    uint64_t s = f->cmap4, segx2 = tf_u(api, f, s + 6, 2);
    uint64_t ends = s + 14, starts = ends + segx2 + 2, deltas = starts + segx2, ros = deltas + segx2;

    for (uint64_t i = 0; i < segx2 / 2; i++) {
        uint32_t end = (uint32_t)tf_u(api, f, ends + 2 * i, 2), start, delta, ro, g;

        if (end < c) continue;
        start = (uint32_t)tf_u(api, f, starts + 2 * i, 2);
        if (start > c) return 0;
        delta = (uint32_t)tf_u(api, f, deltas + 2 * i, 2);
        ro = (uint32_t)tf_u(api, f, ros + 2 * i, 2);
        if (ro == 0) return (c + delta) & 0xFFFFu;
        g = (uint32_t)tf_u(api, f, ros + 2 * i + ro + 2 * (c - start), 2);
        return g ? (g + delta) & 0xFFFFu : 0;
    }
    return 0;
}

static int64_t tf_scale(const text_font *f, int64_t v)
{
    int64_t num = v * f->ppem, half = (int64_t)f->upem / 2;

    return num >= 0 ? (num + half) / (int64_t)f->upem : -((-num + half) / (int64_t)f->upem);
}

static int64_t tf_height(const char *api, const text_font *f)
{
    return tf_scale(f, (int64_t)tf_u(api, f, f->os2 + 74, 2)) + tf_scale(f, (int64_t)tf_u(api, f, f->os2 + 76, 2));
}

static int32_t lf_i32(const uint8_t lf[SS_GDI_LOGFONTW_SIZE], unsigned off)
{
    return (int32_t)(uint32_t)(lf[off] | (lf[off + 1] << 8) | (lf[off + 2] << 16) | ((uint32_t)lf[off + 3] << 24));
}

/* The row whose face name is lfFaceName (case-insensitive, the whole name), or NULL. */
static const text_seed_row *text_row_for(const uint8_t lf[SS_GDI_LOGFONTW_SIZE])
{
    for (size_t i = 0; i < sizeof text_seed_rows / sizeof text_seed_rows[0]; i++) {
        const char *face = text_seed_rows[i].face;

        for (unsigned k = 0; k < 32; k++) {
            uint16_t c = (uint16_t)(lf[28 + 2 * k] | (lf[29 + 2 * k] << 8));

            if (face[k] == 0) {
                if (c == 0) return &text_seed_rows[i];
                break;
            }
            if (ss_w_fold(c) != ss_w_fold((uint16_t)(unsigned char)face[k])) break;
        }
    }
    return NULL;
}

/* A streamed substitute has no resident bytes: hand ownership of its buffer to the text call. */
static int tf_file(const char *name, const uint8_t **data, uint64_t *size, uint8_t **owned)
{
    static const char dir[] = "C:\\Windows\\Fonts\\";
    uint16_t w[64];
    size_t i = 0;
    uint8_t *p;
    size_t n;

    for (size_t k = 0; dir[k]; k++) w[i++] = (uint16_t)(unsigned char)dir[k];
    for (size_t k = 0; name[k]; k++) w[i++] = (uint16_t)(unsigned char)name[k];
    w[i] = 0;
    *owned = NULL;
    if (ss_vfs_peek_file && ss_vfs_peek_file(w, data, size)) return 1;
    if (!ss_vfs_path_read || !ss_vfs_path_read(w, 0, NULL, 0, size) || *size > 0x7FFFFFFFu) return 0;
    if (*size == 0) {
        *data = NULL;
        return 1;
    }
    n = (size_t)*size;
    p = malloc(n);
    if (!p || !ss_vfs_path_read(w, 0, p, n, size) || n != *size) {
        free(p);
        return 0;
    }
    *data = p;
    *owned = p;
    return 1;
}

/* Decision 0236 (PROVISIONAL): the stock SYSTEM_FONT, and the default font every DC starts with (the window, screen and memory DCs), are the system
 * font. A font that is not created (ss_gdi_font_logfont gives none) is one of these two or a stop. */
static int is_system_font(uint64_t h)
{
    if (ss_gdi_kind(h) == SS_GDI_KIND_STOCK_FONT) return 1;
    return ss_gdi_kind(h) == SS_GDI_KIND_DEFAULT && objs[slot_of(h)].fmt == SS_GDI_DEFAULT_FONT;
}

/* The font the DC answers for: the LOGFONTW of the font selected into hdc (copied into lf) and the substitute's tables. Every other case stops. */
static void tf_for_dc(const char *api, uint64_t hdc, uint8_t lf[SS_GDI_LOGFONTW_SIZE], text_font *f)
{
    uint64_t hfont = ss_gdi_dc_font(hdc), size = 0;
    const text_seed_row *row;
    const char *file;
    const uint8_t *data = NULL;
    int64_t h, num;
    uint64_t winsum;
    int sys;

    if (hfont == 0) ss_stop(api, "hdc is not a DC of this table (decision 0108): no font of the DC can be read");
    if (ss_gdi_font_logfont(hfont, lf)) {
        sys = 0;
    } else if (is_system_font(hfont)) {
        system_logfont(lf);
        sys = 1;
    } else {
        ss_stop(api, "the font selected into hdc is neither a created font nor the stock or default system font (decision 0108): no LOGFONTW is read for it");
    }
    h = lf_i32(lf, 0);
    if (h == 0) ss_stop(api, "lfHeight 0 (the default height) is not on the pages");
    if (lf_i32(lf, 4) != 0) ss_stop(api, "lfWidth other than 0 (stretched glyph widths) is not modelled");
    if (lf[20] != 0) ss_stop(api, "lfItalic: the table of substitutes holds no italic face (os-fonts/README.md)");
    /* Decision 0236 (PROVISIONAL): the system font is measured and drawn with the Arial substitute, text_seed_rows[0]; no Segoe UI file is made up. */
    row = sys ? &text_seed_rows[0] : text_row_for(lf);
    if (row == NULL) ss_stop(api, "lfFaceName is not on the table of substitutes (lift/harness/seeds/os-fonts/README.md): no font is made up for it");
    if (lf_i32(lf, 16) >= 600) {
        if (row->bold == NULL) ss_stop(api, "lfWeight 600 or more (bold): the table of substitutes has no bold face for this face (os-fonts/README.md)");
        file = row->bold;
    } else {
        file = row->file;
    }
    if (lf[23] != 0 && lf[23] != 1 && lf[23] != row->charset) ss_stop(api, "lfCharSet is neither ANSI, DEFAULT nor the charset of the face: no substitute for it is on the table");
    if (!tf_file(file, &data, &size, &f->owned)) ss_stop(api, "the substitute font file is not on the virtual volume (lift/harness/seeds/vfs-seed-idle1.tsv)");
    tf_open(api, data, size, f);
    f->charset = lf[23] == 1 ? row->charset : lf[23];
    if (h < 0) {
        f->ppem = (int32_t)-h;
    } else {
        winsum = tf_u(api, f, f->os2 + 74, 2) + tf_u(api, f, f->os2 + 76, 2);
        num = h * (int64_t)f->upem;
        f->ppem = winsum == 0 ? 0 : (int32_t)((num + (int64_t)winsum / 2) / (int64_t)winsum);
    }
    if (f->ppem < 1) ss_stop(api, "the em size of lfHeight is below one pixel for this font (not modelled)");
}

static void tf_put_tm(const char *api, const text_font *f, const uint8_t lf[SS_GDI_LOGFONTW_SIZE], uint64_t p)
{
    int64_t winA = (int64_t)tf_u(api, f, f->os2 + 74, 2), winD = (int64_t)tf_u(api, f, f->os2 + 76, 2);
    int64_t height = tf_height(api, f), asc = tf_scale(f, winA), desc = tf_scale(f, winD);
    int64_t lead = (int16_t)tf_u(api, f, f->hhea + 4, 2) - (int16_t)tf_u(api, f, f->hhea + 6, 2) + (int16_t)tf_u(api, f, f->hhea + 8, 2) - (winA + winD);
    int64_t ext = lead > 0 ? tf_scale(f, lead) : 0, internal = height - f->ppem, xavg = (int16_t)tf_u(api, f, f->os2 + 2, 2);
    uint64_t cls = (tf_u(api, f, f->os2 + 30, 2) >> 8) & 0xFFu, ver = tf_u(api, f, f->os2, 2);
    uint64_t first = 0x20, last = 0xFF, def = 0x3F, brk = 0x20, family;
    int fixed = tf_u(api, f, f->post + 12, 4) != 0;
    uint8_t pitch;

    if (internal < 0) internal = 0;
    if (xavg < 0) xavg = 0;
    if (ver >= 2) {
        first = tf_u(api, f, f->os2 + 64, 2);
        last = tf_u(api, f, f->os2 + 66, 2);
        def = tf_u(api, f, f->os2 + 90, 2);
        brk = tf_u(api, f, f->os2 + 92, 2);
    }
    family = fixed ? 0x30 : (cls >= 1 && cls <= 7) ? 0x10 : cls == 8 ? 0x20 : 0;
    pitch = (uint8_t)((fixed ? 0 : 1) | 0x04 | family);
    ss_st(p, 4, (uint32_t)(int32_t)height);
    ss_st(p + 4, 4, (uint32_t)(int32_t)asc);
    ss_st(p + 8, 4, (uint32_t)(int32_t)desc);
    ss_st(p + 12, 4, (uint32_t)(int32_t)internal);
    ss_st(p + 16, 4, (uint32_t)(int32_t)ext);
    ss_st(p + 20, 4, (uint32_t)tf_scale(f, xavg));
    ss_st(p + 24, 4, (uint32_t)tf_scale(f, (int64_t)tf_u(api, f, f->hhea + 10, 2)));
    ss_st(p + 28, 4, tf_u(api, f, f->os2 + 4, 2));
    ss_st(p + 32, 4, 0);
    ss_st(p + 36, 4, (uint32_t)SS_GDC_LOGPIXELSX);
    ss_st(p + 40, 4, (uint32_t)SS_GDC_LOGPIXELSY);
    ss_st(p + 44, 2, first);
    ss_st(p + 46, 2, last);
    ss_st(p + 48, 2, def);
    ss_st(p + 50, 2, brk);
    ss_st(p + 52, 1, 0);
    ss_st(p + 53, 1, lf[21] != 0);
    ss_st(p + 54, 1, lf[22] != 0);
    ss_st(p + 55, 1, pitch);
    ss_st(p + 56, 1, f->charset);
}

static int text_dc_ok(const char *api, uint64_t hdc);

static void tf_extent(const char *api, uint64_t hdc, uint64_t s, int64_t c, uint64_t psz)
{
    uint8_t lf[SS_GDI_LOGFONTW_SIZE];
    text_font f;
    int64_t cx = 0;

    if (psz == 0) {
        ss_warn_once(api, "psizl is NULL: the page does not define it: FALSE, ERROR_INVALID_PARAMETER (assumption)");
        ss_set_last_error(SS_W32_ERR_INVALID_PARAMETER);
        R[0] = 0;
        return;
    }
    if (c < 0 || (c > 0 && s == 0)) {
        ss_warn_once(api, "lpString is NULL or cchString is negative: the page does not define it: FALSE, ERROR_INVALID_PARAMETER (assumption)");
        ss_set_last_error(SS_W32_ERR_INVALID_PARAMETER);
        R[0] = 0;
        return;
    }
    if (!text_dc_ok(api, hdc)) {
        R[0] = 0;
        return;
    }
    tf_for_dc(api, hdc, lf, &f);
    for (int64_t i = 0; i < c; i++) {
        uint32_t ch = (uint32_t)ss_ld(s + 2u * (uint64_t)i, 2), g = tf_glyph(api, &f, ch);
        char why[120];

        if (g == 0) {
            snprintf(why, sizeof why, "U+%04X is not mapped by the substitute font: no width is made up for it", ch);
            ss_stop(api, why);
        }
        cx += tf_scale(&f, (int64_t)tf_u(api, &f, f.hmtx + 4u * (g < f.nhm ? g : f.nhm - 1u), 2));
    }
    ss_st(psz, 4, (uint32_t)(int32_t)cx);
    ss_st(psz + 4, 4, (uint32_t)(int32_t)tf_height(api, &f));
    free(f.owned);
    R[0] = 1;
}

void ss_imp_GetTextMetricsW(void)
{
    static const char api[] = "GetTextMetricsW";
    uint8_t lf[SS_GDI_LOGFONTW_SIZE];
    text_font f;

    ss_gdi_check_thread(api);
    if (R[2] == 0) {
        ss_warn_once(api, "lptm is NULL: the page does not define it: FALSE, ERROR_INVALID_PARAMETER (assumption)");
        ss_set_last_error(SS_W32_ERR_INVALID_PARAMETER);
        R[0] = 0;
        return;
    }
    if (!text_dc_ok(api, R[1])) {
        R[0] = 0;
        return;
    }
    tf_for_dc(api, R[1], lf, &f);
    tf_put_tm(api, &f, lf, R[2]);
    free(f.owned);
    R[0] = 1;
}

void ss_imp_GetTextExtentPoint32W(void)
{
    static const char api[] = "GetTextExtentPoint32W";

    ss_gdi_check_thread(api);
    tf_extent(api, R[1], R[2], (int32_t)(uint32_t)R[8], R[9]);
}

void ss_imp_GetTextExtentPointW(void)
{
    static const char api[] = "GetTextExtentPointW";

    ss_gdi_check_thread(api);
    tf_extent(api, R[1], R[2], (int32_t)(uint32_t)R[8], R[9]);
}

/* gdi32!GetGlyphIndicesW (Issue #2914; the wall is ss_imp_GetGlyphIndicesW in ss_wall_vital.c): the glyph index of each of the c UTF-16 units at s in the font of hdc, from the
 * cmap format 4 of the substitute font (tf_glyph). A unit the font does not map is 0xFFFF when fl has GGI_MARK_NONEXISTING_GLYPHS (the page: the flag replaces a nonexistent glyph
 * by 0xFFFF). Without the flag the page gives the default glyph, which is not modelled here, so the run stops by name and no index is made up. Returns c. */
#define SS_GGI_MARK_NONEXISTING_GLYPHS 0x1u

uint64_t ss_gdi_glyph_indices(uint64_t hdc, uint64_t s, uint64_t c, uint64_t pgi, uint64_t fl)
{
    static const char api[] = "GetGlyphIndicesW";
    uint8_t lf[SS_GDI_LOGFONTW_SIZE];
    text_font f;
    uint64_t i;

    ss_gdi_check_thread(api);
    tf_for_dc(api, hdc, lf, &f);
    for (i = 0; i < c; i++) {
        uint32_t ch = (uint32_t)ss_ld(s + 2u * i, 2), g = tf_glyph(api, &f, ch);

        if (g == 0) {
            char why[120];

            if ((fl & SS_GGI_MARK_NONEXISTING_GLYPHS) == 0) {
                snprintf(why, sizeof why, "U+%04X is not mapped by the substitute font: the default glyph of GetGlyphIndicesW is not modelled", ch);
                ss_stop(api, why);
            }
            g = 0xFFFFu;
        }
        ss_st(pgi + 2u * i, 2, g);
    }
    free(f.owned);
    return c;
}

/* ---- Text drawing (#1728): TextOutW, ExtTextOutW (lpDx NULL) and DrawTextW (one line) ----
 * The glyphs are the TrueType outlines (glyf, simple and composite glyphs; the offsets of a composite, no point matching) of the substitute font of the DC
 * (text_seed_rows). The choices here are PROVISIONAL, each one where the pages give no rule:
 *  - the pen starts at the top-left of the text cell (TA_LEFT | TA_TOP, the defaults of a new DC; SetTextAlign is not on the table and stops by name); the
 *    baseline is tmAscent below the top. The glyphs stand at the sums of the rounded advances of the metrics (#1711): no subpixel positions, no hinting.
 *  - each curve is flattened into straight edges within 1/16 pixel; ss_r_cover (ss_raster.c) gives the coverage (anti-aliasing: the exact width of the span
 *    on each of SS_R_SUB sub-scanlines); ss_r_text_blend mixes the text colour with the destination by the coverage.
 *  - OPAQUE background mode fills the text cell (the advance sum by tmHeight) with the background colour before the glyphs; ETO_OPAQUE fills its lprect.
 *  - ETO_CLIPPED, and DrawTextW without DT_NOCLIP, clip the glyphs to the rectangle.
 * Named stops (decision 0111): a character that the font does not map (no advance is made up either), a target that is not a 24- or 32-bit direct surface.
 * Issue #3046: an ETO option other than ETO_OPAQUE and ETO_CLIPPED, a non-NULL lpDx, a DrawTextW without DT_SINGLELINE or with a flag other than DT_LEFT, DT_CENTER,
 * DT_RIGHT, DT_TOP, DT_VCENTER, DT_BOTTOM, DT_SINGLELINE, DT_NOCLIP and DT_NOPREFIX, a '&' without DT_NOPREFIX (the accelerator is not modelled) are not drawn: the
 * call returns its failure value (FALSE or 0) with ERROR_NOT_SUPPORTED and ss_warn_once (gdi_unsupported), and the run goes on. */
#define TF_FP 256                           /* the device units of a glyph edge: 1/256 pixel */
#define TF_ETO_OPAQUE  0x0002u              /* ExtTextOutW options (wingdi.h; the Learn page gives the names only: UNOFFICIAL numbers) */
#define TF_ETO_CLIPPED 0x0004u

typedef struct {
    int64_t a, b, c, d, dx, dy;             /* x' = a x + c y + dx, y' = b x + d y + dy; a..d are F2Dot14 (16384 = 1.0) */
} tf_mat;

typedef struct {
    const char *api;
    const text_font *f;
    int64_t ox, oy;                         /* the pen of the glyph (1/256 pixel units, device): the origin, the baseline */
    ss_redge *e;
    uint32_t n, cap;
    const char *error;
} tf_draw;

static const tf_mat tf_ident = { 16384, 0, 0, 16384, 0, 0 };

static int64_t tf_rdiv(int64_t a, int64_t b)
{
    if (b < 0) {
        a = -a;
        b = -b;
    }
    return a >= 0 ? (a + b / 2) / b : -((-a + b / 2) / b);
}

static int64_t tf_fdiv(int64_t a, int64_t b)
{
    int64_t q = a / b;

    return (a % b != 0 && (a < 0) != (b < 0)) ? q - 1 : q;
}

static int64_t tf_cdiv(int64_t a, int64_t b) { return -tf_fdiv(-a, b); }

/* The outline tables: read when a glyph is drawn (the metrics need neither). */
static void tf_outlines(const char *api, text_font *f)
{
    f->glyf = tf_table(api, f, "glyf");
    f->loca = tf_table(api, f, "loca");
    f->long_loca = (int16_t)tf_u(api, f, f->head + 50, 2) != 0;
}

static uint64_t tf_loca(const char *api, const text_font *f, uint32_t g)
{
    return f->long_loca ? tf_u(api, f, f->loca + 4u * (uint64_t)g, 4) : 2u * tf_u(api, f, f->loca + 2u * (uint64_t)g, 2);
}

/* The glyph of a UTF-16 unit that the font maps; the unmapped ones stop by name (no advance is made up for them). */
static uint32_t tf_mapped(const char *api, const text_font *f, uint32_t ch)
{
    uint32_t g = tf_glyph(api, f, ch);
    char why[120];

    if (g == 0) {
        snprintf(why, sizeof why, "U+%04X is not mapped by the substitute font: no glyph is made up for it", ch);
        ss_stop(api, why);
    }
    return g;
}

static int64_t tf_adv(const char *api, const text_font *f, uint32_t g)
{
    return tf_scale(f, (int64_t)tf_u(api, f, f->hmtx + 4u * (g < f->nhm ? g : f->nhm - 1u), 2));
}

static int64_t tf_run_width(const char *api, const text_font *f, uint64_t s, int64_t c)
{
    int64_t cx = 0;

    for (int64_t i = 0; i < c; i++) cx += tf_adv(api, f, tf_mapped(api, f, (uint32_t)ss_ld(s + 2u * (uint64_t)i, 2)));
    return cx;
}

static void td_edge(tf_draw *d, int64_t x0, int64_t y0, int64_t x1, int64_t y1)
{
    if (y0 == y1 || d->error) return;
    if (d->n == d->cap) {
        uint32_t nc = d->cap ? 2u * d->cap : 256u;
        ss_redge *p = realloc(d->e, (size_t)nc * sizeof *p);

        if (!p) { d->error = "out of memory for the outline of a glyph"; return; }
        d->e = p;
        d->cap = nc;
    }
    d->e[d->n++] = (ss_redge){ x0, y0, x1, y1 };
}

/* A quadratic curve, flattened into n straight pieces: the deviation of the control point from the chord is at most 1/16 pixel (n * n * 16 >= the deviation). */
static void td_quad(tf_draw *d, int64_t x0, int64_t y0, int64_t cx, int64_t cy, int64_t x1, int64_t y1)
{
    int64_t dev = (llabs(x0 - 2 * cx + x1) + llabs(y0 - 2 * cy + y1)) / 4, n = 1, px = x0, py = y0;

    while (n < 64 && n * n * 16 < dev) n++;
    for (int64_t i = 1; i <= n; i++) {
        int64_t u = n - i, qx = tf_rdiv(u * u * x0 + 2 * u * i * cx + i * i * x1, n * n), qy = tf_rdiv(u * u * y0 + 2 * u * i * cy + i * i * y1, n * n);

        td_edge(d, px, py, qx, qy);
        px = qx;
        py = qy;
    }
}

/* One contour of k points (device units of 1/256 pixel; fl & 1 = on the curve). The TrueType rule: the contour starts at its first on-curve point, or at the
 * midpoint of the first and last points when all are off the curve; two off-curve points in a row imply an on-curve midpoint between them. */
static void td_contour(tf_draw *d, const int64_t *X, const int64_t *Y, const uint8_t *fl, uint32_t k)
{
    uint32_t first = k, b = 0;
    int64_t sx, sy, px, py, cx = 0, cy = 0;
    int ctrl = 0;

    for (uint32_t j = 0; j < k; j++) {
        if (fl[j] & 1) {
            first = j;
            break;
        }
    }
    if (first < k) {
        sx = X[first];
        sy = Y[first];
        b = first + 1;
    } else {
        sx = tf_rdiv(X[0] + X[k - 1], 2);
        sy = tf_rdiv(Y[0] + Y[k - 1], 2);
    }
    px = sx;
    py = sy;
    for (uint32_t j = 0; j < k; j++) {
        uint32_t i = (b + j) % k;

        if (fl[i] & 1) {
            if (ctrl) td_quad(d, px, py, cx, cy, X[i], Y[i]);
            else td_edge(d, px, py, X[i], Y[i]);
            px = X[i];
            py = Y[i];
            ctrl = 0;
        } else {
            if (ctrl) {
                int64_t mx = tf_rdiv(cx + X[i], 2), my = tf_rdiv(cy + Y[i], 2);

                td_quad(d, px, py, cx, cy, mx, my);
                px = mx;
                py = my;
            }
            cx = X[i];
            cy = Y[i];
            ctrl = 1;
        }
    }
    if (ctrl) td_quad(d, px, py, cx, cy, sx, sy);
    else td_edge(d, px, py, sx, sy);
}

/* A font-unit point, transformed by m, in the device units of the pen (1/256 pixel): the scale is ppem / unitsPerEm, rounded. */
static void td_map(const tf_draw *d, const tf_mat *m, int64_t x, int64_t y, int64_t *X, int64_t *Y)
{
    int64_t u = tf_rdiv(m->a * x + m->c * y, 16384) + m->dx, v = tf_rdiv(m->b * x + m->d * y, 16384) + m->dy;

    *X = d->ox + tf_rdiv(u * d->f->ppem * TF_FP, (int64_t)d->f->upem);
    *Y = d->oy - tf_rdiv(v * d->f->ppem * TF_FP, (int64_t)d->f->upem);
}

static void td_simple(tf_draw *d, uint64_t at, uint32_t nc, const tf_mat *m)
{
    const char *api = d->api;
    const text_font *f = d->f;
    uint64_t p = at + 10;
    uint32_t np, k = 0;
    int64_t x = 0, y = 0, *xs, *ys, *X, *Y;
    uint8_t *fl;
    void *blk;

    np = (uint32_t)tf_u(api, f, p + 2u * (nc - 1u), 2) + 1u;
    p += 2u * nc;
    p += 2u + tf_u(api, f, p, 2);
    blk = malloc((size_t)np * (4 * sizeof(int64_t) + 1));
    if (!blk) { d->error = "out of memory for the outline of a glyph"; return; }
    xs = blk;
    ys = xs + np;
    X = ys + np;
    Y = X + np;
    fl = (uint8_t *)(Y + np);
    for (uint32_t i = 0; i < np;) {
        uint8_t v = (uint8_t)tf_u(api, f, p++, 1);

        fl[i++] = v;
        if (v & 8) {
            uint8_t r = (uint8_t)tf_u(api, f, p++, 1);

            while (r-- && i < np) fl[i++] = v;
        }
    }
    for (uint32_t i = 0; i < np; i++) {
        uint8_t v = fl[i];

        if (v & 2) {
            int64_t dv = (int64_t)tf_u(api, f, p++, 1);

            x += (v & 16) ? dv : -dv;
        } else if (!(v & 16)) {
            x += (int16_t)tf_u(api, f, p, 2);
            p += 2;
        }
        xs[i] = x;
    }
    for (uint32_t i = 0; i < np; i++) {
        uint8_t v = fl[i];

        if (v & 4) {
            int64_t dv = (int64_t)tf_u(api, f, p++, 1);

            y += (v & 32) ? dv : -dv;
        } else if (!(v & 32)) {
            y += (int16_t)tf_u(api, f, p, 2);
            p += 2;
        }
        ys[i] = y;
    }
    for (uint32_t i = 0; i < np; i++) td_map(d, m, xs[i], ys[i], &X[i], &Y[i]);
    for (uint32_t c = 0; c < nc; c++) {
        uint32_t e = (uint32_t)tf_u(api, f, at + 10 + 2u * c, 2);

        if (e < k || e >= np) {
            free(blk);
            d->error = "the endPtsOfContours of a glyph are not increasing (the glyph data is damaged)";
            return;
        }
        td_contour(d, X + k, Y + k, fl + k, e - k + 1);
        k = e + 1;
    }
    free(blk);
}

static void td_glyph(tf_draw *d, uint32_t g, const tf_mat *m, int depth);

/* A composite glyph: each component is drawn with its own transform (scale, two-by-two) and offset, composed with the transform of the composite. */
static void td_composite(tf_draw *d, uint64_t at, const tf_mat *m, int depth)
{
    const char *api = d->api;
    const text_font *f = d->f;
    uint64_t p = at + 10;
    uint32_t flags;

    do {
        uint32_t g;
        int64_t a1, a2;
        tf_mat c, r;

        flags = (uint32_t)tf_u(api, f, p, 2);
        g = (uint32_t)tf_u(api, f, p + 2, 2);
        p += 4;
        if (flags & 1) {
            a1 = (int16_t)tf_u(api, f, p, 2);
            a2 = (int16_t)tf_u(api, f, p + 2, 2);
            p += 4;
        } else {
            a1 = (int8_t)tf_u(api, f, p, 1);
            a2 = (int8_t)tf_u(api, f, p + 1, 1);
            p += 2;
        }
        if (!(flags & 2)) { d->error = "a composite glyph is placed by point matching (ARGS_ARE_XY_VALUES clear): not modelled"; return; }
        if (flags & 0x800) { d->error = "a composite glyph scales its component offset (SCALED_COMPONENT_OFFSET): not modelled"; return; }
        c = tf_ident;
        c.dx = a1;
        c.dy = a2;
        if (flags & 8) {
            c.a = c.d = (int16_t)tf_u(api, f, p, 2);
            p += 2;
        } else if (flags & 0x40) {
            c.a = (int16_t)tf_u(api, f, p, 2);
            c.d = (int16_t)tf_u(api, f, p + 2, 2);
            p += 4;
        } else if (flags & 0x80) {
            c.a = (int16_t)tf_u(api, f, p, 2);
            c.b = (int16_t)tf_u(api, f, p + 2, 2);
            c.c = (int16_t)tf_u(api, f, p + 4, 2);
            c.d = (int16_t)tf_u(api, f, p + 6, 2);
            p += 8;
        }
        r.a = tf_rdiv(m->a * c.a + m->c * c.b, 16384);
        r.b = tf_rdiv(m->b * c.a + m->d * c.b, 16384);
        r.c = tf_rdiv(m->a * c.c + m->c * c.d, 16384);
        r.d = tf_rdiv(m->b * c.c + m->d * c.d, 16384);
        r.dx = tf_rdiv(m->a * c.dx + m->c * c.dy, 16384) + m->dx;
        r.dy = tf_rdiv(m->b * c.dx + m->d * c.dy, 16384) + m->dy;
        td_glyph(d, g, &r, depth + 1);
    } while (!d->error && (flags & 0x20));
}

/* The edges of glyph g (the empty glyph of a space adds none). Depth counts the nesting of composites. */
static void td_glyph(tf_draw *d, uint32_t g, const tf_mat *m, int depth)
{
    const char *api = d->api;
    const text_font *f = d->f;
    uint64_t at, end;
    int64_t nc;

    if (d->error) return;
    if (depth > 8) { d->error = "a composite glyph nests more than 8 components deep (not modelled)"; return; }
    at = f->glyf + tf_loca(api, f, g);
    end = f->glyf + tf_loca(api, f, g + 1);
    if (end <= at) return;
    nc = (int16_t)tf_u(api, f, at, 2);
    if (nc > 0) td_simple(d, at, (uint32_t)nc, m);
    else if (nc < 0) td_composite(d, at, m, depth);
}

static ss_rrect rect_union(ss_rrect a, ss_rrect b)
{
    if (a.x1 <= a.x0 || a.y1 <= a.y0) return b;
    if (b.x1 <= b.x0 || b.y1 <= b.y0) return a;
    return (ss_rrect){ a.x0 < b.x0 ? a.x0 : b.x0, a.y0 < b.y0 ? a.y0 : b.y0, a.x1 > b.x1 ? a.x1 : b.x1, a.y1 > b.y1 ? a.y1 : b.y1 };
}

/* The coverage of the edges of d (the glyph's pen is d->ox, d->oy) blended into the target with the text colour fg. The mask is the pixel box of the
 * edges; wr grows by the box and n by the pixels written. */
static int td_mask(tf_draw *d, ss_rrect *box, uint8_t **out)
{
    int64_t mnx = INT64_MAX, mny = INT64_MAX, mxx = INT64_MIN, mxy = INT64_MIN, bx0, by0, bw, bh;
    uint8_t *mask;

    *out = NULL;
    if (d->n == 0) return 1;
    for (uint32_t i = 0; i < d->n; i++) {
        const ss_redge *q = &d->e[i];

        if (q->x0 < mnx) mnx = q->x0;
        if (q->x1 < mnx) mnx = q->x1;
        if (q->x0 > mxx) mxx = q->x0;
        if (q->x1 > mxx) mxx = q->x1;
        if (q->y0 < mny) mny = q->y0;
        if (q->y1 < mny) mny = q->y1;
        if (q->y0 > mxy) mxy = q->y0;
        if (q->y1 > mxy) mxy = q->y1;
    }
    bx0 = tf_fdiv(mnx, TF_FP);
    by0 = tf_fdiv(mny, TF_FP);
    bw = tf_cdiv(mxx, TF_FP) - bx0;
    bh = tf_cdiv(mxy, TF_FP) - by0;
    if (bw <= 0 || bh <= 0) return 1;
    for (uint32_t i = 0; i < d->n; i++) {
        d->e[i].x0 -= bx0 * TF_FP;
        d->e[i].x1 -= bx0 * TF_FP;
        d->e[i].y0 -= by0 * TF_FP;
        d->e[i].y1 -= by0 * TF_FP;
    }
    mask = calloc((size_t)bw * (size_t)bh, 1);
    if (!mask) return 0;
    if (!ss_r_cover(d->e, d->n, (uint32_t)bw, (uint32_t)bh, mask)) {
        free(mask);
        return 0;
    }
    *box = (ss_rrect){bx0, by0, bx0 + bw, by0 + bh};
    *out = mask;
    return 1;
}

static void td_paint(const char *api, tf_draw *d, target *t, uint32_t fg, uint64_t *n, ss_rrect *wr)
{
    ss_rrect box;
    uint8_t *mask;

    if (!td_mask(d, &box, &mask)) ss_stop(api, "out of memory for the coverage of a glyph");
    if (!mask) return;
    EACH_CLIP(*t, *n += ss_r_text_blend(&t->s, CL_, box.x0, box.y0, (uint32_t)(box.x1 - box.x0),
                                      (uint32_t)(box.y1 - box.y0), mask, fg));
    *wr = rect_union(*wr, box);
    free(mask);
}

const char *ss_gdi_gfx_font_name(unsigned index)
{
    return index < sizeof text_seed_rows / sizeof text_seed_rows[0] ? text_seed_rows[index].face : NULL;
}

int ss_gdi_gfx_find_font(const uint16_t *name)
{
    for (unsigned i = 0; ; i++) {
        const char *face = ss_gdi_gfx_font_name(i);
        unsigned j = 0;

        if (!face) break;
        while (face[j] && ss_w_fold(name[j]) == ss_w_fold((uint8_t)face[j])) j++;
        if (!face[j] && !name[j]) return (int)i;
    }
    return -1;
}

static int64_t gfx_advance(const text_font *f, uint32_t ch, uint32_t *glyph)
{
    const char *api = "GfxText";
    *glyph = tf_glyph(api, f, ch == '\t' ? ' ' : ch);
    if (!*glyph) *glyph = tf_glyph(api, f, '?');
    return (ch == '\t' ? 4 : 1) * tf_adv(api, f, *glyph);
}

int ss_gdi_gfx_text(unsigned face, unsigned weight, float size, uint64_t text, uint32_t len,
                    ss_gfx_text_flow flow, ss_gfx_text_metrics *metrics,
                    int64_t x, int64_t y, ss_gfx_glyph glyph, void *ctx)
{
    static const char api[] = "GfxText";
    text_font f = {0};
    const text_seed_row *row;
    const uint8_t *data;
    uint64_t bytes;
    int64_t asc, line_height;
    uint32_t start = 0;
    ss_gfx_text_metrics m = {0};
    tf_draw d = {0};
    int ok = 1;

    if (!ss_gdi_gfx_font_name(face) || !(size >= 1 && size <= 256) || len > 65535 ||
        !(flow.max_width >= 0 && flow.max_width < 2147483647.0f) || flow.align > 2) return 0;
    row = &text_seed_rows[face];
    if (!tf_file(weight >= 600 && row->bold ? row->bold : row->file, &data, &bytes, &f.owned)) return 0;
    tf_open(api, data, bytes, &f);
    f.ppem = (int32_t)(size + 0.5f);
    asc = tf_scale(&f, (int64_t)tf_u(api, &f, f.os2 + 74, 2));
    line_height = tf_height(api, &f);
    if (glyph) tf_outlines(api, &f);
    d.api = api;
    d.f = &f;
    for (;;) {
        uint32_t end = start, next = start, last_break = start;
        int64_t pen = 0, visible = 0, break_pen = 0, break_visible = 0;

        while (end < len) {
            uint32_t ch = (uint32_t)ss_ld(text + 2u * end, 2), g;
            if (ch == '\r' || ch == '\n') {
                next = end + 1;
                if (ch == '\r' && next < len && ss_ld(text + 2u * next, 2) == '\n') next++;
                break;
            }
            int64_t advance = gfx_advance(&f, ch, &g);
            int space = ch == ' ' || ch == '\t';
            if (flow.wrap && !space && end > start && pen + advance > flow.max_width) {
                if (last_break > start) {
                    end = last_break; pen = break_pen; visible = break_visible;
                }
                next = end;
                break;
            }
            pen += advance;
            end++;
            next = end;
            if (space) { last_break = end; break_pen = pen; break_visible = visible; }
            else visible = pen;
        }
        float left = flow.align ? (flow.max_width - (float)visible) / (flow.align == 1 ? 1 : 2) : 0;
        if (!m.lines || left < m.left) m.left = left;
        if (visible > m.width) m.width = (float)visible;
        if (pen > m.width_trailing) m.width_trailing = (float)pen;
        m.lines++;

        if (glyph) {
            int64_t pos = x + (int64_t)(left < 0 ? left - 0.5 : left + 0.5);
            for (uint32_t i = start; i < end; i++) {
                uint32_t ch = (uint32_t)ss_ld(text + 2u * i, 2), g;
                int64_t advance = gfx_advance(&f, ch, &g);
                if (ch == ' ' || ch == '\t') { pos += advance; continue; }
                ss_rrect box;
                uint8_t *mask;

                d.ox = pos * TF_FP;
                d.oy = (y + (m.lines - 1) * line_height + asc) * TF_FP;
                d.n = 0;
                td_glyph(&d, g, &tf_ident, 0);
                if (d.error || !td_mask(&d, &box, &mask)) { ok = 0; break; }
                if (mask) {
                    glyph(ctx, box.x0, box.y0, (uint32_t)(box.x1 - box.x0), (uint32_t)(box.y1 - box.y0), mask);
                    free(mask);
                }
                pos += advance;
            }
        }
        if (!ok || end == len) break;
        start = next;
    }
    m.height = (float)(m.lines * line_height);
    if (metrics) *metrics = m;
    free(d.e);
    free(f.owned);
    return ok;
}

static void clip_target(target *t, ss_rrect r)
{
    ss_r_clip(&t->clip, &r);
    for (uint32_t k = 0; k < t->npieces; k++) ss_r_clip(&t->pieces[k], &r);
}

static ss_rrect lrect_dev(const gdi_dc *dc, const target *t, const ss_rrect *lr)
{
    return dev_rect(dc, t, lr->x0, lr->y0, lr->x1 - lr->x0, lr->y1 - lr->y0);
}

/* The window-API trace of one text call (ss_win_api_trace_on): one line with the API, the hdc, the logical point, the count and the first TEXT_TRACE_UNITS
 * UTF-16 units of the string (read only while the trace is on); a longer string is marked truncated. */
#define TEXT_TRACE_UNITS 256

static void text_trace(const char *api, uint64_t hdc, int64_t x, int64_t y, uint64_t s, int64_t c)
{
    int64_t m = c < TEXT_TRACE_UNITS ? c : TEXT_TRACE_UNITS;

    fprintf(stderr, "window-api: %s hdc=%#" PRIx64 " x=%lld y=%lld c=%lld units=", api, hdc, (long long)x, (long long)y, (long long)c);
    for (int64_t k = 0; k < m; k++) fprintf(stderr, "%s%04llx", k ? " " : "", (unsigned long long)ss_ld(s + 2u * (uint64_t)k, 2));
    if (m < c) fprintf(stderr, " truncated (%lld of %lld units)", (long long)m, (long long)c);
    fprintf(stderr, "\n");
}

/* The text of one call (the pen at the logical point (x, y), the string s of c UTF-16 units): fill, when not NULL, is the ETO_OPAQUE rectangle, clip, when not NULL,
 * the ETO_CLIPPED rectangle (both logical). TextOutW, ExtTextOutW and DrawTextW all draw here, so the window-API trace is written here. Answers 1 when the text is
 * drawn (or discarded at a hidden window, as target_live says), 0 when the target is refused: get_target has warned and set the last error. */
static int text_draw(const char *api, uint64_t hdc, int64_t x, int64_t y, uint64_t s, int64_t c, const ss_rrect *fill, const ss_rrect *clip, text_font *f)
{
    static const char pre[] = "drawing the text";
    tf_draw d;
    target t;
    gdi_dc *dc;
    ss_rrect cell, wr;
    int64_t asc, pen;
    uint64_t n = 0;

    if (ss_win_api_trace_on()) text_trace(api, hdc, x, y, s, c);
    tf_outlines(api, f);
    if (!get_target(api, pre, hdc, "hdc", &t)) return 0;
    dc = target_attrs(hdc);
    mode_check(api, pre, dc, "hdc");
    if (!target_live(api, &t)) return 1;
    if (!ss_r_direct(&t.s)) pixel_stop(api, pre, "the target is not a 24- or 32-bit RGB surface: the glyphs are mixed into its pixels, and the other forms have no page for the mixing (decision 0126)");
    asc = tf_scale(f, (int64_t)tf_u(api, f, f->os2 + 74, 2));
    cell = dev_rect(dc, &t, x, y, tf_run_width(api, f, s, c), tf_height(api, f));
    wr = cell;
    if (fill) {
        ss_rrect fr = lrect_dev(dc, &t, fill);

        EACH_CLIP(t, n += ss_r_rop_rect(&t.s, CL_, fr, SS_R_PATCOPY_IDX, dc->bk));
        wr = rect_union(wr, fr);
    }
    if (clip) clip_target(&t, lrect_dev(dc, &t, clip));
    if (dc->bk_mode == SS_GDI_OPAQUE) EACH_CLIP(t, n += ss_r_rop_rect(&t.s, CL_, cell, SS_R_PATCOPY_IDX, dc->bk));
    memset(&d, 0, sizeof d);
    d.api = api;
    d.f = f;
    pen = cell.x0;
    for (int64_t k = 0; k < c; k++) {
        uint32_t g = tf_mapped(api, f, (uint32_t)ss_ld(s + 2u * (uint64_t)k, 2));
        tf_mat id = tf_ident;

        d.ox = pen * TF_FP;
        d.oy = (cell.y0 + asc) * TF_FP;
        d.n = 0;
        td_glyph(&d, g, &id, 0);
        if (d.error) {
            free(d.e);
            ss_stop(api, d.error);
        }
        td_paint(api, &d, &t, dc->text, &n, &wr);
        pen += tf_adv(api, f, g);
    }
    free(d.e);
    target_wrote(api, &t, wr, n);
    return 1;
}

/* Issue #3046: the font of a text call is read from its DC (tf_for_dc), so a hdc that is not a DC of this runtime fails the call here: the caller returns its failure value. */
static int text_dc_ok(const char *api, uint64_t hdc)
{
    int k = dc_class(hdc, NULL);

    if (k == DCK_SCREEN || k == DCK_MEM) return 1;
    invalid_dc(api, "hdc is not a live DC of this runtime (NULL, deleted, a number never issued or another kind of handle): ERROR_INVALID_HANDLE (assumption)");
    return 0;
}

static int text_run(const char *api, uint64_t hdc, int64_t x, int64_t y, uint64_t s, int64_t c, const ss_rrect *fill, const ss_rrect *clip)
{
    uint8_t lf[SS_GDI_LOGFONTW_SIZE];
    text_font f;
    int ok;

    tf_for_dc(api, hdc, lf, &f);
    ok = text_draw(api, hdc, x, y, s, c, fill, clip, &f);
    free(f.owned);
    return ok;
}

void ss_imp_TextOutW(void)
{
    static const char api[] = "TextOutW";
    int64_t x = (int32_t)(uint32_t)R[2], y = (int32_t)(uint32_t)R[8], c = (int32_t)(uint32_t)ss_arg(5);
    uint64_t hdc = R[1], s = R[9];

    ss_gdi_check_thread(api);
    if (c < 0 || (c > 0 && s == 0)) {
        ss_warn_once(api, "lpString is NULL or cchString is negative: the page does not define it: FALSE, ERROR_INVALID_PARAMETER (assumption)");
        ss_set_last_error(SS_W32_ERR_INVALID_PARAMETER);
        R[0] = 0;
        return;
    }
    if (!text_dc_ok(api, hdc)) {
        R[0] = 0;
        return;
    }
    R[0] = text_run(api, hdc, x, y, s, c, NULL, NULL);
}

/* gdi32!ExtTextOutW: BOOL f(HDC hdc rcx, int x edx, int y r8d, UINT options r9d, const RECT *lprect [5], LPCWSTR lpString [6], UINT c [7], const INT *lpDx [8]). */
void ss_imp_ExtTextOutW(void)
{
    static const char api[] = "ExtTextOutW";
    uint64_t hdc = R[1], lprect = ss_arg(5), s = ss_arg(6), lpdx = ss_arg(8);
    uint32_t opts = (uint32_t)R[9];
    int64_t x = (int32_t)(uint32_t)R[2], y = (int32_t)(uint32_t)R[8], c = (int32_t)(uint32_t)ss_arg(7);
    ss_rrect r = { 0, 0, 0, 0 };
    char why[160];

    ss_gdi_check_thread(api);
    if (opts & ~(uint32_t)(TF_ETO_OPAQUE | TF_ETO_CLIPPED)) {
        snprintf(why, sizeof why, "options %#x: only ETO_OPAQUE (2) and ETO_CLIPPED (4) are answered (the page's other flags are not modelled): FALSE, ERROR_NOT_SUPPORTED", (unsigned)opts);
        gdi_unsupported(api, why, 0);
        return;
    }
    if (lpdx != 0) {
        gdi_unsupported(api, "lpDx is not NULL: the positions of the characters are not modelled (only the advances of the font): FALSE, ERROR_NOT_SUPPORTED", 0);
        return;
    }
    if (c < 0 || (c > 0 && s == 0)) {
        ss_warn_once(api, "lpString is NULL or cchString is negative: the page does not define it: FALSE, ERROR_INVALID_PARAMETER (assumption)");
        ss_set_last_error(SS_W32_ERR_INVALID_PARAMETER);
        R[0] = 0;
        return;
    }
    if (!text_dc_ok(api, hdc)) {
        R[0] = 0;
        return;
    }
    if (opts & (TF_ETO_OPAQUE | TF_ETO_CLIPPED)) {
        if (lprect == 0) {
            ss_warn_once(api, "lprect is NULL with ETO_OPAQUE or ETO_CLIPPED: the page does not define it: FALSE, ERROR_INVALID_PARAMETER (assumption)");
            ss_set_last_error(SS_W32_ERR_INVALID_PARAMETER);
            R[0] = 0;
            return;
        }
        r.x0 = (int32_t)(uint32_t)ss_ld(lprect, 4);
        r.y0 = (int32_t)(uint32_t)ss_ld(lprect + 4u, 4);
        r.x1 = (int32_t)(uint32_t)ss_ld(lprect + 8u, 4);
        r.y1 = (int32_t)(uint32_t)ss_ld(lprect + 12u, 4);
    }
    R[0] = text_run(api, hdc, x, y, s, c, (opts & TF_ETO_OPAQUE) ? &r : NULL, (opts & TF_ETO_CLIPPED) ? &r : NULL);
}

/* gdi32!DrawTextW: int f(HDC hdc rcx, LPCWSTR lpchText rdx, int cchText r8d, LPRECT lprc r9, UINT format [5]). Answered: one line (DT_SINGLELINE). The text
 * is placed by DT_LEFT / DT_CENTER / DT_RIGHT and DT_TOP / DT_VCENTER / DT_BOTTOM in the rectangle (the cell is tmHeight high); the return value is the
 * height of the text (tmHeight), or 0 when the target is refused (get_target warned it). cchText -1 is a NUL-terminated string (read up to 4096 units). */
void ss_imp_DrawTextW(void)
{
    static const char api[] = "DrawTextW";
    uint64_t hdc = R[1], s = R[2], prc = R[9];
    uint32_t fmt = (uint32_t)ss_arg(5);
    int64_t cch = (int32_t)(uint32_t)R[8], n = 0, cx, cy, l, tp, rt, b, x, y;
    ss_rrect rc;
    uint8_t lf[SS_GDI_LOGFONTW_SIZE];
    text_font f;
    int ok;
    char why[200];

    ss_gdi_check_thread(api);
    if (!(fmt & 0x20)) {
        gdi_unsupported(api, "DT_SINGLELINE is not set: only one line is answered (the word breaks and the line breaks are not modelled): 0, ERROR_NOT_SUPPORTED", 0);
        return;
    }
    if ((fmt & 3) == 3 || (fmt & 0x0C) == 0x0C || (fmt & ~(uint32_t)(0x03 | 0x0C | 0x20 | 0x100 | 0x800)) != 0) {
        snprintf(why, sizeof why, "format %#x: only DT_LEFT, DT_CENTER, DT_RIGHT, DT_TOP, DT_VCENTER, DT_BOTTOM, DT_SINGLELINE, DT_NOCLIP and DT_NOPREFIX are answered: 0, ERROR_NOT_SUPPORTED", (unsigned)fmt);
        gdi_unsupported(api, why, 0);
        return;
    }
    if (prc == 0) {
        ss_warn_once(api, "lprc is NULL: the page does not define it: 0, ERROR_INVALID_PARAMETER (assumption)");
        ss_set_last_error(SS_W32_ERR_INVALID_PARAMETER);
        R[0] = 0;
        return;
    }
    if (!text_dc_ok(api, hdc)) {
        R[0] = 0;
        return;
    }
    if (cch == -1) {
        while (s != 0 && n < 4096 && ss_ld(s + 2u * (uint64_t)n, 2) != 0) n++;
        if (n == 4096) ss_stop(api, "the string of cchText -1 has no NUL within 4096 units (not modelled)");
    } else if (cch < 0) {
        ss_warn_once(api, "cchText is negative (other than -1): the page does not define it: 0, ERROR_INVALID_PARAMETER (assumption)");
        ss_set_last_error(SS_W32_ERR_INVALID_PARAMETER);
        R[0] = 0;
        return;
    } else {
        n = cch;
    }
    if (n > 0 && s == 0) {
        ss_warn_once(api, "lpchText is NULL: the page does not define it: 0, ERROR_INVALID_PARAMETER (assumption)");
        ss_set_last_error(SS_W32_ERR_INVALID_PARAMETER);
        R[0] = 0;
        return;
    }
    if (!(fmt & 0x800)) {
        for (int64_t i = 0; i < n; i++) {
            if (ss_ld(s + 2u * (uint64_t)i, 2) == '&') {
                gdi_unsupported(api, "the text has '&' and DT_NOPREFIX is not set: the accelerator prefix is not modelled: 0, ERROR_NOT_SUPPORTED", 0);
                return;
            }
        }
    }
    l = (int32_t)(uint32_t)ss_ld(prc, 4);
    tp = (int32_t)(uint32_t)ss_ld(prc + 4u, 4);
    rt = (int32_t)(uint32_t)ss_ld(prc + 8u, 4);
    b = (int32_t)(uint32_t)ss_ld(prc + 12u, 4);
    rc = (ss_rrect){ l, tp, rt, b };
    tf_for_dc(api, hdc, lf, &f);
    cx = tf_run_width(api, &f, s, n);
    cy = tf_height(api, &f);
    x = l;
    if (fmt & 1) x = l + (rt - l - cx) / 2;
    else if (fmt & 2) x = rt - cx;
    y = tp;
    if (fmt & 4) y = tp + (b - tp - cy) / 2;
    else if (fmt & 8) y = b - cy;
    ok = text_draw(api, hdc, x, y, s, n, NULL, (fmt & 0x100) ? NULL : &rc, &f);
    free(f.owned);
    R[0] = ok ? (uint64_t)cy : 0;
}

/* gdi32!RectVisible: BOOL f(HDC hdc rcx, const RECT *lprect rdx). Decision 0191 (PROVISIONAL; decision 0284: no longer opt-in -- until then only a build with the layer-4 marker row of harness/seeds/ia2-imports.txt, else the stop of decision 0111;
 * wall ia2-W27: Options > Manage accounts). Learn (wingdi.h, "RectVisible function"): "determines whether any part of the specified rectangle lies within the clipping region of a device context"; the rectangle is in
 * logical coordinates; the return value is nonzero when "some portion of the rectangle lies within the clipping region", zero otherwise. The clipping region of a DC here is what BitBlt and FillRect use: the visible
 * rectangle of the target (or the pieces of an application-defined clipping region inside it, decision 0123/0142). An empty or inverted rectangle has no part inside: 0 (a reading); a window that is not visible: 0
 * (nothing is drawn there); lprect NULL stops (the page does not define it). The last error is left alone. */
void ss_imp_RectVisible(void)
{
    static const char api[] = "RectVisible";
    uint64_t prc = R[2];
    int32_t l, tp, rt, b;
    int vis = 0;
    target t;
    gdi_dc *dc;
    ss_rrect r;
    char pre[120] = "testing a rectangle against the clipping region";

    ss_gdi_check_thread(api);
    if (!get_target(api, pre, R[1], "hdc", &t)) { R[0] = 0; return; }
    dc = target_attrs(R[1]);
    mode_check(api, pre, dc, "hdc");
    if (prc == 0) {
        ss_warn_once(api, "lprect is NULL: the page does not define it: 0, ERROR_INVALID_PARAMETER (assumption)");
        ss_set_last_error(SS_W32_ERR_INVALID_PARAMETER);
        R[0] = 0;
        return;
    }
    l = (int32_t)(uint32_t)ss_ld(prc, 4);
    tp = (int32_t)(uint32_t)ss_ld(prc + 4u, 4);
    rt = (int32_t)(uint32_t)ss_ld(prc + 8u, 4);
    b = (int32_t)(uint32_t)ss_ld(prc + 12u, 4);
    R[0] = 0;
    if (b <= tp || rt <= l || (t.is_window && t.hidden)) return;
    r = dev_rect(dc, &t, l, tp, (int64_t)rt - l, (int64_t)b - tp);
    EACH_CLIP(t, { ss_rrect x = r; ss_r_clip(&x, CL_); if (!ss_r_empty(&x)) vis = 1; });
    R[0] = (uint64_t)vis;
}
GDI_STOP(GetRandomRgn, GDI_WHY_REGION)
GDI_STOP(GetNearestPaletteIndex, GDI_WHY_PAL)
GDI_STOP(ResizePalette, GDI_WHY_PAL)
GDI_STOP(GetSystemPaletteEntries, GDI_WHY_PAL)
GDI_STOP(GetDCOrgEx, GDI_WHY_ORG)
GDI_STOP(GetEnhMetaFileHeader, GDI_WHY_META)
GDI_STOP(PlayEnhMetaFile, GDI_WHY_META)
GDI_STOP(GetEnhMetaFileBits, GDI_WHY_META)
GDI_STOP(GetEnhMetaFilePaletteEntries, GDI_WHY_META)
GDI_STOP(GetWinMetaFileBits, GDI_WHY_META)
GDI_STOP(GetEnhMetaFileDescriptionW, GDI_WHY_META)
GDI_STOP(DeleteEnhMetaFile, GDI_WHY_META)
GDI_STOP(SetEnhMetaFileBits, GDI_WHY_META)
GDI_STOP(CopyEnhMetaFileW, GDI_WHY_META)
GDI_STOP(SetWinMetaFileBits, GDI_WHY_META)
GDI_STOP(DrawEdge, GDI_WHY_DRAW)
GDI_STOP(DrawFocusRect, GDI_WHY_DRAW)
GDI_STOP(DrawFrameControl, GDI_WHY_DRAW)
GDI_TEXT_STOP(DrawTextExW, GDI_WHY_GLYPH)
GDI_STOP(DrawIcon, GDI_WHY_DRAW)
GDI_STOP(DrawIconEx, GDI_WHY_DRAW)
GDI_STOP(CreateIcon, GDI_WHY_PIXEL)
GDI_STOP(LoadBitmapW, GDI_WHY_PIXEL)

static void put_u32_(uint64_t a, uint32_t v) { ss_st(a, 4, v); }

/* ---- Regions (decision 0123 walls 46-49, PROVISIONAL; STATE ONLY: nothing is drawn) ----
 * A region is a set of pixels held as non-overlapping rectangles in the normal form of Y-X bands (rectangles sorted by top and then by left; the rectangles of one band have the same top and bottom, do not touch each other horizontally, and a
 * band is merged with the band below it when the two have the same horizontal spans and touch): two regions with the same pixels have the same rectangles, so EqualRgn compares the lists. (Decision 0229: there is no limit on the number of rectangles any more; decision 0123 had 64, a limit of this environment,
 * not a Windows rule: a result with more rectangles stops by name). Learn (the page of each API): CreateRectRgn and CreateRectRgnIndirect return "the handle to the region" (NULL on failure), "Region coordinates are represented as 27-bit signed integers",
 * "The region will be exclusive of the bottom and right edges"; DeleteObject frees it; GetRgnBox copies the bounding rectangle and returns NULLREGION (1), SIMPLEREGION (2, "a single rectangle") or COMPLEXREGION (3, "more than a single
 * rectangle"), 0 for an invalid region; SetRectRgn, OffsetRgn (returns the complexity, ERROR 0 "region is unaffected"), RectInRegion ("any part of the specified rectangle lies within the boundaries of the region"; "The lower and right edges of the
 * rectangle are not included"), PtInRegion, EqualRgn ("A return value of ERROR means at least one of the region handles is invalid"), CombineRgn (RGN_AND 1, RGN_OR 2, RGN_XOR 3, RGN_DIFF 4, RGN_COPY 5: the numbers are those of wingdi.h,
 * UNOFFICIAL; hrgnDst "must exist before CombineRgn is called"). The empty region has no rectangles; its bounding box is (0, 0, 0, 0) (a choice: the page gives none, S-region). A region with a 27-bit coordinate out of range: NULL/0 (a choice: the page names
 * the range and not the failure). The logical coordinates are the device coordinates (MM_TEXT: no DC is an argument). The clip regions of a DC (SelectClipRgn, ExtSelectClipRgn, IntersectClipRect, ExcludeClipRect, GetClipRgn, RectVisible, GetRandomRgn),
 * CreatePolygonRgn, GetRegionData and FrameRgn stay named stops. */
#define RGN_MIN (-(1 << 26))
#define RGN_MAX ((1 << 26) - 1)
#define RGN_AND_  1
#define RGN_OR_   2
#define RGN_XOR_  3
#define RGN_DIFF_ 4
#define RGN_COPY_ 5

typedef gdi_crect rrect;
typedef struct { uint32_t n, cap; rrect *r; } rgnset;   /* decision 0229: a heap array that grows (it was rrect r[64]) */

static void rgn_reserve(rgnset *s, uint32_t n)
{
    if (n > s->cap) {
        uint32_t nc = s->cap ? s->cap : 4u;
        rrect *p;

        while (nc < n) nc *= 2u;
        p = (rrect *)realloc(s->r, (size_t)nc * sizeof *p);
        if (!p) ss_stop("region", "out of memory");
        s->r = p;
        s->cap = nc;
    }
}

static void rgn_free(rgnset *s)
{
    free(s->r);
    s->r = NULL;
    s->n = s->cap = 0;
}

static void rgn_set_rect_(rgnset *s, int32_t l, int32_t t, int32_t r, int32_t b)
{
    s->n = 0;
    if (r > l && b > t) {
        rgn_reserve(s, 1);
        s->n = 1;
        s->r[0].l = l;
        s->r[0].t = t;
        s->r[0].r = r;
        s->r[0].b = b;
    }
}

/* Decision 0174: a pointer per slot, the 1,028-byte set made when a region is made at the slot (zero-filled) and freed when the object is deleted (it was an array of 1,028 bytes for every slot up to the highest region). */
static rgnset **rgn_sets;                 /* indexed by the slot of the object (the same index as objs[]) */
static uint64_t rgn_sets_cap;

static rgnset *rgn_set_of(const char *api, uint64_t slot)
{
    if (slot >= rgn_sets_cap) {
        uint64_t nc = rgn_sets_cap ? rgn_sets_cap * 2 : 64;
        rgnset **n;

        while (nc <= slot) nc *= 2;
        n = (rgnset **)realloc(rgn_sets, nc * sizeof *n);
        if (!n) ss_stop(api, "out of memory");
        rgn_sets = n;
        memset(rgn_sets + rgn_sets_cap, 0, (nc - rgn_sets_cap) * sizeof *n);
        rgn_sets_cap = nc;
    }
    if (!rgn_sets[slot]) {
        rgn_sets[slot] = (rgnset *)calloc(1, sizeof(rgnset));   /* decision 0229: the header only; the rectangles are a heap array of the set */
        if (!rgn_sets[slot]) ss_stop(api, "out of memory");
    }
    return rgn_sets[slot];
}

static void rgn_forget(uint64_t slot)
{
    if (slot < rgn_sets_cap) {
        if (rgn_sets[slot]) free(rgn_sets[slot]->r);
        free(rgn_sets[slot]);
        rgn_sets[slot] = NULL;
    }
}

/* Decision 0174 (a measurement, read by the G3 harness with SS_G3_LEAKSTATS=1): the sizes of the object table. o[0] objs_n (slots ever used), o[1] objs_live, o[2] objs_cap, o[3] deleted slots waiting for reuse, o[4] rgn_sets_cap, o[5] region sets held. */
void ss_gdi_table_stats(uint64_t o[6])
{
    uint64_t k = 0;

    for (uint64_t i = 0; i < rgn_sets_cap; i++) k += rgn_sets[i] != NULL;
    o[0] = objs_n;
    o[1] = objs_live;
    o[2] = objs_cap;
    o[3] = dead_n;
    o[4] = rgn_sets_cap;
    o[5] = k;
}

/* Decision 0229 (ref1, PROVISIONAL): the band builder of rgn_combine. Bands are given from top to bottom; each is a list of disjoint, non-touching, left-to-right x intervals. A rectangle of the
 * band directly above (the one whose bottom is this band's top) that has the same left and right is extended downwards (the merge rule of decision 0123: per rectangle, not per band); the others start new rectangles.
 * Only the rectangles of the band directly above can match, so the builder keeps their indices (prev) instead of scanning the whole list. Small regions keep prev/cur on the stack (up to 64 rects/band) with zero heap churn. */
typedef struct {
    rgnset *out;
    uint32_t *prev, *cur;
    uint32_t nprev, ncur, capp, capc;
    uint32_t prev_s[64], cur_s[64];
} rgn_bld;

static void rb_init(rgn_bld *bld, rgnset *out)
{
    bld->out = out;
    bld->prev = bld->prev_s;
    bld->cur = bld->cur_s;
    bld->nprev = 0u;
    bld->ncur = 0u;
    bld->capp = 64u;
    bld->capc = 64u;
}

static void rb_free(const rgn_bld *bld, uint32_t *p)
{
    if (p && p != bld->prev_s && p != bld->cur_s) free(p);
}

static void rb_push(const rgn_bld *bld, uint32_t **a, uint32_t *n, uint32_t *cap, uint32_t v)
{
    if (*n == *cap) {
        uint32_t nc = *cap ? *cap * 2u : 16u;
        int on_stack = (*a == bld->prev_s || *a == bld->cur_s);
        uint32_t *p = on_stack
            ? (uint32_t *)malloc((size_t)nc * sizeof *p)
            : (uint32_t *)realloc(*a, (size_t)nc * sizeof *p);
        if (!p) ss_stop("region", "out of memory");
        if (on_stack && *n > 0u) memcpy(p, *a, (size_t)(*n) * sizeof *p);
        *a = p;
        *cap = nc;
    }
    (*a)[(*n)++] = v;
}

static void rb_band(rgn_bld *bld, int32_t y0, int32_t y1, const int32_t *xl, const int32_t *xr, uint32_t m)
{
    uint32_t i, q;
    uint32_t *t;

    bld->ncur = 0;
    for (i = 0; i < m; i++) {
        int found = 0;
        for (q = 0; q < bld->nprev; q++) {
            rrect *pr = &bld->out->r[bld->prev[q]];
            if (pr->l == xl[i] && pr->r == xr[i] && pr->b == y0) {
                pr->b = y1;
                rb_push(bld, &bld->cur, &bld->ncur, &bld->capc, bld->prev[q]);
                found = 1;
                break;
            }
        }
        if (found) continue;
        rgn_reserve(bld->out, bld->out->n + 1u);
        bld->out->r[bld->out->n].l = xl[i];
        bld->out->r[bld->out->n].t = y0;
        bld->out->r[bld->out->n].r = xr[i];
        bld->out->r[bld->out->n].b = y1;
        rb_push(bld, &bld->cur, &bld->ncur, &bld->capc, bld->out->n);
        bld->out->n++;
    }
    t = bld->prev; bld->prev = bld->cur; bld->cur = t;
    q = bld->capp; bld->capp = bld->capc; bld->capc = q;
    bld->nprev = bld->ncur;
}

static void sort_rrect_tl(rrect *r, uint32_t n)
{
    uint32_t h;

    if (n <= 1u) return;
    h = 1u;
    while (h < n / 3u) h = h * 3u + 1u;
    for (; h > 0u; h /= 3u) {
        for (uint32_t i = h; i < n; i++) {
            rrect k = r[i];
            uint32_t j = i;
            while (j >= h && (r[j - h].t > k.t || (r[j - h].t == k.t && r[j - h].l > k.l))) {
                r[j] = r[j - h];
                j -= h;
            }
            r[j] = k;
        }
    }
}

static void rb_end(rgn_bld *bld)
{
    rgnset *o = bld->out;
    sort_rrect_tl(o->r, o->n);   /* by top then left (the merge can leave a taller rectangle before a shorter one of an earlier top) */
    rb_free(bld, bld->prev);
    rb_free(bld, bld->cur);
}

/* sorts the intervals (xl, xr) by left edge and merges the overlapping or touching ones; returns the count */
static uint32_t iv_merge(int32_t *xl, int32_t *xr, uint32_t nx)
{
    uint32_t i, m = 0;

    for (i = 1; i < nx; i++) {
        int32_t l = xl[i], r = xr[i];
        uint32_t j = i;

        while (j > 0 && xl[j - 1] > l) {
            xl[j] = xl[j - 1];
            xr[j] = xr[j - 1];
            j--;
        }
        xl[j] = l;
        xr[j] = r;
    }
    for (i = 0; i < nx; i++) {
        if (m > 0 && xl[i] <= xr[m - 1]) {
            if (xr[i] > xr[m - 1]) xr[m - 1] = xr[i];
        } else {
            xl[m] = xl[i];
            xr[m] = xr[i];
            m++;
        }
    }
    return m;
}

static uint32_t uniq_sorted_i32(int32_t *v, uint32_t n)
{
    uint32_t i, w = 0, h = 1u;

    if (n <= 1u) return n;
    while (h < n / 3u) h = h * 3u + 1u;
    for (; h > 0u; h /= 3u) {
        for (i = h; i < n; i++) {
            int32_t k = v[i];
            uint32_t j = i;
            while (j >= h && v[j - h] > k) {
                v[j] = v[j - h];
                j -= h;
            }
            v[j] = k;
        }
    }
    for (i = 0; i < n; i++)
        if (w == 0 || v[w - 1] != v[i]) v[w++] = v[i];
    return w;
}

static void rgn_copy_raw(rgnset *out, const rgnset *src)
{
    out->n = src->n;
    if (src->n) {
        rgn_reserve(out, src->n);
        memcpy(out->r, src->r, (size_t)src->n * sizeof out->r[0]);
    }
}

/* Fast O(nn) RGN_AND_ specialization when one operand is a single rectangle: clips the multi-rect region first, skipping xs arrays/second source/empty rects. */
static void rgn_and_rect(rgnset *out, const rgnset *src, rrect clip)
{
    rrect clip_s[128];
    int32_t ys_s[256], al_s[128], ar_s[128];
    rrect *clipped = clip_s;
    int32_t *ys = ys_s, *al = al_s, *ar = ar_s;
    void *heap = NULL;
    uint32_t nn = src->n, nc = 0, ny = 0, i, k;
    rgn_bld bld;

    if (clip.r <= clip.l || clip.b <= clip.t) { out->n = 0; return; }
    if (nn > 128u) {
        size_t sz = (size_t)nn * sizeof *clipped + (size_t)nn * 4u * sizeof(int32_t);
        heap = malloc(sz);
        if (!heap) ss_stop("region", "out of memory");
        clipped = (rrect *)heap;
        ys = (int32_t *)(clipped + nn);
        al = ys + (size_t)nn * 2u;
        ar = al + nn;
    }
    for (i = 0; i < nn; i++) {
        rrect r = src->r[i];
        int32_t il, it, ir, ib;
        if (r.t >= clip.b) break;
        if (r.b <= clip.t) continue;
        il = r.l > clip.l ? r.l : clip.l;
        ir = r.r < clip.r ? r.r : clip.r;
        if (il >= ir) continue;
        it = r.t > clip.t ? r.t : clip.t;
        ib = r.b < clip.b ? r.b : clip.b;
        if (it >= ib) continue;
        clipped[nc++] = (rrect){ il, it, ir, ib };
    }
    if (nc == 0u) {
        free(heap);
        out->n = 0;
        return;
    }
    if (nc == 1u) {
        rrect only = clipped[0];
        free(heap);
        rgn_set_rect_(out, only.l, only.t, only.r, only.b);
        return;
    }
    for (i = 0; i < nc; i++) { ys[ny++] = clipped[i].t; ys[ny++] = clipped[i].b; }
    ny = uniq_sorted_i32(ys, ny);
    out->n = 0;
    rb_init(&bld, out);
    for (k = 0; k + 1u < ny; k++) {
        int32_t y0 = ys[k], y1 = ys[k + 1u];
        uint32_t nal = 0;
        for (i = 0; i < nc; i++) {
            if (clipped[i].t > y0) break;
            if (clipped[i].b >= y1) { al[nal] = clipped[i].l; ar[nal] = clipped[i].r; nal++; }
        }
        nal = iv_merge(al, ar, nal);
        rb_band(&bld, y0, y1, al, ar, nal);
    }
    rb_end(&bld);
    free(heap);
}

/* out = a (mode) b for RGN_AND_ / RGN_OR_ / RGN_XOR_ / RGN_DIFF_ (decision 0229: replaces the grid of cells of decision 0123 that was limited to 192 cells and 64 rectangles; the result is the same normal form). `out` may not alias a or b. */
static void rgn_combine(rgnset *out, const rgnset *a, const rgnset *b, int mode)
{
    uint32_t na = a->n, nb = b->n, tot = na + nb, i, k, ny = 0;
    int32_t ys_s[258], al_s[129], ar_s[129], bl_s[129], br_s[129], xs_s[258], rl_s[258], rr_s[258];
    int32_t *ys, *al, *ar, *bl, *br, *xs, *rl, *rr;
    int32_t *heap = NULL;
    rgn_bld bld;

    if (na == 0 && nb == 0) { out->n = 0; return; }
    if (mode == RGN_AND_) {
        if (na == 0 || nb == 0) { out->n = 0; return; }
        if (na == 1 && nb == 1) {
            int32_t l = a->r[0].l > b->r[0].l ? a->r[0].l : b->r[0].l;
            int32_t t = a->r[0].t > b->r[0].t ? a->r[0].t : b->r[0].t;
            int32_t r = a->r[0].r < b->r[0].r ? a->r[0].r : b->r[0].r;
            int32_t bt = a->r[0].b < b->r[0].b ? a->r[0].b : b->r[0].b;
            rgn_set_rect_(out, l, t, r, bt);
            return;
        }
        if (na == 1) { rgn_and_rect(out, b, a->r[0]); return; }
        if (nb == 1) { rgn_and_rect(out, a, b->r[0]); return; }
    } else if (mode == RGN_DIFF_) {
        if (na == 0) { out->n = 0; return; }
        if (nb == 0) { rgn_copy_raw(out, a); return; }
        if (na == 1 && nb == 1) {
            rrect A = a->r[0], B = b->r[0];
            int32_t il = A.l > B.l ? A.l : B.l, it = A.t > B.t ? A.t : B.t;
            int32_t ir = A.r < B.r ? A.r : B.r, ib = A.b < B.b ? A.b : B.b;
            if (il >= ir || it >= ib) { rgn_set_rect_(out, A.l, A.t, A.r, A.b); return; }
            out->n = 0;
            rgn_reserve(out, 4u);
            if (A.t < it) out->r[out->n++] = (rrect){ A.l, A.t, A.r, it };
            if (A.l < il) out->r[out->n++] = (rrect){ A.l, it, il, ib };
            if (ir < A.r) out->r[out->n++] = (rrect){ ir, it, A.r, ib };
            if (ib < A.b) out->r[out->n++] = (rrect){ A.l, ib, A.r, A.b };
            return;
        }
    } else if (mode == RGN_OR_ || mode == RGN_XOR_) {
        if (na == 0) { rgn_copy_raw(out, b); return; }
        if (nb == 0) { rgn_copy_raw(out, a); return; }
    }
    if (tot <= 128u) {
        ys = ys_s; al = al_s; ar = ar_s; bl = bl_s; br = br_s; xs = xs_s; rl = rl_s; rr = rr_s;
    } else {
        size_t y_len = (size_t)tot * 2u + 2u;
        size_t a_len = (size_t)na + 1u;
        size_t b_len = (size_t)nb + 1u;
        size_t words = y_len * 4u + a_len * 2u + b_len * 2u;
        heap = (int32_t *)malloc(words * sizeof *heap);
        if (!heap) ss_stop("region", "out of memory");
        ys = heap;
        xs = ys + y_len;
        rl = xs + y_len;
        rr = rl + y_len;
        al = rr + y_len;
        ar = al + a_len;
        bl = ar + a_len;
        br = bl + b_len;
    }
    out->n = 0;
    rb_init(&bld, out);
    for (i = 0; i < na; i++) { ys[ny++] = a->r[i].t; ys[ny++] = a->r[i].b; }
    for (i = 0; i < nb; i++) { ys[ny++] = b->r[i].t; ys[ny++] = b->r[i].b; }
    ny = uniq_sorted_i32(ys, ny);
    for (k = 0; k + 1 < ny; k++) {
        int32_t y0 = ys[k], y1 = ys[k + 1];
        uint32_t nal = 0, nbl = 0, nxs = 0, nres = 0, ia = 0, ib = 0, j;

        for (i = 0; i < na; i++)
            if (a->r[i].t <= y0 && a->r[i].b >= y1 && a->r[i].r > a->r[i].l) { al[nal] = a->r[i].l; ar[nal] = a->r[i].r; nal++; }
        for (i = 0; i < nb; i++)
            if (b->r[i].t <= y0 && b->r[i].b >= y1 && b->r[i].r > b->r[i].l) { bl[nbl] = b->r[i].l; br[nbl] = b->r[i].r; nbl++; }
        nal = iv_merge(al, ar, nal);
        nbl = iv_merge(bl, br, nbl);
        for (i = 0; i < nal; i++) { xs[nxs++] = al[i]; xs[nxs++] = ar[i]; }
        for (i = 0; i < nbl; i++) { xs[nxs++] = bl[i]; xs[nxs++] = br[i]; }
        nxs = uniq_sorted_i32(xs, nxs);
        for (j = 0; j + 1 < nxs; j++) {
            int in1, in2, in;

            while (ia < nal && ar[ia] <= xs[j]) ia++;
            while (ib < nbl && br[ib] <= xs[j]) ib++;
            in1 = ia < nal && al[ia] <= xs[j];
            in2 = ib < nbl && bl[ib] <= xs[j];
            in = mode == RGN_AND_ ? (in1 && in2) : mode == RGN_OR_ ? (in1 || in2) : mode == RGN_XOR_ ? (in1 != in2) : (in1 && !in2);
            if (!in) continue;
            if (nres > 0 && rr[nres - 1] == xs[j]) rr[nres - 1] = xs[j + 1];
            else { rl[nres] = xs[j]; rr[nres] = xs[j + 1]; nres++; }
        }
        rb_band(&bld, y0, y1, rl, rr, nres);
    }
    rb_end(&bld);
    free(heap);
}

static int rgn_has(const rgnset *s, int32_t x, int32_t y)
{
    uint32_t i;

    for (i = 0; i < s->n; i++)
        if (x >= s->r[i].l && x < s->r[i].r && y >= s->r[i].t && y < s->r[i].b) return 1;
    return 0;
}

static uint64_t rgn_make(const char *api, int32_t l, int32_t t, int32_t r, int32_t b)
{
    uint64_t slot;
    gdi_obj *o;
    rgnset *s;

    if (l < RGN_MIN || l > RGN_MAX || t < RGN_MIN || t > RGN_MAX || r < RGN_MIN || r > RGN_MAX || b < RGN_MIN || b > RGN_MAX) return 0;
    slot = new_slot(api);
    o = &objs[slot];
    issue(o, SS_GDI_KIND_REGION);
    s = rgn_set_of(api, slot);
    rgn_set_rect_(s, l, t, r, b);
    return slot_handle(slot);
}

static gdi_obj *rgn_get(uint64_t h, rgnset **set)
{
    int64_t i = slot_of(h);

    if (i < 0 || objs[i].state != ST_LIVE || objs[i].kind != SS_GDI_KIND_REGION) return NULL;
    if (set) *set = rgn_set_of("region", (uint64_t)i);
    return &objs[i];
}

static uint32_t rgn_complexity(const rgnset *s) { return s->n == 0 ? SS_GDI_NULLREGION : s->n == 1 ? SS_GDI_SIMPLEREGION : 3u; }

void ss_imp_CreateRectRgn(void)
{
    static const char api[] = "CreateRectRgn";

    ss_gdi_check_thread(api);
    R[0] = rgn_make(api, (int32_t)(uint32_t)R[1], (int32_t)(uint32_t)R[2], (int32_t)(uint32_t)R[8], (int32_t)(uint32_t)R[9]);
}

void ss_imp_CreateRectRgnIndirect(void)
{
    static const char api[] = "CreateRectRgnIndirect";
    uint64_t p = R[1];

    ss_gdi_check_thread(api);
    if (p == 0) {
        ss_warn_once(api, "lprect is NULL: the page gives no behaviour: NULL, ERROR_INVALID_PARAMETER (assumption)");
        ss_set_last_error(SS_W32_ERR_INVALID_PARAMETER);
        R[0] = 0;
        return;
    }
    R[0] = rgn_make(api, (int32_t)ss_ld(p, 4), (int32_t)ss_ld(p + 4, 4), (int32_t)ss_ld(p + 8, 4), (int32_t)ss_ld(p + 12, 4));
}

void ss_imp_SetRectRgn(void)
{
    static const char api[] = "SetRectRgn";
    rgnset *s;
    int32_t l = (int32_t)(uint32_t)R[2], t = (int32_t)(uint32_t)R[8], r = (int32_t)(uint32_t)R[9], b = (int32_t)(uint32_t)ss_arg(5);

    ss_gdi_check_thread(api);
    if (!rgn_get(R[1], &s) || l < RGN_MIN || l > RGN_MAX || t < RGN_MIN || t > RGN_MAX || r < RGN_MIN || r > RGN_MAX || b < RGN_MIN || b > RGN_MAX) {
        R[0] = 0;
        return;
    }
    rgn_set_rect_(s, l, t, r, b);
    R[0] = 1;
}

/* Decision 0126 (wall 93): for the window table (GetUpdateRgn): replaces the region `h` by the one rectangle (l, t, r, b), or by the empty region when the rectangle is empty. Returns 1, or 0 when `h` is not a live region of this file
 * or a coordinate is outside the range of regions. */
int ss_gdi_region_set_rect(uint64_t h, int32_t l, int32_t t, int32_t r, int32_t b)
{
    rgnset *s;

    if (!rgn_get(h, &s)) return 0;
    if (r > l && b > t && (l < RGN_MIN || l > RGN_MAX || t < RGN_MIN || t > RGN_MAX || r < RGN_MIN || r > RGN_MAX || b < RGN_MIN || b > RGN_MAX)) return 0;
    rgn_set_rect_(s, l, t, r, b);
    return 1;
}

/* Decision 0126 (wall 96): for the window table (ValidateRgn): 1 when the rectangle (l, t, r, b) lies entirely inside the region `h`, 0 when some of it does not, -1 when `h` is not a live region of this file. The rectangles of a
 * region are disjoint (Y-X bands), so the areas of their intersections with the rectangle add up to the area of the rectangle exactly when it is covered. An empty rectangle is covered. */
int ss_gdi_region_covers(uint64_t h, int32_t l, int32_t t, int32_t r, int32_t b)
{
    rgnset *s;
    uint32_t i;
    int64_t area, got = 0;

    if (!rgn_get(h, &s)) return -1;
    if (r <= l || b <= t) return 1;
    area = (int64_t)(r - l) * (int64_t)(b - t);
    for (i = 0; i < s->n; i++) {
        int32_t il = s->r[i].l > l ? s->r[i].l : l, it = s->r[i].t > t ? s->r[i].t : t, ir = s->r[i].r < r ? s->r[i].r : r, ib = s->r[i].b < b ? s->r[i].b : b;

        if (ir > il && ib > it) got += (int64_t)(ir - il) * (int64_t)(ib - it);
    }
    return got == area;
}

int ss_gdi_region_contains(uint64_t h, int32_t x, int32_t y)
{
    rgnset *s;

    if (!rgn_get(h, &s)) return -1;
    return rgn_has(s, x, y) ? 1 : 0;
}

/* Decision 0126 (wall 91): for the window table (RedrawWindow with hrgnUpdate): 1 when `h` is a live region made by this file, with its bounding box (an empty region: 0, 0, 0, 0); 0 otherwise. */
int ss_gdi_region_bounds(uint64_t h, int32_t *l, int32_t *t, int32_t *r, int32_t *b)
{
    rgnset *s;
    uint32_t i;

    if (!rgn_get(h, &s)) return 0;
    *l = *t = *r = *b = 0;
    for (i = 0; i < s->n; i++) {
        if (i == 0 || s->r[i].l < *l) *l = s->r[i].l;
        if (i == 0 || s->r[i].t < *t) *t = s->r[i].t;
        if (i == 0 || s->r[i].r > *r) *r = s->r[i].r;
        if (i == 0 || s->r[i].b > *b) *b = s->r[i].b;
    }
    return 1;
}

int ss_gdi_region_pieces(uint64_t h, int32_t (*out)[4], uint32_t max, uint32_t *n)
{
    rgnset *s;
    uint32_t i;

    if (!rgn_get(h, &s)) return 0;
    *n = s->n;
    if (s->n > max) return -1;
    for (i = 0; i < s->n; i++) {
        out[i][0] = s->r[i].l;
        out[i][1] = s->r[i].t;
        out[i][2] = s->r[i].r;
        out[i][3] = s->r[i].b;
    }
    return 1;
}

static int rgn_cmp_i32(const void *a, const void *b)
{
    int32_t x = *(const int32_t *)a, y = *(const int32_t *)b;

    return x < y ? -1 : x > y;
}

int ss_gdi_region_set_pieces(uint64_t h, const int32_t (*p)[4], uint32_t n)
{
    rgnset *s;
    uint32_t i, k, nb, m = 0, ny = 0;
    int32_t ys[2 * 64];
    int32_t iv[64][2];
    int32_t prev[64][2];
    uint32_t nprev = 0;
    int32_t prev_t = 0, prev_b = 0;
    uint32_t first = 1;

    if (!rgn_get(h, &s)) return 0;
    if (n > 64u) return 0;
    for (i = 0; i < n; i++) {
        if (p[i][2] <= p[i][0] || p[i][3] <= p[i][1]) continue;
        if (p[i][0] < RGN_MIN || p[i][0] > RGN_MAX || p[i][1] < RGN_MIN || p[i][1] > RGN_MAX || p[i][2] < RGN_MIN || p[i][2] > RGN_MAX || p[i][3] < RGN_MIN || p[i][3] > RGN_MAX) return 0;
        ys[ny++] = p[i][1];
        ys[ny++] = p[i][3];
    }
    s->n = 0;
    if (ny == 0) return 1;
    if (ny <= 24u) {
        for (i = 1u; i < ny; i++) {
            int32_t kv = ys[i];
            uint32_t j = i;
            while (j > 0u && ys[j - 1u] > kv) { ys[j] = ys[j - 1u]; j--; }
            ys[j] = kv;
        }
    } else {
        qsort(ys, ny, sizeof ys[0], rgn_cmp_i32);
    }
    for (i = 0, nb = 0; i < ny; i++) if (i == 0 || ys[i] != ys[i - 1]) ys[nb++] = ys[i];
    /* the bands between consecutive y edges: the x intervals of the pieces that cover the band, merged; a band with the same intervals as the one above it, and touching it, extends it (Y-X bands, as the other regions are kept) */
    for (k = 0; k + 1 < nb; k++) {
        uint32_t ni = 0, j;

        for (i = 0; i < n; i++) {
            if (p[i][2] <= p[i][0] || p[i][3] <= p[i][1]) continue;
            if (p[i][1] <= ys[k] && p[i][3] >= ys[k + 1]) {
                iv[ni][0] = p[i][0];
                iv[ni][1] = p[i][2];
                ni++;
            }
        }
        if (!ni) {
            first = 1;
            nprev = 0;
            continue;
        }
        for (i = 1; i < ni; i++) {                      /* insertion sort by left edge */
            int32_t a0 = iv[i][0], a1 = iv[i][1];

            for (j = i; j > 0 && iv[j - 1][0] > a0; j--) { iv[j][0] = iv[j - 1][0]; iv[j][1] = iv[j - 1][1]; }
            iv[j][0] = a0;
            iv[j][1] = a1;
        }
        for (i = 0, j = 0; i < ni; i++) {               /* merge overlapping or touching intervals */
            if (j > 0 && iv[i][0] <= iv[j - 1][1]) { if (iv[i][1] > iv[j - 1][1]) iv[j - 1][1] = iv[i][1]; }
            else { iv[j][0] = iv[i][0]; iv[j][1] = iv[i][1]; j++; }
        }
        ni = j;
        if (!first && nprev == ni && prev_b == ys[k]) {
            int same = 1;

            for (i = 0; i < ni; i++) if (prev[i][0] != iv[i][0] || prev[i][1] != iv[i][1]) same = 0;
            if (same) {
                for (i = 0; i < ni; i++) s->r[s->n - ni + i].b = ys[k + 1];
                prev_b = ys[k + 1];
                continue;
            }
        }
        rgn_reserve(s, s->n + ni);
        for (i = 0; i < ni; i++) {
            s->r[s->n + i].l = iv[i][0];
            s->r[s->n + i].t = ys[k];
            s->r[s->n + i].r = iv[i][1];
            s->r[s->n + i].b = ys[k + 1];
            prev[i][0] = iv[i][0];
            prev[i][1] = iv[i][1];
        }
        s->n += ni;
        nprev = ni;
        prev_t = ys[k];
        prev_b = ys[k + 1];
        first = 0;
        m++;
    }
    (void)prev_t;
    (void)m;
    return 1;
}

void ss_imp_GetRgnBox(void)
{
    static const char api[] = "GetRgnBox";
    rgnset *s;
    uint64_t p = R[2];
    int32_t l = 0, t = 0, r = 0, b = 0;
    uint32_t i;

    ss_gdi_check_thread(api);
    if (!rgn_get(R[1], &s)) {
        R[0] = 0;
        return;
    }
    if (p == 0) {
        ss_warn_once(api, "lprc is NULL: the page gives no behaviour: 0 (the ERROR value), ERROR_INVALID_PARAMETER (assumption)");
        ss_set_last_error(SS_W32_ERR_INVALID_PARAMETER);
        R[0] = 0;
        return;
    }
    for (i = 0; i < s->n; i++) {
        if (i == 0 || s->r[i].l < l) l = s->r[i].l;
        if (i == 0 || s->r[i].t < t) t = s->r[i].t;
        if (i == 0 || s->r[i].r > r) r = s->r[i].r;
        if (i == 0 || s->r[i].b > b) b = s->r[i].b;
    }
    put_u32_(p, (uint32_t)l);
    put_u32_(p + 4, (uint32_t)t);
    put_u32_(p + 8, (uint32_t)r);
    put_u32_(p + 12, (uint32_t)b);
    R[0] = rgn_complexity(s);
}

/* gdi32!GetRegionData: DWORD f(HRGN hrgn rcx, DWORD nCount edx, LPRGNDATA lpRgnData r8) (decision 0126, PROVISIONAL, wall 94). Learn: "fills the specified buffer with data describing a region. This data includes the dimensions of the
 * rectangles that make up the region"; "If lpRgnData is NULL, then the return value is the required number of bytes"; "If the function succeeds and nCount specifies an adequate number of bytes, then the return value equals the actual
 * number of bytes used"; failure returns 0, "If the failure is due to hrgn being invalid, then GetLastError returns ERROR_INVALID_HANDLE. Otherwise, GetLastError returns ERROR_INVALID_PARAMETER. If nCount is too small, then the
 * function fails". RGNDATAHEADER { DWORD dwSize (the size of the header: 32), DWORD iType ("must be RDH_RECTANGLES": 1, the number from wingdi.h, unofficial), DWORD nCount (the number of rectangles), DWORD nRgnSize ("the size of the
 * RGNDATA buffer required to receive the RECT structures ... If the size is not known, this member can be zero": nCount * 16, S-rgndata-rgnsize, a choice), RECT rcBound ("a bounding rectangle for the region in logical units") } followed by
 * the RECTs "sorted top to bottom, left to right. They do not overlap" (the band form of this file is that order). The empty region: nCount 0, rcBound (0, 0, 0, 0) (the choice of GetRgnBox: S-region), 32 bytes. A NULL lpRgnData with a valid
 * region returns the size whatever nCount is (the page: "If this parameter is NULL, then the return value contains the number of bytes needed"). */
#define SS_RGNDATAHEADER_SIZE 32u
#define SS_RDH_RECTANGLES     1u

void ss_imp_GetRegionData(void)
{
    static const char api[] = "GetRegionData";
    rgnset *s;
    uint64_t p = R[8];
    uint32_t cnt = (uint32_t)R[2], need, i;
    int32_t l = 0, t = 0, r = 0, b = 0;

    ss_gdi_check_thread(api);
    if (!rgn_get(R[1], &s)) {
        ss_set_last_error(SS_GDI_ERROR_INVALID_HANDLE);
        R[0] = 0;
        return;
    }
    need = SS_RGNDATAHEADER_SIZE + 16u * s->n;
    if (p == 0) {
        R[0] = need;
        return;
    }
    if (cnt < need) {
        ss_set_last_error(SS_GDI_ERROR_INVALID_PARAMETER_);
        R[0] = 0;
        return;
    }
    for (i = 0; i < s->n; i++) {
        if (i == 0 || s->r[i].l < l) l = s->r[i].l;
        if (i == 0 || s->r[i].t < t) t = s->r[i].t;
        if (i == 0 || s->r[i].r > r) r = s->r[i].r;
        if (i == 0 || s->r[i].b > b) b = s->r[i].b;
    }
    put_u32_(p, SS_RGNDATAHEADER_SIZE);
    put_u32_(p + 4, SS_RDH_RECTANGLES);
    put_u32_(p + 8, s->n);
    put_u32_(p + 12, 16u * s->n);
    put_u32_(p + 16, (uint32_t)l);
    put_u32_(p + 20, (uint32_t)t);
    put_u32_(p + 24, (uint32_t)r);
    put_u32_(p + 28, (uint32_t)b);
    for (i = 0; i < s->n; i++) {
        put_u32_(p + SS_RGNDATAHEADER_SIZE + 16u * i, (uint32_t)s->r[i].l);
        put_u32_(p + SS_RGNDATAHEADER_SIZE + 16u * i + 4, (uint32_t)s->r[i].t);
        put_u32_(p + SS_RGNDATAHEADER_SIZE + 16u * i + 8, (uint32_t)s->r[i].r);
        put_u32_(p + SS_RGNDATAHEADER_SIZE + 16u * i + 12, (uint32_t)s->r[i].b);
    }
    R[0] = need;
}

void ss_imp_OffsetRgn(void)
{
    static const char api[] = "OffsetRgn";
    rgnset *s;
    int32_t dx = (int32_t)(uint32_t)R[2], dy = (int32_t)(uint32_t)R[8];
    uint32_t i;

    ss_gdi_check_thread(api);
    if (!rgn_get(R[1], &s)) {
        R[0] = 0;   /* ERROR (0): "An error occurred; region is unaffected" */
        return;
    }
    for (i = 0; i < s->n; i++) {
        if ((int64_t)s->r[i].l + dx < RGN_MIN || (int64_t)s->r[i].r + dx > RGN_MAX || (int64_t)s->r[i].t + dy < RGN_MIN || (int64_t)s->r[i].b + dy > RGN_MAX) {
            R[0] = 0;
            return;
        }
    }
    for (i = 0; i < s->n; i++) {
        s->r[i].l += dx;
        s->r[i].r += dx;
        s->r[i].t += dy;
        s->r[i].b += dy;
    }
    R[0] = rgn_complexity(s);
}

void ss_imp_RectInRegion(void)
{
    static const char api[] = "RectInRegion";
    rgnset *s;
    uint64_t p = R[2];
    int32_t l, t, r, b;
    uint32_t i;

    ss_gdi_check_thread(api);
    if (!rgn_get(R[1], &s)) {
        R[0] = 0;
        return;
    }
    if (p == 0) {
        ss_warn_once(api, "lprect is NULL: the page gives no behaviour: FALSE, ERROR_INVALID_PARAMETER (assumption)");
        ss_set_last_error(SS_W32_ERR_INVALID_PARAMETER);
        R[0] = 0;
        return;
    }
    l = (int32_t)ss_ld(p, 4);
    t = (int32_t)ss_ld(p + 4, 4);
    r = (int32_t)ss_ld(p + 8, 4);
    b = (int32_t)ss_ld(p + 12, 4);
    R[0] = 0;
    if (r <= l || b <= t) return;      /* an empty rectangle has no part in the region (a choice: the page gives none) */
    for (i = 0; i < s->n; i++)
        if (l < s->r[i].r && r > s->r[i].l && t < s->r[i].b && b > s->r[i].t) R[0] = 1;
}

void ss_imp_PtInRegion(void)
{
    static const char api[] = "PtInRegion";
    rgnset *s;

    ss_gdi_check_thread(api);
    if (!rgn_get(R[1], &s)) {
        R[0] = 0;
        return;
    }
    R[0] = rgn_has(s, (int32_t)(uint32_t)R[2], (int32_t)(uint32_t)R[8]) ? 1u : 0u;
}

void ss_imp_EqualRgn(void)
{
    static const char api[] = "EqualRgn";
    rgnset *a, *b;

    ss_gdi_check_thread(api);
    if (!rgn_get(R[1], &a) || !rgn_get(R[2], &b)) {
        R[0] = 0;
        return;
    }
    R[0] = (a->n == b->n && (a->n == 0 || memcmp(a->r, b->r, a->n * sizeof a->r[0]) == 0)) ? 1u : 0u;
}

/* gdi32!CombineRgn: int f(HRGN hrgnDst rcx, HRGN hrgnSrc1 rdx, HRGN hrgnSrc2 r8, int iMode r9d). The result is built from the rectangles of the two sources: AND = every pairwise intersection; OR = both lists; XOR and DIFF: the pieces are cut with the
 * y and x boundaries of both (the complement of an operand inside the bounding band): done by sampling the cells of the grid that the boundaries of both regions make: a cell is in the result when the mode's predicate of (in Src1, in Src2) holds. */
void ss_imp_CombineRgn(void)
{
    static const char api[] = "CombineRgn";
    rgnset *d, *a, *b = NULL;
    gdi_obj *od = rgn_get(R[1], &d), *oa = rgn_get(R[2], &a), *ob = NULL;
    int32_t mode = (int32_t)(uint32_t)R[9];
    rgnset res;
    uint32_t cx;

    ss_gdi_check_thread(api);
    if (mode >= RGN_AND_ && mode <= RGN_DIFF_) ob = rgn_get(R[8], &b);
    if (!od || !oa || (mode != RGN_COPY_ && !ob) || mode < RGN_AND_ || mode > RGN_COPY_) {
        R[0] = 0;
        return;
    }
    memset(&res, 0, sizeof res);
    if (mode == RGN_COPY_) {
        rgn_reserve(&res, a->n);
        if (a->n) memcpy(res.r, a->r, (size_t)a->n * sizeof res.r[0]);
        res.n = a->n;
    } else {
        rgn_combine(&res, a, b, mode);   /* decision 0229: no limit on the result (it stopped above 192 cells / 64 rectangles) */
    }
    free(d->r);   /* the destination may be an operand: the result was built in `res` first */
    *d = res;
    cx = rgn_complexity(d);
    R[0] = cx;
}

/* ---- the clipping region of a DC (decision 0126, PROVISIONAL) ----
 * Learn: GetClipRgn: "retrieves a handle identifying the current application-defined clipping region for the specified device context"; "If the function succeeds and there is no clipping region for the given
 * device context, the return value is zero. If the function succeeds and there is a clipping region ..., the return value is 1. If an error occurs, the return value is -1"; "An application-defined clipping region is
 * a clipping region identified by the SelectClipRgn function. It is not a clipping region created when the application calls the BeginPaint function"; the hrgn argument "A handle to an existing region before the
 * function is called. After the function returns, this parameter is a handle to a copy of the current clipping region". SelectClipRgn: "selects a region as the current clipping region"; "Only a copy of the selected
 * region is used. The region itself can be selected for any number of other device contexts or it can be deleted"; "assumes that the coordinates for a region are specified in device units"; "To remove a device-context's
 * clipping region, specify a NULL region handle"; the return value is the region's complexity (NULLREGION 1, SIMPLEREGION 2, COMPLEXREGION 3) or ERROR (0: "An error occurred. (The previous clipping region is
 * unaffected.)"). ExtSelectClipRgn(hdc, hrgn, mode): RGN_AND 1, RGN_OR 2, RGN_XOR 3, RGN_DIFF 4, RGN_COPY 5 (the numbers are those of ss_gdi.c's regions, UNOFFICIAL); "This handle must not be NULL unless the RGN_COPY mode
 * is specified"; RGN_COPY with NULL "the new clipping region is the default clipping region (the default clipping region is a null region)"; the combination of the current region with hrgn, the result's complexity.
 * IntersectClipRect: "The lower and right-most edges of the given rectangle are excluded from the clipping region"; "If a clipping region does not already exist then the system may apply a default clipping region to the
 * specified HDC. A clipping region is then created from the intersection of that default clipping region and the rectangle specified in the function parameters": the default region of a DC is its surface (a memory
 * DC: the bitmap; a window DC: its visible rectangle, S-default-clip: a reading, the page says "may"); the rectangle is in LOGICAL units (it goes through the DC's origins); ExcludeClipRect: "The lower and right edges of
 * the specified rectangle are not excluded from the clipping region" (the rectangle is excluded from the region as a half-open set: S-exclude-edges: the sentence is read as the page's description of the part kept).
 * An application-defined region that selected none is "no region": GetClipRgn returns 0 and leaves hrgn alone. The region of a DC is part of the saved state of SaveDC ("region": the SaveDC page) and goes with a
 * released common DC (the Display Device Context Defaults page). */
static void clip_from_rgnset(gdi_clip *c, const rgnset *s)
{
    clip_reserve(c, s->n);
    c->has = 1;
    c->n = s->n;
    if (s->n) memcpy(c->r, s->r, (size_t)s->n * sizeof c->r[0]);
}

/* `s` must be a set that owns its array (or a zeroed one): its rectangles are replaced */
static void rgnset_from_clip(rgnset *s, const gdi_clip *c)
{
    rgn_reserve(s, c->n);
    s->n = c->n;
    if (c->n) memcpy(s->r, c->r, (size_t)c->n * sizeof s->r[0]);
}

static uint32_t clip_complexity(const gdi_clip *c) { return c->n == 0 ? SS_GDI_NULLREGION : c->n == 1 ? SS_GDI_SIMPLEREGION : 3u; }

/* The state of a DC of a clip call: a memory DC's, or the state of a live window / screen DC; every other handle stops (the pages name ERROR 0 for "an error" and do not say which handles are errors). */
static gdi_dc *clip_dc(const char *api, uint64_t h)
{
    if (ss_gdc_is_live(h)) return screen_state(api, h);
    return need_mem_dc(api, h, "hdc is a DC of GetDC(NULL)");
}

/* The default region of a DC as a rectangle in device units of the DC (its surface as the DC sees it): a memory DC: the bitmap; a window DC: the visible rectangle of the window's client area (the origin of the DC
 * subtracted: the region's coordinates are the DC's device units, the origin of the window being (0, 0)). The caller has checked the DC with clip_dc. Answers 0 when the target is refused (get_target0 warns and sets the last
 * error): the caller then answers its failure value and leaves the clip of the DC as it is. */
static int clip_default(const char *api, uint64_t h, ss_rrect *out)
{
    target t;
    ss_rrect d;

    if (!get_target0(api, "the default clipping region", h, "hdc", &t)) return 0;
    d = t.clip;
    d.x0 -= t.org[0];
    d.x1 -= t.org[0];
    d.y0 -= t.org[1];
    d.y1 -= t.org[1];
    *out = d;
    return 1;
}

void ss_imp_GetClipRgn(void)
{
    static const char api[] = "GetClipRgn";
    gdi_dc *dc;
    rgnset *dst = NULL;

    ss_gdi_check_thread(api);
    dc = clip_dc(api, R[1]);
    if (!dc) {
        R[0] = 0xFFFFFFFFu;                 /* "If an error occurs, the return value is -1" (the hdc is not a live DC) */
        return;
    }
    if (!rgn_get(R[2], &dst)) {
        R[0] = 0xFFFFFFFFu;                 /* "If an error occurs, the return value is -1": hrgn is not a region of this table */
        return;
    }
    if (!dc->clip.has) {
        R[0] = 0;
        return;
    }
    rgnset_from_clip(dst, &dc->clip);
    R[0] = 1;
}

void ss_imp_SelectClipRgn(void)
{
    static const char api[] = "SelectClipRgn";
    gdi_dc *dc;
    rgnset *src = NULL;

    ss_gdi_check_thread(api);
    dc = clip_dc(api, R[1]);
    if (!dc) {
        R[0] = 0;
        return;
    }
    if (R[2] == 0) {
        dc->clip.has = 0;
        dc->clip.n = 0;
        R[0] = SS_GDI_SIMPLEREGION;        /* the region of a DC without an application-defined region is its default region, a single rectangle (S-select-null-result: the page gives the type of "the region", NULL removes it) */
        return;
    }
    if (!rgn_get(R[2], &src)) {
        R[0] = 0;                           /* ERROR: "An error occurred. (The previous clipping region is unaffected.)" */
        return;
    }
    clip_from_rgnset(&dc->clip, src);
    R[0] = clip_complexity(&dc->clip);
}

void ss_imp_ExtSelectClipRgn(void)
{
    static const char api[] = "ExtSelectClipRgn";
    gdi_dc *dc;
    rgnset *src = NULL, cur, res;
    int32_t mode = (int32_t)(uint32_t)R[8];
    ss_rrect def;

    ss_gdi_check_thread(api);
    dc = clip_dc(api, R[1]);
    if (!dc) {
        R[0] = 0;
        return;
    }
    if (mode < RGN_AND_ || mode > RGN_COPY_) {
        R[0] = 0;
        return;
    }
    if (R[2] == 0) {
        if (mode != RGN_COPY_) {
            R[0] = 0;                       /* "This handle must not be NULL unless the RGN_COPY mode is specified" */
            return;
        }
        dc->clip.has = 0;
        dc->clip.n = 0;
        R[0] = SS_GDI_SIMPLEREGION;
        return;
    }
    if (!rgn_get(R[2], &src)) {
        R[0] = 0;
        return;
    }
    if (mode == RGN_COPY_) {
        clip_from_rgnset(&dc->clip, src);
        R[0] = clip_complexity(&dc->clip);
        return;
    }
    /* the current region: the application-defined one, or the default (S-default-clip) */
    memset(&cur, 0, sizeof cur);
    memset(&res, 0, sizeof res);
    if (dc->clip.has) {
        rgnset_from_clip(&cur, &dc->clip);
    } else {
        if (!clip_default(api, R[1], &def)) {
            R[0] = 0;                       /* the refused target is warned and sets the last error; the clip is unaffected */
            return;
        }
        rgn_set_rect_(&cur, (int32_t)def.x0, (int32_t)def.y0, (int32_t)def.x1, (int32_t)def.y1);
    }
    rgn_combine(&res, &cur, src, mode);   /* decision 0229: no limit on the result */
    clip_from_rgnset(&dc->clip, &res);
    rgn_free(&cur);
    rgn_free(&res);
    R[0] = clip_complexity(&dc->clip);
}

/* The rectangle (left, top, right, bottom) of the clip calls is in LOGICAL units: the device rectangle is Dx = Lx - WOx + VOx (MM_TEXT; decision 0111). */
static void clip_rect_op(const char *api, int exclude)
{
    int32_t l = (int32_t)(uint32_t)R[2], t = (int32_t)(uint32_t)R[8], r = (int32_t)(uint32_t)R[9], b = (int32_t)(uint32_t)ss_arg(5);
    gdi_dc *dc;
    rgnset cur, res, rc;
    ss_rrect def;
    int64_t dl, dt, dr, db;
    char why[100];

    ss_gdi_check_thread(api);
    dc = clip_dc(api, R[1]);
    if (!dc) {
        R[0] = 0;
        return;
    }
    if (dc->map_mode != SS_GDI_MM_TEXT) {
        snprintf(why, sizeof why, "the mapping mode is %u, not MM_TEXT: the extents of the other modes are not on the pages", (unsigned)dc->map_mode);
        ss_stop(api, why);
    }
    dl = (int64_t)l - dc->worg[0] + dc->vorg[0];
    dt = (int64_t)t - dc->worg[1] + dc->vorg[1];
    dr = (int64_t)r - dc->worg[0] + dc->vorg[0];
    db = (int64_t)b - dc->worg[1] + dc->vorg[1];
    if (dl < RGN_MIN || dl > RGN_MAX || dt < RGN_MIN || dt > RGN_MAX || dr < RGN_MIN || dr > RGN_MAX || db < RGN_MIN || db > RGN_MAX) {
        R[0] = 0;
        return;
    }
    memset(&cur, 0, sizeof cur);
    memset(&res, 0, sizeof res);
    memset(&rc, 0, sizeof rc);
    if (dc->clip.has) {
        rgnset_from_clip(&cur, &dc->clip);
    } else {
        if (!clip_default(api, R[1], &def)) {
            R[0] = 0;                       /* the refused target is warned and sets the last error; the clip is unaffected */
            return;
        }
        rgn_set_rect_(&cur, (int32_t)def.x0, (int32_t)def.y0, (int32_t)def.x1, (int32_t)def.y1);
    }
    rgn_set_rect_(&rc, (int32_t)dl, (int32_t)dt, (int32_t)dr, (int32_t)db);
    rgn_combine(&res, &cur, &rc, exclude ? RGN_DIFF_ : RGN_AND_);   /* decision 0229: no limit on the result */
    clip_from_rgnset(&dc->clip, &res);
    rgn_free(&cur);
    rgn_free(&rc);
    rgn_free(&res);
    R[0] = clip_complexity(&dc->clip);
}

void ss_imp_IntersectClipRect(void) { clip_rect_op("IntersectClipRect", 0); }
void ss_imp_ExcludeClipRect(void) { clip_rect_op("ExcludeClipRect", 1); }
