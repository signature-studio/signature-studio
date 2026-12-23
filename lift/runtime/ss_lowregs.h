/* The guest register file R and the flags FL (and the XMM file X, ss_sse.h, and the AVX upper halves YH, ss_vex.h) of the wasm build (decisions 0155, 0234; decision 0243: this is the only layout, there is no -D for it).
 * R, FL and X are the first 0x300 bytes of ONE thread-local block `ss_ctx` (runtime/ss_ctx_tls.c), R +0x000, FL +0x100, X +0x200, YH +0x400 (bits 255:128 of YMM0..15, read and written in place by the direct wasm of ss-wasmgen, so that no exchange is needed at a call), so that another WebAssembly instance (a second Worker on
 * the same shared memory) has its own guest register file. In wasm every access to a data symbol is `i32.const <index>; i64.load offset=<address>` and the address of a symbol (GLOBAL_BASE =
 * 2^28) takes 5 bytes of LEB128; the block is addressed from __tls_base. This header is checked in and maintained by hand: the former generator lift/harness/two/lowregs.py is not in this tree (L-008).
 * ss_runtime.h includes it only when SS_LOWREGS (and SS_LOWREGS_X) is defined, which it does for the wasm build (__EMSCRIPTEN__); in that build the generated C must not define the names R and FL itself, because they are macros here. The generated C is the same text (it uses the names R, FL, X); the
 * direct wasm of ss-wasmgen (--tls-ctx) addresses the block as `global.get __tls_base` + `global.get c.ss_ctx` (the export of the offset of `ss_ctx`). */
#ifndef SS_LOWREGS_H
#define SS_LOWREGS_H
#include <stdint.h>
struct ss_landing;
#ifdef __cplusplus
extern "C" { extern thread_local unsigned char ss_ctx[] __attribute__((aligned(64))); }
#else
extern _Thread_local unsigned char ss_ctx[] __attribute__((aligned(64)));
#endif
#define SS_CTX_R              0x000
#define SS_CTX_FL             0x100
#define SS_CTX_X              0x200
#define SS_CTX_HYB_BUF        0x300
#define SS_CTX_MXCSR          0x340
#define SS_CTX_PROGRESS_COUNT 0x348
#define SS_CTX_PROGRESS_LIMIT 0x350
#define SS_CTX_LANDING_TOP    0x358
#define SS_CTX_TEB_CUR        0x360
#define SS_CTX_TLS_CUR        0x364
#define SS_CTX_CUR_TID        0x368
#define SS_CTX_YH             0x400
#define SS_CTX_SIZE           0x500
#define R                  (*(uint64_t (*)[16])(ss_ctx + SS_CTX_R))
#define FL                 (*(ss_eflags *)(ss_ctx + SS_CTX_FL))
#define ss_mxcsr          (*(uint32_t *)(ss_ctx + SS_CTX_MXCSR))
#define ss_progress_count (*(uint64_t *)(ss_ctx + SS_CTX_PROGRESS_COUNT))
#define ss_progress_limit (*(uint64_t *)(ss_ctx + SS_CTX_PROGRESS_LIMIT))
#define ss_landing_top    (*(struct ss_landing **)(ss_ctx + SS_CTX_LANDING_TOP))
#define ss_teb_cur        (*(uint8_t **)(ss_ctx + SS_CTX_TEB_CUR))
#define ss_tls_cur        (*(uint64_t **)(ss_ctx + SS_CTX_TLS_CUR))
#define ss_cur_tid        (*(uint32_t *)(ss_ctx + SS_CTX_CUR_TID))
#endif
