/* UCRT startup imports used by the lifted CPython DLL (Issue #2716). */
#include "ss_ucrt.h"
#include "ss_runtime.h"
#include "ss_callback.h"

/* Microsoft Learn, _initterm and _initterm_e: walk a half-open array of
 * function pointers, skipping NULL entries. Only _initterm_e checks results. */
static uint32_t run_initializers(int checked)
{
    uint64_t end = R[2];
    for (uint64_t slot = R[1]; slot < end; slot += 8) {
        uint64_t fn = ss_ld(slot, 8);
        if (fn != 0) {
            uint32_t result = (uint32_t)ss_call_guest(fn, 0, 0, 0, 0);
            if (checked && result != 0) return result;
        }
    }
    return 0;
}

void ss_imp__initterm(void)
{
    (void)run_initializers(0);
}

void ss_imp__initterm_e(void)
{
    R[0] = run_initializers(1);
}

/* _onexit_table_t has three pointer-sized fields (first, last, end). The
 * UCRT initializes an empty table, but leaves a populated table intact. */
void ss_imp__initialize_onexit_table(void)
{
    uint64_t table = R[1];
    if (table == 0) {
        R[0] = UINT32_MAX;
        return;
    }
    if (ss_ld(table, 8) == ss_ld(table + 16, 8)) {
        ss_st(table, 8, 0);
        ss_st(table + 8, 8, 0);
        ss_st(table + 16, 8, 0);
    }
    R[0] = 0;
}
