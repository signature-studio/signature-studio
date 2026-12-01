/* Direction flag for string instructions in fe-lift output.
 *
 * ss_df: 0 increments RSI and RDI, 1 decrements them. It is not in ss_eflags
 * because ss_flags.h has no DF. It is defined in ss_string.c, which must be
 * linked with the generated translation unit. The generated bodies declare it
 * with `extern uint8_t ss_df;` and do not include this header.
 */
#ifndef SS_STRING_H
#define SS_STRING_H

#include <stdint.h>

extern uint8_t ss_df;

#endif
