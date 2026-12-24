/* Handlers of runtime/ss_crt_vital.c (Issue #2915, Vital.vst3): the api-ms-win-crt-{convert,heap,locale,runtime,time,utility} and vcruntime140 imports that
 * the rows at the end of harness/seeds/ship6-imports.txt name. Arguments in R[1], R[2], R[8], R[9]; the result in R[0]. The stdio entries are in ss_ucrt_stdio.h,
 * getenv is in ss_env.h and the ws2_32 entries are in ss_wall_net.h. */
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

/* api-ms-win-crt-locale */
void ss_imp__create_locale(void);
void ss_imp_localeconv(void);

/* api-ms-win-crt-utility */
void ss_imp_qsort(void);

/* api-ms-win-crt-time */
void ss_imp__gmtime64_s(void);
void ss_imp__localtime64_s(void);
void ss_imp__mktime64(void);
void ss_imp__ftime64_s(void);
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
