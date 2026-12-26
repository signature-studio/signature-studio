#define _GNU_SOURCE
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <unistd.h>

#include "ss_runtime.h"
#include "ss_host.h"
#include "ss_futex.h"
#include "ss_imports.h"
#include "ss_sys.h"
#include "ss_thread.h"

#ifndef MAP_FIXED_NOREPLACE
#define MAP_FIXED_NOREPLACE 0x100000
#endif

/* Everything here follows docs/decisions/0017-sync-time-memory.md. The pages read (learn.microsoft.com,
 * 2026-10-20) are listed in docs/investigations/import-sys-spec.md. A case that the pages leave
 * open stops the run; where the pages say "the function fails" without naming the error code, the
 * code returned is a runtime choice and is marked "assumption" below. */

#define STOP(...) do { fprintf(stderr, "fle: " __VA_ARGS__); ss_fatal_stop(__func__); } while (0)

#define SS_ERROR_NOT_ENOUGH_MEMORY 8u
#define SS_ERROR_INVALID_PARAMETER 87u
#define SS_ERROR_INVALID_ADDRESS   487u
#define SS_ERROR_TIMEOUT           1460u

#define SS_INFINITE 0xFFFFFFFFu

/* Issue #3266: an OS worker notes each sys import call that it enters (ss_thread_host_note, for the boot-sched line only; no scheduling decision reads it).
 * Issue #3407: every thread notes the call and its first argument in its own record (ss_thread_sys_note, the same line only).
 * Issue #3393: SS_SYS_HOST opens the host phase of the call; it is closed when the import returns, so the phase is the import's own (a helper that the import calls does not end it). */
static int ss_sys_host_begin(const char *api)
{
    if (ss_is_os_worker && ss_thread_host_note) ss_thread_host_note(api);
    if (ss_thread_sys_note) ss_thread_sys_note(api, R[1]);
    return 0;
}

static void ss_sys_host_end(int *opened)
{
    (void)opened;
    if (ss_is_os_worker && ss_thread_host_leave) ss_thread_host_leave();
}

#define SS_SYS_HOST(api) int ss_sys_host __attribute__((cleanup(ss_sys_host_end), unused)) = ss_sys_host_begin(api)

double ss_audio_now_ms(void) __attribute__((weak));
int ss_thread_wall_paced(void) __attribute__((weak));
extern int emscripten_num_logical_cores(void) __attribute__((weak));

/* At most 4: the Pro Audio pool of TSharedThreadBank starts a TSTBThread for each processor (7 on an 8-processor host), and each resident OS worker costs a WebAssembly instance; ss_thread.c
 * SS_OS_POOL_WORKERS caps the pool threads that get a worker. */
uint32_t ss_sys_nproc(void)
{
    int n = emscripten_num_logical_cores ? emscripten_num_logical_cores() : 4;
    if (n < 2) n = 2;
    if (n > 4) n = 4;
    return (uint32_t)n;
}

uint64_t ss_sys_proc_mask(void)
{
    return (UINT64_C(1) << ss_sys_nproc()) - UINT64_C(1);
}

/* ---- Virtual clock (atomic across OS workers) ---- */
static uint64_t ss_clock_elapsed;   /* 100 ns ticks added since the start value */
static _Thread_local int os_qpc_init;
static _Thread_local double os_qpc_wall0;
static _Thread_local uint64_t os_qpc_ticks0;

static uint64_t ss_clock_now(void)
{
    return SS_CLOCK_START_MS * SS_TICKS_PER_MS + __atomic_load_n(&ss_clock_elapsed, __ATOMIC_ACQUIRE);
}

uint64_t ss_sys_clock_ticks(void) { return ss_clock_now(); }

/* Decision 0122: moves the virtual clock forward to `ticks` (never backward). The scheduler of ss_thread.c uses it when every thread waits, to reach the smallest deadline. */
void ss_sys_clock_advance_to(uint64_t ticks)
{
    uint64_t base = SS_CLOCK_START_MS * SS_TICKS_PER_MS;
    uint64_t want, cur_el;

    if (ticks <= base) return;
    want = ticks - base;
    cur_el = __atomic_load_n(&ss_clock_elapsed, __ATOMIC_ACQUIRE);
    while (want > cur_el) {
        if (__atomic_compare_exchange_n(&ss_clock_elapsed, &cur_el, want, 0, __ATOMIC_RELEASE, __ATOMIC_ACQUIRE)) break;
    }
}

/* Keep guest timestamps wall-accurate on dedicated OS audio workers even when Worker #1 is idle. */
static void os_qpc_sync(void)
{
    double now_ms;
    uint64_t now, target;

    if (!ss_is_os_worker || !ss_audio_now_ms || !ss_thread_wall_paced || !ss_thread_wall_paced()) return;
    now_ms = ss_audio_now_ms();
    if (now_ms < 0.0) return;
    now = ss_clock_now();
    if (!os_qpc_init || now_ms < os_qpc_wall0 || now_ms - os_qpc_wall0 > 60000.0) {
        os_qpc_init = 1;
        os_qpc_wall0 = now_ms;
        os_qpc_ticks0 = now;
        return;
    }
    target = os_qpc_ticks0 + (uint64_t)((now_ms - os_qpc_wall0) * (double)SS_TICKS_PER_MS);
    if (target > now) {
        ss_sys_clock_advance_to(target);
    } else if (now > target + 2u * SS_TICKS_PER_MS) {
        os_qpc_wall0 = now_ms;
        os_qpc_ticks0 = now;
    }
}

uint64_t ss_sys_clock_sample_ticks(void)
{
    os_qpc_sync();
    return ss_clock_now();
}

/* A read returns the current value and then moves the clock by SS_CLOCK_READ_TICKS. */
static uint64_t ss_clock_read(void)
{
    os_qpc_sync();
    return SS_CLOCK_START_MS * SS_TICKS_PER_MS + __atomic_fetch_add(&ss_clock_elapsed, SS_CLOCK_READ_TICKS, __ATOMIC_ACQ_REL);
}

/* Decision 0424: a yield that found nobody ready takes time on a real machine, so the clock moves on. Without it a loop
 * that yields until a sleeping thread's time has come never ends (the clock only moves on reads and Sleep). */
void ss_sys_clock_yield(void)
{
    __atomic_fetch_add(&ss_clock_elapsed, SS_YIELD_TICKS, __ATOMIC_ACQ_REL);
}

/* kernel32!Sleep: VOID Sleep(DWORD dwMilliseconds). rcx = ms (ecx). MSDN (Sleep): suspends the
 * current thread until the interval elapses; 0 = give up the time slice and return at once when
 * no other thread is ready; INFINITE = never time out; no return value. The clock advances by the
 * requested interval and the call returns without waiting. INFINITE would never return (there is
 * no other thread to wake it), so it stops the run. The page allows a sleep to be shorter or
 * longer than asked; the exact interval is the choice here. */
void ss_imp_Sleep(void)
{
    uint32_t ms = (uint32_t)R[1];

    SS_SYS_HOST("Sleep");
    if (ss_thread_sleep) {
        /* decision 0122: with more than one guest thread Sleep(ms > 0) waits and the others run, Sleep(0) yields; with one thread this is what it was */
        if (ss_thread_count && ss_thread_count() > 1) {
            ss_thread_sleep("Sleep", ms);
            return;
        }
    }
    if (ms == SS_INFINITE) STOP("Sleep(INFINITE) would never return\n");
    __atomic_fetch_add(&ss_clock_elapsed, (uint64_t)ms * SS_TICKS_PER_MS, __ATOMIC_ACQ_REL);
}

/* kernel32!SleepEx: DWORD SleepEx(DWORD dwMilliseconds, BOOL bAlertable). rcx = ms; rdx (bAlertable) is not read. MSDN: the result is 0 when the
 * interval elapses, and WAIT_IO_COMPLETION (0xC0) when an APC ends an alertable wait. This runtime queues no APC (QueueUserAPC has no row), so the
 * wait is the one of Sleep and the result is 0. */
void ss_imp_SleepEx(void)
{
    ss_imp_Sleep();
    R[0] = 0;
}

/* kernel32!GetTickCount: DWORD, ms since the (fictitious) system start, wraps at 2^32 (MSDN:
 * GetTickCount). winmm!timeGetTime: the same (MSDN: timeGetTime says "time elapsed since Windows was
 * started" and wraps every 2^32 ms; that both APIs read one clock is an assumption). */
static void ss_tick_ms(void)
{
    R[0] = (uint32_t)(ss_clock_read() / SS_TICKS_PER_MS);
}

void ss_imp_GetTickCount(void) { SS_SYS_HOST("GetTickCount"); ss_tick_ms(); }
void ss_imp_timeGetTime(void) { SS_SYS_HOST("timeGetTime"); ss_tick_ms(); }

/* kernel32!QueryPerformanceCounter(LARGE_INTEGER *lpPerformanceCount): BOOL. rcx = output. MSDN:
 * with a valid pointer it always succeeds (nonzero) on Windows XP or later; a NULL or bad pointer is
 * not defined and stops the run. The counter is the tick count (SS_QPF_HZ = 10 MHz, which MSDN
 * "Acquiring high-resolution time stamps" names as a frequency that occurs; the frequency is fixed
 * for the process, as the page requires). */
void ss_imp_QueryPerformanceCounter(void)
{
    uint64_t out = R[1];

    SS_SYS_HOST("QueryPerformanceCounter");
    if (out == 0) STOP("QueryPerformanceCounter(NULL) is not defined\n");
    ss_st(out, 8, ss_clock_read());
    R[0] = 1;
}

void ss_imp_QueryPerformanceFrequency(void)
{
    uint64_t out = R[1];

    SS_SYS_HOST("QueryPerformanceFrequency");
    if (out == 0) STOP("QueryPerformanceFrequency(NULL) is not defined\n");
    ss_st(out, 8, SS_QPF_HZ);
    R[0] = 1;
}

/* msvcp140!_Query_perf_counter and _Query_perf_frequency (Issue #2894): the STL's own reads of the same pair, with no arguments. The counter is read
 * the way QueryPerformanceCounter reads it (ss_clock_read, which moves the clock on), so the two agree. */
void ss_imp__Query_perf_counter(void)
{
    SS_SYS_HOST("_Query_perf_counter");
    R[0] = ss_clock_read();
}

void ss_imp__Query_perf_frequency(void)
{
    SS_SYS_HOST("_Query_perf_frequency");
    R[0] = SS_QPF_HZ;
}

/* ---- Critical sections ----
 * MSDN (InitializeCriticalSection, EnterCriticalSection, LeaveCriticalSection, DeleteCriticalSection):
 * the object is opaque to the caller and is not to be modified, so the state is kept outside it,
 * in a table keyed by the object's address (the page says the object cannot be moved or copied).
 * Initialize on a live object is undefined; Enter, Leave and Delete on an object that was never
 * initialized or was deleted are undefined; Leave without ownership is an error that "may cause
 * another thread to wait indefinitely"; Delete of an owned section leaves the caller responsible.
 * All of these stop the run. Enter on an owned section by the same thread counts one more entry
 * and Leave must be called once per entry. */
#define SS_CS_SLOTS0    (1u << 16)   /* the first size of the table; it doubles when half of it is used */
#define SS_CS_EMPTY     0u
#define SS_CS_LIVE      1u
#define SS_CS_DELETED   2u

typedef struct {
    uint64_t addr;
    uint32_t recursion;   /* entries not yet left */
    uint32_t state;
    uint32_t owner;       /* decision 0122: the index of the guest thread that holds the section (meaningful while recursion > 0) */
    uint32_t owner_os;    /* 1 when owned by a dedicated OS Web Worker thread */
    uint64_t acq_pc;      /* Issue #3266: the return address of the call that took the section, when an OS worker took it (0 otherwise); read by boot_sched_note only */
} ss_cs_slot;

/* The sections are the guest's objects, and the page names no limit on how many sections a process holds, so the table grows instead of stopping at a count (the stop "more than
 * 32768 live critical sections" of the Sytrus demos, E2E file/demo-product-demos-*-sytrus-*). A probe run ends at an empty entry. */
static ss_cs_slot *ss_cs_table;
static uint32_t ss_cs_slots;   /* the size of ss_cs_table (a power of two; 0 before the first section) */
static uint32_t ss_cs_live;
static uint32_t ss_cs_used;    /* the live and the deleted entries: the probe runs end at the empty ones */
static uint32_t ss_cs_lock;
#define SS_CS_STRIPES 64u
static uint32_t ss_cs_wake[SS_CS_STRIPES];
static uint32_t ss_cs_waiters[SS_CS_STRIPES];

static uint32_t ss_cs_hash(uint64_t a)
{
    return (uint32_t)(((a >> 3) * UINT64_C(0x9E3779B97F4A7C15)) >> 48);
}

static uint32_t ss_cs_index(uint64_t a)
{
    return (uint32_t)(((a >> 3) * UINT64_C(0x9E3779B97F4A7C15)) >> 32) & (ss_cs_slots - 1);
}

static ss_cs_slot *ss_cs_find(uint64_t addr)
{
    uint32_t i, n;

    if (!ss_cs_table) return NULL;
    i = ss_cs_index(addr);
    for (n = 0; n < ss_cs_slots; n++, i = (i + 1) & (ss_cs_slots - 1)) {
        if (ss_cs_table[i].state == SS_CS_EMPTY) return NULL;
        if (ss_cs_table[i].state == SS_CS_LIVE && ss_cs_table[i].addr == addr) return &ss_cs_table[i];
    }
    return NULL;
}

/* the table is made at its first use and doubled (its live entries are put again; the deleted ones are dropped) */
static void ss_cs_grow(void)
{
    uint32_t old = ss_cs_slots, size = old ? old * 2u : SS_CS_SLOTS0, i, j;
    ss_cs_slot *t = calloc(size, sizeof *t);

    if (!t) STOP("critical section table: out of memory (%u sections live)\n", ss_cs_live);
    for (i = 0; i < old; i++) {
        if (ss_cs_table[i].state != SS_CS_LIVE) continue;
        j = (uint32_t)(((ss_cs_table[i].addr >> 3) * UINT64_C(0x9E3779B97F4A7C15)) >> 32) & (size - 1);
        while (t[j].state != SS_CS_EMPTY) j = (j + 1) & (size - 1);
        t[j] = ss_cs_table[i];
    }
    free(ss_cs_table);
    ss_cs_table = t;
    ss_cs_slots = size;
    ss_cs_used = ss_cs_live;
}

static uint64_t ss_cs_arg(const char *api)
{
    if (R[1] == 0) STOP("%s(NULL) is not defined\n", api);
    return R[1];
}

static void ss_cs_init(const char *api)
{
    uint64_t a = ss_cs_arg(api);
    uint32_t i, n;

    ss_spin_lock(&ss_cs_lock);
    if (ss_cs_find(a)) {
        ss_spin_unlock(&ss_cs_lock);
        STOP("%s on an initialized section %#llx is undefined\n", api, (unsigned long long)a);
    }
    if (!ss_cs_table || 2u * (ss_cs_used + 1u) > ss_cs_slots) ss_cs_grow();
    i = ss_cs_index(a);
    for (n = 0; n < ss_cs_slots; n++, i = (i + 1) & (ss_cs_slots - 1)) {
        if (ss_cs_table[i].state != SS_CS_LIVE) {
            if (ss_cs_table[i].state == SS_CS_EMPTY) ss_cs_used++;
            ss_cs_table[i].addr = a;
            ss_cs_table[i].recursion = 0;
            ss_cs_table[i].owner = 0;
            ss_cs_table[i].owner_os = 0;
            ss_cs_table[i].acq_pc = 0;
            ss_cs_table[i].state = SS_CS_LIVE;
            ss_cs_live++;
            ss_spin_unlock(&ss_cs_lock);
            return;
        }
    }
    ss_spin_unlock(&ss_cs_lock);
    STOP("critical section table full\n");
}

void ss_imp_InitializeCriticalSection(void)
{
    SS_SYS_HOST("InitializeCriticalSection");
    ss_cs_init("InitializeCriticalSection");
}

/* kernel32!InitializeCriticalSectionAndSpinCount: BOOL f(LPCRITICAL_SECTION rcx, DWORD dwSpinCount edx) (decision 0078).
 * MSDN (InitializeCriticalSectionAndSpinCount): "On single-processor systems, the spin count is ignored and the critical
 * section spin count is set to 0"; GetSystemInfo (below) reports one processor, so the count is not kept. "This function
 * always succeeds and returns a nonzero value" (Windows Vista and later; the emulated OS is Windows 10, decision 0014).
 * "Initializing a critical section that is already initialized results in undefined behavior": same stop as
 * InitializeCriticalSection. The object is the same table entry, so Enter, Leave and Delete work on it unchanged. */
void ss_imp_InitializeCriticalSectionAndSpinCount(void)
{
    SS_SYS_HOST("InitializeCriticalSectionAndSpinCount");
    ss_cs_init("InitializeCriticalSectionAndSpinCount");
    R[0] = 1;
}

/* ---- Interlocked singly linked list heads (decision 0078) ----
 * MSDN (InitializeSListHead, InterlockedFlushSList): the SLIST_HEADER "is for system use only", so its bytes are never
 * written or read here; like the critical sections, the state is kept outside the object, in a table keyed by its address.
 * Only the two calls that the DLL imports are answered. Nothing here can put an entry on a list (InterlockedPushEntrySList
 * is not answered), so a head that InitializeSListHead was called for is always empty: InterlockedFlushSList returns NULL,
 * which the page names for an empty list. A flush of a head that was never initialized is not defined by the page and stops.
 * Calling InitializeSListHead again on a registered head is accepted (the list is empty either way; the page is silent). */
#define SS_SLIST_MAX 256u

/* Decision 0126 (PROVISIONAL), wall 82: InterlockedPushEntrySList and InterlockedPopEntrySList are answered, and InterlockedFlushSList returns what the list holds (decision 0017 etc. answered the empty list only). The state is
 * kept as before OUTSIDE the SLIST_HEADER (its bytes "are for system use only"): per head the first entry (a guest address) and the depth. An ENTRY is the guest's: SLIST_ENTRY is { SLIST_ENTRY *Next } at offset 0
 * (learn/SLIST_ENTRY.txt: a structure whose members the page lists as "Next"; the Push page: "Inserts an item at the front of a singly linked list"; the item "must be aligned on a MEMORY_ALLOCATION_ALIGNMENT
 * boundary"): Push writes the previous first entry into the new entry's Next (offset 0; the one write this runtime makes to an entry), Pop reads the first entry's Next (offset 0) to make it the new first, Flush
 * returns the first entry and leaves the chain (the caller walks Next) and the list empty. Push returns "the previous first item in the list. If the list was previously empty, the return value is NULL"; Pop "a pointer
 * to the item removed from the list. If the list is empty, the return value is NULL"; Flush "a pointer to the items removed from the list. If the list is empty, the return value is NULL". A head that
 * InitializeSListHead was not called for stops, as before (the pages say the list "must be previously initialized"). An entry that is NULL or not 16-byte aligned stops (MEMORY_ALLOCATION_ALIGNMENT is 16 on x64: the
 * page names the constant and not the number; the SDK's value, UNOFFICIAL: "will behave unpredictably"). QueryDepthSList is not imported by a module of the chain and has no row. */
static uint64_t ss_slist_heads[SS_SLIST_MAX];
static uint64_t ss_slist_first[SS_SLIST_MAX];
static uint32_t ss_slist_depth[SS_SLIST_MAX];
static uint32_t ss_slist_n;
static uint32_t ss_slist_lock;

static int ss_slist_find(uint64_t a)
{
    uint32_t i;

    for (i = 0; i < ss_slist_n; i++)
        if (ss_slist_heads[i] == a) return (int)i;
    return -1;
}

void ss_imp_InitializeSListHead(void)
{
    uint64_t a = R[1];
    int k;

    SS_SYS_HOST("InitializeSListHead");
    if (a == 0) STOP("InitializeSListHead(NULL) is not defined\n");
    ss_spin_lock(&ss_slist_lock);
    k = ss_slist_find(a);
    if (k >= 0) {
        ss_slist_first[k] = 0;                 /* re-initialising a head empties it ("initializes the head of a singly linked list") */
        ss_slist_depth[k] = 0;
        ss_spin_unlock(&ss_slist_lock);
        return;
    }
    if (ss_slist_n >= SS_SLIST_MAX) {
        ss_spin_unlock(&ss_slist_lock);
        STOP("more than %u list heads\n", SS_SLIST_MAX);
    }
    ss_slist_heads[ss_slist_n] = a;
    ss_slist_first[ss_slist_n] = 0;
    ss_slist_depth[ss_slist_n] = 0;
    ss_slist_n++;
    ss_spin_unlock(&ss_slist_lock);
}

void ss_imp_InterlockedFlushSList(void)
{
    uint64_t a = R[1], res;
    int k;

    SS_SYS_HOST("InterlockedFlushSList");
    ss_spin_lock(&ss_slist_lock);
    k = ss_slist_find(a);
    if (k < 0) {
        ss_spin_unlock(&ss_slist_lock);
        STOP("InterlockedFlushSList on %#llx, which InitializeSListHead was not called for, is not defined\n", (unsigned long long)a);
    }
    res = ss_slist_first[k];
    ss_slist_first[k] = 0;
    ss_slist_depth[k] = 0;
    ss_spin_unlock(&ss_slist_lock);
    R[0] = res;
}

void ss_imp_InterlockedPushEntrySList(void)
{
    uint64_t a = R[1], e = R[2], prev;
    int k;

    SS_SYS_HOST("InterlockedPushEntrySList");
    if (e == 0 || (e & 15u)) STOP("InterlockedPushEntrySList of an entry %#llx that is NULL or not aligned on 16 bytes: the page says it behaves unpredictably\n", (unsigned long long)e);
    ss_spin_lock(&ss_slist_lock);
    k = ss_slist_find(a);
    if (k < 0) {
        ss_spin_unlock(&ss_slist_lock);
        STOP("InterlockedPushEntrySList on %#llx, which InitializeSListHead was not called for, is not defined\n", (unsigned long long)a);
    }
    prev = ss_slist_first[k];
    ss_st(e, 8, prev);
    ss_slist_first[k] = e;
    ss_slist_depth[k]++;
    ss_spin_unlock(&ss_slist_lock);
    R[0] = prev;
}

void ss_imp_InterlockedPopEntrySList(void)
{
    uint64_t a = R[1], e;
    int k;

    SS_SYS_HOST("InterlockedPopEntrySList");
    ss_spin_lock(&ss_slist_lock);
    k = ss_slist_find(a);
    if (k < 0) {
        ss_spin_unlock(&ss_slist_lock);
        STOP("InterlockedPopEntrySList on %#llx, which InitializeSListHead was not called for, is not defined\n", (unsigned long long)a);
    }
    e = ss_slist_first[k];
    if (e != 0) {
        ss_slist_first[k] = ss_ld(e, 8);
        ss_slist_depth[k]--;
    }
    ss_spin_unlock(&ss_slist_lock);
    R[0] = e;
}

/* Issue #3266: the return address of the call that takes a section, kept for an OS worker only (the boot-sched line names it); the scheduler does not use it. */
static uint64_t ss_cs_acq_pc(void)
{
    return ss_is_os_worker && ss_thread_call_pc ? ss_thread_call_pc() : 0;
}

/* EnterCriticalSection for the section at a; api names the caller in the wait and the stop (SleepConditionVariableCS re-acquires its section here). */
static void ss_cs_enter_at(uint64_t a, const char *api)
{
    unsigned me = ss_thread_current ? ss_thread_current() : 0u;
    uint32_t stripe = ss_cs_hash(a) & (SS_CS_STRIPES - 1u);
    int tried_coop_futex = 0;

    for (;;) {
        ss_cs_slot *s;
        uint32_t owner_os, seq;
        int direct;

        ss_spin_lock(&ss_cs_lock);
        s = ss_cs_find(a);
        if (!s) {
            ss_spin_unlock(&ss_cs_lock);
            STOP("EnterCriticalSection on a section %#llx that is not initialized (or was deleted)\n", (unsigned long long)a);
        }
        if (s->recursion == UINT32_MAX) {
            ss_spin_unlock(&ss_cs_lock);
            STOP("EnterCriticalSection recursion overflow\n");
        }
        if (s->recursion == 0 || s->owner == me) {
            if (s->recursion == 0) s->acq_pc = ss_cs_acq_pc();
            s->owner = me;
            s->owner_os = ss_is_os_worker ? 1u : 0u;
            s->recursion++;
            ss_spin_unlock(&ss_cs_lock);
            return;
        }
        owner_os = s->owner_os;
        /* Issue #3202: in a direct host entry no thread switch is possible, so the wait for an OS owner stays the synchronous one (ss_futex_wait32 blocks there) */
        direct = ss_direct_host_entry && ss_direct_host_entry();
        if (ss_is_os_worker || (owner_os && (!tried_coop_futex || direct) && ss_futex_wait32)) {
            __atomic_fetch_add(&ss_cs_waiters[stripe], 1u, __ATOMIC_SEQ_CST);
            seq = __atomic_load_n(&ss_cs_wake[stripe], __ATOMIC_ACQUIRE);
            ss_spin_unlock(&ss_cs_lock);
            if (ss_futex_wait32) {
                if (ss_thread_os_wait_begin) ss_thread_os_wait_begin(SS_OS_WAIT_CS, a, NULL);
                (void)ss_futex_wait32(&ss_cs_wake[stripe], seq, ss_is_os_worker ? INT64_C(2000000) : INT64_C(1000000));
                if (ss_thread_os_wait_end) ss_thread_os_wait_end();
            }
            __atomic_fetch_sub(&ss_cs_waiters[stripe], 1u, __ATOMIC_SEQ_CST);
            if (!ss_is_os_worker) tried_coop_futex = 1;
            continue;
        }
        ss_spin_unlock(&ss_cs_lock);
        if (!ss_thread_wait_cs) STOP("%s on a section %#llx that another thread owns, and no scheduler is linked\n", api, (unsigned long long)a);
        ss_thread_wait_cs(api, a);
        return; /* the section was taken for this thread by ss_sys_cs_try_take */
    }
}

void ss_imp_EnterCriticalSection(void)
{
    SS_SYS_HOST("EnterCriticalSection");
    ss_cs_enter_at(ss_cs_arg("EnterCriticalSection"), "EnterCriticalSection");
}

void ss_imp_TryEnterCriticalSection(void)
{
    SS_SYS_HOST("TryEnterCriticalSection");
    uint64_t a = ss_cs_arg("TryEnterCriticalSection");
    unsigned me = ss_thread_current ? ss_thread_current() : 0u;
    ss_cs_slot *s;

    ss_spin_lock(&ss_cs_lock);
    s = ss_cs_find(a);
    if (!s) {
        ss_spin_unlock(&ss_cs_lock);
        STOP("TryEnterCriticalSection on a section %#llx that is not initialized (or was deleted)\n", (unsigned long long)a);
    }
    if (s->recursion == UINT32_MAX) {
        ss_spin_unlock(&ss_cs_lock);
        STOP("TryEnterCriticalSection recursion overflow\n");
    }
    if (s->recursion > 0 && s->owner != me) {
        ss_spin_unlock(&ss_cs_lock);
        R[0] = 0;
        return;
    }
    if (s->recursion == 0) s->acq_pc = ss_cs_acq_pc();
    s->owner = me;
    s->owner_os = ss_is_os_worker ? 1u : 0u;
    s->recursion++;
    ss_spin_unlock(&ss_cs_lock);
    R[0] = 1;
}

/* Decision 0122: called by the scheduler for a thread that waits for the section at `addr`: when the section is free it is taken for `thread` and 1 is returned. */
int ss_sys_cs_try_take(uint64_t addr, unsigned thread)
{
    ss_cs_slot *s;
    int taken = 0;

    ss_spin_lock(&ss_cs_lock);
    s = ss_cs_find(addr);
    if (s && s->recursion == 0) {
        s->owner = thread;
        s->owner_os = 0u;
        s->acq_pc = 0;
        s->recursion = 1;
        taken = 1;
    }
    ss_spin_unlock(&ss_cs_lock);
    return taken;
}

/* Issue #2970: the index of the guest thread that holds the section at `addr`, or -1 when it is free or unknown. The scheduler gives the processor to a ready holder while a thread waits for it (ss_thread.c). */
int ss_sys_cs_owner(uint64_t addr)
{
    ss_cs_slot *s;
    int owner = -1;

    ss_spin_lock(&ss_cs_lock);
    s = ss_cs_find(addr);
    if (s && s->recursion > 0 && !s->owner_os) owner = (int)s->owner;
    ss_spin_unlock(&ss_cs_lock);
    return owner;
}

/* Issue #3194: the holder of the section at `addr` for the boot-sched diagnosis (ss_thread.c), read only: its guest thread index (-1 when the section is free or unknown), in
 * *os_held whether an OS worker holds it, and in *acq_pc the return address of the call that took it (Issue #3266, 0 unless an OS worker took it). Unlike ss_sys_cs_owner it reports an OS
 * worker's index too; the scheduler keeps using ss_sys_cs_owner. */
int ss_sys_cs_holder(uint64_t addr, int *os_held, uint64_t *acq_pc)
{
    ss_cs_slot *s;
    int owner = -1;

    *os_held = 0;
    *acq_pc = 0;
    ss_spin_lock(&ss_cs_lock);
    s = ss_cs_find(addr);
    if (s && s->recursion > 0) {
        owner = (int)s->owner;
        *os_held = s->owner_os != 0;
        *acq_pc = s->acq_pc;
    }
    ss_spin_unlock(&ss_cs_lock);
    return owner;
}

/* LeaveCriticalSection for the section at a (also the release of SleepConditionVariableCS): one level of ownership. */
static void ss_cs_leave_at(uint64_t a)
{
    unsigned me = ss_thread_current ? ss_thread_current() : 0u;
    ss_cs_slot *s;
    int released = 0;

    ss_spin_lock(&ss_cs_lock);
    s = ss_cs_find(a);
    if (!s) {
        ss_spin_unlock(&ss_cs_lock);
        STOP("LeaveCriticalSection on a section %#llx that is not initialized (or was deleted)\n", (unsigned long long)a);
    }
    if (s->recursion == 0) {
        ss_spin_unlock(&ss_cs_lock);
        STOP("LeaveCriticalSection on a section %#llx the thread does not own\n", (unsigned long long)a);
    }
    if (s->owner != me) {
        ss_spin_unlock(&ss_cs_lock);
        STOP("LeaveCriticalSection on a section %#llx that another thread owns (Learn: this may cause another thread to wait indefinitely)\n", (unsigned long long)a);
    }
    s->recursion--;
    if (s->recursion == 0) {
        s->owner_os = 0u;
        released = 1;
    }
    ss_spin_unlock(&ss_cs_lock);
    if (released) {
        uint32_t stripe = ss_cs_hash(a) & (SS_CS_STRIPES - 1u);
        if (__atomic_load_n(&ss_cs_waiters[stripe], __ATOMIC_SEQ_CST) > 0u) {
            __atomic_fetch_add(&ss_cs_wake[stripe], 1u, __ATOMIC_RELEASE);
            if (ss_futex_notify) (void)ss_futex_notify(&ss_cs_wake[stripe], UINT32_MAX);
        }
        if (ss_thread_wake_cs) ss_thread_wake_cs(a);
        else if (ss_thread_wake_check) ss_thread_wake_check();
    } /* decision 0122: a thread that waits for this section may take it now */
}

void ss_imp_LeaveCriticalSection(void)
{
    SS_SYS_HOST("LeaveCriticalSection");
    ss_cs_leave_at(ss_cs_arg("LeaveCriticalSection"));
}

void ss_imp_DeleteCriticalSection(void)
{
    SS_SYS_HOST("DeleteCriticalSection");
    uint64_t a = ss_cs_arg("DeleteCriticalSection");
    ss_cs_slot *s;

    ss_spin_lock(&ss_cs_lock);
    s = ss_cs_find(a);
    if (!s) {
        ss_spin_unlock(&ss_cs_lock);
        STOP("DeleteCriticalSection on a section %#llx that is not initialized (or was deleted)\n", (unsigned long long)a);
    }
    if (s->recursion != 0) {
        ss_spin_unlock(&ss_cs_lock);
        STOP("DeleteCriticalSection on a section %#llx that is still owned\n", (unsigned long long)a);
    }
    s->state = SS_CS_DELETED;
    ss_cs_live--;
    ss_spin_unlock(&ss_cs_lock);
}

/* ---- Slim reader/writer locks and condition variables (decision 0092, provisional) ----
 * MSDN (Slim Reader/Writer (SRW) Locks, InitializeSRWLock): the lock "must not be modified" by the process and is "logically
 * opaque", so the state is kept outside it, in a table keyed by the lock's address, and the guest's 8 bytes are never read.
 * The same holds for a CONDITION_VARIABLE. InitializeSRWLock and InitializeConditionVariable write zero to the 8 bytes
 * (the initial state, see below), and no other call writes them. A table entry exists only while the lock is held; an address with no entry is
 * an unlocked lock in its initial state ("An unlocked SRW lock with no waiting threads is in its initial state"). The page lets a
 * lock be initialized statically with SRWLOCK_INIT but gives no value for it, so treating the first use of an unknown address as
 * an unlocked lock is an assumption (a lock that the guest never initializes is one that SRWLOCK_INIT left zero; InitializeSRWLock
 * is answered below). The state of a held lock is exclusive
 * (shared == 0) or shared with `shared` acquisitions.
 * There is one thread, so a held lock is never released by anyone but the caller. Acquire stops the run where the page says the
 * call deadlocks (exclusive twice by one thread) or where nothing could ever release the lock (exclusive over shared, shared over
 * exclusive: "a thread that owns an SRW lock in shared mode cannot upgrade its ownership"). Shared over shared adds one holder (the
 * page says a recursive shared acquisition "should not" be done, and only that it can deadlock "when combined with exclusive
 * acquisition"; allowing it is an assumption). Release must match the mode of the acquisition; a Release of a lock that is not
 * held, or held in the other mode, stops the run (the page says only that the lock "must be released by the same thread that
 * acquired it"; the result is not given, and stopping follows LeaveCriticalSection above, an assumption). */
#define SS_SRW_SLOTS     (1u << 16)
#define SS_SRW_MAX_LIVE  (SS_SRW_SLOTS / 2)

typedef struct {
    uint64_t addr;
    uint32_t shared;   /* 0: held exclusively; n > 0: held in shared mode by n acquisitions. The entry is SS_CS_LIVE only while held */
    uint32_t state;
    uint32_t owner;    /* guest thread index of exclusive holder */
} ss_srw_slot;

static ss_srw_slot ss_srw_table[SS_SRW_SLOTS];
static uint32_t ss_srw_live;
static uint32_t ss_srw_lock;
static uint32_t ss_srw_wake[SS_CS_STRIPES];
static uint32_t ss_srw_waiters[SS_CS_STRIPES];

static ss_srw_slot *ss_srw_find(uint64_t addr)
{
    uint32_t i = ss_cs_hash(addr), n;

    for (n = 0; n < SS_SRW_SLOTS; n++, i = (i + 1) & (SS_SRW_SLOTS - 1)) {
        if (ss_srw_table[i].state == SS_CS_EMPTY) return NULL;
        if (ss_srw_table[i].state == SS_CS_LIVE && ss_srw_table[i].addr == addr) return &ss_srw_table[i];
    }
    return NULL;
}

static uint64_t ss_srw_arg(const char *api)
{
    if (R[1] == 0) STOP("%s(NULL) is not defined\n", api);
    return R[1];
}

/* Registers `a` (not held) as held: exclusively (shared 0) or with one shared acquisition (shared 1). */
static void ss_srw_take(uint64_t a, uint32_t shared, uint32_t owner)
{
    uint32_t i, n;

    if (ss_srw_live >= SS_SRW_MAX_LIVE) STOP("more than %u SRW locks held at once\n", SS_SRW_MAX_LIVE);
    i = ss_cs_hash(a);
    for (n = 0; n < SS_SRW_SLOTS; n++, i = (i + 1) & (SS_SRW_SLOTS - 1)) {
        if (ss_srw_table[i].state != SS_CS_LIVE) {
            ss_srw_table[i].addr = a;
            ss_srw_table[i].shared = shared;
            ss_srw_table[i].owner = owner;
            ss_srw_table[i].state = SS_CS_LIVE;
            ss_srw_live++;
            return;
        }
    }
    STOP("SRW lock table full\n");
}

static void ss_srw_release_entry(ss_srw_slot *s)
{
    uint32_t i = (uint32_t)(s - ss_srw_table);

    ss_srw_live--;
    if (ss_srw_table[(i + 1) & (SS_SRW_SLOTS - 1)].state != SS_CS_EMPTY) {
        s->state = SS_CS_DELETED;
        return;
    }
    s->state = SS_CS_EMPTY;
    for (i = (i - 1) & (SS_SRW_SLOTS - 1); ss_srw_table[i].state == SS_CS_DELETED; i = (i - 1) & (SS_SRW_SLOTS - 1))
        ss_srw_table[i].state = SS_CS_EMPTY;
}

static void ss_srw_notify(uint64_t a)
{
    uint32_t stripe = ss_cs_hash(a) & (SS_CS_STRIPES - 1u);
    if (__atomic_load_n(&ss_srw_waiters[stripe], __ATOMIC_SEQ_CST) > 0u) {
        __atomic_fetch_add(&ss_srw_wake[stripe], 1u, __ATOMIC_RELEASE);
        if (ss_futex_notify) (void)ss_futex_notify(&ss_srw_wake[stripe], UINT32_MAX);
    }
}

/* kernel32!AcquireSRWLockExclusive: VOID f(PSRWLOCK rcx). */
void ss_imp_AcquireSRWLockExclusive(void)
{
    SS_SYS_HOST("AcquireSRWLockExclusive");
    uint64_t a = ss_srw_arg("AcquireSRWLockExclusive");
    uint32_t me = ss_thread_current ? ss_thread_current() : 0u;
    uint32_t stripe = ss_cs_hash(a) & (SS_CS_STRIPES - 1u);

    for (;;) {
        ss_srw_slot *s;
        uint32_t seq;

        ss_spin_lock(&ss_srw_lock);
        s = ss_srw_find(a);
        if (!s) {
            ss_srw_take(a, 0, me);
            ss_spin_unlock(&ss_srw_lock);
            return;
        }
        if (s->shared == 0 && s->owner == me) {
            ss_spin_unlock(&ss_srw_lock);
            STOP("AcquireSRWLockExclusive on a lock %#llx that is already held exclusively: the page says exclusive mode cannot be acquired recursively (deadlock), and no other thread can release it\n", (unsigned long long)a);
        }
        if (!ss_futex_wait32 && s->shared > 0) {
            uint32_t sh = s->shared;
            ss_spin_unlock(&ss_srw_lock);
            STOP("AcquireSRWLockExclusive on a lock %#llx held in shared mode (%u acquisitions): a shared owner cannot upgrade to exclusive, and no other thread can release it\n", (unsigned long long)a, sh);
        }
        if (s->shared > 0 && ss_thread_count && ss_thread_count() < 2u) {
            uint32_t sh = s->shared;
            ss_spin_unlock(&ss_srw_lock);
            STOP("AcquireSRWLockExclusive on a lock %#llx held in shared mode (%u acquisitions): a shared owner cannot upgrade to exclusive, and no other thread can release it\n", (unsigned long long)a, sh);
        }
        __atomic_fetch_add(&ss_srw_waiters[stripe], 1u, __ATOMIC_SEQ_CST);
        seq = __atomic_load_n(&ss_srw_wake[stripe], __ATOMIC_ACQUIRE);
        ss_spin_unlock(&ss_srw_lock);
        if (ss_futex_wait32) {
            if (ss_thread_os_wait_begin) ss_thread_os_wait_begin(SS_OS_WAIT_SRW, a, NULL);
            (void)ss_futex_wait32(&ss_srw_wake[stripe], seq, INT64_C(2000000));
            if (ss_thread_os_wait_end) ss_thread_os_wait_end();
        } else if (ss_thread_sleep) ss_thread_sleep("AcquireSRWLockExclusive", 1u);
        __atomic_fetch_sub(&ss_srw_waiters[stripe], 1u, __ATOMIC_SEQ_CST);
    }
}

/* kernel32!TryAcquireSRWLockExclusive: BOOLEAN f(PSRWLOCK rcx). MSDN: nonzero when the lock is acquired in exclusive mode, zero when it is
 * already held (in either mode, by this thread or another). It never waits and never stops the run for a lock that is held. */
void ss_imp_TryAcquireSRWLockExclusive(void)
{
    SS_SYS_HOST("TryAcquireSRWLockExclusive");
    uint64_t a = ss_srw_arg("TryAcquireSRWLockExclusive");
    uint32_t me = ss_thread_current ? ss_thread_current() : 0u;

    ss_spin_lock(&ss_srw_lock);
    if (ss_srw_find(a)) {
        ss_spin_unlock(&ss_srw_lock);
        R[0] = 0;
        return;
    }
    ss_srw_take(a, 0, me);
    ss_spin_unlock(&ss_srw_lock);
    R[0] = 1;
}

/* kernel32!AcquireSRWLockShared: VOID f(PSRWLOCK rcx). */
void ss_imp_AcquireSRWLockShared(void)
{
    SS_SYS_HOST("AcquireSRWLockShared");
    uint64_t a = ss_srw_arg("AcquireSRWLockShared");
    uint32_t me = ss_thread_current ? ss_thread_current() : 0u;
    uint32_t stripe = ss_cs_hash(a) & (SS_CS_STRIPES - 1u);

    for (;;) {
        ss_srw_slot *s;
        uint32_t seq;

        ss_spin_lock(&ss_srw_lock);
        s = ss_srw_find(a);
        if (!s) {
            ss_srw_take(a, 1, me);
            ss_spin_unlock(&ss_srw_lock);
            return;
        }
        if (s->shared > 0) {
            if (s->shared == UINT32_MAX) {
                ss_spin_unlock(&ss_srw_lock);
                STOP("AcquireSRWLockShared shared count overflow on a lock %#llx\n", (unsigned long long)a);
            }
            s->shared++;
            ss_spin_unlock(&ss_srw_lock);
            return;
        }
        if (s->owner == me) {
            ss_spin_unlock(&ss_srw_lock);
            STOP("AcquireSRWLockShared on a lock %#llx held exclusively: no other thread can access it until the writer releases it, and no other thread can release it\n", (unsigned long long)a);
        }
        __atomic_fetch_add(&ss_srw_waiters[stripe], 1u, __ATOMIC_SEQ_CST);
        seq = __atomic_load_n(&ss_srw_wake[stripe], __ATOMIC_ACQUIRE);
        ss_spin_unlock(&ss_srw_lock);
        if (ss_futex_wait32) {
            if (ss_thread_os_wait_begin) ss_thread_os_wait_begin(SS_OS_WAIT_SRW, a, NULL);
            (void)ss_futex_wait32(&ss_srw_wake[stripe], seq, INT64_C(2000000));
            if (ss_thread_os_wait_end) ss_thread_os_wait_end();
        } else if (ss_thread_sleep) ss_thread_sleep("AcquireSRWLockShared", 1u);
        __atomic_fetch_sub(&ss_srw_waiters[stripe], 1u, __ATOMIC_SEQ_CST);
    }
}

/* kernel32!ReleaseSRWLockExclusive: VOID f(PSRWLOCK rcx). */
void ss_imp_ReleaseSRWLockExclusive(void)
{
    SS_SYS_HOST("ReleaseSRWLockExclusive");
    uint64_t a = ss_srw_arg("ReleaseSRWLockExclusive");
    ss_srw_slot *s;

    ss_spin_lock(&ss_srw_lock);
    s = ss_srw_find(a);
    if (!s) {
        ss_spin_unlock(&ss_srw_lock);
        STOP("ReleaseSRWLockExclusive on a lock %#llx that is not held (never acquired, or already released): the page does not give the result\n", (unsigned long long)a);
    }
    if (s->shared != 0) {
        uint32_t sh = s->shared;
        ss_spin_unlock(&ss_srw_lock);
        STOP("ReleaseSRWLockExclusive on a lock %#llx held in shared mode (%u acquisitions): the mode does not match, the page does not give the result\n", (unsigned long long)a, sh);
    }
    ss_srw_release_entry(s);
    ss_spin_unlock(&ss_srw_lock);
    ss_srw_notify(a);
}

/* kernel32!ReleaseSRWLockShared: VOID f(PSRWLOCK rcx). */
void ss_imp_ReleaseSRWLockShared(void)
{
    SS_SYS_HOST("ReleaseSRWLockShared");
    uint64_t a = ss_srw_arg("ReleaseSRWLockShared");
    ss_srw_slot *s;
    int freed = 0;

    ss_spin_lock(&ss_srw_lock);
    s = ss_srw_find(a);
    if (!s) {
        ss_spin_unlock(&ss_srw_lock);
        STOP("ReleaseSRWLockShared on a lock %#llx that is not held (never acquired, or already released): the page does not give the result\n", (unsigned long long)a);
    }
    if (s->shared == 0) {
        ss_spin_unlock(&ss_srw_lock);
        STOP("ReleaseSRWLockShared on a lock %#llx held exclusively: the mode does not match, the page does not give the result\n", (unsigned long long)a);
    }
    if (--s->shared == 0) {
        ss_srw_release_entry(s);
        freed = 1;
    }
    ss_spin_unlock(&ss_srw_lock);
    if (freed) ss_srw_notify(a);
}

/* kernel32!InitializeSRWLock: VOID f(PSRWLOCK rcx). MSDN: the lock is initialized to the unlocked state, the state of SRWLOCK_INIT. An unlocked lock has no
 * table entry, so the table is not changed; the guest's 8 bytes are set to zero (the value of SRWLOCK_INIT). A held lock is not initialized by the page
 * (the result is not given), so the run stops. */
void ss_imp_InitializeSRWLock(void)
{
    SS_SYS_HOST("InitializeSRWLock");
    uint64_t a = ss_srw_arg("InitializeSRWLock");
    int held;

    ss_spin_lock(&ss_srw_lock);
    held = ss_srw_find(a) != NULL;
    ss_spin_unlock(&ss_srw_lock);
    if (held) STOP("InitializeSRWLock on a lock %#llx that is held: the page does not give the result\n", (unsigned long long)a);
    ss_st(a, 8, 0);
}

/* kernel32!InitializeConditionVariable: VOID f(PCONDITION_VARIABLE rcx). MSDN: the variable is initialized to the state of CONDITION_VARIABLE_INIT (zero). Its state
 * is kept outside the variable (see above), so only the guest's 8 bytes are set. */
void ss_imp_InitializeConditionVariable(void)
{
    SS_SYS_HOST("InitializeConditionVariable");
    if (R[1] == 0) STOP("InitializeConditionVariable(NULL) is not defined\n");
    ss_st(R[1], 8, 0);
}

/* ---- condition variables (kernel32!SleepConditionVariableCS, WakeConditionVariable, WakeAllConditionVariable) ----
 * MSDN (Condition Variables): a thread that sleeps on the variable releases its critical section, waits until another thread calls
 * WakeConditionVariable (one waiter) or WakeAllConditionVariable (every waiter) or until the time-out, and then acquires the section again.
 * The variable's 8 bytes are never read or written (its state is kept outside it, as for the SRW locks above). A wake with no waiter is
 * lost (the page names no other case). Each waiter is a record in the list ss_cv_head, appended while its caller still holds the section, so
 * a wake after the release is not lost. A wake sets the flag of the first (WakeConditionVariable) or of every (WakeAllConditionVariable) waiter
 * of its variable that is not decided yet, in the order in which the waiters began to wait. An OS worker sleeps on the flag of its own record as
 * a futex word; a cooperative thread is parked by the scheduler (ss_thread.c: ss_thread_wait_cv) until the flag is set or the time-out.
 * The flag has three values, all set under ss_cv_lock: 0 waiting, 1 woken by a wake that named the waiter, 2 timed out. A time-out is decided
 * under the lock (ss_cv_waiter_ready for a cooperative thread, ss_cv_os_wait for an OS worker), and a waiter whose time-out has passed is not
 * named by a wake: a wake is never taken for a waiter that already timed out. A cooperative waiter's deadline is on the virtual clock (the
 * same clock as the scheduler's); an OS worker measures its time-out on the sampled clock and waits on the futex for the time left (ss_cv_os_wait). */
#define SS_CV_SLICE_NS INT64_C(2000000)
#define SS_CV_WAITING 0u
#define SS_CV_WOKEN 1u
#define SS_CV_TIMED_OUT 2u

typedef struct ss_cv_waiter {
    uint64_t addr;              /* the variable waited on */
    uint32_t woken;             /* SS_CV_WAITING, SS_CV_WOKEN or SS_CV_TIMED_OUT (see above); the futex word of an OS worker */
    int os;                     /* 1: an OS worker (sleeps in ss_cv_os_wait), 0: a cooperative thread (parked by the scheduler) */
    int has_deadline;           /* a cooperative thread with a finite time-out */
    uint64_t deadline;          /* the virtual clock tick at which the time-out ends the wait (has_deadline) */
    struct ss_cv_waiter *next;
} ss_cv_waiter;

static uint32_t ss_cv_lock;
static ss_cv_waiter *ss_cv_head, *ss_cv_tail;

/* The scheduler can wake a waiter of the variable: more than one guest thread exists and ss_thread.c is linked. */
static int ss_cv_multi(void)
{
    return ss_thread_wait_cv && ss_thread_count && ss_thread_count() > 1u;
}

static void ss_cv_enqueue(ss_cv_waiter *w)
{
    w->next = NULL;
    ss_spin_lock(&ss_cv_lock);
    if (ss_cv_tail) ss_cv_tail->next = w;
    else ss_cv_head = w;
    ss_cv_tail = w;
    ss_spin_unlock(&ss_cv_lock);
}

/* Takes w off the list and returns 1 when a wake named it (its flag is SS_CV_WOKEN); a waiter that no wake named returns 0 (a time-out). The list lock
 * is taken here, so the flag is read after the last wake that could name the waiter. */
static int ss_cv_dequeue(ss_cv_waiter *w)
{
    ss_cv_waiter *prev = NULL, *x;
    int woke;

    ss_spin_lock(&ss_cv_lock);
    for (x = ss_cv_head; x && x != w; x = x->next) prev = x;
    if (x) {
        if (prev) prev->next = w->next;
        else ss_cv_head = w->next;
        if (ss_cv_tail == w) ss_cv_tail = prev;
    }
    woke = w->woken == SS_CV_WOKEN;
    ss_spin_unlock(&ss_cv_lock);
    return woke;
}

/* The scheduler's test of a parked cooperative waiter (ss_thread.c, try_wake W_CV) at virtual clock now: true when a wake named the waiter or its
 * time-out has passed. The time-out is decided here, under the list lock (SS_CV_TIMED_OUT), so a wake that comes later does not name the waiter. */
int ss_cv_waiter_ready(void *rec, uint64_t now)
{
    ss_cv_waiter *w = rec;
    int ready;

    ss_spin_lock(&ss_cv_lock);
    if (w->woken == SS_CV_WAITING && w->has_deadline && now >= w->deadline) w->woken = SS_CV_TIMED_OUT;
    ready = w->woken != SS_CV_WAITING;
    ss_spin_unlock(&ss_cv_lock);
    return ready;
}

/* An OS worker sleeps on the flag of its record while the flag is clear. A finite time-out ends at an absolute deadline on the sampled clock (the
 * clock of a wall-paced OS worker, ss_sys_clock_sample_ticks); each futex wait covers only the time left, so a return that is not the time-out
 * (a spurious return) does not restart the full ms. A futex time-out ends the wait as well. The time-out is decided under the list lock (the flag
 * becomes SS_CV_TIMED_OUT unless a wake named the waiter first), so from then on no wake names it. */
static void ss_cv_os_wait(ss_cv_waiter *w, uint32_t ms)
{
    uint64_t end = ss_sys_clock_sample_ticks() + (uint64_t)ms * SS_TICKS_PER_MS;

    for (;;) {
        int64_t slice = SS_CV_SLICE_NS;
        uint64_t now;
        int r;

        if (__atomic_load_n(&w->woken, __ATOMIC_ACQUIRE) != SS_CV_WAITING) return;
        if (ms != SS_INFINITE) {
            now = ss_sys_clock_sample_ticks();
            if (now >= end) break;
            slice = (int64_t)(end - now) * 100;     /* a tick is 100 ns (SS_TICKS_PER_MS) */
        }
        if (ss_thread_os_wait_begin) ss_thread_os_wait_begin(SS_OS_WAIT_CV, w->addr, NULL);
        r = ss_futex_wait32(&w->woken, 0u, slice);
        if (ss_thread_os_wait_end) ss_thread_os_wait_end();
        if (r == 2 && ms != SS_INFINITE) break;
    }
    ss_spin_lock(&ss_cv_lock);
    if (w->woken == SS_CV_WAITING) w->woken = SS_CV_TIMED_OUT;
    ss_spin_unlock(&ss_cv_lock);
}

/* kernel32!WakeConditionVariable (all 0: the waiter that waited longest), WakeAllConditionVariable (all 1): VOID f(PCONDITION_VARIABLE rcx).
 * A waiter whose time-out has passed on the virtual clock is skipped: its time-out is decided by the scheduler (ss_cv_waiter_ready) and the wake
 * goes to the next waiter of the variable. */
static void ss_cv_wake(const char *api, int all)
{
    uint64_t cv = R[1];
    ss_cv_waiter *w;
    uint64_t now = ss_sys_clock_ticks();

    if (cv == 0) STOP("%s(NULL) is not defined\n", api);
    ss_spin_lock(&ss_cv_lock);
    for (w = ss_cv_head; w; w = w->next) {
        if (w->addr != cv || __atomic_load_n(&w->woken, __ATOMIC_ACQUIRE) != SS_CV_WAITING) continue;
        if (w->has_deadline && now >= w->deadline) continue;
        __atomic_store_n(&w->woken, SS_CV_WOKEN, __ATOMIC_RELEASE);
        if (w->os && ss_futex_notify) (void)ss_futex_notify(&w->woken, 1u);
        if (!all) break;
    }
    ss_spin_unlock(&ss_cv_lock);
    if (ss_thread_wake_check) ss_thread_wake_check();
}

void ss_imp_WakeConditionVariable(void) { SS_SYS_HOST("WakeConditionVariable"); ss_cv_wake("WakeConditionVariable", 0); }
void ss_imp_WakeAllConditionVariable(void) { SS_SYS_HOST("WakeAllConditionVariable"); ss_cv_wake("WakeAllConditionVariable", 1); }

/* kernel32!SleepConditionVariableSRW: BOOL f(PCONDITION_VARIABLE rcx, PSRWLOCK rdx, DWORD dwMilliseconds r8d, ULONG Flags r9d).
 * Every call stops the run (decision 0092). MSDN: "If the lock is unlocked when this function is called, the function behavior is
 * undefined" (that case is named in the message). INFINITE: "the function's time-out interval never elapses", and the thread "can
 * be woken using the WakeConditionVariable or WakeAllConditionVariable function", which no other thread can call. A finite value
 * and 0 would return FALSE with ERROR_TIMEOUT: that needs the virtual clock to move (decision 0050 C adds no such entry point),
 * the value of ERROR_TIMEOUT (not on the page) and a decision on whether the lock is held again on a time-out (the page says it is
 * re-acquired "after the thread is woken", not after a time-out). The Flags value is printed as it came, not interpreted. */
void ss_imp_SleepConditionVariableSRW(void)
{
    uint64_t cv = R[1], lock = R[2];
    uint32_t ms = (uint32_t)R[8], flags = (uint32_t)R[9];
    ss_srw_slot *s;
    const char *why;

    SS_SYS_HOST("SleepConditionVariableSRW");
    s = lock ? ss_srw_find(lock) : NULL;
    if (!s)
        STOP("SleepConditionVariableSRW(ConditionVariable %#llx, SRWLock %#llx, dwMilliseconds %u, Flags %u): the lock is not held (never acquired, or released); the page says the behavior is undefined\n",
             (unsigned long long)cv, (unsigned long long)lock, ms, flags);
    if (ms == SS_INFINITE)
        why = "INFINITE never times out and no other thread can call WakeConditionVariable or WakeAllConditionVariable, so it would never return";
    else if (ms == 0)
        why = "dwMilliseconds 0 returns at once with FALSE and ERROR_TIMEOUT; the ERROR_TIMEOUT value is not on the page and whether the lock is held again on a time-out is not given";
    else
        why = "a finite time-out needs the virtual clock to move (decision 0050 C adds no such entry point), the ERROR_TIMEOUT value (not on the page) and whether the lock is held again on a time-out (not given)";
    STOP("SleepConditionVariableSRW(ConditionVariable %#llx, SRWLock %#llx, dwMilliseconds %u, Flags %u): the lock is held %s; %s\n",
         (unsigned long long)cv, (unsigned long long)lock, ms, flags,
         s->shared == 0 ? "exclusively" : "in shared mode", why);
}

/* kernel32!SleepConditionVariableCS: BOOL f(PCONDITION_VARIABLE rcx, PCRITICAL_SECTION rdx, DWORD dwMilliseconds r8d). MSDN: the section is released (one level,
 * as LeaveCriticalSection does), the thread waits until WakeConditionVariable, WakeAllConditionVariable or the time-out, and the section is acquired again
 * (one level, as EnterCriticalSection does). TRUE when woken; FALSE with ERROR_TIMEOUT (1460, System Error Codes) on the time-out. A 0 time-out releases the
 * section, ends the wait at once, and acquires the section again, as any other time-out does: another OS worker or cooperative thread may take the section
 * in between (a spin on `while (!flag) SleepConditionVariableCS(cv, cs, 0)` needs that). A finite time-out that no wake can end (one guest thread, or an
 * OS worker of a build with no futex) advances the clock as Sleep does. INFINITE with no possible wake stops the run (it would never return). The section
 * must be held by the caller; the page does not give the result otherwise, so the run stops. */
void ss_imp_SleepConditionVariableCS(void)
{
    uint64_t cv = R[1], cs = R[2];
    uint32_t ms = (uint32_t)R[8];
    uint32_t me = ss_thread_current ? ss_thread_current() : 0u;
    ss_cs_slot *s;
    ss_cv_waiter w;
    int held, woke;

    SS_SYS_HOST("SleepConditionVariableCS");
    if (cv == 0 || cs == 0) STOP("SleepConditionVariableCS(%#llx, %#llx) is not defined for a NULL argument\n", (unsigned long long)cv, (unsigned long long)cs);
    ss_spin_lock(&ss_cs_lock);
    s = ss_cs_find(cs);
    held = s != NULL && s->recursion > 0 && s->owner == me;
    ss_spin_unlock(&ss_cs_lock);
    if (!held) STOP("SleepConditionVariableCS(%#llx, %#llx, %u): the critical section is not held by the caller; the page does not give the result\n", (unsigned long long)cv, (unsigned long long)cs, ms);
    if (ms == SS_INFINITE && !ss_is_os_worker && !ss_cv_multi())
        STOP("SleepConditionVariableCS(%#llx, %#llx, INFINITE): no other thread can call WakeConditionVariable or WakeAllConditionVariable, so it would never return\n", (unsigned long long)cv, (unsigned long long)cs);
    if (ms == SS_INFINITE && ss_is_os_worker && !ss_futex_wait32)
        STOP("SleepConditionVariableCS(%#llx, %#llx, INFINITE): this build has no futex wait, so it would never return\n", (unsigned long long)cv, (unsigned long long)cs);
    if (ss_is_os_worker ? !ss_futex_wait32 : !ss_cv_multi()) {
        ss_cs_leave_at(cs);
        __atomic_fetch_add(&ss_clock_elapsed, (uint64_t)ms * SS_TICKS_PER_MS, __ATOMIC_ACQ_REL);
        ss_cs_enter_at(cs, "SleepConditionVariableCS");
        ss_set_last_error(SS_ERROR_TIMEOUT);
        R[0] = 0;
        return;
    }
    w.addr = cv;
    w.woken = SS_CV_WAITING;
    w.os = ss_is_os_worker ? 1 : 0;
    w.has_deadline = !ss_is_os_worker && ms != SS_INFINITE;
    w.deadline = ss_sys_clock_ticks() + (uint64_t)ms * SS_TICKS_PER_MS;
    ss_cv_enqueue(&w);
    ss_cs_leave_at(cs);
    if (ss_is_os_worker) ss_cv_os_wait(&w, ms);
    else ss_thread_wait_cv("SleepConditionVariableCS", cv, ms, &w);
    woke = ss_cv_dequeue(&w);
    ss_cs_enter_at(cs, "SleepConditionVariableCS");
    if (woke) {
        R[0] = 1;
        return;
    }
    ss_set_last_error(SS_ERROR_TIMEOUT);
    R[0] = 0;
}

/* MSVC STL x64 ABI (__msvc_threads_core.hpp): _Type at 0, a 64-byte
 * critical-section union at 8, _Thread_id at 72, and _Count at 76.
 * These STL imports use the thread ID as the atomic ownership word; the
 * count is accessed only by its owner. The native SRW slot is not used by
 * these four exports. The opaque _Win_cv word at offset 8 is a generation
 * counter: capture it with the mutex still held so a broadcast just after
 * unlocking is not lost. Waiting yields to cooperative and OS workers.
 * The _Type flags are the xthreads.h values named by Issue #2894 (_Mtx_plain
 * 0x0, _Mtx_try 0x1, _Mtx_timed 0x2, _Mtx_recursive 0x100); the current
 * microsoft/STL header writes 0x01, 0x02 and 0x04 for the first three. std::mutex
 * stores _Mtx_try because _Mutex_base ORs it in, and std::recursive_mutex stores
 * _Mtx_recursive | _Mtx_try = 0x101. Only the recursive bit is read here, so the
 * low values do not change the lock. */
enum {
    SS_MTX_OWNER = 72, SS_MTX_COUNT = 76, SS_CND_GENERATION = 8,
    SS_MTX_PLAIN = 0x0, SS_MTX_TRY = 0x1, SS_MTX_TIMED = 0x2, SS_MTX_RECURSIVE = 0x100,
    SS_THRD_SUCCESS = 0, SS_THRD_BUSY = 3,
};

static void ss_msvc_sync_stop(const char *api, const char *why)
{
    fprintf(stderr, "fle: %s: %s\n", api, why);
    ss_fatal_stop(api);
}

static uint32_t *ss_msvc_sync_word(uint64_t object, unsigned offset, const char *api)
{
    if (!object || (object & 7u)) ss_msvc_sync_stop(api, "invalid MSVC STL synchronization object");
    return (uint32_t *)ss_addr(object + offset, 4, 1);
}

static uint32_t ss_msvc_tid(void)
{
    return SS_EMULATED_TID + (ss_thread_current ? ss_thread_current() : 0u);
}

static void ss_msvc_sync_wait(const char *api)
{
    if (!ss_thread_sleep || !ss_thread_count || ss_thread_count() < 2u)
        ss_msvc_sync_stop(api, "no other guest thread can complete the wait");
    ss_thread_sleep(api, 1u);
}

static unsigned ss_msvc_mtx_lock(uint64_t mutex, uint32_t tid, const char *api)
{
    uint32_t *owner = ss_msvc_sync_word(mutex, SS_MTX_OWNER, api);
    uint32_t count = 0;

    for (;;) {
        uint32_t expected = UINT32_MAX;
        if (__atomic_compare_exchange_n(owner, &expected, tid, 0, __ATOMIC_ACQUIRE, __ATOMIC_RELAXED)) break;
        if (expected == tid) {
            uint32_t type = (uint32_t)ss_ld(mutex, 4);
            if (!(type & SS_MTX_RECURSIVE)) return SS_THRD_BUSY;
            count = (uint32_t)ss_ld(mutex + SS_MTX_COUNT, 4);
            if (count == INT32_MAX) ss_msvc_sync_stop(api, "MSVC STL mutex count overflow");
            break;
        }
        ss_msvc_sync_wait(api);
    }
    ss_st(mutex + SS_MTX_COUNT, 4, count + 1u);
    return SS_THRD_SUCCESS;
}

static void ss_msvc_mtx_unlock(uint64_t mutex, uint32_t tid, const char *api)
{
    uint32_t *owner = ss_msvc_sync_word(mutex, SS_MTX_OWNER, api);
    uint32_t count;

    if (__atomic_load_n(owner, __ATOMIC_RELAXED) != tid) ss_msvc_sync_stop(api, "MSVC STL mutex is not owned by the caller");
    count = (uint32_t)ss_ld(mutex + SS_MTX_COUNT, 4);
    if (count == 0) ss_msvc_sync_stop(api, "MSVC STL mutex count is zero");
    ss_st(mutex + SS_MTX_COUNT, 4, --count);
    if (count == 0) __atomic_store_n(owner, UINT32_MAX, __ATOMIC_RELEASE);
}

void ss_imp__Mtx_lock(void)
{
    R[0] = ss_msvc_mtx_lock(R[1], ss_msvc_tid(), "_Mtx_lock");
}

void ss_imp__Mtx_unlock(void)
{
    ss_msvc_mtx_unlock(R[1], ss_msvc_tid(), "_Mtx_unlock");
    R[0] = SS_THRD_SUCCESS;
}

void ss_imp__Cnd_broadcast(void)
{
    uint32_t *generation = ss_msvc_sync_word(R[1], SS_CND_GENERATION, "_Cnd_broadcast");
    __atomic_fetch_add(generation, 1u, __ATOMIC_RELEASE);
    R[0] = SS_THRD_SUCCESS;
}

void ss_imp__Cnd_wait(void)
{
    const char *api = "_Cnd_wait";
    uint32_t *generation = ss_msvc_sync_word(R[1], SS_CND_GENERATION, api);
    uint32_t snapshot = __atomic_load_n(generation, __ATOMIC_ACQUIRE);
    uint64_t mutex = R[2];
    uint32_t tid = ss_msvc_tid();
    uint32_t *owner = ss_msvc_sync_word(mutex, SS_MTX_OWNER, api);

    if (__atomic_load_n(owner, __ATOMIC_RELAXED) != tid || ss_ld(mutex + SS_MTX_COUNT, 4) != 1u)
        ss_msvc_sync_stop(api, "condition wait requires a singly locked mutex owned by the caller");
    ss_msvc_mtx_unlock(mutex, tid, api);
    while (__atomic_load_n(generation, __ATOMIC_ACQUIRE) == snapshot) ss_msvc_sync_wait(api);
    R[0] = ss_msvc_mtx_lock(mutex, tid, api);
}

/* ---- GetSystemInfo ----
 * SYSTEM_INFO (MSDN: SYSTEM_INFO) on x64 is 48 bytes: wProcessorArchitecture at 0, wReserved 2,
 * dwPageSize 4, lpMinimumApplicationAddress 8, lpMaximumApplicationAddress 16, dwActiveProcessorMask
 * 24, dwNumberOfProcessors 32, dwProcessorType 36, dwAllocationGranularity 40, wProcessorLevel 44,
 * wProcessorRevision 46 (the offsets follow from the member types and natural alignment).
 * Values: architecture AMD64 (9, MSDN table); page size SS_PAGE_SIZE, the page VirtualAlloc uses
 * (MSDN: dwPageSize); one processor with mask 1, because the run is a single guest thread (a choice;
 * a host core count would make the output differ between machines); processor type 8664
 * (PROCESSOR_AMD_X8664, listed in MSDN, obsolete member); level and revision 0 as the CPUID answer
 * claims no model (decision 0009; MSDN: level is for display only). The MSDN pages read do not
 * give numbers for the allocation granularity or the application address range. Granularity
 * 65536 is a choice: the guest's own code rounds with 0xffff0000 at 0x407783, which is consistent
 * with it (not a confirmation). The range 0x10000 to 0x7FFFFFFEFFFF is the commonly cited Windows
 * x64 user range, from memory and not confirmed here. wProcessorRevision is 0. */
#define SS_SI_SIZE      48u
#define SS_ARCH_AMD64   9u
#define SS_PROC_AMD_X8664 8664u

void ss_imp_GetSystemInfo(void)
{
    uint64_t out = R[1];
    uint8_t si[SS_SI_SIZE];
    uint16_t arch = SS_ARCH_AMD64;
    uint32_t page = (uint32_t)SS_PAGE_SIZE, nproc = ss_sys_nproc(), ptype = SS_PROC_AMD_X8664;
    uint32_t gran = (uint32_t)SS_ALLOC_GRANULARITY;
    uint64_t lo = SS_MIN_APP_ADDR, hi = SS_MAX_APP_ADDR, mask = ss_sys_proc_mask();

    SS_SYS_HOST("GetSystemInfo");
    if (out == 0) STOP("GetSystemInfo(NULL) is not defined\n");
    memset(si, 0, sizeof si);
    memcpy(si + 0, &arch, 2);
    memcpy(si + 4, &page, 4);
    memcpy(si + 8, &lo, 8);
    memcpy(si + 16, &hi, 8);
    memcpy(si + 24, &mask, 8);
    memcpy(si + 32, &nproc, 4);
    memcpy(si + 36, &ptype, 4);
    memcpy(si + 40, &gran, 4);
    memcpy((void *)ss_addr(out, (unsigned)sizeof si, 1), si, sizeof si);
}

/* ---- VirtualAlloc, VirtualFree ----
 * (With SS_VMEM_ARENA, wasm, a reservation is a host block of the linear memory and the host protection calls are not made;
 * see "Arena" above and decision 0045. What follows describes the native build.)
 * A reservation is a host mapping made PROT_NONE and MAP_NORESERVE; a commit is mprotect on pages
 * inside a reservation; a decommit is madvise(DONTNEED) (so the next commit reads zero, MSDN:
 * VirtualAlloc, MEM_COMMIT) and PROT_NONE. A reservation is recorded as (base, size, one state byte
 * per page). The host page size must be SS_PAGE_SIZE (checked at first use). The base of a
 * reservation made without an address is aligned to SS_ALLOC_GRANULARITY. */
#define SS_MEM_COMMIT   0x00001000u
#define SS_MEM_RESERVE  0x00002000u
#define SS_MEM_DECOMMIT 0x00004000u
#define SS_MEM_RELEASE  0x00008000u
#define SS_MEM_TOP_DOWN 0x00100000u

#define SS_PAGE_NOACCESS          0x01u
#define SS_PAGE_READONLY          0x02u
#define SS_PAGE_READWRITE         0x04u
#define SS_PAGE_EXECUTE           0x10u
#define SS_PAGE_EXECUTE_READ      0x20u
#define SS_PAGE_EXECUTE_READWRITE 0x40u

#define SS_PG_RESERVED  0u
#define SS_PG_COMMITTED 1u

#define SS_MAX_REGIONS   65536u
#define SS_MAX_SIZE      (UINT64_C(1) << 46)

typedef struct {
    uint64_t base;
    uint64_t size;      /* bytes, a multiple of SS_PAGE_SIZE */
    uint8_t *pages;     /* size / SS_PAGE_SIZE state bytes: SS_PG_RESERVED (0), else the PAGE_* value of the committed page */
    uint32_t alloc_protect; /* flProtect of the call that reserved the region (decision 0024: VirtualQuery) */
} ss_region;

static ss_region *ss_regions;
static uint64_t ss_region_n, ss_region_cap;
static uint32_t ss_vm_lock;

uint64_t ss_sys_region_count(void) { return __atomic_load_n(&ss_region_n, __ATOMIC_ACQUIRE); }

static void ss_mem_init(void)
{
    static int done;

    if (done) return;
#ifndef SS_VMEM_ARENA
    if (sysconf(_SC_PAGESIZE) != (long)SS_PAGE_SIZE)
        STOP("host page size %ld is not %llu\n", sysconf(_SC_PAGESIZE), (unsigned long long)SS_PAGE_SIZE);
#endif
    done = 1;
}

#ifdef SS_VMEM_ARENA
/* ---- Arena (decision 0045): the host's mmap, mprotect and madvise are not used ----
 * The guest page is SS_PAGE_SIZE (4096) whatever the host page size is (emscripten reports 65536, and its mprotect
 * and madvise do nothing). A reservation is one block taken from the host heap when it is made, aligned to
 * SS_ALLOC_GRANULARITY, and given back to the host heap by ss_sys_host_release. Nothing is taken ahead of need: the
 * linear memory grows with the reservations. Page states and protections stay in the region tables below and are the
 * only record of them: the host does not enforce them, so an access to a reserved, decommitted, read-only or
 * PAGE_NOACCESS page does not fault (native: SIGSEGV). A page that becomes committed is zeroed here (a commit reads
 * zero, MSDN VirtualAlloc, MEM_COMMIT). The host heap places every block, so an address given by the guest is not
 * honoured: it fails like an address that is in use. */
typedef struct {
    uint64_t base;
    uint64_t size;
} ss_span;

static ss_span *ss_spans;
static uint64_t ss_span_n, ss_span_cap;
static uint32_t ss_span_lock;

/* Takes a block of `size` bytes (a multiple of the page size) from the host heap, aligned to SS_ALLOC_GRANULARITY, and
 * records it in ss_spans until ss_sys_host_release gives it back. The host heap picks the place of the block, so a fixed
 * address (`want`) is refused with 0 (the caller reports ERROR_INVALID_ADDRESS): honouring it needs a window of linear
 * memory at that address. Returns the base or 0. */
static uint64_t ss_host_claim(uint64_t want, uint64_t size)
{
    void *p = NULL;
    ss_span *n;

    if (want || size == 0 || (uint64_t)(size_t)size != size) return 0;
    if (posix_memalign(&p, (size_t)SS_ALLOC_GRANULARITY, (size_t)size) != 0) return 0;
    ss_spin_lock(&ss_span_lock);
    if (ss_span_n == ss_span_cap) {
        uint64_t cap = ss_span_cap ? ss_span_cap * 2 : 64;

        n = realloc(ss_spans, cap * sizeof *n);
        if (!n) {
            ss_spin_unlock(&ss_span_lock);
            free(p);
            return 0;
        }
        ss_spans = n;
        ss_span_cap = cap;
    }
    ss_spans[ss_span_n].base = (uint64_t)(uintptr_t)p;
    ss_spans[ss_span_n].size = size;
    ss_span_n++;
    ss_spin_unlock(&ss_span_lock);
    return (uint64_t)(uintptr_t)p;
}

uint64_t ss_sys_host_reserve(uint64_t want, uint64_t size)
{
    return ss_host_claim(want, size);
}

void ss_sys_host_release(uint64_t base)
{
    uint64_t i;

    ss_spin_lock(&ss_span_lock);
    for (i = 0; i < ss_span_n; i++) {
        if (ss_spans[i].base == base) {
            ss_spans[i] = ss_spans[--ss_span_n];
            free((void *)(uintptr_t)base);
            break;
        }
    }
    ss_spin_unlock(&ss_span_lock);
}
#endif

static uint64_t ss_down(uint64_t v, uint64_t a) { return v & ~(a - 1); }
static uint64_t ss_up(uint64_t v, uint64_t a) { return (v + a - 1) & ~(a - 1); }

static ss_region *ss_region_containing(uint64_t addr)
{
    uint64_t i;

    for (i = 0; i < ss_region_n; i++)
        if (addr >= ss_regions[i].base && addr - ss_regions[i].base < ss_regions[i].size) return &ss_regions[i];
    return NULL;
}

static int ss_region_overlaps(uint64_t base, uint64_t size)
{
    uint64_t i;

    for (i = 0; i < ss_region_n; i++)
        if (base < ss_regions[i].base + ss_regions[i].size && ss_regions[i].base < base + size) return 1;
    return 0;
}

/* Host protection for one flProtect value (MSDN: Memory Protection Constants). WRITECOPY and
 * EXECUTE_WRITECOPY are "not supported by VirtualAlloc"; the guard, no-cache and write-combine
 * modifiers are not modelled; anything else is not a protection constant. All stop the run. */
static int ss_host_prot(uint32_t p)
{
    switch (p) {
    case SS_PAGE_NOACCESS:          return PROT_NONE;
    case SS_PAGE_READONLY:          return PROT_READ;
    case SS_PAGE_READWRITE:         return PROT_READ | PROT_WRITE;
    case SS_PAGE_EXECUTE:           return PROT_EXEC;
    case SS_PAGE_EXECUTE_READ:      return PROT_READ | PROT_EXEC;
    case SS_PAGE_EXECUTE_READWRITE: return PROT_READ | PROT_WRITE | PROT_EXEC;
    default: STOP("VirtualAlloc flProtect %#x is not supported (not defined for VirtualAlloc or not modelled)\n", p);
    }
}

/* Maps `size` bytes PROT_NONE. With `want` it must land exactly there (free address space, else 0);
 * without, the base is SS_ALLOC_GRANULARITY aligned. `top` (MEM_TOP_DOWN) is not enforced in either build: the host picks
 * the place (decision 0052). Returns the base or 0. */
#ifdef SS_VMEM_ARENA
static uint64_t ss_map_reserve(uint64_t want, uint64_t size, int top)
{
    (void)top;
    return ss_host_claim(want, size);
}
#else
static uint64_t ss_map_reserve(uint64_t want, uint64_t size, int top)
{
    const int fl = MAP_PRIVATE | MAP_ANONYMOUS | MAP_NORESERVE;
    uint64_t span, a;
    void *p;

    (void)top;
    if (want) {
        p = mmap((void *)(uintptr_t)want, size, PROT_NONE, fl | MAP_FIXED_NOREPLACE, -1, 0);
        if (p == MAP_FAILED) return 0;
        if ((uint64_t)(uintptr_t)p != want) {
            munmap(p, size);
            return 0;
        }
        return want;
    }
    span = size + SS_ALLOC_GRANULARITY - SS_PAGE_SIZE;
    p = mmap(NULL, span, PROT_NONE, fl, -1, 0);
    if (p == MAP_FAILED) return 0;
    a = ss_up((uint64_t)(uintptr_t)p, SS_ALLOC_GRANULARITY);
    if (a > (uint64_t)(uintptr_t)p) munmap(p, a - (uint64_t)(uintptr_t)p);
    if ((uint64_t)(uintptr_t)p + span > a + size) munmap((void *)(uintptr_t)(a + size), (uint64_t)(uintptr_t)p + span - (a + size));
    return a;
}
#endif

/* Gives a reservation back to the host (the whole range of one region). */
static void ss_unreserve(uint64_t base, uint64_t size)
{
#ifdef SS_VMEM_ARENA
    (void)size;
    ss_sys_host_release(base);
#else
    munmap((void *)(uintptr_t)base, size);
#endif
}

static ss_region *ss_region_add(uint64_t base, uint64_t size)
{
    ss_region *r;
    uint8_t *pg = calloc(1, size / SS_PAGE_SIZE);

    if (!pg) return NULL;
    if (ss_region_n == ss_region_cap) {
        uint64_t cap = ss_region_cap ? ss_region_cap * 2 : 64;
        ss_region *n;

        if (cap > SS_MAX_REGIONS) STOP("more than %u VirtualAlloc regions\n", SS_MAX_REGIONS);
        n = realloc(ss_regions, cap * sizeof *n);
        if (!n) {
            free(pg);
            return NULL;
        }
        ss_regions = n;
        ss_region_cap = cap;
    }
    r = &ss_regions[ss_region_n++];
    r->base = base;
    r->size = size;
    r->pages = pg;
    return r;
}

/* The PAGE_* value of a host protection that ss_host_prot produced (the six values map one to one). */
static uint8_t ss_win_prot(int prot)
{
    switch (prot) {
    case PROT_NONE:                            return SS_PAGE_NOACCESS;
    case PROT_READ:                            return SS_PAGE_READONLY;
    case PROT_READ | PROT_WRITE:               return SS_PAGE_READWRITE;
    case PROT_EXEC:                            return SS_PAGE_EXECUTE;
    case PROT_READ | PROT_EXEC:                return SS_PAGE_EXECUTE_READ;
    default:                                   return SS_PAGE_EXECUTE_READWRITE;
    }
}

/* The host side of "these pages get this protection". Native: mprotect. Arena: nothing (the table is the record);
 * pages that were only reserved are zeroed, because a fresh commit reads zero (MSDN VirtualAlloc, MEM_COMMIT) and the
 * arena is not zero-filled when it is taken from the host heap. */
static void ss_host_protect(ss_region *r, uint64_t from, uint64_t to, int prot, const char *what)
{
#ifdef SS_VMEM_ARENA
    uint64_t pg = (from - r->base) / SS_PAGE_SIZE, pg_end = (to - r->base) / SS_PAGE_SIZE;

    (void)what;
    (void)prot;
    while (pg < pg_end) {
        if (r->pages[pg] == SS_PG_RESERVED) {
            uint64_t run0 = pg++;
            while (pg < pg_end && r->pages[pg] == SS_PG_RESERVED) pg++;
            memset((void *)(uintptr_t)(r->base + run0 * SS_PAGE_SIZE), 0, (size_t)((pg - run0) * SS_PAGE_SIZE));
        } else {
            pg++;
        }
    }
#else
    (void)r;
    if (mprotect((void *)(uintptr_t)from, to - from, prot) != 0) STOP("mprotect failed %s %#llx\n", what, (unsigned long long)from);
#endif
}

static void ss_commit(ss_region *r, uint64_t from, uint64_t to, int prot)
{
    uint64_t pg;

    ss_host_protect(r, from, to, prot, "on a reserved range");
    for (pg = (from - r->base) / SS_PAGE_SIZE; pg < (to - r->base) / SS_PAGE_SIZE; pg++) r->pages[pg] = ss_win_prot(prot);
}

/* Read and change access for ss_vmap.c (decision 0024). The table itself stays private to this file. */
int ss_sys_region_at(uint64_t addr, ss_sys_region_view *out)
{
    ss_region *r;

    ss_spin_lock(&ss_vm_lock);
    r = ss_region_containing(addr);
    if (!r) {
        ss_spin_unlock(&ss_vm_lock);
        return 0;
    }
    out->base = r->base;
    out->size = r->size;
    out->alloc_protect = r->alloc_protect;
    out->pages = r->pages;
    ss_spin_unlock(&ss_vm_lock);
    return 1;
}

/* Sets the protection of the pages [from, to) of one region (both page aligned, already checked by the caller to
 * lie inside one region and to be committed). win_prot is one of the six PAGE_* values VirtualAlloc accepts. */
void ss_sys_set_protection(uint64_t from, uint64_t to, uint32_t win_prot)
{
    int prot = ss_host_prot(win_prot);
    ss_region *r;
    uint64_t pg;

    ss_spin_lock(&ss_vm_lock);
    r = ss_region_containing(from);
    if (!r || to > r->base + r->size || to <= from) {
        ss_spin_unlock(&ss_vm_lock);
        STOP("ss_sys_set_protection range %#llx is not inside a region\n", (unsigned long long)from);
    }
    ss_host_protect(r, from, to, prot, "at");
    for (pg = (from - r->base) / SS_PAGE_SIZE; pg < (to - r->base) / SS_PAGE_SIZE; pg++) r->pages[pg] = ss_win_prot(prot);
    ss_spin_unlock(&ss_vm_lock);
}

/* kernel32!VirtualAlloc: LPVOID VirtualAlloc(LPVOID lpAddress, SIZE_T dwSize, DWORD flAllocationType,
 * DWORD flProtect). rcx, rdx, r8d, r9d. MSDN (VirtualAlloc, Parameters, Return value, Remarks):
 *  - flAllocationType: MEM_COMMIT (0x1000), MEM_RESERVE (0x2000), their combination, and with
 *    lpAddress NULL also MEM_TOP_DOWN (0x100000, "the highest possible address", decision 0052)
 *    added to one of those. The other values on the page (MEM_RESET, MEM_RESET_UNDO,
 *    MEM_LARGE_PAGES, MEM_PHYSICAL, MEM_WRITE_WATCH), MEM_TOP_DOWN with a non-NULL lpAddress,
 *    and a value with neither MEM_COMMIT nor MEM_RESERVE stop the run.
 *  - lpAddress NULL: the system chooses and dwSize is rounded up to the page size. Otherwise a
 *    reserve rounds the address down to the allocation granularity and a commit rounds it down to
 *    the page; the pages cover every byte of lpAddress..lpAddress+dwSize.
 *  - MEM_COMMIT without MEM_RESERVE at a non-NULL address fails with ERROR_INVALID_ADDRESS (487,
 *    named on the page) unless the whole range is reserved. Committing committed pages succeeds.
 *    Fresh pages read zero. The flProtect of the call is applied to the whole range, including
 *    pages that were already committed (the page does not say; assumption).
 *  - "VirtualAlloc cannot reserve a reserved page": a reserve (or reserve plus commit) over used
 *    address space returns NULL. The page does not name the code: 487 is set (assumption). Here
 *    "used" also covers host mappings that are not VirtualAlloc regions.
 *  - MEM_COMMIT alone with a NULL address is reserve plus commit in one step. The page says the
 *    system picks the region; that it also reserves is an inference (the guest depends on it:
 *    0x40769f, 0x40779b, 0x408847 pass rcx=0, r8=0x1000, r9=4).
 *  - dwSize 0 is not defined on the page and stops the run.
 *  - Out of memory returns NULL with ERROR_NOT_ENOUGH_MEMORY (8, assumption). The harness limits
 *    the address space (HARNESS_MAX_AS_BYTES), so a large reservation can fail this way. */
void ss_imp_VirtualAlloc(void)
{
    uint64_t addr = R[1], size = R[2];
    uint32_t type = (uint32_t)R[8], protect = (uint32_t)R[9];
    int prot, reserve, commit, top;
    uint64_t base, end;
    ss_region *r;

    SS_SYS_HOST("VirtualAlloc");
    top = (type & SS_MEM_TOP_DOWN) != 0;
    if ((type & ~(SS_MEM_COMMIT | SS_MEM_RESERVE | SS_MEM_TOP_DOWN)) != 0 || (type & (SS_MEM_COMMIT | SS_MEM_RESERVE)) == 0)
        STOP("VirtualAlloc flAllocationType %#x is not supported\n", type);
    if (top && addr != 0)
        STOP("VirtualAlloc flAllocationType %#x (MEM_TOP_DOWN) with lpAddress %#llx is not defined\n", type, (unsigned long long)addr);
    prot = ss_host_prot(protect);
    if (size == 0) STOP("VirtualAlloc with dwSize 0 is not defined\n");
    if (size > SS_MAX_SIZE || addr > UINT64_C(0x7FFFFFFFFFFF) || addr + size < addr)
        STOP("VirtualAlloc range %#llx + %#llx is not defined\n", (unsigned long long)addr, (unsigned long long)size);
    reserve = (type & SS_MEM_RESERVE) != 0;
    commit = (type & SS_MEM_COMMIT) != 0;

    ss_spin_lock(&ss_vm_lock);
    ss_mem_init();
    if (addr == 0) {
        size = ss_up(size, SS_PAGE_SIZE);
        base = ss_map_reserve(0, size, top);
        if (!base) goto no_memory;
        r = ss_region_add(base, size);
        if (!r) {
            ss_unreserve(base, size);
            goto no_memory;
        }
        r->alloc_protect = protect;
        if (commit) ss_commit(r, base, base + size, prot);
        ss_spin_unlock(&ss_vm_lock);
        R[0] = base;
        return;
    }

    if (reserve) {
        base = ss_down(addr, SS_ALLOC_GRANULARITY);
        end = ss_up(addr + size, SS_PAGE_SIZE);
        if (base < SS_MIN_APP_ADDR || ss_region_overlaps(base, end - base) || !ss_map_reserve(base, end - base, 0)) {
            ss_spin_unlock(&ss_vm_lock);
            ss_set_last_error(SS_ERROR_INVALID_ADDRESS);
            R[0] = 0;
            return;
        }
        r = ss_region_add(base, end - base);
        if (!r) {
            ss_unreserve(base, end - base);
            goto no_memory;
        }
        r->alloc_protect = protect;
        if (commit) ss_commit(r, base, end, prot);
        ss_spin_unlock(&ss_vm_lock);
        R[0] = base;
        return;
    }

    base = ss_down(addr, SS_PAGE_SIZE);
    end = ss_up(addr + size, SS_PAGE_SIZE);
    r = ss_region_containing(base);
    if (!r || end > r->base + r->size) {
        ss_spin_unlock(&ss_vm_lock);
        ss_set_last_error(SS_ERROR_INVALID_ADDRESS);
        R[0] = 0;
        return;
    }
    ss_commit(r, base, end, prot);
    ss_spin_unlock(&ss_vm_lock);
    R[0] = base;
    return;

no_memory:
    ss_spin_unlock(&ss_vm_lock);
    ss_set_last_error(SS_ERROR_NOT_ENOUGH_MEMORY);
    R[0] = 0;
}

/* kernel32!VirtualFree: BOOL VirtualFree(LPVOID lpAddress, SIZE_T dwSize, DWORD dwFreeType). rcx,
 * rdx, r8d. MSDN (VirtualFree):
 *  - dwFreeType must be MEM_DECOMMIT (0x4000) or MEM_RELEASE (0x8000), alone. MEM_RELEASE with the
 *    placeholder modifiers, and any other value, stop the run.
 *  - MEM_RELEASE: dwSize must be 0 and lpAddress the base VirtualAlloc returned for the region;
 *    "the function fails if either of these conditions is not met" (returns 0; the code is not
 *    named, 87 is set, assumption). The whole region is released, committed or not.
 *  - MEM_DECOMMIT: the pages holding any byte of lpAddress..lpAddress+dwSize are decommitted and
 *    become reserved; uncommitted pages do not fail. dwSize 0 with the region's base decommits the
 *    whole region. A range outside every region, or one that spans two regions, is not described
 *    and stops the run. The contents are dropped (a later commit reads zero). */
void ss_imp_VirtualFree(void)
{
    uint64_t addr = R[1], size = R[2];
    uint32_t type = (uint32_t)R[8];
    ss_region *r;
    uint64_t from, to, pg;

    SS_SYS_HOST("VirtualFree");
    ss_spin_lock(&ss_vm_lock);
    ss_mem_init();
    if (type == SS_MEM_RELEASE) {
        uint64_t i;

        r = NULL;
        for (i = 0; i < ss_region_n; i++)
            if (ss_regions[i].base == addr) r = &ss_regions[i];
        if (size != 0 || !r) {
            ss_spin_unlock(&ss_vm_lock);
            ss_set_last_error(SS_ERROR_INVALID_PARAMETER);
            R[0] = 0;
            return;
        }
#ifdef SS_VMEM_ARENA
        ss_unreserve(r->base, r->size);
#else
        if (munmap((void *)(uintptr_t)r->base, r->size) != 0) {
            ss_spin_unlock(&ss_vm_lock);
            STOP("munmap failed on region %#llx\n", (unsigned long long)r->base);
        }
#endif
        free(r->pages);
        *r = ss_regions[--ss_region_n];
        ss_spin_unlock(&ss_vm_lock);
        R[0] = 1;
        return;
    }
    if (type != SS_MEM_DECOMMIT) {
        ss_spin_unlock(&ss_vm_lock);
        STOP("VirtualFree dwFreeType %#x is not supported\n", type);
    }
    r = ss_region_containing(addr);
    if (!r) {
        ss_spin_unlock(&ss_vm_lock);
        STOP("VirtualFree(MEM_DECOMMIT) at %#llx is outside every VirtualAlloc region\n", (unsigned long long)addr);
    }
    if (size == 0) {
        if (addr != r->base) {
            ss_spin_unlock(&ss_vm_lock);
            STOP("VirtualFree(MEM_DECOMMIT) with dwSize 0 at %#llx is not a region base\n", (unsigned long long)addr);
        }
        from = r->base;
        to = r->base + r->size;
    } else {
        if (addr + size < addr) {
            ss_spin_unlock(&ss_vm_lock);
            STOP("VirtualFree range overflows\n");
        }
        from = ss_down(addr, SS_PAGE_SIZE);
        to = ss_up(addr + size, SS_PAGE_SIZE);
        if (to > r->base + r->size) {
            ss_spin_unlock(&ss_vm_lock);
            STOP("VirtualFree(MEM_DECOMMIT) spans two regions at %#llx\n", (unsigned long long)addr);
        }
    }
#ifndef SS_VMEM_ARENA
    if (madvise((void *)(uintptr_t)from, to - from, MADV_DONTNEED) != 0) {
        ss_spin_unlock(&ss_vm_lock);
        STOP("madvise failed at %#llx\n", (unsigned long long)from);
    }
    if (mprotect((void *)(uintptr_t)from, to - from, PROT_NONE) != 0) {
        ss_spin_unlock(&ss_vm_lock);
        STOP("mprotect failed at %#llx\n", (unsigned long long)from);
    }
#endif
    for (pg = (from - r->base) / SS_PAGE_SIZE; pg < (to - r->base) / SS_PAGE_SIZE; pg++) r->pages[pg] = SS_PG_RESERVED;
    ss_spin_unlock(&ss_vm_lock);
    R[0] = 1;
}

/* ---- Process heap ----
 * MSDN (GetProcessHeap, HeapAlloc, HeapFree). The process heap's handle is SS_PROCESS_HEAP; HeapCreate (decision 0102 W6) adds private
 * heaps with their own tokens, and any other handle stops the run. A block is a
 * host malloc/calloc block, as in LocalAlloc (ss_imports.c), so a block from either can be freed
 * by either; malloc returns 16-byte aligned blocks on x86-64, which is MEMORY_ALLOCATION_ALIGNMENT
 * on Win64 (MSDN: HeapAlloc, Remarks). */
#define SS_HEAP_NO_SERIALIZE        0x00000001u
#define SS_HEAP_GENERATE_EXCEPTIONS 0x00000004u
#define SS_HEAP_ZERO_MEMORY         0x00000008u
#define SS_HEAP_REALLOC_IN_PLACE_ONLY 0x00000010u

void ss_imp_GetProcessHeap(void)
{
    SS_SYS_HOST("GetProcessHeap");
    R[0] = SS_PROCESS_HEAP;
}

/* Private heaps (decision 0102 W6, provisional): HeapCreate hands out the tokens SS_PRIVATE_HEAP_BASE + k * SS_PRIVATE_HEAP_STEP (k from
 * 0, never reused), nothing is mapped there, and a block is a host malloc block like the process heap's. Created with flOptions 0 or
 * HEAP_NO_SERIALIZE / HEAP_GENERATE_EXCEPTIONS and dwMaximumSize 0 (growable) only; the rest stops by name. HeapDestroy is not answered. */
#define SS_PRIVATE_HEAP_BASE UINT64_C(0x7FF700010000)
#define SS_PRIVATE_HEAP_STEP UINT64_C(0x10000)
#define SS_PRIVATE_HEAP_MAX  64u
static uint32_t private_heap_options[SS_PRIVATE_HEAP_MAX];
static uint8_t private_heap_dead[SS_PRIVATE_HEAP_MAX];
static unsigned private_heap_count;
static uint32_t ss_heap_lock;

/* The index of the live private heap whose token is h, or -1. */
static int private_heap_index(uint64_t h)
{
    uint64_t k;
    if (h < SS_PRIVATE_HEAP_BASE || (h - SS_PRIVATE_HEAP_BASE) % SS_PRIVATE_HEAP_STEP != 0) return -1;
    k = (h - SS_PRIVATE_HEAP_BASE) / SS_PRIVATE_HEAP_STEP;
    if (k >= __atomic_load_n(&private_heap_count, __ATOMIC_ACQUIRE)) return -1;
    if (__atomic_load_n(&private_heap_dead[k], __ATOMIC_ACQUIRE)) return -1;
    return (int)k;
}

static void ss_heap_handle(const char *api, uint64_t h)
{
    if (h != SS_PROCESS_HEAP && private_heap_index(h) < 0)
        STOP("%s on heap handle %#llx (only GetProcessHeap's and HeapCreate's are known)\n", api, (unsigned long long)h);
}

/* HeapCreate(flOptions ecx, dwInitialSize rdx, dwMaximumSize r8) (MSDN: HeapCreate). Success returns a handle to a new private heap.
 * flOptions: HEAP_NO_SERIALIZE and HEAP_GENERATE_EXCEPTIONS are accepted (one thread; a failing allocation with the latter stops, as in
 * HeapAlloc); HEAP_CREATE_ENABLE_EXECUTE (code run from the heap) and any other bit stop. dwMaximumSize must be 0, the growable heap
 * ("limited only by the available memory"): a fixed-size heap's limits (the page: the heap cannot grow, blocks of about 1 MB and
 * over) are not modelled and stop. dwInitialSize only commits memory on Windows; every host malloc block is created on demand, so
 * it is not used, but the page's rule that it be smaller than a nonzero dwMaximumSize is not needed here. */
void ss_imp_HeapCreate(void)
{
    uint32_t options = (uint32_t)R[1];
    uint64_t maxsize = R[8];

    SS_SYS_HOST("HeapCreate");
    if (options & ~(SS_HEAP_NO_SERIALIZE | SS_HEAP_GENERATE_EXCEPTIONS)) STOP("HeapCreate flOptions %#x is not answered\n", options);
    if (maxsize != 0) STOP("HeapCreate dwMaximumSize %#llx: a fixed-size heap is not modelled\n", (unsigned long long)maxsize);
    ss_spin_lock(&ss_heap_lock);
    if (private_heap_count == SS_PRIVATE_HEAP_MAX) {
        ss_spin_unlock(&ss_heap_lock);
        STOP("HeapCreate: more than %u private heaps\n", SS_PRIVATE_HEAP_MAX);
    }
    private_heap_options[private_heap_count] = options;
    {
        unsigned idx = private_heap_count;
        __atomic_store_n(&private_heap_count, idx + 1, __ATOMIC_RELEASE);
        ss_spin_unlock(&ss_heap_lock);
        R[0] = SS_PRIVATE_HEAP_BASE + SS_PRIVATE_HEAP_STEP * idx;
    }
}

/* kernel32!HeapDestroy: BOOL HeapDestroy(HANDLE hHeap rcx). Marks a private heap destroyed; refuses to destroy the process heap. */
void ss_imp_HeapDestroy(void)
{
    uint64_t h = R[1];
    int idx;

    SS_SYS_HOST("HeapDestroy");
    if (h == SS_PROCESS_HEAP) {
        ss_set_last_error(5u); /* ERROR_ACCESS_DENIED */
        R[0] = 0;
        return;
    }
    ss_spin_lock(&ss_heap_lock);
    idx = private_heap_index(h);
    if (idx < 0) {
        ss_spin_unlock(&ss_heap_lock);
        ss_set_last_error(6u); /* ERROR_INVALID_HANDLE */
        R[0] = 0;
        return;
    }
    __atomic_store_n(&private_heap_dead[idx], 1u, __ATOMIC_RELEASE);
    ss_spin_unlock(&ss_heap_lock);
    R[0] = 1;
}

/* kernel32!IsBadWritePtr: BOOL IsBadWritePtr(LPVOID lp rcx, UINT_PTR ucb rdx). 0 = writable, 1 = bad. */
void ss_imp_IsBadWritePtr(void)
{
    if (R[2] == 0) {
        R[0] = 0;
        return;
    }
    R[0] = (R[1] == 0) ? 1 : 0;
}

/* HeapSetInformation(HeapHandle rcx, HeapInformationClass edx, HeapInformation r8, HeapInformationLength r9) (MSDN: HeapSetInformation).
 * HeapHandle is NULL, the process heap or a private heap. HeapCompatibilityInformation (0) needs a heap handle and a ULONG of 4 bytes:
 * the value 2 (the low-fragmentation heap) succeeds for a heap created without HEAP_NO_SERIALIZE and fails with ERROR_INVALID_PARAMETER
 * (the page names no code; the harness's choice) for one created with it ("cannot be enabled for heaps created with
 * HEAP_NO_SERIALIZE"); the page does not describe the other values, they stop. HeapEnableTerminationOnCorruption (1) with a NULL
 * HeapInformation and length 0 succeeds and changes nothing (there is no heap corruption model). Every other class, and the other
 * arguments for these two, stop. */
void ss_imp_HeapSetInformation(void)
{
    uint64_t h = R[1], info = R[8], len = R[9];
    uint32_t cls = (uint32_t)R[2];

    SS_SYS_HOST("HeapSetInformation");
    if (h != 0) ss_heap_handle("HeapSetInformation", h);
    if (cls == 1) {
        if (info != 0 || len != 0) STOP("HeapSetInformation(HeapEnableTerminationOnCorruption) with HeapInformation/Length other than NULL/0\n");
        R[0] = 1;
        return;
    }
    if (cls == 0) {
        uint32_t v;
        if (h == 0) STOP("HeapSetInformation(HeapCompatibilityInformation) with a NULL heap handle\n");
        if (info == 0 || len != 4) STOP("HeapSetInformation(HeapCompatibilityInformation) with HeapInformationLength %llu\n", (unsigned long long)len);
        v = (uint32_t)ss_ld(info, 4);
        if (v != 2) STOP("HeapSetInformation(HeapCompatibilityInformation) with the value %u (the page describes only the LFH, 2)\n", v);
        if (h != SS_PROCESS_HEAP && (private_heap_options[private_heap_index(h)] & SS_HEAP_NO_SERIALIZE)) {
            ss_set_last_error(87u);
            R[0] = 0;
            return;
        }
        R[0] = 1;
        return;
    }
    STOP("HeapSetInformation class %u is not answered\n", cls);
}

/* The requested size of every block that HeapAlloc returned and HeapFree has not freed (decision 0102 W11, provisional; decision 0078 left
 * HeapSize a named stop because nothing recorded it): open addressing on the block address, a tombstone for a freed block. The blocks stay
 * plain host malloc blocks, so LocalAlloc/LocalFree and HeapAlloc/HeapFree keep working on each other's blocks as before; a block that
 * HeapAlloc did not return (a LocalAlloc block) has no entry, and HeapSize on it stops. The heap handle is recorded with the size. */
typedef struct {
    uint64_t block;  /* 0 = empty, UINT64_MAX = freed */
    uint64_t size;
    uint64_t heap;
} heap_block;
static heap_block *heap_blocks;
static size_t heap_blocks_cap, heap_blocks_used; /* used counts live entries and tombstones */

static size_t heap_block_slot(uint64_t p, size_t cap)
{
    return (size_t)((p >> 4) * UINT64_C(0x9E3779B97F4A7C15) >> 20) & (cap - 1);
}

static heap_block *heap_block_find(uint64_t p)
{
    size_t i, n;
    if (heap_blocks_cap == 0) return NULL;
    i = heap_block_slot(p, heap_blocks_cap);
    for (n = 0; n < heap_blocks_cap; n++, i = (i + 1) & (heap_blocks_cap - 1)) {
        if (heap_blocks[i].block == 0) return NULL;
        if (heap_blocks[i].block == p) return &heap_blocks[i];
    }
    return NULL;
}

static void heap_block_add(uint64_t p, uint64_t size, uint64_t heap)
{
    heap_block *e = heap_block_find(p);
    size_t i, n;
    if (e) {
        e->size = size;
        e->heap = heap;
        return;
    }
    if ((heap_blocks_used + 1) * 2 > heap_blocks_cap) {
        size_t ncap = heap_blocks_cap ? heap_blocks_cap * 2 : 1024, k;
        heap_block *nt = calloc(ncap, sizeof *nt);
        if (!nt) STOP("out of memory (the table of HeapAlloc block sizes)\n");
        heap_blocks_used = 0;
        for (k = 0; k < heap_blocks_cap; k++) {
            if (heap_blocks[k].block == 0 || heap_blocks[k].block == UINT64_MAX) continue;
            i = heap_block_slot(heap_blocks[k].block, ncap);
            while (nt[i].block != 0) i = (i + 1) & (ncap - 1);
            nt[i] = heap_blocks[k];
            heap_blocks_used++;
        }
        free(heap_blocks);
        heap_blocks = nt;
        heap_blocks_cap = ncap;
    }
    i = heap_block_slot(p, heap_blocks_cap);
    for (n = 0; n < heap_blocks_cap; n++, i = (i + 1) & (heap_blocks_cap - 1)) {
        if (heap_blocks[i].block == 0 || heap_blocks[i].block == UINT64_MAX) {
            if (heap_blocks[i].block == 0) heap_blocks_used++;
            heap_blocks[i].block = p;
            heap_blocks[i].size = size;
            heap_blocks[i].heap = heap;
            return;
        }
    }
    STOP("the table of HeapAlloc block sizes is full\n");
}

/* HeapAlloc(hHeap rcx, dwFlags edx, dwBytes r8). Flags: HEAP_NO_SERIALIZE (accepted, one thread),
 * HEAP_GENERATE_EXCEPTIONS (failure would raise an exception; there is no exception model, so a
 * failure with this flag stops the run), HEAP_ZERO_MEMORY. Any other bit stops the run. Failure
 * without the exception flag returns NULL and does not set the last error (MSDN: "it does not call
 * SetLastError"). dwBytes 0 is allocated as 1 byte (the page says "at least the amount requested",
 * not what 0 gives; same choice as LocalAlloc). */
void ss_imp_HeapAlloc(void)
{
    uint32_t flags = (uint32_t)R[2];
    uint64_t bytes = R[8], requested;
    void *p;

    SS_SYS_HOST("HeapAlloc");
    ss_heap_handle("HeapAlloc", R[1]);
    if (flags & ~(SS_HEAP_NO_SERIALIZE | SS_HEAP_GENERATE_EXCEPTIONS | SS_HEAP_ZERO_MEMORY))
        STOP("HeapAlloc dwFlags %#x is not defined\n", flags);
    requested = bytes;
    if (bytes == 0) bytes = 1;
    p = !ss_host_size_fits(bytes) ? NULL : (flags & SS_HEAP_ZERO_MEMORY) ? calloc(1, (size_t)bytes) : malloc((size_t)bytes);
    if (!p && (flags & SS_HEAP_GENERATE_EXCEPTIONS)) STOP("HeapAlloc failed with HEAP_GENERATE_EXCEPTIONS (exception not modelled)\n");
    if (p) {
        ss_spin_lock(&ss_heap_lock);
        heap_block_add((uint64_t)(uintptr_t)p, requested, R[1]);
        ss_spin_unlock(&ss_heap_lock);
    }
    R[0] = (uint64_t)(uintptr_t)p;
}

/* kernel32!HeapSize and HeapReAlloc stopped by name in decision 0078 (HeapSize is answered since decision 0102 W11, HeapReAlloc since decision
 * 0113 wall 1; both use the table of requested sizes above). The process-heap blocks are plain host malloc blocks (above), so the
 * "requested size" that HeapSize returns (page: "the requested size of the allocated memory block") was not recorded anywhere, and
 * HeapReAlloc's flags (HEAP_REALLOC_IN_PLACE_ONLY, HEAP_ZERO_MEMORY on growth) need that size. The lifted dsp_ippv2_x64.dll reaches them
 * only through its CRT realloc (0x17d9ea0), _msize (0x17d9e64) and _recalloc (0x17d7264): the readings in decision 0078 find _recalloc
 * called only by the argv wildcard expansion (0x17d5d44), which _configure_narrow_argv runs for mode 2 and not for mode 1, the mode the
 * DLL's start-up passes; the IPP allocator uses malloc and free (HeapAlloc, HeapFree). */
/* HeapSize(hHeap rcx, dwFlags edx, lpMem r8) (MSDN: HeapSize; decision 0102 W11, provisional): "the requested size of the allocated memory
 * block, in bytes" for a block that HeapAlloc returned and HeapFree has not freed, from the table above. dwFlags 0 or HEAP_NO_SERIALIZE
 * (the page's two values; anything else stops), lpMem NULL, a block with no entry (not returned by HeapAlloc, or already freed) and a block
 * of another heap stop: the page defines the failure value (-1) but not when a bad pointer fails, and a pointer outside the heap is
 * undefined behaviour, so a stop is the fail-closed answer. */
void ss_imp_HeapSize(void)
{
    uint32_t flags = (uint32_t)R[2];
    heap_block *e;
    uint64_t sz, eh;

    SS_SYS_HOST("HeapSize");
    ss_heap_handle("HeapSize", R[1]);
    if (flags & ~SS_HEAP_NO_SERIALIZE) STOP("HeapSize dwFlags %#x is not defined\n", flags);
    if (R[8] == 0) STOP("HeapSize on a NULL block\n");
    ss_spin_lock(&ss_heap_lock);
    e = heap_block_find(R[8]);
    if (e == NULL) {
        ss_spin_unlock(&ss_heap_lock);
        STOP("HeapSize on %#llx: not a block that HeapAlloc returned (or already freed)\n", (unsigned long long)R[8]);
    }
    eh = e->heap;
    sz = e->size;
    ss_spin_unlock(&ss_heap_lock);
    if (eh != R[1]) STOP("HeapSize on %#llx: the block belongs to heap %#llx, not %#llx\n", (unsigned long long)R[8], (unsigned long long)eh, (unsigned long long)R[1]);
    R[0] = sz;
}

/* HeapReAlloc(hHeap rcx, dwFlags edx, lpMem r8, dwBytes r9) (MSDN: HeapReAlloc; decision 0113 wall 1, provisional): the block must be one that
 * HeapAlloc or HeapReAlloc returned and HeapFree has not freed, of the same heap (from the table above; the page: "a pointer ... returned by an
 * earlier call to the HeapAlloc or HeapReAlloc function"). A NULL lpMem, an unknown or freed block and a block of another heap stop, as in
 * HeapSize. dwFlags: HEAP_NO_SERIALIZE, HEAP_GENERATE_EXCEPTIONS, HEAP_REALLOC_IN_PLACE_ONLY (0x10), HEAP_ZERO_MEMORY; any other bit stops.
 * The block is a host realloc block (so the contents are preserved up to the smaller size, the pointer may change, and the 16-byte
 * alignment of HeapAlloc stays); the recorded requested size becomes dwBytes (the table entry moves with the block). dwBytes 0 is
 * reallocated as 1 byte, as HeapAlloc does. HEAP_ZERO_MEMORY zeroes the bytes from the old requested size to dwBytes when the block grows.
 * Failure returns NULL, leaves the original block valid and does not call SetLastError (the page); with HEAP_GENERATE_EXCEPTIONS, from the
 * call or from HeapCreate, a failure stops (no exception model). HEAP_REALLOC_IN_PLACE_ONLY: the page says the call fails when the block
 * "cannot be resized without moving"; whether a block can grow in place is not stated, so a growth stops by name, while the same size or a
 * smaller one keeps the block where it is (a choice without a source: shrinking never needs to move a block). */
void ss_imp_HeapReAlloc(void)
{
    uint32_t flags = (uint32_t)R[2];
    uint64_t heap = R[1], old = R[8], bytes = R[9], requested = R[9], oldsize;
    heap_block *e;
    void *p;
    int exceptions;

    SS_SYS_HOST("HeapReAlloc");
    ss_heap_handle("HeapReAlloc", heap);
    if (flags & ~(SS_HEAP_NO_SERIALIZE | SS_HEAP_GENERATE_EXCEPTIONS | SS_HEAP_REALLOC_IN_PLACE_ONLY | SS_HEAP_ZERO_MEMORY))
        STOP("HeapReAlloc dwFlags %#x is not defined\n", flags);
    if (old == 0) STOP("HeapReAlloc on a NULL block (the page names only blocks returned by HeapAlloc or HeapReAlloc)\n");
    ss_spin_lock(&ss_heap_lock);
    e = heap_block_find(old);
    if (e == NULL) {
        ss_spin_unlock(&ss_heap_lock);
        STOP("HeapReAlloc on %#llx: not a block that HeapAlloc or HeapReAlloc returned (or already freed)\n", (unsigned long long)old);
    }
    if (e->heap != heap) {
        uint64_t eh = e->heap;
        ss_spin_unlock(&ss_heap_lock);
        STOP("HeapReAlloc on %#llx: the block belongs to heap %#llx, not %#llx\n", (unsigned long long)old, (unsigned long long)eh, (unsigned long long)heap);
    }
    oldsize = e->size;
    exceptions = (flags & SS_HEAP_GENERATE_EXCEPTIONS) != 0 || (heap != SS_PROCESS_HEAP && (private_heap_options[private_heap_index(heap)] & SS_HEAP_GENERATE_EXCEPTIONS) != 0);
    if (flags & SS_HEAP_REALLOC_IN_PLACE_ONLY) {
        if (requested > oldsize) {
            ss_spin_unlock(&ss_heap_lock);
            STOP("HeapReAlloc(HEAP_REALLOC_IN_PLACE_ONLY) to grow %#llx from %llu to %llu bytes: whether a block can grow without moving is not stated\n", (unsigned long long)old, (unsigned long long)oldsize, (unsigned long long)requested);
        }
        e->size = requested;
        ss_spin_unlock(&ss_heap_lock);
        R[0] = old;
        return;
    }
    if (bytes == 0) bytes = 1;
    p = !ss_host_size_fits(bytes) ? NULL : realloc((void *)(uintptr_t)old, (size_t)bytes);
    if (!p) {
        ss_spin_unlock(&ss_heap_lock);
        if (exceptions) STOP("HeapReAlloc failed with HEAP_GENERATE_EXCEPTIONS (exception not modelled)\n");
        R[0] = 0;
        return;
    }
    if ((flags & SS_HEAP_ZERO_MEMORY) && requested > oldsize) memset((uint8_t *)p + oldsize, 0, (size_t)(requested - oldsize));
    if ((uint64_t)(uintptr_t)p == old) {
        e->size = requested;
    } else {
        e->block = UINT64_MAX;
        heap_block_add((uint64_t)(uintptr_t)p, requested, heap);
    }
    ss_spin_unlock(&ss_heap_lock);
    R[0] = (uint64_t)(uintptr_t)p;
}

/* HeapFree(hHeap rcx, dwFlags edx, lpMem r8). dwFlags: 0 or HEAP_NO_SERIALIZE. lpMem may be NULL
 * (MSDN); the return value for NULL is not stated and is nonzero here (assumption). A pointer that
 * was not allocated from the heap is not detected (undefined on the page; free() decides). */
void ss_imp_HeapFree(void)
{
    uint32_t flags = (uint32_t)R[2];

    SS_SYS_HOST("HeapFree");
    ss_heap_handle("HeapFree", R[1]);
    if (flags & ~SS_HEAP_NO_SERIALIZE) STOP("HeapFree dwFlags %#x is not defined\n", flags);
    if (R[8]) {
        heap_block *e;
        ss_spin_lock(&ss_heap_lock);
        e = heap_block_find(R[8]);
        if (e) e->block = UINT64_MAX;
        ss_spin_unlock(&ss_heap_lock);
    }
    free((void *)ss_addr_opt(R[8], 1, 1));
    R[0] = 1;
}

/* Issue #1391 (Memory Usage; read only): the bytes the guest holds now, as the runtime knows them: the committed pages of every VirtualAlloc region (a page that is only reserved holds
 * nothing) and the requested sizes of the live HeapAlloc blocks (a freed block has UINT64_MAX in the table, a free slot 0). Images of the modules that are loaded are not counted here. */
uint64_t ss_sys_in_use_bytes(void)
{
    uint64_t i, pg, n = 0;

    ss_spin_lock(&ss_vm_lock);
    for (i = 0; i < ss_region_n; i++) {
        const ss_region *r = &ss_regions[i];

        for (pg = 0; pg < r->size / SS_PAGE_SIZE; pg++)
            if (r->pages[pg] != SS_PG_RESERVED) n += SS_PAGE_SIZE;
    }
    ss_spin_unlock(&ss_vm_lock);
    ss_spin_lock(&ss_heap_lock);
    for (i = 0; i < heap_blocks_cap; i++)
        if (heap_blocks[i].block != 0 && heap_blocks[i].block != UINT64_MAX) n += heap_blocks[i].size;
    ss_spin_unlock(&ss_heap_lock);
    return n;
}
