/* The GDI+ Flat API harness of ui_gfx_family.rs (Issue #3047). The guest ABI is called directly: R[1]..R[4] and the stack words of ss_arg (the fifth
 * argument at R[4] + 0x28), the REAL argument in X[1]. The DCs and the bitmaps are the real ones of ss_gdi.c and ss_raster.c: a compatible DC with an
 * 8 x 4 bitmap selected in, read back with ss_gdi_memdc_surface and ss_r_get. GdipBitmapLockBits hands out the address of the bits, and the harness reads
 * them through ss_ld. */
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_imports.h"
#include "ss_gdc.h"
#include "ss_gdi.h"
#include "ss_raster.h"
#include "ss_xmm.h"
#include "ss_gdiplus.h"
#include "ss_d2d.h"
#include "ss_win.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

uint64_t R[16];
ss_xmm X[16];

#define TEST_HWND UINT64_C(0x123456)
static uint8_t *font_bytes;
static uint64_t font_size;

int ss_win_dc_query(uint64_t hwnd, ss_win_dcq *out)
{
    if (hwnd != SS_DESKTOP_HANDLE && hwnd != TEST_HWND) return 0;
    *out = (ss_win_dcq){.root_cx = 64, .root_cy = 32, .cx = 64, .cy = 32, .clip_r = 64, .clip_b = 32, .visible = 1};
    if (hwnd == TEST_HWND) {
        out->root_lid = 42;
        out->org_x = out->clip_l = 2; out->org_y = out->clip_t = 3;
        out->cx = 60; out->cy = 28; out->clip_r = 62; out->clip_b = 31;
    }
    return 1;
}

/* Decision 0142 (ss_visrgn.c is not linked into this harness): while hole_on is set, the visible region of TEST_HWND is its client area
 * without the DC rectangle x in [20, 40) (two rectangles). */
static int hole_on;

uint32_t ss_visrgn_dc_flags(int from_getdcex, uint32_t dcx, uint32_t class_style, uint32_t wstyle)
{
    (void)from_getdcex;
    (void)dcx;
    (void)class_style;
    (void)wstyle;
    return 0;
}

int ss_win_dc_region(uint64_t hwnd, uint32_t clip_flags, ss_visrgn *out)
{
    (void)clip_flags;
    if (!hole_on || hwnd != TEST_HWND) return 0;
    out->n = 2;
    out->r[0] = (ss_rrect){ 2, 3, 22, 31 };
    out->r[1] = (ss_rrect){ 42, 3, 62, 31 };
    return 1;
}

void ss_visrgn_intersect_rect(ss_visrgn *v, ss_rrect c)
{
    uint32_t k = 0;

    for (uint32_t i = 0; i < v->n; i++) {
        ss_rrect r = v->r[i];

        ss_r_clip(&r, &c);
        if (!ss_r_empty(&r)) v->r[k++] = r;
    }
    v->n = k;
}

ss_rrect ss_visrgn_bounds(const ss_visrgn *v)
{
    ss_rrect b = { 0, 0, 0, 0 };

    for (uint32_t i = 0; i < v->n; i++) {
        if (i == 0 || v->r[i].x0 < b.x0) b.x0 = v->r[i].x0;
        if (i == 0 || v->r[i].y0 < b.y0) b.y0 = v->r[i].y0;
        if (i == 0 || v->r[i].x1 > b.x1) b.x1 = v->r[i].x1;
        if (i == 0 || v->r[i].y1 > b.y1) b.y1 = v->r[i].y1;
    }
    return b;
}

int ss_visrgn_equal_rect(const ss_visrgn *v, ss_rrect r)
{
    return v->n == 1 && v->r[0].x0 == r.x0 && v->r[0].y0 == r.y0 && v->r[0].x1 == r.x1 && v->r[0].y1 == r.y1;
}

int ss_vfs_peek_file(const uint16_t *path, const uint8_t **data, uint64_t *size)
{
    const char name[] = "C:\\Windows\\Fonts\\arial.ttf";
    for (size_t i = 0; i < sizeof name; i++) if (path[i] != (uint8_t)name[i]) return 0;
    *data = font_bytes; *size = font_size;
    return 1;
}

void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "UNEXPECTED ss_stop(%s): %s\n", api ? api : "", why ? why : "");
    abort();
}

void ss_warn(const char *api, uint64_t value)
{
    (void)api;
    (void)value;
}

void ss_warn_once(const char *api, const char *why)
{
    (void)api;
    (void)why;
}

uint16_t ss_w_fold(uint16_t c)
{
    return (c >= 'A' && c <= 'Z') ? (uint16_t)(c + ('a' - 'A')) : c;
}

void ss_set_last_error(uint32_t code)
{
    (void)code;
}

int ss_win_api_trace_on(void)
{
    return 0;
}

static uint64_t stack_words[10];

/* Calls a guest-ABI entry point with six arguments: rcx, rdx, r8, r9, then the stack words 5 and 6 (ss_arg). The status is R[0]. */
static uint32_t call6(void (*fn)(void), uint64_t a1, uint64_t a2, uint64_t a3, uint64_t a4, uint64_t a5, uint64_t a6)
{
    R[1] = a1;
    R[2] = a2;
    R[8] = a3;
    R[9] = a4;
    stack_words[5] = a5;
    stack_words[6] = a6;
    R[4] = (uint64_t)(uintptr_t)stack_words;
    fn();
    return (uint32_t)R[0];
}

/* GdipCreatePen1(color, width, unit, &pen): the width is the first SSE argument */
static uint32_t create_pen(uint32_t argb, float width, uint64_t unit, uint64_t out)
{
    X[1].f32[0] = width;
    return call6(ss_imp_GdipCreatePen1, argb, 0, unit, out, 0, 0);
}

static uint64_t real_bits(float f)
{
    uint32_t b;

    memcpy(&b, &f, sizeof b);
    return b;
}

/* A call with two objects and four REALs: the first two REALs are the SSE arguments X[2] and X[3], the last two are the stack words 5 and 6 (their low
 * 4 bytes are the REAL). */
static uint32_t call_reals(void (*fn)(void), uint64_t obj1, uint64_t obj2, float r3, float r4, float r5, float r6)
{
    X[2].f32[0] = r3;
    X[3].f32[0] = r4;
    return call6(fn, obj1, obj2, 0, 0, real_bits(r5), real_bits(r6));
}

/* GdipSetClipRect(graphics, x, y, width, height, mode): x, y and width are the SSE arguments X[1] to X[3], the height is the stack word 5 (REAL), the mode the stack word 6 */
static uint32_t set_clip(uint64_t g, float x, float y, float w, float h, uint64_t mode)
{
    X[1].f32[0] = x;
    X[2].f32[0] = y;
    X[3].f32[0] = w;
    return call6(ss_imp_GdipSetClipRect, g, 0, 0, 0, real_bits(h), mode);
}

static uint64_t addr(const void *p)
{
    return (uint64_t)(uintptr_t)p;
}

static uint64_t xy(float x, float y) { return real_bits(x) | (real_bits(y) << 32); }

typedef struct { uint64_t vtbl; const uint8_t *data; uint32_t size, pos; } test_stream;

/* Exercise the WIC guest IStream read path, with short chunks and EOF. */
uint64_t ss_call_guest(uint64_t method, uint64_t self, uint64_t dst, uint64_t want, uint64_t got)
{
    CHECK(method == 1);
    test_stream *s = (test_stream *)(uintptr_t)self;
    uint32_t n = s->size - s->pos;
    if (n > want) n = (uint32_t)want;
    if (n > 13) n = 13;
    memcpy((void *)(uintptr_t)dst, s->data + s->pos, n);
    s->pos += n;
    ss_st(got, 4, n);
    return s->pos == s->size ? 1 : 0;
}

static uint32_t surface_pixel(uint32_t lid, uint32_t x, uint32_t y)
{
    const ss_rsurf *s = ss_raster_surface_peek(lid);
    CHECK(s != NULL);
    return ss_r_get(s, x, y);
}

/* GdipAddPathLineI(path, x1, y1, x2, y2): the four arguments are the INT words 2 to 5 */
static uint32_t add_line(uint64_t path, uint32_t x1, uint32_t y1, uint32_t x2, uint32_t y2)
{
    return call6(ss_imp_GdipAddPathLineI, path, x1, y1, x2, y2, 0);
}

/* The two squares of the path tests, both clockwise on the screen: (0, 0) - (4, 4) with its closing line added, and (1, 1) - (3, 3) as a second figure */
static void add_squares(uint64_t path)
{
    CHECK(add_line(path, 0, 0, 4, 0) == SS_GDIP_OK);
    CHECK(add_line(path, 4, 0, 4, 4) == SS_GDIP_OK);
    CHECK(add_line(path, 4, 4, 0, 4) == SS_GDIP_OK);
    CHECK(add_line(path, 0, 4, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipClosePathFigure, path, 0, 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(add_line(path, 1, 1, 3, 1) == SS_GDIP_OK);
    CHECK(add_line(path, 3, 1, 3, 3) == SS_GDIP_OK);
    CHECK(add_line(path, 3, 3, 1, 3) == SS_GDIP_OK);
    CHECK(add_line(path, 1, 3, 1, 1) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipClosePathFigure, path, 0, 0, 0, 0, 0) == SS_GDIP_OK);
}

static uint32_t u32_at(const uint8_t *p)
{
    uint32_t v;

    memcpy(&v, p, 4);
    return v;
}

static int32_t i32_at(const uint8_t *p)
{
    return (int32_t)u32_at(p);
}

/* COLORREF 0x00BBGGRR from the channels */
static uint32_t bgr(uint32_t b, uint32_t g, uint32_t r)
{
    return r | (g << 8) | (b << 16);
}

static uint32_t pixel_of_dc(uint64_t dc, uint32_t x, uint32_t y)
{
    ss_rsurf s;

    CHECK(ss_gdi_memdc_surface(dc, &s));
    return ss_r_get(&s, x, y);
}

/* BitmapData (Learn): UINT Width; UINT Height; INT Stride; PixelFormat; VOID *Scan0; UINT_PTR Reserved (32 bytes) */
static uint8_t *scan0_of(const uint8_t *data)
{
    uint64_t p;

    memcpy(&p, data + 16, 8);
    return (uint8_t *)(uintptr_t)p;
}

/* The 4 bytes (B, G, R, A) of the pixel (x, y) of an ARGB or PARGB bitmap, read through LockBits on the whole bitmap of w pixels a row */
static const uint8_t *pixel_bytes(const uint8_t *bits, uint32_t w, uint32_t x, uint32_t y)
{
    return bits + ((size_t)y * w + x) * 4u;
}

static void check_bytes(const uint8_t *p, uint8_t b, uint8_t g, uint8_t r, uint8_t a)
{
    CHECK(p[0] == b && p[1] == g && p[2] == r && p[3] == a);
}

/* The slot of method idx in the vtable of the stand-in obj (its first 8 bytes), as the guest's call [reg+disp] reads it */
static uint64_t slot_of(uint64_t obj, unsigned idx)
{
    uint64_t vt;

    memcpy(&vt, (const void *)(uintptr_t)obj, 8);
    return ((const uint64_t *)(uintptr_t)vt)[idx];
}

/* A COM method call: rcx = obj, rdx = a2, r8 = a8, r9 = a9; the slot goes to ss_d2d_try_slot, as ss_win_try_thunk sends it. The result is R[0]. */
static uint32_t com(uint64_t obj, unsigned idx, uint64_t a2, uint64_t a8, uint64_t a9)
{
    R[1] = obj;
    R[2] = a2;
    R[8] = a8;
    R[9] = a9;
    CHECK(ss_d2d_try_slot(slot_of(obj, idx)));
    return (uint32_t)R[0];
}

/* A COM method that returns an 8-byte struct (D2D1_SIZE_U): MS x64 returns it in RAX, so the two UINT32 are its low and high halves. */
static void com_pair(uint64_t obj, unsigned idx, uint32_t out[2])
{
    uint64_t v;

    R[1] = obj;
    CHECK(ss_d2d_try_slot(slot_of(obj, idx)));
    v = R[0];
    out[0] = (uint32_t)v;
    out[1] = (uint32_t)(v >> 32);
}

/* A COM method that returns a 16-byte struct (D2D1_COLOR_F): rcx = the result pointer, rdx = obj, and the pointer comes back in rax. The result is R[0]. */
static uint64_t com_color(uint64_t obj, unsigned idx, float out[4])
{
    R[1] = addr(out);
    R[2] = obj;
    CHECK(ss_d2d_try_slot(slot_of(obj, idx)));
    return R[0];
}

/* The Direct2D and DirectWrite checks (ss_d2d.c): the factory and its QueryInterface, a render target bound to a memory DC, a solid brush, Clear and
 * FillRectangle between BeginDraw and EndDraw (a translucent brush is blended), SetColor, DirectWrite's factory and text format, and the methods that
 * are not modelled (E_NOTIMPL). Every object is released at the end. */
static void d2d_checks(void)
{
    static const uint8_t iid_unknown[16] = { 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xC0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46 };
    uint8_t props[64], iid_none[16];
    uint16_t name[] = {'A','r','i','a','l',0}, str[] = {'H','i'};
    int32_t rect[4] = { 0, 0, 8, 4 }, bad_rect[4] = { 0, 0, 9, 4 }, empty_rect[4] = { 2, 2, 2, 3 };
    float blue[4] = { 0.0f, 0.0f, 1.0f, 1.0f }, red[4] = { 1.0f, 0.0f, 0.0f, 1.0f }, green[4] = { 0.0f, 1.0f, 0.0f, 1.0f };
    float green_half[4] = { 0.0f, 1.0f, 0.0f, 0.5f }, fill_red[4] = { 1.0f, 1.0f, 3.0f, 3.0f };
    float fill_half[4] = { 0.0f, 3.0f, 1.0f, 4.0f }, fill_out[4] = { 0.0f, 0.0f, 1.0f, 1.0f }, fill_green[4] = { 7.0f, 0.0f, 8.0f, 1.0f };
    uint64_t factory = 0, out = 0, rt = 0, brush_red = 0, brush_half = 0, dwf = 0, tf = 0, tl = 0, fc = 0, pg = 0, hwnd = 0, bm = 0, screen, mem, bmp, old;

    memset(props, 0, sizeof props);
    memset(iid_none, 0x11, sizeof iid_none);

    /* D2D1CreateFactory: factoryType 0 hands out the factory; another factoryType and a NULL out pointer are E_INVALIDARG. */
    CHECK(call6(ss_imp_D2D1CreateFactory, 0, addr(iid_unknown), 0, addr(&factory), 0, 0) == 0u);
    CHECK(factory != 0u);
    CHECK(ss_d2d_live_count() == 1u);
    CHECK(call6(ss_imp_D2D1CreateFactory, 2, addr(iid_unknown), 0, addr(&out), 0, 0) == 0x80070057u);
    CHECK(call6(ss_imp_D2D1CreateFactory, 0, addr(iid_unknown), 0, 0, 0, 0) == 0x80070057u);

    /* IUnknown on the factory: IUnknown answers the object with one reference more; another IID is E_NOINTERFACE with NULL; a NULL out is E_POINTER. */
    CHECK(com(factory, 0, addr(iid_unknown), addr(&out), 0) == 0u);
    CHECK(out == factory);
    CHECK(com(factory, 2, 0, 0, 0) == 1u);
    CHECK(com(factory, 0, addr(iid_none), addr(&out), 0) == 0x80004002u);
    CHECK(out == 0u);
    CHECK(com(factory, 0, addr(iid_unknown), 0, 0) == 0x80004003u);

    /* ID2D1Factory::CreateDCRenderTarget: a NULL props or out is E_INVALIDARG; a render target is made. */
    CHECK(com(factory, SS_D2D_FACTORY_CREATE_DC_RT, 0, addr(&rt), 0) == 0x80070057u);
    CHECK(com(factory, SS_D2D_FACTORY_CREATE_DC_RT, addr(props), 0, 0) == 0x80070057u);
    CHECK(com(factory, SS_D2D_FACTORY_CREATE_DC_RT, addr(props), addr(&rt), 0) == 0u);
    CHECK(rt != 0u);

    /* A compatible DC with an 8 x 4 bitmap selected in, as in main. */
    R[1] = 0;
    ss_imp_GetDC();
    screen = R[0];
    R[1] = 0;
    ss_imp_CreateCompatibleDC();
    mem = R[0];
    R[1] = screen;
    R[2] = 8u;
    R[8] = 4u;
    ss_imp_CreateCompatibleBitmap();
    bmp = R[0];
    R[1] = mem;
    R[2] = bmp;
    ss_imp_SelectObject();
    old = R[0];
    CHECK(mem != 0u && bmp != 0u && old != 0u);

    /* BindDC to the screen with a non-zero target origin, then a memory DC. */
    int32_t subrect[] = {3, 4, 5, 6};
    CHECK(com(rt, SS_D2D_RT_BIND_DC, screen, addr(subrect), 0) == 0);
    com(rt, SS_D2D_RT_BEGIN_DRAW, 0, 0, 0);
    CHECK(com(rt, SS_D2D_RT_CLEAR, addr(blue), 0, 0) == 0);
    CHECK(com(rt, SS_D2D_RT_END_DRAW, 0, 0, 0) == 0);
    CHECK(surface_pixel(0, 3, 4) == bgr(255, 0, 0));
    CHECK(surface_pixel(0, 5, 4) == 0);
    CHECK(com(rt, SS_D2D_RT_BIND_DC, mem, addr(empty_rect), 0) == 0x80070057u);
    CHECK(com(rt, SS_D2D_RT_BIND_DC, mem, addr(bad_rect), 0) == 0x80070057u);
    CHECK(com(rt, SS_D2D_RT_BIND_DC, mem, addr(rect), 0) == 0u);

    /* CreateSolidColorBrush: the colour is the 4 FLOATs; brushProps may be NULL; a NULL out is E_INVALIDARG. */
    CHECK(com(rt, SS_D2D_RT_CREATE_SOLID_BRUSH, addr(red), 0, 0) == 0x80070057u);
    CHECK(com(rt, SS_D2D_RT_CREATE_SOLID_BRUSH, addr(red), 0, addr(&brush_red)) == 0u);
    CHECK(brush_red != 0u);
    CHECK(com(rt, SS_D2D_RT_CREATE_SOLID_BRUSH, addr(green_half), 0, addr(&brush_half)) == 0u);

    /* Clear and FillRectangle draw between BeginDraw and EndDraw. Clear in blue: the whole bitmap is 0x00FF0000 (COLORREF of blue), then a red rectangle
     * [1, 3) x [1, 3) is drawn and the pixels outside it are not changed. */
    com(rt, SS_D2D_RT_BEGIN_DRAW, 0, 0, 0);
    CHECK(com(rt, SS_D2D_RT_CLEAR, addr(blue), 0, 0) == 0u);
    CHECK(pixel_of_dc(mem, 0, 0) == bgr(255, 0, 0));
    CHECK(pixel_of_dc(mem, 7, 3) == bgr(255, 0, 0));
    CHECK(com(rt, SS_D2D_RT_FILL_RECTANGLE, addr(fill_red), brush_red, 0) == 0u);
    CHECK(pixel_of_dc(mem, 1, 1) == bgr(0, 0, 255));
    CHECK(pixel_of_dc(mem, 2, 2) == bgr(0, 0, 255));
    CHECK(pixel_of_dc(mem, 3, 3) == bgr(255, 0, 0));
    CHECK(pixel_of_dc(mem, 0, 0) == bgr(255, 0, 0));

    /* A translucent brush (alpha 0.5) is blended over the blue pixels of [0, 1) x [3, 4): G 128 and B 127 (the source-over rule of ss_gdiplus.c). */
    CHECK(com(rt, SS_D2D_RT_FILL_RECTANGLE, addr(fill_half), brush_half, 0) == 0u);
    CHECK(pixel_of_dc(mem, 0, 3) == bgr(127, 128, 0));

    /* A FillRectangle whose brush is not a brush of this runtime is E_INVALIDARG. */
    CHECK(com(rt, SS_D2D_RT_FILL_RECTANGLE, addr(fill_out), rt, 0) == 0x80070057u);

    /* EndDraw closes the drawing: a FillRectangle after it is not modelled (E_NOTIMPL) and draws nothing. The brush's SetColor changes the colour of the brush. */
    CHECK(com(rt, SS_D2D_RT_END_DRAW, 0, 0, 0) == 0x80070057u);
    CHECK(com(rt, SS_D2D_RT_FILL_RECTANGLE, addr(fill_out), brush_red, 0) == 0x80004001u);
    CHECK(pixel_of_dc(mem, 0, 0) == bgr(255, 0, 0));
    CHECK(com(brush_red, SS_D2D_BRUSH_SET_COLOR, addr(green), 0, 0) == 0u);
    CHECK(com(brush_red, SS_D2D_BRUSH_SET_COLOR, 0, 0, 0) == 0x80070057u);

    /* GetColor returns the colour in the hidden result (rcx), with the brush in rdx; a NULL result or a this that is not a brush is E_INVALIDARG and
     * the result is left alone. */
    float got[4] = { 9.0f, 9.0f, 9.0f, 9.0f }, kept[4] = { 9.0f, 9.0f, 9.0f, 9.0f };
    CHECK(com_color(brush_red, SS_D2D_BRUSH_GET_COLOR, got) == addr(got));
    CHECK(got[0] == 0.0f && got[1] == 1.0f && got[2] == 0.0f && got[3] == 1.0f);
    CHECK(com_color(brush_half, SS_D2D_BRUSH_GET_COLOR, got) == addr(got));
    CHECK(got[0] == 0.0f && got[1] == 1.0f && got[2] == 0.0f && got[3] == 0.5f);
    R[1] = 0;
    R[2] = brush_red;
    CHECK(ss_d2d_try_slot(slot_of(brush_red, SS_D2D_BRUSH_GET_COLOR)));
    CHECK(R[0] == 0x80070057u);
    R[1] = addr(kept);
    R[2] = rt;
    CHECK(ss_d2d_try_slot(slot_of(brush_red, SS_D2D_BRUSH_GET_COLOR)));
    CHECK(R[0] == 0x80070057u && kept[0] == 9.0f && kept[1] == 9.0f && kept[2] == 9.0f && kept[3] == 9.0f);
    com(rt, SS_D2D_RT_BEGIN_DRAW, 0, 0, 0);
    CHECK(com(rt, SS_D2D_RT_FILL_RECTANGLE, addr(fill_green), brush_red, 0) == 0u);
    CHECK(pixel_of_dc(mem, 7, 0) == bgr(0, 255, 0));
    CHECK(com(rt, SS_D2D_RT_END_DRAW, 0, 0, 0) == 0u);

    CHECK(com(rt, SS_D2D_RT_GET_FACTORY, addr(&out), 0, 0) == 0 && out == factory);
    CHECK(com(out, 2, 0, 0, 0) == 4);

    /* DWriteCreateFactory: factoryType 0 hands out the factory; another factoryType and a NULL out pointer are E_INVALIDARG. */
    CHECK(call6(ss_imp_DWriteCreateFactory, 0, addr(iid_unknown), addr(&dwf), 0, 0, 0) == 0u);
    CHECK(dwf != 0u);
    CHECK(call6(ss_imp_DWriteCreateFactory, 2, addr(iid_unknown), addr(&out), 0, 0, 0) == 0x80070057u);
    CHECK(call6(ss_imp_DWriteCreateFactory, 0, addr(iid_unknown), 0, 0, 0, 0) == 0x80070057u);

    /* IDWriteFactory::CreateTextFormat(this, name, collection, weight, style, stretch, size, locale, out): the stack words 5..9 are the style, stretch,
     * size (a REAL), locale and out. */
    stack_words[5] = 0;
    stack_words[6] = 5;
    stack_words[7] = real_bits(12.0f);
    stack_words[8] = 0;
    stack_words[9] = addr(&tf);
    R[4] = addr(stack_words);
    CHECK(com(dwf, SS_D2D_DWFACTORY_CREATE_TEXT_FORMAT, addr(name), 0, 400) == 0u);
    CHECK(tf != 0u);
    CHECK(com(tf, 22, 0, 0, 0) == 400);
    CHECK(com(tf, 25, 0, 0, 0) == real_bits(12) && X[0].f32[0] == 12);
    CHECK(com(tf, 21, addr(name), 6, 0) == 0 && name[0] == 'A');
    CHECK(com(tf, 5, 1, 0, 0) == 0); /* NoWrap */
    struct { float left, top, w, w_space, h, max_w, max_h; uint32_t bidi, lines; } metrics;
    stack_words[5] = real_bits(60);
    stack_words[6] = real_bits(28);
    stack_words[7] = addr(&tl);
    CHECK(com(dwf, SS_D2D_DWFACTORY_CREATE_TEXT_LAYOUT, addr(str), 2, tf) == 0);
    str[0] = 'W'; /* the layout has its own text and format */
    uint64_t wrapped;
    uint16_t two_words[] = {'H','i',' ','H','i',' '};
    CHECK(com(tf, 5, 0, 0, 0) == 0); /* Wrap */
    stack_words[5] = real_bits(12);
    stack_words[7] = addr(&wrapped);
    CHECK(com(dwf, SS_D2D_DWFACTORY_CREATE_TEXT_LAYOUT, addr(two_words), 6, tf) == 0);
    CHECK(com(tf, 2, 0, 0, 0) == 0u);
    CHECK(com(wrapped, SS_DWRITE_LAYOUT_GET_METRICS, addr(&metrics), 0, 0) == 0);
    CHECK(metrics.w == 12 && metrics.w_space == 15 && metrics.h == 28 && metrics.lines == 2);
    CHECK(com(wrapped, 2, 0, 0, 0) == 0);
    CHECK(com(tl, SS_DWRITE_LAYOUT_GET_METRICS, addr(&metrics), 0, 0) == 0);
    CHECK(metrics.w == 12 && metrics.h == 14 && metrics.w_space == 12 && metrics.lines == 1 && metrics.bidi == 1);
    CHECK(metrics.max_w == 60 && metrics.max_h == 28 && metrics.left == 0 && metrics.top == 0);
    CHECK(com(dwf, SS_D2D_DWFACTORY_GET_SYSTEM_FONT_COLLECTION, addr(&fc), 0, 0) == 0);
    CHECK(com(fc, 3, 0, 0, 0) >= 4);
    uint32_t index = ~0u, exists = 0;
    CHECK(com(fc, 5, addr(name), addr(&index), addr(&exists)) == 0 && exists == 1 && index == 0);
    uint64_t family, localized;
    CHECK(com(fc, 4, index, addr(&family), 0) == 0);
    CHECK(com(family, 6, addr(&localized), 0, 0) == 0);
    CHECK(com(localized, 3, 0, 0, 0) == 1);
    uint16_t family_name[6] = {0};
    CHECK(com(localized, 8, 0, addr(family_name), 6) == 0 && !memcmp(family_name, name, sizeof family_name));
    CHECK(com(localized, 2, 0, 0, 0) == 0);
    CHECK(com(family, 2, 0, 0, 0) == 0);

    uint64_t hwnd_props[] = {TEST_HWND, (UINT64_C(28) << 32) | 60, 0};
    CHECK(com(factory, SS_D2D_FACTORY_CREATE_HWND_RT, addr(props), addr(hwnd_props), addr(&hwnd)) == 0);
    uint32_t size[2] = {0};
    com_pair(hwnd, 54, size);
    CHECK(size[0] == 60 && size[1] == 28);

    CHECK(com(factory, SS_D2D_FACTORY_CREATE_PATH_GEOMETRY, addr(&pg), 0, 0) == 0);
    uint64_t sink;
    CHECK(com(pg, 17, addr(&sink), 0, 0) == 0);
    CHECK(com(sink, 5, xy(0, 0), 0, 0) == 0);
    uint64_t triangle[] = {xy(6, 0), xy(0, 6)};
    CHECK(com(sink, 6, addr(triangle), 2, 0) == 0);
    CHECK(com(sink, 8, 1, 0, 0) == 0);
    CHECK(com(sink, 9, 0, 0, 0) == 0);
    CHECK(com(sink, 2, 0, 0, 0) == 0);
    uint32_t segments = 0;
    CHECK(com(pg, 19, addr(&segments), 0, 0) == 0 && segments == 3);

    uint32_t bitmap_props[] = {87, 1, (uint32_t)real_bits(96), (uint32_t)real_bits(96)};
    const uint8_t pixel[] = {0, 0, 128, 128};
    stack_words[5] = addr(bitmap_props);
    stack_words[6] = addr(&bm);
    CHECK(com(hwnd, SS_D2D_RT_CREATE_BITMAP, (UINT64_C(1) << 32) | 1, addr(pixel), 4) == 0);
    com_pair(bm, 5, size);
    CHECK(size[0] == 1 && size[1] == 1);

    com(hwnd, SS_D2D_RT_BEGIN_DRAW, 0, 0, 0);
    CHECK(com(hwnd, SS_D2D_RT_CLEAR, addr(blue), 0, 0) == 0);
    CHECK(com(hwnd, 23, pg, brush_red, 0) == 0);
    float dest[] = {8, 0, 10, 2};
    X[3].f32[0] = 1;
    stack_words[5] = 1; stack_words[6] = 0;
    CHECK(com(hwnd, 26, bm, addr(dest), 0) == 0);
    stack_words[5] = 0;
    CHECK(com(hwnd, 28, xy(12, 2), tl, brush_red) == 0);
    CHECK(com(hwnd, SS_D2D_RT_END_DRAW, 0, 0, 0) == 0);
    CHECK(surface_pixel(42, 1, 3) == 0 && surface_pixel(42, 2, 2) == 0);
    CHECK(surface_pixel(42, 3, 4) == bgr(0, 255, 0));
    CHECK(surface_pixel(42, 6, 7) == bgr(255, 0, 0));
    CHECK(surface_pixel(42, 10, 3) == bgr(127, 0, 128));
    unsigned painted = 0;
    for (unsigned y = 5; y < 19; y++) for (unsigned x = 14; x < 26; x++)
        painted += surface_pixel(42, x, y) != bgr(255, 0, 0);
    CHECK(painted > 10 && painted < 12 * 14);

    /* Unimplemented drawing commands surface through the Win32 void-call boundary. */
    com(hwnd, SS_D2D_RT_BEGIN_DRAW, 0, 0, 0);
    CHECK(com(hwnd, 24, 0, 0, 0) == 0x80004001u); /* FillMesh */
    CHECK(com(hwnd, SS_D2D_RT_END_DRAW, 0, 0, 0) == 0x80004001u);

    uint64_t unsupported_path;
    CHECK(com(factory, SS_D2D_FACTORY_CREATE_PATH_GEOMETRY, addr(&unsupported_path), 0, 0) == 0);
    CHECK(com(unsupported_path, 17, addr(&sink), 0, 0) == 0);
    CHECK(com(sink, 5, xy(0, 0), 0, 0) == 0);
    CHECK(com(sink, 11, addr(triangle), 0, 0) == 0x80004001u);
    CHECK(com(sink, 9, 0, 0, 0) == 0x80004001u);
    CHECK(com(sink, 2, 0, 0, 0) == 0);
    CHECK(com(unsupported_path, 2, 0, 0, 0) == 0);

    /* Every object is released: each Release answers the count that is left, and the last one frees the stand-in. */
    CHECK(com(bm, 2, 0, 0, 0) == 0u);
    CHECK(com(pg, 2, 0, 0, 0) == 0u);
    CHECK(com(hwnd, 2, 0, 0, 0) == 0u);
    CHECK(com(tl, 2, 0, 0, 0) == 0u);
    CHECK(com(fc, 2, 0, 0, 0) == 0u);
    CHECK(com(dwf, 2, 0, 0, 0) == 0u);
    CHECK(com(brush_half, 2, 0, 0, 0) == 0u);
    CHECK(com(brush_red, 2, 0, 0, 0) == 0u);
    CHECK(com(rt, 2, 0, 0, 0) == 0u);
    CHECK(com(factory, 2, 0, 0, 0) == 0u);
    CHECK(ss_d2d_live_count() == 0u);

    /* A slot that is not a slot of a stand-in object (a value outside the range, or past the last method) is not answered here. */
    CHECK(ss_d2d_try_slot(0x1234u) == 0);
    CHECK(ss_d2d_try_slot(SS_D2D_SLOT_BASE + SS_D2D_SLOT_STEP * 4096u) == 0);
}

static void gdip_text_transform_and_stream(uint64_t brush)
{
    uint16_t arial[] = {'A','r','i','a','l',0}, hi[] = {'H','i',0};
    float rect[] = {0, 0, 40, 16}, measured[4] = {0};
    uint32_t chars = 0, lines = 0;
    uint64_t window_dc, g, family, font, format, matrix, img;
    uint8_t lock[32];

    R[1] = TEST_HWND;
    ss_imp_GetDC();
    window_dc = R[0];
    CHECK(call6(ss_imp_GdipCreateFromHDC, window_dc, addr(&g), 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipCreateFontFamilyFromName, addr(arial), 0, addr(&family), 0, 0, 0) == SS_GDIP_OK);
    X[1].f32[0] = 12;
    CHECK(call6(ss_imp_GdipCreateFont, family, 0, 0, 2, addr(&font), 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipDeleteFontFamily, family, 0, 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipCreateStringFormat, 0, 0, addr(&format), 0, 0, 0) == SS_GDIP_OK);

    stack_words[7] = addr(measured); stack_words[8] = addr(&chars); stack_words[9] = addr(&lines);
    CHECK(call6(ss_imp_GdipMeasureString, g, addr(hi), UINT32_MAX, font, addr(rect), format) == SS_GDIP_OK);
    CHECK(measured[0] == 0 && measured[1] == 0 && measured[2] == 12 && measured[3] == 14 && chars == 2 && lines == 1);
    stack_words[7] = brush;
    CHECK(call6(ss_imp_GdipDrawString, g, addr(hi), 2, font, addr(rect), format) == SS_GDIP_OK);
    CHECK(surface_pixel(42, 1, 4) == 0);
    unsigned painted = 0;
    for (unsigned y = 3; y < 17; y++) for (unsigned x = 2; x < 14; x++) painted += surface_pixel(42, x, y) != 0;
    CHECK(painted > 10 && painted < 12 * 14);
    CHECK(call6(ss_imp_GdipDeleteFont, font, 0, 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipDeleteStringFormat, format, 0, 0, 0, 0, 0) == SS_GDIP_OK);

    /* Decision 0142: a fill across the window's hole (DC x in [20, 40), a sibling's area) writes only the visible part, DC x in [40, 42). */
    hole_on = 1;
    uint32_t hole_before = surface_pixel(42, 30, 8), visible_before = surface_pixel(42, 43, 8);
    CHECK(call6(ss_imp_GdipFillRectangleI, g, brush, 20, 0, 22, 10) == SS_GDIP_OK);
    hole_on = 0;
    CHECK(surface_pixel(42, 30, 8) == hole_before && visible_before != bgr(0, 0, 255));
    CHECK(surface_pixel(42, 43, 8) == bgr(0, 0, 255));

    /* x' = 22 - y, y' = 18 + x, plus the client origin (2, 3). */
    X[0].f32[0] = 0; X[1].f32[0] = 1; X[2].f32[0] = -1; X[3].f32[0] = 0;
    stack_words[7] = addr(&matrix);
    CHECK(call6(ss_imp_GdipCreateMatrix2, 0, 0, 0, 0, real_bits(22), real_bits(18)) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipSetWorldTransform, g, matrix, 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipDeleteMatrix, matrix, 0, 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipFillRectangleI, g, brush, 0, 0, 3, 2) == SS_GDIP_OK);
    CHECK(surface_pixel(42, 22, 21) == bgr(0, 0, 255));
    CHECK(surface_pixel(42, 23, 23) == bgr(0, 0, 255));
    CHECK(surface_pixel(42, 24, 21) == 0 && surface_pixel(42, 22, 24) == 0);
    CHECK(call6(ss_imp_GdipDeleteGraphics, g, 0, 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_ReleaseDC, TEST_HWND, window_dc, 0, 0, 0, 0) == 1);

    /* 1 x 1 uncompressed BMP, BGR = 10, 20, 30. The decoded image owns its pixels. */
    const uint8_t bmp[58] = {'B','M',58,0,0,0,0,0,0,0,54,0,0,0,40,0,0,0,1,0,0,0,1,0,0,0,1,0,24,
                             [34] = 4, [54] = 10,20,30,0};
    const uint64_t vtable[4] = {0,0,0,1};
    test_stream stream = {addr(vtable), bmp, sizeof bmp, 0};
    CHECK(call6(ss_imp_GdipCreateBitmapFromStream, addr(&stream), addr(&img), 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(stream.pos == sizeof bmp);
    CHECK(call6(ss_imp_GdipBitmapLockBits, img, 0, 0, SS_GDIP_PXF_32ARGB, addr(lock), 0) == SS_GDIP_OK);
    check_bytes(scan0_of(lock), 10, 20, 30, 255);
    CHECK(call6(ss_imp_GdipBitmapUnlockBits, img, addr(lock), 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipDisposeImage, img, 0, 0, 0, 0, 0) == SS_GDIP_OK);
    stream.pos = 0; stream.size = 5;
    CHECK(call6(ss_imp_GdipCreateBitmapFromStream, addr(&stream), addr(&img), 0, 0, 0, 0) == SS_GDIP_NOT_IMPLEMENTED);
    CHECK(img == 0);
}

int main(int argc, char **argv)
{
    uint64_t token = 0, screen_dc, mem_dc, bmp, old_bmp, g_dc, g_screen = 0, brush_red, brush_half, brush_black, brush_blue, img, g_img, scan_img;
    uint64_t pen, pen_img, g_pen, blend_img, g_blend, pargb_img, g_pargb, rgb_img, g_rgb, disp_img, g_disp, ell_img, g_ell, forged = 0;
    uint8_t input[24], data[32], rect_data[32];
    uint32_t src[4] = { 0x00AABBCCu, 0x00112233u, 0x00445566u, 0x00778899u };
    int32_t rect[4];
    uint8_t *bits;
    uint64_t live_before;
    uint64_t g_scan = 0, real_img = 0, g_real = 0, path = 0;
    uint64_t hb_img = 0, mono, dst_img, g_dst, over_img, clip_img, g_clip;
    uint64_t path_img = 0, g_path = 0, path_wind = 0, path_line = 0, pen_path = 0;
    uint32_t over[2] = { 0x80FF0000u, 0xFF332211u };

    CHECK(argc == 2);
    FILE *font_file = fopen(argv[1], "rb");
    CHECK(font_file && fseek(font_file, 0, SEEK_END) == 0);
    long bytes = ftell(font_file);
    CHECK(bytes > 0 && fseek(font_file, 0, SEEK_SET) == 0);
    font_size = (uint64_t)bytes;
    font_bytes = malloc((size_t)bytes);
    CHECK(font_bytes && fread(font_bytes, 1, (size_t)bytes, font_file) == (size_t)bytes);
    CHECK(fclose(font_file) == 0);

    /* GdiplusStartup: GdiplusStartupInput is 24 bytes (Learn); GdiplusVersion must be 1; NULL pointers and another version are an InvalidParameter. */
    memset(input, 0, sizeof input);
    input[0] = 1;
    CHECK(call6(ss_imp_GdiplusStartup, addr(&token), addr(input), 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(token == 1u);
    CHECK(ss_gdiplus_token_refs() == 1u);
    CHECK(call6(ss_imp_GdiplusStartup, 0, addr(input), 0, 0, 0, 0) == SS_GDIP_INVALID_PARAMETER);
    input[0] = 2;
    CHECK(call6(ss_imp_GdiplusStartup, addr(&token), addr(input), 0, 0, 0, 0) == SS_GDIP_INVALID_PARAMETER);
    input[0] = 1;
    CHECK(call6(ss_imp_GdiplusStartup, addr(&token), addr(input), addr(input), 0, 0, 0) == SS_GDIP_NOT_IMPLEMENTED);
    CHECK(ss_gdiplus_token_refs() == 1u);

    /* A compatible DC with an 8 x 4 bitmap selected in (the placeholder of a memory DC is 1 x 1 monochrome). */
    R[1] = 0;
    ss_imp_GetDC();
    screen_dc = R[0];
    CHECK(screen_dc != 0u);
    R[1] = 0;
    ss_imp_CreateCompatibleDC();
    mem_dc = R[0];
    CHECK(mem_dc != 0u);
    R[1] = screen_dc;
    R[2] = 8u;
    R[8] = 4u;
    ss_imp_CreateCompatibleBitmap();
    bmp = R[0];
    CHECK(bmp != 0u);
    R[1] = mem_dc;
    R[2] = bmp;
    ss_imp_SelectObject();
    old_bmp = R[0];
    CHECK(old_bmp != 0u);

    /* Both memory and screen DCs draw; a non-DC handle is invalid. */
    CHECK(call6(ss_imp_GdipCreateFromHDC, mem_dc, addr(&g_dc), 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(g_dc != 0u);
    CHECK(call6(ss_imp_GdipCreateFromHDC, screen_dc, addr(&g_screen), 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipCreateFromHDC, 0, addr(&forged), 0, 0, 0, 0) == SS_GDIP_INVALID_PARAMETER);

    /* GdipGraphicsClear copies the colour as it is: 0xFF112233 is R 0x11, G 0x22, B 0x33. */
    CHECK(call6(ss_imp_GdipGraphicsClear, g_dc, 0xFF112233u, 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(pixel_of_dc(mem_dc, 0, 0) == bgr(0x33, 0x22, 0x11));
    CHECK(pixel_of_dc(mem_dc, 7, 3) == bgr(0x33, 0x22, 0x11));

    /* An opaque solid brush fills (1, 1) 2 x 2 and nothing around it. */
    CHECK(call6(ss_imp_GdipCreateSolidFill, 0xFFFF0000u, addr(&brush_red), 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipFillRectangleI, g_screen, brush_red, 0, 0, 1, 1) == SS_GDIP_OK);
    CHECK(surface_pixel(0, 0, 0) == bgr(0, 0, 255) && surface_pixel(0, 1, 0) == 0);
    CHECK(call6(ss_imp_GdipDeleteGraphics, g_screen, 0, 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipFillRectangleI, g_dc, brush_red, 1, 1, 2, 2) == SS_GDIP_OK);
    CHECK(pixel_of_dc(mem_dc, 1, 1) == bgr(0x00, 0x00, 0xFF));
    CHECK(pixel_of_dc(mem_dc, 2, 2) == bgr(0x00, 0x00, 0xFF));
    CHECK(pixel_of_dc(mem_dc, 3, 2) == bgr(0x33, 0x22, 0x11));
    CHECK(pixel_of_dc(mem_dc, 1, 0) == bgr(0x33, 0x22, 0x11));

    /* A rectangle that runs past the edge is clipped to the bitmap: x 6..7 on y 3 only. */
    CHECK(call6(ss_imp_GdipFillRectangleI, g_dc, brush_red, 6, 3, 10, 10) == SS_GDIP_OK);
    CHECK(pixel_of_dc(mem_dc, 6, 3) == bgr(0x00, 0x00, 0xFF));
    CHECK(pixel_of_dc(mem_dc, 7, 3) == bgr(0x00, 0x00, 0xFF));
    CHECK(pixel_of_dc(mem_dc, 5, 3) == bgr(0x33, 0x22, 0x11));

    /* A translucent brush (alpha 0x80) blends each channel as (src * a + dst * (255 - a) + 127) / 255 over the clear colour (R 0x11, G 0x22, B 0x33):
     * R (255 * 128 + 17 * 127 + 127) / 255 = 136 (0x88); G (0 + 34 * 127 + 127) / 255 = 17 (0x11); B (0 + 51 * 127 + 127) / 255 = 25 (0x19). */
    CHECK(call6(ss_imp_GdipCreateSolidFill, 0x80FF0000u, addr(&brush_half), 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipFillRectangleI, g_dc, brush_half, 0, 3, 1, 1) == SS_GDIP_OK);
    CHECK(pixel_of_dc(mem_dc, 0, 3) == bgr(0x19, 0x11, 0x88));

    /* A negative width is an InvalidParameter; a zero size fills nothing; a NULL brush is an InvalidParameter. */
    CHECK(call6(ss_imp_GdipFillRectangleI, g_dc, brush_red, 0, 0, (uint32_t)-1, 1) == SS_GDIP_INVALID_PARAMETER);
    CHECK(call6(ss_imp_GdipFillRectangleI, g_dc, brush_red, 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipFillRectangleI, g_dc, 0, 0, 0, 1, 1) == SS_GDIP_INVALID_PARAMETER);
    CHECK(pixel_of_dc(mem_dc, 0, 0) == bgr(0x33, 0x22, 0x11));

    /* A handle that was never issued (a host address, a small value) is an InvalidParameter and is not read. */
    CHECK(call6(ss_imp_GdipFillRectangleI, addr(&forged), brush_red, 0, 0, 1, 1) == SS_GDIP_INVALID_PARAMETER);
    CHECK(call6(ss_imp_GdipFillRectangleI, g_dc, addr(&forged), 0, 0, 1, 1) == SS_GDIP_INVALID_PARAMETER);
    CHECK(call6(ss_imp_GdipDeleteBrush, addr(&forged), 0, 0, 0, 0, 0) == SS_GDIP_INVALID_PARAMETER);
    CHECK(call6(ss_imp_GdipDeleteGraphics, 0x1234u, 0, 0, 0, 0, 0) == SS_GDIP_INVALID_PARAMETER);

    /* GdipCreateBitmapFromHBITMAP copies the pixels of the live bitmap bmp (selected into mem_dc): (0, 3) is the translucent blend (B 0x19, G 0x11, R 0x88),
     * (1, 1) is the red fill (R 0xFF), and the copy is 32bppRGB with the alpha byte 0xFF. A bitmap that is not direct colour (a monochrome one) is
     * NotImplemented; a NULL output or a handle that is not a bitmap is an InvalidParameter. */
    CHECK(call6(ss_imp_GdipCreateBitmapFromHBITMAP, bmp, 0, addr(&hb_img), 0, 0, 0) == SS_GDIP_OK);
    CHECK(hb_img != 0u);
    CHECK(call6(ss_imp_GdipBitmapLockBits, hb_img, 0, 0, SS_GDIP_PXF_32RGB, addr(data), 0) == SS_GDIP_OK);
    CHECK(u32_at(data + 0) == 8u && u32_at(data + 4) == 4u && i32_at(data + 8) == 32);
    CHECK(u32_at(data + 12) == SS_GDIP_PXF_32RGB);
    bits = scan0_of(data);
    check_bytes(pixel_bytes(bits, 8, 0, 3), 0x19, 0x11, 0x88, 0xFF);
    check_bytes(pixel_bytes(bits, 8, 1, 1), 0x00, 0x00, 0xFF, 0xFF);
    check_bytes(pixel_bytes(bits, 8, 0, 0), 0x33, 0x22, 0x11, 0xFF);
    CHECK(call6(ss_imp_GdipBitmapUnlockBits, hb_img, addr(data), 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipDisposeImage, hb_img, 0, 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipCreateBitmapFromHBITMAP, 0, 0, addr(&hb_img), 0, 0, 0) == SS_GDIP_INVALID_PARAMETER);
    CHECK(call6(ss_imp_GdipCreateBitmapFromHBITMAP, bmp, 0, 0, 0, 0, 0) == SS_GDIP_INVALID_PARAMETER);
    CHECK(call6(ss_imp_GdipCreateBitmapFromHBITMAP, addr(&forged), 0, addr(&hb_img), 0, 0, 0) == SS_GDIP_INVALID_PARAMETER);
    R[1] = 8u;
    R[2] = 4u;
    R[8] = 1u;
    R[9] = 1u;
    ss_imp_CreateBitmap();
    mono = R[0];
    CHECK(mono != 0u);
    hb_img = 0;
    CHECK(call6(ss_imp_GdipCreateBitmapFromHBITMAP, mono, 0, addr(&hb_img), 0, 0, 0) == SS_GDIP_NOT_IMPLEMENTED);
    CHECK(hb_img == 0u);

    /* GdipCreateBitmapFromScan0 with a NULL Scan0 is a blank 4 x 3 bitmap that GdipGetImageGraphics draws into. */
    CHECK(call6(ss_imp_GdipCreateBitmapFromScan0, 4, 3, 0, SS_GDIP_PXF_32ARGB, 0, addr(&img)) == SS_GDIP_OK);
    CHECK(img != 0u);
    CHECK(call6(ss_imp_GdipGetImageGraphics, img, addr(&g_img), 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipGraphicsClear, g_img, 0xFF445566u, 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipBitmapLockBits, img, 0, 0, SS_GDIP_PXF_32ARGB, addr(data), 0) == SS_GDIP_OK);
    CHECK(u32_at(data + 0) == 4u && u32_at(data + 4) == 3u && i32_at(data + 8) == 16);
    CHECK(u32_at(data + 12) == SS_GDIP_PXF_32ARGB);
    bits = scan0_of(data);
    /* The alpha byte of an opaque colour is kept: 0xFF (the ARGB bitmap has alpha, and the clear writes the colour as it is). */
    CHECK(bits[0] == 0x66 && bits[1] == 0x55 && bits[2] == 0x44 && bits[3] == 0xFF);
    CHECK(bits[2 * 16 + 3 * 4] == 0x66 && bits[2 * 16 + 3 * 4 + 2] == 0x44);
    CHECK(call6(ss_imp_GdipBitmapUnlockBits, img, addr(data), 0, 0, 0, 0) == SS_GDIP_OK);

    /* A black brush fills (2, 1) 5 x 5 of the bitmap: x 2..3 and y 1..2 are cut to the bitmap. The locked area (1, 1) 3 x 2 shows it. */
    CHECK(call6(ss_imp_GdipCreateSolidFill, 0xFF000000u, addr(&brush_black), 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipFillRectangleI, g_img, brush_black, 2, 1, 5, 5) == SS_GDIP_OK);
    rect[0] = 1;
    rect[1] = 1;
    rect[2] = 3;
    rect[3] = 2;
    CHECK(call6(ss_imp_GdipBitmapLockBits, img, addr(rect), 0, SS_GDIP_PXF_32ARGB, addr(rect_data), 0) == SS_GDIP_OK);
    CHECK(u32_at(rect_data + 0) == 3u && u32_at(rect_data + 4) == 2u && i32_at(rect_data + 8) == 16);
    bits = scan0_of(rect_data);
    CHECK(bits[0] == 0x66 && bits[1] == 0x55 && bits[2] == 0x44);
    CHECK(bits[4] == 0x00 && bits[5] == 0x00 && bits[6] == 0x00);
    CHECK(bits[8] == 0x00 && bits[9] == 0x00 && bits[10] == 0x00);
    CHECK(bits[16] == 0x66 && bits[17] == 0x55 && bits[18] == 0x44);
    CHECK(bits[20] == 0x00 && bits[21] == 0x00 && bits[22] == 0x00);
    CHECK(call6(ss_imp_GdipBitmapUnlockBits, img, addr(rect_data), 0, 0, 0, 0) == SS_GDIP_OK);

    /* An area outside the bitmap is an InvalidParameter; a pixel format that is not one of the three is NotImplemented. */
    rect[0] = 3;
    rect[1] = 0;
    rect[2] = 2;
    rect[3] = 1;
    CHECK(call6(ss_imp_GdipBitmapLockBits, img, addr(rect), 0, SS_GDIP_PXF_32ARGB, addr(rect_data), 0) == SS_GDIP_INVALID_PARAMETER);
    CHECK(call6(ss_imp_GdipBitmapLockBits, img, 0, 0, 0x00021808u, addr(rect_data), 0) == SS_GDIP_NOT_IMPLEMENTED);
    CHECK(call6(ss_imp_GdipCreateBitmapFromScan0, 4, 3, 0, 0x00021808u, 0, addr(&scan_img)) == SS_GDIP_NOT_IMPLEMENTED);
    CHECK(call6(ss_imp_GdipCreateBitmapFromScan0, 0, 3, 0, SS_GDIP_PXF_32ARGB, 0, addr(&scan_img)) == SS_GDIP_INVALID_PARAMETER);

    /* Scan0 of the guest: 2 x 2 pixels, stride 8 bytes. The words are read as they are (BGRX bytes); each row starts at its stride. */
    CHECK(call6(ss_imp_GdipCreateBitmapFromScan0, 2, 2, 8, SS_GDIP_PXF_32RGB, addr(src), addr(&scan_img)) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipBitmapLockBits, scan_img, 0, 0, SS_GDIP_PXF_32RGB, addr(data), 0) == SS_GDIP_OK);
    bits = scan0_of(data);
    CHECK(bits[0] == 0xCC && bits[1] == 0xBB && bits[2] == 0xAA);
    CHECK(bits[4] == 0x33 && bits[5] == 0x22 && bits[6] == 0x11);
    CHECK(bits[8] == 0x66 && bits[9] == 0x55 && bits[10] == 0x44);
    CHECK(bits[12] == 0x99 && bits[13] == 0x88 && bits[14] == 0x77);
    CHECK(call6(ss_imp_GdipBitmapUnlockBits, scan_img, addr(data), 0, 0, 0, 0) == SS_GDIP_OK);

    /* The bitmap is the caller's buffer, not a copy: a word written after the creation is read back by LockBits at the caller's address, and a fill
     * of the bitmap is written into the buffer (pixel (1, 0) of the 2 x 2 bitmap, the word src[1]; RGB pixels have the alpha byte 0xFF). */
    src[0] = 0x00DDEEFFu;
    CHECK(call6(ss_imp_GdipBitmapLockBits, scan_img, 0, 0, SS_GDIP_PXF_32RGB, addr(data), 0) == SS_GDIP_OK);
    bits = scan0_of(data);
    CHECK(bits == (uint8_t *)src && bits[0] == 0xFF && bits[1] == 0xEE && bits[2] == 0xDD);
    CHECK(call6(ss_imp_GdipBitmapUnlockBits, scan_img, addr(data), 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipGetImageGraphics, scan_img, addr(&g_scan), 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipFillRectangleI, g_scan, brush_black, 1, 0, 1, 1) == SS_GDIP_OK);
    bits = (uint8_t *)src;
    CHECK(bits[4] == 0x00 && bits[5] == 0x00 && bits[6] == 0x00 && bits[7] == 0xFF);
    CHECK(bits[0] == 0xFF && bits[1] == 0xEE && bits[2] == 0xDD);
    CHECK(call6(ss_imp_GdipDeleteGraphics, g_scan, 0, 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipDisposeImage, scan_img, 0, 0, 0, 0, 0) == SS_GDIP_OK);

    /* Source-over on an ARGB bitmap: a 0x80 red over a transparent pixel keeps alpha 0x80; over an opaque 0xFF112233 pixel the result is opaque and
     * its colour is the DC blend above: R 0x88, G 0x11, B 0x19. */
    CHECK(call6(ss_imp_GdipCreateBitmapFromScan0, 2, 1, 0, SS_GDIP_PXF_32ARGB, 0, addr(&blend_img)) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipGetImageGraphics, blend_img, addr(&g_blend), 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipGraphicsClear, g_blend, 0x00000000u, 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipCreateSolidFill, 0xFF112233u, addr(&brush_blue), 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipFillRectangleI, g_blend, brush_blue, 1, 0, 1, 1) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipFillRectangleI, g_blend, brush_half, 0, 0, 1, 1) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipBitmapLockBits, blend_img, 0, 0, SS_GDIP_PXF_32ARGB, addr(data), 0) == SS_GDIP_OK);
    bits = scan0_of(data);
    check_bytes(pixel_bytes(bits, 2, 0, 0), 0x00, 0x00, 0xFF, 0x80);
    check_bytes(pixel_bytes(bits, 2, 1, 0), 0x33, 0x22, 0x11, 0xFF);
    CHECK(call6(ss_imp_GdipBitmapUnlockBits, blend_img, addr(data), 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipFillRectangleI, g_blend, brush_half, 1, 0, 1, 1) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipBitmapLockBits, blend_img, 0, 0, SS_GDIP_PXF_32ARGB, addr(data), 0) == SS_GDIP_OK);
    bits = scan0_of(data);
    check_bytes(pixel_bytes(bits, 2, 1, 0), 0x19, 0x11, 0x88, 0xFF);
    CHECK(call6(ss_imp_GdipBitmapUnlockBits, blend_img, addr(data), 0, 0, 0, 0) == SS_GDIP_OK);

    /* PARGB: the colour is premultiplied by the alpha 0x80 (R 255 * 128 / 255 = 128), so the pixel over a transparent one is (0, 0, 0x80, 0x80). */
    CHECK(call6(ss_imp_GdipCreateBitmapFromScan0, 1, 1, 0, SS_GDIP_PXF_32PARGB, 0, addr(&pargb_img)) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipGetImageGraphics, pargb_img, addr(&g_pargb), 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipFillRectangleI, g_pargb, brush_half, 0, 0, 1, 1) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipBitmapLockBits, pargb_img, 0, 0, SS_GDIP_PXF_32PARGB, addr(data), 0) == SS_GDIP_OK);
    check_bytes(scan0_of(data), 0x00, 0x00, 0x80, 0x80);
    CHECK(call6(ss_imp_GdipBitmapUnlockBits, pargb_img, addr(data), 0, 0, 0, 0) == SS_GDIP_OK);

    /* RGB: the alpha byte is 0xFF whatever the colour's alpha is; the colour is written as it is. */
    CHECK(call6(ss_imp_GdipCreateBitmapFromScan0, 1, 1, 0, SS_GDIP_PXF_32RGB, 0, addr(&rgb_img)) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipGetImageGraphics, rgb_img, addr(&g_rgb), 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipGraphicsClear, g_rgb, 0x80112233u, 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipBitmapLockBits, rgb_img, 0, 0, SS_GDIP_PXF_32RGB, addr(data), 0) == SS_GDIP_OK);
    check_bytes(scan0_of(data), 0x33, 0x22, 0x11, 0xFF);
    CHECK(call6(ss_imp_GdipBitmapUnlockBits, rgb_img, addr(data), 0, 0, 0, 0) == SS_GDIP_OK);

    /* Pens: accept different pixel widths, but not unmodelled units. */
    CHECK(create_pen(0xFF00FF00u, 1.0f, 2u, addr(&pen)) == SS_GDIP_OK);
    CHECK(pen != 0u);
    uint64_t wide_pen;
    CHECK(create_pen(0xFF00FF00u, 2.0f, 2u, addr(&wide_pen)) == SS_GDIP_OK);
    CHECK(create_pen(0xFF00FF00u, 1.0f, 3u, addr(&forged)) == SS_GDIP_NOT_IMPLEMENTED);
    CHECK(create_pen(0xFF00FF00u, 1.0f, 2u, 0) == SS_GDIP_INVALID_PARAMETER);

    /* GdipDrawLineI: a horizontal line (0, 0)-(3, 0) and a diagonal (0, 2)-(2, 0), both ends included (Bresenham: (1, 1) between them). */
    CHECK(call6(ss_imp_GdipCreateBitmapFromScan0, 4, 3, 0, SS_GDIP_PXF_32ARGB, 0, addr(&pen_img)) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipGetImageGraphics, pen_img, addr(&g_pen), 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipGraphicsClear, g_pen, 0xFF000000u, 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipDrawLineI, g_pen, pen, 0, 0, 3, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipDrawLineI, g_pen, pen, 0, 2, 2, 0) == SS_GDIP_OK);

    /* GdipDrawRectangleI (0, 0, 3, 2): the rows y 0 and y 2 over x 0..3, and the columns x 0 and x 3 at y 1. (2, 1) stays black. */
    CHECK(call6(ss_imp_GdipDrawRectangleI, g_pen, pen, 0, 0, 3, 2) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipBitmapLockBits, pen_img, 0, 0, SS_GDIP_PXF_32ARGB, addr(data), 0) == SS_GDIP_OK);
    bits = scan0_of(data);
    check_bytes(pixel_bytes(bits, 4, 0, 0), 0x00, 0xFF, 0x00, 0xFF);
    check_bytes(pixel_bytes(bits, 4, 3, 0), 0x00, 0xFF, 0x00, 0xFF);
    check_bytes(pixel_bytes(bits, 4, 1, 1), 0x00, 0xFF, 0x00, 0xFF);
    check_bytes(pixel_bytes(bits, 4, 0, 1), 0x00, 0xFF, 0x00, 0xFF);
    check_bytes(pixel_bytes(bits, 4, 3, 1), 0x00, 0xFF, 0x00, 0xFF);
    check_bytes(pixel_bytes(bits, 4, 2, 1), 0x00, 0x00, 0x00, 0xFF);
    check_bytes(pixel_bytes(bits, 4, 0, 2), 0x00, 0xFF, 0x00, 0xFF);
    check_bytes(pixel_bytes(bits, 4, 3, 2), 0x00, 0xFF, 0x00, 0xFF);
    CHECK(call6(ss_imp_GdipBitmapUnlockBits, pen_img, addr(data), 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipDrawRectangleI, g_pen, pen, 0, 0, (uint32_t)-1, 1) == SS_GDIP_INVALID_PARAMETER);
    CHECK(call6(ss_imp_GdipDrawLineI, g_pen, 0, 0, 0, 1, 1) == SS_GDIP_INVALID_PARAMETER);
    /* A diagonal line longer than SS_R_LINE_MAX is not drawn (NotImplemented) and is not walked: the ends are int32 extremes, about 4e9 steps. */
    CHECK(call6(ss_imp_GdipDrawLineI, g_pen, pen, (uint32_t)-2000000000, (uint32_t)-2000000000, 2000000000u, 2000000000u) == SS_GDIP_NOT_IMPLEMENTED);
    CHECK(call6(ss_imp_GdipGraphicsClear, g_pen, 0xFF000000u, 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipDrawLineI, g_pen, wide_pen, 0, 0, 3, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipBitmapLockBits, pen_img, 0, 0, SS_GDIP_PXF_32ARGB, addr(data), 0) == SS_GDIP_OK);
    bits = scan0_of(data);
    check_bytes(pixel_bytes(bits, 4, 2, 0), 0, 255, 0, 255);
    check_bytes(pixel_bytes(bits, 4, 2, 1), 0, 255, 0, 255);
    check_bytes(pixel_bytes(bits, 4, 2, 2), 0, 0, 0, 255);
    CHECK(call6(ss_imp_GdipBitmapUnlockBits, pen_img, addr(data), 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipDeletePen, wide_pen, 0, 0, 0, 0, 0) == SS_GDIP_OK);

    /* The REAL forms on a black 4 x 4 bitmap: a coordinate is rounded to the nearest pixel (halves away from 0). GdipDrawLine (0, 0)-(3, 0) in green;
     * GdipDrawRectangle (0.4, 1.0, 2.6, 1.0) is the rows y 1 and y 2 over x 0..3; GdipFillRectangle (2.5, 0.0, 1.0, 1.0) fills (3, 0) in blue only.
     * Row 3 stays black. A REAL outside the 32-bit range is NotImplemented; a negative width is an InvalidParameter. */
    CHECK(call6(ss_imp_GdipCreateBitmapFromScan0, 4, 4, 0, SS_GDIP_PXF_32ARGB, 0, addr(&real_img)) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipGetImageGraphics, real_img, addr(&g_real), 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipGraphicsClear, g_real, 0xFF000000u, 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call_reals(ss_imp_GdipDrawLine, g_real, pen, 0.0f, 0.0f, 3.0f, 0.0f) == SS_GDIP_OK);
    CHECK(call_reals(ss_imp_GdipDrawRectangle, g_real, pen, 0.4f, 1.0f, 2.6f, 1.0f) == SS_GDIP_OK);
    CHECK(call_reals(ss_imp_GdipFillRectangle, g_real, brush_blue, 2.5f, 0.0f, 1.0f, 1.0f) == SS_GDIP_OK);
    CHECK(call_reals(ss_imp_GdipDrawLine, g_real, pen, 1.0e10f, 0.0f, 0.0f, 0.0f) == SS_GDIP_NOT_IMPLEMENTED);
    CHECK(call_reals(ss_imp_GdipFillRectangle, g_real, brush_blue, 0.0f, 0.0f, -1.0f, 1.0f) == SS_GDIP_INVALID_PARAMETER);
    CHECK(call_reals(ss_imp_GdipDrawRectangle, 0, pen, 0.0f, 0.0f, 1.0f, 1.0f) == SS_GDIP_INVALID_PARAMETER);
    CHECK(call6(ss_imp_GdipBitmapLockBits, real_img, 0, 0, SS_GDIP_PXF_32ARGB, addr(data), 0) == SS_GDIP_OK);
    bits = scan0_of(data);
    check_bytes(pixel_bytes(bits, 4, 0, 0), 0x00, 0xFF, 0x00, 0xFF);
    check_bytes(pixel_bytes(bits, 4, 2, 0), 0x00, 0xFF, 0x00, 0xFF);
    check_bytes(pixel_bytes(bits, 4, 3, 0), 0x33, 0x22, 0x11, 0xFF);
    check_bytes(pixel_bytes(bits, 4, 0, 1), 0x00, 0xFF, 0x00, 0xFF);
    check_bytes(pixel_bytes(bits, 4, 3, 1), 0x00, 0xFF, 0x00, 0xFF);
    check_bytes(pixel_bytes(bits, 4, 1, 2), 0x00, 0xFF, 0x00, 0xFF);
    check_bytes(pixel_bytes(bits, 4, 2, 3), 0x00, 0x00, 0x00, 0xFF);
    CHECK(call6(ss_imp_GdipBitmapUnlockBits, real_img, addr(data), 0, 0, 0, 0) == SS_GDIP_OK);

    /* The ellipse in the box (0, 0)-(4, 4) of a 4 x 4 bitmap: the circle of radius 2. GdipFillEllipse fills the pixel centres inside it (red): the corners
     * stay black, (1, 0) and (2, 2) are red. GdipDrawEllipse (green) is the pixels that the curve crosses in a row or a column: the 12 border pixels; the
     * 2 x 2 centre stays black. A box of zero height is NotImplemented, a negative width an InvalidParameter, and a zero-area fill is OK with no pixel. */
    CHECK(call6(ss_imp_GdipCreateBitmapFromScan0, 4, 4, 0, SS_GDIP_PXF_32ARGB, 0, addr(&ell_img)) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipGetImageGraphics, ell_img, addr(&g_ell), 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipGraphicsClear, g_ell, 0xFF000000u, 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call_reals(ss_imp_GdipFillEllipse, g_ell, brush_red, 0.0f, 0.0f, 4.0f, 4.0f) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipBitmapLockBits, ell_img, 0, 0, SS_GDIP_PXF_32ARGB, addr(data), 0) == SS_GDIP_OK);
    bits = scan0_of(data);
    check_bytes(pixel_bytes(bits, 4, 0, 0), 0x00, 0x00, 0x00, 0xFF);
    check_bytes(pixel_bytes(bits, 4, 3, 3), 0x00, 0x00, 0x00, 0xFF);
    check_bytes(pixel_bytes(bits, 4, 1, 0), 0x00, 0x00, 0xFF, 0xFF);
    check_bytes(pixel_bytes(bits, 4, 2, 2), 0x00, 0x00, 0xFF, 0xFF);
    CHECK(call6(ss_imp_GdipBitmapUnlockBits, ell_img, addr(data), 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipGraphicsClear, g_ell, 0xFF000000u, 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call_reals(ss_imp_GdipDrawEllipse, g_ell, pen, 0.0f, 0.0f, 4.0f, 4.0f) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipBitmapLockBits, ell_img, 0, 0, SS_GDIP_PXF_32ARGB, addr(data), 0) == SS_GDIP_OK);
    bits = scan0_of(data);
    check_bytes(pixel_bytes(bits, 4, 0, 0), 0x00, 0xFF, 0x00, 0xFF);
    check_bytes(pixel_bytes(bits, 4, 3, 0), 0x00, 0xFF, 0x00, 0xFF);
    check_bytes(pixel_bytes(bits, 4, 1, 0), 0x00, 0xFF, 0x00, 0xFF);
    check_bytes(pixel_bytes(bits, 4, 0, 2), 0x00, 0xFF, 0x00, 0xFF);
    check_bytes(pixel_bytes(bits, 4, 3, 2), 0x00, 0xFF, 0x00, 0xFF);
    check_bytes(pixel_bytes(bits, 4, 1, 3), 0x00, 0xFF, 0x00, 0xFF);
    check_bytes(pixel_bytes(bits, 4, 1, 1), 0x00, 0x00, 0x00, 0xFF);
    check_bytes(pixel_bytes(bits, 4, 2, 2), 0x00, 0x00, 0x00, 0xFF);
    CHECK(call6(ss_imp_GdipBitmapUnlockBits, ell_img, addr(data), 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call_reals(ss_imp_GdipDrawEllipse, g_ell, pen, 0.0f, 0.0f, 4.0f, 0.0f) == SS_GDIP_NOT_IMPLEMENTED);
    CHECK(call_reals(ss_imp_GdipFillEllipse, g_ell, brush_red, 0.0f, 0.0f, 4.0f, -1.0f) == SS_GDIP_INVALID_PARAMETER);
    CHECK(call_reals(ss_imp_GdipFillEllipse, g_ell, brush_red, 0.0f, 0.0f, 0.0f, 4.0f) == SS_GDIP_OK);
    CHECK(call_reals(ss_imp_GdipDrawEllipse, 0, pen, 0.0f, 0.0f, 4.0f, 4.0f) == SS_GDIP_INVALID_PARAMETER);
    CHECK(call6(ss_imp_GdipDeleteGraphics, g_ell, 0, 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipDisposeImage, ell_img, 0, 0, 0, 0, 0) == SS_GDIP_OK);

    /* GdipDrawImage and GdipDrawImageI copy a 2 x 1 ARGB buffer of the caller at its own size, source-over: the red pixel (alpha 0x80) over a transparent
     * pixel keeps alpha 0x80 (the blend of the ARGB check above), and the opaque pixel is copied. Drawn at (1, 0) on a transparent 4 x 2 bitmap: (1, 0) and
     * (2, 0) are the two pixels. GdipDrawImageI at (0, 1) and at (3, 1): the second pixel runs past the edge and is cut. A bitmap cannot be drawn onto
     * itself (NotImplemented); a NULL graphics, a NULL or a disposed image is an InvalidParameter. */
    CHECK(call6(ss_imp_GdipCreateBitmapFromScan0, 4, 2, 0, SS_GDIP_PXF_32ARGB, 0, addr(&dst_img)) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipGetImageGraphics, dst_img, addr(&g_dst), 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipCreateBitmapFromScan0, 2, 1, 8, SS_GDIP_PXF_32ARGB, addr(over), addr(&over_img)) == SS_GDIP_OK);
    CHECK(call_reals(ss_imp_GdipDrawImage, g_dst, over_img, 1.0f, 0.0f, 0.0f, 0.0f) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipDrawImageI, g_dst, over_img, 0, 1, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipDrawImageI, g_dst, over_img, 3, 1, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipBitmapLockBits, dst_img, 0, 0, SS_GDIP_PXF_32ARGB, addr(data), 0) == SS_GDIP_OK);
    bits = scan0_of(data);
    check_bytes(pixel_bytes(bits, 4, 0, 0), 0x00, 0x00, 0x00, 0x00);
    check_bytes(pixel_bytes(bits, 4, 1, 0), 0x00, 0x00, 0xFF, 0x80);
    check_bytes(pixel_bytes(bits, 4, 2, 0), 0x11, 0x22, 0x33, 0xFF);
    check_bytes(pixel_bytes(bits, 4, 0, 1), 0x00, 0x00, 0xFF, 0x80);
    check_bytes(pixel_bytes(bits, 4, 1, 1), 0x11, 0x22, 0x33, 0xFF);
    check_bytes(pixel_bytes(bits, 4, 3, 1), 0x00, 0x00, 0xFF, 0x80);
    CHECK(call6(ss_imp_GdipBitmapUnlockBits, dst_img, addr(data), 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipDrawImageI, g_dst, dst_img, 0, 0, 0, 0) == SS_GDIP_NOT_IMPLEMENTED);
    CHECK(call6(ss_imp_GdipDrawImageI, 0, over_img, 0, 0, 0, 0) == SS_GDIP_INVALID_PARAMETER);
    CHECK(call6(ss_imp_GdipDrawImageI, g_dst, addr(&forged), 0, 0, 0, 0) == SS_GDIP_INVALID_PARAMETER);
    CHECK(call6(ss_imp_GdipDisposeImage, over_img, 0, 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call_reals(ss_imp_GdipDrawImage, g_dst, over_img, 0.0f, 0.0f, 0.0f, 0.0f) == SS_GDIP_INVALID_PARAMETER);
    CHECK(call6(ss_imp_GdipDeleteGraphics, g_dst, 0, 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipDisposeImage, dst_img, 0, 0, 0, 0, 0) == SS_GDIP_OK);

    /* GdipSetClipRect on a 4 x 4 black bitmap. Replace makes the clip [1, 3) x [1, 3): a fill of the whole bitmap is cut to (1, 1), (2, 1), (1, 2) and
     * (2, 2). GdipGraphicsClear ignores the clip and fills the whole bitmap (0x112233). Intersect (mode 1) with [2, 12) x [0, 10) leaves [2, 3) x [1, 3):
     * a fill of the whole bitmap in red sets (2, 1) and (2, 2) only. A line in row 0 is cut away by the clip. An empty intersection draws nothing. Mode 2
     * (Union) is NotImplemented; a mode above 5, a negative width, and a NULL graphics are InvalidParameter. */
    CHECK(call6(ss_imp_GdipCreateBitmapFromScan0, 4, 4, 0, SS_GDIP_PXF_32ARGB, 0, addr(&clip_img)) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipGetImageGraphics, clip_img, addr(&g_clip), 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipGraphicsClear, g_clip, 0xFF000000u, 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(set_clip(g_clip, 1.0f, 1.0f, 2.0f, 2.0f, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipFillRectangleI, g_clip, brush_red, 0, 0, 4, 4) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipBitmapLockBits, clip_img, 0, 0, SS_GDIP_PXF_32ARGB, addr(data), 0) == SS_GDIP_OK);
    bits = scan0_of(data);
    check_bytes(pixel_bytes(bits, 4, 1, 1), 0x00, 0x00, 0xFF, 0xFF);
    check_bytes(pixel_bytes(bits, 4, 2, 2), 0x00, 0x00, 0xFF, 0xFF);
    check_bytes(pixel_bytes(bits, 4, 0, 0), 0x00, 0x00, 0x00, 0xFF);
    check_bytes(pixel_bytes(bits, 4, 3, 1), 0x00, 0x00, 0x00, 0xFF);
    CHECK(call6(ss_imp_GdipBitmapUnlockBits, clip_img, addr(data), 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipGraphicsClear, g_clip, 0xFF112233u, 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipFillRectangleI, g_clip, brush_black, 0, 0, 4, 4) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipBitmapLockBits, clip_img, 0, 0, SS_GDIP_PXF_32ARGB, addr(data), 0) == SS_GDIP_OK);
    bits = scan0_of(data);
    check_bytes(pixel_bytes(bits, 4, 1, 1), 0x00, 0x00, 0x00, 0xFF);
    check_bytes(pixel_bytes(bits, 4, 0, 0), 0x33, 0x22, 0x11, 0xFF);
    check_bytes(pixel_bytes(bits, 4, 3, 3), 0x33, 0x22, 0x11, 0xFF);
    CHECK(call6(ss_imp_GdipBitmapUnlockBits, clip_img, addr(data), 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(set_clip(g_clip, 2.0f, 0.0f, 10.0f, 10.0f, 1) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipFillRectangleI, g_clip, brush_red, 0, 0, 4, 4) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipDrawLineI, g_clip, pen, 0, 0, 3, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipBitmapLockBits, clip_img, 0, 0, SS_GDIP_PXF_32ARGB, addr(data), 0) == SS_GDIP_OK);
    bits = scan0_of(data);
    check_bytes(pixel_bytes(bits, 4, 2, 1), 0x00, 0x00, 0xFF, 0xFF);
    check_bytes(pixel_bytes(bits, 4, 2, 2), 0x00, 0x00, 0xFF, 0xFF);
    check_bytes(pixel_bytes(bits, 4, 1, 1), 0x00, 0x00, 0x00, 0xFF);
    check_bytes(pixel_bytes(bits, 4, 3, 1), 0x33, 0x22, 0x11, 0xFF);
    check_bytes(pixel_bytes(bits, 4, 2, 0), 0x33, 0x22, 0x11, 0xFF);
    CHECK(call6(ss_imp_GdipBitmapUnlockBits, clip_img, addr(data), 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(set_clip(g_clip, 0.0f, 0.0f, 1.0f, 1.0f, 1) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipFillRectangleI, g_clip, brush_blue, 0, 0, 4, 4) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipBitmapLockBits, clip_img, 0, 0, SS_GDIP_PXF_32ARGB, addr(data), 0) == SS_GDIP_OK);
    check_bytes(pixel_bytes(scan0_of(data), 4, 0, 0), 0x33, 0x22, 0x11, 0xFF);
    CHECK(call6(ss_imp_GdipBitmapUnlockBits, clip_img, addr(data), 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(set_clip(g_clip, 0.0f, 0.0f, 1.0f, 1.0f, 2) == SS_GDIP_NOT_IMPLEMENTED);
    CHECK(set_clip(g_clip, 0.0f, 0.0f, 1.0f, 1.0f, 6) == SS_GDIP_INVALID_PARAMETER);
    CHECK(set_clip(g_clip, 0.0f, 0.0f, -1.0f, 1.0f, 0) == SS_GDIP_INVALID_PARAMETER);
    CHECK(set_clip(0, 0.0f, 0.0f, 1.0f, 1.0f, 0) == SS_GDIP_INVALID_PARAMETER);
    CHECK(call6(ss_imp_GdipGraphicsClear, g_clip, 0xFF000000u, 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipDeleteGraphics, g_clip, 0, 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipDisposeImage, clip_img, 0, 0, 0, 0, 0) == SS_GDIP_OK);

    /* Paths: the two squares of add_squares, filled and outlined on an 8 x 6 ARGB bitmap cleared to opaque black. FillModeAlternate (0) leaves the inner
     * square unfilled (an even crossing count); FillModeWinding (1) fills it, because both squares wind the same way. A fill mode other than 0 or 1, a
     * NULL out and a handle that is not a live path are an InvalidParameter; the out handle is not written by a refused CreatePath. */
    CHECK(call6(ss_imp_GdipCreatePath, 2, addr(&path), 0, 0, 0, 0) == SS_GDIP_INVALID_PARAMETER);
    CHECK(path == 0u);
    CHECK(call6(ss_imp_GdipCreatePath, 0, 0, 0, 0, 0, 0) == SS_GDIP_INVALID_PARAMETER);
    CHECK(call6(ss_imp_GdipCreatePath, 0, addr(&path), 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipCreatePath, 1, addr(&path_wind), 0, 0, 0, 0) == SS_GDIP_OK);
    add_squares(path);
    add_squares(path_wind);
    CHECK(add_line(0, 0, 0, 1, 1) == SS_GDIP_INVALID_PARAMETER);
    CHECK(add_line(addr(&forged), 0, 0, 1, 1) == SS_GDIP_INVALID_PARAMETER);
    CHECK(call6(ss_imp_GdipClosePathFigure, 0, 0, 0, 0, 0, 0) == SS_GDIP_INVALID_PARAMETER);
    CHECK(call6(ss_imp_GdipStartPathFigure, addr(&forged), 0, 0, 0, 0, 0) == SS_GDIP_INVALID_PARAMETER);
    CHECK(call6(ss_imp_GdipCreateBitmapFromScan0, 8, 6, 0, SS_GDIP_PXF_32ARGB, 0, addr(&path_img)) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipGetImageGraphics, path_img, addr(&g_path), 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipGraphicsClear, g_path, 0xFF000000u, 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipFillPath, g_path, brush_red, path, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipBitmapLockBits, path_img, 0, 0, SS_GDIP_PXF_32ARGB, addr(data), 0) == SS_GDIP_OK);
    bits = scan0_of(data);
    check_bytes(pixel_bytes(bits, 8, 0, 0), 0x00, 0x00, 0xFF, 0xFF);
    check_bytes(pixel_bytes(bits, 8, 3, 3), 0x00, 0x00, 0xFF, 0xFF);
    check_bytes(pixel_bytes(bits, 8, 1, 1), 0x00, 0x00, 0x00, 0xFF);
    check_bytes(pixel_bytes(bits, 8, 2, 2), 0x00, 0x00, 0x00, 0xFF);
    check_bytes(pixel_bytes(bits, 8, 4, 1), 0x00, 0x00, 0x00, 0xFF);
    CHECK(call6(ss_imp_GdipBitmapUnlockBits, path_img, addr(data), 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipGraphicsClear, g_path, 0xFF000000u, 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipFillPath, g_path, brush_red, path_wind, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipBitmapLockBits, path_img, 0, 0, SS_GDIP_PXF_32ARGB, addr(data), 0) == SS_GDIP_OK);
    bits = scan0_of(data);
    check_bytes(pixel_bytes(bits, 8, 1, 1), 0x00, 0x00, 0xFF, 0xFF);
    check_bytes(pixel_bytes(bits, 8, 2, 2), 0x00, 0x00, 0xFF, 0xFF);
    check_bytes(pixel_bytes(bits, 8, 4, 1), 0x00, 0x00, 0x00, 0xFF);
    CHECK(call6(ss_imp_GdipBitmapUnlockBits, path_img, addr(data), 0, 0, 0, 0) == SS_GDIP_OK);

    /* GdipDrawPath outlines the figures with the pen of width 1: the top side and the right side of the outer square, the left side of the inner one; the
     * inside (2, 2) is not drawn. A diagonal segment longer than SS_R_LINE_MAX is NotImplemented, and nothing of that path is drawn. */
    CHECK(create_pen(0xFF00FF00u, 1.0f, 2, addr(&pen_path)) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipGraphicsClear, g_path, 0xFF000000u, 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipDrawPath, g_path, pen_path, path, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipBitmapLockBits, path_img, 0, 0, SS_GDIP_PXF_32ARGB, addr(data), 0) == SS_GDIP_OK);
    bits = scan0_of(data);
    check_bytes(pixel_bytes(bits, 8, 2, 0), 0x00, 0xFF, 0x00, 0xFF);
    check_bytes(pixel_bytes(bits, 8, 4, 2), 0x00, 0xFF, 0x00, 0xFF);
    check_bytes(pixel_bytes(bits, 8, 1, 2), 0x00, 0xFF, 0x00, 0xFF);
    check_bytes(pixel_bytes(bits, 8, 2, 2), 0x00, 0x00, 0x00, 0xFF);
    CHECK(call6(ss_imp_GdipBitmapUnlockBits, path_img, addr(data), 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipCreatePath, 0, addr(&path_line), 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(add_line(path_line, 0, 0, 2000000, 2000000) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipGraphicsClear, g_path, 0xFF000000u, 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipDrawPath, g_path, pen_path, path_line, 0, 0, 0) == SS_GDIP_NOT_IMPLEMENTED);
    CHECK(call6(ss_imp_GdipBitmapLockBits, path_img, 0, 0, SS_GDIP_PXF_32ARGB, addr(data), 0) == SS_GDIP_OK);
    check_bytes(pixel_bytes(scan0_of(data), 8, 0, 0), 0x00, 0x00, 0x00, 0xFF);
    CHECK(call6(ss_imp_GdipBitmapUnlockBits, path_img, addr(data), 0, 0, 0, 0) == SS_GDIP_OK);

    /* The path and the graphics that are gone are an InvalidParameter; a NULL brush or pen is one too; the paths are deleted once each. */
    CHECK(call6(ss_imp_GdipFillPath, g_path, brush_red, addr(&forged), 0, 0, 0) == SS_GDIP_INVALID_PARAMETER);
    CHECK(call6(ss_imp_GdipFillPath, g_path, 0, path, 0, 0, 0) == SS_GDIP_INVALID_PARAMETER);
    CHECK(call6(ss_imp_GdipDrawPath, g_path, 0, path, 0, 0, 0) == SS_GDIP_INVALID_PARAMETER);
    CHECK(call6(ss_imp_GdipDeletePath, path, 0, 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipDeletePath, path, 0, 0, 0, 0, 0) == SS_GDIP_INVALID_PARAMETER);
    CHECK(call6(ss_imp_GdipFillPath, g_path, brush_red, path, 0, 0, 0) == SS_GDIP_INVALID_PARAMETER);
    CHECK(call6(ss_imp_GdipDeletePath, path_wind, 0, 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipDeletePath, path_line, 0, 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipDeletePen, pen_path, 0, 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipDeleteGraphics, g_path, 0, 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipDisposeImage, path_img, 0, 0, 0, 0, 0) == SS_GDIP_OK);

    CHECK(call6(ss_imp_GdipSetWorldTransform, g_real, 0, 0, 0, 0, 0) == SS_GDIP_INVALID_PARAMETER);
    CHECK(call6(ss_imp_GdipSetSmoothingMode, g_real, 1, 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipSetSmoothingMode, g_real, 2, 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipSetSmoothingMode, g_real, 5, 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipSetSmoothingMode, g_real, 4, 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipGraphicsClear, g_real, 0, 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call_reals(ss_imp_GdipFillEllipse, g_real, brush_red, 0, 0, 4, 4) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipBitmapLockBits, real_img, 0, 0, SS_GDIP_PXF_32ARGB, addr(data), 0) == SS_GDIP_OK);
    bits = scan0_of(data);
    CHECK(bits[3] > 0 && bits[3] < 255);
    check_bytes(pixel_bytes(bits, 4, 1, 1), 0, 0, 255, 255);
    CHECK(call6(ss_imp_GdipBitmapUnlockBits, real_img, addr(data), 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipSetSmoothingMode, g_real, 7, 0, 0, 0, 0) == SS_GDIP_INVALID_PARAMETER);
    CHECK(call6(ss_imp_GdipSetSmoothingMode, 0, 1, 0, 0, 0, 0) == SS_GDIP_INVALID_PARAMETER);
    CHECK(call6(ss_imp_GdipDeleteGraphics, g_real, 0, 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipDisposeImage, real_img, 0, 0, 0, 0, 0) == SS_GDIP_OK);

    /* A translucent graphics of a disposed image: GdipDisposeImage revokes the handle at once; the pixels stay until the graphics is deleted. */
    CHECK(call6(ss_imp_GdipCreateBitmapFromScan0, 2, 2, 0, SS_GDIP_PXF_32ARGB, 0, addr(&disp_img)) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipGetImageGraphics, disp_img, addr(&g_disp), 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipDisposeImage, disp_img, 0, 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipDisposeImage, disp_img, 0, 0, 0, 0, 0) == SS_GDIP_INVALID_PARAMETER);
    CHECK(call6(ss_imp_GdipGetImageGraphics, disp_img, addr(&forged), 0, 0, 0, 0) == SS_GDIP_INVALID_PARAMETER);
    CHECK(call6(ss_imp_GdipGraphicsClear, g_disp, 0xFF445566u, 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipDeleteGraphics, g_disp, 0, 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipDeleteGraphics, g_disp, 0, 0, 0, 0, 0) == SS_GDIP_INVALID_PARAMETER);

    /* Disposing and deleting: the graphics and the brushes and the pens are deleted; a NULL or a deleted object is an InvalidParameter. */
    CHECK(call6(ss_imp_GdipDeletePen, pen, 0, 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipDeletePen, pen, 0, 0, 0, 0, 0) == SS_GDIP_INVALID_PARAMETER);
    CHECK(call6(ss_imp_GdipDeleteGraphics, g_pen, 0, 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipDisposeImage, pen_img, 0, 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipDeleteGraphics, g_pargb, 0, 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipDisposeImage, pargb_img, 0, 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipDeleteGraphics, g_rgb, 0, 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipDisposeImage, rgb_img, 0, 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipDeleteGraphics, g_blend, 0, 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipDisposeImage, blend_img, 0, 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipDeleteBrush, brush_blue, 0, 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipDeleteBrush, brush_black, 0, 0, 0, 0, 0) == SS_GDIP_OK);
    gdip_text_transform_and_stream(brush_red);
    CHECK(call6(ss_imp_GdipDeleteBrush, brush_red, 0, 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipDeleteBrush, brush_half, 0, 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipDeleteBrush, brush_red, 0, 0, 0, 0, 0) == SS_GDIP_INVALID_PARAMETER);
    CHECK(call6(ss_imp_GdipDeleteGraphics, g_dc, 0, 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipDeleteGraphics, g_img, 0, 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipDisposeImage, img, 0, 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(call6(ss_imp_GdipDisposeImage, 0, 0, 0, 0, 0, 0) == SS_GDIP_INVALID_PARAMETER);
    live_before = ss_gdiplus_live_count();
    CHECK(live_before == 0u);

    /* GdiplusShutdown with the token of the startup; a token that is not the one given is an InvalidParameter. */
    CHECK(call6(ss_imp_GdiplusShutdown, token, 0, 0, 0, 0, 0) == SS_GDIP_OK);
    CHECK(ss_gdiplus_token_refs() == 0u);
    CHECK(call6(ss_imp_GdiplusShutdown, token, 0, 0, 0, 0, 0) == SS_GDIP_INVALID_PARAMETER);

    R[1] = mem_dc;
    R[2] = old_bmp;
    ss_imp_SelectObject();
    printf("ui_gfx_family: gdi+ ok\n");

    d2d_checks();
    printf("ui_gfx_family: d2d ok\n");
    free(font_bytes);
    return 0;
}
