/* Definition of the string-instruction direction flag. Starts at 0 (CLD), as the
 * Windows x64 ABI requires at function entry. See ss_string.h. */
#include "ss_string.h"

uint8_t ss_df = 0;
