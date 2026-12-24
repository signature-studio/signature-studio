/* Handlers of runtime/ss_crt_vital.c (Issue #3041, B1-2; the rows of Issue #2915): the api-ms-win-crt-{convert,heap,locale,math,runtime,string,time,utility}
 * and vcruntime140 imports that the rows at the end of harness/seeds/ship6-imports.txt name. Arguments in R[1], R[2], R[8], R[9] (the fifth and sixth on the
 * guest stack); the result in R[0], or in xmm0 for a float or double result. The stdio entries are in ss_ucrt_stdio.h, getenv is in ss_env.h and the ws2_32
 * entries are in ss_wall_net.h. The math functions that ss_env.c answers (sin, cos, sinf, ldexp, frexp, ...) are declared in ss_env.h. */
#pragma once

/* api-ms-win-crt-heap */
void ss_imp_malloc(void);
void ss_imp_calloc(void);
void ss_imp_realloc(void);
void ss_imp_free(void);
void ss_imp__aligned_malloc(void);
void ss_imp__aligned_realloc(void);
void ss_imp__aligned_free(void);
void ss_imp__callnewh(void);

/* api-ms-win-crt-runtime */
void ss_imp__beginthreadex(void);
void ss_imp__endthreadex(void);
void ss_imp__initialize_onexit_table(void);
void ss_imp__register_onexit_function(void);
void ss_imp__execute_onexit_table(void);
void ss_imp__crt_atexit(void);
void ss_imp__cexit(void);
void ss_imp__initterm(void);
void ss_imp__initterm_e(void);
void ss_imp__configure_narrow_argv(void);
void ss_imp__initialize_narrow_environment(void);
void ss_imp__fpreset(void);
void ss_imp__seh_filter_dll(void);
void ss_imp__invoke_watson(void);
void ss_imp_exit(void);
void ss_imp_abort(void);
void ss_imp_terminate(void);

/* api-ms-win-crt-convert */
void ss_imp_mbstowcs(void);
void ss_imp_wcstombs(void);
void ss_imp__strtoi64(void);
void ss_imp__strtoui64(void);
void ss_imp_strtof(void);
void ss_imp__wtoi(void);
void ss_imp__wtol(void);
void ss_imp__wtoi64(void);
void ss_imp_wcstod(void);

/* api-ms-win-crt-string (the _mbs functions) */
void ss_imp__mbslen(void);
void ss_imp__mbscmp(void);
void ss_imp__mbsicmp(void);
void ss_imp__mbschr(void);
void ss_imp__mbsrchr(void);
void ss_imp__mbsstr(void);

/* api-ms-win-crt-locale */
void ss_imp__create_locale(void);
void ss_imp_localeconv(void);

/* api-ms-win-crt-utility */
void ss_imp_qsort(void);
void ss_imp_qsort_s(void);
void ss_imp_bsearch_s(void);

/* api-ms-win-crt-math (the functions that ss_env.c does not answer) */
void ss_imp_asin(void);
void ss_imp_atan(void);
void ss_imp_sinh(void);
void ss_imp_cosh(void);
void ss_imp_tanh(void);
void ss_imp_asinh(void);
void ss_imp_acosh(void);
void ss_imp_atanh(void);
void ss_imp_sqrt(void);
void ss_imp_fabs(void);
void ss_imp_floor(void);
void ss_imp_ceil(void);
void ss_imp_trunc(void);
void ss_imp_rint(void);
void ss_imp_nearbyint(void);
void ss_imp_cbrt(void);
void ss_imp_erf(void);
void ss_imp_erfc(void);
void ss_imp_lgamma(void);
void ss_imp_tgamma(void);
void ss_imp_exp2(void);
void ss_imp_expm1(void);
void ss_imp_log1p(void);
void ss_imp_log2(void);
void ss_imp_log10(void);
void ss_imp_hypot(void);
void ss_imp_fmin(void);
void ss_imp_fmax(void);
void ss_imp_remainder(void);
void ss_imp_nextafter(void);
void ss_imp_fdim(void);
void ss_imp_copysign(void);
void ss_imp_acosf(void);
void ss_imp_asinhf(void);
void ss_imp_acoshf(void);
void ss_imp_atanhf(void);
void ss_imp_sinhf(void);
void ss_imp_coshf(void);
void ss_imp_tanhf(void);
void ss_imp_sqrtf(void);
void ss_imp_fabsf(void);
void ss_imp_floorf(void);
void ss_imp_ceilf(void);
void ss_imp_truncf(void);
void ss_imp_rintf(void);
void ss_imp_nearbyintf(void);
void ss_imp_cbrtf(void);
void ss_imp_erff(void);
void ss_imp_erfcf(void);
void ss_imp_lgammaf(void);
void ss_imp_tgammaf(void);
void ss_imp_exp2f(void);
void ss_imp_expm1f(void);
void ss_imp_log1pf(void);
void ss_imp_fmodf(void);
void ss_imp_hypotf(void);
void ss_imp_remainderf(void);
void ss_imp_nextafterf(void);
void ss_imp_fdimf(void);
void ss_imp_modf(void);
void ss_imp_modff(void);
void ss_imp_frexpf(void);
void ss_imp_ldexpf(void);
void ss_imp_scalbn(void);
void ss_imp_ilogb(void);
void ss_imp_lround(void);
void ss_imp_lrint(void);
void ss_imp_llround(void);
void ss_imp_llrint(void);
void ss_imp_fma(void);
void ss_imp_fmaf(void);
void ss_imp_logb(void);
void ss_imp_logbf(void);
void ss_imp_ilogbf(void);
void ss_imp_scalbnf(void);
void ss_imp_scalbln(void);
void ss_imp_scalblnf(void);
void ss_imp_lrintf(void);
void ss_imp_llrintf(void);
void ss_imp_lroundf(void);
void ss_imp_llroundf(void);
void ss_imp_remquo(void);
void ss_imp_remquof(void);
void ss_imp_nan(void);
void ss_imp_nanf(void);
void ss_imp_nexttoward(void);
void ss_imp_nexttowardf(void);

/* api-ms-win-crt-time */
void ss_imp__gmtime64_s(void);
void ss_imp__localtime64_s(void);
void ss_imp__mktime64(void);
void ss_imp__ftime64_s(void);
void ss_imp_strftime(void);
void ss_imp_wcsftime(void);

/* vcruntime140 */
void ss_imp___C_specific_handler(void);
void ss_imp___RTDynamicCast(void);
void ss_imp___current_exception(void);
void ss_imp___current_exception_context(void);
void ss_imp___intrinsic_setjmp(void);
void ss_imp__setjmp(void);
void ss_imp__setjmpex(void);
void ss_imp_longjmp(void);
void ss_imp___std_exception_copy(void);
void ss_imp___std_exception_destroy(void);
void ss_imp___std_type_info_destroy_list(void);
