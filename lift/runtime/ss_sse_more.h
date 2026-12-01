/* Packed SSE helpers for fe-lift output: PACKUSWB, PADDW, ADDPS, SUBPS, MULPS,
 * MINPS, MAXPS. Defined in ss_sse_more.c. The generated code declares each one
 * at block scope. See docs/decisions/0013-more-insns.md. */
#ifndef SS_SSE_MORE_H
#define SS_SSE_MORE_H

#include "ss_sse.h"

ss_xmm ss_packuswb(ss_xmm a, ss_xmm b);
ss_xmm ss_paddw(ss_xmm a, ss_xmm b);
ss_xmm ss_addps(ss_xmm a, ss_xmm b);
ss_xmm ss_subps(ss_xmm a, ss_xmm b);
ss_xmm ss_mulps(ss_xmm a, ss_xmm b);
ss_xmm ss_minps(ss_xmm a, ss_xmm b);
ss_xmm ss_maxps(ss_xmm a, ss_xmm b);

#endif
