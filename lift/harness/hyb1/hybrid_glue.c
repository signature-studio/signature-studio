/* Decision 0164 (the OTT pilot of the direct x86-64 -> wasm back end, hybrid): the entry point of the C path that code compiled by ss-wasmgen calls for an indirect call
 * (`c.ss_hyb_dispatch`). ss_dispatch is a static inline function of ss_dispatch.h; this makes it a real function that is exported. It is the same dispatch as the generated
 * C uses (landings, the census hook, the thunk check, the progress counter of the cooperative threads), so a call through it is the call the C path would make. */
#include <stdint.h>
#include "ss_test_env.h"
#include "ss_dispatch.h"
#include "ss_sse.h"
#include "ss_vex.h"
#include "ss_rmw.h"
#include "ss_prune.h"
#include "ss_x87.h"
#include "ss_x87ctl.h"

__attribute__((used, noinline)) void ss_hyb_emms(void) {
    ss_x87.tw = 0xFFFFu;
    ss_x87_mmx_active = 0;
}

__attribute__((used, noinline)) void ss_hyb_dispatch(uint64_t va) {
    ss_dispatch(va);
}

__attribute__((used, noinline)) uint64_t ss_hyb_cas(uint64_t a, uint32_t n, uint64_t expected, uint64_t desired) {
    return ss_cas(a, n, expected, desired);
}

__attribute__((used, noinline)) uint64_t ss_hyb_xchg(uint64_t a, uint32_t n, uint64_t v) {
    return ss_xchg(a, n, v);
}

__attribute__((used, noinline)) uint64_t ss_hyb_xadd(uint64_t a, uint32_t n, uint64_t v) {
    return ss_xadd(a, n, v);
}

__attribute__((used, noinline)) uint32_t ss_hyb_cmpxchg16b(uint64_t a, uint64_t rax, uint64_t rdx, uint64_t rbx, uint64_t rcx) {
    uint64_t lo = rax, hi = rdx;
    int eq = ss_cmpxchg16b(a, &lo, &hi, rbx, rcx);
    ss_hyb_buf[2].u64[0] = lo;
    ss_hyb_buf[2].u64[1] = hi;
    return (uint32_t)eq;
}

__attribute__((used, noinline, noreturn)) void ss_prune_stop(uint64_t va) {
    ss_pruned(va);
}

extern int32_t ss_interp_exec(void *ctx, uint64_t entry_va) __attribute__((weak));

/* rip is the RIP of the faulting instruction. rsp is the guest RSP at the trap: the 8 words from rsp that lie in
 * the guest's 32-bit space are printed as return address candidates. They are read by address here, not through
 * the Host, so a bad word cannot trap again. */
__attribute__((used, noinline, noreturn)) void ss_interp_trap(uint64_t rip, const char *msg, uint32_t len, uint64_t rsp) {
    uint8_t b[8] = {0};
    if (rip >= 0x10000 && (rip >> 32) == 0) {
        const uint8_t *p = (const uint8_t *)(uintptr_t)rip;
        for (int i = 0; i < 8; i++) b[i] = p[i];
    }
    fprintf(stderr, "fle: ss-interp trap at %#llx (%02x %02x %02x %02x %02x %02x %02x %02x): %.*s\n",
            (unsigned long long)rip, b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7], (int)len, msg ? msg : "");
    fprintf(stderr, "fle: ss-interp return candidates (rsp %#llx):", (unsigned long long)rsp);
    if (rsp >= 0x10000 && rsp <= 0xFFFFFFC0ULL) {
        for (int i = 0; i < 8; i++) {
            const uint8_t *p = (const uint8_t *)(uintptr_t)(rsp + 8 * i);
            uint64_t w = 0;
            for (int k = 0; k < 8; k++) w |= (uint64_t)p[k] << (8 * k);
            if (w >= 0x10000 && (w >> 32) == 0) fprintf(stderr, " [rsp+%#x]=%#llx", 8 * i, (unsigned long long)w);
        }
    }
    fprintf(stderr, "\n");
    abort();
}

__attribute__((used, noinline)) void ss_interp_call(uint64_t va) {
    if (!ss_interp_exec) {
        fprintf(stderr, "fle: interpreter not linked for %#llx\n", (unsigned long long)va);
        abort();
    }
    ss_interp_exec((void *)ss_ctx, va);
}

/* Decision 0169 (inline dispatch, opt-in): the compiled code does the lookup of ss_dispatch itself and calls this when the progress count reaches the limit (the line of ss_dispatch:
 * `if (++ss_progress_count >= ss_progress_limit && ss_progress_slice) ss_progress_slice();`; the increment was done by the compiled code). */
__attribute__((used, noinline)) void ss_hyb_slice(void) { if (ss_progress_slice) ss_progress_slice(); }
__attribute__((used, noinline)) void ss_hyb_loop_slice(void) { if (ss_loop_slice) ss_loop_slice(); }
/* #2999: the back edge of a loop with a pause (a spin-wait, ss_spin_tick): ss_spin_slice gives the processor inside a callback only after SS_SPIN_DEEP_BACKEDGES. */
__attribute__((used, noinline)) void ss_hyb_spin_slice(void) { if (ss_spin_slice) ss_spin_slice(); }

/* `mov r64, gs:[off]` of compiled code: the C path does not read the TEB buffer, ss_gs_ld8 answers (and fills ss_teb[0x30], ss_teb[0x58] on the way) for the running guest thread. Reading
 * ss_teb directly (as ss-wasmgen does without a C runtime) gives 0 until the first read through the C path - found by ddmin on the OTT pilot (the TLS epoch of the thread-safe statics). */
__attribute__((used, noinline)) uint64_t ss_hyb_gs_ld8(uint64_t off) { return ss_gs_ld8(off); }

/* The slow path of the MXCSR window of the direct back end (decision 0164): code compiled by ss-wasmgen that finds an SSE operand outside the window (or MXCSR not in the
 * state the window needs) stores the operands in ss_hyb_buf[0] (dst) and [1] (src) and calls ss_hyb_mx(kind, imm); the result is read from ss_hyb_buf[2]. The functions called
 * are the ones the generated C calls for the same instruction, so the MXCSR flags, the NaN rules, denormals and rounding are the C path's own. kind = op * 2 + (double) for the
 * scalar arithmetic (op: 0 add, 1 sub, 2 mul, 3 div, 4 sqrt, 5 max, 6 min), then the numbers below. */
#include "ss_sse.h"
#include <stdio.h>
#include <stdlib.h>

/* ss_hyb_buf[4] lives in ss_ctx (+0x300) via ss_sse.h; ss_hyb_cnt stays process-global telemetry. */
unsigned long long ss_hyb_cnt[4];

__attribute__((used, noinline)) void ss_hyb_mx(int kind, int imm) {
    ss_xmm d = ss_hyb_buf[0], s = ss_hyb_buf[1], r = d;
    switch (kind) {
    case 0: r = ss_mx_addss(d, s); break;
    case 1: r = ss_mx_addsd(d, s); break;
    case 2: r = ss_mx_subss(d, s); break;
    case 3: r = ss_mx_subsd(d, s); break;
    case 4: r = ss_mx_mulss(d, s); break;
    case 5: r = ss_mx_mulsd(d, s); break;
    case 6: r = ss_mx_divss(d, s); break;
    case 7: r = ss_mx_divsd(d, s); break;
    case 8: r = ss_mx_sqrtss(d, s); break;
    case 9: r = ss_mx_sqrtsd(d, s); break;
    case 10: r = ss_mx_maxss(d, s); break;
    case 11: r = ss_mx_maxsd(d, s); break;
    case 12: r = ss_mx_minss(d, s); break;
    case 13: r = ss_mx_minsd(d, s); break;
    case 14: r = ss_mx_cvtss2sd(d, s); break;
    case 15:
        if ((ss_mxcsr & 0x7000u) == 0x1000u) {
            uint64_t u = s.u64[0] << 1;
            if (u == 0u || (u - (898ULL << 53)) < (252ULL << 53)) {
                float f = (float)s.f64[0];
                if ((double)f != s.f64[0]) ss_mxcsr |= SS_MX_PE;
                r.f32[0] = f;
                break;
            }
        }
        r = ss_mx_cvtsd2ss(d, s);
        break;
    case 16: r = ss_mx_cvtps2pd(d, s); break;
    case 17: r = ss_mx_cvtpd2ps(d, s); break;
    case 18: r = ss_mx_cvtdq2pd(d, s); break;
    case 19: r = ss_mx_cvttpd2dq(d, s); break;
    case 20: r = SS_MX_CMPSD(d, s, (unsigned)imm); break;
    case 21: r.u64[0] = ss_mx_cvttsd2si32(s); break;
    case 22: r.u64[0] = ss_mx_cvttsd2si64(s); break;
    case 23: r.u64[0] = ss_mx_cvttss2si32(s); break;
    case 24: r.u64[0] = ss_mx_cvttss2si64(s); break;
    case 25: ss_mx_ucomisd(d, s); break;
    case 26: ss_mx_comisd(d, s); break;
    case 27: ss_mx_ucomiss(d, s); break;
    case 28: ss_mx_comiss(d, s); break;
    case 29: r = ss_mx_cvtsi2sd32(d, (int32_t)s.u32[0]); break;
    case 30: r = ss_mx_cvtsi2sd64(d, (int64_t)s.u64[0]); break;
    case 31: r = ss_mx_sqrtpd(d, s); break;
    case 32: r = ss_mx_cvtdq2ps(d, s); break;
    case 33: r = ss_mx_cvtsi2ss32(d, (int32_t)s.u32[0]); break;   /* decision 0169 */
    case 34: r = ss_mx_cvtsi2ss64(d, (int64_t)s.u64[0]); break;
    case 35: r.u64[0] = ss_mx_cvtsd2si32(s); break;   /* decision 0169: the rounding conversions */
    case 36: r.u64[0] = ss_mx_cvtsd2si64(s); break;
    case 37: r.u64[0] = ss_mx_cvtss2si32(s); break;
    case 38: r.u64[0] = ss_mx_cvtss2si64(s); break;
    /* decision 0181 (ss-wasmgen --mx-packed): the packed arithmetic outside its window or guard */
    case 40:
    case 42:
    case 44:
        if ((ss_mxcsr & 0x7000u) == 0x1000u) {
            ss_xmm out;
            int ok = 1, inexact = 0;
            for (int k = 0; k < 4; k++) {
                uint32_t ua = d.u32[k] << 1, ub = s.u32[k] << 1;
                if ((ua != 0u && (ua - (1u << 24)) >= (254u << 24)) ||
                    (ub != 0u && (ub - (1u << 24)) >= (254u << 24))) { ok = 0; break; }
                float a = d.f32[k], b = s.f32[k];
                float rf = (kind == 40) ? (a + b) : (kind == 42) ? (a - b) : (a * b);
                out.f32[k] = rf;
                uint32_t ur = out.u32[k] << 1;
                if (ur == 0u) {
                    if (kind == 44 && ua != 0u && ub != 0u) { ok = 0; break; }
                } else if ((ur - (2u << 24)) >= (253u << 24)) {
                    ok = 0; break;
                }
                if (kind == 44) {
                    if ((double)rf != (double)a * (double)b) inexact = 1;
                } else {
                    double da = (double)a, db = (kind == 42) ? -(double)b : (double)b;
                    double sum = da + db, v = sum - da;
                    double err = (da - (sum - v)) + (db - v);
                    if (err != 0.0 || (double)rf != sum) inexact = 1;
                }
            }
            if (ok) {
                if (inexact) ss_mxcsr |= SS_MX_PE;
                r = out;
                break;
            }
        }
        r = (kind == 40) ? ss_mx_addps(d, s) : (kind == 42) ? ss_mx_subps(d, s) : ss_mx_mulps(d, s);
        break;
    case 41: r = ss_mx_addpd(d, s); break;
    case 43: r = ss_mx_subpd(d, s); break;
    case 45: r = ss_mx_mulpd(d, s); break;
    case 46: r = ss_mx_divps(d, s); break;
    case 47: r = ss_mx_divpd(d, s); break;
    case 48: r = ss_mx_sqrtps(d, s); break;
    case 49: r = ss_mx_maxps(d, s); break;
    case 50: r = ss_mx_maxpd(d, s); break;
    case 51: r = ss_mx_minps(d, s); break;
    case 52: r = ss_mx_minpd(d, s); break;
    case 53: r = SS_MX_CMPPS(d, s, (unsigned)imm); break;
    case 54: r = SS_MX_CMPPD(d, s, (unsigned)imm); break;
    case 55: r = SS_MX_CMPSS(d, s, (unsigned)imm); break;
    case 56: r = ss_mx_cvttps2dq(d, s); break;
    case 57: r = SS_MX_ROUNDSS(d, s, (unsigned)imm); break;
    case 58: r = SS_MX_ROUNDSD(d, s, (unsigned)imm); break;
    case 59: r = ss_mx_cvtps2dq(d, s); break;   /* decision 0252 */
    case 60: r = ss_mx_cvtpd2dq(d, s); break;   /* decision 0252 */
    case 61: r = ss_lg_rsqrtps(d, s); break;    /* decision 0252: the approximations of the hardware (tables) and the packed rounding */
    case 62: r = d; r.u32[0] = ss_lg_rsqrt_f32(s.u32[0]); break;
    case 63: r = ss_i2_rcpps(d, s); break;
    case 64: r = SS_MX_ROUNDPS(d, s, (unsigned)imm); break;
    case 65: r = SS_MX_ROUNDPD(d, s, (unsigned)imm); break;
    case 66: { /* addsubps: lanes 0,2 sub, lanes 1,3 add */
        ss_xmm t0 = {0}, t1 = {0};
        t0.u32[0] = d.u32[0]; t1.u32[0] = s.u32[0]; r.u32[0] = ss_mx_subss(t0, t1).u32[0];
        t0.u32[0] = d.u32[1]; t1.u32[0] = s.u32[1]; r.u32[1] = ss_mx_addss(t0, t1).u32[0];
        t0.u32[0] = d.u32[2]; t1.u32[0] = s.u32[2]; r.u32[2] = ss_mx_subss(t0, t1).u32[0];
        t0.u32[0] = d.u32[3]; t1.u32[0] = s.u32[3]; r.u32[3] = ss_mx_addss(t0, t1).u32[0];
        break;
    }
    case 67: { /* addsubpd: lane 0 sub, lane 1 add */
        ss_xmm t0 = {0}, t1 = {0};
        t0.u64[0] = d.u64[0]; t1.u64[0] = s.u64[0]; r.u64[0] = ss_mx_subsd(t0, t1).u64[0];
        t0.u64[0] = d.u64[1]; t1.u64[0] = s.u64[1]; r.u64[1] = ss_mx_addsd(t0, t1).u64[0];
        break;
    }
    default: __builtin_trap();
    }
    ss_hyb_buf[2] = r;
}

