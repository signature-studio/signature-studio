/* The opt-in per-function instruction counter of a lifted module (decision 0165). count_fn.py turns the generated units into units that call SS_CNTF(fid, n, s, p, x, v) once at the
 * start of every basic block (and SS_CNTCALL(fid) at the entry of every function): n = original instructions of the block, s = scalar SSE floating-point ones, p = other SSE ones
 * (a line that uses X[]), x = x87 ones (mnemonic f*), v = VEX-encoded ones (mnemonic v*; AVX/AVX2/FMA). The rest is integer. The generated C of the default build is not changed:
 * the instrumented units are separate files; without -DSS_COUNT the macros are empty. rep-prefixed string instructions count as one per execution. */
#ifndef SS_COUNTF_H
#define SS_COUNTF_H
#include <stdint.h>
extern uint64_t ss_icount, ss_icount_s, ss_icount_p, ss_icount_x, ss_icount_v;
extern uint64_t ss_fn_n[], ss_fn_s[], ss_fn_p[], ss_fn_x[], ss_fn_v[], ss_fn_calls[];
#ifdef SS_COUNT
#define SS_CNTF(fid, n, s, p, x, v) (ss_icount += (n), ss_icount_s += (s), ss_icount_p += (p), ss_icount_x += (x), ss_icount_v += (v), \
    ss_fn_n[fid] += (n), ss_fn_s[fid] += (s), ss_fn_p[fid] += (p), ss_fn_x[fid] += (x), ss_fn_v[fid] += (v))
#define SS_CNTCALL(fid) (ss_fn_calls[fid]++)
#else
#define SS_CNTF(fid, n, s, p, x, v) ((void)0)
#define SS_CNTCALL(fid) ((void)0)
#endif
#endif
