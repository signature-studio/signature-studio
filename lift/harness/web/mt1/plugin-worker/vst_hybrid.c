/* Hybrid direct-wasm <-> C runtime bridge for external VST3 plugin workers (Project Crucible M4-C).
 * Zero Emscripten glue, zero fe-lift C-lift: direct ss-wasmgen code calls into the C runtime through
 * ss_hyb_* (lift/harness/hyb1/hybrid_glue.c), routes wrapped ss_mxcsr_load through wasm-ld --wrap,
 * and delegates any unlowered cold function to weak ss_interp_exec (M4-A) when linked. */
#include <stdint.h>
#include <stdio.h>

#include "ss_env.h"
#include "ss_mxcsr.h"
#include "ss_runtime.h"

/* Re-export wrapped ss_mxcsr_load under its original import name for direct ss-wasmgen calls:
 * wasm-ld --wrap=ss_mxcsr_load rewrites the body's call to __wrap_ss_mxcsr_load. */
__attribute__((used, noinline, export_name("ss_mxcsr_load")))
void vst_hyb_mxcsr_load(uint64_t a)
{
    ss_mxcsr_load(a);
}

/* Weak hook to M4-A's compact x86-64 interpreter (libss_interp.a) for any cold unlowered function. */
extern int32_t ss_interp_exec(void *ctx, uint64_t entry_va) __attribute__((weak));

__attribute__((used, noinline))
void ss_vst_fallback(uint64_t va)
{
    if (ss_interp_exec) {
        ss_interp_exec((void *)ss_ctx, va);
        return;
    }
    char why[160];
    snprintf(why, sizeof why, "unlowered VST3 function at %#llx reached without ss-interp", (unsigned long long)va);
    ss_stop("vst-fallback", why);
}
