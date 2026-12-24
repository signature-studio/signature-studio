/* Handlers of runtime/ss_vcruntime.c (Issue #3042, B1-3): the vcruntime140 run-time type information. Arguments in R[1], R[2], R[8], R[9] (and the stack for the
 * fifth); the result in R[0]. The setjmp, longjmp and C++ exception entries stay in ss_crt_vital.h and ss_env.h. */
#pragma once

/* vcruntime140 */
void ss_imp___RTDynamicCast(void);
void ss_imp___RTtypeid(void);
void ss_imp___RTCastToVoid(void);
