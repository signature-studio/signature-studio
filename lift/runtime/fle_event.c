/* Event objects (docs/decisions/0050-event-sync.md; the pages read are listed in docs/investigations/event-sync-run.md).
 * An event is {manual-reset or auto-reset, signaled or not}; the table has one entry per CreateEventW
 * call and an entry is never reused. A case the Microsoft pages leave open, and every case this runtime does not
 * implement, stops the run through fle_stop (fle_env.h); where a page says a function fails without naming the error
 * code, the code set here is a runtime choice and is marked "assumption".
 * Decision 0122: with cooperative guest threads (fle_thread.c) a wait that is not satisfied blocks the calling thread and runs the others; the
 * stops of decision 0050 for "no other thread exists" remain for a program with one thread (fle_thread.c decides).
 * Nothing here reads the host: no clock, no thread, no process, no file. */
#define _GNU_SOURCE
#include <stdint.h>
#include <stdlib.h>

#include "fle_runtime.h"
#include "fle_host.h"
#include "fle_imports.h"
#include "fle_env.h"
#include "fle_vfs.h"
#include "fle_event.h"
#include "fle_thread.h"
#include "fle_sys.h"
#include "fle_time.h"

static int64_t fle_event_owner_tid;

static void fle_event_check_thread(const char *api)
{
    int64_t tid = (int64_t)fle_host_tid();

    if (fle_event_owner_tid == 0) fle_event_owner_tid = tid;
    if (tid != fle_event_owner_tid) fle_stop(api, "called from a second thread, not supported");
}

static void fail(uint32_t err, uint64_t ret)
{
    fle_set_last_error(err);
    R[0] = ret;
}

typedef struct {
    uint8_t manual;     /* 1: manual-reset, 0: auto-reset */
    uint8_t signaled;
    uint8_t live;       /* 0 once the handle is closed (the object is destroyed with its last handle: one handle here) */
    uint8_t timer;      /* 1: a waitable timer (CreateWaitableTimerExW, SetWaitableTimerEx): it becomes signaled at `due` */
    uint8_t armed;      /* 1: a timer that is set and has not fired yet */
    uint64_t due;       /* the virtual clock (100 ns ticks) at which an armed timer fires */
} ev_ent;

static ev_ent *evs;
static uint64_t evs_n, evs_cap, evs_live;

/* An armed timer whose due time the virtual clock has reached becomes signaled, once (Learn SetWaitableTimer: the timer is signaled when its
 * due time arrives). The clock is read here, not moved: the waits move it (fle_imp_WaitForSingleObject, and the scheduler's next time). */
static void timer_fire(ev_ent *e)
{
    if (e->timer && e->armed && fle_sys_clock_ticks() >= e->due) {
        e->armed = 0;
        e->signaled = 1;
    }
}

/* Decision 0174 (a measurement, G3 harness FLE_G3_LEAKSTATS=1): o[0] evs_n (entries ever used), o[1] evs_live, o[2] evs_cap. */
void fle_event_table_stats(uint64_t o[3]) { o[0] = evs_n; o[1] = evs_live; o[2] = evs_cap; }
static int hook_registered;

uint64_t fle_event_handle_count(void) { return evs_live; }

static int in_event_region(uint64_t h)
{
    return h > FLE_EVENT_HANDLE_BASE && h < FLE_EVENT_HANDLE_BASE + FLE_EVENT_REGION_SIZE;
}

/* The slot index of an issued handle value, or -1 when the value was never issued. */
static int64_t ev_index(uint64_t h)
{
    uint64_t off, i;

    if (!in_event_region(h)) return -1;
    off = h - FLE_EVENT_HANDLE_BASE;
    if (off % 4u) return -1;
    i = off / 4u - 1u;
    return i < evs_n ? (int64_t)i : -1;
}

int fle_event_state(uint64_t h)
{
    int64_t i = ev_index(h);

    if (i < 0 || !evs[i].live) return -1;
    return evs[i].signaled ? 1 : 0;
}

/* CloseHandle for the handles issued here (called by fle_imp_CloseHandle through fle_vfs_add_close_hook). Page (CloseHandle):
 * the handle is invalidated and the object is destroyed after its last handle (this runtime issues one handle per event;
 * DuplicateHandle of an event is not implemented). A handle that is already closed fails with 0 and ERROR_INVALID_HANDLE
 * (6; the page names no code - inference, as fle_vfs.c). A value that is in the region and was never issued stops. */
static int event_close_hook(uint64_t h)
{
    int64_t i;

    if (!in_event_region(h)) return 0;
    fle_event_check_thread("CloseHandle");
    i = ev_index(h);
    if (i < 0) fle_stop("CloseHandle", "handle value was not issued by this runtime");
    if (!evs[i].live) {
        fail(FLE_W32_ERR_INVALID_HANDLE, 0);
        return 1;
    }
    evs[i].live = 0;
    evs_live--;
    R[0] = 1;
    return 1;
}

static void hook_once(void)
{
    if (hook_registered) return;
    fle_vfs_add_close_hook(event_close_hook);
    hook_registered = 1;
}

/* The live event for `h`, or NULL after failing with `fail_ret` and ERROR_INVALID_HANDLE (6). The pages for SetEvent,
 * ResetEvent and WaitForSingleObject say that a failure sets the last error and do not name the code for an invalid
 * handle: 6 for NULL and for a closed handle is an assumption. A value this file did not issue (another kind of handle, a
 * pseudo handle, INVALID_HANDLE_VALUE, a number in the region that was never issued) is not defined by the pages and stops. */
static ev_ent *event_arg(const char *api, uint64_t h, uint64_t fail_ret)
{
    int64_t i;

    if (h == 0) {
        fail(FLE_W32_ERR_INVALID_HANDLE, fail_ret);
        return NULL;
    }
    i = ev_index(h);
    if (i < 0) fle_stop(api, "handle was not issued as an event by this runtime (other handle kinds, pseudo handles and INVALID_HANDLE_VALUE are not defined here)");
    if (!evs[i].live) {
        fail(FLE_W32_ERR_INVALID_HANDLE, fail_ret);
        return NULL;
    }
    return &evs[i];
}

/* kernel32!CreateEventW: HANDLE f(lpEventAttributes rcx, bManualReset edx, bInitialState r8d, lpName r9). Learn
 * (CreateEventW): bManualReset TRUE makes a manual-reset event, FALSE an auto-reset event; bInitialState TRUE starts it
 * signaled; the return value is the handle. A BOOL is a 32-bit value (the guest passes edx = 0xFFFFFFFF), so only the low
 * DWORD of the register counts (inference from the type; the page does not give the width).
 *  - implemented: unnamed (lpName NULL), default security (lpEventAttributes NULL).
 *  - not implemented, stop: a name (named events, ERROR_ALREADY_EXISTS and the shared namespace need an object table
 *    across kinds) and a security attributes structure.
 * The last error is left alone on success (the page says nothing about changing it; ERROR_ALREADY_EXISTS needs a name). */
/* Issue #1502: one line per event call while the thread trace is on (the exit of the page; the trace is off otherwise). v: the state (create, set, reset, signaled), the time-out (wait) or the result (done) */
static void ev_trace(const char *what, uint64_t h, uint32_t v)
{
    if (fle_thread_trace_event) fle_thread_trace_event(what, h, v);
}

/* A new object of the table (the handle is returned in R[0] by the callers); stops when the table is full. */
static uint64_t ev_make(const char *api, uint32_t manual, uint32_t initial)
{
    hook_once();
    if (evs_n == evs_cap) {
        uint64_t nc = evs_cap ? evs_cap * 2 : 16;
        ev_ent *n = (ev_ent *)realloc(evs, nc * sizeof *n);

        if (!n) fle_stop(api, "out of memory");
        evs = n;
        evs_cap = nc;
    }
    if (evs_n + 2 >= FLE_EVENT_REGION_SIZE / 4u) fle_stop(api, "event handle region exhausted");
    evs[evs_n].manual = manual != 0;
    evs[evs_n].signaled = initial != 0;
    evs[evs_n].live = 1;
    evs[evs_n].timer = 0;
    evs[evs_n].armed = 0;
    evs[evs_n].due = 0;
    evs_n++;
    evs_live++;
    ev_trace("create", FLE_EVENT_HANDLE_BASE + 4u * evs_n, evs[evs_n - 1].signaled);
    return FLE_EVENT_HANDLE_BASE + 4u * evs_n;
}

void fle_imp_CreateEventW(void)
{
    static const char api[] = "CreateEventW";
    uint64_t attrs = R[1], name = R[9];
    uint32_t manual = (uint32_t)R[2], initial = (uint32_t)R[8];

    fle_event_check_thread(api);
    if (attrs != 0) fle_stop(api, "lpEventAttributes is not NULL (security descriptors and inheritance are not implemented)");
    if (name != 0) fle_stop(api, "a named event is not implemented");
    R[0] = ev_make(api, manual, initial);
}

/* kernel32!CreateMutexW (Issue #1501,段 B: the Plugin Manager's start creates a mutex). HANDLE f(lpMutexAttributes rcx, BOOL bInitialOwner edx, LPCWSTR lpName r8). Learn (CreateMutexW): the
 * return value is the handle; "If the mutex is a named mutex and the object existed before this function call, the GetLastError function returns ERROR_ALREADY_EXISTS"; lpName NULL makes an unnamed mutex.
 * Modelled as an auto-reset object of the event table (CreateEventW's table), signaled at the start: a wait takes it (WaitForSingleObject) and ReleaseMutex gives it back. READINGS (no page for these):
 * bInitialOwner is not used (the owner's wait succeeds at once, and no other thread waits for a mutex held across a wait: the cooperative threads switch only at waits, a mutex held across one is not
 * modelled); a name is kept for the run (up to MUTEX_NAMES_MAX names), a second creation of a kept name gives a new handle with ERROR_ALREADY_EXISTS (the page's rule, without sharing the object).
 * Stops: lpMutexAttributes not NULL (security is not implemented), a name of 0 units (the page does not say), a name longer than MAX_PATH - 1, a name table that is full. */
#define MUTEX_NAMES_MAX 64u
static uint16_t *mutex_names[MUTEX_NAMES_MAX];
static unsigned mutex_name_n;

void fle_imp_CreateMutexW(void)
{
    static const char api[] = "CreateMutexW";
    uint64_t attrs = R[1], name = R[8];
    uint16_t *nm = NULL;
    size_t nl = 0;
    unsigned i;
    int exists = 0;

    fle_event_check_thread(api);
    if (attrs != 0) fle_stop(api, "lpMutexAttributes is not NULL (security descriptors and inheritance are not implemented)");
    if (name != 0) {
        nm = fle_w_read_alloc(api, name, 259u, &nl);
        if (nl == 0) fle_stop(api, "lpName is an empty string: the page does not define it");
        for (i = 0; i < mutex_name_n && !exists; i++)
            exists = fle_w_len(mutex_names[i]) == nl && memcmp(mutex_names[i], nm, nl * sizeof *nm) == 0;
        if (!exists) {
            if (mutex_name_n == MUTEX_NAMES_MAX) fle_stop(api, "more named mutexes than the run keeps (MUTEX_NAMES_MAX)");
            mutex_names[mutex_name_n++] = nm;
        } else {
            free(nm);
        }
    }
    R[0] = ev_make(api, 0, 1);
    if (exists) fle_set_last_error(FLE_W32_ERR_ALREADY_EXISTS);
}

/* kernel32!ReleaseMutex: BOOL f(HANDLE hMutex rcx). Learn (ReleaseMutex): "releases ownership of a mutex object"; the return value is nonzero when the function succeeds. Here (see CreateMutexW):
 * the object becomes signaled again, and a handle that is not an object of the table fails as SetEvent's does (event_arg). */
void fle_imp_ReleaseMutex(void)
{
    ev_ent *e;

    fle_event_check_thread("ReleaseMutex");
    e = event_arg("ReleaseMutex", R[1], 0);
    if (!e) return;
    e->signaled = 1;
    R[0] = 1;
}

/* kernel32!SetEvent: BOOL f(hEvent rcx). Learn (SetEvent): the event becomes signaled; the return value is nonzero. A
 * manual-reset event stays signaled until ResetEvent; an auto-reset event stays signaled until a single waiting thread is
 * released, and "if no threads are waiting, the event object's state remains signaled"; "setting an event that is already
 * set has no effect". There is never a waiting thread here (the single thread cannot wait and signal), so both kinds just
 * become signaled. */
void fle_imp_SetEvent(void)
{
    ev_ent *e;

    fle_event_check_thread("SetEvent");
    e = event_arg("SetEvent", R[1], 0);
    if (!e) return;
    ev_trace("set", R[1], 1);
    e->signaled = 1;
    R[0] = 1;
    if (fle_thread_wake_event) fle_thread_wake_event(R[1]);
    else if (fle_thread_wake_check) fle_thread_wake_check(); /* decision 0122: a thread that waits for this event becomes ready (an auto-reset event goes to the first waiter) */
}

/* kernel32!ResetEvent: BOOL f(hEvent rcx). Learn (ResetEvent): the event becomes nonsignaled for both kinds; "resetting
 * an event that is already reset has no effect"; the return value is nonzero. */
void fle_imp_ResetEvent(void)
{
    ev_ent *e;

    fle_event_check_thread("ResetEvent");
    e = event_arg("ResetEvent", R[1], 0);
    if (!e) return;
    ev_trace("reset", R[1], 0);
    e->signaled = 0;
    R[0] = 1;
}

/* kernel32!WaitForSingleObject: DWORD f(hHandle rcx, dwMilliseconds edx). Learn (WaitForSingleObject): a signaled event
 * returns WAIT_OBJECT_0 at once, whatever the time-out; "the function modifies the state of some types of synchronization
 * objects" (an auto-reset event becomes nonsignaled, a manual-reset event keeps its state: CreateEventW page); with
 * dwMilliseconds 0 an object that is not signaled returns WAIT_TIMEOUT at once ("it always returns immediately"); an
 * invalid handle is WAIT_FAILED with a last error (6: assumption, see event_arg). Only the low DWORD of rdx is the time-out.
 * Stops: INFINITE on an event that is not signaled would never return (no other thread can signal it; Sleep(INFINITE)
 * stops for the same reason, decision 0017); a finite, nonzero time-out on an event that is not signaled would end in
 * WAIT_TIMEOUT only after the interval has elapsed, and the page's WAIT_TIMEOUT says exactly that, but a wait does not
 * move the virtual clock (decision 0017: only Sleep and the clock reads do; decision 0050: no clock window yet), so
 * answering would report an interval that passed without any time passing. */
void fle_imp_WaitForSingleObject(void)
{
    static const char api[] = "WaitForSingleObject";
    uint32_t ms = (uint32_t)R[2];
    ev_ent *e;

    fle_event_check_thread(api);
    if (fle_thread_owns_handle && fle_thread_owns_handle(R[1])) {
        /* decision 0122: the handle of a thread (WaitForSingleObject(thread, ...) of TThread.WaitFor) */
        uint64_t h = R[1];

        R[0] = fle_thread_wait_objects(api, 1, &h, 0, ms, 0, 0);
        return;
    }
    e = event_arg(api, R[1], FLE_WAIT_FAILED);
    if (!e) return;
    ev_trace("wait", R[1], ms);
    if (e->timer && e->armed && !(fle_thread_count && fle_thread_count() > 1)) {
        /* One thread: nothing else can run, so the wait moves the virtual clock: to the end of the time-out when the due time is later
         * (WAIT_TIMEOUT), else to the due time (the timer is signaled). With more threads the scheduler moves the clock (next_deadline). */
        uint64_t now = fle_sys_clock_ticks();
        uint64_t limit = ms == FLE_WAIT_INFINITE ? UINT64_MAX : now + (uint64_t)ms * FLE_TICKS_PER_MS;

        if (e->due > limit) {
            fle_sys_clock_advance_to(limit);
            R[0] = FLE_WAIT_TIMEOUT;
            ev_trace("done-timeout", R[1], 0);
            return;
        }
        fle_sys_clock_advance_to(e->due);
    }
    timer_fire(e);
    if (e->signaled) {
        if (!e->manual) e->signaled = 0;
        R[0] = FLE_WAIT_OBJECT_0;
        ev_trace("done-signaled", R[1], e->manual);
        return;
    }
    if (ms == 0) {
        R[0] = FLE_WAIT_TIMEOUT;
        ev_trace("done-timeout", R[1], 0);
        return;
    }
    if (fle_thread_wait_objects && fle_thread_count && fle_thread_count() > 1) {
        /* decision 0122: the calling thread waits and the other threads run; the virtual clock moves to the time-out when every thread waits */
        uint64_t h = R[1];

        R[0] = fle_thread_wait_objects(api, 1, &h, 0, ms, 0, 0);
        return;
    }
    if (ms == FLE_WAIT_INFINITE) fle_stop(api, "INFINITE time-out on an event that is not signaled would never return (no other thread exists)");
    fle_stop(api, "a finite, nonzero time-out on an event that is not signaled needs the virtual clock to advance (decision 0050: not implemented)");
}

/* Decision 0122: the state of an event for the wait of a thread. -1: `h` is not a live event handle (NULL, closed, another kind); 0: not signaled; 1: signaled.
 * With consume != 0 a signaled auto-reset event becomes nonsignaled (the wait that it satisfied; Learn WaitForSingleObject: the function modifies the state). */
/* Decision 0139: SetEvent from the host side (the audio device signals a notification event: runtime/fle_dsound.c). No register is read or written and fle_thread_wake_check is not called: it is called from the scheduler's own
 * poll of the waits (fle_thread.c poll_waiters), and a thread that waits for the event is tested at the next switch like at any other. 1 when `h` is a live event handle, else 0. */
int fle_event_host_set(uint64_t h)
{
    int64_t i = ev_index(h);

    if (i < 0 || !evs[i].live) return 0;
    evs[i].signaled = 1;
    return 1;
}

/* The scheduler's next time for the timers (fle_thread.c next_deadline, like the audio device's): the smallest due time of an armed timer. A
 * timer whose time has come is fired first, so the time returned is always later than the clock. 1 when a timer is armed, else 0. */
int fle_event_next_timer(uint64_t *out)
{
    uint64_t k;
    int found = 0;

    for (k = 0; k < evs_n; k++) {
        timer_fire(&evs[k]);
        if (!evs[k].live || !evs[k].timer || !evs[k].armed) continue;
        if (!found || evs[k].due < *out) *out = evs[k].due;
        found = 1;
    }
    return found;
}

int fle_event_wait_state(uint64_t h, int consume)
{
    int64_t i = ev_index(h);

    if (i < 0 || !evs[i].live) return -1;
    timer_fire(&evs[i]);
    if (!evs[i].signaled) return 0;
    if (consume && !evs[i].manual) evs[i].signaled = 0;
    return 1;
}

/* kernel32!CreateEventA (MSDN: CreateEventA): the ANSI form of CreateEventW, with the same arguments. Without a name it is CreateEventW;
 * a name stops the run by name (the ANSI name is not converted here). */
void fle_imp_CreateEventA(void)
{
    static const char api[] = "CreateEventA";
    if (R[9] != 0) fle_stop(api, "a named event is not implemented");
    fle_imp_CreateEventW();
}

/* Waitable timers (Issue #1386: Python's time.sleep and its timed lock wait on one). A timer is an entry of the event table with timer = 1:
 * it is signaled when the virtual clock reaches its due time (timer_fire), and a wait moves the clock to that time (fle_imp_WaitForSingleObject;
 * with more threads the scheduler does, fle_event_next_timer). Learn (CreateWaitableTimerExW): dwFlags CREATE_WAITABLE_TIMER_MANUAL_RESET (1)
 * makes a manual-reset timer, otherwise a synchronization (auto-reset) timer; CREATE_WAITABLE_TIMER_HIGH_RESOLUTION (2) is accepted (the clock is
 * 100 ns here, so the resolution is the same). Readings (no page for these): dwDesiredAccess is not checked (no access rights here).
 * Stops: lpTimerAttributes not NULL (security is not implemented), a name (named timers are not implemented), a flag bit other than the two. */
#define CREATE_WAITABLE_TIMER_MANUAL_RESET    0x00000001u
#define CREATE_WAITABLE_TIMER_HIGH_RESOLUTION 0x00000002u

static uint64_t timer_make(const char *api, uint64_t attrs, uint64_t name, uint32_t flags)
{
    uint64_t h;

    fle_event_check_thread(api);
    if (attrs != 0) fle_stop(api, "lpTimerAttributes is not NULL (security descriptors and inheritance are not implemented)");
    if (name != 0) fle_stop(api, "a named waitable timer is not implemented");
    if (flags & ~(CREATE_WAITABLE_TIMER_MANUAL_RESET | CREATE_WAITABLE_TIMER_HIGH_RESOLUTION)) fle_stop(api, "a dwFlags bit other than MANUAL_RESET and HIGH_RESOLUTION is not defined here");
    h = ev_make(api, flags & CREATE_WAITABLE_TIMER_MANUAL_RESET, 0);
    evs[ev_index(h)].timer = 1;
    return h;
}

/* kernel32!CreateWaitableTimerExW: HANDLE f(lpTimerAttributes rcx, lpTimerName rdx, dwFlags r8d, dwDesiredAccess r9d). */
void fle_imp_CreateWaitableTimerExW(void)
{
    R[0] = timer_make("CreateWaitableTimerExW", R[1], R[2], (uint32_t)R[8]);
}

/* kernel32!CreateWaitableTimerW: HANDLE f(lpTimerAttributes rcx, BOOL bManualReset edx, lpTimerName r8). The same as the Ex form. */
void fle_imp_CreateWaitableTimerW(void)
{
    R[0] = timer_make("CreateWaitableTimerW", R[1], R[8], (uint32_t)R[2] != 0 ? CREATE_WAITABLE_TIMER_MANUAL_RESET : 0u);
}

/* The due time of SetWaitableTimer (Learn: a negative lpDueTime is relative, its absolute value in 100 ns units from now; a positive one is an
 * absolute UTC time as a FILETIME). Tick 0 of the virtual clock is FLE_TIME_BOOT_FILETIME (fle_time.h); an absolute time before it is already due. */
static uint64_t timer_due_tick(int64_t v, uint64_t now)
{
    uint64_t rel;

    if (v < 0) {
        rel = (uint64_t)0 - (uint64_t)v;
        return rel > UINT64_MAX - now ? UINT64_MAX : now + rel;
    }
    return (uint64_t)v > FLE_TIME_BOOT_FILETIME ? (uint64_t)v - FLE_TIME_BOOT_FILETIME : 0;
}

/* SetWaitableTimer and SetWaitableTimerEx share the first four arguments. Learn: the timer is set again when it is already set; a due time that
 * has come signals it at once. Readings: fResume (SetWaitableTimer) is not used, the virtual machine has no suspended state; the tolerable delay
 * (SetWaitableTimerEx) is not used. Stops: a completion routine (an APC) and a period (lPeriod not 0) are not implemented, lpDueTime is NULL. A
 * handle that is not a timer fails with ERROR_INVALID_HANDLE (6: assumption, as the event functions do; the page names no code). */
static void timer_set(const char *api, uint64_t h, uint64_t due_ptr, uint32_t period, uint64_t apc)
{
    ev_ent *e;

    fle_event_check_thread(api);
    e = event_arg(api, h, 0);
    if (!e) return;
    if (!e->timer) {
        fail(FLE_W32_ERR_INVALID_HANDLE, 0);
        return;
    }
    if (due_ptr == 0) fle_stop(api, "lpDueTime is NULL");
    if (apc != 0) fle_stop(api, "a completion routine (APC) is not implemented");
    if (period != 0) fle_stop(api, "a periodic timer (lPeriod not 0) is not implemented");
    e->due = timer_due_tick((int64_t)fle_ld(due_ptr, 8), fle_sys_clock_ticks());
    e->armed = 1;
    e->signaled = 0;
    timer_fire(e);
    R[0] = 1;
    if (fle_thread_wake_check) fle_thread_wake_check();
}

/* kernel32!SetWaitableTimerEx: BOOL f(hTimer rcx, lpDueTime rdx, lPeriod r8d, pfnCompletionRoutine r9, lpArgToCompletionRoutine [rsp+0x28],
 * WakeContext [rsp+0x30], TolerableDelay [rsp+0x38]). */
void fle_imp_SetWaitableTimerEx(void)
{
    timer_set("SetWaitableTimerEx", R[1], R[2], (uint32_t)R[8], R[9]);
}

/* kernel32!SetWaitableTimer: BOOL f(hTimer rcx, lpDueTime rdx, lPeriod r8d, pfnCompletionRoutine r9, lpArgToCompletionRoutine [rsp+0x28], fResume [rsp+0x30]). */
void fle_imp_SetWaitableTimer(void)
{
    timer_set("SetWaitableTimer", R[1], R[2], (uint32_t)R[8], R[9]);
}

/* kernel32!CancelWaitableTimer: BOOL f(hTimer rcx). Learn: the timer is no longer pending and the return value is nonzero. Reading: its
 * signaled state is kept (the page does not say that the cancel changes it). */
void fle_imp_CancelWaitableTimer(void)
{
    static const char api[] = "CancelWaitableTimer";
    ev_ent *e;

    fle_event_check_thread(api);
    e = event_arg(api, R[1], 0);
    if (!e) return;
    if (!e->timer) {
        fail(FLE_W32_ERR_INVALID_HANDLE, 0);
        return;
    }
    e->armed = 0;
    R[0] = 1;
}
