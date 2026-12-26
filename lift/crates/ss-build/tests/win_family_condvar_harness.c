/* Issue #3045: the condition variable family (kernel32!InitializeConditionVariable, SleepConditionVariableCS, WakeConditionVariable,
 * WakeAllConditionVariable in ss_sys.c), run natively with one guest thread. win_family_compliance.rs compiles this file with ss_sys.c and links it with
 * --unresolved-symbols=ignore-all: the scheduler functions (ss_thread.c) are not linked, so ss_thread_wait_cv is NULL and the one-thread path runs. The
 * mode "infinite" makes a call that waits forever with one thread, which must stop the run. */
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_sys.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

#define ERROR_TIMEOUT 1460u

void ss_imp_TryEnterCriticalSection(void);

uint64_t R[16];
static uint32_t last_error;

void ss_set_last_error(uint32_t code) { last_error = code; }
void ss_stop(const char *api, const char *why) { fprintf(stderr, "FAIL stop in %s: %s\n", api, why); exit(1); }
uint32_t ss_thread_current(void) { return 0; }
uint32_t ss_thread_count(void) { return 1; }

static uint64_t tick_now(void)
{
    R[1] = 0;
    ss_imp_GetTickCount();
    return R[0];
}

int main(int argc, char **argv)
{
    uint64_t cv[2] = { ~UINT64_C(0), ~UINT64_C(0) };
    uint64_t cs[8] = { 0 };
    uint64_t t0, t1;

    if (argc == 2 && strcmp(argv[1], "infinite") == 0) {
        R[1] = (uint64_t)(uintptr_t)cs;
        ss_imp_InitializeCriticalSection();
        R[1] = (uint64_t)(uintptr_t)cs;
        ss_imp_EnterCriticalSection();
        R[1] = (uint64_t)(uintptr_t)cv;
        R[2] = (uint64_t)(uintptr_t)cs;
        R[8] = UINT32_MAX;
        ss_imp_SleepConditionVariableCS();
        printf("not stopped\n");
        return 1;
    }

    /* InitializeConditionVariable: the 8 bytes are zero, and the bytes after them are not written */
    R[1] = (uint64_t)(uintptr_t)cv;
    ss_imp_InitializeConditionVariable();
    CHECK(cv[0] == 0 && cv[1] == ~UINT64_C(0));

    /* the section is held twice (recursion 2): a time-out returns FALSE with ERROR_TIMEOUT, advances the clock by the time-out and leaves the section held */
    R[1] = (uint64_t)(uintptr_t)cs;
    ss_imp_InitializeCriticalSection();
    R[1] = (uint64_t)(uintptr_t)cs;
    ss_imp_EnterCriticalSection();
    R[1] = (uint64_t)(uintptr_t)cs;
    ss_imp_EnterCriticalSection();
    t0 = tick_now();
    R[1] = (uint64_t)(uintptr_t)cv;
    R[2] = (uint64_t)(uintptr_t)cs;
    R[8] = 100;
    last_error = 0;
    ss_imp_SleepConditionVariableCS();
    CHECK(R[0] == 0 && last_error == ERROR_TIMEOUT);
    t1 = tick_now();
    CHECK(t1 - t0 >= 100);

    /* a zero time-out returns FALSE with ERROR_TIMEOUT and the section is still held by this thread */
    R[1] = (uint64_t)(uintptr_t)cv;
    R[2] = (uint64_t)(uintptr_t)cs;
    R[8] = 0;
    last_error = 0;
    ss_imp_SleepConditionVariableCS();
    CHECK(R[0] == 0 && last_error == ERROR_TIMEOUT);

    /* one thread releases nothing: the section is still held at its recursion count (TryEnter takes a third level, and three releases leave no level) */
    R[1] = (uint64_t)(uintptr_t)cs;
    ss_imp_TryEnterCriticalSection();
    CHECK(R[0] == 1);
    R[1] = (uint64_t)(uintptr_t)cs;
    ss_imp_LeaveCriticalSection();
    R[1] = (uint64_t)(uintptr_t)cs;
    ss_imp_LeaveCriticalSection();
    R[1] = (uint64_t)(uintptr_t)cs;
    ss_imp_LeaveCriticalSection();

    /* a wake with no waiter is not an error and leaves the variable's bytes as they were */
    R[1] = (uint64_t)(uintptr_t)cv;
    ss_imp_WakeConditionVariable();
    R[1] = (uint64_t)(uintptr_t)cv;
    ss_imp_WakeAllConditionVariable();
    CHECK(cv[0] == 0 && cv[1] == ~UINT64_C(0));

    printf("ok condvar: time-out returns FALSE with ERROR_TIMEOUT and keeps the section held, wakes without waiters leave the variable unchanged\n");
    return 0;
}
