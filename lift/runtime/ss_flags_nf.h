/* Decision 0155 (provisional): the helpers of ss_flags.h that compute the result and leave FL alone. fe-lift --dead-flags uses them for an instruction whose
 * flag writes nothing reads (flag liveness over the closure). The value is the one of the helper of the same name (ss_op_add -> ss_nf_add, ...);
 * the stop on a count above the operand width is kept. */
#ifndef SS_FLAGS_NF_H
#define SS_FLAGS_NF_H

#include "ss_ai.h"
#include "ss_flags.h"

static inline SS_AI uint64_t ss_nf_add(unsigned w, uint64_t a, uint64_t b, uint8_t cin) {
    return (a + b + cin) & ss_mask(w);
}

static inline SS_AI uint64_t ss_nf_sub(unsigned w, uint64_t a, uint64_t b, uint8_t bin) {
    return (a - b - bin) & ss_mask(w);
}

static inline SS_AI uint64_t ss_nf_logic(unsigned w, uint64_t r) {
    return r & ss_mask(w);
}

static inline SS_AI uint64_t ss_nf_inc(unsigned w, uint64_t a) {
    return (a + 1) & ss_mask(w);
}

static inline SS_AI uint64_t ss_nf_dec(unsigned w, uint64_t a) {
    return (a - 1) & ss_mask(w);
}

static inline SS_AI uint64_t ss_nf_neg(unsigned w, uint64_t a) {
    return (0 - a) & ss_mask(w);
}

static inline SS_AI uint64_t ss_nf_shl(unsigned w, uint64_t a, uint64_t cnt) {
    uint64_t m = ss_mask(w);
    unsigned c = ss_cnt(w, cnt);
    a &= m;
    if (c == 0) {
        return a;
    }
    if (__builtin_expect(c > w, 0)) {
        ss_bad_count();
    }
    return (a << c) & m;
}

static inline SS_AI uint64_t ss_nf_shr(unsigned w, uint64_t a, uint64_t cnt) {
    uint64_t m = ss_mask(w);
    unsigned c = ss_cnt(w, cnt);
    a &= m;
    if (c == 0) {
        return a;
    }
    if (__builtin_expect(c > w, 0)) {
        ss_bad_count();
    }
    return a >> c;
}

static inline SS_AI uint64_t ss_nf_sar(unsigned w, uint64_t a, uint64_t cnt) {
    uint64_t m = ss_mask(w);
    unsigned c = ss_cnt(w, cnt);
    a &= m;
    if (c == 0) {
        return a;
    }
    if (__builtin_expect(c > w, 0)) {
        ss_bad_count();
    }
    return (uint64_t)(ss_sext(w, a) >> c) & m;
}

static inline SS_AI uint64_t ss_nf_imul(unsigned w, uint64_t a, uint64_t b) {
    return (uint64_t)((__int128)ss_sext(w, a) * (__int128)ss_sext(w, b)) & ss_mask(w);
}

#endif
