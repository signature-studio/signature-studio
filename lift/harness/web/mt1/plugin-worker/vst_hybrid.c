/* Hybrid direct-wasm <-> C runtime bridge for external VST3 plugin workers (Project Crucible M4-C).
 * Zero Emscripten glue, zero fe-lift C-lift: direct fe-wasmgen code calls into the C runtime through
 * fle_hyb_* (lift/harness/hyb1/hybrid_glue.c), routes wrapped fle_mxcsr_load through wasm-ld --wrap,
 * and delegates any unlowered cold function to weak fle_interp_exec (M4-A) when linked. */
#include <stdint.h>
#include <stdio.h>

#include "fle_env.h"
#include "fle_mxcsr.h"
#include "fle_runtime.h"

/* Re-export wrapped fle_mxcsr_load under its original import name for direct fe-wasmgen calls:
 * wasm-ld --wrap=fle_mxcsr_load rewrites the body's call to __wrap_fle_mxcsr_load. */
__attribute__((used, noinline, export_name("fle_mxcsr_load")))
void vst_hyb_mxcsr_load(uint64_t a)
{
    fle_mxcsr_load(a);
}

/* Weak hook to M4-A's compact x86-64 interpreter (libfe_interp.a) for any cold unlowered function. */
extern int32_t fle_interp_exec(void *ctx, uint64_t entry_va) __attribute__((weak));

__attribute__((used, noinline))
void fle_vst_fallback(uint64_t va)
{
    if (fle_interp_exec) {
        fle_interp_exec((void *)fle_ctx, va);
        return;
    }
    char why[160];
    snprintf(why, sizeof why, "unlowered VST3 function at %#llx reached without fe-interp", (unsigned long long)va);
    fle_stop("vst-fallback", why);
}
