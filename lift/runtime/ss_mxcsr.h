/* MXCSR for fe-lift output: one variable for the runtime. STMXCSR and LDMXCSR
 * go through ss_mxcsr_store and ss_mxcsr_load (runtime/ss_mxcsr.c).
 * The reset value is 0x1F80 (Intel SDM Vol. 1, MXCSR; LDMXCSR "default MXCSR
 * value at reset is 1F80H"). */
#ifndef SS_MXCSR_H
#define SS_MXCSR_H

#include <stdint.h>
#include "ss_runtime.h"

/* STMXCSR m32: writes ss_mxcsr to the 32-bit location at address a. */
void ss_mxcsr_store(uint64_t a);

/* LDMXCSR m32: reads the 32-bit location at address a into ss_mxcsr.
 * Aborts if a reserved bit (31:16) is set. */
void ss_mxcsr_load(uint64_t a);

#endif
