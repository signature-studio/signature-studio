/* Issue #3045: the condition variable family with cooperative guest threads. ss_thread.c is included here, so the scheduler of the guest threads is the real one
 * (ss_thread_wait_cv, the W_CV wait of try_wake, ss_thread_wake_check), and ss_sys.c is linked with it: SleepConditionVariableCS, Wake and WakeAll
 * ConditionVariable, EnterCriticalSection and LeaveCriticalSection are the real ones. The stubs below are the runtime parts that this test does not model.
 * win_family_compliance.rs compiles this file with ss_sys.c. The mode "coop" runs the checks and prints "ok condvar coop: ...". */
#include "ss_thread.c"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

uint64_t R[16];
ss_eflags FL;
ss_xmm X[16];
_Thread_local ss_f80 ss_x87_r[8];
_Thread_local ss_x87_state ss_x87;

#define CHECK(c) do { if (!(c)) { fprintf(stderr, "%s:%d: CHECK(%s) failed\n", __FILE__, __LINE__, #c); exit(1); } } while (0)
#define ERROR_TIMEOUT 1460u

static uint32_t g_last_err;

void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "UNEXPECTED ss_stop(%s): %s\n", api ? api : "", why ? why : "");
    exit(2);
}
void ss_stop_process_end(const char *api, const char *why)
{
    printf("process end %s: %s\n", api ? api : "", why ? why : "");
    exit(3);
}
void ss_warn(const char *api, uint64_t value) { (void)api; (void)value; }
void ss_set_last_error(uint32_t code) { g_last_err = code; }
uint64_t ss_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9) { (void)va; (void)rcx; (void)rdx; (void)r8; (void)r9; return 0; }
unsigned ss_callback_depth(void) { return 1u; }
void ss_callback_depth_set(unsigned d) { (void)d; }
void ss_vfs_add_close_hook(int (*hook)(uint64_t h)) { (void)hook; }
int ss_event_wait_state(uint64_t h, int consume) { (void)h; (void)consume; return -1; }
int ss_event_wait_os(uint64_t h, uint32_t ms) { (void)h; (void)ms; return -1; }
uint32_t *ss_event_multi_futex(uint32_t **waiters_out) { if (waiters_out) *waiters_out = NULL; return NULL; }
int ss_audio_paced(void) { return 0; }
double ss_audio_now_ms(void) { return -1.0; }

/* The guest's section and variable: ss_sys.c keys its records by these addresses only (the 8 bytes of a variable are never read). */
static uint64_t cs_obj[8];
static uint64_t cv_obj[2];
#define CS ((uint64_t)(uintptr_t)cs_obj)
#define CV ((uint64_t)(uintptr_t)cv_obj)

static void call_enter(uint64_t cs)
{
    R[1] = cs;
    ss_imp_EnterCriticalSection();
}

static void call_leave(uint64_t cs)
{
    R[1] = cs;
    ss_imp_LeaveCriticalSection();
}

static uint64_t call_sleep(uint64_t cv, uint64_t cs, uint32_t ms)
{
    R[1] = cv;
    R[2] = cs;
    R[8] = ms;
    ss_imp_SleepConditionVariableCS();
    return R[0];
}

static void call_wake(uint64_t cv, int all)
{
    R[1] = cv;
    if (all) ss_imp_WakeAllConditionVariable();
    else ss_imp_WakeConditionVariable();
}

static void wait_done(uint64_t h)
{
    int i = handle_index(h), n;

    CHECK(i >= 1);
    for (n = 0; n < 1000 && !ss_thread_is_done((unsigned)i); n++) ss_thread_sleep("wait", 1);
    CHECK(ss_thread_is_done((unsigned)i));
}

/* The waker enters the section that its waiter released, wakes one waiter and leaves. */
static void waker(uint64_t arg)
{
    (void)arg;
    call_enter(CS);
    call_wake(CV, 0);
    call_leave(CS);
}

/* A cooperative waiter is woken before its time-out: TRUE, the section is held again by the waiter, and the clock did not reach the time-out. */
static void scenario_wake_one_cooperative_waiter(void)
{
    uint64_t h, before, after;

    call_enter(CS);
    h = ss_thread_spawn(waker, 0);
    CHECK(h != 0);
    before = ss_sys_clock_ticks();
    CHECK(call_sleep(CV, CS, 5000) == 1);
    after = ss_sys_clock_ticks();
    CHECK(after - before < UINT64_C(5000) * SS_TICKS_PER_MS);
    CHECK(ss_sys_cs_owner(CS) == 0);
    call_leave(CS);
    wait_done(h);
}

static void idle(uint64_t arg)
{
    (void)arg;
}

/* A finite time-out of a cooperative waiter (another guest thread exists, so the wait is the scheduler's): FALSE with ERROR_TIMEOUT once the clock
 * reaches the time-out, and the section is held again by the waiter. */
static void scenario_cooperative_time_out(void)
{
    uint64_t h, before, after;

    call_enter(CS);
    h = ss_thread_spawn(idle, 0);
    CHECK(h != 0);
    before = ss_sys_clock_ticks();
    g_last_err = 0;
    CHECK(call_sleep(CV, CS, 300) == 0);
    CHECK(g_last_err == ERROR_TIMEOUT);
    after = ss_sys_clock_ticks();
    CHECK(after - before >= UINT64_C(300) * SS_TICKS_PER_MS);
    CHECK(ss_sys_cs_owner(CS) == 0);
    call_leave(CS);
    wait_done(h);
}

static int taker_entered;

/* The section is free while the waiter waits: the taker enters it (the waiter released it), then wakes every waiter of the variable. */
static void taker(uint64_t arg)
{
    (void)arg;
    call_enter(CS);
    taker_entered = (ss_sys_cs_owner(CS) == (int)ss_thread_current());
    call_leave(CS);
    call_wake(CV, 1);
}

static void scenario_section_is_free_during_the_wait(void)
{
    uint64_t h;

    taker_entered = 0;
    call_enter(CS);
    h = ss_thread_spawn(taker, 0);
    CHECK(h != 0);
    CHECK(call_sleep(CV, CS, 5000) == 1);
    CHECK(taker_entered);
    CHECK(ss_sys_cs_owner(CS) == 0);
    call_leave(CS);
    wait_done(h);
}

#define NO_TIME_OUT 0xFFFFFFFFu

static int parked;
static uint64_t wait_res[2];
static uint32_t wait_err[2];

/* Waiter k: enters the section and counts itself (the section is held, so the count is ordered), then sleeps on the variable: 300 ms for 0, INFINITE
 * for 1. The section is released inside the sleep, so a caller that takes the section again sees both waiters listed. */
static void timed_or_infinite_waiter(uint64_t k)
{
    call_enter(CS);
    parked++;
    wait_res[k] = call_sleep(CV, CS, k == 0 ? 300u : NO_TIME_OUT);
    wait_err[k] = g_last_err;
    call_leave(CS);
}

/* The oldest waiter's time-out has passed on the virtual clock, and nothing has yielded to the scheduler since (the scheduler has not decided it).
 * One WakeConditionVariable then goes to the live INFINITE waiter, not to the expired one: that one returns FALSE with ERROR_TIMEOUT. */
static void scenario_wake_passes_an_expired_waiter(void)
{
    uint64_t h[2];
    int i;

    parked = 0;
    h[0] = ss_thread_spawn(timed_or_infinite_waiter, 0);
    h[1] = ss_thread_spawn(timed_or_infinite_waiter, 1);
    CHECK(h[0] != 0 && h[1] != 0);
    for (i = 0; ; i++) {
        CHECK(i < 1000);
        call_enter(CS);
        if (parked == 2) break;
        call_leave(CS);
        ss_thread_sleep("wait", 1);
    }
    ss_sys_clock_advance_to(ss_sys_clock_ticks() + UINT64_C(1000) * SS_TICKS_PER_MS);
    call_wake(CV, 0);
    call_leave(CS);
    wait_done(h[0]);
    wait_done(h[1]);
    CHECK(wait_res[0] == 0 && wait_err[0] == ERROR_TIMEOUT);
    CHECK(wait_res[1] == 1);
    CHECK(ss_sys_cs_owner(CS) == -1);
}

int main(int argc, char **argv)
{
    if (argc != 2 || strcmp(argv[1], "coop") != 0) {
        fprintf(stderr, "usage: %s coop\n", argv[0]);
        return 3;
    }
    R[1] = CS;
    ss_imp_InitializeCriticalSection();
    scenario_wake_one_cooperative_waiter();
    scenario_cooperative_time_out();
    scenario_section_is_free_during_the_wait();
    scenario_wake_passes_an_expired_waiter();
    printf("ok condvar coop: a cooperative waiter is woken, times out with ERROR_TIMEOUT and reacquires, its section is free during the wait, and a wake passes an expired waiter\n");
    return 0;
}
