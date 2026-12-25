/* Direct2D/DirectWrite guest COM objects backed by GDI surfaces and substitute fonts.
 * Rendering uses device pixels at 96 DPI; unimplemented features report E_NOTIMPL.
 * A host object's first eight bytes are the guest vtable pointer. Single guest thread. */
#include <math.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_gdi.h"
#include "ss_raster.h"
#include "ss_d2d.h"
#include "ss_xmm.h"

#define HR_OK            0x00000000u
#define HR_NOTIMPL       0x80004001u   /* E_NOTIMPL */
#define HR_NOINTERFACE   0x80004002u   /* E_NOINTERFACE */
#define HR_POINTER       0x80004003u   /* E_POINTER */
#define HR_INVALIDARG    0x80070057u   /* E_INVALIDARG */
#define HR_OUTOFMEMORY   0x8007000Eu   /* E_OUTOFMEMORY */

#define VT_MAX           67u           /* IDWriteTextLayout */
#define NAMES_OF(a)      (sizeof(a) / sizeof((a)[0]))

enum { K_FACTORY, K_RT, K_BRUSH, K_DWFACTORY, K_TEXTFORMAT, K_HWND_RT,
       K_BITMAP, K_PATH, K_SINK, K_COLLECTION, K_LAYOUT, K_FAMILY, K_LOCALIZED, K_COUNT };

typedef struct { uint16_t name[64], locale[64]; unsigned face, weight, style, stretch, align, paragraph, wrap; float size; } text_format;
typedef struct { int64_t x, y; } point;
typedef struct { point a, b; unsigned fill, stroke; } path_edge;

typedef struct d2d_obj {
    uint64_t vtbl;                                 /* the first 8 bytes: the vtable pointer (the guest's call [reg+disp] reads it) */
    uint32_t kind;
    uint32_t refs;
    uint64_t hdc;                                  /* render target: HDC or HWND, according to kind */
    int64_t left, top, width, height;              /* render target: the sub-rectangle of BindDC, in the DC */
    int bound, drawing;                            /* render target: BindDC has run; BeginDraw is open */
    float color[4];                                /* brush: r, g, b, a (D2D1_COLOR_F) */
    float opacity;
    struct d2d_obj *owner;                         /* factory for resources, path for geometry sinks */
    uint32_t error;
    uint8_t *pixels;
    uint32_t pixel_format, alpha_mode;
    text_format *format;
    uint16_t *text;
    uint32_t text_len;
    unsigned face;
    float max_w, max_h;
    path_edge *edges;
    uint32_t edge_count, edge_cap, figures, segments, winding;
    int path_state, figure, filled;
    point first, last;
} d2d_obj;

static const uint8_t IID_IUnknown_[16] = { 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xC0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46 };   /* {00000000-0000-0000-C000-000000000046} */

static const char *const names_factory[] = {
    "IUnknown::QueryInterface", "IUnknown::AddRef", "IUnknown::Release", "ID2D1Factory::ReloadSystemMetrics",
    "ID2D1Factory::GetDesktopDpi", "ID2D1Factory::CreateRectangleGeometry", "ID2D1Factory::CreateRoundedRectangleGeometry",
    "ID2D1Factory::CreateEllipseGeometry", "ID2D1Factory::CreateGeometryGroup", "ID2D1Factory::CreateTransformedGeometry",
    "ID2D1Factory::CreatePathGeometry", "ID2D1Factory::CreateStrokeStyle", "ID2D1Factory::CreateDrawingStateBlock",
    "ID2D1Factory::CreateWicBitmapRenderTarget", "ID2D1Factory::CreateHwndRenderTarget",
    "ID2D1Factory::CreateDxgiSurfaceRenderTarget", "ID2D1Factory::CreateDCRenderTarget"
};

static const char *const names_rt[] = {
    "IUnknown::QueryInterface", "IUnknown::AddRef", "IUnknown::Release", "ID2D1Resource::GetFactory",
    "ID2D1RenderTarget::CreateBitmap", "ID2D1RenderTarget::CreateBitmapFromWicBitmap", "ID2D1RenderTarget::CreateSharedBitmap",
    "ID2D1RenderTarget::CreateBitmapBrush", "ID2D1RenderTarget::CreateSolidColorBrush", "ID2D1RenderTarget::CreateGradientStopCollection",
    "ID2D1RenderTarget::CreateLinearGradientBrush", "ID2D1RenderTarget::CreateRadialGradientBrush",
    "ID2D1RenderTarget::CreateCompatibleRenderTarget", "ID2D1RenderTarget::CreateLayer", "ID2D1RenderTarget::CreateMesh",
    "ID2D1RenderTarget::DrawLine", "ID2D1RenderTarget::DrawRectangle", "ID2D1RenderTarget::FillRectangle",
    "ID2D1RenderTarget::DrawRoundedRectangle", "ID2D1RenderTarget::FillRoundedRectangle", "ID2D1RenderTarget::DrawEllipse",
    "ID2D1RenderTarget::FillEllipse", "ID2D1RenderTarget::DrawGeometry", "ID2D1RenderTarget::FillGeometry",
    "ID2D1RenderTarget::FillMesh", "ID2D1RenderTarget::FillOpacityMask", "ID2D1RenderTarget::DrawBitmap",
    "ID2D1RenderTarget::DrawText", "ID2D1RenderTarget::DrawTextLayout", "ID2D1RenderTarget::DrawGlyphRun",
    "ID2D1RenderTarget::SetTransform", "ID2D1RenderTarget::GetTransform", "ID2D1RenderTarget::SetAntialiasMode",
    "ID2D1RenderTarget::GetAntialiasMode", "ID2D1RenderTarget::SetTextAntialiasMode", "ID2D1RenderTarget::GetTextAntialiasMode",
    "ID2D1RenderTarget::SetTextRenderingParams", "ID2D1RenderTarget::GetTextRenderingParams", "ID2D1RenderTarget::SetTags",
    "ID2D1RenderTarget::GetTags", "ID2D1RenderTarget::PushLayer", "ID2D1RenderTarget::PopLayer", "ID2D1RenderTarget::Flush",
    "ID2D1RenderTarget::SaveDrawingState", "ID2D1RenderTarget::RestoreDrawingState", "ID2D1RenderTarget::PushAxisAlignedClip",
    "ID2D1RenderTarget::PopAxisAlignedClip", "ID2D1RenderTarget::Clear", "ID2D1RenderTarget::BeginDraw",
    "ID2D1RenderTarget::EndDraw", "ID2D1RenderTarget::GetPixelFormat", "ID2D1RenderTarget::SetDpi", "ID2D1RenderTarget::GetDpi",
    "ID2D1RenderTarget::GetSize", "ID2D1RenderTarget::GetPixelSize", "ID2D1RenderTarget::GetMaximumBitmapSize",
    "ID2D1RenderTarget::IsSupported", "ID2D1DCRenderTarget::BindDC"
};

static const char *const names_brush[] = {
    "IUnknown::QueryInterface", "IUnknown::AddRef", "IUnknown::Release", "ID2D1Resource::GetFactory",
    "ID2D1Brush::SetOpacity", "ID2D1Brush::SetTransform", "ID2D1Brush::GetOpacity", "ID2D1Brush::GetTransform",
    "ID2D1SolidColorBrush::SetColor", "ID2D1SolidColorBrush::GetColor"
};

static const char *const names_dwfactory[] = {
    "IUnknown::QueryInterface", "IUnknown::AddRef", "IUnknown::Release", "IDWriteFactory::GetSystemFontCollection",
    "IDWriteFactory::CreateCustomFontCollection", "IDWriteFactory::RegisterFontCollectionLoader",
    "IDWriteFactory::UnregisterFontCollectionLoader", "IDWriteFactory::CreateFontFileReference",
    "IDWriteFactory::CreateCustomFontFileReference", "IDWriteFactory::CreateFontFace", "IDWriteFactory::CreateRenderingParams",
    "IDWriteFactory::CreateMonitorRenderingParams", "IDWriteFactory::CreateCustomRenderingParams",
    "IDWriteFactory::RegisterFontFileLoader", "IDWriteFactory::UnregisterFontFileLoader", "IDWriteFactory::CreateTextFormat",
    "IDWriteFactory::CreateTypography", "IDWriteFactory::GetGdiInterop", "IDWriteFactory::CreateTextLayout",
    "IDWriteFactory::CreateGdiCompatibleTextLayout", "IDWriteFactory::CreateEllipsisTextLayout",
    "IDWriteFactory::CreateTextAnalyzer", "IDWriteFactory::CreateNumberSubstitution", "IDWriteFactory::CreateGlyphRunAnalysis"
};

static const char *const names_textformat[] = {
    "IUnknown::QueryInterface", "IUnknown::AddRef", "IUnknown::Release", "IDWriteTextFormat::SetTextAlignment",
    "IDWriteTextFormat::SetParagraphAlignment", "IDWriteTextFormat::SetWordWrapping", "IDWriteTextFormat::SetReadingDirection",
    "IDWriteTextFormat::SetFlowDirection", "IDWriteTextFormat::SetIncrementalTabStop", "IDWriteTextFormat::SetTrimming",
    "IDWriteTextFormat::SetLineSpacing", "IDWriteTextFormat::GetTextAlignment", "IDWriteTextFormat::GetParagraphAlignment",
    "IDWriteTextFormat::GetWordWrapping", "IDWriteTextFormat::GetReadingDirection", "IDWriteTextFormat::GetFlowDirection",
    "IDWriteTextFormat::GetIncrementalTabStop", "IDWriteTextFormat::GetTrimming", "IDWriteTextFormat::GetLineSpacing",
    "IDWriteTextFormat::GetFontCollection", "IDWriteTextFormat::GetFontFamilyNameLength", "IDWriteTextFormat::GetFontFamilyName",
    "IDWriteTextFormat::GetFontWeight", "IDWriteTextFormat::GetFontStyle", "IDWriteTextFormat::GetFontStretch",
    "IDWriteTextFormat::GetFontSize", "IDWriteTextFormat::GetLocaleNameLength", "IDWriteTextFormat::GetLocaleName"
};

static const char *const names_bitmap[] = {
    "QueryInterface", "AddRef", "Release", "GetFactory", "GetSize", "GetPixelSize", "GetPixelFormat", "GetDpi",
    "CopyFromBitmap", "CopyFromRenderTarget", "CopyFromMemory"
};
static const char *const names_path[] = {
    "QueryInterface", "AddRef", "Release", "GetFactory", "GetBounds", "GetWidenedBounds", "StrokeContainsPoint",
    "FillContainsPoint", "CompareWithGeometry", "Simplify", "Tessellate", "CombineWithGeometry", "Outline", "ComputeArea",
    "ComputeLength", "ComputePointAtLength", "Widen", "Open", "Stream", "GetSegmentCount", "GetFigureCount"
};
static const char *const names_sink[] = {
    "QueryInterface", "AddRef", "Release", "SetFillMode", "SetSegmentFlags", "BeginFigure", "AddLines", "AddBeziers",
    "EndFigure", "Close", "AddLine", "AddBezier", "AddQuadraticBezier", "AddQuadraticBeziers", "AddArc"
};
static const char *const names_collection[] = {
    "QueryInterface", "AddRef", "Release", "GetFontFamilyCount", "GetFontFamily", "FindFamilyName", "GetFontFromFontFace"
};
static const char *const names_family[] = {
    "QueryInterface", "AddRef", "Release", "GetFontCollection", "GetFontCount", "GetFont", "GetFamilyNames",
    "GetFirstMatchingFont", "GetMatchingFonts"
};
static const char *const names_localized[] = {
    "QueryInterface", "AddRef", "Release", "GetCount", "FindLocaleName", "GetLocaleNameLength", "GetLocaleName", "GetStringLength", "GetString"
};
static const char *const names_layout[] = {
    "SetMaxWidth", "SetMaxHeight", "SetFontCollection", "SetFontFamilyName", "SetFontWeight", "SetFontStyle", "SetFontStretch",
    "SetFontSize", "SetUnderline", "SetStrikethrough", "SetDrawingEffect", "SetInlineObject", "SetTypography", "SetLocaleName",
    "GetMaxWidth", "GetMaxHeight", "GetFontCollection", "GetFontFamilyNameLength", "GetFontFamilyName", "GetFontWeight",
    "GetFontStyle", "GetFontStretch", "GetFontSize", "GetUnderline", "GetStrikethrough", "GetDrawingEffect", "GetInlineObject",
    "GetTypography", "GetLocaleNameLength", "GetLocaleName", "Draw", "GetLineMetrics", "GetMetrics", "GetOverhangMetrics",
    "GetClusterMetrics", "DetermineMinWidth", "HitTestPoint", "HitTestTextPosition", "HitTestTextRange"
};
static const char *const names_hwnd[] = {"CheckWindowState", "Resize", "GetHwnd"};

static const char *const *const names[K_COUNT] = {
    names_factory, names_rt, names_brush, names_dwfactory, names_textformat, names_rt,
    names_bitmap, names_path, names_sink, names_collection, names_textformat, names_family, names_localized
};
static const unsigned count[K_COUNT] = {
    NAMES_OF(names_factory), NAMES_OF(names_rt), NAMES_OF(names_brush), NAMES_OF(names_dwfactory), NAMES_OF(names_textformat),
    57 + NAMES_OF(names_hwnd), NAMES_OF(names_bitmap), NAMES_OF(names_path), NAMES_OF(names_sink), NAMES_OF(names_collection),
    NAMES_OF(names_textformat) + NAMES_OF(names_layout), NAMES_OF(names_family), NAMES_OF(names_localized)
};
_Static_assert(NAMES_OF(names_textformat) + NAMES_OF(names_layout) <= VT_MAX, "layout vtable size");

static uint64_t vtab[K_COUNT][VT_MAX];
static int vt_ready;
static d2d_obj **objs;                             /* the live stand-ins: a pointer that the guest passes is looked up here before it is used */
static uint64_t objs_n, objs_cap;

static void vt_init(void)
{
    unsigned k, i, base = 0;

    if (vt_ready) return;
    for (k = 0; k < K_COUNT; k++) {
        for (i = 0; i < count[k]; i++) vtab[k][i] = SS_D2D_SLOT_BASE + SS_D2D_SLOT_STEP * (uint64_t)(base + i);
        base += count[k];
    }
    vt_ready = 1;
}

static uint32_t status(uint32_t hr)
{
    R[0] = hr;
    return hr;
}

static uint32_t unsupported(const char *api)
{
    ss_warn(api, HR_NOTIMPL);
    return status(HR_NOTIMPL);
}

static d2d_obj *find_obj(uint64_t va, unsigned kind)
{
    uint64_t i;

    for (i = 0; i < objs_n; i++)
        if ((uint64_t)(uintptr_t)objs[i] == va && objs[i]->kind == kind) return objs[i];
    return NULL;
}

static d2d_obj *obj_new(unsigned kind)
{
    d2d_obj *o, **grown;

    if (objs_n == objs_cap) {
        uint64_t cap = objs_cap ? objs_cap * 2u : 32u;

        grown = realloc(objs, (size_t)cap * sizeof *objs);
        if (!grown) return NULL;
        objs = grown;
        objs_cap = cap;
    }
    o = calloc(1, sizeof *o);
    if (!o) return NULL;
    vt_init();
    o->vtbl = (uint64_t)(uintptr_t)vtab[kind];
    o->kind = kind;
    o->refs = 1;
    objs[objs_n++] = o;
    return o;
}

static void obj_free(d2d_obj *o)
{
    uint64_t i;

    for (i = 0; i < objs_n; i++)
        if (objs[i] == o) {
            objs[i] = objs[--objs_n];
            break;
        }
    if (o->owner && --o->owner->refs == 0) obj_free(o->owner);
    free(o->pixels);
    free(o->format);
    free(o->text);
    free(o->edges);
    free(o);
}

static uint64_t obj_addr(const d2d_obj *o) { return (uint64_t)(uintptr_t)o; }

static d2d_obj *create(unsigned kind, d2d_obj *owner, uint64_t out)
{
    d2d_obj *o;
    if (!out) { status(HR_INVALIDARG); return NULL; }
    ss_st(out, 8, 0);
    o = obj_new(kind);
    if (!o) { status(HR_OUTOFMEMORY); return NULL; }
    if (owner) { owner->refs++; o->owner = owner; }
    return o;
}

static void publish(d2d_obj *o, uint64_t out) { ss_st(out, 8, obj_addr(o)); status(HR_OK); }

/* ARGB (0xAARRGGBB) to COLORREF (0x00BBGGRR) */
static uint32_t colorref_of(uint32_t argb)
{
    return ((argb >> 16) & 0xFFu) | (argb & 0xFF00u) | ((argb & 0xFFu) << 16);
}

/* one channel of a translucent blend over the DC pixel: src with alpha a over dst, rounded (the source-over rule of ss_gdiplus.c) */
static uint32_t mix(uint32_t src, uint32_t dst, uint32_t a)
{
    return (src * a + dst * (255u - a) + 127u) / 255u;
}

static uint32_t mix_cref(uint32_t dst, uint32_t src, uint32_t a)
{
    return mix(src & 0xFFu, dst & 0xFFu, a) | (mix((src >> 8) & 0xFFu, (dst >> 8) & 0xFFu, a) << 8)
        | (mix((src >> 16) & 0xFFu, (dst >> 16) & 0xFFu, a) << 16);
}

/* a colour channel (0.0 .. 1.0) to 8 bits, rounded and clamped; a NaN is 0 */
static uint32_t channel_of(float f)
{
    double v = (double)f * 255.0 + 0.5;

    if (!(v >= 0.0)) return 0u;
    if (v > 255.0) return 255u;
    return (uint32_t)v;
}

/* the colour of a D2D1_COLOR_F as ARGB: r, g, b, a in that order of the floats */
static uint32_t argb_of(const float c[4])
{
    return (channel_of(c[3]) << 24) | (channel_of(c[0]) << 16) | (channel_of(c[1]) << 8) | channel_of(c[2]);
}

/* the 4 FLOATs of a D2D1_COLOR_F (or D2D1_RECT_F) at guest address va, as they lie in memory */
static void read_floats(uint64_t va, float *out, unsigned n)
{
    unsigned k;

    for (k = 0; k < n; k++) {
        uint32_t bits = (uint32_t)ss_ld(va + 4u * k, 4);

        memcpy(&out[k], &bits, sizeof bits);
    }
}

/* a REAL rounded to the nearest pixel (halves away from 0). 0 when it is NaN or outside the 32-bit range: the call is not modelled. */
static int real_pixel(float f, int64_t *out)
{
    if (!(f > -2147483648.0f && f < 2147483647.0f)) return 0;
    *out = (int64_t)(f < 0.0f ? f - 0.5f : f + 0.5f);
    return 1;
}

/* Resolve surface and origin again at draw time; an HWND may have moved or
 * resized, and a memory DC may have selected another bitmap. */
static int surface_of(const d2d_obj *o, ss_gfx_target *t)
{
    if (!o->bound) return 0;
    return ss_gdi_gfx_target(o->hdc, o->kind == K_HWND_RT, t);
}

/* The clip of a target cut by `r`: the rectangle and, when the target has pieces (decision 0142), each piece (the empty ones are dropped). */
static void target_clip(ss_gfx_target *t, ss_rrect r)
{
    uint32_t k = 0;

    ss_r_clip(&t->clip, &r);
    if (!t->has_pieces) return;
    for (uint32_t i = 0; i < t->npieces; i++) {
        ss_rrect p = t->pieces[i];

        ss_r_clip(&p, &r);
        if (!ss_r_empty(&p)) t->pieces[k++] = p;
    }
    t->npieces = k;
}

static int rt_paint(d2d_obj *o, ss_gfx_target *t)
{
    if (!surface_of(o, t)) return 0;
    t->x += o->left;
    t->y += o->top;
    target_clip(t, (ss_rrect){t->x, t->y, t->x + o->width, t->y + o->height});
    return 1;
}

/* A pixel of the target: inside its clip (the pieces too, decision 0142). */
static void target_pixel(const ss_gfx_target *t, uint32_t x, uint32_t y, uint32_t argb)
{
    uint32_t cref = colorref_of(argb), a = argb >> 24;
    if (!a || !ss_gdi_gfx_inside(t, x, y)) return;
    ss_r_put(&t->surf, x, y, a == 255 ? cref : mix_cref(ss_r_get(&t->surf, x, y), cref, a));
}

static void target_span(ss_gfx_target *t, ss_rrect r, uint32_t argb, int blend)
{
    uint32_t cref = colorref_of(argb), a = argb >> 24;
    const ss_rrect *list = &t->clip;
    uint32_t n = ss_gdi_gfx_clip(t, &list);

    ss_r_clip(&r, &t->clip);
    for (uint32_t k = 0; k < n; k++) {
        ss_rrect q = r;

        ss_r_clip(&q, &list[k]);
        if (q.x0 >= q.x1 || q.y0 >= q.y1) continue;
        if (!blend || a == 255u) ss_r_rop_rect(&t->surf, NULL, q, SS_R_PATCOPY_IDX, cref);
        else if (a) for (int64_t y = q.y0; y < q.y1; y++)
            for (int64_t x = q.x0; x < q.x1; x++) target_pixel(t, (uint32_t)x, (uint32_t)y, argb);
    }
}

static uint32_t target_fill(d2d_obj *o, int64_t x0, int64_t y0, int64_t x1, int64_t y1, uint32_t argb, int blend)
{
    ss_gfx_target t;
    if (!rt_paint(o, &t)) return HR_NOTIMPL;
    ss_rrect r = {t.x + x0, t.y + y0, t.x + x1, t.y + y1};
    target_span(&t, r, argb, blend);
    ss_gdi_gfx_wrote(&t, r, "Direct2D");
    return HR_OK;
}

/* ---- IUnknown (every object): QueryInterface answers IUnknown, AddRef and Release count; Release frees the stand-in at zero ---- */

#define IID_D2D(n) {n,0x06,0xd9,0x2c,0xe2,0x12,0xdc,0x11,0x9f,0xed,0,0x11,0x43,0xa0,0x55,0xf9}
static const uint8_t iids[K_COUNT][16] = {
    [K_FACTORY]    = {0x47,0x22,0x15,0x06,0x50,0x6f,0x5a,0x46,0x92,0x45,0x11,0x8b,0xfd,0x3b,0x60,0x07},
    [K_RT]         = {0x64,0xbc,0x51,0x1c,0x61,0xde,0xfd,0x46,0x98,0x99,0x63,0xa5,0xd8,0xf0,0x39,0x50},
    [K_HWND_RT]    = IID_D2D(0x98),
    [K_BRUSH]      = IID_D2D(0xa9),
    [K_PATH]       = IID_D2D(0xa5),
    [K_SINK]       = IID_D2D(0x9f),
    [K_BITMAP]     = {0x57,0x60,0x29,0xa2,0x42,0xea,0x99,0x40,0x98,0x3b,0x53,0x9f,0xb6,0x50,0x54,0x26},
    [K_DWFACTORY]  = {0x5a,0xee,0x59,0xb8,0x38,0xd8,0x5b,0x4b,0xa2,0xe8,0x1a,0xdc,0x7d,0x93,0xdb,0x48},
    [K_TEXTFORMAT] = {0x18,0x68,0x90,0x9c,0xd7,0x31,0xd3,0x4f,0xa1,0x51,0x7c,0x5e,0x22,0x5d,0xb5,0x5a},
    [K_COLLECTION] = {0x02,0xee,0x4c,0xa8,0xea,0x3e,0xee,0x4e,0xa8,0x27,0x87,0xc1,0xa0,0x2a,0x0f,0xcc},
    [K_LAYOUT]     = {0x37,0x70,0x73,0x53,0x14,0x6d,0x0b,0x41,0x9b,0xfe,0x0b,0x18,0x2b,0xb7,0x09,0x61},
    [K_FAMILY]     = {0xef,0xd8,0x20,0xda,0x2a,0x81,0x43,0x4c,0x98,0x02,0x62,0xec,0x4a,0xbd,0x7a,0xdd},
    [K_LOCALIZED]  = {0x09,0x62,0x25,0x08,0x9a,0x09,0x34,0x4b,0xb8,0x6d,0xc2,0x2b,0x11,0x0e,0x77,0x71},
};

static int accepts_iid(unsigned kind, uint64_t va)
{
    static const uint8_t resource[16] = IID_D2D(0x91), rt[16] = IID_D2D(0x94), brush[16] = IID_D2D(0xa8),
                         geom[16] = IID_D2D(0xa1), sink[16] = IID_D2D(0x9e),
                         image[16] = {0x75,0x9f,0x01,0x65,0xa2,0x8d,0x7c,0x49,0xb3,0x2c,0xdf,0xa3,0x4e,0x48,0xed,0xe6},
                         font_list[16] = {0x38,0x84,0x0d,0x1a,0x97,0x1d,0xc1,0x4e,0xae,0xf9,0xa2,0xfb,0x86,0xed,0x6a,0xcb};
    if (!va) return 0;
    const void *p = (const void *)ss_addr(va, 16, 0);
    int is_rt = kind == K_RT || kind == K_HWND_RT;
    return !memcmp(p, IID_IUnknown_, 16) || !memcmp(p, iids[kind], 16) ||
        ((is_rt || kind == K_BRUSH || kind == K_BITMAP || kind == K_PATH) && !memcmp(p, resource, 16)) ||
        (is_rt && !memcmp(p, rt, 16)) || (kind == K_BRUSH && !memcmp(p, brush, 16)) ||
        (kind == K_PATH && !memcmp(p, geom, 16)) || (kind == K_SINK && !memcmp(p, sink, 16)) ||
        (kind == K_BITMAP && !memcmp(p, image, 16)) || (kind == K_LAYOUT && !memcmp(p, iids[K_TEXTFORMAT], 16)) ||
        (kind == K_FAMILY && !memcmp(p, font_list, 16));
}
#undef IID_D2D

static void m_query_interface(d2d_obj *o)
{
    uint64_t riid = R[2], out = R[8];

    if (out == 0) {
        status(HR_POINTER);
        return;
    }
    if (riid == 0) {
        ss_st(out, 8, 0);
        status(HR_INVALIDARG);
        return;
    }
    if (!accepts_iid(o->kind, riid)) {
        ss_st(out, 8, 0);
        status(HR_NOINTERFACE);
        return;
    }
    o->refs++;
    ss_st(out, 8, (uint64_t)(uintptr_t)o);
    status(HR_OK);
}

static void m_release(d2d_obj *o)
{
    uint32_t refs;

    if (o->refs > 0) o->refs--;
    refs = o->refs;
    if (refs == 0) obj_free(o);
    status(refs);
}

/* ---- ID2D1Factory ---- */

/* A DC target is unbound until BindDC. An HWND target uses the client origin. */
static void f_create_rt(d2d_obj *f, int hwnd)
{
    uint64_t props = R[8], out = hwnd ? R[9] : R[8], h = 0;
    uint32_t w = 0, ht = 0;
    ss_gfx_target t;
    if (!out) { status(HR_INVALIDARG); return; }
    ss_st(out, 8, 0);
    if (!R[2] || !props) { status(HR_INVALIDARG); return; }
    if (hwnd) {
        h = ss_ld(props, 8);
        if (!h || !ss_gdi_gfx_target(h, 1, &t)) { status(HR_INVALIDARG); return; }
        w = (uint32_t)ss_ld(props + 8, 4);
        ht = (uint32_t)ss_ld(props + 12, 4);
        if (w > 16384 || ht > 16384) { status(HR_INVALIDARG); return; }
    }
    d2d_obj *rt = create(hwnd ? K_HWND_RT : K_RT, f, out);
    if (!rt) return;
    rt->hdc = h;
    rt->bound = hwnd;
    if (hwnd) { rt->width = w ? w : t.width; rt->height = ht ? ht : t.height; }
    publish(rt, out);
}

/* ---- ID2D1DCRenderTarget and ID2D1RenderTarget ---- */

/* BindDC uses DC coordinates; the subrectangle's top-left becomes the target origin. */
static void rt_bind_dc(d2d_obj *o)
{
    ss_gfx_target target;
    int64_t l, t, r, b;

    if (R[8] == 0 || !ss_gdi_dc_is_live(R[2])) {
        status(HR_INVALIDARG);
        return;
    }
    l = (int32_t)(uint32_t)ss_ld(R[8], 4);
    t = (int32_t)(uint32_t)ss_ld(R[8] + 4u, 4);
    r = (int32_t)(uint32_t)ss_ld(R[8] + 8u, 4);
    b = (int32_t)(uint32_t)ss_ld(R[8] + 12u, 4);
    if (r <= l || b <= t) {
        status(HR_INVALIDARG);
        return;
    }
    if (!ss_gdi_gfx_target(R[2], 0, &target)) {
        unsupported("ID2D1DCRenderTarget::BindDC");
        return;
    }
    if (l < 0 || t < 0 || r > (int64_t)target.width || b > (int64_t)target.height) {
        status(HR_INVALIDARG);
        return;
    }
    o->hdc = R[2];
    o->left = l;
    o->top = t;
    o->width = r - l;
    o->height = b - t;
    o->bound = 1;
    status(HR_OK);
}

/* ID2D1RenderTarget::CreateSolidColorBrush(this, rdx color, r8 brushProps, r9 out). */
static void rt_create_brush(d2d_obj *rt)
{
    d2d_obj *b;

    if (R[2] == 0 || R[9] == 0) {
        status(HR_INVALIDARG);
        return;
    }
    b = create(K_BRUSH, rt->owner, R[9]);
    if (!b) return;
    read_floats(R[2], b->color, 4);
    b->opacity = 1;
    if (R[8]) read_floats(R[8], &b->opacity, 1);
    publish(b, R[9]);
}

static uint32_t brush_argb(const d2d_obj *b)
{
    float c[4];
    memcpy(c, b->color, sizeof c);
    c[3] *= b->opacity;
    return argb_of(c);
}

/* ID2D1RenderTarget::Clear(this, rdx const D2D1_COLOR_F *): the whole target in the colour, alpha ignored (a DC has no alpha). Outside BeginDraw the call is an
 * error (D2DERR_WRONG_STATE), which is not modelled: E_NOTIMPL, and nothing is drawn. */
static void rt_clear(d2d_obj *o)
{
    float c[4] = {0};
    uint32_t argb;

    if (!o->drawing) {
        unsupported("ID2D1RenderTarget::Clear");
        return;
    }
    if (R[2]) read_floats(R[2], c, 4);
    argb = argb_of(c) | 0xFF000000u;
    status(target_fill(o, 0, 0, o->width, o->height, argb, 0));
}

/* ID2D1RenderTarget::FillRectangle(this, rdx const D2D1_RECT_F *, r8 ID2D1Brush *): the rectangle [left, right) x [top, bottom) in the brush colour.
 * Outside BeginDraw the call is not modelled (E_NOTIMPL), as Clear is. */
static void rt_fill_rect(d2d_obj *o)
{
    float f[4];
    int64_t x0, y0, x1, y1;
    d2d_obj *b = find_obj(R[8], K_BRUSH);

    if (R[2] == 0 || !b) {
        status(HR_INVALIDARG);
        return;
    }
    if (!o->drawing) {
        unsupported("ID2D1RenderTarget::FillRectangle");
        return;
    }
    read_floats(R[2], f, 4);
    if (!real_pixel(f[0], &x0) || !real_pixel(f[1], &y0) || !real_pixel(f[2], &x1) || !real_pixel(f[3], &y1)) {
        unsupported("ID2D1RenderTarget::FillRectangle");
        return;
    }
    status(target_fill(o, x0, y0, x1, y1, brush_argb(b), 1));
}

static void rt_begin_draw(d2d_obj *o)
{
    o->drawing = 1;
    o->error = HR_OK;
}

static void rt_end_draw(d2d_obj *o)
{
    o->drawing = 0;
    if (R[2]) ss_st(R[2], 8, 0);
    if (R[8]) ss_st(R[8], 8, 0);
    status(o->error);
}

static float float_bits(uint64_t bits)
{
    uint32_t u = (uint32_t)bits;
    float f;
    memcpy(&f, &u, sizeof f);
    return f;
}

static uint32_t real_bits(float f)
{
    uint32_t u;
    memcpy(&u, &f, sizeof u);
    return u;
}

static void real_result(float f) { X[0].f32[0] = f; status(real_bits(f)); }

/* A method that returns an 8-byte struct (D2D1_SIZE_F, D2D1_SIZE_U, D2D1_PIXEL_FORMAT): MS x64 returns a struct of 1, 2, 4 or 8 bytes in RAX, with no hidden result pointer. */
static void pair_result(uint32_t lo, uint32_t hi)
{
    R[0] = ((uint64_t)hi << 32) | lo;
}

static int bitmap_copy(d2d_obj *bm, ss_rrect r, uint64_t src, uint32_t pitch)
{
    uint32_t row;
    if (r.x0 < 0 || r.y0 < 0 || r.x1 > bm->width || r.y1 > bm->height || r.x0 >= r.x1 || r.y0 >= r.y1 || !src) return 0;
    row = (uint32_t)(r.x1 - r.x0) * 4;
    if (pitch < row) return 0;
    for (int64_t y = r.y0; y < r.y1; y++)
        memcpy(bm->pixels + ((size_t)y * bm->width + r.x0) * 4,
               (const void *)ss_addr(src + (uint64_t)(y - r.y0) * pitch, row, 0), row);
    return 1;
}

static void rt_create_bitmap(d2d_obj *rt)
{
    uint64_t props = ss_arg(5), out = ss_arg(6);
    uint32_t w = (uint32_t)R[2], h = (uint32_t)(R[2] >> 32), fmt, alpha;

    if (!out) { status(HR_INVALIDARG); return; }
    ss_st(out, 8, 0);
    if (!props || !w || !h || w > 16384 || h > 16384 || (uint64_t)w * h > 16777216) { status(HR_INVALIDARG); return; }
    fmt = (uint32_t)ss_ld(props, 4); alpha = (uint32_t)ss_ld(props + 4, 4);
    if (!fmt) fmt = 87; /* DXGI_FORMAT_B8G8R8A8_UNORM */
    if (!alpha) alpha = 1;
    if ((fmt != 87 && fmt != 28) || alpha > 3) { unsupported("ID2D1RenderTarget::CreateBitmap: pixel format"); return; }
    d2d_obj *bm = create(K_BITMAP, rt->owner, out);
    if (!bm) return;
    bm->width = w; bm->height = h; bm->pixel_format = fmt; bm->alpha_mode = alpha;
    bm->pixels = calloc((size_t)w * h, 4);
    if (!bm->pixels) { obj_free(bm); status(HR_OUTOFMEMORY); return; }
    if (R[8] && !bitmap_copy(bm, (ss_rrect){0, 0, w, h}, R[8], (uint32_t)R[9])) {
        obj_free(bm); status(HR_INVALIDARG); return;
    }
    publish(bm, out);
}

static void bitmap_sample(const d2d_obj *b, int64_t x, int64_t y, float *rgba)
{
    x = x < 0 ? 0 : x >= b->width ? b->width - 1 : x;
    y = y < 0 ? 0 : y >= b->height ? b->height - 1 : y;
    const uint8_t *px = b->pixels + ((size_t)y * b->width + x) * 4;
    rgba[3] = b->alpha_mode == 3 ? 1 : px[3] / 255.0f;
    float scale = (b->alpha_mode == 2 ? rgba[3] : 1) / 255.0f;
    rgba[0] = px[b->pixel_format == 87 ? 2 : 0] * scale;
    rgba[1] = px[1] * scale;
    rgba[2] = px[b->pixel_format == 87 ? 0 : 2] * scale;
}

static void rt_draw_bitmap(d2d_obj *rt)
{
    d2d_obj *bm = find_obj(R[2], K_BITMAP);
    unsigned interpolation = (unsigned)ss_arg(5);
    uint64_t src = ss_arg(6);
    ss_gfx_target t;
    float d[4], s[4], opacity = X[3].f32[0];
    ss_rrect r;

    if (!bm || !(opacity >= 0 && opacity <= 1) || interpolation > 1) { status(HR_INVALIDARG); return; }
    if (!rt->drawing || !rt_paint(rt, &t)) { unsupported("ID2D1RenderTarget::DrawBitmap"); return; }
    d[0] = d[1] = s[0] = s[1] = 0; d[2] = s[2] = (float)bm->width; d[3] = s[3] = (float)bm->height;
    if (R[8]) read_floats(R[8], d, 4);
    if (src) read_floats(src, s, 4);
    if (!(s[0] >= 0 && s[1] >= 0 && s[2] <= bm->width && s[3] <= bm->height && s[0] < s[2] && s[1] < s[3]) ||
        !real_pixel(d[0], &r.x0) || !real_pixel(d[1], &r.y0) || !real_pixel(d[2], &r.x1) || !real_pixel(d[3], &r.y1)) {
        status(HR_INVALIDARG); return;
    }
    if (!(d[0] < d[2] && d[1] < d[3])) { status(HR_OK); return; }
    r.x0 += t.x; r.x1 += t.x; r.y0 += t.y; r.y1 += t.y;
    ss_r_clip(&r, &t.clip);
    for (int64_t y = r.y0; y < r.y1; y++) for (int64_t x = r.x0; x < r.x1; x++) {
        double u = s[0] + (x + 0.5 - t.x - d[0]) * (s[2] - s[0]) / (d[2] - d[0]);
        double v = s[1] + (y + 0.5 - t.y - d[1]) * (s[3] - s[1]) / (d[3] - d[1]);
        float c[4];
        if (!interpolation) bitmap_sample(bm, (int64_t)floor(u), (int64_t)floor(v), c);
        else {
            double ix = floor(u - 0.5), iy = floor(v - 0.5);
            float a[4], b[4], e[4], f[4], tx = (float)(u - 0.5 - ix), ty = (float)(v - 0.5 - iy);
            bitmap_sample(bm, (int64_t)ix, (int64_t)iy, a); bitmap_sample(bm, (int64_t)ix + 1, (int64_t)iy, b);
            bitmap_sample(bm, (int64_t)ix, (int64_t)iy + 1, e); bitmap_sample(bm, (int64_t)ix + 1, (int64_t)iy + 1, f);
            for (unsigned i = 0; i < 4; i++) c[i] = (a[i] + (b[i] - a[i]) * tx) * (1 - ty) + (e[i] + (f[i] - e[i]) * tx) * ty;
        }
        if (c[3] > 0) {
            for (unsigned i = 0; i < 3; i++) c[i] /= c[3];
            c[3] *= opacity;
            target_pixel(&t, (uint32_t)x, (uint32_t)y, argb_of(c));
        }
    }
    ss_gdi_gfx_wrote(&t, r, "Direct2D DrawBitmap");
    status(HR_OK);
}

/* ---- ID2D1SolidColorBrush ---- */

static void brush_set_color(d2d_obj *b)
{
    if (R[2] == 0) {
        status(HR_INVALIDARG);
        return;
    }
    read_floats(R[2], b->color, 4);
    status(HR_OK);
}

/* The 16-byte D2D1_COLOR_F is returned in memory: MS x64 passes the result pointer in rcx (R[1]) and this in rdx (R[2]), and returns the pointer in rax. */
static void brush_get_color(void)
{
    d2d_obj *b = find_obj(R[2], K_BRUSH);
    uint64_t out = R[1];

    if (!b || !out) {
        status(HR_INVALIDARG);
        return;
    }
    for (unsigned i = 0; i < 4; i++) ss_st(out + 4 * i, 4, real_bits(b->color[i]));
    R[0] = out;
}

/* A path is populated once through its geometry sink. Store directed edges
 * with separate stroke/fill flags: an open figure closes only for fills. */
static int path_edge_add(d2d_obj *p, point a, point b, unsigned stroke)
{
    if (p->edge_count == 65536) return 0;
    if (p->edge_count == p->edge_cap) {
        uint32_t cap = p->edge_cap ? p->edge_cap * 2 : 32;
        path_edge *edges = realloc(p->edges, sizeof(*edges) * cap);
        if (!edges) return 0;
        p->edges = edges; p->edge_cap = cap;
    }
    p->edges[p->edge_count++] = (path_edge){a, b, (unsigned)p->filled, stroke};
    return 1;
}

static int packed_point(uint64_t bits, point *p)
{
    return real_pixel(float_bits(bits), &p->x) && real_pixel(float_bits(bits >> 32), &p->y);
}

static void path_open(d2d_obj *p)
{
    uint64_t out = R[2];
    if (!out) { status(HR_INVALIDARG); return; }
    ss_st(out, 8, 0);
    if (p->path_state) { status(HR_INVALIDARG); return; }
    d2d_obj *sink = create(K_SINK, p, out);
    if (!sink) return;
    p->path_state = 1;
    publish(sink, out);
}

static void sink_method(d2d_obj *p, unsigned idx)
{
    point next;
    uint32_t n;

    if (p->path_state != 1) { status(HR_INVALIDARG); return; }
    if (idx == 9) { /* Close surfaces deferred errors from void methods. */
        if (p->figure && !p->error) p->error = HR_INVALIDARG;
        p->path_state = p->error ? -1 : 2;
        status(p->error);
        return;
    }
    if (p->error) { status(p->error); return; }
    switch (idx) {
    case 3:
        if (p->figures || R[2] > 1) break;
        p->winding = (unsigned)R[2]; status(HR_OK); return;
    case 4:
        if (R[2]) { p->error = unsupported("ID2D1GeometrySink::SetSegmentFlags"); return; }
        status(HR_OK); return;
    case 5:
        if (p->figure || R[8] > 1 || !packed_point(R[2], &next) || p->figures >= 65536) break;
        p->filled = R[8] == 0; p->first = p->last = next;
        p->figure = 1; p->figures++; status(HR_OK); return;
    case 6: case 10:
        n = idx == 6 ? (uint32_t)R[8] : 1;
        if (!p->figure || (idx == 6 && n && !R[2]) || n > 65536 - p->edge_count) break;
        for (uint32_t i = 0; i < n; i++) {
            if (!packed_point(idx == 6 ? ss_ld(R[2] + 8u * i, 8) : R[2], &next)) { status(p->error = HR_INVALIDARG); return; }
            if (!path_edge_add(p, p->last, next, 1)) { status(p->error = HR_OUTOFMEMORY); return; }
            p->last = next; p->segments++;
        }
        status(HR_OK); return;
    case 8:
        if (!p->figure || R[2] > 1) break;
        if ((p->filled || R[2]) && !path_edge_add(p, p->last, p->first, (unsigned)R[2])) {
            status(p->error = HR_OUTOFMEMORY); return;
        }
        p->segments += R[2] != 0;
        p->figure = 0; status(HR_OK); return;
    default:
        p->error = unsupported("ID2D1GeometrySink: curves"); return;
    }
    status(p->error = HR_INVALIDARG);
}

typedef struct { double x; int winding; } intersection;
static int intersection_cmp(const void *a, const void *b)
{
    double x = ((const intersection *)a)->x, y = ((const intersection *)b)->x;
    return (x > y) - (x < y);
}

static void rt_geometry(d2d_obj *rt, int fill)
{
    d2d_obj *p = find_obj(R[2], K_PATH), *brush = find_obj(R[8], K_BRUSH);
    ss_gfx_target t;
    uint32_t argb;
    if (!p || !brush || p->path_state != 2) { status(HR_INVALIDARG); return; }
    if (!rt->drawing || !rt_paint(rt, &t) || (fill ? R[9] != 0 : (X[3].f32[0] != 1 || ss_arg(5)))) {
        unsupported("ID2D1RenderTarget: geometry parameters"); return;
    }
    argb = brush_argb(brush);
    if (!fill) {
        if ((argb >> 24) != 255) { unsupported("ID2D1RenderTarget::DrawGeometry: translucent stroke"); return; }
        for (uint32_t i = 0; i < p->edge_count; i++) {
            const path_edge *e = &p->edges[i];
            if (e->stroke && (llabs(e->b.x - e->a.x) > SS_R_LINE_MAX || llabs(e->b.y - e->a.y) > SS_R_LINE_MAX)) {
                unsupported("ID2D1RenderTarget::DrawGeometry: line length"); return;
            }
        }
        for (uint32_t i = 0; i < p->edge_count; i++) {
            const path_edge *e = &p->edges[i];
            if (e->stroke) {
                const ss_rrect *list = &t.clip;
                uint32_t n = ss_gdi_gfx_clip(&t, &list);

                for (uint32_t k = 0; k < n; k++) ss_r_line(&t.surf, &list[k], e->a.x + t.x, e->a.y + t.y, e->b.x + t.x, e->b.y + t.y, colorref_of(argb), 13);
            }
        }
    } else if (p->edge_count) {
        intersection *crossings = malloc(p->edge_count * sizeof(*crossings));
        if (!crossings) { status(HR_OUTOFMEMORY); return; }
        int64_t min_y = t.clip.y1, max_y = t.clip.y0;
        for (uint32_t i = 0; i < p->edge_count; i++) {
            const path_edge *e = &p->edges[i];
            if (e->fill) {
                int64_t a = e->a.y + t.y, b = e->b.y + t.y;
                if (a < min_y) min_y = a;
                if (b < min_y) min_y = b;
                if (a > max_y) max_y = a;
                if (b > max_y) max_y = b;
            }
        }
        if (min_y < t.clip.y0) min_y = t.clip.y0;
        if (max_y > t.clip.y1) max_y = t.clip.y1;
        for (int64_t y = min_y; y < max_y; y++) {
            uint32_t n = 0;
            int winding = 0;
            double pos = y - t.y + 0.5;
            for (uint32_t i = 0; i < p->edge_count; i++) {
                const path_edge *e = &p->edges[i];
                if (e->fill && (e->a.y > pos) != (e->b.y > pos)) {
                    double x = e->a.x + (pos - e->a.y) * (e->b.x - e->a.x) / (e->b.y - e->a.y);
                    crossings[n++] = (intersection){x, e->a.y < e->b.y ? 1 : -1};
                }
            }
            qsort(crossings, n, sizeof(*crossings), intersection_cmp);
            for (uint32_t i = 1; i < n; i++) {
                winding += crossings[i - 1].winding;
                if (p->winding ? winding != 0 : i % 2 != 0)
                    target_span(&t, (ss_rrect){(int64_t)ceil(crossings[i - 1].x - 0.5) + t.x, y,
                                              (int64_t)ceil(crossings[i].x - 0.5) + t.x, y + 1}, argb, 1);
            }
        }
        free(crossings);
    }
    ss_gdi_gfx_wrote(&t, t.clip, "Direct2D Geometry");
    status(HR_OK);
}

/* ---- IDWriteFactory ---- */

static unsigned wlen(const uint16_t *w)
{
    unsigned n = 0;
    while (w[n]) n++;
    return n;
}

static int read_name(uint64_t va, uint16_t *name)
{
    if (!va) { name[0] = 0; return 1; }
    for (unsigned i = 0; i < 64; i++) {
        name[i] = (uint16_t)ss_ld(va + i * 2, 2);
        if (!name[i]) return 1;
    }
    return 0;
}

static void copy_name(const uint16_t *name, uint64_t out, uint32_t cap)
{
    unsigned len = wlen(name) + 1;
    if (!out || cap < len) { status(HR_INVALIDARG); return; }
    for (unsigned i = 0; i < len; i++) ss_st(out + 2u * i, 2, name[i]);
    status(HR_OK);
}

static void dw_collection(uint64_t out)
{
    d2d_obj *o = create(K_COLLECTION, NULL, out);
    if (o) publish(o, out);
}

static void collection_method(d2d_obj *c, unsigned idx)
{
    switch (idx) {
    case 3: {
        unsigned n = 0;
        while (ss_gdi_gfx_font_name(n)) n++;
        status(n); return;
    }
    case 4: {
        if (!R[8]) { status(HR_INVALIDARG); return; }
        ss_st(R[8], 8, 0);
        if (!ss_gdi_gfx_font_name((unsigned)R[2])) { status(HR_INVALIDARG); return; }
        d2d_obj *f = create(K_FAMILY, c, R[8]);
        if (f) { f->face = (unsigned)R[2]; publish(f, R[8]); }
        return;
    }
    case 5: {
        uint16_t name[64];
        if (!R[2] || !R[8] || !R[9] || !read_name(R[2], name)) { status(HR_INVALIDARG); return; }
        int i = ss_gdi_gfx_find_font(name);
        ss_st(R[8], 4, (uint32_t)i);
        ss_st(R[9], 4, i >= 0);
        status(HR_OK); return;
    }
    default:
        if (R[8]) ss_st(R[8], 8, 0);
        unsupported(names_collection[idx]);
    }
}

static void family_method(d2d_obj *f, unsigned idx)
{
    if (idx == 3) {
        if (!R[2]) { status(HR_INVALIDARG); return; }
        f->owner->refs++;
        publish(f->owner, R[2]);
    } else if (idx == 6) {
        d2d_obj *o = create(K_LOCALIZED, NULL, R[2]);
        if (o) { o->face = f->face; publish(o, R[2]); }
    } else {
        uint64_t out = idx == 5 ? R[8] : idx >= 7 ? ss_arg(5) : 0;
        if (out) ss_st(out, 8, 0);
        unsupported(names_family[idx]);
    }
}

static void localized_method(d2d_obj *o, unsigned idx)
{
    static const uint16_t en_us[] = {'e', 'n', '-', 'u', 's', 0};
    uint16_t name[64];
    const char *face = ss_gdi_gfx_font_name(o->face);

    if (idx == 3) { status(1); return; }
    if (idx == 4) {
        if (!R[2] || !R[8] || !R[9] || !read_name(R[2], name)) { status(HR_INVALIDARG); return; }
        int match = wlen(name) == 5;
        for (unsigned i = 0; match && i < 5; i++) match = ss_w_fold(name[i]) == en_us[i];
        ss_st(R[8], 4, match ? 0 : UINT32_MAX); ss_st(R[9], 4, match);
        status(HR_OK); return;
    }
    if (R[2] || !R[8]) { status(HR_INVALIDARG); return; }
    if (idx == 5 || idx == 7) {
        ss_st(R[8], 4, idx == 5 ? 5 : strlen(face)); status(HR_OK); return;
    }
    if (idx == 6) { copy_name(en_us, R[8], (uint32_t)R[9]); return; }
    for (unsigned i = 0; i <= strlen(face); i++) name[i] = (uint8_t)face[i];
    copy_name(name, R[8], (uint32_t)R[9]);
}

/* IDWriteFactory::CreateTextFormat(this, name, collection, weight, style, stretch, size, locale, out). */
static void dw_create_text_format(void)
{
    uint64_t out = ss_arg(9);
    text_format f = {0};
    f.weight = (unsigned)R[9]; f.style = (unsigned)ss_arg(5); f.stretch = (unsigned)ss_arg(6);
    f.size = float_bits(ss_arg(7));

    if (!out) { status(HR_INVALIDARG); return; }
    ss_st(out, 8, 0);
    if (!R[2] || (R[8] && !find_obj(R[8], K_COLLECTION)) || !(f.size > 0) || !isfinite(f.size) ||
        f.weight < 1 || f.weight > 999 || f.style > 2 || f.stretch < 1 || f.stretch > 9 ||
        !read_name(R[2], f.name) || !*f.name || !read_name(ss_arg(8), f.locale)) {
        status(HR_INVALIDARG);
        return;
    }
    int face = ss_gdi_gfx_find_font(f.name);
    f.face = face < 0 ? 0 : (unsigned)face; /* system fallback uses the Arial substitute */
    d2d_obj *tf = create(K_TEXTFORMAT, NULL, out);
    if (!tf) return;
    tf->format = malloc(sizeof f);
    if (!tf->format) { obj_free(tf); status(HR_OUTOFMEMORY); return; }
    *tf->format = f;
    publish(tf, out);
}

static int format_method(text_format *f, unsigned idx)
{
    switch (idx) {
    case 3: case 4: case 5:
        if (R[2] > (idx == 5 ? 4u : idx == 3 ? 3u : 2u)) { status(HR_INVALIDARG); return 1; }
        if ((idx == 5 && R[2] > 1) || (idx == 3 && R[2] == 3)) { unsupported(names_textformat[idx]); return 1; }
        if (idx == 3) f->align = (unsigned)R[2];
        else if (idx == 4) f->paragraph = (unsigned)R[2];
        else f->wrap = (unsigned)R[2];
        status(HR_OK); return 1;
    case 11: status(f->align); return 1;
    case 12: status(f->paragraph); return 1;
    case 13: status(f->wrap); return 1;
    case 14: case 15: status(0); return 1;
    case 19: dw_collection(R[2]); return 1;
    case 20: status(wlen(f->name)); return 1;
    case 21: copy_name(f->name, R[2], (uint32_t)R[8]); return 1;
    case 22: status(f->weight); return 1;
    case 23: status(f->style); return 1;
    case 24: status(f->stretch); return 1;
    case 25: real_result(f->size); return 1;
    case 26: status(wlen(f->locale)); return 1;
    case 27: copy_name(f->locale, R[2], (uint32_t)R[8]); return 1;
    default: return 0;
    }
}

static void dw_create_layout(void)
{
    uint64_t out = ss_arg(7), text = R[2];
    d2d_obj *tf = find_obj(R[9], K_TEXTFORMAT);
    uint32_t len = (uint32_t)R[8];
    float w = float_bits(ss_arg(5)), h = float_bits(ss_arg(6));

    if (!out) { status(HR_INVALIDARG); return; }
    ss_st(out, 8, 0);
    if (!tf || (len && !text) || !(w >= 0 && h >= 0) || !isfinite(w) || !isfinite(h)) { status(HR_INVALIDARG); return; }
    if (len > 65535) { unsupported("IDWriteFactory::CreateTextLayout: length"); return; }
    d2d_obj *o = create(K_LAYOUT, NULL, out);
    if (!o) return;
    o->format = malloc(sizeof *o->format);
    o->text = malloc((size_t)(len + 1) * sizeof *o->text);
    if (!o->format || !o->text) { obj_free(o); status(HR_OUTOFMEMORY); return; }
    for (uint32_t i = 0; i < len; i++) o->text[i] = (uint16_t)ss_ld(text + 2u * i, 2);
    o->text[len] = 0;
    o->text_len = len; o->max_w = w; o->max_h = h;
    *o->format = *tf->format;
    publish(o, out);
}

static ss_gfx_text_flow dw_flow(const text_format *f, float max_w)
{
    return (ss_gfx_text_flow){fminf(max_w, 2147483520.0f), f->wrap == 0, f->align};
}

static int measure(const text_format *f, uint64_t str, uint32_t len, float max_w, ss_gfx_text_metrics *m)
{
    return !f->style && f->stretch == 5 &&
        ss_gdi_gfx_text(f->face, f->weight, f->size, str, len, dw_flow(f, max_w), m, 0, 0, NULL, NULL);
}

static float paragraph_offset(const text_format *f, float max_h, float height)
{
    return f->paragraph ? (max_h - height) / (f->paragraph == 1 ? 1 : 2) : 0;
}

static void layout_metrics(d2d_obj *o)
{
    uint64_t out = R[2];
    ss_gfx_text_metrics m;
    if (!out) { status(HR_INVALIDARG); return; }
    if (!measure(o->format, (uint64_t)(uintptr_t)o->text, o->text_len, o->max_w, &m)) {
        unsupported("IDWriteTextLayout::GetMetrics"); return;
    }
    const float values[] = {m.left, paragraph_offset(o->format, o->max_h, m.height), m.width, m.width_trailing,
                            m.height, o->max_w, o->max_h};
    for (unsigned i = 0; i < NAMES_OF(values); i++) ss_st(out + 4 * i, 4, real_bits(values[i]));
    ss_st(out + 28, 4, 1); /* maxBidiReorderingDepth: left-to-right */
    ss_st(out + 32, 4, m.lines);
    status(HR_OK);
}

typedef struct { ss_gfx_target target; ss_rrect dirty; uint32_t argb; } rt_text_paint;

static void rt_glyph(void *ctx, int64_t x, int64_t y, uint32_t w, uint32_t h, const uint8_t *mask)
{
    rt_text_paint *p = ctx;
    ss_rrect r = {x, y, x + w, y + h};
    ss_r_clip(&r, &p->target.clip);
    if (r.x0 >= r.x1 || r.y0 >= r.y1) return;
    for (int64_t py = r.y0; py < r.y1; py++) for (int64_t px = r.x0; px < r.x1; px++) {
        unsigned a = ((p->argb >> 24) * mask[(py - y) * w + px - x] + 127) / 255;
        target_pixel(&p->target, (uint32_t)px, (uint32_t)py, (p->argb & 0xffffff) | (a << 24));
    }
    if (p->dirty.x0 == p->dirty.x1) p->dirty = r;
    else {
        if (r.x0 < p->dirty.x0) p->dirty.x0 = r.x0;
        if (r.y0 < p->dirty.y0) p->dirty.y0 = r.y0;
        if (r.x1 > p->dirty.x1) p->dirty.x1 = r.x1;
        if (r.y1 > p->dirty.y1) p->dirty.y1 = r.y1;
    }
}

static void rt_text(d2d_obj *rt, int layout)
{
    d2d_obj *tf, *brush;
    point orig;
    uint64_t text, options;
    uint32_t len;
    float max_w, max_h;
    rt_text_paint p = {0};
    ss_gfx_text_metrics m;
    int64_t dy = 0;
    const char *api = layout ? "ID2D1RenderTarget::DrawTextLayout" : "ID2D1RenderTarget::DrawText";

    if (layout) {
        tf = find_obj(R[8], K_LAYOUT); brush = find_obj(R[9], K_BRUSH); options = ss_arg(5);
        if (!tf || !brush || !packed_point(R[2], &orig)) { status(HR_INVALIDARG); return; }
        text = (uint64_t)(uintptr_t)tf->text; len = tf->text_len; max_w = tf->max_w; max_h = tf->max_h;
    } else {
        tf = find_obj(R[9], K_TEXTFORMAT); brush = find_obj(ss_arg(6), K_BRUSH); options = ss_arg(7);
        uint64_t rect = ss_arg(5);
        float r[4];
        text = R[2]; len = (uint32_t)R[8];
        if (!tf || !brush || !rect || (len && !text)) { status(HR_INVALIDARG); return; }
        read_floats(rect, r, 4);
        if (!real_pixel(r[0], &orig.x) || !real_pixel(r[1], &orig.y)) { status(HR_INVALIDARG); return; }
        max_w = r[2] - r[0]; max_h = r[3] - r[1];
        if (ss_arg(8)) { unsupported(api); return; } /* natural measuring mode */
    }
    if (!rt->drawing || !rt_paint(rt, &p.target) || (options & ~UINT64_C(3)) || tf->format->style || tf->format->stretch != 5 ||
        !(max_w >= 0 && max_h >= 0) || !isfinite(max_w) || !isfinite(max_h) ||
        (tf->format->paragraph && (!measure(tf->format, text, len, max_w, &m) ||
         !real_pixel(paragraph_offset(tf->format, max_h, m.height), &dy)))) {
        unsupported(api); return;
    }
    orig.x += p.target.x; orig.y += p.target.y;
    if (options & 2) target_clip(&p.target, (ss_rrect){orig.x, orig.y, orig.x + (int64_t)ceilf(fminf(max_w, 2147483520.0f)),
                                                                         orig.y + (int64_t)ceilf(fminf(max_h, 2147483520.0f))});
    p.argb = brush_argb(brush);
    int ok = ss_gdi_gfx_text(tf->format->face, tf->format->weight, tf->format->size, text, len, dw_flow(tf->format, max_w), NULL,
                            orig.x, orig.y + dy, rt_glyph, &p);
    ss_gdi_gfx_wrote(&p.target, p.dirty, api);
    if (!ok) unsupported(api);
    else status(HR_OK);
}

/* ---- the entry points ---- */

/* ID2D1Factory-owned or DirectWrite stand-in's method call. QueryInterface, AddRef and Release answer for every kind. */
static void dispatch(unsigned kind, unsigned idx, const char *name)
{
    if (kind == K_BRUSH && idx == SS_D2D_BRUSH_GET_COLOR) {
        brush_get_color();
        return;
    }
    d2d_obj *o = find_obj(R[1], kind);

    if (!o) {
        status(HR_INVALIDARG);
        return;
    }
    if (idx == 0) {
        m_query_interface(o);
        return;
    }
    if (idx == 1) {
        o->refs++;
        status(o->refs);
        return;
    }
    if (idx == 2) {
        m_release(o);
        return;
    }
    if (idx == 3 && (kind == K_RT || kind == K_HWND_RT || kind == K_BITMAP || kind == K_BRUSH || kind == K_PATH)) {
        if (!R[2]) { status(HR_INVALIDARG); return; }
        o->owner->refs++;
        publish(o->owner, R[2]);
        return;
    }
    switch (kind) {
    case K_FACTORY:
        switch (idx) {
        case 3: status(HR_OK); return; /* fixed 96 DPI */
        case 4:
            if (R[2] && R[8]) { ss_st(R[2], 4, real_bits(96)); ss_st(R[8], 4, real_bits(96)); status(HR_OK); }
            else status(HR_INVALIDARG);
            return;
        case SS_D2D_FACTORY_CREATE_DC_RT: f_create_rt(o, 0); return;
        case SS_D2D_FACTORY_CREATE_HWND_RT: f_create_rt(o, 1); return;
        case SS_D2D_FACTORY_CREATE_PATH_GEOMETRY: {
            d2d_obj *p = create(K_PATH, o, R[2]);
            if (p) publish(p, R[2]);
            return;
        }
        default: break;
        }
        break;
    case K_RT: case K_HWND_RT:
        switch (idx) {
        case SS_D2D_RT_CREATE_BITMAP: rt_create_bitmap(o); return;
        case SS_D2D_RT_CREATE_SOLID_BRUSH: rt_create_brush(o); return;
        case SS_D2D_RT_FILL_RECTANGLE: rt_fill_rect(o); return;
        case 22: rt_geometry(o, 0); return;
        case 23: rt_geometry(o, 1); return;
        case 26: rt_draw_bitmap(o); return;
        case 27: rt_text(o, 0); return;
        case 28: rt_text(o, 1); return;
        case SS_D2D_RT_CLEAR: rt_clear(o); return;
        case SS_D2D_RT_BEGIN_DRAW: rt_begin_draw(o); return;
        case SS_D2D_RT_END_DRAW: rt_end_draw(o); return;
        case 50: pair_result(87, 3); return;
        case 52:
            if (R[2] && R[8]) { ss_st(R[2], 4, real_bits(96)); ss_st(R[8], 4, real_bits(96)); status(HR_OK); }
            else status(HR_INVALIDARG);
            return;
        case 53: pair_result(real_bits((float)o->width), real_bits((float)o->height)); return;
        case 54: pair_result((uint32_t)o->width, (uint32_t)o->height); return;
        case 55: status(16384); return;
        case 57:
            if (kind == K_RT) rt_bind_dc(o);
            else {
                ss_gfx_target t;
                status(!surface_of(o, &t) || t.clip.x0 >= t.clip.x1 || t.clip.y0 >= t.clip.y1);
            }
            return;
        case 58: {
            if (!R[2]) { status(HR_INVALIDARG); return; }
            uint32_t w = (uint32_t)ss_ld(R[2], 4), h = (uint32_t)ss_ld(R[2] + 4, 4);
            if (!w || !h || w > 16384 || h > 16384) { status(HR_INVALIDARG); return; }
            o->width = w; o->height = h; status(HR_OK); return;
        }
        case 59: R[0] = o->hdc; return;
        default: break;
        }
        break;
    case K_BRUSH:
        switch (idx) {
        case 4: {
            float f = X[1].f32[0];
            if (!isfinite(f)) { status(HR_INVALIDARG); return; }
            o->opacity = f < 0 ? 0 : f > 1 ? 1 : f;
            status(HR_OK); return;
        }
        case 6: real_result(o->opacity); return;
        case SS_D2D_BRUSH_SET_COLOR: brush_set_color(o); return;
        default: break;
        }
        break;
    case K_BITMAP:
        switch (idx) {
        case 4: pair_result(real_bits((float)o->width), real_bits((float)o->height)); return;
        case 5: pair_result((uint32_t)o->width, (uint32_t)o->height); return;
        case 6: pair_result(o->pixel_format, o->alpha_mode); return;
        case 7:
            if (R[2] && R[8]) { ss_st(R[2], 4, real_bits(96)); ss_st(R[8], 4, real_bits(96)); status(HR_OK); }
            else status(HR_INVALIDARG);
            return;
        case 10: {
            ss_rrect r = {0, 0, o->width, o->height};
            if (R[2]) r = (ss_rrect){ss_ld(R[2], 4), ss_ld(R[2] + 4, 4), ss_ld(R[2] + 8, 4), ss_ld(R[2] + 12, 4)};
            status(bitmap_copy(o, r, R[8], (uint32_t)R[9]) ? HR_OK : HR_INVALIDARG);
            return;
        }
        default: break;
        }
        break;
    case K_PATH:
        if (idx == 17) { path_open(o); return; }
        if (idx == 19 || idx == 20) {
            if (!R[2] || o->path_state != 2) { status(HR_INVALIDARG); return; }
            ss_st(R[2], 4, idx == 19 ? o->segments : o->figures); status(HR_OK); return;
        }
        break;
    case K_SINK: sink_method(o->owner, idx); return;
    case K_DWFACTORY:
        if (idx == SS_D2D_DWFACTORY_CREATE_TEXT_FORMAT) { dw_create_text_format(); return; }
        if (idx == SS_D2D_DWFACTORY_CREATE_TEXT_LAYOUT) { dw_create_layout(); return; }
        if (idx == SS_D2D_DWFACTORY_GET_SYSTEM_FONT_COLLECTION) { dw_collection(R[2]); return; }
        break;
    case K_COLLECTION: collection_method(o, idx); return;
    case K_FAMILY: family_method(o, idx); return;
    case K_LOCALIZED: localized_method(o, idx); return;
    case K_LAYOUT:
        if (idx == SS_DWRITE_LAYOUT_GET_METRICS) { layout_metrics(o); return; }
        if (idx == 28 || idx == 29) {
            float f = X[1].f32[0];
            if (!(f >= 0) || !isfinite(f)) { status(HR_INVALIDARG); return; }
            if (idx == 28) o->max_w = f; else o->max_h = f;
            status(HR_OK); return;
        }
        if (idx == 42 || idx == 43) { real_result(idx == 42 ? o->max_w : o->max_h); return; }
        if (format_method(o->format, idx)) return;
        break;
    case K_TEXTFORMAT:
        if (format_method(o->format, idx)) return;
        break;
    default:
        break;
    }
    unsupported(name);
}

int ss_d2d_try_slot(uint64_t va)
{
    uint64_t id;
    unsigned kind = 0, base = 0, idx;

    vt_init();
    if (va < SS_D2D_SLOT_BASE || (va - SS_D2D_SLOT_BASE) % SS_D2D_SLOT_STEP != 0) return 0;
    id = (va - SS_D2D_SLOT_BASE) / SS_D2D_SLOT_STEP;
    while (kind < K_COUNT && id >= base + count[kind]) {
        base += count[kind];
        kind++;
    }
    if (kind == K_COUNT) return 0;
    idx = (unsigned)(id - base);
    const char *name = kind == K_LAYOUT && idx >= NAMES_OF(names_textformat) ? names_layout[idx - NAMES_OF(names_textformat)]
                     : kind == K_HWND_RT && idx >= 57 ? names_hwnd[idx - 57] : names[kind][idx];
    d2d_obj *rt = (kind == K_RT || kind == K_HWND_RT) && ((idx >= 15 && idx <= 29) || idx == 47) ? find_obj(R[1], kind) : NULL;
    dispatch(kind, idx, name);
    if (rt && rt->drawing && !rt->error && (R[0] & 0x80000000u)) rt->error = (uint32_t)R[0];
    return 1;
}

/* d2d1.dll!D2D1CreateFactory(rcx factoryType, rdx riid, r8 pFactoryOptions, r9 ppIFactory): factoryType 0 (single-threaded) or 1 (multi-threaded) */
void ss_imp_D2D1CreateFactory(void)
{
    uint64_t factory_type = ss_arg(1), out = ss_arg(4);
    d2d_obj *f;

    if (factory_type > 1u || !R[2] || out == 0) {
        status(HR_INVALIDARG);
        return;
    }
    ss_st(out, 8, 0);
    if (!accepts_iid(K_FACTORY, R[2])) { status(HR_NOINTERFACE); return; }
    f = create(K_FACTORY, NULL, out);
    if (f) publish(f, out);
}

/* dwrite.dll!DWriteCreateFactory(rcx factoryType, rdx riid, r8 ppIFactory): factoryType 0 (shared) or 1 (isolated) */
void ss_imp_DWriteCreateFactory(void)
{
    uint64_t factory_type = ss_arg(1), out = ss_arg(3);
    d2d_obj *f;

    if (factory_type > 1u || !R[2] || out == 0) {
        status(HR_INVALIDARG);
        return;
    }
    ss_st(out, 8, 0);
    if (!accepts_iid(K_DWFACTORY, R[2])) { status(HR_NOINTERFACE); return; }
    f = create(K_DWFACTORY, NULL, out);
    if (f) publish(f, out);
}

uint64_t ss_d2d_live_count(void)
{
    return objs_n;
}
