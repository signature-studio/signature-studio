/* Directed-rounding fast path for SSE floating point (decision 0172). Included by ss_mxcsr_vec.h (the arithmetic functions and the
 * conversion functions at its end; the table and the trampoline are used by ss_mx_do2_slow_p in ss_mxcsr_flags.h).
 *
 * The problem. The fast paths of decisions 0143 and 0154 are for the guest rounding control RC = 0 (nearest even), the
 * only mode the host (C, SSE, WebAssembly) runs in. A guest that runs with RC = 1 (down), 2 (up) or 3 (toward zero) took
 * the integer implementation for every operation: Serum 2 sets MXCSR = 0xffc0 (FTZ DAZ RC = 3, all masked) at the start
 * of process and 0x1f80 at the end, and 75 to 87 percent of its process time was spent there.
 *
 * The idea. The host gives the nearest-even result s of an operation and an error term e = (exact result) - s
 * (an error-free transformation, or an exact remainder), so the sign of (exact - s) is known. The result for RC = 1
 * (down), 2 (up), 3 (zero) is either s or the neighbour of s on the side of the exact result: one step on the bit
 * pattern (the encoding is sign and magnitude, so +1 on the bits moves away from zero, -1 toward zero):
 *     RD: s - ulp if exact < s,   RU: s + ulp if exact > s,   RZ: toward zero if |exact| < |s|.
 * Nothing is rounded twice and no flag is computed: the guard is PE already set in the guest MXCSR and PM masked (RC is not part of
 * it: decision 0154's guard with RC = 0 dropped), so the sticky flags do not change, and the windows are those of decision 0154
 * (every operand zero or a normal number far from the exponent limits, so the exact result is zero or a normal number and no
 * IE DE ZE OE UE can be raised; FTZ and DAZ change only denormal operands and tiny results, which the windows exclude), except
 * that binary64 MUL DIV SQRT use 2^-400 .. 2^400 (below). Everything else takes the code of decision 0143, unchanged. The proof is
 * "inside the window, nothing but PE can happen and the directed result is s stepped by the sign of the error"; the tests compare
 * it with the instructions run on the host CPU (harness/fp1/mxfp_diff.c: rc, mxall).
 *
 * Call structure (no code at the call sites changes). ss_mx_do2_slow_p (the out-of-line entry of the sites, now a few instructions)
 * indexes the table ss_mxrc_tab[RC][op + 8 * f64 + 16 * packed]; each entry is one function per instruction and rounding mode in
 * which RC is a constant; it checks the windows and either writes the result or calls the integer implementation of the
 * translation unit (passed as a function pointer, a tail call). The functions and the table are weak definitions: one copy in a
 * program after linking.
 *
 * Error terms (all exact inside the windows, nearest even host arithmetic):
 *   a + b, a - b (binary32 and binary64)  Knuth's TwoSum: s = a + b, v = s - a, e = (a - (s - v)) + (b - v).
 *   a * b (binary64)                      Dekker's TwoProduct with Veltkamp's split (2^27 + 1): the operands are limited to
 *                                         2^-400 <= |x| <= 2^400 so that no partial product is denormal (that needs the sum of
 *                                         the two exponents >= -970).
 *   a * b (binary32)                      the double product (24 + 24 bits, exact); e = d - (double)(float)d.
 *   a / b (binary64)                      q = a / b; the remainder a - q * b = (a - p) - e with (p, e) = TwoProduct(q, b) is
 *                                         exactly representable; exact - q has the sign of the remainder times the sign of b.
 *   a / b (binary32)                      the remainder a - (double)q * (double)b in double (exact).
 *   sqrt(b)                               the remainder b - q * q the same way; exact - q has the sign of the remainder.
 *   conversions                           the rounded value and the source compared exactly in a wider type.
 * The zero sign: only a + b = +0 (the exact sum of operands of opposite sign, or +0 + -0) is -0 for RD; products, quotients and
 * roots keep the sign of the host result.
 *
 * (Decision 0243: the alternatives -DSS_MX_NORC, -DSS_MXR_DIRECT, -DSS_MXR_STATIC are gone; this path and the trampoline are the only ones.)
 * Needs the vector extension and __builtin_elementwise_sqrt (clang) for the packed forms; with gcc the packed forms take the integer path.
 */
#ifndef SS_MXCSR_RC_H
#define SS_MXCSR_RC_H

#if defined(SS_MX_VEC)
#define SS_MX_RC 1

/* PE set, PM masked, and RC != 0 (decision 0154 has the same guard with RC = 0) */
#define SS_MXR_ON(mx) (SS_MXV_NP0X(mx) && ((mx) & 0x6000u))
#define SS_MXR_RC(mx) (((mx) >> 13) & 3u)

#define SS_MXR_AI static inline __attribute__((always_inline))
#define SS_MXR_FN __attribute__((weak, noinline))

#ifdef SS_MX_STATS
extern uint64_t ss_mx_rcstat[3][64];
#define SS_MXRS(kind, id) (ss_mx_rcstat[(kind)][(id)]++)
#else
#define SS_MXRS(kind, id) ((void)(kind), (void)(id))
#endif

#define SS_MXR_S64 UINT64_C(0x8000000000000000)
#define SS_MXR_S32 0x80000000u

SS_MXR_AI double ss_mxr_d(uint64_t u) {
    double x;
    __builtin_memcpy(&x, &u, 8);
    return x;
}
SS_MXR_AI uint64_t ss_mxr_ud(double x) {
    uint64_t u;
    __builtin_memcpy(&u, &x, 8);
    return u;
}
SS_MXR_AI float ss_mxr_f(uint32_t u) {
    float x;
    __builtin_memcpy(&x, &u, 4);
    return x;
}
SS_MXR_AI uint32_t ss_mxr_uf(float x) {
    uint32_t u;
    __builtin_memcpy(&u, &x, 4);
    return u;
}

/* The directed result from the nearest-even bits sb and the error e = exact - s (sign and zero from its bit pattern eb; rc = 1 down, 2 up,
 * 3 toward zero, a constant in every caller so that only one arm remains). The bits move by one:
 *   toward zero (RZ): when e and s have opposite signs (e = 0 never steps): bits - 1
 *   down (RD): e < 0: s > 0 bits - 1, s < 0 bits + 1;   up (RU): e > 0: s > 0 bits + 1, s < 0 bits - 1. */
SS_MXR_AI uint64_t ss_mxr_step64(uint64_t sb, uint64_t eb, unsigned rc) {
    int64_t nz = -(int64_t)((eb << 1) != 0), esg = (int64_t)eb >> 63, ssg = (int64_t)sb >> 63, delta;
    if (rc == 3) {
        delta = (esg ^ ssg) & nz;
    } else if (rc == 1) {
        delta = esg & nz & ((ssg & 2) - 1);
    } else {
        delta = ~esg & nz & (1 - (ssg & 2));
    }
    return sb + (uint64_t)delta;
}
/* the same for a binary32 s; the error is given by its sign mask (all ones if negative) and nonzero mask */
SS_MXR_AI uint32_t ss_mxr_step32(uint32_t sb, int32_t esg, int32_t nz, unsigned rc) {
    int32_t ssg = (int32_t)sb >> 31, delta;
    if (rc == 3) {
        delta = (esg ^ ssg) & nz;
    } else if (rc == 1) {
        delta = esg & nz & ((ssg & 2) - 1);
    } else {
        delta = ~esg & nz & (1 - (ssg & 2));
    }
    return sb + (uint32_t)delta;
}
#define SS_MXR_E32(eb) ((int32_t)(eb) >> 31), (-(int32_t)(((eb) << 1) != 0))   /* error of binary32 bits */
#define SS_MXR_E64T32(eb) (-(int32_t)((eb) >> 63)), (-(int32_t)(((eb) << 1) != 0)) /* error of binary64 bits, for a binary32 s */

/* ---- windows ---- */
/* zero, or 2^-400 <= |x| <= 2^400 (binary64 products, quotients, roots) */
SS_MXR_AI int ss_mxr_wm64(uint64_t u) {
    uint64_t t = u & UINT64_C(0x7fffffffffffffff);
    return (int)(((t - ((uint64_t)(1023 - 400) << 52)) <= (((uint64_t)(2 * 400)) << 52)) | (t == 0));
}
SS_MXR_AI int ss_mxr_wm64nz(uint64_t u) {
    uint64_t t = u & UINT64_C(0x7fffffffffffffff);
    return (t - ((uint64_t)(1023 - 400) << 52)) <= (((uint64_t)(2 * 400)) << 52);
}
SS_MXR_AI int ss_mxr_wm64sqrt(uint64_t u) { /* +-0, or 2^-400 <= x <= 2^400 */
    return (int)(((u - ((uint64_t)(1023 - 400) << 52)) <= (((uint64_t)(2 * 400)) << 52)) | ((u & UINT64_C(0x7fffffffffffffff)) == 0));
}

/* ---- scalar lanes on host float/double values (no trip through the integer registers except for the step). The caller has checked
 * the windows. ---- */
/* both operands: zero, or inside the window of ADD and SUB (2^-510 .. 2^510), as one vector test */
SS_MXR_AI int ss_mxr_wab64(double a, double b) {
    ss_v2d ab = {a, b};
    return ss_mxv_all2(ss_mxv_w2(ab));
}
/* zero, or 2^-400 .. 2^400, for both operands; DIV: a may be zero, b not */
SS_MXR_AI int ss_mxr_wm_ab64(double a, double b, int divisor) {
    ss_v2d ab = {a, b};
    ss_v2d x = ss_mxv_abs2(ab);
    ss_v2l inw = (x >= 0x1p-400) & (x <= 0x1p400), z = x == 0.0;
    ss_v2l zmask = divisor ? (ss_v2l){-1, 0} : (ss_v2l){-1, -1}; /* a zero is allowed, except as the divisor */
    return ss_mxv_all2(inw | (z & zmask));
}
SS_MXR_AI int ss_mxr_wab32(float a, float b) {
    ss_v4f ab = {a, b, 1.0f, 1.0f};
    return ss_mxv_all4(ss_mxv_w4(ab));
}
SS_MXR_AI int ss_mxr_wdiv32(float a, float b) {
    ss_v4f ab = {a, b, 1.0f, 1.0f};
    return ss_mxv_all4(ss_mxv_w4(ab) & ((ss_v4i){-1, 0, -1, -1} | ss_mxv_w4nz(ab)));
}

SS_MXR_AI uint64_t ss_mxr_addsub64(double a, double b, unsigned rc) {
    SS_MXV_NOCONTRACT
    double s = a + b, v = s - a, e = (a - (s - v)) + (b - v);
    uint64_t sb = ss_mxr_step64(ss_mxr_ud(s), ss_mxr_ud(e), rc);
    if (rc == 1) { /* an exact zero sum of operands of opposite sign is -0 for RD */
        sb |= (uint64_t)(-(int64_t)((sb << 1) == 0) & ((int64_t)(ss_mxr_ud(a) ^ ss_mxr_ud(b)) >> 63)) & SS_MXR_S64;
    }
    return sb;
}

#define SS_MXR_SPLIT 134217729.0 /* 2^27 + 1 */

SS_MXR_AI uint64_t ss_mxr_mul64(double a, double b, unsigned rc) {
    SS_MXV_NOCONTRACT
    double p = a * b;
    double ca = SS_MXR_SPLIT * a, ah = ca - (ca - a), al = a - ah;
    double cb = SS_MXR_SPLIT * b, bh = cb - (cb - b), bl = b - bh;
    double e = ((ah * bh - p) + ah * bl + al * bh) + al * bl;
    return ss_mxr_step64(ss_mxr_ud(p), ss_mxr_ud(e), rc);
}

SS_MXR_AI uint64_t ss_mxr_div64(double a, double b, unsigned rc) {
    SS_MXV_NOCONTRACT
    double q = a / b;
    double p = q * b;
    double cq = SS_MXR_SPLIT * q, qh = cq - (cq - q), ql = q - qh;
    double cb = SS_MXR_SPLIT * b, bh = cb - (cb - b), bl = b - bh;
    double e = ((qh * bh - p) + qh * bl + ql * bh) + ql * bl;
    double r = (a - p) - e;
    return ss_mxr_step64(ss_mxr_ud(q), ss_mxr_ud(r) ^ (ss_mxr_ud(b) & SS_MXR_S64), rc);
}

SS_MXR_AI uint64_t ss_mxr_sqrt64(double b, unsigned rc) {
    SS_MXV_NOCONTRACT
    double q = SS_MXF_SQRT(b);
    double p = q * q;
    double cq = SS_MXR_SPLIT * q, qh = cq - (cq - q), ql = q - qh;
    double e = ((qh * qh - p) + qh * ql + ql * qh) + ql * ql;
    double r = (b - p) - e;
    return ss_mxr_step64(ss_mxr_ud(q), ss_mxr_ud(r), rc);
}

SS_MXR_AI uint32_t ss_mxr_addsub32(float a, float b, unsigned rc) {
    SS_MXV_NOCONTRACT
    float s = a + b, v = s - a, e = (a - (s - v)) + (b - v);
    uint32_t eb = ss_mxr_uf(e), sb = ss_mxr_step32(ss_mxr_uf(s), SS_MXR_E32(eb), rc);
    if (rc == 1) {
        sb |= (uint32_t)(-(int32_t)((sb << 1) == 0) & ((int32_t)(ss_mxr_uf(a) ^ ss_mxr_uf(b)) >> 31)) & SS_MXR_S32;
    }
    return sb;
}

SS_MXR_AI uint32_t ss_mxr_mul32(float a, float b, unsigned rc) {
    SS_MXV_NOCONTRACT
    double d = (double)a * (double)b;
    float s = (float)d;
    uint64_t eb = ss_mxr_ud(d - (double)s);
    return ss_mxr_step32(ss_mxr_uf(s), SS_MXR_E64T32(eb), rc);
}

SS_MXR_AI uint32_t ss_mxr_div32(float a, float b, unsigned rc) {
    SS_MXV_NOCONTRACT
    float q = a / b;
    double r = (double)a - (double)q * (double)b;
    uint64_t eb = ss_mxr_ud(r) ^ ((uint64_t)ss_mxr_uf(b) << 32 & SS_MXR_S64);
    return ss_mxr_step32(ss_mxr_uf(q), SS_MXR_E64T32(eb), rc);
}

SS_MXR_AI uint32_t ss_mxr_sqrt32(float b, unsigned rc) {
    SS_MXV_NOCONTRACT
    float q = (float)SS_MXF_SQRT(b);
    double r = (double)b - (double)q * (double)q;
    uint64_t eb = ss_mxr_ud(r);
    return ss_mxr_step32(ss_mxr_uf(q), SS_MXR_E64T32(eb), rc);
}

/* ---- two binary64 lanes and four binary32 lanes at once (the vector extension: SSE2 on x86, v128 on wasm with -msimd128,
 * lane by lane elsewhere). Error terms and the step are the same formulas on vectors. ---- */
#ifdef SS_MXV_SQRT
SS_MXR_AI ss_v2l ss_mxr_step2(ss_v2l sb, ss_v2l en, ss_v2l ep, unsigned rc) {
    ss_v2l ssg = sb >> 63, delta;
    if (rc == 3) {
        delta = (en & ~ssg) | (ep & ssg);
    } else if (rc == 1) {
        delta = en & ((ssg & 2) - 1);
    } else {
        delta = ep & (1 - (ssg & 2));
    }
    return sb + delta;
}
SS_MXR_AI ss_v4i ss_mxr_step4(ss_v4i sb, ss_v4i en, ss_v4i ep, unsigned rc) {
    ss_v4i ssg = sb >> 31, delta;
    if (rc == 3) {
        delta = (en & ~ssg) | (ep & ssg);
    } else if (rc == 1) {
        delta = en & ((ssg & 2) - 1);
    } else {
        delta = ep & (1 - (ssg & 2));
    }
    return sb + delta;
}
SS_MXR_AI ss_v2d ss_mxr_addsub2(ss_v2d a, ss_v2d b, unsigned rc) {
    SS_MXV_NOCONTRACT
    ss_v2d s = a + b, v = s - a, e = (a - (s - v)) + (b - v);
    ss_v2l en = e < 0, ep = e > 0, sb = (ss_v2l)s;
    sb = ss_mxr_step2(sb, en, ep, rc);
    if (rc == 1) {
        ss_v2l sg = {INT64_MIN, INT64_MIN};
        sb |= ((sb << 1) == 0) & (((ss_v2l)a ^ (ss_v2l)b) >> 63) & sg;
    }
    return (ss_v2d)sb;
}
SS_MXR_AI ss_v2d ss_mxr_mul2(ss_v2d a, ss_v2d b, unsigned rc) {
    SS_MXV_NOCONTRACT
    ss_v2d p = a * b;
    ss_v2d ca = SS_MXR_SPLIT * a, ah = ca - (ca - a), al = a - ah;
    ss_v2d cb = SS_MXR_SPLIT * b, bh = cb - (cb - b), bl = b - bh;
    ss_v2d e = ((ah * bh - p) + ah * bl + al * bh) + al * bl;
    return (ss_v2d)ss_mxr_step2((ss_v2l)p, e < 0, e > 0, rc);
}
SS_MXR_AI ss_v2d ss_mxr_div2(ss_v2d a, ss_v2d b, unsigned rc) {
    SS_MXV_NOCONTRACT
    ss_v2d q = a / b, p = q * b;
    ss_v2d cq = SS_MXR_SPLIT * q, qh = cq - (cq - q), ql = q - qh;
    ss_v2d cb = SS_MXR_SPLIT * b, bh = cb - (cb - b), bl = b - bh;
    ss_v2d e = ((qh * bh - p) + qh * bl + ql * bh) + ql * bl;
    ss_v2d r = (a - p) - e;
    ss_v2l sg = {INT64_MIN, INT64_MIN};
    r = (ss_v2d)((ss_v2l)r ^ ((ss_v2l)b & sg));
    return (ss_v2d)ss_mxr_step2((ss_v2l)q, r < 0, r > 0, rc);
}
SS_MXR_AI ss_v2d ss_mxr_sqrt2(ss_v2d b, unsigned rc) {
    SS_MXV_NOCONTRACT
    ss_v2d q = __builtin_elementwise_sqrt(b), p = q * q;
    ss_v2d cq = SS_MXR_SPLIT * q, qh = cq - (cq - q), ql = q - qh;
    ss_v2d e = ((qh * qh - p) + qh * ql + ql * qh) + ql * ql;
    ss_v2d r = (b - p) - e;
    return (ss_v2d)ss_mxr_step2((ss_v2l)q, r < 0, r > 0, rc);
}
SS_MXR_AI ss_v4f ss_mxr_addsub4(ss_v4f a, ss_v4f b, unsigned rc) {
    SS_MXV_NOCONTRACT
    ss_v4f s = a + b, v = s - a, e = (a - (s - v)) + (b - v);
    ss_v4i en = e < 0, ep = e > 0, sb = (ss_v4i)s;
    sb = ss_mxr_step4(sb, en, ep, rc);
    if (rc == 1) {
        ss_v4i sg = {INT32_MIN, INT32_MIN, INT32_MIN, INT32_MIN};
        sb |= ((sb << 1) == 0) & (((ss_v4i)a ^ (ss_v4i)b) >> 31) & sg;
    }
    return (ss_v4f)sb;
}
SS_MXR_AI ss_v2d ss_mxr_ldd(const ss_xmm *x) {
    return ss_mxv_ldd(x);
}
/* zero, or 2^-400 <= |x| <= 2^400; the divisor: nonzero; the root: +-0 or 2^-400 <= x <= 2^400 */
SS_MXR_AI ss_v2l ss_mxr_wm2(ss_v2d x) {
    ss_v2d a = ss_mxv_abs2(x);
    return ((a >= 0x1p-400) & (a <= 0x1p400)) | (a == 0.0);
}
SS_MXR_AI ss_v2l ss_mxr_wm2nz(ss_v2d x) {
    ss_v2d a = ss_mxv_abs2(x);
    return (a >= 0x1p-400) & (a <= 0x1p400);
}
SS_MXR_AI ss_v2l ss_mxr_wm2sqrt(ss_v2d x) {
    ss_v2d a = ss_mxv_abs2(x);
    return ((x >= 0x1p-400) & (x <= 0x1p400)) | (a == 0.0);
}
/* four binary32 lanes through two double lanes each (products, quotient remainders and root remainders are exact in double) */
typedef float ss_mxr_v2f __attribute__((vector_size(8)));
SS_MXR_AI ss_v2d ss_mxr_lo(ss_v4f x) {
    return __builtin_convertvector(__builtin_shufflevector(x, x, 0, 1), ss_v2d);
}
SS_MXR_AI ss_v2d ss_mxr_hi(ss_v4f x) {
    return __builtin_convertvector(__builtin_shufflevector(x, x, 2, 3), ss_v2d);
}
SS_MXR_AI ss_v4f ss_mxr_pack(ss_v2d lo, ss_v2d hi) {
    return __builtin_shufflevector(__builtin_convertvector(lo, ss_mxr_v2f), __builtin_convertvector(hi, ss_mxr_v2f), 0, 1, 2, 3);
}
SS_MXR_AI ss_v4i ss_mxr_mask4(ss_v2l lo, ss_v2l hi) { /* two masks of 64-bit lanes to one mask of 32-bit lanes */
    return __builtin_shufflevector((ss_v4i)lo, (ss_v4i)hi, 0, 2, 4, 6);
}
SS_MXR_AI ss_v4f ss_mxr_mul4(ss_v4f a, ss_v4f b, unsigned rc) {
    SS_MXV_NOCONTRACT
    ss_v2d plo = ss_mxr_lo(a) * ss_mxr_lo(b), phi = ss_mxr_hi(a) * ss_mxr_hi(b);
    ss_v4f s = ss_mxr_pack(plo, phi);
    ss_v2d elo = plo - ss_mxr_lo(s), ehi = phi - ss_mxr_hi(s);
    return (ss_v4f)ss_mxr_step4((ss_v4i)s, ss_mxr_mask4(elo < 0, ehi < 0), ss_mxr_mask4(elo > 0, ehi > 0), rc);
}
SS_MXR_AI ss_v4f ss_mxr_div4(ss_v4f a, ss_v4f b, unsigned rc) {
    SS_MXV_NOCONTRACT
    ss_v4f q = a / b;
    ss_v2d rlo = ss_mxr_lo(a) - ss_mxr_lo(q) * ss_mxr_lo(b), rhi = ss_mxr_hi(a) - ss_mxr_hi(q) * ss_mxr_hi(b);
    ss_v4i en = ss_mxr_mask4(rlo < 0, rhi < 0), ep = ss_mxr_mask4(rlo > 0, rhi > 0), bs = (ss_v4i)b >> 31;
    return (ss_v4f)ss_mxr_step4((ss_v4i)q, (en & ~bs) | (ep & bs), (ep & ~bs) | (en & bs), rc);
}
SS_MXR_AI ss_v4f ss_mxr_sqrt4(ss_v4f b, unsigned rc) {
    SS_MXV_NOCONTRACT
    ss_v4f q = __builtin_elementwise_sqrt(b);
    ss_v2d rlo = ss_mxr_lo(b) - ss_mxr_lo(q) * ss_mxr_lo(q), rhi = ss_mxr_hi(b) - ss_mxr_hi(q) * ss_mxr_hi(q);
    return (ss_v4f)ss_mxr_step4((ss_v4i)q, ss_mxr_mask4(rlo < 0, rhi < 0), ss_mxr_mask4(rlo > 0, rhi > 0), rc);
}
#endif /* SS_MXV_SQRT */

/* ---- one function per instruction and rounding mode: *r = op(*d, *s), the scalar forms keeping the upper lanes of *d. When
 * a lane is outside the windows the function calls fb (the integer implementation of this translation unit) with the
 * operation. The caller (ss_mx_do2_slow_p) has checked SS_MXR_ON(ss_mxcsr). The functions are indexed by
 * ss_mxrc_tab[rc][op + 8 * f64 + 16 * packed]: with RC a constant in each of them the code is the straight line of one mode. ---- */
typedef void (*ss_mxr_fb_t)(int id, const ss_xmm *d, const ss_xmm *s, ss_xmm *r);
typedef void (*ss_mxr_fn_t)(const ss_xmm *d, const ss_xmm *s, ss_xmm *r, ss_mxr_fb_t fb);

#define SS_MXR_MISS(ID, OP, F64, SCALAR) \
    do { \
        SS_MXRS(2, ID); \
        fb(ID, d, s, r); \
        return; \
    } while (0)

#define SS_MXR_3(DEF, NAME, ...) DEF(NAME##_1, 1, __VA_ARGS__) DEF(NAME##_2, 2, __VA_ARGS__) DEF(NAME##_3, 3, __VA_ARGS__)

#define SS_MXR_S64DEF(FN, RC, ID, OP, WIN, CALL) \
    SS_MXR_FN void FN(const ss_xmm *d, const ss_xmm *s, ss_xmm *r, ss_mxr_fb_t fb) { \
        double a = d->f64[0], b = s->f64[0]; \
        uint64_t ub = s->u64[0]; \
        (void)a; \
        (void)ub; \
        if (!(WIN)) SS_MXR_MISS(ID, OP, 1, 1); \
        r->u64[0] = CALL(RC); \
        r->u64[1] = d->u64[1]; \
        SS_MXRS(0, ID); \
    }
#define SS_MXR_S32DEF(FN, RC, ID, OP, WIN, CALL) \
    SS_MXR_FN void FN(const ss_xmm *d, const ss_xmm *s, ss_xmm *r, ss_mxr_fb_t fb) { \
        float a = d->f32[0], b = s->f32[0]; \
        uint32_t ub = s->u32[0]; \
        (void)a; \
        (void)ub; \
        if (!(WIN)) SS_MXR_MISS(ID, OP, 0, 1); \
        r->u64[0] = (d->u64[0] & UINT64_C(0xffffffff00000000)) | CALL(RC); \
        r->u64[1] = d->u64[1]; \
        SS_MXRS(0, ID); \
    }
#define SS_MXR_ADD64(rc) ss_mxr_addsub64(a, b, rc)
#define SS_MXR_SUB64(rc) ss_mxr_addsub64(a, -b, rc)
#define SS_MXR_MUL64(rc) ss_mxr_mul64(a, b, rc)
#define SS_MXR_DIV64(rc) ss_mxr_div64(a, b, rc)
#define SS_MXR_SQRT64(rc) ss_mxr_sqrt64(b, rc)
#define SS_MXR_ADD32(rc) ss_mxr_addsub32(a, b, rc)
#define SS_MXR_SUB32(rc) ss_mxr_addsub32(a, -b, rc)
#define SS_MXR_MUL32(rc) ss_mxr_mul32(a, b, rc)
#define SS_MXR_DIV32(rc) ss_mxr_div32(a, b, rc)
#define SS_MXR_SQRT32(rc) ss_mxr_sqrt32(b, rc)

SS_MXR_3(SS_MXR_S64DEF, ss_mxrc_addsd, 8, SS_MXO_ADD, ss_mxr_wab64(a, b), SS_MXR_ADD64)
SS_MXR_3(SS_MXR_S64DEF, ss_mxrc_subsd, 9, SS_MXO_SUB, ss_mxr_wab64(a, b), SS_MXR_SUB64)
SS_MXR_3(SS_MXR_S64DEF, ss_mxrc_mulsd, 10, SS_MXO_MUL, ss_mxr_wm_ab64(a, b, 0), SS_MXR_MUL64)
SS_MXR_3(SS_MXR_S64DEF, ss_mxrc_divsd, 11, SS_MXO_DIV, ss_mxr_wm_ab64(a, b, 1), SS_MXR_DIV64)
SS_MXR_3(SS_MXR_S64DEF, ss_mxrc_sqrtsd, 14, SS_MXO_SQRT, ss_mxr_wm64sqrt(ub), SS_MXR_SQRT64)
SS_MXR_3(SS_MXR_S32DEF, ss_mxrc_addss, 0, SS_MXO_ADD, ss_mxr_wab32(a, b), SS_MXR_ADD32)
SS_MXR_3(SS_MXR_S32DEF, ss_mxrc_subss, 1, SS_MXO_SUB, ss_mxr_wab32(a, b), SS_MXR_SUB32)
SS_MXR_3(SS_MXR_S32DEF, ss_mxrc_mulss, 2, SS_MXO_MUL, ss_mxr_wab32(a, b), SS_MXR_MUL32)
SS_MXR_3(SS_MXR_S32DEF, ss_mxrc_divss, 3, SS_MXO_DIV, ss_mxr_wdiv32(a, b), SS_MXR_DIV32)
SS_MXR_3(SS_MXR_S32DEF, ss_mxrc_sqrtss, 6, SS_MXO_SQRT, ss_mxv_ws32sqrt(ub), SS_MXR_SQRT32)

#ifdef SS_MXV_SQRT
#define SS_MXR_V2DEF(FN, RC, ID, OP, WIN, CALL) \
    SS_MXR_FN void FN(const ss_xmm *d, const ss_xmm *s, ss_xmm *r, ss_mxr_fb_t fb) { \
        ss_v2d a = ss_mxv_ldd(d), b = ss_mxv_ldd(s); \
        (void)a; \
        if (!ss_mxv_all2(WIN)) SS_MXR_MISS(ID, OP, 1, 0); \
        *r = ss_mxv_std(CALL(RC)); \
        SS_MXRS(0, ID); \
    }
#define SS_MXR_ADD2(rc) ss_mxr_addsub2(a, b, rc)
#define SS_MXR_SUB2(rc) ss_mxr_addsub2(a, (ss_v2d)((ss_v2l)b ^ (ss_v2l){INT64_MIN, INT64_MIN}), rc)
#define SS_MXR_MUL2(rc) ss_mxr_mul2(a, b, rc)
#define SS_MXR_DIV2(rc) ss_mxr_div2(a, b, rc)
#define SS_MXR_SQRT2(rc) ss_mxr_sqrt2(b, rc)
SS_MXR_3(SS_MXR_V2DEF, ss_mxrc_addpd, 24, SS_MXO_ADD, ss_mxv_w2(a) & ss_mxv_w2(b), SS_MXR_ADD2)
SS_MXR_3(SS_MXR_V2DEF, ss_mxrc_subpd, 25, SS_MXO_SUB, ss_mxv_w2(a) & ss_mxv_w2(b), SS_MXR_SUB2)
SS_MXR_3(SS_MXR_V2DEF, ss_mxrc_mulpd, 26, SS_MXO_MUL, ss_mxr_wm2(a) & ss_mxr_wm2(b), SS_MXR_MUL2)
SS_MXR_3(SS_MXR_V2DEF, ss_mxrc_divpd, 27, SS_MXO_DIV, ss_mxr_wm2(a) & ss_mxr_wm2nz(b), SS_MXR_DIV2)
SS_MXR_3(SS_MXR_V2DEF, ss_mxrc_sqrtpd, 30, SS_MXO_SQRT, ss_mxr_wm2sqrt(b), SS_MXR_SQRT2)

#define SS_MXR_V4DEF(FN, RC, ID, OP, WIN, CALL) \
    SS_MXR_FN void FN(const ss_xmm *d, const ss_xmm *s, ss_xmm *r, ss_mxr_fb_t fb) { \
        ss_v4f a = ss_mxv_ldf(d), b = ss_mxv_ldf(s); \
        (void)a; \
        if (!ss_mxv_all4(WIN)) SS_MXR_MISS(ID, OP, 0, 0); \
        *r = ss_mxv_stf(CALL(RC)); \
        SS_MXRS(0, ID); \
    }
#define SS_MXR_ADD4(rc) ss_mxr_addsub4(a, b, rc)
#define SS_MXR_SUB4(rc) ss_mxr_addsub4(a, (ss_v4f)((ss_v4i)b ^ (ss_v4i){INT32_MIN, INT32_MIN, INT32_MIN, INT32_MIN}), rc)
#define SS_MXR_MUL4(rc) ss_mxr_mul4(a, b, rc)
#define SS_MXR_DIV4(rc) ss_mxr_div4(a, b, rc)
#define SS_MXR_SQRT4(rc) ss_mxr_sqrt4(b, rc)
SS_MXR_3(SS_MXR_V4DEF, ss_mxrc_addps, 16, SS_MXO_ADD, ss_mxv_w4(a) & ss_mxv_w4(b), SS_MXR_ADD4)
SS_MXR_3(SS_MXR_V4DEF, ss_mxrc_subps, 17, SS_MXO_SUB, ss_mxv_w4(a) & ss_mxv_w4(b), SS_MXR_SUB4)
SS_MXR_3(SS_MXR_V4DEF, ss_mxrc_mulps, 18, SS_MXO_MUL, ss_mxv_w4(a) & ss_mxv_w4(b), SS_MXR_MUL4)
SS_MXR_3(SS_MXR_V4DEF, ss_mxrc_divps, 19, SS_MXO_DIV, ss_mxv_w4(a) & ss_mxv_w4nz(b), SS_MXR_DIV4)
SS_MXR_3(SS_MXR_V4DEF, ss_mxrc_sqrtps, 22, SS_MXO_SQRT, ss_mxv_w4sqrt(b), SS_MXR_SQRT4)
#define SS_MXR_HAVE_VEC 1
#endif /* SS_MXV_SQRT */

#define SS_MXR_ROW(rc) \
    [0 + 0] = ss_mxrc_addss_##rc, [1] = ss_mxrc_subss_##rc, [2] = ss_mxrc_mulss_##rc, [3] = ss_mxrc_divss_##rc, [6] = ss_mxrc_sqrtss_##rc, \
    [8] = ss_mxrc_addsd_##rc, [9] = ss_mxrc_subsd_##rc, [10] = ss_mxrc_mulsd_##rc, [11] = ss_mxrc_divsd_##rc, [14] = ss_mxrc_sqrtsd_##rc
#ifdef SS_MXR_HAVE_VEC
#define SS_MXR_ROWV(rc) \
    [16] = ss_mxrc_addps_##rc, [17] = ss_mxrc_subps_##rc, [18] = ss_mxrc_mulps_##rc, [19] = ss_mxrc_divps_##rc, [22] = ss_mxrc_sqrtps_##rc, \
    [24] = ss_mxrc_addpd_##rc, [25] = ss_mxrc_subpd_##rc, [26] = ss_mxrc_mulpd_##rc, [27] = ss_mxrc_divpd_##rc, [30] = ss_mxrc_sqrtpd_##rc
#else
#define SS_MXR_ROWV(rc)
#endif
/* [rc][op + 8 * f64 + 16 * packed]; a null entry (MIN, MAX, or no vector extension) means the integer implementation */
__attribute__((weak)) const
ss_mxr_fn_t ss_mxrc_tab[4][32] = {{0}, {SS_MXR_ROW(1), SS_MXR_ROWV(1)}, {SS_MXR_ROW(2), SS_MXR_ROWV(2)}, {SS_MXR_ROW(3), SS_MXR_ROWV(3)}};

/* ---- conversions (rare in comparison with the arithmetic; the rounding control is a run-time value here). Each returns 0, writing
 * nothing, when an operand is outside its window. The caller has checked SS_MXR_ON(ss_mxcsr). Truncating conversions (CVTT*) do not
 * depend on RC: they only need the guard on PE and PM, and take the vector-path code. ---- */

/* binary64 to binary32 (CVTSD2SS, CVTPD2PS): zero, or 2^-100 <= |x| < 2^101, so that the binary32 result is a normal number */
SS_MXR_AI uint32_t ss_mxr_d2f(double x, unsigned rc) {
    SS_MXV_NOCONTRACT
    float s = (float)x;
    uint64_t eb = ss_mxr_ud(x - (double)s); /* exact */
    return ss_mxr_step32(ss_mxr_uf(s), SS_MXR_E64T32(eb), rc);
}
SS_MXR_FN int ss_mxrc_cvtsd2ss(const ss_xmm *d, const ss_xmm *s, ss_xmm *r) {
    unsigned rc = SS_MXR_RC(ss_mxcsr);
    if (!ss_mxv_cw64(s->u64[0], 1023 - 100, 1023 + 100)) {
        SS_MXRS(2, SS_MXV_CVTSD2SS);
        return 0;
    }
    *r = *d;
    r->u32[0] = ss_mxr_d2f(s->f64[0], rc);
    SS_MXRS(0, SS_MXV_CVTSD2SS);
    return 1;
}
SS_MXR_FN int ss_mxrc_cvtpd2ps(const ss_xmm *d, const ss_xmm *s, ss_xmm *r) {
    unsigned rc = SS_MXR_RC(ss_mxcsr);
    if (!(ss_mxv_cw64(s->u64[0], 1023 - 100, 1023 + 100) & ss_mxv_cw64(s->u64[1], 1023 - 100, 1023 + 100))) {
        SS_MXRS(2, SS_MXV_CVTPD2PS);
        return 0;
    }
    (void)d;
    r->u32[0] = ss_mxr_d2f(s->f64[0], rc);
    r->u32[1] = ss_mxr_d2f(s->f64[1], rc);
    r->u64[1] = 0;
    SS_MXRS(0, SS_MXV_CVTPD2PS);
    return 1;
}

/* integer to binary32 / binary64 (CVTSI2SS CVTSI2SD CVTDQ2PS): the exact ranges never get here; |v| < 2^62 for the 64-bit sources so that the
 * rounded value is an int64 again and the error v - (int64)s is exact */
SS_MXR_AI uint32_t ss_mxr_i2f32(int64_t v, unsigned rc) {
    float s = (float)v;
    int64_t err = v - (int64_t)s;
    return ss_mxr_step32(ss_mxr_uf(s), (int32_t)(err >> 63), -(int32_t)(err != 0), rc);
}
SS_MXR_AI uint64_t ss_mxr_i2f64(int64_t v, unsigned rc) {
    double s = (double)v;
    int64_t err = v - (int64_t)s;
    uint64_t sb = ss_mxr_ud(s), delta;
    int64_t ssg = (int64_t)sb >> 63, esg = err >> 63, nz = -(int64_t)(err != 0);
    if (rc == 3) {
        delta = (uint64_t)((esg ^ ssg) & nz);
    } else if (rc == 1) {
        delta = (uint64_t)(esg & nz & ((ssg & 2) - 1));
    } else {
        delta = (uint64_t)(~esg & nz & (1 - (ssg & 2)));
    }
    return sb + delta;
}
/* in64 = 0: a 32-bit source; f64 selects the destination. *out holds the bits of the result. */
SS_MXR_FN int ss_mxrc_cvtsi2f(int f64, int in64, int64_t v, uint64_t *out) {
    unsigned rc = SS_MXR_RC(ss_mxcsr);
    int id = f64 ? (in64 ? SS_MXV_CVTSI2SD64 : SS_MXV_CVTSI2SD32) : (in64 ? SS_MXV_CVTSI2SS64 : SS_MXV_CVTSI2SS32);
    if (in64 && (uint64_t)v + (UINT64_C(1) << 62) >= (UINT64_C(1) << 63)) {
        SS_MXRS(2, id);
        return 0;
    }
    *out = f64 ? ss_mxr_i2f64(v, rc) : ss_mxr_i2f32(v, rc);
    SS_MXRS(0, id);
    return 1;
}
SS_MXR_FN int ss_mxrc_cvtdq2ps(const ss_xmm *d, const ss_xmm *s, ss_xmm *r) {
    unsigned rc = SS_MXR_RC(ss_mxcsr);
    (void)d;
    r->u32[0] = ss_mxr_i2f32((int32_t)s->u32[0], rc);
    r->u32[1] = ss_mxr_i2f32((int32_t)s->u32[1], rc);
    r->u32[2] = ss_mxr_i2f32((int32_t)s->u32[2], rc);
    r->u32[3] = ss_mxr_i2f32((int32_t)s->u32[3], rc);
    SS_MXRS(0, SS_MXV_CVTDQ2PS);
    return 1;
}

/* binary to integer with the rounding of RC (CVTSS2SI CVTSD2SI CVTPS2DQ CVTPD2DQ): zero, or any normal number with |x| < 2^31 - 1 (32-bit
 * result) / 2^51 (64-bit result); the result is floor (RD), ceil (RU) or truncation (RZ) of x, computed from the truncation and a comparison. */
SS_MXR_AI int64_t ss_mxr_f2i(double x, unsigned rc) {
    int64_t t = (int64_t)x;
    double tf = (double)t;
    return rc == 1 ? t - (int64_t)(x < tf) : (rc == 2 ? t + (int64_t)(x > tf) : t);
}
SS_MXR_FN int ss_mxrc_cvt2si(int isd, int out64, uint64_t bits, uint64_t *out) {
    unsigned rc = SS_MXR_RC(ss_mxcsr);
    int id = isd ? (out64 ? SS_MXV_CVTSD2SI64 : SS_MXV_CVTSD2SI32) : (out64 ? SS_MXV_CVTSS2SI64 : SS_MXV_CVTSS2SI32);
    double x;
    if (isd ? !ss_mxv_cw64(bits, 1, 2046) : !ss_mxv_cw32((uint32_t)bits, 1, 254)) {
        SS_MXRS(2, id);
        return 0;
    }
    x = isd ? ss_mxr_d(bits) : (double)ss_mxr_f((uint32_t)bits);
    if (!ss_mxv_f2i_rne_ok(x, out64)) {
        SS_MXRS(2, id);
        return 0;
    }
    {
        int64_t i = ss_mxr_f2i(x, rc);
        *out = out64 ? (uint64_t)i : (uint64_t)(uint32_t)(int32_t)i;
    }
    SS_MXRS(0, id);
    return 1;
}
SS_MXR_FN int ss_mxrc_cvtps2dq(const ss_xmm *d, const ss_xmm *s, ss_xmm *r) {
    unsigned rc = SS_MXR_RC(ss_mxcsr);
    int k;
    (void)d;
    for (k = 0; k < 4; k++) {
        if (!ss_mxv_cw32(s->u32[k], 1, 127 + 30)) {
            SS_MXRS(2, SS_MXV_CVTPS2DQ);
            return 0;
        }
    }
    for (k = 0; k < 4; k++) {
        r->u32[k] = (uint32_t)(int32_t)ss_mxr_f2i((double)s->f32[k], rc);
    }
    SS_MXRS(0, SS_MXV_CVTPS2DQ);
    return 1;
}
SS_MXR_FN int ss_mxrc_cvtpd2dq(const ss_xmm *d, const ss_xmm *s, ss_xmm *r) {
    unsigned rc = SS_MXR_RC(ss_mxcsr);
    (void)d;
    if (!(ss_mxv_cw64(s->u64[0], 1, 2046) & ss_mxv_cw64(s->u64[1], 1, 2046) & ss_mxv_f2i_rne_ok(s->f64[0], 0) & ss_mxv_f2i_rne_ok(s->f64[1], 0))) {
        SS_MXRS(2, SS_MXV_CVTPD2DQ);
        return 0;
    }
    r->u32[0] = (uint32_t)(int32_t)ss_mxr_f2i(s->f64[0], rc);
    r->u32[1] = (uint32_t)(int32_t)ss_mxr_f2i(s->f64[1], rc);
    r->u64[1] = 0;
    SS_MXRS(0, SS_MXV_CVTPD2DQ);
    return 1;
}

#endif /* SS_MX_VEC */
#endif /* SS_MXCSR_RC_H */
