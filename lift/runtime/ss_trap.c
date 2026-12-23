/* Guest traps (Issue #2842): an int3 / int n / ud2 of the guest and a VEX form that the lowering does not translate stop the run.
 * The lowering calls ss_trap_stop with the VA of the trapping instruction right before its unreachable, so the stop names the place.
 * `row` is the import call that falls straight into the trap (Issue #3029): its entry in ss_resp_table, or UINT32_MAX when there is none, so the stop names the import too.
 * The stop is ss_stop_process_end: no plugin call catches it (ss_plugin_guard_fault is not called, ss_realmod.c), so a trap inside a plugin call ends the run. */
#include <stdint.h>
#include <stdio.h>

#include "ss_env.h"
#include "ss_modules.h"

/* weak, as in ss_filedlg.c: without the table the stop still names the trap, but no import */
extern const ss_resp_entry ss_resp_table[] __attribute__((weak));
extern const uint64_t ss_resp_count __attribute__((weak));

__attribute__((used, noinline, noreturn)) void ss_trap_stop(uint64_t va, uint32_t kind, uint32_t row)
{
    static const char *const names[] = { "interrupt", "exception", "vex" };
    const char *klass = kind < 3 ? names[kind] : "unknown";
    if (ss_resp_table != NULL && row < ss_resp_count)
        fprintf(stderr, "fle: guest trap at %#llx (%s) after call %s!%s\n", (unsigned long long)va, klass, ss_resp_table[row].dll, ss_resp_table[row].name);
    else
        fprintf(stderr, "fle: guest trap at %#llx (%s)\n", (unsigned long long)va, klass);
    ss_stop_process_end("guest trap", "the run stops at the trapping instruction named above");
}
