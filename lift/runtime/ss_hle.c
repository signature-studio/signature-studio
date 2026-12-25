/* HLE of lifted guest functions (decision 0162, PROVISIONAL; the mechanism is the reference implementation of decision 0151). See ss_hle.h for the contract: the host implementation leaves the registers,
 * the flags and the memory exactly as the lifted body would, or does not handle the call (and then touches nothing).
 *
 * f_33d6e70 of dsp_ippv2 (rebased to 0x2000000): the bilinear affine warp (the inner loop of ippiWarpAffineQuad_8u_C4R). Read from the 229 lifted instructions:
 *   Win64 arguments: rcx = src, rdx = dst, r8d = src pitch (bytes, signed), r9d = dst pitch, [rsp+0x28] = first row y0, [+0x30] = last row y1, [+0x38] = table of (xstart, xend) int32 pairs per row,
 *   [+0x40] = six doubles c0..c5, [+0x48] = src width W, [+0x50] = src height H (S = rsp at entry, the return address at S).
 *   The frame: three pushes (r14 r15 rbp at S-8 .. S-24), sub rsp,0xb0; the callee-saved registers and xmm11..15 are spilled at F+0x20 .. F+0x90 (F = S-200); each row that has pixels also writes its row index (4 bytes),
 *   the dst pitch and the dst row pointer at F+0xa8 / F+0xa0 / F+0x98.
 *   Per row r = 0..y1-y0 (y1 < y0: nothing, a different path; this implementation declines it): sx0 = c1*y0 + c2, sy0 = y0*c4 + c5 (+ c1, + c4 after each row); a row with xs <= xe (signed) has xe-xs+1 pixels from xs:
 *   sx = c0*xs + sx0, sy = xs*c3 + sy0 (+ c0, + c3 after each pixel); ix = trunc(sx + 1e-7), iy = trunc(sy + 1e-7); fx = sx - ix, fy = sy - iy (1.0 and the last index W-1 / H-1 when ix >= W / iy >= H);
 *   p = src + (int32)(ix*4) + (int32)(iy*pitch), q = p + pitch; per channel c: top = p[c] + (p[4+c] - p[c])*fx, bottom = q[c] + (q[4+c] - q[c])*fx, out = trunc((0.5 + top) + (bottom - top)*fy), stored as a byte at dst + 4*xs + 4*k + c.
 *   Afterwards: rax = W-1, rcx = H-1, rdx = dst + nrows*dpitch, r9 = r10 = nrows, r11 = dpitch (sign-extended), xmm0 = c4, xmm1 = c1, xmm2 = c3, xmm3 = c0, xmm4 = sy0 and xmm5 = sx0 after the last row (the upper halves are zero),
 *   everything else as at entry (rbx rsi rdi rbp r12..r15 and xmm11..15 are restored from the frame), the flags those of the last instruction (add rsp,0xb0 with rsp = F).
 * The host computes the same sequence of IEEE double operations, in the same order, so the results are the same bits as long as the guest's MXCSR-tracking primitives would do exactly that: RC = 0, no operand or
 * result a denormal, no overflow, invalid or divide, no flag that is not already set. The plan proves that for the whole call before anything is touched (the numbers do not depend on the pixel data: the operands are
 * bytes converted to double, and the coordinates):
 *   - guest MXCSR: RC = 0, PE set and all exception masks set (nothing is raised that is not there already; FTZ and DAZ do not matter without tiny or denormal values); the host's own MXCSR: RC = 0, no FTZ, no DAZ;
 *   - the six coefficients are 0 or have 1e-30 <= |c| <= 1e30; the three constants at 0x440ef50 / 0x440ef58 / 0x440ef60 are 1.0, 0.5 and 1e-7;
 *   - every pixel's sx + 1e-7 and sy + 1e-7 lie in (-1, 1e9), by a bound of the recurrence with its rounding error: then the truncation is in range and the index is >= 0;
 *   - nothing the function writes (the frame below S, the destination rows) touches anything it reads after writing: the argument slots, the coefficients, the row table, the source image (all of it that the
 *     indices can reach), and the destination rows do not touch the frame;
 *   - 1 <= W, H < 2^20; rows < 2^16 (not the y1 < y0 path); each row at most 2^16 pixels; |pitch| * (H+1) < 2^31 (so the 32-bit product of the guest does not wrap).
 * Anything else: the lifted body runs. */
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include "ss_test_env.h"
#include <string.h>
#ifndef __EMSCRIPTEN__
#include <signal.h>
#endif
#if defined(__SSE__) && !defined(__EMSCRIPTEN__)
#include <xmmintrin.h>
#endif

#include "ss_hle.h"
#include "ss_callback.h"
#include "ss_realmod.h"
#include "ss_runtime.h"
#include "ss_sse.h"
#include "ss_sse_more.h"
#include "ss_mxcsr.h"
#include "ss_filedlg.h"
#include "ss_vfs.h"

#if defined(__clang__)
#pragma clang fp contract(off)
#endif
#pragma STDC FP_CONTRACT OFF

#define WARP_BASE UINT64_C(0x2000000)
#define WARP_MODULE "dsp_ippv2_x64.dll"
#define WARP_C_ONE UINT64_C(0x440ef50)
#define WARP_C_HALF UINT64_C(0x440ef58)
#define WARP_C_EPS UINT64_C(0x440ef60)

static int g_init;
static int g_base_ok = -1;
static ss_hle_stats g_wst;
static int g_printed;

const ss_hle_stats *ss_hle_warp_bilin_stats(void) { return &g_wst; }

static void stats_line(void) {
    if (g_wst.calls)
        fprintf(stderr, "ss_hle: warp_bilin (f_33d6e70) calls=%llu handled=%llu fallback=%llu rows=%llu pixels=%llu\n",
                (unsigned long long)g_wst.calls, (unsigned long long)g_wst.handled, (unsigned long long)g_wst.fallback, (unsigned long long)g_wst.rows,
                (unsigned long long)g_wst.pixels);
}

static void print_stats(void) {
    if (g_printed) return;
    g_printed = 1;
    stats_line();
}

#ifndef __EMSCRIPTEN__
/* The native harness ends a run with abort() (ss_stop, the end of a G3 script) and has its own SIGABRT handler (installed before our first call): the statistics are
 * printed from a handler that is put in front of it at the first call of the guard, and then passes the signal on. */
static struct sigaction g_old_abort;

static void on_abort(int sig, siginfo_t *si, void *uc) {
    print_stats();
    if (g_old_abort.sa_flags & SA_SIGINFO) {
        if (g_old_abort.sa_sigaction) g_old_abort.sa_sigaction(sig, si, uc);
    } else if (g_old_abort.sa_handler != SIG_DFL && g_old_abort.sa_handler != SIG_IGN) {
        g_old_abort.sa_handler(sig);
    }
    signal(sig, SIG_DFL);
    raise(sig);
}

static void hook_abort(void) {
    struct sigaction sa;
    memset(&sa, 0, sizeof sa);
    sa.sa_sigaction = on_abort;
    sa.sa_flags = SA_SIGINFO;
    sigaction(SIGABRT, &sa, &g_old_abort);
}
#else
#define hook_abort() ((void)0)
#endif

/* The first call of a guard (decision 0243: HLE is on; the off and check modes and the statistics line every N calls were diagnostics of the environment). */
static void hle_init(void) {
    g_init = 1;
    atexit(print_stats);
    hook_abort();
}

/* The function is the one of dsp_ippv2_x64.dll at the base 0x2000000 only (the constants it reads are at that address): the link must say that module is there. */
static int base_ok(void) {
    uint64_t n, i;
    if (g_base_ok >= 0) return g_base_ok;
    g_base_ok = 0;
    if (!ss_realmod_total) return 0;
    n = ss_realmod_total();
    for (i = 0; i < n; i++) {
        const char *nm = ss_realmod_name((int)i);
        if (nm && !strcmp(nm, WARP_MODULE) && ss_realmod_base((int)i) == WARP_BASE) g_base_ok = 1;
    }
    return g_base_ok;
}

static inline uint32_t ld32(uint64_t a) { return (uint32_t)ss_ld(a, 4); }

static int addr_ok(uint64_t a, uint64_t n) {
    if (a + n < a) return 0;
#if defined(SS_WASM32) || defined(SS_CHECK_HI32)
    if ((a + n) >> 32) return 0;
#endif
    return 1;
}

static int overlap(uint64_t a, uint64_t an, uint64_t b, uint64_t bn) { return an && bn && a < b + bn && b < a + an; }

/* ---- f_33d6e70 ---- */

typedef struct {
    uint64_t S, src, dst, tbl, coef;
    int32_t sp, dp, y0, y1, W, H;
    uint32_t nrows;
    double c[6];
} warp_plan;

/* Appends the dst ranges of the call (used by the check mode): ranges[i] = {address, bytes}. */
typedef struct { uint64_t a, n; } hrange;

static int ok_coef(double d) {
    double a = d < 0 ? -d : d;
    return d == 0 || (a >= 1e-30 && a <= 1e30);
}

static int host_fp_ok(void) {
#if defined(__SSE__) && !defined(__EMSCRIPTEN__)
    return (_mm_getcsr() & 0xe040u) == 0; /* RC = 0 (bits 13-14), no FTZ (bit 15), no DAZ (bit 6) */
#else
    return 1;
#endif
}

/* Decides whether the host does this call, without touching anything. With `rg` it also lists the destination rows. */
static int warp_plan_make(warp_plan *p, hrange *rg, size_t *nrg, size_t cap) {
    uint64_t S = R[4], bits, F, hull_lo, hull_n;
    uint32_t r;
    double sx0, sy0;
    size_t nr = 0;
    int64_t spa, hull_rows;
    if (nrg) *nrg = 0;
    if (S < 256 || ((S - 200) & 15) || !addr_ok(S - 200, 200 + 0x60)) return 0;
    F = S - 200;
    if ((ss_mxcsr & 0x6000u) || (ss_mxcsr & 0x1fa0u) != 0x1fa0u) return 0;
    if (!host_fp_ok()) return 0;
    p->S = S;
    p->src = R[1];
    p->dst = R[2];
    p->sp = (int32_t)(uint32_t)R[8];
    p->dp = (int32_t)(uint32_t)R[9];
    p->y0 = (int32_t)ld32(S + 0x28);
    p->y1 = (int32_t)ld32(S + 0x30);
    p->tbl = ss_ld(S + 0x38, 8);
    p->coef = ss_ld(S + 0x40, 8);
    p->W = (int32_t)ld32(S + 0x48);
    p->H = (int32_t)ld32(S + 0x50);
    if ((int32_t)((uint32_t)p->y1 - (uint32_t)p->y0) < 0) return 0; /* the js path of the entry: left to the lifted body */
    p->nrows = (uint32_t)p->y1 - (uint32_t)p->y0 + 1u;
    if (p->nrows == 0 || p->nrows > (1u << 16) || p->W < 1 || p->H < 1 || p->W >= (1 << 20) || p->H >= (1 << 20)) return 0;
    if (!addr_ok(p->coef, 0x30) || !addr_ok(p->tbl, 8u * (uint64_t)p->nrows) || !addr_ok(p->src, 1)) return 0;
    if (overlap(p->coef, 0x30, F, 200) || overlap(p->tbl, 8u * (uint64_t)p->nrows, F, 200)) return 0;
    if (ss_ld(WARP_C_ONE, 8) != UINT64_C(0x3ff0000000000000) || ss_ld(WARP_C_HALF, 8) != UINT64_C(0x3fe0000000000000) || ss_ld(WARP_C_EPS, 8) != UINT64_C(0x3e7ad7f29abcaf48)) return 0;
    for (r = 0; r < 6; r++) {
        bits = ss_ld(p->coef + 8u * r, 8);
        memcpy(&p->c[r], &bits, 8);
        if (!ok_coef(p->c[r])) return 0;
    }
    /* the source bytes the indices can reach: rows 0..H (the row below the last index is read), bytes 0 .. 4W+3 of each, at the pitch (no 32-bit wrap of index*pitch) */
    spa = p->sp < 0 ? -(int64_t)p->sp : (int64_t)p->sp;
    hull_rows = (int64_t)p->H;
    if (spa * (hull_rows + 1) >= ((int64_t)1 << 31)) return 0;
    if (p->sp >= 0) {
        hull_lo = p->src;
        hull_n = (uint64_t)(spa * hull_rows) + 4u * (uint64_t)p->W + 4u;
    } else {
        if (p->src < (uint64_t)(spa * hull_rows)) return 0;
        hull_lo = p->src - (uint64_t)(spa * hull_rows);
        hull_n = (uint64_t)(spa * hull_rows) + 4u * (uint64_t)p->W + 4u;
    }
    if (!addr_ok(hull_lo, hull_n) || overlap(hull_lo, hull_n, F, 200)) return 0;
    sx0 = p->c[1] * (double)p->y0 + p->c[2];
    sy0 = (double)p->y0 * p->c[4] + p->c[5];
    for (r = 0; r < p->nrows; r++) {
        int32_t xs = (int32_t)ld32(p->tbl + 8u * r), xe = (int32_t)ld32(p->tbl + 8u * r + 4);
        if (xs <= xe) {
            int64_t n64 = (int64_t)xe - (int64_t)xs + 1;
            double sxs, sys, dn, errx, erry, lox, hix, loy, hiy, ex, ey;
            uint64_t d0;
            if (xs < -(1 << 20) || xe > (1 << 20) || n64 > (1 << 16)) return 0;
            dn = (double)n64;
            sxs = p->c[0] * (double)xs + sx0;
            sys = (double)xs * p->c[3] + sy0;
            ex = sxs + dn * p->c[0];
            ey = sys + dn * p->c[3];
            errx = (dn + 4) * 2.3e-16 * ((sxs < 0 ? -sxs : sxs) + dn * (p->c[0] < 0 ? -p->c[0] : p->c[0]) + 1.0);
            erry = (dn + 4) * 2.3e-16 * ((sys < 0 ? -sys : sys) + dn * (p->c[3] < 0 ? -p->c[3] : p->c[3]) + 1.0);
            lox = (sxs < ex ? sxs : ex) - errx;
            hix = (sxs > ex ? sxs : ex) + errx;
            loy = (sys < ey ? sys : ey) - erry;
            hiy = (sys > ey ? sys : ey) + erry;
            if (!(lox > -0.999 && hix < 1.0e9 && loy > -0.999 && hiy < 1.0e9)) return 0;
            d0 = p->dst + (uint64_t)((int64_t)r * (int64_t)p->dp) + (uint64_t)(int64_t)(int32_t)((uint32_t)xs * 4u);
            if (!addr_ok(d0, 4u * (uint64_t)n64)) return 0;
            if (overlap(d0, 4u * (uint64_t)n64, F, 200 + 0x60) || overlap(d0, 4u * (uint64_t)n64, p->coef, 0x30) || overlap(d0, 4u * (uint64_t)n64, p->tbl, 8u * (uint64_t)p->nrows) ||
                overlap(d0, 4u * (uint64_t)n64, hull_lo, hull_n))
                return 0;
            if (rg && nr < cap) { rg[nr].a = d0; rg[nr].n = 4u * (uint64_t)n64; nr++; }
            else if (rg) return 0;
        }
        sx0 = sx0 + p->c[1];
        sy0 = sy0 + p->c[4];
    }
    if (nrg) *nrg = nr;
    return 1;
}

/* The pixels. Returns the number of the last row that had pixels, or -1; adds the numbers of rows and pixels done to *pix. */
static int64_t warp_pixels(const warp_plan *p, uint64_t *pix) {
    const double c0 = p->c[0], c1 = p->c[1], c3 = p->c[3], c4 = p->c[4];
    const double eps = 1.0000000000000000e-7;
    const int32_t W = p->W, H = p->H;
    const int64_t sp64 = p->sp, dp64 = p->dp;
    const uint8_t *const src = (const uint8_t *)(uintptr_t)p->src;
    double sx0 = c1 * (double)p->y0 + p->c[2];
    double sy0 = (double)p->y0 * c4 + p->c[5];
    int64_t last = -1;
    uint32_t r;
    uint64_t npix = 0;
    for (r = 0; r < p->nrows; r++) {
        int32_t xs = (int32_t)ld32(p->tbl + 8u * r), xe = (int32_t)ld32(p->tbl + 8u * r + 4);
        if (xs <= xe) {
            uint32_t n = (uint32_t)xe - (uint32_t)xs + 1u, k;
            double sx = c0 * (double)xs + sx0, sy = (double)xs * c3 + sy0;
            uint8_t *d = (uint8_t *)(uintptr_t)(p->dst + (uint64_t)((int64_t)r * dp64) + (uint64_t)(int64_t)(int32_t)((uint32_t)xs * 4u));
            last = r;
            npix += n;
            for (k = 0; k < n; k++) {
                int32_t ix = (int32_t)(sx + eps), iy = (int32_t)(sy + eps);
                double fx, fy;
                const uint8_t *pp, *qq;
                int c;
                if (ix < W) fx = sx - (double)ix;
                else { fx = 1.0; ix = W - 1; }
                if (iy < H) fy = sy - (double)iy;
                else { fy = 1.0; iy = H - 1; }
                pp = src + (int64_t)(int32_t)((uint32_t)ix << 2) + (int64_t)(int32_t)((uint32_t)iy * (uint32_t)p->sp);
                qq = pp + sp64;
                for (c = 0; c < 4; c++) {
                    double a = (double)pp[c], b = (double)pp[4 + c], e = (double)qq[c], f = (double)qq[4 + c];
                    double top = a + (b - a) * fx;
                    double bot = e + (f - e) * fx;
                    double v = (0.5 + top) + (bot - top) * fy;
                    d[c] = (uint8_t)(int32_t)v;
                }
                d += 4;
                sx = sx + c0;
                sy = sy + c3;
            }
        }
        sx0 = sx0 + c1;
        sy0 = sy0 + c4;
    }
    *pix += npix;
    return last;
}

static void warp_exec(const warp_plan *p) {
    const uint64_t S = p->S, F = S - 200;
    const int64_t dp64 = p->dp;
    ss_xmm x4, x5;
    double sx0 = p->c[1] * (double)p->y0 + p->c[2], sy0 = (double)p->y0 * p->c[4] + p->c[5];
    int64_t last;
    uint32_t r;
    uint64_t pix = 0;

    ss_st(S - 8, 8, R[14]);
    ss_st(S - 16, 8, R[15]);
    ss_st(S - 24, 8, R[5]);
    ss_stxa(F + 0x20, X[11]);
    ss_stxa(F + 0x30, X[12]);
    ss_stxa(F + 0x40, X[13]);
    ss_stxa(F + 0x50, X[14]);
    ss_stxa(F + 0x60, X[15]);
    ss_st(F + 0x70, 8, R[3]);
    ss_st(F + 0x78, 8, R[6]);
    ss_st(F + 0x80, 8, R[7]);
    ss_st(F + 0x88, 8, R[12]);
    ss_st(F + 0x90, 8, R[13]);

    last = warp_pixels(p, &pix);
    g_wst.rows += p->nrows;
    g_wst.pixels += pix;
    if (last >= 0) {
        ss_st(F + 0xa8, 4, (uint64_t)(uint32_t)last);
        ss_st(F + 0xa0, 8, (uint64_t)dp64);
        ss_st(F + 0x98, 8, p->dst + (uint64_t)((int64_t)last * dp64));
    }

    for (r = 0; r < p->nrows; r++) {
        sx0 = sx0 + p->c[1];
        sy0 = sy0 + p->c[4];
    }
    memset(&x4, 0, sizeof x4);
    memset(&x5, 0, sizeof x5);
    x4.f64[0] = sy0;
    x5.f64[0] = sx0;
    R[0] = (uint32_t)(p->W - 1);
    R[1] = (uint32_t)(p->H - 1);
    R[2] = p->dst + (uint64_t)((int64_t)p->nrows * dp64);
    R[9] = p->nrows;
    R[10] = p->nrows;
    R[11] = (uint64_t)dp64;
    memset(&X[0], 0, sizeof X[0]);
    memset(&X[1], 0, sizeof X[1]);
    memset(&X[2], 0, sizeof X[2]);
    memset(&X[3], 0, sizeof X[3]);
    X[0].f64[0] = p->c[4];
    X[1].f64[0] = p->c[1];
    X[2].f64[0] = p->c[3];
    X[3].f64[0] = p->c[0];
    X[4] = x4;
    X[5] = x5;
    (void)ss_op_add(64, F, 0xb0, 0);
}

int ss_hle_warp_bilin_run(void) {
    warp_plan p;
    if (!base_ok() || !warp_plan_make(&p, NULL, NULL, 0)) return 0;
    warp_exec(&p);
    return 1;
}

/* The guard of the generated code: 1 when the host did everything the function does. */
int ss_hle_warp_bilin(void) {
    if (!g_init) hle_init();
    g_wst.calls++;
    if (ss_hle_warp_bilin_run()) { g_wst.handled++; return 1; }
    g_wst.fallback++;
    return 0;
}

/* File > Manage files (Issue #1521): FileMenuClick, the form's OnClick, is also the OnClick of the item 'ManageFilesMenu' (the DFM copy of ss_res.c).
 * The sender (rdx) is the item: its Tag is the TComponent field at +0x18 (the DFM's Tag writes that field). That item opens the file window
 * (ss_filedlg_manage_open) and the lifted body does not run for it. Any other sender runs the lifted body (0). */
int ss_hle_manage_files_click(void) {
    uint64_t sender = R[2];
    if (sender == 0 || ss_ld(sender + 0x18u, 4) != 0x4d46u) return 0;
    (void)ss_filedlg_manage_open();
    return 1;
}

int ss_hle_trace_plugin_database(void) {
    /* f_107f660 selects the Plugin database in the Browser (menu and shortcut).
     * Its tree can already be cached. Read the current database root from the
     * guest settings: f_10dd4d0 uses this same field to form Installed\. */
    uint64_t slot = ss_ld(UINT64_C(0x15e16e0), 8);
    uint64_t settings = slot ? ss_ld(slot, 8) : 0;
    uint64_t database = settings ? ss_ld(settings + 0x110u, 8) : 0;
    if (database) ss_vfs_note_plugin_database(database);
    /* Only the log is affected; the lifted handler still opens the Browser. */
    return 0;
}

/* Picker trace (Issue #3265): read-only taps of the label drawing (rva:0x2c99c0) and the tile blit (rva:0x2c01a0) of TPlugListForm (the Plugin picker).
 * Both always return 0, so the lifted bodies run, and neither writes to the guest. While the window-API trace is on, each call writes one line to stderr:
 *   picker-trace: trace_picker_label ret=<return address> rcx=.. rdx=.. r8=.. r9=..
 *   picker-trace: trace_picker_tile_blit ret=<return address> rcx=.. rdx=.. r8d=.. r9d=..
 * ret is the return address at the entry ([rsp]). The values are the registers at the entry, as the guard sees them. The caption in r8 is read only when it is a
 * Delphi string (checked with addr_ok first), and then the line `picker-text: c=<count> units=<hex>` follows the trace line. */
extern int ss_win_api_trace_on(void) __attribute__((weak));

static int picker_trace_on(void) { return ss_win_api_trace_on && ss_win_api_trace_on(); }

int ss_hle_trace_picker_label(void) {
    if (!picker_trace_on()) return 0;
    fprintf(stderr, "picker-trace: trace_picker_label ret=%#llx rcx=%#llx rdx=%#llx r8=%#llx r9=%#llx\n", (unsigned long long)ss_ld(R[4], 8),
            (unsigned long long)R[1], (unsigned long long)R[2], (unsigned long long)R[8], (unsigned long long)R[9]);
    /* The caption (the third argument, r8) is a Delphi string: its element size (2) at -10 and its length at -4. Read it only when that holds. */
    const uint64_t s = R[8];
    if (s < 12 || !addr_ok(s - 12, 12) || ss_ld(s - 10, 2) != 2) return 0;
    const uint32_t n = ld32(s - 4);
    if (!n || n > 256 || !addr_ok(s, 2u * n)) return 0;
    fprintf(stderr, "picker-text: c=%u units=", (unsigned)n);
    for (uint32_t i = 0; i < n; i++) fprintf(stderr, "%s%04x", i ? " " : "", (unsigned)ss_ld(s + 2 * i, 2));
    fputc('\n', stderr);
    return 0;
}

int ss_hle_trace_picker_tile_blit(void) {
    if (picker_trace_on())
        fprintf(stderr, "picker-trace: trace_picker_tile_blit ret=%#llx rcx=%#llx rdx=%#llx r8d=%d r9d=%d\n", (unsigned long long)ss_ld(R[4], 8),
                (unsigned long long)R[1], (unsigned long long)R[2], (int)(int32_t)R[8], (int)(int32_t)R[9]);
    return 0;
}

/* The caption strings of ss_hle_cpu_load_caption: a Delphi UnicodeString header (codepage, element size, refcount -1, length) and the text,
 * one for each percentage 0..100. They are static, so they outlive the call; the guest never frees them (refcount -1) and the gauge may keep the pointer. */
typedef struct {
    uint32_t padding;
    uint16_t codepage, element_size;
    int32_t refcount;
    uint32_t length;
    uint16_t text[5];
} ss_hle_caption;
static ss_hle_caption g_cpu_caption[101];

/* f_11fb5c0 puts min(load, 1) * chartHeight into CPU Load History and advances
 * its ring cursor before calling f_6a2180. The native caption update earlier
 * in that routine is gated on a change in the gauge's quantized Position;
 * in particular it never sets ValueText if Position stays at its initial 0.
 * Read the sample just written and use the existing CPU gauge's ValueText
 * setter, independent of Position. Do not change the history or its timing.
 * This is a tap (ss_hle.h): it returns 0 and the lifted body runs after it. */
int ss_hle_cpu_load_caption(void) {
    const uint64_t history_slot = 0x193fbb0u, toolbar_slot = 0x16ba6d0u;
    if (ss_ld(R[4], 8) != 0x11fb7b5u || ss_ld(0x15dff90u, 8) != history_slot ||
        ss_ld(0x15e2eb8u, 8) != toolbar_slot || ss_ld(0x15e4528u, 8) != 0x193fb78u ||
        ss_ld(0x15e1ed8u, 8) != 0x193fbb8u) return 0;

    const uint64_t history = R[1];
    const uint32_t count = (uint32_t)R[2], next = ld32(0x193fb78u);
    if (history < 0x10008u || history != ss_ld(history_slot, 8) || !count || next >= count ||
        !addr_ok(history, (uint64_t)count * 4) || ss_ld(history - 8, 8) != count) return 0;

    const uint32_t last = next ? next - 1 : count - 1;
    uint32_t sample_bits = ld32(history + (uint64_t)last * 4), height_bits = ld32(0x193fbb8u);
    float sample, height;
    memcpy(&sample, &sample_bits, sizeof sample);
    memcpy(&height, &height_bits, sizeof height);
    if (!(isfinite(height) && height > 0.0f && sample >= 0.0f && sample <= height)) return 0;

    const uint64_t toolbar = ss_ld(toolbar_slot, 8);
    if (toolbar < 0x10000u || !addr_ok(toolbar, 0x810) || ss_ld(toolbar, 8) != 0xdc66a8u) return 0;
    const uint64_t gauge = ss_ld(toolbar + 0x808u, 8);
    if (gauge < 0x10000u || !addr_ok(gauge, 0x3b8) || ss_ld(gauge, 8) != 0x7c6e60u) return 0;

    const unsigned pct = (unsigned)((double)sample * 100.0 / height + 0.5);
    if (pct > 100) return 0;
    ss_hle_caption *caption = &g_cpu_caption[pct];
    unsigned n = 0;
    if (pct >= 100) caption->text[n++] = '1';
    if (pct >= 10) caption->text[n++] = '0' + pct / 10 % 10;
    caption->text[n++] = '0' + pct % 10;
    caption->text[n++] = '%';
    caption->text[n] = 0;
    caption->codepage = 1200;
    caption->element_size = 2;
    caption->refcount = -1;
    caption->length = n;

    // Keep the inputs and flags as they were for the history function, which
    // still runs normally after this tap. The setter performs its own no-op check.
    uint64_t regs[16];
    ss_eflags flags = FL;
    unsigned char volatile_xmm[6 * 16];
    void *xmm = ss_xmm_state_ptr();
    memcpy(regs, R, sizeof regs);
    if (xmm) memcpy(volatile_xmm, xmm, sizeof volatile_xmm);
    ss_call_guest(0x7f31e0u, gauge, (uintptr_t)caption->text, 0, 0);
    if (xmm) memcpy(xmm, volatile_xmm, sizeof volatile_xmm);
    memcpy(R, regs, sizeof regs);
    FL = flags;
    return 0;
}

typedef uint32_t ss_hle_v4u32 __attribute__((vector_size(16), aligned(1)));
typedef uint16_t ss_hle_v8u16 __attribute__((vector_size(16)));

/* elastique_x64.dll rva:0x2ca5b0: MSVC memcpy/memmove (rcx=dst, rdx=src, r8=len -> rax=dst).
 * Compiles to native WASM bulk memory.copy and eliminates <16B jump-table fallback to ss-interp. */
int ss_hle_msvc_memcpy(void) {
    uint64_t dst = R[1], src = R[2], len = R[8];
    if (len == 0) {
        R[0] = dst;
        return 1;
    }
    if (dst == 0 || src == 0 || len > (UINT64_C(1) << 30) || !addr_ok(dst, len) || !addr_ok(src, len)) return 0;
    memmove((void *)(uintptr_t)dst, (void *)(uintptr_t)src, (size_t)len);
    R[0] = dst;
    return 1;
}

/* FLEngine_x64.dll rva:0xe5d370 (0x125d370): restart helper called from CreateFruityInstance epilogue when GetWantRestart() == 1.
 * Emits a structured stderr marker so the browser worker reloads cleanly after OPFS registry flush. */
int ss_hle_restart_fl(void) {
    fprintf(stderr, "ss: restart-requested\n");
    fflush(stderr);
    return 1;
}

/* FLEngine_x64.dll rva:0x2a77b0 (f_6a77b0): Graphics32 SSE2 pixel-byte alpha scale.
 * rcx=src, rdx=dst, r8=count (32-bit pixels), r9d=scale (u16). Each byte b -> packuswb(pmulhuw(b<<8, scale)). */
int ss_hle_gr32_alpha_scale(void) {
    uint64_t src = R[1], dst = R[2], count = R[8], bytes;
    uint16_t scale = (uint16_t)R[9];
    const uint8_t *s;
    uint8_t *d;
    size_t i = 0, nbytes;

    if (count == 0) {
        R[8] = 0;
        return 1;
    }
    if (count > (UINT64_C(1) << 26)) return 0;
    bytes = count * 4u;
    if (src == 0 || dst == 0 || !addr_ok(src, bytes) || !addr_ok(dst, bytes)) return 0;
    if (dst != src && overlap(src, bytes, dst, bytes)) return 0;

    s = (const uint8_t *)(uintptr_t)src;
    d = (uint8_t *)(uintptr_t)dst;
    nbytes = (size_t)bytes;
    if (scale <= 256u) {
        ss_hle_v8u16 vs = { scale, scale, scale, scale, scale, scale, scale, scale };
        for (; i + 16u <= nbytes; i += 16u) {
            ss_hle_v8u16 lo = { s[i + 0], s[i + 1], s[i + 2], s[i + 3], s[i + 4], s[i + 5], s[i + 6], s[i + 7] };
            ss_hle_v8u16 hi = { s[i + 8], s[i + 9], s[i + 10], s[i + 11], s[i + 12], s[i + 13], s[i + 14], s[i + 15] };
            lo = (lo * vs) >> 8;
            hi = (hi * vs) >> 8;
            d[i + 0] = (uint8_t)lo[0]; d[i + 1] = (uint8_t)lo[1]; d[i + 2] = (uint8_t)lo[2]; d[i + 3] = (uint8_t)lo[3];
            d[i + 4] = (uint8_t)lo[4]; d[i + 5] = (uint8_t)lo[5]; d[i + 6] = (uint8_t)lo[6]; d[i + 7] = (uint8_t)lo[7];
            d[i + 8] = (uint8_t)hi[0]; d[i + 9] = (uint8_t)hi[1]; d[i + 10] = (uint8_t)hi[2]; d[i + 11] = (uint8_t)hi[3];
            d[i + 12] = (uint8_t)hi[4]; d[i + 13] = (uint8_t)hi[5]; d[i + 14] = (uint8_t)hi[6]; d[i + 15] = (uint8_t)hi[7];
        }
        for (; i < nbytes; i++) {
            d[i] = (uint8_t)(((uint32_t)s[i] * (uint32_t)scale) >> 8);
        }
    } else {
        for (; i < nbytes; i++) {
            int16_t q = (int16_t)(((uint32_t)s[i] * (uint32_t)scale) >> 8);
            d[i] = q < 0 ? 0u : (q > 255 ? 255u : (uint8_t)q);
        }
    }
    R[1] = src + bytes;
    R[2] = dst + bytes;
    R[8] = 0;
    return 1;
}

/* FLEngine_x64.dll rva:0x2a7b70 (f_6a7b70): Graphics32 SSE2 32-bit pixel fill (rcx=dst, edx=color32, r8=count). */
int ss_hle_gr32_fill_u32(void) {
    uint64_t dst = R[1], count = R[8], bytes;
    uint32_t val = (uint32_t)R[2];
    ss_hle_v4u32 v = { val, val, val, val };
    uint8_t *d;
    size_t n;

    if (count == 0) {
        X[0].u32[0] = val; X[0].u32[1] = val; X[0].u32[2] = val; X[0].u32[3] = val;
        R[8] = 0;
        return 1;
    }
    if (count > (UINT64_C(1) << 26)) return 0;
    bytes = count * 4u;
    if (dst == 0 || !addr_ok(dst, bytes)) return 0;

    d = (uint8_t *)(uintptr_t)dst;
    n = (size_t)count;
    while (n >= 16u) {
        ss_hle_v4u32 *p = (ss_hle_v4u32 *)d;
        p[0] = v; p[1] = v; p[2] = v; p[3] = v;
        d += 64;
        n -= 16u;
    }
    while (n >= 4u) {
        *(ss_hle_v4u32 *)d = v;
        d += 16;
        n -= 4u;
    }
    while (n > 0u) {
        memcpy(d, &val, 4u);
        d += 4;
        n--;
    }
    X[0].u32[0] = val; X[0].u32[1] = val; X[0].u32[2] = val; X[0].u32[3] = val;
    R[1] = dst + bytes;
    R[8] = 0;
    return 1;
}

/* FLEngine_x64.dll rva:0x2a7d20 (f_6a7d20): Graphics32 SSE2 16-byte (4-pixel) pattern fill (rcx=pat16, rdx=dst, r8=count). */
int ss_hle_gr32_fill_pat16(void) {
    uint64_t pat = R[1], dst = R[2], count = R[8], bytes;
    ss_hle_v4u32 p;
    uint32_t pat4[4];
    uint8_t *d;
    size_t n, k;

    if (count > (UINT64_C(1) << 26) || pat == 0 || !addr_ok(pat, 16u)) return 0;
    if (count == 0) {
        R[8] = 0;
        return 1;
    }
    bytes = count * 4u;
    if (dst == 0 || !addr_ok(dst, bytes) || overlap(pat, 16u, dst, bytes)) return 0;

    memcpy(&p, (const void *)(uintptr_t)pat, 16u);
    memcpy(pat4, &p, 16u);
    d = (uint8_t *)(uintptr_t)dst;
    n = (size_t)count;
    while (n >= 8u) {
        ss_hle_v4u32 *out = (ss_hle_v4u32 *)d;
        out[0] = p;
        out[1] = p;
        d += 32;
        n -= 8u;
    }
    if (n >= 4u) {
        *(ss_hle_v4u32 *)d = p;
        d += 16;
        n -= 4u;
    }
    for (k = 0; k < n; k++) {
        memcpy(d + 4u * k, &pat4[k], 4u);
    }
    R[2] = dst + bytes;
    R[8] = 0;
    return 1;
}
