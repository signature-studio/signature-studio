/* mscoree.dll answers (Issue #2543; ss_mscoree.h). No CLR is started, so no managed code runs.
 * _CorDllMain returns FALSE, and the last error is ERROR_DLL_INIT_FAILED (1114; System Error Codes: "A dynamic link library (DLL) initialization routine failed."). The entry of the managed DLL
 * fails, so its load fails and the caller takes its "could not load" path.
 * CorExitProcess has no result. With no CLR there is nothing to shut down, so the call returns and the caller goes on with its own exit. Neither answer stops the guest.
 * The first call of each name is printed by ss_warn (not modelled), as the other answers the runtime does not model. */
#include <stdint.h>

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
    static const char api[] = "CorExitProcess";

    ss_warn(api, 0);
}
