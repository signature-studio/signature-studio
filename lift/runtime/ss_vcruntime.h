/* Handlers of runtime/ss_vcruntime.c (Issue #3391, Type-B B1-3a): the MSVC x64 run-time type information of vcruntime140 (__RTDynamicCast, __RTtypeid
 * and __RTCastToVoid). The arguments are in R[1], R[2], R[8], R[9] and ss_arg(5); the result is in R[0]. */
#pragma once

void ss_imp___RTDynamicCast(void);
void ss_imp___RTtypeid(void);
void ss_imp___RTCastToVoid(void);
void ss_imp___CxxFrameHandler3(void);
