/* Host portability layer, the parts that are not header-only (docs/decisions/0045-wasm-port.md).
 * Everything here is used only by a build that sets SS_CHECK_HI32 (wasm, or a test); a native
 * build links it and never calls it. */
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

#include "ss_runtime.h"
#include "ss_host.h"

/* A stop with a name that the harness report classifies (trace.c: "ss_addr_hi32"). */
void ss_addr_fault(uint64_t a, unsigned n, int store)
{
    fprintf(stderr, "fle: guest address %#llx (%u-byte %s) has bits above 32 set: not representable in wasm32 (a native run faults here) [ss_addr_hi32]\n",
            (unsigned long long)a, n, store ? "store" : "load");
    ss_fatal_stop("ss_addr_fault");
}

