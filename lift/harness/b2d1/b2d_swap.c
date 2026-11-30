/* Host-accelerated 2D BLContext implementation for Blend2D.dll (M4-B1).
 * Replaces upstream software libblend2d.a (159 C++ files) with pure C11 state tracking,
 * pure-C fast paths for opaque axis-aligned solid fills, and cropped-bbox synchronous
 * host Skia OffscreenCanvas 2D rasterization via env.fle_b2d_flush.
 *
 * Keeps the exact guest-visible BLContextImpl/BLContextState/BLContextVirt layout
 * expected by the lifted Agg2D wrapper in Blend2D.dll (base 0x4700000). */
#include "b2d_cmd.h"

#include <math.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef union {
    uint64_t u64[2];
    uint32_t u32[4];
    float f32[4];
    double f64[2];
} b2d1_xmm;

#if defined(__EMSCRIPTEN__) || defined(__wasm__)
extern _Thread_local unsigned char fle_ctx[] __attribute__((aligned(64)));
#define R (*(uint64_t (*)[16])(fle_ctx + 0x000))
#define X (*(b2d1_xmm (*)[16])(fle_ctx + 0x200))
extern void fle_b2d_flush(const B2dDrawCmd *cmd);
#else
extern uint64_t R[16];
extern b2d1_xmm X[16];
extern void fle_b2d_flush(const B2dDrawCmd *cmd) __attribute__((weak));
#endif

typedef struct {
    uint64_t va;
    void (*fn)(void);
} b2d1_fn_entry;

extern const b2d1_fn_entry fle_dispatch_table[];
extern const uint64_t fle_dispatch_count;

#define B2D1_BASE  UINT64_C(0x4700000)
#define B2D1_MAGIC UINT64_C(0xb2d1b2d1c0de0160)
#define VIRT_SLOTS 80u
#define BL_SUCCESS 0u
#define BL_ERROR_INVALID_VALUE 0x10002u

#define STYLE_INLINE_STOPS 32u

static void die(const char *what, uint64_t a, uint64_t b) __attribute__((noreturn));
static void die(const char *what, uint64_t a, uint64_t b) {
    fprintf(stderr, "fle: b2d1: %s %#llx %#llx\n", what, (unsigned long long)a, (unsigned long long)b);
    abort();
}

static inline void *G(uint64_t a) {
#if defined(__EMSCRIPTEN__) || defined(__wasm__)
    if (a >> 32) die("guest pointer above 4 GiB", a, 0);
#endif
    return (void *)(uintptr_t)a;
}

static inline uint64_t ld64(uint64_t a) { uint64_t v; memcpy(&v, G(a), 8); return v; }
static inline uint32_t ld32(uint64_t a) { uint32_t v; memcpy(&v, G(a), 4); return v; }
static inline int32_t  ldi32(uint64_t a) { int32_t v; memcpy(&v, G(a), 4); return v; }
static inline double   ldf64(uint64_t a) { double v; memcpy(&v, G(a), 8); return v; }
static inline void st64(uint64_t a, uint64_t v) { memcpy(G(a), &v, 8); }
static inline void st32(uint64_t a, uint32_t v) { memcpy(G(a), &v, 4); }

/* Exact x86-64 BLContextState layout read directly by the lifted Blend2D.dll Agg2D wrapper. */
typedef struct {
    uint64_t targetImage;                   /* 0x00 */
    double   targetW, targetH;              /* 0x08 */
    uint8_t  hints[8];                      /* 0x18 */
    uint8_t  compOp, fillRule, styleType[2];
    uint32_t savedStateCount;               /* 0x20 */
    double   globalAlpha;                   /* 0x28 */
    double   styleAlpha[2];                 /* 0x30 */
    uint8_t  startCap, endCap, join, transformOrder, reserved[4]; /* 0x40 */
    double   width, miterLimit, dashOffset; /* 0x48 */
    uint64_t dashArray[2];                  /* 0x60 */
    uint8_t  approx[32];                    /* 0x70 */
    double   meta[6], user[6], fin[6];      /* 0x90, 0xC0, 0xF0 */
} GuestState;

_Static_assert(sizeof(GuestState) == 0x120, "guest BLContextState is 0x120 bytes");
_Static_assert(__builtin_offsetof(GuestState, hints) == 0x18, "hints");
_Static_assert(__builtin_offsetof(GuestState, compOp) == 0x20, "compOp");
_Static_assert(__builtin_offsetof(GuestState, globalAlpha) == 0x28, "globalAlpha");
_Static_assert(__builtin_offsetof(GuestState, startCap) == 0x40, "startCap");
_Static_assert(__builtin_offsetof(GuestState, width) == 0x48, "width");
_Static_assert(__builtin_offsetof(GuestState, approx) == 0x70, "approx");
_Static_assert(__builtin_offsetof(GuestState, meta) == 0x90, "meta");
_Static_assert(__builtin_offsetof(GuestState, user) == 0xC0, "user");
_Static_assert(__builtin_offsetof(GuestState, fin) == 0xF0, "fin");

typedef struct {
    uint32_t kind;        /* B2D_OBJ_NULL, B2D_OBJ_RGBA32, or B2D_OBJ_GRADIENT */
    uint32_t rgba32;      /* 0xAARRGGBB */
    uint32_t grad_type;
    uint32_t grad_extend;
    uint32_t grad_nstops;
    double   grad_vals[6];
    double   grad_mat[6]; /* combined gradient->device matrix snapshotted at setStyle */
    B2dGradStop inline_stops[STYLE_INLINE_STOPS];
    B2dGradStop *heap_stops;
} StyleSlot;

typedef struct {
    uint64_t refCount, flags; /* impl - 0x10, impl - 0x08 */
    uint64_t virt;            /* impl + 0x00 */
    uint64_t state;           /* impl + 0x08 */
    uint32_t contextType, pad;/* impl + 0x10 */
    uint64_t magic;
    GuestState gs;
    uint64_t table[VIRT_SLOTS];
    uint8_t *pixels;
    int32_t  stride;
    int32_t  tw, th;
    uint32_t fmt;
    int      clipped;
    double   clip[4];         /* [x0, y0, x1, y1] in device pixels */
    StyleSlot st[2];          /* 0 = fill, 1 = stroke */
} Proxy;

_Static_assert(__builtin_offsetof(Proxy, virt) == 0x10 && __builtin_offsetof(Proxy, state) == 0x18, "impl at +0x10");

static Proxy *P_of(uint64_t impl) {
    Proxy *p = (Proxy *)((char *)G(impl) - 0x10);
    if (p->magic != B2D1_MAGIC) die("not a b2d1 context impl", impl, 0);
    return p;
}

typedef struct { unsigned slot; uint32_t rva; } SlotRva;
static const SlotRva slot_rva[] = {
    {0, 0x12f170},  {3, 0x12e8a0},  {19, 0x0f7c80}, {25, 0x0f4b10},
    {32, 0x0f15b0}, {33, 0x0f0ba0}, {34, 0x0f0360}, {35, 0x0ef980},
    {38, 0x0ef220}, {39, 0x0eeec0}, {45, 0x0eca70}, {46, 0x0ec670},
    {51, 0x0ea670}, {53, 0x0e9340}, {54, 0x0e8ae0}, {71, 0x12cf40},
    {72, 0x12d3a0},
};

static int dispatch_has(uint64_t va) {
    for (uint64_t i = 0; i < fle_dispatch_count; i++)
        if (fle_dispatch_table[i].va == va) return 1;
    return 0;
}

static void fill_table(Proxy *p) {
    static int checked;
    const size_t n = sizeof(slot_rva) / sizeof(slot_rva[0]);
    for (size_t i = 0; i < n; i++) {
        uint64_t va = B2D1_BASE + slot_rva[i].rva;
        if (!checked && !dispatch_has(va))
            die("swapped context function missing from fle_dispatch_table", va, 0);
        p->table[slot_rva[i].slot] = va;
    }
    checked = 1;
}

/* ---- 2D affine matrix math (Blend2D row-vector convention: p' = p * M) ---- */
static void mat_ident(double m[6]) {
    m[0] = 1.0; m[1] = 0.0;
    m[2] = 0.0; m[3] = 1.0;
    m[4] = 0.0; m[5] = 0.0;
}

/* dst = a * b (row-vector composition: apply a first, then b) */
static void mat_mul(double dst[6], const double a[6], const double b[6]) {
    double m00 = a[0] * b[0] + a[1] * b[2];
    double m01 = a[0] * b[1] + a[1] * b[3];
    double m10 = a[2] * b[0] + a[3] * b[2];
    double m11 = a[2] * b[1] + a[3] * b[3];
    double m20 = a[4] * b[0] + a[5] * b[2] + b[4];
    double m21 = a[4] * b[1] + a[5] * b[3] + b[5];
    dst[0] = m00; dst[1] = m01;
    dst[2] = m10; dst[3] = m11;
    dst[4] = m20; dst[5] = m21;
}

static uint32_t mat_apply_op(double a[6], uint32_t op, const double *d) {
    switch (op) {
    case B2D_XFORM_RESET:
        mat_ident(a);
        return BL_SUCCESS;
    case B2D_XFORM_ASSIGN:
        if (!d) return BL_ERROR_INVALID_VALUE;
        memcpy(a, d, 6u * sizeof(double));
        return BL_SUCCESS;
    case B2D_XFORM_TRANSLATE: {
        double x = d[0], y = d[1];
        a[4] += x * a[0] + y * a[2];
        a[5] += x * a[1] + y * a[3];
        return BL_SUCCESS;
    }
    case B2D_XFORM_SCALE: {
        double x = d[0], y = d[1];
        a[0] *= x; a[1] *= x;
        a[2] *= y; a[3] *= y;
        return BL_SUCCESS;
    }
    case B2D_XFORM_SKEW: {
        double xt = tan(d[0]), yt = tan(d[1]);
        double t00 = yt * a[2], t01 = yt * a[3];
        a[2] += xt * a[0];
        a[3] += xt * a[1];
        a[0] += t00;
        a[1] += t01;
        return BL_SUCCESS;
    }
    case B2D_XFORM_ROTATE:
    case B2D_XFORM_ROTATE_PT: {
        double as = sin(d[0]), ac = cos(d[0]);
        double t00 = as * a[2] + ac * a[0];
        double t01 = as * a[3] + ac * a[1];
        double t10 = ac * a[2] - as * a[0];
        double t11 = ac * a[3] - as * a[1];
        if (op == B2D_XFORM_ROTATE_PT) {
            double px = d[1], py = d[2];
            double tx = px - ac * px + as * py;
            double ty = py - as * px - ac * py;
            double t20 = tx * a[0] + ty * a[2] + a[4];
            double t21 = tx * a[1] + ty * a[3] + a[5];
            a[4] = t20;
            a[5] = t21;
        }
        a[0] = t00; a[1] = t01;
        a[2] = t10; a[3] = t11;
        return BL_SUCCESS;
    }
    case B2D_XFORM_TRANSFORM: {
        double b[6];
        memcpy(b, d, sizeof b);
        mat_mul(a, b, a);
        return BL_SUCCESS;
    }
    case B2D_XFORM_POST_TRANSLATE:
        a[4] += d[0];
        a[5] += d[1];
        return BL_SUCCESS;
    case B2D_XFORM_POST_SCALE: {
        double x = d[0], y = d[1];
        a[0] *= x; a[1] *= y;
        a[2] *= x; a[3] *= y;
        a[4] *= x; a[5] *= y;
        return BL_SUCCESS;
    }
    case B2D_XFORM_POST_SKEW: {
        double xt = tan(d[0]), yt = tan(d[1]);
        double t00 = a[1] * xt, t10 = a[3] * xt, t20 = a[5] * xt;
        a[1] += a[0] * yt;
        a[3] += a[2] * yt;
        a[5] += a[4] * yt;
        a[0] += t00;
        a[2] += t10;
        a[4] += t20;
        return BL_SUCCESS;
    }
    case B2D_XFORM_POST_ROTATE:
    case B2D_XFORM_POST_ROTATE_PT: {
        double as = sin(d[0]), ac = cos(d[0]);
        double t00 = a[0] * ac - a[1] * as;
        double t01 = a[0] * as + a[1] * ac;
        double t10 = a[2] * ac - a[3] * as;
        double t11 = a[2] * as + a[3] * ac;
        double t20 = a[4] * ac - a[5] * as;
        double t21 = a[4] * as + a[5] * ac;
        a[0] = t00; a[1] = t01;
        a[2] = t10; a[3] = t11;
        if (op == B2D_XFORM_POST_ROTATE_PT) {
            double px = d[1], py = d[2];
            a[4] = t20 + px - ac * px + as * py;
            a[5] = t21 + py - as * px - ac * py;
        } else {
            a[4] = t20;
            a[5] = t21;
        }
        return BL_SUCCESS;
    }
    case B2D_XFORM_POST_TRANSFORM: {
        double b[6];
        memcpy(b, d, sizeof b);
        mat_mul(a, a, b);
        return BL_SUCCESS;
    }
    default:
        return BL_ERROR_INVALID_VALUE;
    }
}

static inline uint32_t clamp_u8_f32(float v) {
    if (!(v > 0.0f)) return 0u;
    if (v >= 1.0f) return 255u;
    return (uint32_t)(v * 255.0f + 0.5f);
}

static inline uint32_t premul_prgb32(uint32_t rgba32, uint32_t fmt) {
    uint32_t a = rgba32 >> 24;
    uint32_t r = (rgba32 >> 16) & 0xFFu;
    uint32_t g = (rgba32 >>  8) & 0xFFu;
    uint32_t b =  rgba32        & 0xFFu;
    if (a == 0u) {
        r = g = b = 0u;
    } else if (a < 0xFFu) {
        r = (r * a + 127u) / 255u;
        g = (g * a + 127u) / 255u;
        b = (b * a + 127u) / 255u;
    }
    if (fmt == B2D_FMT_XRGB32) a = 0xFFu;
    return (a << 24) | (r << 16) | (g << 8) | b;
}

static void fill_solid_rect_cpu(Proxy *p, int32_t x0, int32_t y0, int32_t x1, int32_t y1, uint32_t rgba32) {
    if (x0 < 0) x0 = 0;
    if (y0 < 0) y0 = 0;
    if (x1 > p->tw) x1 = p->tw;
    if (y1 > p->th) y1 = p->th;
    if (x0 >= x1 || y0 >= y1) return;
    if (p->fmt == B2D_FMT_A8) {
        uint8_t av = (uint8_t)(rgba32 >> 24);
        size_t span = (size_t)(x1 - x0);
        for (int32_t y = y0; y < y1; y++) {
            uint8_t *row = p->pixels + (intptr_t)y * (intptr_t)p->stride + x0;
            memset(row, av, span);
        }
        return;
    }
    uint32_t px = premul_prgb32(rgba32, p->fmt);
    int32_t w = x1 - x0;
    for (int32_t y = y0; y < y1; y++) {
        uint32_t *row = (uint32_t *)(p->pixels + (intptr_t)y * (intptr_t)p->stride) + x0;
        for (int32_t x = 0; x < w; x++) row[x] = px;
    }
}

static inline int is_int_exact(double v) {
    double r = floor(v);
    return v == r && v >= -1e7 && v <= 1e7;
}

static inline int is_translate_only(const double m[6]) {
    return m[0] == 1.0 && m[1] == 0.0 && m[2] == 0.0 && m[3] == 1.0;
}

/* ---- Transform-aware local->device bounding box computation ---- */
typedef struct {
    double x0, y0, x1, y1;
    int valid;
} DBox;

static void dbox_init(DBox *b) {
    b->x0 = 1e30; b->y0 = 1e30;
    b->x1 = -1e30; b->y1 = -1e30;
    b->valid = 0;
}

static void dbox_add_pt(DBox *b, double x, double y) {
    if (!isfinite(x) || !isfinite(y)) return;
    if (!b->valid) {
        b->x0 = b->x1 = x;
        b->y0 = b->y1 = y;
        b->valid = 1;
    } else {
        if (x < b->x0) b->x0 = x;
        if (x > b->x1) b->x1 = x;
        if (y < b->y0) b->y0 = y;
        if (y > b->y1) b->y1 = y;
    }
}

static void dbox_add_rect(DBox *b, double x0, double y0, double x1, double y1) {
    double t;
    if (x1 < x0) { t = x0; x0 = x1; x1 = t; }
    if (y1 < y0) { t = y0; y0 = y1; y1 = t; }
    dbox_add_pt(b, x0, y0);
    dbox_add_pt(b, x1, y1);
}

static void dbox_xform(DBox *dst, const DBox *src, const double m[6]) {
    dbox_init(dst);
    if (!src->valid) return;
    double xs[2] = { src->x0, src->x1 };
    double ys[2] = { src->y0, src->y1 };
    for (int i = 0; i < 2; i++) {
        for (int j = 0; j < 2; j++) {
            double x = xs[i], y = ys[j];
            dbox_add_pt(dst, x * m[0] + y * m[2] + m[4], x * m[1] + y * m[3] + m[5]);
        }
    }
}

static int geom_local_bounds(uint32_t gt, uint64_t data, DBox *lb,
                             uint32_t *out_ptr, uint32_t *out_aux, uint32_t *out_cnt) {
    dbox_init(lb);
    *out_ptr = (uint32_t)data;
    *out_aux = 0u;
    *out_cnt = 0u;
    switch (gt) {
    case B2D_GEOM_BOXI:
        dbox_add_rect(lb, (double)ldi32(data), (double)ldi32(data + 4),
                      (double)ldi32(data + 8), (double)ldi32(data + 12));
        return 1;
    case B2D_GEOM_BOXD:
        dbox_add_rect(lb, ldf64(data), ldf64(data + 8), ldf64(data + 16), ldf64(data + 24));
        return 1;
    case B2D_GEOM_RECTI: {
        double x = (double)ldi32(data), y = (double)ldi32(data + 4);
        double w = (double)ldi32(data + 8), h = (double)ldi32(data + 12);
        if (w <= 0.0 || h <= 0.0) return 0;
        dbox_add_rect(lb, x, y, x + w, y + h);
        return 1;
    }
    case B2D_GEOM_RECTD: {
        double x = ldf64(data), y = ldf64(data + 8), w = ldf64(data + 16), h = ldf64(data + 24);
        if (!(w > 0.0) || !(h > 0.0)) return 0;
        dbox_add_rect(lb, x, y, x + w, y + h);
        return 1;
    }
    case B2D_GEOM_CIRCLE: {
        double cx = ldf64(data), cy = ldf64(data + 8), r = fabs(ldf64(data + 16));
        dbox_add_rect(lb, cx - r, cy - r, cx + r, cy + r);
        return 1;
    }
    case B2D_GEOM_ELLIPSE: {
        double cx = ldf64(data), cy = ldf64(data + 8);
        double rx = fabs(ldf64(data + 16)), ry = fabs(ldf64(data + 24));
        dbox_add_rect(lb, cx - rx, cy - ry, cx + rx, cy + ry);
        return 1;
    }
    case B2D_GEOM_ROUND_RECT: {
        double x = ldf64(data), y = ldf64(data + 8), w = ldf64(data + 16), h = ldf64(data + 24);
        if (!(w > 0.0) || !(h > 0.0)) return 0;
        dbox_add_rect(lb, x, y, x + w, y + h);
        return 1;
    }
    case B2D_GEOM_ARC:
    case B2D_GEOM_CHORD:
    case B2D_GEOM_PIE: {
        double cx = ldf64(data), cy = ldf64(data + 8);
        double rx = fabs(ldf64(data + 16)), ry = fabs(ldf64(data + 24));
        dbox_add_rect(lb, cx - rx, cy - ry, cx + rx, cy + ry);
        return 1;
    }
    case B2D_GEOM_LINE:
        dbox_add_pt(lb, ldf64(data), ldf64(data + 8));
        dbox_add_pt(lb, ldf64(data + 16), ldf64(data + 24));
        return 1;
    case B2D_GEOM_TRIANGLE:
        dbox_add_pt(lb, ldf64(data), ldf64(data + 8));
        dbox_add_pt(lb, ldf64(data + 16), ldf64(data + 24));
        dbox_add_pt(lb, ldf64(data + 32), ldf64(data + 40));
        return 1;
    case B2D_GEOM_POLYLINEI:
    case B2D_GEOM_POLYGONI: {
        uint64_t ptr = ld64(data), n = ld64(data + 8);
        if (!ptr || !n) return 0;
        *out_ptr = (uint32_t)ptr;
        *out_cnt = (uint32_t)n;
        const int32_t *pts = (const int32_t *)G(ptr);
        for (uint64_t i = 0; i < n; i++) dbox_add_pt(lb, (double)pts[2 * i], (double)pts[2 * i + 1]);
        return lb->valid;
    }
    case B2D_GEOM_POLYLINED:
    case B2D_GEOM_POLYGOND: {
        uint64_t ptr = ld64(data), n = ld64(data + 8);
        if (!ptr || !n) return 0;
        *out_ptr = (uint32_t)ptr;
        *out_cnt = (uint32_t)n;
        const double *pts = (const double *)G(ptr);
        for (uint64_t i = 0; i < n; i++) dbox_add_pt(lb, pts[2 * i], pts[2 * i + 1]);
        return lb->valid;
    }
    case B2D_GEOM_ARRAY_VIEW_BOXI: {
        uint64_t ptr = ld64(data), n = ld64(data + 8);
        if (!ptr || !n) return 0;
        *out_ptr = (uint32_t)ptr;
        *out_cnt = (uint32_t)n;
        const int32_t *v = (const int32_t *)G(ptr);
        for (uint64_t i = 0; i < n; i++)
            dbox_add_rect(lb, (double)v[4 * i], (double)v[4 * i + 1], (double)v[4 * i + 2], (double)v[4 * i + 3]);
        return lb->valid;
    }
    case B2D_GEOM_ARRAY_VIEW_BOXD: {
        uint64_t ptr = ld64(data), n = ld64(data + 8);
        if (!ptr || !n) return 0;
        *out_ptr = (uint32_t)ptr;
        *out_cnt = (uint32_t)n;
        const double *v = (const double *)G(ptr);
        for (uint64_t i = 0; i < n; i++)
            dbox_add_rect(lb, v[4 * i], v[4 * i + 1], v[4 * i + 2], v[4 * i + 3]);
        return lb->valid;
    }
    case B2D_GEOM_ARRAY_VIEW_RECTI: {
        uint64_t ptr = ld64(data), n = ld64(data + 8);
        if (!ptr || !n) return 0;
        *out_ptr = (uint32_t)ptr;
        *out_cnt = (uint32_t)n;
        const int32_t *v = (const int32_t *)G(ptr);
        for (uint64_t i = 0; i < n; i++) {
            if (v[4 * i + 2] > 0 && v[4 * i + 3] > 0)
                dbox_add_rect(lb, (double)v[4 * i], (double)v[4 * i + 1],
                              (double)(v[4 * i] + v[4 * i + 2]), (double)(v[4 * i + 1] + v[4 * i + 3]));
        }
        return lb->valid;
    }
    case B2D_GEOM_ARRAY_VIEW_RECTD: {
        uint64_t ptr = ld64(data), n = ld64(data + 8);
        if (!ptr || !n) return 0;
        *out_ptr = (uint32_t)ptr;
        *out_cnt = (uint32_t)n;
        const double *v = (const double *)G(ptr);
        for (uint64_t i = 0; i < n; i++) {
            if (v[4 * i + 2] > 0.0 && v[4 * i + 3] > 0.0)
                dbox_add_rect(lb, v[4 * i], v[4 * i + 1],
                              v[4 * i] + v[4 * i + 2], v[4 * i + 1] + v[4 * i + 3]);
        }
        return lb->valid;
    }
    case B2D_GEOM_PATH: {
        uint64_t impl = ld64(data);
        if (!impl) return 0;
        uint64_t cmd_va = ld64(impl + 0), vtx_va = ld64(impl + 8), n = ld64(impl + 16);
        if (!cmd_va || !vtx_va || !n) return 0;
        *out_ptr = (uint32_t)cmd_va;
        *out_aux = (uint32_t)vtx_va;
        *out_cnt = (uint32_t)n;
        const uint8_t *cmds = (const uint8_t *)G(cmd_va);
        const double  *vtxs = (const double *)G(vtx_va);
        for (uint64_t i = 0; i < n; i++) {
            if (cmds[i] <= 4u) dbox_add_pt(lb, vtxs[2 * i], vtxs[2 * i + 1]);
        }
        return lb->valid;
    }
    default:
        return 0;
    }
}

static void dispatch_draw(Proxy *p, int is_stroke, int use_inline_rgba, uint32_t inline_rgba,
                          int is_fill_all, uint32_t geom_type, uint64_t geom_data) {
    const unsigned slot = is_stroke ? 1u : 0u;
    const StyleSlot *st = &p->st[slot];
    uint32_t eff_style_type;
    uint32_t eff_rgba = 0u;
    double eff_style_alpha = 1.0;

    if (p->tw <= 0 || p->th <= 0 || !p->pixels) return;
    if (p->gs.compOp == B2D_COMP_DST_COPY) return;
    if (use_inline_rgba) {
        eff_style_type = B2D_OBJ_RGBA32;
        eff_rgba = inline_rgba;
        eff_style_alpha = 1.0;
    } else {
        eff_style_type = st->kind;
        eff_rgba = st->rgba32;
        eff_style_alpha = p->gs.styleAlpha[slot];
        if (eff_style_type == B2D_OBJ_NULL && p->gs.compOp != B2D_COMP_CLEAR) return;
    }
    if (p->gs.compOp == B2D_COMP_SRC_OVER &&
        ((eff_style_type == B2D_OBJ_RGBA32 && (eff_rgba >> 24) == 0u) ||
         p->gs.globalAlpha <= 0.0 || eff_style_alpha <= 0.0)) {
        return;
    }

    /* Compute cropped device-space bounding box */
    double dx0, dy0, dx1, dy1;
    uint32_t gptr = 0u, gaux = 0u, gcnt = 0u;
    int opaque_cover = 0;

    if (is_fill_all) {
        dx0 = p->clip[0]; dy0 = p->clip[1];
        dx1 = p->clip[2]; dy1 = p->clip[3];
        if (p->gs.compOp == B2D_COMP_SRC_COPY || p->gs.compOp == B2D_COMP_CLEAR ||
            (p->gs.compOp == B2D_COMP_SRC_OVER && eff_style_type == B2D_OBJ_RGBA32 &&
             (eff_rgba >> 24) == 0xFFu && p->gs.globalAlpha >= 1.0 && !p->clipped)) {
            opaque_cover = 1;
        }
        /* Pure-C fast path for opaque/SRC_COPY fillAll with exact integer clip */
        if ((p->gs.compOp == B2D_COMP_SRC_COPY ||
             (p->gs.compOp == B2D_COMP_SRC_OVER && (eff_rgba >> 24) == 0xFFu && p->gs.globalAlpha >= 1.0)) &&
            eff_style_type == B2D_OBJ_RGBA32 &&
            is_int_exact(dx0) && is_int_exact(dy0) && is_int_exact(dx1) && is_int_exact(dy1)) {
            uint32_t c = eff_rgba;
            if (p->gs.globalAlpha < 1.0) {
                uint32_t a = (uint32_t)((double)(c >> 24) * p->gs.globalAlpha + 0.5);
                if (a > 255u) a = 255u;
                c = (a << 24) | (c & 0x00FFFFFFu);
            }
            fill_solid_rect_cpu(p, (int32_t)dx0, (int32_t)dy0, (int32_t)dx1, (int32_t)dy1, c);
            return;
        }
    } else {
        DBox lb, db;
        if (!geom_local_bounds(geom_type, geom_data, &lb, &gptr, &gaux, &gcnt)) return;

        /* Pure-C fast path for opaque integer axis-aligned solid rectangle fills */
        if (!is_stroke && eff_style_type == B2D_OBJ_RGBA32 &&
            (geom_type == B2D_GEOM_BOXI || geom_type == B2D_GEOM_RECTI ||
             geom_type == B2D_GEOM_BOXD || geom_type == B2D_GEOM_RECTD) &&
            is_translate_only(p->gs.fin) &&
            (p->gs.compOp == B2D_COMP_SRC_COPY ||
             (p->gs.compOp == B2D_COMP_SRC_OVER && (eff_rgba >> 24) == 0xFFu &&
              p->gs.globalAlpha >= 1.0 && eff_style_alpha >= 1.0))) {
            double rx0 = lb.x0 + p->gs.fin[4];
            double ry0 = lb.y0 + p->gs.fin[5];
            double rx1 = lb.x1 + p->gs.fin[4];
            double ry1 = lb.y1 + p->gs.fin[5];
            if (is_int_exact(rx0) && is_int_exact(ry0) && is_int_exact(rx1) && is_int_exact(ry1) &&
                is_int_exact(p->clip[0]) && is_int_exact(p->clip[1]) &&
                is_int_exact(p->clip[2]) && is_int_exact(p->clip[3])) {
                if (rx0 < p->clip[0]) rx0 = p->clip[0];
                if (ry0 < p->clip[1]) ry0 = p->clip[1];
                if (rx1 > p->clip[2]) rx1 = p->clip[2];
                if (ry1 > p->clip[3]) ry1 = p->clip[3];
                uint32_t c = eff_rgba;
                double a_mul = p->gs.globalAlpha * eff_style_alpha;
                if (a_mul < 1.0) {
                    uint32_t a = (uint32_t)((double)(c >> 24) * a_mul + 0.5);
                    if (a > 255u) a = 255u;
                    c = (a << 24) | (c & 0x00FFFFFFu);
                }
                fill_solid_rect_cpu(p, (int32_t)rx0, (int32_t)ry0, (int32_t)rx1, (int32_t)ry1, c);
                return;
            }
        }

        dbox_xform(&db, &lb, p->gs.fin);
        if (!db.valid) return;
        double pad = 2.0;
        if (is_stroke) {
            double sx = hypot(p->gs.fin[0], p->gs.fin[1]);
            double sy = hypot(p->gs.fin[2], p->gs.fin[3]);
            double sm = sx > sy ? sx : sy;
            double ml = p->gs.join <= 2u ? (p->gs.miterLimit > 1.0 ? p->gs.miterLimit : 1.0) : 1.0;
            pad += ceil(p->gs.width * sm * ml * 0.5) + 2.0;
        }
        dx0 = floor(db.x0 - pad);
        dy0 = floor(db.y0 - pad);
        dx1 = ceil(db.x1 + pad);
        dy1 = ceil(db.y1 + pad);
        /* Intersect with clip box */
        if (dx0 < floor(p->clip[0])) dx0 = floor(p->clip[0]);
        if (dy0 < floor(p->clip[1])) dy0 = floor(p->clip[1]);
        if (dx1 > ceil(p->clip[2]))  dx1 = ceil(p->clip[2]);
        if (dy1 > ceil(p->clip[3]))  dy1 = ceil(p->clip[3]);
    }

    int32_t bx0 = dx0 < 0.0 ? 0 : (dx0 > (double)p->tw ? p->tw : (int32_t)dx0);
    int32_t by0 = dy0 < 0.0 ? 0 : (dy0 > (double)p->th ? p->th : (int32_t)dy0);
    int32_t bx1 = dx1 < 0.0 ? 0 : (dx1 > (double)p->tw ? p->tw : (int32_t)dx1);
    int32_t by1 = dy1 < 0.0 ? 0 : (dy1 > (double)p->th ? p->th : (int32_t)dy1);
    if (bx0 >= bx1 || by0 >= by1) return;

    B2dDrawCmd cmd;
    memset(&cmd, 0, sizeof cmd);
    cmd.magic = B2D_CMD_MAGIC;
    cmd.flags = (is_stroke ? B2D_CMD_FLAG_STROKE : 0u) |
                (p->clipped ? B2D_CMD_FLAG_CLIPPED : 0u) |
                (is_fill_all ? B2D_CMD_FLAG_FILL_ALL : 0u) |
                (opaque_cover ? B2D_CMD_FLAG_OPAQUE_COVER : 0u);
    cmd.dst_ptr = (uint32_t)(uintptr_t)p->pixels;
    cmd.stride = p->stride;
    cmd.target_w = (uint32_t)p->tw;
    cmd.target_h = (uint32_t)p->th;
    cmd.fmt = p->fmt;
    cmd.comp_op = p->gs.compOp;
    cmd.bx0 = bx0; cmd.by0 = by0; cmd.bx1 = bx1; cmd.by1 = by1;
    cmd.fill_rule = p->gs.fillRule;
    cmd.stroke_cap = p->gs.startCap;
    cmd.stroke_join = p->gs.join;
    cmd.style_type = eff_style_type;
    cmd.rgba32 = eff_rgba;
    if (eff_style_type == B2D_OBJ_GRADIENT) {
        const B2dGradStop *stops = st->heap_stops ? st->heap_stops : st->inline_stops;
        cmd.grad_type = st->grad_type;
        cmd.grad_extend = st->grad_extend;
        cmd.grad_nstops = st->grad_nstops;
        cmd.grad_stops_ptr = (uint32_t)(uintptr_t)stops;
        memcpy(cmd.grad_vals, st->grad_vals, sizeof cmd.grad_vals);
        memcpy(cmd.grad_mat, st->grad_mat, sizeof cmd.grad_mat);
    }
    cmd.geom_type = geom_type;
    cmd.geom_ptr = gptr;
    cmd.geom_aux_ptr = gaux;
    cmd.geom_count = gcnt;
    cmd.global_alpha = p->gs.globalAlpha;
    cmd.style_alpha = eff_style_alpha;
    cmd.stroke_width = p->gs.width;
    cmd.miter_limit = p->gs.miterLimit;
    memcpy(cmd.clip_rect, p->clip, sizeof cmd.clip_rect);
    memcpy(cmd.fin, p->gs.fin, sizeof cmd.fin);

#if defined(__EMSCRIPTEN__) || defined(__wasm__)
    fle_b2d_flush(&cmd);
#else
    if (fle_b2d_flush) fle_b2d_flush(&cmd);
#endif
}

/* ---- The 18 swapped Blend2D.dll entries (MS x64 lifted ABI) ---- */
#define RET(x) (R[0] = (uint32_t)(x))

void fle_swap_ctx_init_as(void) {
    uint64_t self = R[1], image = R[2];
    if (!image) die("blContextInitAs with no image", 0, 0);
    uint64_t im = ld64(image);
    if (!im) die("blContextInitAs: image has no impl", image, 0);

    void *pixels = G(ld64(im + 0));
    int32_t stride = (int32_t)(int64_t)ld64(im + 8);
    int32_t w = (int32_t)ld32(im + 0x10);
    int32_t h = (int32_t)ld32(im + 0x14);
    uint32_t fmt = *(const uint8_t *)G(im + 0x18);
    if (w <= 0 || h <= 0 || !pixels || fmt == B2D_FMT_NONE || fmt > B2D_FMT_A8) {
        RET(BL_ERROR_INVALID_VALUE);
        return;
    }

    size_t sz = (sizeof(Proxy) + 15u) & ~(size_t)15u;
    Proxy *p = (Proxy *)aligned_alloc(16, sz);
    if (!p) die("out of memory", sz, 0);
    memset(p, 0, sizeof *p);

    p->refCount = 1u;
    p->flags = 0x21u;
    p->contextType = B2D_CTX_TYPE_RASTER;
    p->magic = B2D1_MAGIC;
    p->pixels = (uint8_t *)pixels;
    p->stride = stride;
    p->tw = w;
    p->th = h;
    p->fmt = fmt;

    p->gs.targetW = (double)w;
    p->gs.targetH = (double)h;
    p->gs.compOp = B2D_COMP_SRC_OVER;
    p->gs.fillRule = B2D_FILL_NON_ZERO;
    p->gs.styleType[0] = B2D_OBJ_NULL;
    p->gs.styleType[1] = B2D_OBJ_NULL;
    p->gs.globalAlpha = 1.0;
    p->gs.styleAlpha[0] = 1.0;
    p->gs.styleAlpha[1] = 1.0;
    p->gs.width = 1.0;
    p->gs.miterLimit = 4.0;
    {
        double tol[3] = { 0.20, 0.05, 0.414213562 };
        memcpy(p->gs.approx + 8, tol, sizeof tol);
    }
    mat_ident(p->gs.meta);
    mat_ident(p->gs.user);
    mat_ident(p->gs.fin);

    p->clipped = 0;
    p->clip[0] = 0.0; p->clip[1] = 0.0;
    p->clip[2] = (double)w; p->clip[3] = (double)h;
    p->st[0].kind = B2D_OBJ_NULL;
    p->st[1].kind = B2D_OBJ_NULL;

    fill_table(p);
    p->virt = (uint64_t)(uintptr_t)&p->table[0];
    p->state = (uint64_t)(uintptr_t)&p->gs;

    uint64_t impl = (uint64_t)(uintptr_t)&p->virt;
    st64(self, impl);
    st32(self + 8, 0u);
    st32(self + 12, B2D_CTX_INFO_BITS);
    RET(BL_SUCCESS);
}

void fle_swap_ctx_destroy(void) {
    Proxy *p = P_of(R[1]);
    free(p->st[0].heap_stops);
    free(p->st[1].heap_stops);
    p->magic = 0;
    free(p);
    RET(BL_SUCCESS);
}

void fle_swap_ctx_apply_transform_op(void) {
    Proxy *p = P_of(R[1]);
    uint32_t op = (uint32_t)R[2];
    const double *data = R[8] ? (const double *)G(R[8]) : NULL;
    uint32_t rc = mat_apply_op(p->gs.user, op, data);
    if (rc == BL_SUCCESS) mat_mul(p->gs.fin, p->gs.user, p->gs.meta);
    RET(rc);
}

void fle_swap_ctx_set_hint(void) {
    Proxy *p = P_of(R[1]);
    uint32_t hint = (uint32_t)R[2];
    uint32_t val = (uint32_t)R[8];
    if (hint < 3u) p->gs.hints[hint] = (uint8_t)val;
    RET(BL_SUCCESS);
}

void fle_swap_ctx_set_style(void) {
    Proxy *p = P_of(R[1]);
    uint32_t slot = (uint32_t)R[2];
    uint64_t style = R[8];
    uint32_t tmode = (uint32_t)R[9];
    if (slot > 1u) { RET(BL_ERROR_INVALID_VALUE); return; }

    StyleSlot *st = &p->st[slot];
    free(st->heap_stops);
    st->heap_stops = NULL;
    st->grad_nstops = 0u;

    uint32_t info = ld32(style + 12);
    uint32_t type = (info & 0x80000000u) ? ((info >> 22) & 0x7Fu) : B2D_OBJ_RGBA;

    if (type == B2D_OBJ_RGBA) {
        float rgba[4];
        memcpy(rgba, G(style), sizeof rgba);
        st->kind = B2D_OBJ_RGBA32;
        st->rgba32 = (clamp_u8_f32(rgba[3]) << 24) |
                     (clamp_u8_f32(rgba[0]) << 16) |
                     (clamp_u8_f32(rgba[1]) <<  8) |
                      clamp_u8_f32(rgba[2]);
        p->gs.styleType[slot] = B2D_OBJ_RGBA;
        RET(BL_SUCCESS);
        return;
    }
    if (type == B2D_OBJ_RGBA32) {
        st->kind = B2D_OBJ_RGBA32;
        st->rgba32 = ld32(style);
        p->gs.styleType[slot] = B2D_OBJ_RGBA;
        RET(BL_SUCCESS);
        return;
    }
    if (type == B2D_OBJ_RGBA64) {
        uint64_t v = ld64(style);
        st->kind = B2D_OBJ_RGBA32;
        st->rgba32 = (uint32_t)(((v >> 56) << 24) | (((v >> 40) & 0xFFu) << 16) |
                                (((v >> 24) & 0xFFu) << 8) | ((v >> 8) & 0xFFu));
        p->gs.styleType[slot] = B2D_OBJ_RGBA;
        RET(BL_SUCCESS);
        return;
    }
    if (type == B2D_OBJ_GRADIENT) {
        uint64_t impl = ld64(style);
        if (impl) {
            uint32_t gtype = (info >> 16) & 0x3Fu;
            uint32_t extend = (info >> 12) & 0x0Fu;
            uint64_t stops_va = ld64(impl + 0);
            uint64_t nstops = ld64(impl + 8);
            double gmat[6];
            memcpy(gmat, G(impl + 0x18), sizeof gmat);
            memcpy(st->grad_vals, G(impl + 0x48), sizeof st->grad_vals);
            if (tmode == 0u)      mat_mul(st->grad_mat, gmat, p->gs.fin);
            else if (tmode == 1u) mat_mul(st->grad_mat, gmat, p->gs.meta);
            else                  memcpy(st->grad_mat, gmat, sizeof gmat);

            st->kind = B2D_OBJ_GRADIENT;
            st->grad_type = gtype;
            st->grad_extend = extend;
            if (nstops > 0u && stops_va) {
                uint32_t n = nstops > 1024u ? 1024u : (uint32_t)nstops;
                B2dGradStop *dst = st->inline_stops;
                if (n > STYLE_INLINE_STOPS) {
                    st->heap_stops = (B2dGradStop *)malloc((size_t)n * sizeof(B2dGradStop));
                    if (st->heap_stops) dst = st->heap_stops;
                    else n = STYLE_INLINE_STOPS;
                }
                memcpy(dst, G(stops_va), (size_t)n * sizeof(B2dGradStop));
                st->grad_nstops = n;
            }
            p->gs.styleType[slot] = B2D_OBJ_GRADIENT;
            RET(BL_SUCCESS);
            return;
        }
    }
    st->kind = B2D_OBJ_NULL;
    p->gs.styleType[slot] = B2D_OBJ_NULL;
    RET(BL_SUCCESS);
}

void fle_swap_ctx_set_global_alpha(void) {
    Proxy *p = P_of(R[1]);
    double a = X[1].f64[0];
    if (!(a >= 0.0)) a = 0.0;
    else if (a > 1.0) a = 1.0;
    p->gs.globalAlpha = a;
    RET(BL_SUCCESS);
}

void fle_swap_ctx_set_comp_op(void) {
    Proxy *p = P_of(R[1]);
    uint32_t op = (uint32_t)R[2];
    if (op > B2D_COMP_MAX) { RET(BL_ERROR_INVALID_VALUE); return; }
    p->gs.compOp = (uint8_t)op;
    RET(BL_SUCCESS);
}

void fle_swap_ctx_set_fill_rule(void) {
    Proxy *p = P_of(R[1]);
    uint32_t fr = (uint32_t)R[2];
    if (fr > B2D_FILL_EVEN_ODD) { RET(BL_ERROR_INVALID_VALUE); return; }
    p->gs.fillRule = (uint8_t)fr;
    RET(BL_SUCCESS);
}

void fle_swap_ctx_set_stroke_width(void) {
    Proxy *p = P_of(R[1]);
    p->gs.width = X[1].f64[0];
    RET(BL_SUCCESS);
}

void fle_swap_ctx_set_stroke_caps(void) {
    Proxy *p = P_of(R[1]);
    uint32_t cap = (uint32_t)R[2];
    p->gs.startCap = (uint8_t)cap;
    p->gs.endCap = (uint8_t)cap;
    RET(BL_SUCCESS);
}

void fle_swap_ctx_set_stroke_join(void) {
    Proxy *p = P_of(R[1]);
    p->gs.join = (uint8_t)(uint32_t)R[2];
    RET(BL_SUCCESS);
}

void fle_swap_ctx_clip_to_rect_d(void) {
    Proxy *p = P_of(R[1]);
    double rc[4];
    memcpy(rc, G(R[2]), sizeof rc);
    DBox lb, db;
    dbox_init(&lb);
    if (rc[2] > 0.0 && rc[3] > 0.0)
        dbox_add_rect(&lb, rc[0], rc[1], rc[0] + rc[2], rc[1] + rc[3]);
    dbox_xform(&db, &lb, p->gs.fin);
    if (!db.valid) {
        p->clip[0] = p->clip[1] = p->clip[2] = p->clip[3] = 0.0;
    } else {
        if (db.x0 > p->clip[0]) p->clip[0] = db.x0;
        if (db.y0 > p->clip[1]) p->clip[1] = db.y0;
        if (db.x1 < p->clip[2]) p->clip[2] = db.x1;
        if (db.y1 < p->clip[3]) p->clip[3] = db.y1;
        if (p->clip[2] < p->clip[0]) p->clip[2] = p->clip[0];
        if (p->clip[3] < p->clip[1]) p->clip[3] = p->clip[1];
    }
    p->clipped = 1;
    RET(BL_SUCCESS);
}

void fle_swap_ctx_restore_clipping(void) {
    Proxy *p = P_of(R[1]);
    p->clipped = 0;
    p->clip[0] = 0.0;
    p->clip[1] = 0.0;
    p->clip[2] = (double)p->tw;
    p->clip[3] = (double)p->th;
    RET(BL_SUCCESS);
}

void fle_swap_ctx_fill_all_rgba32(void) {
    Proxy *p = P_of(R[1]);
    dispatch_draw(p, 0, 1, (uint32_t)R[2], 1, B2D_GEOM_NONE, 0u);
    RET(BL_SUCCESS);
}

void fle_swap_ctx_fill_geometry(void) {
    Proxy *p = P_of(R[1]);
    dispatch_draw(p, 0, 0, 0u, 0, (uint32_t)R[2], R[8]);
    RET(BL_SUCCESS);
}

void fle_swap_ctx_fill_geometry_rgba32(void) {
    Proxy *p = P_of(R[1]);
    dispatch_draw(p, 0, 1, (uint32_t)R[9], 0, (uint32_t)R[2], R[8]);
    RET(BL_SUCCESS);
}

void fle_swap_ctx_stroke_geometry(void) {
    Proxy *p = P_of(R[1]);
    dispatch_draw(p, 1, 0, 0u, 0, (uint32_t)R[2], R[8]);
    RET(BL_SUCCESS);
}

void fle_swap_ctx_stroke_geometry_rgba32(void) {
    Proxy *p = P_of(R[1]);
    dispatch_draw(p, 1, 1, (uint32_t)R[9], 0, (uint32_t)R[2], R[8]);
    RET(BL_SUCCESS);
}
