/* Event objects (docs/decisions/0050-event-sync.md; the pages read are listed in docs/investigations/event-sync-run.md).
 * An event is {manual-reset or auto-reset, signaled or not}; the table has one entry per created object (a named event
 * that CreateEventW opens again shares its entry) and an entry is never reused. A case the Microsoft pages leave open, and every case this runtime does not
 * implement, stops the run through ss_stop (ss_env.h); where a page says a function fails without naming the error
 * code, the code set here is a runtime choice and is marked "assumption".
 * Decision 0122: with cooperative guest threads (ss_thread.c) a wait that is not satisfied blocks the calling thread and runs the others; the
 * stops of decision 0050 for "no other thread exists" remain for a program with one thread (ss_thread.c decides).
 * Nothing here reads the host: no clock, no thread, no process, no file. */
#define _GNU_SOURCE
#include <stdint.h>
#include <stdlib.h>

#include "ss_runtime.h"
#include "ss_host.h"
#include "ss_futex.h"
#include "ss_imports.h"
#include "ss_env.h"
#include "ss_vfs.h"
#include "ss_event.h"
#include "ss_thread.h"

double ss_audio_now_ms(void) __attribute__((weak));

static void ss_event_check_thread(const char *api)
{
    (void)api;
}

static void fail(uint32_t err, uint64_t ret)
{
    ss_set_last_error(err);
    R[0] = ret;
}

typedef struct {
    uint8_t manual;     /* 1: manual-reset, 0: auto-reset */
    uint8_t signaled;
    uint8_t live;       /* 0 once the object is destroyed (its last handle closed) */
    uint8_t is_sem;     /* 1: counting semaphore, 0: event/mutex */
    int32_t sem_count;
    int32_t sem_max;
    int32_t mutex_name; /* index into mutex_names[], or -1 when unnamed */
    uint32_t opens;     /* handles of the object not closed yet: 1, or more for a named event opened again (the same handle value) */
} ev_ent;

/* The name table of named events and mutexes (the two kinds share one namespace, Learn CreateEventW). */
#define MUTEX_NAMES_MAX 64u
typedef struct {
    uint16_t *name;
    size_t len;
    uint32_t refs;      /* live objects that hold the name (a named event is one object) */
    uint8_t is_event;   /* 1: the name of an event (obj), 0: the name of a mutex */
    int64_t obj;        /* the index of the event of an event name, else -1 */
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
static uint32_t ss_ev_lock;
#define SS_EV_STRIPES 64u
static uint32_t ss_ev_wake[SS_EV_STRIPES];
static uint32_t ss_ev_waiters[SS_EV_STRIPES];
static uint32_t ss_ev_multi_wake;
static uint32_t ss_ev_multi_waiters;

static void ev_notify_index(int64_t idx)
{
    uint32_t s = (uint32_t)((uint64_t)idx & (SS_EV_STRIPES - 1u));

    if (__atomic_load_n(&ss_ev_waiters[s], __ATOMIC_SEQ_CST) > 0u) {
        __atomic_fetch_add(&ss_ev_wake[s], 1u, __ATOMIC_RELEASE);
        if (ss_futex_notify) (void)ss_futex_notify(&ss_ev_wake[s], UINT32_MAX);
    }
    if (__atomic_load_n(&ss_ev_multi_waiters, __ATOMIC_SEQ_CST) > 0u) {
        __atomic_fetch_add(&ss_ev_multi_wake, 1u, __ATOMIC_RELEASE);
        if (ss_futex_notify) (void)ss_futex_notify(&ss_ev_multi_wake, UINT32_MAX);
    }
}

uint32_t *ss_event_multi_futex(uint32_t **waiters_out)
{
    if (waiters_out) *waiters_out = &ss_ev_multi_waiters;
    return &ss_ev_multi_wake;
}

/* Decision 0174 (a measurement, G3 harness SS_G3_LEAKSTATS=1): o[0] evs_n (entries ever used), o[1] evs_live, o[2] evs_cap. */
void ss_event_table_stats(uint64_t o[3]) { o[0] = evs_n; o[1] = evs_live; o[2] = evs_cap; }
static int hook_registered;

uint64_t ss_event_handle_count(void) { return evs_live; }

static int in_event_region(uint64_t h)
{
    return h > SS_EVENT_HANDLE_BASE && h < SS_EVENT_HANDLE_BASE + SS_EVENT_REGION_SIZE;
}

/* The slot index of an issued handle value, or -1 when the value was never issued. */
static int64_t ev_index(uint64_t h)
{
    uint64_t off, i;

    if (!in_event_region(h)) return -1;
    off = h - SS_EVENT_HANDLE_BASE;
    if (off % 4u) return -1;
    i = off / 4u - 1u;
    return i < evs_n ? (int64_t)i : -1;
}

int ss_event_state(uint64_t h)
{
    int64_t i;
    int r = -1;

    ss_spin_lock(&ss_ev_lock);
    i = ev_index(h);
    if (i >= 0 && evs[i].live) r = evs[i].signaled ? 1 : 0;
    ss_spin_unlock(&ss_ev_lock);
    return r;
}

static int event_close_hook(uint64_t h)
{
    int64_t i;
    uint16_t *dead_name = NULL;

    if (!in_event_region(h)) return 0;
    ss_event_check_thread("CloseHandle");
    ss_spin_lock(&ss_ev_lock);
    i = ev_index(h);
    if (i < 0) {
        ss_spin_unlock(&ss_ev_lock);
        ss_stop("CloseHandle", "handle value was not issued by this runtime");
    }
    if (!evs[i].live) {
        ss_spin_unlock(&ss_ev_lock);
        fail(SS_W32_ERR_INVALID_HANDLE, 0);
        return 1;
    }
    if (evs[i].opens > 1u) {
        evs[i].opens--;
        ss_spin_unlock(&ss_ev_lock);
        R[0] = 1;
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
    ss_spin_unlock(&ss_ev_lock);
    if (dead_name) free(dead_name);
    ev_notify_index(i);
    R[0] = 1;
    return 1;
}

static void hook_once(void)
{
    if (hook_registered) return;
    ss_vfs_add_close_hook(event_close_hook);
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
        fail(SS_W32_ERR_INVALID_HANDLE, fail_ret);
        return NULL;
    }
    i = ev_index(h);
    if (i < 0) ss_stop(api, "handle was not issued as an event by this runtime (other handle kinds, pseudo handles and INVALID_HANDLE_VALUE are not defined here)");
    if (!evs[i].live) {
        fail(SS_W32_ERR_INVALID_HANDLE, fail_ret);
        return NULL;
    }
    return &evs[i];
}

/* kernel32!CreateEventW: HANDLE f(lpEventAttributes rcx, bManualReset edx, bInitialState r8d, lpName r9). Learn
 * (CreateEventW): bManualReset TRUE makes a manual-reset event, FALSE an auto-reset event; bInitialState TRUE starts it
 * signaled; the return value is the handle. A BOOL is a 32-bit value (the guest passes edx = 0xFFFFFFFF), so only the low
 * DWORD of the register counts (inference from the type; the page does not give the width).
 *  - implemented: unnamed (lpName NULL) and named (lpName), default security (lpEventAttributes NULL).
 *  - named (ev_make_named, the name table of CreateMutexW): a live event of the name gives the same handle again with
 *    ERROR_ALREADY_EXISTS (Learn), and a name of a mutex fails with ERROR_INVALID_HANDLE (Learn: the kinds share one
 *    namespace). The object is destroyed with its last CloseHandle (opens counts the handles, see ev_ent).
 *  - not implemented, stop: a security attributes structure, and more names than MUTEX_NAMES_MAX.
 * READINGS (no page for these): the name is compared as written, case sensitive (Learn), so "Global\X" and "X" are two
 * names here (the namespace prefixes are not split; "Kernel Object Namespaces" is not read). CreateSemaphoreW does not read
 * lpName (existing behavior), so a semaphore never takes a name and a name collision with a semaphore is not seen.
 * The last error is left alone for an unnamed event; a named call sets it to 0 or ERROR_ALREADY_EXISTS, as CreateMutexW does. */
/* Issue #1502: one line per event call while the thread trace is on (the exit of the page; the trace is off otherwise). v: the state (create, set, reset, signaled), the time-out (wait) or the result (done) */
static void ev_trace(const char *what, uint64_t h, uint32_t v)
{
    if (ss_thread_trace_event) ss_thread_trace_event(what, h, v);
}

static uint64_t ev_handle(int64_t i)
{
    return SS_EVENT_HANDLE_BASE + 4u * (uint64_t)(i + 1);
}

/* A new object at the end of the table; the caller holds ss_ev_lock (a stop releases it first). Returns its index. */
static int64_t ev_new_locked(const char *api, uint32_t manual, uint32_t initial)
{
    hook_once();
    if (evs_n == evs_cap) {
        uint64_t nc = evs_cap ? evs_cap * 2 : 16;
        ev_ent *n = (ev_ent *)realloc(evs, nc * sizeof *n);

        if (!n) {
            ss_spin_unlock(&ss_ev_lock);
            ss_stop(api, "out of memory");
        }
        evs = n;
        evs_cap = nc;
    }
    if (evs_n + 2 >= SS_EVENT_REGION_SIZE / 4u) {
        ss_spin_unlock(&ss_ev_lock);
        ss_stop(api, "event handle region exhausted");
    }
    evs[evs_n].manual = manual != 0;
    evs[evs_n].signaled = initial != 0;
    evs[evs_n].live = 1;
    evs[evs_n].is_sem = 0;
    evs[evs_n].sem_count = 0;
    evs[evs_n].sem_max = 0;
    evs[evs_n].mutex_name = -1;
    evs[evs_n].opens = 1u;
    evs_n++;
    evs_live++;
    return (int64_t)evs_n - 1;
}

/* A new unnamed object of the table (the handle is returned in R[0] by the callers); stops when the table is full. */
static uint64_t ev_make(const char *api, uint32_t manual, uint32_t initial)
{
    int64_t i;
    uint32_t sig;
    uint64_t h;

    ss_spin_lock(&ss_ev_lock);
    i = ev_new_locked(api, manual, initial);
    sig = evs[i].signaled;
    h = ev_handle(i);
    ss_spin_unlock(&ss_ev_lock);
    ev_trace("create", h, sig);
    return h;
}

/* The lpName of CreateEventW and CreateMutexW as a wide string (at most 259 units, as before). An empty string is not defined by the pages and stops. */
static uint16_t *ev_name_read(const char *api, uint64_t name, size_t *nl)
{
    uint16_t *nm = ss_w_read_alloc(api, name, 259u, nl);

    if (*nl == 0) {
        free(nm);
        ss_stop(api, "lpName is an empty string: the page does not define it");
    }
    return nm;
}

/* A named event or mutex (CreateEventW, CreateMutexW with lpName), decided by the name table under ss_ev_lock. A name of the
 * other kind returns 0 (the caller fails with ERROR_INVALID_HANDLE, Learn CreateEventW and CreateMutexW). A live event name
 * returns its handle again with one more open; the arguments of the call are ignored (Learn CreateEventW). A live mutex name
 * gives a new mutex object that shares the name (refs + 1). A new name gives a new object (a mutex is an auto-reset object,
 * signaled at the start, as CreateMutexW describes). *exists is set when the name was live. nm is freed here unless stored. */
static uint64_t ev_make_named(const char *api, int is_event, uint32_t manual, uint32_t initial, uint16_t *nm, size_t nl, int *exists)
{
    unsigned i;
    int32_t slot = -1, free_slot = -1;
    int64_t obj;
    uint32_t sig;
    uint64_t h;

    ss_spin_lock(&ss_ev_lock);
    for (i = 0; i < MUTEX_NAMES_MAX; i++) {
        if (mutex_names[i].name == NULL) {
            if (free_slot < 0) free_slot = (int32_t)i;
            continue;
        }
        if (mutex_names[i].len == nl && memcmp(mutex_names[i].name, nm, nl * sizeof *nm) == 0) {
            slot = (int32_t)i;
            break;
        }
    }
    if (slot >= 0) {
        if (mutex_names[slot].is_event != (uint8_t)(is_event != 0)) {
            ss_spin_unlock(&ss_ev_lock);
            free(nm);
            return 0;
        }
        *exists = 1;
        if (is_event) {
            obj = mutex_names[slot].obj;
            evs[obj].opens++;
            h = ev_handle(obj);
            ss_spin_unlock(&ss_ev_lock);
            free(nm);
            return h;
        }
        mutex_names[slot].refs++;
    } else {
        if (free_slot < 0) {
            ss_spin_unlock(&ss_ev_lock);
            free(nm);
            ss_stop(api, "more named events and mutexes than the run keeps (MUTEX_NAMES_MAX)");
        }
        slot = free_slot;
        mutex_names[slot].name = nm;
        mutex_names[slot].len = nl;
        mutex_names[slot].refs = 1u;
        mutex_names[slot].is_event = (uint8_t)(is_event != 0);
        mutex_names[slot].obj = -1;
    }
    obj = is_event ? ev_new_locked(api, manual, initial) : ev_new_locked(api, 0, 1);
    evs[obj].mutex_name = slot;
    if (is_event) mutex_names[slot].obj = obj;
    sig = evs[obj].signaled;
    h = ev_handle(obj);
    ss_spin_unlock(&ss_ev_lock);
    if (*exists) free(nm);
    ev_trace("create", h, sig);
    return h;
}

void ss_imp_CreateEventW(void)
{
    static const char api[] = "CreateEventW";
    uint64_t attrs = R[1], name = R[9];
    uint32_t manual = (uint32_t)R[2], initial = (uint32_t)R[8];
    uint16_t *nm;
    size_t nl = 0;
    uint64_t h;
    int exists = 0;

    ss_event_check_thread(api);
    if (attrs != 0) ss_stop(api, "lpEventAttributes is not NULL (security descriptors and inheritance are not implemented)");
    if (name == 0) {
        R[0] = ev_make(api, manual, initial);
        return;
    }
    nm = ev_name_read(api, name, &nl);
    h = ev_make_named(api, 1, manual, initial, nm, nl, &exists);
    if (h == 0) {
        fail(SS_W32_ERR_INVALID_HANDLE, 0);
        return;
    }
    R[0] = h;
    ss_set_last_error(exists ? SS_W32_ERR_ALREADY_EXISTS : 0u);
}

/* kernel32!CreateMutexW (Issue #1501, Phase B: the Plugin Manager's start creates a mutex). HANDLE f(lpMutexAttributes rcx, BOOL bInitialOwner edx, LPCWSTR lpName r8). Learn (CreateMutexW): the
 * return value is the handle; "If the mutex is a named mutex and the object existed before this function call, the GetLastError function returns ERROR_ALREADY_EXISTS"; lpName NULL makes an unnamed mutex.
 * Modelled as an auto-reset object of the event table (CreateEventW's table), signaled at the start: a wait takes it (WaitForSingleObject) and ReleaseMutex gives it back. READINGS (no page for these):
 * bInitialOwner is not used (the owner's wait succeeds at once, and no other thread waits for a mutex held across a wait: the cooperative threads switch only at waits, a mutex held across one is not
 * modelled); a name is reference-counted across live handles (up to MUTEX_NAMES_MAX active names) and released when its last handle is closed via CloseHandle, so relaunching a program gets a fresh mutex.
 * A name of a named event fails with ERROR_INVALID_HANDLE (Learn; ev_make_named: the two kinds share the name table).
 * Stops: lpMutexAttributes not NULL (security is not implemented), a name of 0 units (the page does not say), a name longer than MAX_PATH - 1, a name table that is full. */
void ss_imp_CreateMutexW(void)
{
    static const char api[] = "CreateMutexW";
    uint64_t attrs = R[1], name = R[8];
    uint16_t *nm;
    size_t nl = 0;
    uint64_t h;
    int exists = 0;

    ss_event_check_thread(api);
    if (attrs != 0) ss_stop(api, "lpMutexAttributes is not NULL (security descriptors and inheritance are not implemented)");
    if (name == 0) {
        R[0] = ev_make(api, 0, 1);
        ss_set_last_error(0u);
        return;
    }
    nm = ev_name_read(api, name, &nl);
    h = ev_make_named(api, 0, 0, 1, nm, nl, &exists);
    if (h == 0) {
        fail(SS_W32_ERR_INVALID_HANDLE, 0);
        return;
    }
    R[0] = h;
    ss_set_last_error(exists ? SS_W32_ERR_ALREADY_EXISTS : 0u);
}

/* kernel32!ReleaseMutex: BOOL f(HANDLE hMutex rcx). Learn (ReleaseMutex): "releases ownership of a mutex object"; the return value is nonzero when the function succeeds. Here (see CreateMutexW):
 * the object becomes signaled again, and a handle that is not an object of the table fails as SetEvent's does (event_arg). */
void ss_imp_ReleaseMutex(void)
{
    int64_t i;
    uint64_t h = R[1];

    ss_event_check_thread("ReleaseMutex");
    ss_spin_lock(&ss_ev_lock);
    if (!event_arg("ReleaseMutex", h, 0)) {
        ss_spin_unlock(&ss_ev_lock);
        return;
    }
    i = ev_index(h);
    evs[i].signaled = 1;
    ss_spin_unlock(&ss_ev_lock);
    ev_notify_index(i);
    if (ss_thread_wake_event) ss_thread_wake_event(h);
    R[0] = 1;
}

/* kernel32!OpenEventW: HANDLE f(DWORD dwDesiredAccess ecx, BOOL bInheritHandle edx, LPCWSTR lpName r8). Learn: the handle of an existing named event, with
 * one more open of it. A name that no object has gives NULL with ERROR_FILE_NOT_FOUND; a name of a mutex is not an event and gives NULL with
 * ERROR_INVALID_HANDLE (the name table of CreateEventW decides both; the name is searched in mutex_names directly, since ev_make_named would make one).
 * The access mask and the inheritance flag are not checked. */
void ss_imp_OpenEventW(void)
{
    static const char api[] = "OpenEventW";
    uint16_t *nm;
    size_t nl = 0;
    unsigned i;
    int32_t slot = -1;
    int64_t obj;
    uint64_t h;

    ss_event_check_thread(api);
    nm = ev_name_read(api, R[8], &nl);
    ss_spin_lock(&ss_ev_lock);
    for (i = 0; i < MUTEX_NAMES_MAX; i++) {
        if (mutex_names[i].name != NULL && mutex_names[i].len == nl && memcmp(mutex_names[i].name, nm, nl * sizeof *nm) == 0) {
            slot = (int32_t)i;
            break;
        }
    }
    if (slot < 0 || !mutex_names[slot].is_event) {
        int bad_kind = slot >= 0;
        ss_spin_unlock(&ss_ev_lock);
        free(nm);
        fail(bad_kind ? SS_W32_ERR_INVALID_HANDLE : SS_W32_ERR_FILE_NOT_FOUND, 0);
        return;
    }
    obj = mutex_names[slot].obj;
    evs[obj].opens++;
    h = ev_handle(obj);
    ss_spin_unlock(&ss_ev_lock);
    free(nm);
    R[0] = h;
}

/* kernel32!CreateSemaphoreW: HANDLE f(lpSemaphoreAttributes rcx, LONG lInitialCount edx, LONG lMaximumCount r8d, LPCWSTR lpName r9). */
void ss_imp_CreateSemaphoreW(void)
{
    static const char api[] = "CreateSemaphoreW";
    int32_t init_count = (int32_t)(uint32_t)R[2];
    int32_t max_count = (int32_t)(uint32_t)R[8];
    uint64_t h;

    ss_event_check_thread(api);
    if (max_count <= 0 || init_count < 0 || init_count > max_count) {
        fail(SS_W32_ERR_INVALID_PARAMETER, 0);
        return;
    }
    ss_spin_lock(&ss_ev_lock);
    hook_once();
    if (evs_n == evs_cap) {
        uint64_t nc = evs_cap ? evs_cap * 2 : 16;
        ev_ent *n = (ev_ent *)realloc(evs, nc * sizeof *n);
        if (!n) {
            ss_spin_unlock(&ss_ev_lock);
            ss_stop(api, "out of memory");
        }
        evs = n;
        evs_cap = nc;
    }
    if (evs_n + 2 >= SS_EVENT_REGION_SIZE / 4u) {
        ss_spin_unlock(&ss_ev_lock);
        ss_stop(api, "event handle region exhausted");
    }
    evs[evs_n].manual = 0;
    evs[evs_n].signaled = init_count > 0;
    evs[evs_n].live = 1;
    evs[evs_n].is_sem = 1;
    evs[evs_n].sem_count = init_count;
    evs[evs_n].sem_max = max_count;
    evs[evs_n].mutex_name = -1;
    evs[evs_n].opens = 1u;
    evs_n++;
    evs_live++;
    h = SS_EVENT_HANDLE_BASE + 4u * evs_n;
    ss_spin_unlock(&ss_ev_lock);
    ev_trace("create", h, init_count > 0 ? 1u : 0u);
    R[0] = h;
}

/* kernel32!ReleaseSemaphore: BOOL f(HANDLE hSemaphore rcx, LONG lReleaseCount edx, LPLONG lpPreviousCount r8). */
void ss_imp_ReleaseSemaphore(void)
{
    static const char api[] = "ReleaseSemaphore";
    uint64_t h = R[1], prev_out = R[8];
    int32_t rel = (int32_t)(uint32_t)R[2], prev = 0, next = 0;
    int64_t i;

    ss_event_check_thread(api);
    if (rel <= 0) {
        fail(SS_W32_ERR_INVALID_PARAMETER, 0);
        return;
    }
    ss_spin_lock(&ss_ev_lock);
    if (!event_arg(api, h, 0)) {
        ss_spin_unlock(&ss_ev_lock);
        return;
    }
    i = ev_index(h);
    if (!evs[i].is_sem) {
        ss_spin_unlock(&ss_ev_lock);
        fail(SS_W32_ERR_INVALID_HANDLE, 0);
        return;
    }
    if ((int64_t)evs[i].sem_count + (int64_t)rel > (int64_t)evs[i].sem_max) {
        ss_spin_unlock(&ss_ev_lock);
        fail(298u, 0); /* ERROR_TOO_MANY_POSTS */
        return;
    }
    prev = evs[i].sem_count;
    next = prev + rel;
    evs[i].sem_count = next;
    evs[i].signaled = 1;
    ss_spin_unlock(&ss_ev_lock);
    if (prev_out != 0) ss_st(prev_out, 4, (uint32_t)prev);
    ev_trace("set", h, (uint32_t)next);
    ev_notify_index(i);
    R[0] = 1;
    if (ss_thread_wake_event) ss_thread_wake_event(h);
    else if (ss_thread_wake_check) ss_thread_wake_check();
}

void ss_imp_SetEvent(void)
{
    int64_t i;
    uint64_t h = R[1];

    ss_event_check_thread("SetEvent");
    ss_spin_lock(&ss_ev_lock);
    if (!event_arg("SetEvent", h, 0)) {
        ss_spin_unlock(&ss_ev_lock);
        return;
    }
    i = ev_index(h);
    evs[i].signaled = 1;
    ss_spin_unlock(&ss_ev_lock);
    ev_trace("set", h, 1);
    ev_notify_index(i);
    R[0] = 1;
    if (ss_thread_wake_event) ss_thread_wake_event(h);
    else if (ss_thread_wake_check) ss_thread_wake_check(); /* decision 0122: a thread that waits for this event becomes ready (an auto-reset event goes to the first waiter) */
}

void ss_imp_ResetEvent(void)
{
    int64_t i;
    uint64_t h = R[1];

    ss_event_check_thread("ResetEvent");
    ss_spin_lock(&ss_ev_lock);
    if (!event_arg("ResetEvent", h, 0)) {
        ss_spin_unlock(&ss_ev_lock);
        return;
    }
    i = ev_index(h);
    evs[i].signaled = 0;
    ss_spin_unlock(&ss_ev_lock);
    ev_trace("reset", h, 0);
    R[0] = 1;
}

uint32_t *ss_event_futex_word(uint64_t h, uint32_t **waiters_out)
{
    int64_t i;
    uint32_t s;

    ss_spin_lock(&ss_ev_lock);
    i = ev_index(h);
    ss_spin_unlock(&ss_ev_lock);
    if (i < 0) return NULL;
    s = (uint32_t)((uint64_t)i & (SS_EV_STRIPES - 1u));
    if (waiters_out) *waiters_out = &ss_ev_waiters[s];
    return &ss_ev_wake[s];
}

int ss_event_wait_os(uint64_t h, uint32_t ms)
{
    int64_t idx;
    uint32_t stripe;
    double end_ms = -1.0;

    ss_spin_lock(&ss_ev_lock);
    idx = ev_index(h);
    if (idx < 0 || !evs[idx].live) {
        ss_spin_unlock(&ss_ev_lock);
        return -1;
    }
    if (evs[idx].signaled) {
        ev_consume(&evs[idx]);
        ss_spin_unlock(&ss_ev_lock);
        return 1;
    }
    ss_spin_unlock(&ss_ev_lock);
    if (ms == 0) return 0;

    stripe = (uint32_t)((uint64_t)idx & (SS_EV_STRIPES - 1u));
    if (ms != SS_WAIT_INFINITE && ss_audio_now_ms) {
        double now = ss_audio_now_ms();
        if (now >= 0.0) end_ms = now + (double)ms;
    }
    for (;;) {
        uint32_t seq;
        int64_t slice_ns = INT64_C(5000000);

        __atomic_fetch_add(&ss_ev_waiters[stripe], 1u, __ATOMIC_SEQ_CST);
        seq = __atomic_load_n(&ss_ev_wake[stripe], __ATOMIC_ACQUIRE);

        ss_spin_lock(&ss_ev_lock);
        if (idx >= (int64_t)evs_n || !evs[idx].live) {
            ss_spin_unlock(&ss_ev_lock);
            __atomic_fetch_sub(&ss_ev_waiters[stripe], 1u, __ATOMIC_SEQ_CST);
            return -1;
        }
        if (evs[idx].signaled) {
            ev_consume(&evs[idx]);
            ss_spin_unlock(&ss_ev_lock);
            __atomic_fetch_sub(&ss_ev_waiters[stripe], 1u, __ATOMIC_SEQ_CST);
            return 1;
        }
        ss_spin_unlock(&ss_ev_lock);

        if (end_ms >= 0.0 && ss_audio_now_ms) {
            double rem = end_ms - ss_audio_now_ms();
            if (rem <= 0.0) {
                __atomic_fetch_sub(&ss_ev_waiters[stripe], 1u, __ATOMIC_SEQ_CST);
                return 0;
            }
            if (rem < 5.0) slice_ns = (int64_t)(rem * 1000000.0);
            if (slice_ns < INT64_C(100000)) slice_ns = INT64_C(100000);
        }
        if (ss_futex_wait32) {
            if (ss_thread_os_wait_begin) ss_thread_os_wait_begin(SS_OS_WAIT_EVENT, 0, NULL);
            (void)ss_futex_wait32(&ss_ev_wake[stripe], seq, slice_ns);
            if (ss_thread_os_wait_end) ss_thread_os_wait_end();
        }
        __atomic_fetch_sub(&ss_ev_waiters[stripe], 1u, __ATOMIC_SEQ_CST);
        if (end_ms < 0.0 && ms != SS_WAIT_INFINITE) return 0;
    }
}

void ss_imp_WaitForSingleObject(void)
{
    static const char api[] = "WaitForSingleObject";
    uint64_t h = R[1];
    uint32_t ms = (uint32_t)R[2];
    int64_t i;
    int got = 0, manual = 0;

    ss_event_check_thread(api);
    if (ss_thread_owns_handle && ss_thread_owns_handle(h)) {
        R[0] = ss_thread_wait_objects(api, 1, &h, 0, ms, 0, 0);
        return;
    }
    ss_spin_lock(&ss_ev_lock);
    if (!event_arg(api, h, SS_WAIT_FAILED)) {
        ss_spin_unlock(&ss_ev_lock);
        return;
    }
    i = ev_index(h);
    if (evs[i].signaled) {
        manual = evs[i].manual;
        ev_consume(&evs[i]);
        got = 1;
    }
    ss_spin_unlock(&ss_ev_lock);
    ev_trace("wait", h, ms);
    if (got) {
        R[0] = SS_WAIT_OBJECT_0;
        ev_trace("done-signaled", h, (uint32_t)manual);
        return;
    }
    if (ms == 0) {
        R[0] = SS_WAIT_TIMEOUT;
        ev_trace("done-timeout", h, 0);
        return;
    }
    if (ss_is_os_worker) {
        int r = ss_event_wait_os(h, ms);
        if (r > 0) R[0] = SS_WAIT_OBJECT_0;
        else if (r == 0) R[0] = SS_WAIT_TIMEOUT;
        else { fail(SS_W32_ERR_INVALID_HANDLE, SS_WAIT_FAILED); }
        return;
    }
    if (ss_thread_wait_objects && ss_thread_count && ss_thread_count() > 1) {
        R[0] = ss_thread_wait_objects(api, 1, &h, 0, ms, 0, 0);
        return;
    }
    if (ms == SS_WAIT_INFINITE) ss_stop(api, "INFINITE time-out on an event that is not signaled would never return (no other thread exists)");
    ss_stop(api, "a finite, nonzero time-out on an event that is not signaled needs the virtual clock to advance (decision 0050: not implemented)");
}

/* kernel32!WaitForSingleObjectEx(HANDLE rcx, DWORD ms edx, BOOL bAlertable r8d): DWORD. Learn: as WaitForSingleObject, and with bAlertable TRUE the thread also returns WAIT_IO_COMPLETION when an APC runs.
 * No APC is queued by anything here, so bAlertable only has to be accepted: the call is WaitForSingleObject (thread-aware: it waits for a thread handle while the other threads run). */
void ss_imp_WaitForSingleObjectEx(void) { ss_imp_WaitForSingleObject(); }

void ss_imp_SignalObjectAndWait(void)
{
    static const char api[] = "SignalObjectAndWait";
    uint64_t h_sig = R[1], h_wait = R[2];
    uint32_t ms = (uint32_t)R[8];
    int64_t i;

    ss_event_check_thread(api);
    ss_spin_lock(&ss_ev_lock);
    if (!event_arg(api, h_sig, SS_WAIT_FAILED)) {
        ss_spin_unlock(&ss_ev_lock);
        return;
    }
    i = ev_index(h_sig);
    evs[i].signaled = 1;
    ss_spin_unlock(&ss_ev_lock);
    ev_trace("sig-wait", h_sig, 1);
    ev_notify_index(i);
    if (ss_thread_wake_event) ss_thread_wake_event(h_sig);
    else if (ss_thread_wake_check) ss_thread_wake_check();
    R[1] = h_wait;
    R[2] = ms;
    ss_imp_WaitForSingleObject();
}

int ss_event_host_set(uint64_t h)
{
    int64_t i;

    ss_spin_lock(&ss_ev_lock);
    i = ev_index(h);
    if (i < 0 || !evs[i].live) {
        ss_spin_unlock(&ss_ev_lock);
        return 0;
    }
    evs[i].signaled = 1;
    ss_spin_unlock(&ss_ev_lock);
    ev_notify_index(i);
    return 1;
}

int ss_event_wait_state(uint64_t h, int consume)
{
    int64_t i;
    int r;

    ss_spin_lock(&ss_ev_lock);
    i = ev_index(h);
    if (i < 0 || !evs[i].live) {
        ss_spin_unlock(&ss_ev_lock);
        return -1;
    }
    if (!evs[i].signaled) {
        ss_spin_unlock(&ss_ev_lock);
        return 0;
    }
    if (consume) ev_consume(&evs[i]);
    r = 1;
    ss_spin_unlock(&ss_ev_lock);
    return r;
}
