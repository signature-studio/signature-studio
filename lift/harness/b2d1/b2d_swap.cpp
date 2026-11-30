/* Native WASM SIMD BLContext implementation for Blend2D.dll (Decision 0160, Zero-Copy L-107).
 *
 * Replaces the 18 Blend2D.dll context entries (blContextInitAs + 17 BLContextVirt slots) with
 * upstream Blend2D 0.11.1 (libblend2d.a) compiled directly with bare clang++ -O3 -msimd128.
 * Renders 100% inside WASM linear memory with zero JS<->WASM pixel transfers.
 *
 * Calling convention (MS x64 lifted): args in R[1], R[2], R[8], R[9] and X[1..3], result in R[0]. */
#include <blend2d.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

extern "C" {
typedef union {
    uint64_t u64[2];
    uint32_t u32[4];
    float f32[4];
    double f64[2];
} b2d1_xmm;

alignas(64) extern thread_local unsigned char fle_ctx[];
#define R (*(uint64_t (*)[16])(fle_ctx + 0x000))
#define X (*(b2d1_xmm (*)[16])(fle_ctx + 0x200))

typedef struct {
    uint64_t va;
    void (*fn)(void);
} b2d1_fn_entry;
extern const b2d1_fn_entry fle_dispatch_table[];
extern const uint64_t fle_dispatch_count;

extern uint64_t fle_loop_count __attribute__((weak));
extern uint64_t fle_loop_limit __attribute__((weak));
void fle_loop_slice(void) __attribute__((weak));
unsigned fle_thread_current(void) __attribute__((weak));
int fle_thread_switch(void) __attribute__((weak));
}

#define B2D1_BASE UINT64_C(0x4700000)

/* #1375 (patch b2d4-tick.patch): row work tick inside long fills shares the lifted-loop scheduler budget. */
extern "C" void fle_b2d_tick(uint32_t units) {
    fle_loop_count += units;
    if (fle_loop_count >= fle_loop_limit && fle_loop_slice) fle_loop_slice();
}

/* Re-entrant cooperative-thread guard across fle_b2d_tick yields. */
static const unsigned B2D_NO_OWNER = 0xffffffffu;
static unsigned b2d_owner = B2D_NO_OWNER, b2d_holds;
struct B2dEntry {
    B2dEntry() {
        unsigned me = fle_thread_current ? fle_thread_current() : 0u;
        if (b2d_holds && b2d_owner == me) {
            b2d_holds++;
            return;
        }
        while (b2d_holds && fle_thread_switch) fle_thread_switch();
        b2d_owner = me;
        b2d_holds = 1;
    }
    ~B2dEntry() {
        if (--b2d_holds == 0) b2d_owner = B2D_NO_OWNER;
    }
};

[[noreturn]] static void die(const char *what, uint64_t a = 0, uint64_t b = 0) {
    fprintf(stderr, "fle: b2d1: %s %#llx %#llx\n", what, (unsigned long long)a, (unsigned long long)b);
    abort();
}

static inline void *G(uint64_t a) {
    if (sizeof(void *) == 4 && (a >> 32)) die("guest pointer above 4 GiB", a);
    return (void *)(uintptr_t)a;
}
static inline uint64_t ld64(uint64_t a) {
    uint64_t v;
    memcpy(&v, G(a), 8);
    return v;
}
static inline uint32_t ld32(uint64_t a) {
    uint32_t v;
    memcpy(&v, G(a), 4);
    return v;
}
static inline void st64(uint64_t a, uint64_t v) { memcpy(G(a), &v, 8); }
static inline void st32(uint64_t a, uint32_t v) { memcpy(G(a), &v, 4); }

/* Exact x86-64 BLContextState layout read directly by the lifted Blend2D.dll Agg2D wrapper. */
struct GuestState {
    uint64_t targetImage;                         /* 0x00 */
    double targetW, targetH;                      /* 0x08 */
    uint8_t hints[8];                             /* 0x18 */
    uint8_t compOp, fillRule, styleType[2];
    uint32_t savedStateCount;                     /* 0x20 */
    double globalAlpha;                           /* 0x28 */
    double styleAlpha[2];                         /* 0x30 */
    uint8_t startCap, endCap, join, transformOrder, reserved[4]; /* 0x40 */
    double width, miterLimit, dashOffset;         /* 0x48 */
    uint64_t dashArray[2];                        /* 0x60 */
    uint8_t approx[32];                           /* 0x70 */
    double meta[6], user[6], fin[6];              /* 0x90, 0xc0, 0xf0 */
};
static_assert(sizeof(GuestState) == 0x120, "guest BLContextState is 0x120 bytes");
static_assert(__builtin_offsetof(GuestState, hints) == 0x18 &&
                  __builtin_offsetof(GuestState, compOp) == 0x20 &&
                  __builtin_offsetof(GuestState, globalAlpha) == 0x28 &&
                  __builtin_offsetof(GuestState, startCap) == 0x40 &&
                  __builtin_offsetof(GuestState, width) == 0x48 &&
                  __builtin_offsetof(GuestState, approx) == 0x70 &&
                  __builtin_offsetof(GuestState, meta) == 0x90 &&
                  __builtin_offsetof(GuestState, user) == 0xc0 &&
                  __builtin_offsetof(GuestState, fin) == 0xf0,
              "layout");
static_assert(sizeof(BLContextHints) == 8 && sizeof(BLApproximationOptions) == 32 && sizeof(BLMatrix2D) == 48,
              "pointer-free parts have one size");

#define B2D1_MAGIC UINT64_C(0xb2d1b2d1c0de0160)
#define VIRT_SLOTS 80
struct Proxy {
    uint64_t refCount, flags;  /* header at impl-0x10, impl-0x08 */
    uint64_t virt;             /* impl+0x00 */
    uint64_t state;            /* impl+0x08 */
    uint32_t contextType, pad; /* impl+0x10 */
    uint64_t magic;
    BLContextCore real;
    BLImageCore img;
    GuestState gs;
    uint64_t table[VIRT_SLOTS];
};
static_assert(__builtin_offsetof(Proxy, virt) == 0x10 && __builtin_offsetof(Proxy, state) == 0x18, "impl is at +0x10");

static Proxy *P_of(uint64_t impl) {
    Proxy *p = (Proxy *)((char *)G(impl) - 0x10);
    if (p->magic != B2D1_MAGIC) die("not a b2d1 context impl", impl);
    return p;
}
static inline BLContextImpl *RI(Proxy *p) { return (BLContextImpl *)p->real._d.impl; }

static void fill_state(GuestState *g, const BLContextState *s) {
    g->targetW = s->targetSize.w;
    g->targetH = s->targetSize.h;
    memset(g->hints, 0, 8);
    memcpy(g->hints, &s->hints, 3);
    g->compOp = s->compOp;
    g->fillRule = s->fillRule;
    g->styleType[0] = s->styleType[0];
    g->styleType[1] = s->styleType[1];
    g->savedStateCount = s->savedStateCount;
    g->globalAlpha = s->globalAlpha;
    g->styleAlpha[0] = s->styleAlpha[0];
    g->styleAlpha[1] = s->styleAlpha[1];
    g->startCap = s->strokeOptions.startCap;
    g->endCap = s->strokeOptions.endCap;
    g->join = s->strokeOptions.join;
    g->transformOrder = s->strokeOptions.transformOrder;
    g->width = s->strokeOptions.width;
    g->miterLimit = s->strokeOptions.miterLimit;
    g->dashOffset = s->strokeOptions.dashOffset;
    memcpy(g->approx, &s->approximationOptions, 32);
    memset(g->approx + 2, 0, 6);
    memcpy(g->meta, &s->metaTransform, 48);
    memcpy(g->user, &s->userTransform, 48);
    memcpy(g->fin, &s->finalTransform, 48);
}
static void sync_state(Proxy *p) { fill_state(&p->gs, RI(p)->state); }

struct SlotRva {
    unsigned slot;
    uint32_t rva;
};
static const SlotRva slot_rva[] = {
    {0, 0x12f170},  {3, 0x12e8a0},  {19, 0x0f7c80}, {25, 0x0f4b10}, {32, 0x0f15b0}, {33, 0x0f0ba0},
    {34, 0x0f0360}, {35, 0x0ef980}, {38, 0x0ef220}, {39, 0x0eeec0}, {45, 0x0eca70}, {46, 0x0ec670},
    {51, 0x0ea670}, {53, 0x0e9340}, {54, 0x0e8ae0}, {71, 0x12cf40}, {72, 0x12d3a0},
};
static int dispatch_has(uint64_t va) {
    for (uint64_t i = 0; i < fle_dispatch_count; i++)
        if (fle_dispatch_table[i].va == va) return 1;
    return 0;
}
static void fill_table(Proxy *p) {
    static int checked;
    for (const SlotRva &s : slot_rva) {
        uint64_t va = B2D1_BASE + s.rva;
        if (!checked && !dispatch_has(va))
            die("swapped context function missing from fle_dispatch_table", va);
        p->table[s.slot] = va;
    }
    checked = 1;
}

/* ---- guest -> upstream geometry/style conversions ---- */
#define B2D_PATH_POOL_CAP 4
struct PathPoolSlot {
    BLPathCore p;
    uint8_t inited;
    uint8_t busy;
};
static PathPoolSlot b2d_path_pool[B2D_PATH_POOL_CAP];
struct TmpPath {
    BLPathCore p;
    int live;
    int pool_idx;
};
static void path_from_guest(TmpPath *t, uint64_t core) {
    t->pool_idx = -1;
    BLPathCore *dst = &t->p;
    for (int i = 0; i < B2D_PATH_POOL_CAP; i++) {
        if (!b2d_path_pool[i].busy) {
            b2d_path_pool[i].busy = 1;
            if (!b2d_path_pool[i].inited) {
                blPathInit(&b2d_path_pool[i].p);
                b2d_path_pool[i].inited = 1;
            }
            t->pool_idx = i;
            dst = &b2d_path_pool[i].p;
            break;
        }
    }
    if (t->pool_idx < 0) blPathInit(&t->p);
    t->live = 1;
    uint64_t impl = ld64(core);
    if (!impl) {
        if (t->pool_idx >= 0) blPathClear(dst);
        return;
    }
    uint64_t cmd = ld64(impl + 0), vtx = ld64(impl + 8), n = ld64(impl + 0x10);
    if (!n) {
        if (t->pool_idx >= 0) blPathClear(dst);
        return;
    }
    uint8_t *cd;
    BLPoint *vd;
    if (blPathModifyOp(dst, BL_MODIFY_OP_ASSIGN_GROW, (size_t)n, &cd, &vd) != BL_SUCCESS)
        die("path copy failed", n);
    memcpy(cd, G(cmd), (size_t)n);
    memcpy(vd, G(vtx), (size_t)n * 16);
}

struct GeomTmp {
    TmpPath path;
    BLArrayView<BLPoint> view;
    const void *data;
};
static void geom_from_guest(GeomTmp *g, uint32_t type, uint64_t data) {
    g->path.live = 0;
    g->path.pool_idx = -1;
    if (type >= BL_GEOMETRY_TYPE_BOXI && type <= BL_GEOMETRY_TYPE_TRIANGLE) {
        g->data = G(data);
        return;
    }
    if (type >= BL_GEOMETRY_TYPE_POLYLINEI && type <= BL_GEOMETRY_TYPE_ARRAY_VIEW_RECTD) {
        g->view.data = (const BLPoint *)G(ld64(data));
        g->view.size = (size_t)ld64(data + 8);
        g->data = &g->view;
        return;
    }
    if (type == BL_GEOMETRY_TYPE_PATH) {
        path_from_guest(&g->path, data);
        g->data = (g->path.pool_idx >= 0) ? &b2d_path_pool[g->path.pool_idx].p : &g->path.p;
        return;
    }
    static uint32_t geom_warned = 0;
    if (geom_warned < 8) {
        geom_warned++;
        fprintf(stderr, "fle: warn: b2d1: unhandled geometry type %u; substituting empty path\n", (unsigned)type);
    }
    blPathInit(&g->path.p);
    g->path.live = 1;
    g->data = &g->path.p;
}
static void geom_done(GeomTmp *g) {
    if (!g->path.live) return;
    if (g->path.pool_idx >= 0) {
        blPathClear(&b2d_path_pool[g->path.pool_idx].p);
        b2d_path_pool[g->path.pool_idx].busy = 0;
    } else {
        blPathReset(&g->path.p);
    }
}

struct StyleTmp {
    BLObjectCore core;
    BLGradientCore grad;
    int live_grad;
};
static const BLObjectCore *style_from_guest(StyleTmp *s, uint64_t style) {
    static uint32_t style_warned = 0;
    s->live_grad = 0;
    uint32_t info = ld32(style + 12);
    unsigned type = (info & 0x80000000u) ? ((info >> 22) & 0x7f) : 0;
    if (type == BL_OBJECT_TYPE_RGBA || type == BL_OBJECT_TYPE_RGBA32 || type == BL_OBJECT_TYPE_RGBA64 ||
        type == BL_OBJECT_TYPE_NULL) {
        memcpy(&s->core, G(style), 16);
        return &s->core;
    }
    if (type == BL_OBJECT_TYPE_GRADIENT) {
        uint64_t impl = ld64(style);
        if (impl) {
            unsigned gtype = (info >> 16) & 0x3f, extend = (info >> 12) & 0xf;
            uint64_t stops = ld64(impl + 0), n = ld64(impl + 8);
            if (blGradientInitAs(&s->grad, (BLGradientType)gtype, G(impl + 0x48), (BLExtendMode)extend,
                                 (const BLGradientStop *)G(stops), (size_t)n,
                                 (const BLMatrix2D *)G(impl + 0x18)) == BL_SUCCESS) {
                s->live_grad = 1;
                return (const BLObjectCore *)&s->grad;
            }
        }
    }
    if (style_warned < 8) {
        style_warned++;
        fprintf(stderr, "fle: warn: b2d1: unhandled style type %u (info=%#x); falling back to null style\n", type,
                (unsigned)info);
    }
    blVarInitNull(&s->core);
    return &s->core;
}
static void style_done(StyleTmp *s) {
    if (s->live_grad) blGradientReset(&s->grad);
}

static uint64_t b2d_unimpl_warned_mask = 0;
#define RET(x) (R[0] = (uint32_t)(x))
#define DRAW_RET(call, slot)                                                                                           \
    do {                                                                                                               \
        uint32_t rc_ = (uint32_t)(call);                                                                               \
        if (rc_ == BL_ERROR_NOT_IMPLEMENTED) {                                                                         \
            BLCompOp saved_op_ = (BLCompOp)p->gs.compOp;                                                               \
            if (p->gs.compOp < 64 && !(b2d_unimpl_warned_mask & (UINT64_C(1) << p->gs.compOp))) {                      \
                b2d_unimpl_warned_mask |= UINT64_C(1) << p->gs.compOp;                                                 \
                fprintf(stderr,                                                                                        \
                        "fle: warn: b2d1: compOp %u not implemented in fixed pipeline (slot %u); falling back to "     \
                        "SRC_OVER\n",                                                                                  \
                        (unsigned)p->gs.compOp, (unsigned)(slot));                                                     \
            }                                                                                                          \
            ri->virt->setCompOp(ri, BL_COMP_OP_SRC_OVER);                                                              \
            rc_ = (uint32_t)(call);                                                                                    \
            ri->virt->setCompOp(ri, saved_op_);                                                                        \
        }                                                                                                              \
        RET(rc_);                                                                                                      \
    } while (0)

/* ---- The 18 swapped Blend2D.dll entries ---- */
extern "C" void fle_swap_ctx_init_as(void) {
    B2dEntry b2d_entry_;
    uint64_t self = R[1], image = R[2], cci = R[8];
    static int up_init;
    if (!up_init) {
        blRuntimeInit();
        up_init = 1;
    }
    if (!image) die("blContextInitAs with no image");
    Proxy *p = (Proxy *)aligned_alloc(16, (sizeof(Proxy) + 15) & ~(size_t)15);
    if (!p) die("out of memory");
    memset(p, 0, sizeof *p);
    uint64_t im = ld64(image);
    if (!im) die("blContextInitAs: image has no impl", image);
    void *pixels = G(ld64(im + 0));
    intptr_t stride = (intptr_t)(int64_t)ld64(im + 8);
    int w = (int)ld32(im + 0x10), h = (int)ld32(im + 0x14);
    unsigned fmt = *(uint8_t *)G(im + 0x18);
    BLResult r = blImageInitAsFromData(&p->img, w, h, (BLFormat)fmt, pixels, stride, BL_DATA_ACCESS_RW, NULL, NULL);
    if (r != BL_SUCCESS) {
        free(p);
        RET(r);
        return;
    }
    BLContextCreateInfo ci;
    memset(&ci, 0, sizeof ci);
    if (cci) memcpy(&ci, G(cci), sizeof ci);
    r = blContextInitAs(&p->real, &p->img, &ci);
    if (r != BL_SUCCESS) {
        blImageReset(&p->img);
        free(p);
        RET(r);
        return;
    }
    p->refCount = 1;
    p->flags = 0x21;
    p->magic = B2D1_MAGIC;
    p->contextType = RI(p)->contextType;
    fill_table(p);
    p->virt = (uint64_t)(uintptr_t)&p->table[0];
    p->state = (uint64_t)(uintptr_t)&p->gs;
    sync_state(p);
    uint64_t impl = (uint64_t)(uintptr_t)&p->virt;
    st64(self, impl);
    st32(self + 8, 0);
    st32(self + 12, p->real._d.info.bits);
    RET(BL_SUCCESS);
}

extern "C" void fle_swap_ctx_destroy(void) {
    B2dEntry b2d_entry_;
    Proxy *p = P_of(R[1]);
    blContextReset(&p->real);
    blImageReset(&p->img);
    p->magic = 0;
    free(p);
    RET(BL_SUCCESS);
}

extern "C" void fle_swap_ctx_apply_transform_op(void) {
    B2dEntry b2d_entry_;
    Proxy *p = P_of(R[1]);
    BLContextImpl *ri = RI(p);
    RET(ri->virt->applyTransformOp(ri, (BLTransformOp)(uint32_t)R[2], R[8] ? G(R[8]) : NULL));
    sync_state(p);
}

extern "C" void fle_swap_ctx_set_hint(void) {
    B2dEntry b2d_entry_;
    Proxy *p = P_of(R[1]);
    BLContextImpl *ri = RI(p);
    RET(ri->virt->setHint(ri, (BLContextHint)(uint32_t)R[2], (uint32_t)R[8]));
    memcpy(p->gs.hints, &RI(p)->state->hints, 3);
}

extern "C" void fle_swap_ctx_set_style(void) {
    B2dEntry b2d_entry_;
    Proxy *p = P_of(R[1]);
    BLContextImpl *ri = RI(p);
    StyleTmp st;
    const BLObjectCore *s = style_from_guest(&st, R[8]);
    RET(ri->virt->setStyle(ri, (BLContextStyleSlot)(uint32_t)R[2], s, (BLContextStyleTransformMode)(uint32_t)R[9]));
    style_done(&st);
    const BLContextState *cs = RI(p)->state;
    p->gs.styleType[0] = cs->styleType[0];
    p->gs.styleType[1] = cs->styleType[1];
    p->gs.styleAlpha[0] = cs->styleAlpha[0];
    p->gs.styleAlpha[1] = cs->styleAlpha[1];
}

extern "C" void fle_swap_ctx_set_global_alpha(void) {
    B2dEntry b2d_entry_;
    Proxy *p = P_of(R[1]);
    BLContextImpl *ri = RI(p);
    RET(ri->virt->setGlobalAlpha(ri, X[1].f64[0]));
    p->gs.globalAlpha = RI(p)->state->globalAlpha;
}

extern "C" void fle_swap_ctx_set_comp_op(void) {
    B2dEntry b2d_entry_;
    Proxy *p = P_of(R[1]);
    BLContextImpl *ri = RI(p);
    RET(ri->virt->setCompOp(ri, (BLCompOp)(uint32_t)R[2]));
    p->gs.compOp = RI(p)->state->compOp;
}

extern "C" void fle_swap_ctx_set_fill_rule(void) {
    B2dEntry b2d_entry_;
    Proxy *p = P_of(R[1]);
    BLContextImpl *ri = RI(p);
    RET(ri->virt->setFillRule(ri, (BLFillRule)(uint32_t)R[2]));
    p->gs.fillRule = RI(p)->state->fillRule;
}

extern "C" void fle_swap_ctx_set_stroke_width(void) {
    B2dEntry b2d_entry_;
    Proxy *p = P_of(R[1]);
    BLContextImpl *ri = RI(p);
    RET(ri->virt->setStrokeWidth(ri, X[1].f64[0]));
    p->gs.width = RI(p)->state->strokeOptions.width;
}

extern "C" void fle_swap_ctx_set_stroke_caps(void) {
    B2dEntry b2d_entry_;
    Proxy *p = P_of(R[1]);
    BLContextImpl *ri = RI(p);
    RET(ri->virt->setStrokeCaps(ri, (BLStrokeCap)(uint32_t)R[2]));
    const BLContextState *cs = RI(p)->state;
    p->gs.startCap = cs->strokeOptions.startCap;
    p->gs.endCap = cs->strokeOptions.endCap;
}

extern "C" void fle_swap_ctx_set_stroke_join(void) {
    B2dEntry b2d_entry_;
    Proxy *p = P_of(R[1]);
    BLContextImpl *ri = RI(p);
    RET(ri->virt->setStrokeJoin(ri, (BLStrokeJoin)(uint32_t)R[2]));
    p->gs.join = RI(p)->state->strokeOptions.join;
}

extern "C" void fle_swap_ctx_clip_to_rect_d(void) {
    B2dEntry b2d_entry_;
    Proxy *p = P_of(R[1]);
    BLContextImpl *ri = RI(p);
    BLRect rc;
    memcpy(&rc, G(R[2]), sizeof rc);
    RET(ri->virt->clipToRectD(ri, &rc));
    sync_state(p);
}

extern "C" void fle_swap_ctx_restore_clipping(void) {
    B2dEntry b2d_entry_;
    Proxy *p = P_of(R[1]);
    BLContextImpl *ri = RI(p);
    RET(ri->virt->restoreClipping(ri));
    sync_state(p);
}

extern "C" void fle_swap_ctx_fill_all_rgba32(void) {
    B2dEntry b2d_entry_;
    Proxy *p = P_of(R[1]);
    BLContextImpl *ri = RI(p);
    DRAW_RET(ri->virt->fillAllRgba32(ri, (uint32_t)R[2]), 51);
}

extern "C" void fle_swap_ctx_fill_geometry(void) {
    B2dEntry b2d_entry_;
    Proxy *p = P_of(R[1]);
    BLContextImpl *ri = RI(p);
    GeomTmp g;
    geom_from_guest(&g, (uint32_t)R[2], R[8]);
    DRAW_RET(ri->virt->fillGeometry(ri, (BLGeometryType)(uint32_t)R[2], g.data), 53);
    geom_done(&g);
}

extern "C" void fle_swap_ctx_fill_geometry_rgba32(void) {
    B2dEntry b2d_entry_;
    Proxy *p = P_of(R[1]);
    BLContextImpl *ri = RI(p);
    GeomTmp g;
    geom_from_guest(&g, (uint32_t)R[2], R[8]);
    DRAW_RET(ri->virt->fillGeometryRgba32(ri, (BLGeometryType)(uint32_t)R[2], g.data, (uint32_t)R[9]), 54);
    geom_done(&g);
}

extern "C" void fle_swap_ctx_stroke_geometry(void) {
    B2dEntry b2d_entry_;
    Proxy *p = P_of(R[1]);
    BLContextImpl *ri = RI(p);
    GeomTmp g;
    geom_from_guest(&g, (uint32_t)R[2], R[8]);
    DRAW_RET(ri->virt->strokeGeometry(ri, (BLGeometryType)(uint32_t)R[2], g.data), 71);
    geom_done(&g);
}

extern "C" void fle_swap_ctx_stroke_geometry_rgba32(void) {
    B2dEntry b2d_entry_;
    Proxy *p = P_of(R[1]);
    BLContextImpl *ri = RI(p);
    GeomTmp g;
    geom_from_guest(&g, (uint32_t)R[2], R[8]);
    DRAW_RET(ri->virt->strokeGeometryRgba32(ri, (BLGeometryType)(uint32_t)R[2], g.data, (uint32_t)R[9]), 72);
    geom_done(&g);
}
