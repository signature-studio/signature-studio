/* Decision 0234 (mt3, B-prime stage 1; decision 0243: the wasm build always has it): the thread-local block that holds the guest register file R (+0x000), the flags FL (+0x100), the XMM file X (+0x200) and the AVX upper halves YH (+0x400) (runtime/ss_lowregs.h).
 * One block per WebAssembly instance (per Worker that runs guest code); the cooperative guest threads of one instance still share it and still save and restore it by value (ss_thread.c). The direct wasm of
 * ss-wasmgen --tls-ctx addresses it as `global.get __tls_base + global.get c.ss_ctx; load offset=<the field>`; the build exports ss_ctx (a TLS symbol: wasm-ld exports its offset in the segment), so no address of the link is in the code.
 * On native this file is empty. */
#ifdef __EMSCRIPTEN__
#include "ss_runtime.h"   /* SS_LOWREGS (the wasm target), ss_lowregs.h, ss_flags.h */
/* Initialized TLS image: FL = SS_UNDEF (0xff x 6), ss_mxcsr = 0x1F80, ss_progress_limit = UINT64_MAX; all other fields zero. */
_Thread_local unsigned char ss_ctx[SS_CTX_SIZE] __attribute__((aligned(64), used)) = {
    [SS_CTX_FL + 0] = 0xff, [SS_CTX_FL + 1] = 0xff, [SS_CTX_FL + 2] = 0xff, [SS_CTX_FL + 3] = 0xff, [SS_CTX_FL + 4] = 0xff, [SS_CTX_FL + 5] = 0xff,
    [SS_CTX_MXCSR + 0] = 0x80, [SS_CTX_MXCSR + 1] = 0x1f,
    [SS_CTX_PROGRESS_LIMIT + 0] = 0xff, [SS_CTX_PROGRESS_LIMIT + 1] = 0xff, [SS_CTX_PROGRESS_LIMIT + 2] = 0xff, [SS_CTX_PROGRESS_LIMIT + 3] = 0xff,
    [SS_CTX_PROGRESS_LIMIT + 4] = 0xff, [SS_CTX_PROGRESS_LIMIT + 5] = 0xff, [SS_CTX_PROGRESS_LIMIT + 6] = 0xff, [SS_CTX_PROGRESS_LIMIT + 7] = 0xff,
};
_Static_assert(sizeof(ss_eflags) == 6, "ss_ctx_tls.c: the six flag bytes");
_Static_assert(SS_CTX_SIZE == 0x500, "ss_ctx_tls.c: 1280-byte TLS block");
#endif
