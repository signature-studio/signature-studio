/* Issue #3045: the condition variable family with OS workers (pthreads with ss_is_os_worker) in one native process. ss_sys.c is linked alone: the
 * scheduler (ss_thread.c) is absent, so every wait is an OS wait on the futex word of its own record (ss_futex_wait32 below), and no wake of another
 * variable can be taken for it. The guest registers R are one global array, so a call holds gate from its arguments to its result and gives the gate
 * up only inside the futex wait, where the runtime blocks. win_family_compliance.rs compiles this file with ss_sys.c. */
#include <errno.h>
#include <inttypes.h>
#include <linux/futex.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/syscall.h>
#include <time.h>
#include <unistd.h>

#include "ss_runtime.h"
#include "ss_sys.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

#define ERROR_TIMEOUT 1460u
#define SS_INFINITE 0xFFFFFFFFu

_Thread_local int ss_is_os_worker;
uint64_t R[16];

static pthread_mutex_t gate = PTHREAD_MUTEX_INITIALIZER;
static _Thread_local uint32_t tid;
static _Thread_local uint32_t last_error;
static uint64_t cs[8];
static uint64_t cv_a[2], cv_x[2], cv_y[2], cv_q[2], cv_z[2];
static uint32_t entered, done;
static uint32_t wait_order[3];
static _Thread_local int probe_armed;
static uint32_t probe_go, probe_taken;

void ss_set_last_error(uint32_t code) { last_error = code; }
void ss_stop(const char *api, const char *why) { fprintf(stderr, "FAIL stop in %s: %s\n", api, why); exit(1); }
uint32_t ss_thread_current(void) { return tid; }
uint32_t ss_thread_count(void) { return 1; }

static int futex_wait(uint32_t *addr, uint32_t expected, int64_t timeout_ns)
{
    struct timespec ts = { .tv_sec = timeout_ns / 1000000000, .tv_nsec = timeout_ns % 1000000000 };

    if (syscall(SYS_futex, addr, FUTEX_WAIT_PRIVATE, expected, &ts, NULL, 0) == 0) return 0;
    if (errno == EAGAIN) return 1;
    if (errno == ETIMEDOUT) return 2;
    return 3;
}

/* The wasm convention: 0 woken, 1 the word differs, 2 timed out. */
int ss_futex_wait32(uint32_t *addr, uint32_t expected, int64_t timeout_ns)
{
    int r;

    pthread_mutex_unlock(&gate);
    r = futex_wait(addr, expected, timeout_ns);
    pthread_mutex_lock(&gate);
    return r;
}

int ss_futex_notify(uint32_t *addr, uint32_t count)
{
    return (int)syscall(SYS_futex, addr, FUTEX_WAKE_PRIVATE, count, NULL, NULL, 0);
}

static void sleep_ms(unsigned ms)
{
    struct timespec ts = { .tv_sec = ms / 1000u, .tv_nsec = (long)(ms % 1000u) * 1000000L };

    nanosleep(&ts, NULL);
}

static uint64_t api_call(void (*fn)(void), uint64_t a1, uint64_t a2, uint32_t ms)
{
    uint64_t r;

    pthread_mutex_lock(&gate);
    R[1] = a1;
    R[2] = a2;
    R[8] = ms;
    fn();
    r = R[0];
    pthread_mutex_unlock(&gate);
    return r;
}

struct job {
    uint64_t cv;
    uint32_t ms;
    uint32_t id;
    uint64_t r;
    uint32_t err;
};

static void *worker(void *arg)
{
    struct job *j = arg;

    tid = j->id;
    ss_is_os_worker = 1;
    api_call(ss_imp_EnterCriticalSection, (uint64_t)(uintptr_t)cs, 0, 0);
    /* the section is held here, and the sleep that follows lists this worker before it releases the section: the count is the wait order */
    wait_order[__atomic_fetch_add(&entered, 1u, __ATOMIC_SEQ_CST)] = j->id;
    j->r = api_call(ss_imp_SleepConditionVariableCS, j->cv, (uint64_t)(uintptr_t)cs, j->ms);
    j->err = last_error;
    api_call(ss_imp_LeaveCriticalSection, (uint64_t)(uintptr_t)cs, 0, 0);
    __atomic_fetch_add(&done, 1u, __ATOMIC_SEQ_CST);
    return NULL;
}

static pthread_t spawn(struct job *j, uint64_t cv, uint32_t ms, uint32_t id)
{
    pthread_t t;

    j->cv = cv;
    j->ms = ms;
    j->id = id;
    j->r = 99;
    j->err = 0;
    CHECK(pthread_create(&t, NULL, worker, j) == 0);
    return t;
}

/* Returns with the section held by the caller, once n workers have entered and each has released the section inside its wait (so each is listed). */
static void wait_entered(uint32_t n)
{
    int i;

    for (i = 0; i < 20000; i++) {
        api_call(ss_imp_EnterCriticalSection, (uint64_t)(uintptr_t)cs, 0, 0);
        if (__atomic_load_n(&entered, __ATOMIC_SEQ_CST) == n) return;
        api_call(ss_imp_LeaveCriticalSection, (uint64_t)(uintptr_t)cs, 0, 0);
        sleep_ms(1);
    }
    fprintf(stderr, "FAIL: %u workers did not enter\n", n);
    exit(1);
}

static void wait_done(uint32_t n)
{
    int i;

    for (i = 0; i < 10000; i++) {
        if (__atomic_load_n(&done, __ATOMIC_SEQ_CST) == n) return;
        sleep_ms(1);
    }
    fprintf(stderr, "FAIL: %u workers did not return\n", n);
    exit(1);
}

/* Three INFINITE waiters on one variable: one WakeConditionVariable releases exactly one (the one that waited longest), then WakeAllConditionVariable releases the rest. */
static void scenario_one_then_all(void)
{
    struct job j[3];
    pthread_t t[3];
    int i;

    entered = 0;
    done = 0;
    for (i = 0; i < 3; i++) t[i] = spawn(&j[i], (uint64_t)(uintptr_t)cv_a, SS_INFINITE, (uint32_t)i + 1u);
    wait_entered(3);
    api_call(ss_imp_LeaveCriticalSection, (uint64_t)(uintptr_t)cs, 0, 0);
    api_call(ss_imp_WakeConditionVariable, (uint64_t)(uintptr_t)cv_a, 0, 0);
    wait_done(1);
    sleep_ms(50);
    CHECK(__atomic_load_n(&done, __ATOMIC_SEQ_CST) == 1u);
    for (i = 0; i < 3; i++) {
        if (j[i].id == wait_order[0]) CHECK(j[i].r == 1u);
        else CHECK(j[i].r == 99u);
    }
    api_call(ss_imp_WakeAllConditionVariable, (uint64_t)(uintptr_t)cv_a, 0, 0);
    wait_done(3);
    for (i = 0; i < 3; i++) {
        pthread_join(t[i], NULL);
        CHECK(j[i].r == 1u);
    }
}

/* A finite waiter on variable X and two INFINITE waiters on variable Y: WakeAllConditionVariable(Y) releases the two of Y and leaves X's waiter to its
 * time-out (FALSE, ERROR_TIMEOUT), so a wake of another variable is not taken for X. */
static void scenario_variables_do_not_mix(void)
{
    struct job jx, jy[2];
    pthread_t tx, ty[2];
    int i;

    entered = 0;
    done = 0;
    /* the time-out is long enough that X is still waiting when the wake of Y is sent, also on a loaded host */
    tx = spawn(&jx, (uint64_t)(uintptr_t)cv_x, 3000u, 4u);
    for (i = 0; i < 2; i++) ty[i] = spawn(&jy[i], (uint64_t)(uintptr_t)cv_y, SS_INFINITE, (uint32_t)i + 5u);
    wait_entered(3);
    api_call(ss_imp_LeaveCriticalSection, (uint64_t)(uintptr_t)cs, 0, 0);
    api_call(ss_imp_WakeAllConditionVariable, (uint64_t)(uintptr_t)cv_y, 0, 0);
    wait_done(2);
    for (i = 0; i < 2; i++) {
        pthread_join(ty[i], NULL);
        CHECK(jy[i].r == 1u);
    }
    pthread_join(tx, NULL);
    CHECK(jx.r == 0u && jx.err == ERROR_TIMEOUT);
}

/* A wake with no waiter is lost: the finite waiter that follows it times out. */
static void scenario_lost_wake_and_time_out(void)
{
    struct job j;
    pthread_t t;

    entered = 0;
    done = 0;
    api_call(ss_imp_WakeConditionVariable, (uint64_t)(uintptr_t)cv_q, 0, 0);
    t = spawn(&j, (uint64_t)(uintptr_t)cv_q, 50u, 7u);
    pthread_join(t, NULL);
    CHECK(j.r == 0u && j.err == ERROR_TIMEOUT);
}

/* ss_sys.c calls ss_thread_wake_cs at each release of a section. When the probe is armed for the calling worker, the hook starts the second worker and
 * waits (for at most 5 s) until that worker has taken the section; the gate is released meanwhile, as a futex wait releases it, so the second worker can
 * call into the runtime. The hook returns with the gate held again, and the released worker re-acquires the section after it. */
void ss_thread_wake_cs(uint64_t addr)
{
    int i;

    if (!probe_armed || addr != (uint64_t)(uintptr_t)cs) return;
    probe_armed = 0;
    __atomic_store_n(&probe_go, 1u, __ATOMIC_SEQ_CST);
    pthread_mutex_unlock(&gate);
    for (i = 0; i < 5000 && !__atomic_load_n(&probe_taken, __ATOMIC_SEQ_CST); i++) sleep_ms(1);
    pthread_mutex_lock(&gate);
}

static void *taker(void *arg)
{
    int i;

    (void)arg;
    tid = 9u;
    ss_is_os_worker = 1;
    for (i = 0; i < 5000 && !__atomic_load_n(&probe_go, __ATOMIC_SEQ_CST); i++) sleep_ms(1);
    if (!__atomic_load_n(&probe_go, __ATOMIC_SEQ_CST)) return NULL;
    api_call(ss_imp_EnterCriticalSection, (uint64_t)(uintptr_t)cs, 0, 0);
    __atomic_store_n(&probe_taken, 1u, __ATOMIC_SEQ_CST);
    api_call(ss_imp_LeaveCriticalSection, (uint64_t)(uintptr_t)cs, 0, 0);
    return NULL;
}

/* A 0 ms wait releases the section while it waits (the release is observed at the hook): a second OS worker takes the section during that release, and
 * the first worker gets the section back when it returns (FALSE with ERROR_TIMEOUT, the section held again, so its LeaveCriticalSection succeeds). */
static void scenario_zero_wait_releases_section(void)
{
    pthread_t t;
    uint64_t r;
    uint32_t err;

    __atomic_store_n(&probe_go, 0u, __ATOMIC_SEQ_CST);
    __atomic_store_n(&probe_taken, 0u, __ATOMIC_SEQ_CST);
    CHECK(pthread_create(&t, NULL, taker, NULL) == 0);
    api_call(ss_imp_EnterCriticalSection, (uint64_t)(uintptr_t)cs, 0, 0);
    probe_armed = 1;
    r = api_call(ss_imp_SleepConditionVariableCS, (uint64_t)(uintptr_t)cv_z, (uint64_t)(uintptr_t)cs, 0u);
    probe_armed = 0;
    err = last_error;
    api_call(ss_imp_LeaveCriticalSection, (uint64_t)(uintptr_t)cs, 0, 0);
    pthread_join(t, NULL);
    CHECK(__atomic_load_n(&probe_go, __ATOMIC_SEQ_CST) == 1u);
    CHECK(__atomic_load_n(&probe_taken, __ATOMIC_SEQ_CST) == 1u);
    CHECK(r == 0u && err == ERROR_TIMEOUT);
}

int main(int argc, char **argv)
{
    (void)argc;
    (void)argv;
    tid = 100u;
    ss_is_os_worker = 1;
    api_call(ss_imp_InitializeCriticalSection, (uint64_t)(uintptr_t)cs, 0, 0);
    api_call(ss_imp_InitializeConditionVariable, (uint64_t)(uintptr_t)cv_a, 0, 0);
    api_call(ss_imp_InitializeConditionVariable, (uint64_t)(uintptr_t)cv_x, 0, 0);
    api_call(ss_imp_InitializeConditionVariable, (uint64_t)(uintptr_t)cv_y, 0, 0);
    api_call(ss_imp_InitializeConditionVariable, (uint64_t)(uintptr_t)cv_q, 0, 0);
    api_call(ss_imp_InitializeConditionVariable, (uint64_t)(uintptr_t)cv_z, 0, 0);

    scenario_one_then_all();
    scenario_variables_do_not_mix();
    scenario_lost_wake_and_time_out();
    scenario_zero_wait_releases_section();
    printf("ok condvar threads: one wake releases one OS waiter, wake-all releases the rest, a wake of another variable is not taken, a lost wake times out, a 0 ms wait releases the section to another OS worker\n");
    return 0;
}
