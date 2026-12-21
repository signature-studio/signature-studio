/* Guest traps (Issue #2842): an int3 / int n / ud2 of the guest and a VEX form that the lowering does not translate stop the run.
 * The lowering calls ss_trap_stop with the VA of the trapping instruction right before its unreachable, so the stop names the place.
 * The stop is ss_stop_process_end: no plugin call catches it (ss_plugin_guard_fault is not called, ss_realmod.c), so a trap inside a plugin call ends the run. */
#include <stdint.h>
#include <stdio.h>

#include "ss_env.h"

__attribute__((used, noinline, noreturn)) void ss_trap_stop(uint64_t va, uint32_t kind)
{
    static const char *const names[] = { "interrupt", "exception", "vex" };
    fprintf(stderr, "fle: guest trap at %#llx (%s)\n", (unsigned long long)va, kind < 3 ? names[kind] : "unknown");
    ss_stop_process_end("guest trap", "the run stops at the trapping instruction named above");
}
