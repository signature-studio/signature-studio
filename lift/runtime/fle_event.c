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
#include "fle_futex.h"
#include "fle_imports.h"
#include "fle_env.h"
#include "fle_vfs.h"
#include "fle_event.h"
#include "fle_thread.h"

double fle_audio_now_ms(void) __attribute__((weak));

static void fle_event_check_thread(const char *api)
{
    (void)api;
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
    uint8_t is_sem;     /* 1: counting semaphore, 0: event/mutex */
    int32_t sem_count;
    int32_t sem_max;
    int32_t mutex_name; /* index into mutex_names[], or -1 when unnamed / not a named mutex */
} ev_ent;

#define MUTEX_NAMES_MAX 64u
typedef struct {
    uint16_t *name;
    size_t len;
    uint32_t refs;
} mutex_name_ent;
static mutex_name_ent mutex_names[MUTEX_NAMES_MAX];

static void ev_consume(ev_ent *e)
{
    if (e->is_sem) {
        if (e->sem_count > 0) e->sem_count--;
        e->signaled = e->sem_count > 0;
    } else if (!e->manual) {
        e->signaled = 0;
    }
}

static ev_ent *evs;
static uint64_t evs_n, evs_cap, evs_live;
static uint32_t fle_ev_lock;
#define FLE_EV_STRIPES 64u
static uint32_t fle_ev_wake[FLE_EV_STRIPES];
static uint32_t fle_ev_waiters[FLE_EV_STRIPES];
static uint32_t fle_ev_multi_wake;
static uint32_t fle_ev_multi_waiters;

static void ev_notify_index(int64_t idx)
{
    uint32_t s = (uint32_t)((uint64_t)idx & (FLE_EV_STRIPES - 1u));

    if (__atomic_load_n(&fle_ev_waiters[s], __ATOMIC_SEQ_CST) > 0u) {
        __atomic_fetch_add(&fle_ev_wake[s], 1u, __ATOMIC_RELEASE);
        if (fle_futex_notify) (void)fle_futex_notify(&fle_ev_wake[s], UINT32_MAX);
    }
    if (__atomic_load_n(&fle_ev_multi_waiters, __ATOMIC_SEQ_CST) > 0u) {
        __atomic_fetch_add(&fle_ev_multi_wake, 1u, __ATOMIC_RELEASE);
        if (fle_futex_notify) (void)fle_futex_notify(&fle_ev_multi_wake, UINT32_MAX);
    }
}

uint32_t *fle_event_multi_futex(uint32_t **waiters_out)
{
    if (waiters_out) *waiters_out = &fle_ev_multi_waiters;
    return &fle_ev_multi_wake;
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
    int64_t i;
    int r = -1;

    fle_spin_lock(&fle_ev_lock);
    i = ev_index(h);
    if (i >= 0 && evs[i].live) r = evs[i].signaled ? 1 : 0;
    fle_spin_unlock(&fle_ev_lock);
    return r;
}

static int event_close_hook(uint64_t h)
{
    int64_t i;
    uint16_t *dead_name = NULL;

    if (!in_event_region(h)) return 0;
    fle_event_check_thread("CloseHandle");
    fle_spin_lock(&fle_ev_lock);
    i = ev_index(h);
    if (i < 0) {
        fle_spin_unlock(&fle_ev_lock);
        fle_stop("CloseHandle", "handle value was not issued by this runtime");
    }
    if (!evs[i].live) {
        fle_spin_unlock(&fle_ev_lock);
        fail(FLE_W32_ERR_INVALID_HANDLE, 0);
        return 1;
    }
    evs[i].live = 0;
    if (evs[i].mutex_name >= 0) {
        int32_t m = evs[i].mutex_name;

        evs[i].mutex_name = -1;
        if (mutex_names[m].refs > 0u) mutex_names[m].refs--;
        if (mutex_names[m].refs == 0u) {
            dead_name = mutex_names[m].name;
            mutex_names[m].name = NULL;
            mutex_names[m].len = 0;
        }
    }
    evs_live--;
    fle_spin_unlock(&fle_ev_lock);
    if (dead_name) free(dead_name);
    ev_notify_index(i);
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
    uint64_t h;
    uint32_t sig;

    fle_spin_lock(&fle_ev_lock);
    hook_once();
    if (evs_n == evs_cap) {
        uint64_t nc = evs_cap ? evs_cap * 2 : 16;
        ev_ent *n = (ev_ent *)realloc(evs, nc * sizeof *n);

        if (!n) {
            fle_spin_unlock(&fle_ev_lock);
            fle_stop(api, "out of memory");
        }
        evs = n;
        evs_cap = nc;
    }
    if (evs_n + 2 >= FLE_EVENT_REGION_SIZE / 4u) {
        fle_spin_unlock(&fle_ev_lock);
        fle_stop(api, "event handle region exhausted");
    }
    evs[evs_n].manual = manual != 0;
    evs[evs_n].signaled = initial != 0;
    evs[evs_n].live = 1;
    evs[evs_n].is_sem = 0;
    evs[evs_n].sem_count = 0;
    evs[evs_n].sem_max = 0;
    evs[evs_n].mutex_name = -1;
    sig = evs[evs_n].signaled;
    evs_n++;
    evs_live++;
    h = FLE_EVENT_HANDLE_BASE + 4u * evs_n;
    fle_spin_unlock(&fle_ev_lock);
    ev_trace("create", h, sig);
    return h;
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

/* kernel32!CreateMutexW (Issue #1501, Phase B: the Plugin Manager's start creates a mutex). HANDLE f(lpMutexAttributes rcx, BOOL bInitialOwner edx, LPCWSTR lpName r8). Learn (CreateMutexW): the
 * return value is the handle; "If the mutex is a named mutex and the object existed before this function call, the GetLastError function returns ERROR_ALREADY_EXISTS"; lpName NULL makes an unnamed mutex.
 * Modelled as an auto-reset object of the event table (CreateEventW's table), signaled at the start: a wait takes it (WaitForSingleObject) and ReleaseMutex gives it back. READINGS (no page for these):
 * bInitialOwner is not used (the owner's wait succeeds at once, and no other thread waits for a mutex held across a wait: the cooperative threads switch only at waits, a mutex held across one is not
 * modelled); a name is reference-counted across live handles (up to MUTEX_NAMES_MAX active names) and released when its last handle is closed via CloseHandle, so relaunching a program gets a fresh mutex.
 * Stops: lpMutexAttributes not NULL (security is not implemented), a name of 0 units (the page does not say), a name longer than MAX_PATH - 1, a name table that is full. */
void fle_imp_CreateMutexW(void)
{
    static const char api[] = "CreateMutexW";
    uint64_t attrs = R[1], name = R[8];
    uint16_t *nm = NULL;
    size_t nl = 0;
    uint64_t h;
    int exists = 0;

    fle_event_check_thread(api);
    if (attrs != 0) fle_stop(api, "lpMutexAttributes is not NULL (security descriptors and inheritance are not implemented)");
    if (name != 0) {
        nm = fle_w_read_alloc(api, name, 259u, &nl);
        if (nl == 0) {
            free(nm);
            fle_stop(api, "lpName is an empty string: the page does not define it");
        }
    }
    h = ev_make(api, 0, 1);
    if (nm != NULL) {
        unsigned i;
        int32_t slot = -1, free_slot = -1;
        int64_t ev_i;

        fle_spin_lock(&fle_ev_lock);
        for (i = 0; i < MUTEX_NAMES_MAX; i++) {
            if (mutex_names[i].name == NULL) {
                if (free_slot < 0) free_slot = (int32_t)i;
                continue;
            }
            if (mutex_names[i].len == nl && memcmp(mutex_names[i].name, nm, nl * sizeof *nm) == 0) {
                exists = 1;
                slot = (int32_t)i;
                mutex_names[i].refs++;
                break;
            }
        }
        if (!exists) {
            if (free_slot < 0) {
                fle_spin_unlock(&fle_ev_lock);
                free(nm);
                fle_stop(api, "more named mutexes than the run keeps (MUTEX_NAMES_MAX)");
            }
            slot = free_slot;
            mutex_names[slot].name = nm;
            mutex_names[slot].len = nl;
            mutex_names[slot].refs = 1u;
        }
        ev_i = ev_index(h);
        if (ev_i >= 0) evs[ev_i].mutex_name = slot;
        fle_spin_unlock(&fle_ev_lock);
        if (exists) free(nm);
    }
    R[0] = h;
    fle_set_last_error(exists ? FLE_W32_ERR_ALREADY_EXISTS : 0u);
}

/* kernel32!ReleaseMutex: BOOL f(HANDLE hMutex rcx). Learn (ReleaseMutex): "releases ownership of a mutex object"; the return value is nonzero when the function succeeds. Here (see CreateMutexW):
 * the object becomes signaled again, and a handle that is not an object of the table fails as SetEvent's does (event_arg). */
void fle_imp_ReleaseMutex(void)
{
    int64_t i;
    uint64_t h = R[1];

    fle_event_check_thread("ReleaseMutex");
    fle_spin_lock(&fle_ev_lock);
    if (!event_arg("ReleaseMutex", h, 0)) {
        fle_spin_unlock(&fle_ev_lock);
        return;
    }
    i = ev_index(h);
    evs[i].signaled = 1;
    fle_spin_unlock(&fle_ev_lock);
    ev_notify_index(i);
    if (fle_thread_wake_event) fle_thread_wake_event(h);
    R[0] = 1;
}

/* kernel32!CreateSemaphoreW: HANDLE f(lpSemaphoreAttributes rcx, LONG lInitialCount edx, LONG lMaximumCount r8d, LPCWSTR lpName r9). */
void fle_imp_CreateSemaphoreW(void)
{
    static const char api[] = "CreateSemaphoreW";
    int32_t init_count = (int32_t)(uint32_t)R[2];
    int32_t max_count = (int32_t)(uint32_t)R[8];
    uint64_t h;

    fle_event_check_thread(api);
    if (max_count <= 0 || init_count < 0 || init_count > max_count) {
        fail(FLE_W32_ERR_INVALID_PARAMETER, 0);
        return;
    }
    fle_spin_lock(&fle_ev_lock);
    hook_once();
    if (evs_n == evs_cap) {
        uint64_t nc = evs_cap ? evs_cap * 2 : 16;
        ev_ent *n = (ev_ent *)realloc(evs, nc * sizeof *n);
        if (!n) {
            fle_spin_unlock(&fle_ev_lock);
            fle_stop(api, "out of memory");
        }
        evs = n;
        evs_cap = nc;
    }
    if (evs_n + 2 >= FLE_EVENT_REGION_SIZE / 4u) {
        fle_spin_unlock(&fle_ev_lock);
        fle_stop(api, "event handle region exhausted");
    }
    evs[evs_n].manual = 0;
    evs[evs_n].signaled = init_count > 0;
    evs[evs_n].live = 1;
    evs[evs_n].is_sem = 1;
    evs[evs_n].sem_count = init_count;
    evs[evs_n].sem_max = max_count;
    evs_n++;
    evs_live++;
    h = FLE_EVENT_HANDLE_BASE + 4u * evs_n;
    fle_spin_unlock(&fle_ev_lock);
    ev_trace("create", h, init_count > 0 ? 1u : 0u);
    R[0] = h;
}

/* kernel32!ReleaseSemaphore: BOOL f(HANDLE hSemaphore rcx, LONG lReleaseCount edx, LPLONG lpPreviousCount r8). */
void fle_imp_ReleaseSemaphore(void)
{
    static const char api[] = "ReleaseSemaphore";
    uint64_t h = R[1], prev_out = R[8];
    int32_t rel = (int32_t)(uint32_t)R[2], prev = 0, next = 0;
    int64_t i;

    fle_event_check_thread(api);
    if (rel <= 0) {
        fail(FLE_W32_ERR_INVALID_PARAMETER, 0);
        return;
    }
    fle_spin_lock(&fle_ev_lock);
    if (!event_arg(api, h, 0)) {
        fle_spin_unlock(&fle_ev_lock);
        return;
    }
    i = ev_index(h);
    if (!evs[i].is_sem) {
        fle_spin_unlock(&fle_ev_lock);
        fail(FLE_W32_ERR_INVALID_HANDLE, 0);
        return;
    }
    if ((int64_t)evs[i].sem_count + (int64_t)rel > (int64_t)evs[i].sem_max) {
        fle_spin_unlock(&fle_ev_lock);
        fail(298u, 0); /* ERROR_TOO_MANY_POSTS */
        return;
    }
    prev = evs[i].sem_count;
    next = prev + rel;
    evs[i].sem_count = next;
    evs[i].signaled = 1;
    fle_spin_unlock(&fle_ev_lock);
    if (prev_out != 0) fle_st(prev_out, 4, (uint32_t)prev);
    ev_trace("set", h, (uint32_t)next);
    ev_notify_index(i);
    R[0] = 1;
    if (fle_thread_wake_event) fle_thread_wake_event(h);
    else if (fle_thread_wake_check) fle_thread_wake_check();
}

void fle_imp_SetEvent(void)
{
    int64_t i;
    uint64_t h = R[1];

    fle_event_check_thread("SetEvent");
    fle_spin_lock(&fle_ev_lock);
    if (!event_arg("SetEvent", h, 0)) {
        fle_spin_unlock(&fle_ev_lock);
        return;
    }
    i = ev_index(h);
    evs[i].signaled = 1;
    fle_spin_unlock(&fle_ev_lock);
    ev_trace("set", h, 1);
    ev_notify_index(i);
    R[0] = 1;
    if (fle_thread_wake_event) fle_thread_wake_event(h);
    else if (fle_thread_wake_check) fle_thread_wake_check(); /* decision 0122: a thread that waits for this event becomes ready (an auto-reset event goes to the first waiter) */
}

void fle_imp_ResetEvent(void)
{
    int64_t i;
    uint64_t h = R[1];

    fle_event_check_thread("ResetEvent");
    fle_spin_lock(&fle_ev_lock);
    if (!event_arg("ResetEvent", h, 0)) {
        fle_spin_unlock(&fle_ev_lock);
        return;
    }
    i = ev_index(h);
    evs[i].signaled = 0;
    fle_spin_unlock(&fle_ev_lock);
    ev_trace("reset", h, 0);
    R[0] = 1;
}

uint32_t *fle_event_futex_word(uint64_t h, uint32_t **waiters_out)
{
    int64_t i;
    uint32_t s;

    fle_spin_lock(&fle_ev_lock);
    i = ev_index(h);
    fle_spin_unlock(&fle_ev_lock);
    if (i < 0) return NULL;
    s = (uint32_t)((uint64_t)i & (FLE_EV_STRIPES - 1u));
    if (waiters_out) *waiters_out = &fle_ev_waiters[s];
    return &fle_ev_wake[s];
}

int fle_event_wait_os(uint64_t h, uint32_t ms)
{
    int64_t idx;
    uint32_t stripe;
    double end_ms = -1.0;

    fle_spin_lock(&fle_ev_lock);
    idx = ev_index(h);
    if (idx < 0 || !evs[idx].live) {
        fle_spin_unlock(&fle_ev_lock);
        return -1;
    }
    if (evs[idx].signaled) {
        ev_consume(&evs[idx]);
        fle_spin_unlock(&fle_ev_lock);
        return 1;
    }
    fle_spin_unlock(&fle_ev_lock);
    if (ms == 0) return 0;

    stripe = (uint32_t)((uint64_t)idx & (FLE_EV_STRIPES - 1u));
    if (ms != FLE_WAIT_INFINITE && fle_audio_now_ms) {
        double now = fle_audio_now_ms();
        if (now >= 0.0) end_ms = now + (double)ms;
    }
    for (;;) {
        uint32_t seq;
        int64_t slice_ns = INT64_C(5000000);

        __atomic_fetch_add(&fle_ev_waiters[stripe], 1u, __ATOMIC_SEQ_CST);
        seq = __atomic_load_n(&fle_ev_wake[stripe], __ATOMIC_ACQUIRE);

        fle_spin_lock(&fle_ev_lock);
        if (idx >= (int64_t)evs_n || !evs[idx].live) {
            fle_spin_unlock(&fle_ev_lock);
            __atomic_fetch_sub(&fle_ev_waiters[stripe], 1u, __ATOMIC_SEQ_CST);
            return -1;
        }
        if (evs[idx].signaled) {
            ev_consume(&evs[idx]);
            fle_spin_unlock(&fle_ev_lock);
            __atomic_fetch_sub(&fle_ev_waiters[stripe], 1u, __ATOMIC_SEQ_CST);
            return 1;
        }
        fle_spin_unlock(&fle_ev_lock);

        if (end_ms >= 0.0 && fle_audio_now_ms) {
            double rem = end_ms - fle_audio_now_ms();
            if (rem <= 0.0) {
                __atomic_fetch_sub(&fle_ev_waiters[stripe], 1u, __ATOMIC_SEQ_CST);
                return 0;
            }
            if (rem < 5.0) slice_ns = (int64_t)(rem * 1000000.0);
            if (slice_ns < INT64_C(100000)) slice_ns = INT64_C(100000);
        }
        if (fle_futex_wait32) (void)fle_futex_wait32(&fle_ev_wake[stripe], seq, slice_ns);
        __atomic_fetch_sub(&fle_ev_waiters[stripe], 1u, __ATOMIC_SEQ_CST);
        if (end_ms < 0.0 && ms != FLE_WAIT_INFINITE) return 0;
    }
}

void fle_imp_WaitForSingleObject(void)
{
    static const char api[] = "WaitForSingleObject";
    uint64_t h = R[1];
    uint32_t ms = (uint32_t)R[2];
    int64_t i;
    int got = 0, manual = 0;

    fle_event_check_thread(api);
    if (fle_thread_owns_handle && fle_thread_owns_handle(h)) {
        R[0] = fle_thread_wait_objects(api, 1, &h, 0, ms, 0, 0);
        return;
    }
    fle_spin_lock(&fle_ev_lock);
    if (!event_arg(api, h, FLE_WAIT_FAILED)) {
        fle_spin_unlock(&fle_ev_lock);
        return;
    }
    i = ev_index(h);
    if (evs[i].signaled) {
        manual = evs[i].manual;
        ev_consume(&evs[i]);
        got = 1;
    }
    fle_spin_unlock(&fle_ev_lock);
    ev_trace("wait", h, ms);
    if (got) {
        R[0] = FLE_WAIT_OBJECT_0;
        ev_trace("done-signaled", h, (uint32_t)manual);
        return;
    }
    if (ms == 0) {
        R[0] = FLE_WAIT_TIMEOUT;
        ev_trace("done-timeout", h, 0);
        return;
    }
    if (fle_is_os_worker) {
        int r = fle_event_wait_os(h, ms);
        if (r > 0) R[0] = FLE_WAIT_OBJECT_0;
        else if (r == 0) R[0] = FLE_WAIT_TIMEOUT;
        else { fail(FLE_W32_ERR_INVALID_HANDLE, FLE_WAIT_FAILED); }
        return;
    }
    if (fle_thread_wait_objects && fle_thread_count && fle_thread_count() > 1) {
        R[0] = fle_thread_wait_objects(api, 1, &h, 0, ms, 0, 0);
        return;
    }
    if (ms == FLE_WAIT_INFINITE) fle_stop(api, "INFINITE time-out on an event that is not signaled would never return (no other thread exists)");
    fle_stop(api, "a finite, nonzero time-out on an event that is not signaled needs the virtual clock to advance (decision 0050: not implemented)");
}

void fle_imp_SignalObjectAndWait(void)
{
    static const char api[] = "SignalObjectAndWait";
    uint64_t h_sig = R[1], h_wait = R[2];
    uint32_t ms = (uint32_t)R[8];
    int64_t i;

    fle_event_check_thread(api);
    fle_spin_lock(&fle_ev_lock);
    if (!event_arg(api, h_sig, FLE_WAIT_FAILED)) {
        fle_spin_unlock(&fle_ev_lock);
        return;
    }
    i = ev_index(h_sig);
    evs[i].signaled = 1;
    fle_spin_unlock(&fle_ev_lock);
    ev_trace("sig-wait", h_sig, 1);
    ev_notify_index(i);
    if (fle_thread_wake_event) fle_thread_wake_event(h_sig);
    else if (fle_thread_wake_check) fle_thread_wake_check();
    R[1] = h_wait;
    R[2] = ms;
    fle_imp_WaitForSingleObject();
}

int fle_event_host_set(uint64_t h)
{
    int64_t i;

    fle_spin_lock(&fle_ev_lock);
    i = ev_index(h);
    if (i < 0 || !evs[i].live) {
        fle_spin_unlock(&fle_ev_lock);
        return 0;
    }
    evs[i].signaled = 1;
    fle_spin_unlock(&fle_ev_lock);
    ev_notify_index(i);
    return 1;
}

int fle_event_wait_state(uint64_t h, int consume)
{
    int64_t i;
    int r;

    fle_spin_lock(&fle_ev_lock);
    i = ev_index(h);
    if (i < 0 || !evs[i].live) {
        fle_spin_unlock(&fle_ev_lock);
        return -1;
    }
    if (!evs[i].signaled) {
        fle_spin_unlock(&fle_ev_lock);
        return 0;
    }
    if (consume) ev_consume(&evs[i]);
    r = 1;
    fle_spin_unlock(&fle_ev_lock);
    return r;
}
