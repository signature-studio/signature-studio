/* Decision 0161 (provisional): SS_AI marks the small static inline helpers of the runtime headers (ss_ld, ss_st, ss_op_*, ss_cc, the SSE and the no-flags helpers) for
 * always_inline, but only in a translation unit that is compiled with -DSS_ALWAYS_INLINE. Without the macro SS_AI is empty and every header is what it was.
 * Why per unit: decision 0151 measured that wasm -Oz leaves these helpers as calls (57% of the node samples of a start-up) and that always_inline on the units that
 * hold the start-up (the top N of docs/investigations/hle1/tables/hot-units.tsv) takes most of the gain for a part of the wasm growth (all 92 units: +58.6%). */
#ifndef SS_AI_H
#define SS_AI_H

#ifdef SS_ALWAYS_INLINE
#define SS_AI __attribute__((always_inline))
#else
#define SS_AI
#endif

#endif
