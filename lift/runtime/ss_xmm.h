/* The XMM register file, for runtime code that needs ABI arguments but not SSE instruction helpers. */
#pragma once

#include <stdint.h>

typedef union {
    uint64_t u64[2];
    uint32_t u32[4];
    float f32[4];
    double f64[2];
} ss_xmm;

#ifdef SS_LOWREGS_X
#include "ss_lowregs.h"   /* decision 0234 (mt3, B-prime stage 1): X is +0x200 and ss_hyb_buf is +0x300 of the thread-local block ss_ctx */
#define X           (*(ss_xmm (*)[16])(ss_ctx + SS_CTX_X))
#define YH          (*(ss_xmm (*)[16])(ss_ctx + SS_CTX_YH))
#define ss_hyb_buf (*(ss_xmm (*)[4])(ss_ctx + SS_CTX_HYB_BUF))
#else
extern ss_xmm X[16];
__attribute__((weak)) ss_xmm ss_hyb_buf_native[4];
#define ss_hyb_buf ss_hyb_buf_native
/* Weak TLS definition: each OS Web Worker gets its own AVX upper register halves. On wasm YH is the block ss_ctx (SS_CTX_YH). */
_Thread_local ss_xmm YH[16] __attribute__((weak)) = { 0 };
#endif

_Static_assert(sizeof(ss_xmm) == 16, "ss_xmm is 128 bits");
