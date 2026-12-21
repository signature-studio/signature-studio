/* HLE: host implementations of lifted guest functions (decision 0162, PROVISIONAL; the mechanism is decision 0151's reference implementation).
 *
 * `fe-lift lift ... --hle-entries FILE` puts a guard in front of the first instruction of each listed function:
 *     { extern int ss_hle_<name>(void); if (ss_hle_<name>()) return; }
 * ss_hle_<name>() returns 1 when the host did everything the function does - the same registers (R, X), flags (FL) and memory as the lifted body
 * leaves, so the function just returns - and 0 when it does not handle this call; it has not touched anything then and the lifted body runs.
 * The one exception is a tap (see ss_hle_cpu_load_caption below): it always returns 0, so the lifted body runs, and it may change guest state for its own purpose.
 * Without --hle-entries the generated C has no guard, and this file's code is never called.
 *
 * The run has one mode: the host implementation runs where its conditions hold, the lifted body elsewhere. The statistics go to stderr at exit (native: also on SIGABRT).
 *
 * The one implementation: the guest function at 0x33d6e70 of dsp_ippv2_x64.dll rebased to 0x2000000 (f_33d6e70), the inner loop of Intel IPP's
 * ippiWarpAffineQuad_8u_C4R (docs/decisions/0151-hle-first-step.md section W, docs/decisions/0162-dsp-hot-function-hle.md). */
#ifndef SS_HLE_H
#define SS_HLE_H

#include <stdint.h>

/* Counters of one guard (calls that reached it; handled by the host; given back to the lifted body). */
typedef struct {
    uint64_t calls, handled, fallback;
    uint64_t rows, pixels;
} ss_hle_stats;

/* f_33d6e70: a bilinear affine warp of a 4-channel byte image into rows of a destination, in double precision. The guard, and the same function
 * without the counters (for the tests; it answers 0 when the plan does not hold). */
int ss_hle_warp_bilin(void);
int ss_hle_warp_bilin_run(void);
const ss_hle_stats *ss_hle_warp_bilin_stats(void);

int ss_hle_manage_files_click(void);
int ss_hle_record_arm(void);
int ss_hle_record_audio_setup(void);
int ss_hle_msvc_memcpy(void);
int ss_hle_restart_fl(void);
int ss_hle_gr32_alpha_scale(void);
int ss_hle_gr32_fill_u32(void);
int ss_hle_gr32_fill_pat16(void);

/* Tap: f_6a2180 (the CPU Load caption update; rva 0x2a2180, entry cpu_load_caption in sigengine-hle-entries.txt).
 * Definition of the tap mode:
 *   - return value: always 0, so the lifted body of f_6a2180 runs after the tap; the tap is never a handler and is not counted in ss_hle_stats;
 *   - side effect: when the history sample just written by f_11fb5c0 (the newest entry, checked against its call site) is valid, the tap sets the
 *     CPU gauge's ValueText to the percentage of that sample through the guest setter at 0x7f31e0; nothing else is written, and the tap is a no-op otherwise;
 *   - guest state: the tap saves and restores R, FL and the XMM registers around the setter call, so the lifted body sees the state it would see without the tap;
 *   - ordering: the tap runs before the body. The body's own caption update, gated on a change of the gauge's quantized Position, runs after it and
 *     may set ValueText again; that later write is the one that stays for this call. The strings the tap passes are static and never freed (see ss_hle.c). */
int ss_hle_cpu_load_caption(void);

#endif
