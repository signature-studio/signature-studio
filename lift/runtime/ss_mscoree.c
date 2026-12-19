/* mscoree.dll answers (Issue #2543; ss_mscoree.h). No CLR is started, so no managed code runs.
 * _CorDllMain returns FALSE, and the last error is ERROR_DLL_INIT_FAILED (1114; System Error Codes: "A dynamic link library (DLL) initialization routine failed."). The entry of the
 * managed DLL fails, so its load fails and the caller takes its "could not load" path. The guest goes on.
 * CorExitProcess is an exit request, as ExitProcess is (ss_proc.c): returning from it would let the program run on and hide the end of the run, so the run is stopped by name,
 * with the exit code. The first call of _CorDllMain is printed by ss_warn (not modelled), as the other answers the runtime does not model. */
#include <stdint.h>
#include <stdio.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_imports.h"
#include "ss_mscoree.h"

#define SS_ERROR_DLL_INIT_FAILED 1114u

void ss_imp__CorDllMain(void)
{
    static const char api[] = "_CorDllMain";

    ss_warn(api, 0);
    ss_set_last_error(SS_ERROR_DLL_INIT_FAILED);
    R[0] = 0;
}

void ss_imp_CorExitProcess(void)
{
    char why[160];

    snprintf(why, sizeof why, "the runtime asked to end the process (exit code %u); stopped here, not exited", (unsigned)(uint32_t)R[1]);
    ss_stop("CorExitProcess", why);
}
