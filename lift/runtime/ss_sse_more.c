/* Packed SSE helpers for fe-lift output. See ss_sse_more.h and
 * docs/decisions/0013-more-insns.md. Each float lane uses the scalar helper of the same
 * operation in ss_sse.h, so NaN results match the scalar instructions. */
#include "ss_sse.h"
#include "ss_sse_more.h"

static uint8_t ss_satu8(int16_t v) {
    if (v < 0) {
        return 0;
    }
    if (v > 255) {
        return 255;
    }
    return (uint8_t)v;
}

/* PACKUSWB: the eight signed words of a become bytes 0..7 and those of b become
 * bytes 8..15, each saturated to 0..255. */
ss_xmm ss_packuswb(ss_xmm a, ss_xmm b) {
    ss_xmm r;
#ifdef SS_WASM_SIMD
    return ss_xv(wasm_u8x16_narrow_i16x8(ss_v(a), ss_v(b)));
#endif
    int16_t x[8], y[8];
    uint8_t z[16];
    int k;
    memcpy(x, &a, sizeof x);
    memcpy(y, &b, sizeof y);
    for (k = 0; k < 8; k++) {
        z[k] = ss_satu8(x[k]);
        z[8 + k] = ss_satu8(y[k]);
    }
    memcpy(&r, z, sizeof r);
    return r;
}

/* PADDW: eight 16-bit lanes, wrapping. */
ss_xmm ss_paddw(ss_xmm a, ss_xmm b) {
#ifdef SS_WASM_SIMD
    return ss_xv(wasm_i16x8_add(ss_v(a), ss_v(b)));
#endif
    uint16_t x[8], y[8];
    int k;
    memcpy(x, &a, sizeof x);
    memcpy(y, &b, sizeof y);
    for (k = 0; k < 8; k++) {
        x[k] = (uint16_t)(x[k] + y[k]);
    }
    memcpy(&a, x, sizeof a);
    return a;
}

ss_xmm ss_addps(ss_xmm a, ss_xmm b) {
    int k;
    for (k = 0; k < 4; k++) {
        a.u32[k] = ss_addss(a.u32[k], b.u32[k]);
    }
    return a;
}

ss_xmm ss_subps(ss_xmm a, ss_xmm b) {
    int k;
    for (k = 0; k < 4; k++) {
        a.u32[k] = ss_subss(a.u32[k], b.u32[k]);
    }
    return a;
}

ss_xmm ss_mulps(ss_xmm a, ss_xmm b) {
    int k;
    for (k = 0; k < 4; k++) {
        a.u32[k] = ss_mulss(a.u32[k], b.u32[k]);
    }
    return a;
}

/* MINPS and MAXPS: the first source is dst, the second is src (SDM pseudo-code MIN and MAX). */
ss_xmm ss_minps(ss_xmm a, ss_xmm b) {
    int k;
    for (k = 0; k < 4; k++) {
        a.u32[k] = ss_minss(a.u32[k], b.u32[k]);
    }
    return a;
}

ss_xmm ss_maxps(ss_xmm a, ss_xmm b) {
    int k;
    for (k = 0; k < 4; k++) {
        a.u32[k] = ss_maxss(a.u32[k], b.u32[k]);
    }
    return a;
}
