/* Binary command packet for host-accelerated 2D Blend2D BLContext replacement (M4-B1).
 * Shared ABI between lift/harness/b2d1/b2d_swap.c (WASM) and app/src/engine/b2d-skia.ts (Engine Worker).
 * Fixed 312-byte little-endian layout with explicit offsets (no pointers in struct: guest VAs are uint32_t). */
#ifndef FLE_B2D_CMD_H
#define FLE_B2D_CMD_H

#include <stdint.h>

#define B2D_CMD_MAGIC UINT32_C(0x43443242) /* 'B2DC' */

/* B2dDrawCmd.flags */
#define B2D_CMD_FLAG_STROKE       (1u << 0)
#define B2D_CMD_FLAG_CLIPPED      (1u << 1)
#define B2D_CMD_FLAG_FILL_ALL     (1u << 2)
#define B2D_CMD_FLAG_OPAQUE_COVER (1u << 3) /* draw overwrites every pixel of bbox; host skips putImageData */

/* Blend2D 0.11.1 ABI constants (verified against upstream headers) */
#define B2D_FMT_NONE   0u
#define B2D_FMT_PRGB32 1u
#define B2D_FMT_XRGB32 2u
#define B2D_FMT_A8     3u

#define B2D_OBJ_RGBA     0u
#define B2D_OBJ_RGBA32   1u
#define B2D_OBJ_RGBA64   2u
#define B2D_OBJ_NULL     3u
#define B2D_OBJ_PATTERN  4u
#define B2D_OBJ_GRADIENT 5u
#define B2D_OBJ_CONTEXT  100u

#define B2D_CTX_TYPE_RASTER 3u
/* BLObjectInfo: M_FLAG (1<<31) | D_FLAG (1<<30) | (BL_OBJECT_TYPE_CONTEXT << 22) */
#define B2D_CTX_INFO_BITS UINT32_C(0xD9000000)

#define B2D_COMP_SRC_OVER   0u
#define B2D_COMP_SRC_COPY   1u
#define B2D_COMP_DST_COPY   6u
#define B2D_COMP_CLEAR      11u
#define B2D_COMP_MAX        28u

#define B2D_FILL_NON_ZERO 0u
#define B2D_FILL_EVEN_ODD 1u

#define B2D_GRAD_LINEAR 0u
#define B2D_GRAD_RADIAL 1u
#define B2D_GRAD_CONIC  2u

#define B2D_GEOM_NONE            0u
#define B2D_GEOM_BOXI            1u
#define B2D_GEOM_BOXD            2u
#define B2D_GEOM_RECTI           3u
#define B2D_GEOM_RECTD           4u
#define B2D_GEOM_CIRCLE          5u
#define B2D_GEOM_ELLIPSE         6u
#define B2D_GEOM_ROUND_RECT      7u
#define B2D_GEOM_ARC             8u
#define B2D_GEOM_CHORD           9u
#define B2D_GEOM_PIE             10u
#define B2D_GEOM_LINE            11u
#define B2D_GEOM_TRIANGLE        12u
#define B2D_GEOM_POLYLINEI       13u
#define B2D_GEOM_POLYLINED       14u
#define B2D_GEOM_POLYGONI        15u
#define B2D_GEOM_POLYGOND        16u
#define B2D_GEOM_ARRAY_VIEW_BOXI 17u
#define B2D_GEOM_ARRAY_VIEW_BOXD 18u
#define B2D_GEOM_ARRAY_VIEW_RECTI 19u
#define B2D_GEOM_ARRAY_VIEW_RECTD 20u
#define B2D_GEOM_PATH            21u

#define B2D_XFORM_RESET          0u
#define B2D_XFORM_ASSIGN         1u
#define B2D_XFORM_TRANSLATE      2u
#define B2D_XFORM_SCALE          3u
#define B2D_XFORM_SKEW           4u
#define B2D_XFORM_ROTATE         5u
#define B2D_XFORM_ROTATE_PT      6u
#define B2D_XFORM_TRANSFORM      7u
#define B2D_XFORM_POST_TRANSLATE 8u
#define B2D_XFORM_POST_SCALE     9u
#define B2D_XFORM_POST_SKEW      10u
#define B2D_XFORM_POST_ROTATE    11u
#define B2D_XFORM_POST_ROTATE_PT 12u
#define B2D_XFORM_POST_TRANSFORM 13u

typedef struct {
    double offset;
    uint64_t rgba64;
} B2dGradStop;

typedef struct {
    uint32_t magic;          /* 0x000: B2D_CMD_MAGIC */
    uint32_t flags;          /* 0x004: B2D_CMD_FLAG_* */
    uint32_t dst_ptr;        /* 0x008: target pixel buffer address */
    int32_t  stride;         /* 0x00C: signed byte stride per row */
    uint32_t target_w;       /* 0x010: target width in pixels */
    uint32_t target_h;       /* 0x014: target height in pixels */
    uint32_t fmt;            /* 0x018: B2D_FMT_* */
    uint32_t comp_op;        /* 0x01C: BLCompOp (0..28) */
    int32_t  bx0;            /* 0x020: cropped device-space bbox [bx0, bx1) */
    int32_t  by0;            /* 0x024: cropped device-space bbox [by0, by1) */
    int32_t  bx1;            /* 0x028 */
    int32_t  by1;            /* 0x02C */
    uint32_t fill_rule;      /* 0x030: 0=nonzero, 1=evenodd */
    uint32_t stroke_cap;     /* 0x034: BLStrokeCap */
    uint32_t stroke_join;    /* 0x038: BLStrokeJoin */
    uint32_t style_type;     /* 0x03C: B2D_OBJ_RGBA32 / B2D_OBJ_GRADIENT / B2D_OBJ_NULL */
    uint32_t rgba32;         /* 0x040: 0xAARRGGBB */
    uint32_t grad_type;      /* 0x044: B2D_GRAD_* */
    uint32_t grad_extend;    /* 0x048: 0=PAD, 1=REPEAT, 2=REFLECT */
    uint32_t grad_nstops;    /* 0x04C: number of B2dGradStop entries */
    uint32_t grad_stops_ptr; /* 0x050: address of B2dGradStop[grad_nstops] */
    uint32_t geom_type;      /* 0x054: B2D_GEOM_* */
    uint32_t geom_ptr;       /* 0x058: address of geometry struct / array / path cmds */
    uint32_t geom_aux_ptr;   /* 0x05C: for PATH: address of BLPoint vtx[geom_count] */
    uint32_t geom_count;     /* 0x060: vertex/element count for POLY/ARRAY_VIEW/PATH */
    uint32_t pad0;           /* 0x064 */
    double   global_alpha;   /* 0x068 */
    double   style_alpha;    /* 0x070 */
    double   stroke_width;   /* 0x078 */
    double   miter_limit;    /* 0x080 */
    double   clip_rect[4];   /* 0x088: [x0, y0, x1, y1] in device pixels */
    double   fin[6];         /* 0x0A8: final 2D transform [m00, m01, m10, m11, m20, m21] */
    double   grad_vals[6];   /* 0x0D8: linear(4) / radial(6) / conic(4) */
    double   grad_mat[6];    /* 0x108: gradient->device 2D transform */
} B2dDrawCmd;

_Static_assert(sizeof(B2dDrawCmd) == 0x138, "B2dDrawCmd size must be 0x138 (312 bytes)");
_Static_assert(__builtin_offsetof(B2dDrawCmd, bx0) == 0x020, "bx0 offset");
_Static_assert(__builtin_offsetof(B2dDrawCmd, style_type) == 0x03C, "style_type offset");
_Static_assert(__builtin_offsetof(B2dDrawCmd, geom_type) == 0x054, "geom_type offset");
_Static_assert(__builtin_offsetof(B2dDrawCmd, global_alpha) == 0x068, "global_alpha offset");
_Static_assert(__builtin_offsetof(B2dDrawCmd, clip_rect) == 0x088, "clip_rect offset");
_Static_assert(__builtin_offsetof(B2dDrawCmd, fin) == 0x0A8, "fin offset");
_Static_assert(__builtin_offsetof(B2dDrawCmd, grad_vals) == 0x0D8, "grad_vals offset");
_Static_assert(__builtin_offsetof(B2dDrawCmd, grad_mat) == 0x108, "grad_mat offset");

#endif /* FLE_B2D_CMD_H */
