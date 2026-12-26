/* Cooperative guest threads (docs/decisions/0122-cooperative-threads.md, PROVISIONAL; see ss_thread.h). One host thread; the stack of each guest thread is a host
 * ucontext (native) and a VirtualAlloc region of the guest's own address space; the guest state that lives in globals (R, X, YH, FL, MM, the x87 and MXCSR state, the TEB pointer,
 * the landing list of setjmp, the nesting of ss_call_guest, the depth of the harness's shadow stack) is saved and loaded at every switch. A switch happens only in schedule(), which
 * only the waiting and yielding APIs reach, and (decision 0147) ss_progress_slice(), which ss_dispatch reaches once per slice of indirect calls of the guest. Nothing here reads the host: no real thread, no clock, no signal. */
#define _GNU_SOURCE
#define SS_THREAD_IMPL
#include <inttypes.h>
#include <setjmp.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#ifndef __EMSCRIPTEN__
#include <sys/mman.h>
#include <ucontext.h>
#include <unistd.h>
static inline int ss_thread_wasm_os_spawn(unsigned idx, uint32_t *done_futex) { (void)idx; (void)done_futex; return 0; }
static inline void ss_thread_wasm_os_free(unsigned idx) { (void)idx; }
#elif defined(__EMSCRIPTEN__)
#include <unistd.h>
#endif

#include "ss_runtime.h"
#include "ss_host.h"
#include "ss_futex.h"
#include "ss_sse.h"
#include "ss_x87.h"
#include "ss_x87ctl.h"
#include "ss_mxcsr.h"
#include "ss_dispatch.h"
#include "ss_seh.h"
#include "ss_env.h"
#include "ss_imports.h"
#include "ss_callback.h"
#include "ss_sys.h"
#include "ss_event.h"
#include "ss_vfs.h"
#include "ss_proc.h"
#include "ss_realmod.h"
#include "ss_thread.h"
#include "ss_input.h"
#ifdef __EMSCRIPTEN__
#include "ss_thread_wasm.h"
#endif

/* The shadow stack of the harness's trace hook (harness/wasm/trace_native.c): its depth is kept per thread so that the frames of the thread that stops are the ones that are shown. Weak: not every link has it. */
size_t trace_depth(void) __attribute__((weak));
void trace_set_depth(size_t d) __attribute__((weak));
/* ss_win.c: the cross-thread SendMessageW (a message sent to the running thread is answered by the window procedure) and the window report. Weak: a link without ss_win.c has no windows. */
void ss_win_process_sent(const char *api) __attribute__((weak));
void ss_win_report(FILE *f) __attribute__((weak));
void ss_win_cleanup_thread(unsigned idx) __attribute__((weak));
/* ss_opengl.c: a thread that ends releases the WGL context it had current, so a thread that later takes its slot does not inherit it. Weak: a link without ss_opengl.c has no contexts. */
void ss_gl_cleanup_thread(unsigned idx) __attribute__((weak));
/* Decision 0123: the timers and the invalid windows of the window model (ss_win.c) are messages of the queue of the window's thread: a thread that waits for a message is woken when one is due, and a thread whose only
 * wake-up is a timer is not idle (the virtual clock is moved to the timer's deadline). Weak: a link without ss_win.c has none. */
uint64_t ss_win_next_timer_tick(unsigned idx) __attribute__((weak));
int ss_win_has_paint(unsigned idx) __attribute__((weak));
int ss_win_paint_active(void) __attribute__((weak));
/* Decision 0139 (PROVISIONAL): the audio device of the virtual machine (runtime/ss_dsound.c, ss_audio_ring.c) is a source of events on the virtual clock: a play cursor that reaches a notification offset signals the event, and the
 * time of the next such offset is a due time like a timer's. ss_audio_poll() signals what the clock has reached (called before the waits are tested); ss_audio_next_tick() gives, in ticks of the virtual clock, the next time at which
 * a playing buffer reaches a notification offset (0 when none: nothing is due). Weak: a link without the audio files has no device. */
void ss_audio_poll(void) __attribute__((weak));
void ss_audio_poll_in_callback(void) __attribute__((weak));
/* Issue #1578: the desk's offer of a compose at a slice end inside a callback (harness/sigengine_idle.c: the page's deskPoll; nothing is read or queued there). ss_win_table_writing (ss_win.c): no offer while the
 * window table is being written. Weak: a link without them makes no offer. */
void ss_desk_poll_in_callback(void) __attribute__((weak));
unsigned ss_win_table_writing(void) __attribute__((weak));
int ss_audio_next_tick(uint64_t *out) __attribute__((weak));
/* Decision 0139: real-time pacing with an external audio consumer (the browser's AudioWorklet; ss_audio_ring.h): while a buffer plays, the clock is not moved to the next deadline before that deadline has come in real time. Weak. */
int ss_audio_paced(void) __attribute__((weak));
/* Decision 0139: told at every switch (the thread that gives up the processor, the thread that gets it): the browser build measures how long each thread ran between two switches (the mixer's block, the UI thread's frame). Weak. */
void ss_audio_switch_note(unsigned from, unsigned to) __attribute__((weak));
void ss_audio_idle_begin(unsigned from) __attribute__((weak));
void ss_audio_idle_note(void) __attribute__((weak));
int ss_audio_has_slack(void) __attribute__((weak));
double ss_audio_slack_ms(void) __attribute__((weak));
uint64_t ss_audio_unlock_gen(void) __attribute__((weak));
double ss_audio_now_ms(void) __attribute__((weak));
int ss_audio_wait_until(uint64_t dl) __attribute__((weak));
void ss_host_on_idle(void) __attribute__((weak));
int ss_asio_has_driver(void) __attribute__((weak));
/* Decision 0128 (PROVISIONAL, G3), changed by decision 0136: the idle of the embedding host. Provided by harness/sigengine_idle.c (wasm) or harness/sigengine_g3.c (native) (weak here: a link without it keeps the stop or
 * the clock jump). Called by schedule() when the first thread waits for input with an empty queue and no other thread can run, and the idle STOP of decision 0122 is off (SS_FRUITY_NO_IDLE_STOP=1). `now` is the
 * virtual clock and `next` the earliest deadline of any waiting thread or window timer (0 = none), in ticks. The host runs while the engine is idle (in a browser: the Worker's event loop turns) and answers:
 * 0 the session ends (the scheduler stops by name); 1 an input event was queued (ss_input_host_*) and/or the host moved the clock itself: the scheduler goes on; 2 the virtual clock is to be moved to *advance_to
 * (at most to `next`: the scheduler never skips a deadline): the scheduler goes on. A weak symbol that no link defines is NULL: a link
 * without the host's idle is unchanged. */
int ss_thread_idle_hook(uint64_t now, uint64_t next, uint64_t *advance_to) __attribute__((weak));
/* Issue #1418: the counts of the calls that are answered without a model (ss_env.c), printed at the idle reports; weak as the hook above */
void ss_warn_idle(void) __attribute__((weak));
/* Decision 0234 (mt3, PROVISIONAL): the priority level that SetThreadPriority kept for the first thread (ss_proc.c; the other threads keep theirs in `ps`). Weak: a link without ss_proc.c has only NORMAL. */
int32_t ss_proc_first_thread_priority(void) __attribute__((weak));
/* Decision 0280 (PROVISIONAL): harness/sigengine_idle.c (wasm, FRUITY on): takes the input events that the page has put into its ring since the last look and queues them with ss_input_host_* (the same functions as the exports ss_g3_mouse / ss_g3_key that the Worker calls at the idle). Called from the scheduler only (schedule_ex), where the idle hook also runs. Weak: other links have no ring. */
#if defined(__EMSCRIPTEN__) || defined(SS_RING_POLL_HOOK)
void ss_input_ring_poll(void) __attribute__((weak));
/* AUD-01: the page's MIDI input messages (ss_winmm.c), taken at the same points as the ring. Weak: a link without winmm has none. */
void ss_winmm_midi_in_poll(void) __attribute__((weak));
static void poll_input_ring_deep(void) { void (*fn)(void) = ss_input_ring_poll; if (fn) fn(); }
#else
static void poll_input_ring_deep(void) {}
#endif
/* ss_sys.c */
int ss_sys_cs_try_take(uint64_t addr, unsigned thread);
int ss_cv_waiter_ready(void *rec, uint64_t now) __attribute__((weak));
void ss_sys_clock_advance_to(uint64_t ticks);
/* Issue #2970: the index of the thread that holds the section at addr, -1 when it is free (ss_sys.c). Strong, like ss_sys_cs_try_take: every link has both. */
int ss_sys_cs_owner(uint64_t addr);
/* Issue #3194: the holder of the section at addr, with its OS worker flag and the return address of the call that took it (Issue #3266), for boot_sched_note only (ss_sys.c). */
int ss_sys_cs_holder(uint64_t addr, int *os_held, uint64_t *acq_pc);

#define MEM_COMMIT_RESERVE 0x3000u
#define MEM_RELEASE_       0x8000u
#define PAGE_READWRITE_    0x04u
#define INFINITE_          0xFFFFFFFFu
#define PENDING            0xFFFFFFFEu   /* "not satisfied yet" inside this file (never a Win32 result) */

enum { T_READY = 0, T_RUNNING, T_WAITING, T_DONE };
enum { W_NONE = 0, W_SLEEP, W_OBJECTS, W_MSG_GET, W_MSG_WAIT, W_CS, W_SENT, W_SUSPEND, W_CV };

typedef struct {
    uint64_t r[16];
    ss_xmm x[16], yh[16];
    ss_eflags fl;
    uint64_t mm[8];
    ss_f80 st[8];
    ss_x87_state x87;
    uint8_t mmx_active;
    uint32_t mxcsr;
    ss_landing *landing;
    struct ss_seh_reg *seh;       /* decision 0132: the registrations of functions with an except landing, and the exception being dispatched */
    struct ss_seh_disp *sehd;
    unsigned cbdepth;
    size_t tdepth;
    struct ss_plugin_guard *plugin;   /* Issue #2515: the guard of a plugin call (ss_realmod.c) */
} gctx;

typedef struct {
    int kind;
    const char *api;
    int has_deadline;
    uint64_t deadline;
    uint32_t n;
    uint64_t h[SS_MAXIMUM_WAIT_OBJECTS];
    int all, msg;
    uint32_t mask;
    uint64_t fhwnd;
    uint32_t fmin, fmax;
    uint64_t cs_addr;
    uint64_t cv_addr;   /* W_CV: the condition variable waited on */
    void *cv_rec;       /* W_CV: the waiter's record in ss_sys.c (its flag is set by a wake, its time-out is decided by ss_cv_waiter_ready) */
    ss_sent *sent;
    uint32_t result;
    uint64_t seq;
} twait;

typedef struct {
    unsigned idx;
    uint32_t vid;
    uint64_t hser;      /* decision 0196: the serial of the handle (SS_THREAD_HANDLE_BASE + 4 * hser), not tied to the table index once slots are reused */
    uint64_t done_seq;  /* decision 0196: the order in which threads finished (0 while the thread lives) */
    int state;
    uint32_t suspend;
    int started, closed;
    uint8_t reserved;       /* 1 while create_thread_core takes this place: another CreateThread does not take it and the scheduler does not run it */
    int is_os;
    uint8_t os_pool;        /* 1 when the dedicated OS worker was given to a Pro Audio pool thread (SS_OS_POOL_WORKERS) */
    uint32_t os_done_futex; /* 0 = live, 1 = C body done, 2 = JS worker returned, 3 = reaped */
    uint8_t is_dwm;
    uint8_t is_dwm_timer;        /* 1 once this thread calls DwmFlush (cleared if it calls UpdateLayeredWindow) */
    int8_t prog_slot;   /* sub-program slot (ss_realmod.c), inherited on CreateThread; -1 = main FL process */
    uint32_t dwm_hz;             /* refresh rate used to compute dwm_vblank_k */
    uint64_t dwm_vblank_k;       /* monotonic vblank index last returned by DwmFlush (0 = reset) */
    uint64_t dwm_last_ret_ticks; /* virtual clock when DwmFlush last returned */
    uint64_t start, param;
    void (*nbody)(uint64_t); /* decision 0171: a thread made by ss_thread_spawn runs this C function (and the guest code it calls) instead of the guest function `start` */
    uint64_t narg;
    uint32_t exit_code;
    uint64_t stack_base, stack_size;
    uint8_t *teb;
    uint64_t *tls;
    uint32_t last_error, lcid;
    uint64_t *fls;
    ss_thread_pstate ps;
    gctx g;
#ifndef __EMSCRIPTEN__
    ucontext_t uc;
    void *cstack;
    size_t cstack_len;
#endif
    twait w;
    ss_tqueue q;
    uint64_t tr_site;   /* Issue #1502: the return address of the last traced wait of this thread (the trace prints a wait when its call site changes) */
    uint64_t slices;    /* Issue #2694: the progress slices that this thread ran (counted with pst.slices; a place that is given to a new thread starts at 0), shown by boot_sched_note */
    uint64_t wall_us;   /* Issue #3030: the whole microseconds of the boot wall clock that this thread had the processor (boot_acct_point), shown by boot_sched_note */
    unsigned depth_max; /* Issue #3030: the deepest callback depth seen at a scheduler point of this thread (boot_acct_point) */
    uint64_t loop_slices; /* Issue #3030: the ss_loop_slice calls of this thread */
    unsigned spin_run;    /* Issue #3451: the loop slices (ss_loop_slice, ss_spin_slice) of this thread since its last progress slice or wait, see ss_thread_is_spinner */
    const char *sys_api; /* Issue #3407: the sys import that this thread entered last (ss_thread_sys_note), NULL before any; shown by boot_sched_note only */
    uint64_t sys_arg;    /* Issue #3407: the first argument (R[1]) of that call */
} thr;

static thr T[SS_THREAD_MAX];
static unsigned nthr;
#define cur ss_cur_tid
static uint64_t next_hser = 2, done_clock;   /* decision 0196: serial 1 is the first thread's, which is never issued: the serial of table index i was i + 1 */
static uint64_t wait_seq;
#define COOP_EV_STRIPES 64u
static uint32_t wait_cnt_total, wait_cnt_cs, wait_cnt_obj;
static uint32_t coop_ev_waiters[COOP_EV_STRIPES];
static int idle_stop, trace_on;
static int hook_registered;
static thr *pending_free;
static uint32_t thr_lock;
static uint32_t q_lock;
static uint32_t sent_wake_seq;
static uint32_t coop_wake_seq;
static int ss_coop_idle;
static _Thread_local jmp_buf os_exit_jb __attribute__((unused));
static _Thread_local uint32_t os_exit_code __attribute__((unused));

static uint32_t coop_ev_stripe(uint64_t h)
{
    return (uint32_t)((h >> 2) & (COOP_EV_STRIPES - 1u));
}

static void os_notify_coop(void)
{
    __atomic_fetch_add(&coop_wake_seq, 1u, __ATOMIC_SEQ_CST);
    if (ss_futex_notify) (void)ss_futex_notify(&coop_wake_seq, UINT32_MAX);
    if (__atomic_load_n(&ss_coop_idle, __ATOMIC_SEQ_CST) && ss_os_wake_main)
        ss_os_wake_main();
}

static int has_live_os_thread(void)
{
    unsigned i, n = __atomic_load_n(&nthr, __ATOMIC_ACQUIRE);

    for (i = 1; i < n; i++)
        if (T[i].is_os && __atomic_load_n(&T[i].state, __ATOMIC_ACQUIRE) != T_DONE) return 1;
    return 0;
}

static void reap_os_threads(void)
{
    unsigned i, n = __atomic_load_n(&nthr, __ATOMIC_ACQUIRE);

    for (i = 1; i < n; i++) {
        if (T[i].is_os && __atomic_load_n(&T[i].os_done_futex, __ATOMIC_ACQUIRE) == 2u) {
            ss_thread_wasm_os_free(i);
            __atomic_store_n(&T[i].os_done_futex, 3u, __ATOMIC_RELEASE);
        }
    }
}

/* A dedicated OS worker: ss_asio and the audio mixers (TMixerThread_ASIO and TMixerThread_ASIOHM, TIME_CRITICAL threads with an ASIO driver) always get one; they are not counted in
 * os_pool_live(). A Pro Audio pool thread (TSTBThread whose bank has the Pro Audio flag) gets one only while fewer than SS_OS_POOL_WORKERS of them have one. With one mixer, ss_asio + the
 * mixer + the pool workers are 4 resident OS workers (the Pro Audio pool starts a TSTBThread for each processor, 7 on an 8-processor host; before, each of them got a worker). The other
 * pool threads run cooperatively on Worker #1. */
#define SS_OS_POOL_WORKERS 2u
enum { SS_ASIO_NONE = 0, SS_ASIO_MIXER = 1, SS_ASIO_POOL = 2 };

static unsigned os_pool_live(void)
{
    unsigned i, n = __atomic_load_n(&nthr, __ATOMIC_ACQUIRE), c = 0;

    for (i = 1; i < n; i++)
        if (T[i].is_os && T[i].os_pool && __atomic_load_n(&T[i].os_done_futex, __ATOMIC_ACQUIRE) < 3u) c++;
    return c;
}

static int os_promote_admitted(int kind)
{
    if (kind == SS_ASIO_MIXER) return 1;
    return kind == SS_ASIO_POOL && os_pool_live() < SS_OS_POOL_WORKERS;
}

/* decision 0147: the pseudo-preemption (see ss_thread.h) */
static int preempt_armed, preempt_env_read;
static uint64_t slice_dispatches = SS_PREEMPT_SLICE_DISPATCHES, slice_ticks = SS_PREEMPT_SLICE_TICKS;
static ss_preempt_stats pst;

unsigned ss_thread_count(void) { return __atomic_load_n(&nthr, __ATOMIC_ACQUIRE); }
unsigned ss_thread_current(void) { return __atomic_load_n(&nthr, __ATOMIC_ACQUIRE) ? cur : 0; }
unsigned ss_thread_vid(unsigned idx) { return SS_EMULATED_TID + idx; }
int ss_thread_index_of_vid(uint32_t vid)
{
    unsigned n = __atomic_load_n(&nthr, __ATOMIC_ACQUIRE);

    if (n == 0) return vid == SS_EMULATED_TID ? 0 : -1;
    if (vid < SS_EMULATED_TID || vid - SS_EMULATED_TID >= n) return -1;
    return (int)(vid - SS_EMULATED_TID);
}
int ss_thread_is_done(unsigned idx) { return idx < __atomic_load_n(&nthr, __ATOMIC_ACQUIRE) && __atomic_load_n(&T[idx].state, __ATOMIC_ACQUIRE) == T_DONE; }
/* Issue #3451: a spinner is a thread that has run SS_SPIN_RUN_THRESHOLD loop slices in a row (a choice) since its last progress slice or wait, and that is neither an OS worker nor finished. */
#define SS_SPIN_RUN_THRESHOLD 4u
int ss_thread_is_spinner(unsigned idx)
{
    return idx < SS_THREAD_MAX && !T[idx].is_os && T[idx].spin_run >= SS_SPIN_RUN_THRESHOLD && T[idx].state != T_DONE;
}
/* Decision 0280, L1c (PROVISIONAL): 1 when thread idx is blocked in GetMessage / WaitMessage / MsgWaitForMultipleObjects (back at its message loop), not in any other wait (a lock, Sleep, a handle) */
int ss_thread_in_message_wait(unsigned idx) { return idx < __atomic_load_n(&nthr, __ATOMIC_ACQUIRE) && !T[idx].is_os && T[idx].state == T_WAITING && (T[idx].w.kind == W_MSG_GET || T[idx].w.kind == W_MSG_WAIT || (T[idx].w.kind == W_OBJECTS && T[idx].w.msg)); }
void ss_thread_set_idle_stop(int on) { idle_stop = on; }
void ss_thread_set_trace(int on) { trace_on = on; }
int ss_thread_trace_on(void) { return trace_on; }

uint64_t *ss_thread_tls_values(void) { return __atomic_load_n(&nthr, __ATOMIC_ACQUIRE) && cur ? T[cur].tls : NULL; }
uint32_t *ss_thread_slot_last_error(void) { return __atomic_load_n(&nthr, __ATOMIC_ACQUIRE) && cur ? &T[cur].last_error : NULL; }
uint32_t *ss_thread_slot_lcid(void) { return __atomic_load_n(&nthr, __ATOMIC_ACQUIRE) && cur ? &T[cur].lcid : NULL; }
uint64_t *ss_thread_slot_fls(void) { return __atomic_load_n(&nthr, __ATOMIC_ACQUIRE) && cur ? T[cur].fls : NULL; }
void ss_thread_tls_clear(uint32_t idx)
{
    unsigned i;

    ss_spin_lock(&thr_lock);
    for (i = 1; i < nthr; i++)
        if (T[i].tls && idx < SS_THREAD_TLS_SLOTS) __atomic_store_n(&T[i].tls[idx], 0u, __ATOMIC_RELAXED);
    ss_spin_unlock(&thr_lock);
}

static void tlog(const char *what, unsigned a, unsigned b)
{
    char buf[160];
    int n;

    if (!trace_on) return;
    n = snprintf(buf, sizeof buf, "fle-thread: %s %u %u clock=%" PRIu64 "\n", what, a, b, ss_sys_clock_ticks());
    if (n > 0 && write(2, buf, (size_t)n) < 0) return;
}

/* ---- the guest context ---- */
static void save_ctx(gctx *c)
{
    memcpy(c->r, R, sizeof c->r);
    memcpy(c->x, X, sizeof c->x);
    memcpy(c->yh, YH, sizeof c->yh);
    c->fl = FL;
    memcpy(c->mm, MM, sizeof c->mm);
    memcpy(c->st, ss_x87_r, sizeof c->st);
    c->x87 = ss_x87;
    c->mmx_active = ss_x87_mmx_active;
    c->mxcsr = ss_mxcsr;
    c->landing = ss_landing_top;
    c->seh = ss_seh_top;
    c->sehd = ss_seh_cur;
    c->cbdepth = ss_callback_depth();
    c->tdepth = trace_depth ? trace_depth() : 0;
    c->plugin = ss_plugin_top;
}

static void load_ctx(const gctx *c)
{
    memcpy(R, c->r, sizeof c->r);
    memcpy(X, c->x, sizeof c->x);
    memcpy(YH, c->yh, sizeof c->yh);
    FL = c->fl;
    memcpy(MM, c->mm, sizeof c->mm);
    memcpy(ss_x87_r, c->st, sizeof c->st);
    ss_x87 = c->x87;
    ss_x87_mmx_active = c->mmx_active;
    ss_mxcsr = c->mxcsr;
    ss_landing_top = c->landing;
    ss_seh_top = c->seh;
    ss_seh_cur = c->sehd;
    ss_callback_depth_set(c->cbdepth);
    if (trace_set_depth) trace_set_depth(c->tdepth);
    ss_plugin_top = c->plugin;
}

static void set_cur_pointers(const thr *t)
{
    ss_teb_cur = t->idx ? t->teb : NULL;
    ss_tls_cur = t->idx ? t->tls : NULL;
}

static uint64_t now_ticks(void) { return ss_sys_clock_ticks(); }
static uint64_t ms_deadline(uint32_t ms) { return now_ticks() + (uint64_t)ms * SS_TICKS_PER_MS; }

/* The table index of the thread that handle `h` names; -1 for a value that was never issued; -2 (decision 0196) for a value that was issued for a thread whose table slot has been used again since (the
 * handle was closed, or the thread was made by ss_thread_spawn and never had one the guest could close): to the callers that is a closed handle. */
static int handle_index(uint64_t h)
{
    uint64_t off;
    unsigned i, n = __atomic_load_n(&nthr, __ATOMIC_ACQUIRE);

    if (h <= SS_THREAD_HANDLE_BASE || h >= SS_THREAD_HANDLE_BASE + SS_THREAD_REGION_SIZE) return -1;
    off = h - SS_THREAD_HANDLE_BASE;
    if (off % 4u) return -1;
    off = off / 4u;
    if (off < 2u || off >= __atomic_load_n(&next_hser, __ATOMIC_ACQUIRE)) return -1;
    for (i = 1; i < n; i++)
        if (T[i].hser == off) return (int)i;
    return -2;
}

int ss_thread_owns_handle(uint64_t h)
{
    return h > SS_THREAD_HANDLE_BASE && h < SS_THREAD_HANDLE_BASE + SS_THREAD_REGION_SIZE;
}

static uint64_t handle_of(unsigned idx) { return SS_THREAD_HANDLE_BASE + 4u * T[idx].hser; }

/* Decision 0196 (PROVISIONAL): the table index of the finished thread whose place CreateThread may use again once the table is full (the one that finished longest ago), or 0 when there is none. A place is
 * free when the thread is done, its host memory has been given back (free_pending), and nobody can use a handle of it any more: its handle was closed, or the thread was made by ss_thread_spawn (a timer-queue
 * timer), whose handle the guest never sees. Until the table is full nothing changes (the first 255 threads get the same places, ids and handles as before). */
static unsigned reusable_slot(void)
{
    unsigned i, best = 0;

    for (i = 1; i < nthr; i++) {
        const thr *t = &T[i];

        if (__atomic_load_n(&t->state, __ATOMIC_ACQUIRE) != T_DONE || t == pending_free || t->reserved || t->teb != NULL) continue;
        if (t->is_os && __atomic_load_n(&t->os_done_futex, __ATOMIC_ACQUIRE) < 3u) continue;
        if (!t->closed && !t->nbody) continue;
        if (best == 0 || t->done_seq < T[best].done_seq) best = i;
    }
    return best;
}

static void fail(uint32_t err, uint64_t ret)
{
    ss_set_last_error(err);
    R[0] = ret;
}

static void ensure_init(void)
{
    if (nthr) return;
    memset(&T[0], 0, sizeof T[0]);
    T[0].idx = 0;
    T[0].vid = SS_EMULATED_TID;
    T[0].state = T_RUNNING;
    T[0].started = 1;
    T[0].prog_slot = -1;
    nthr = 1;
    cur = 0;
}

/* ---- the objects a thread can wait for ---- */
/* 1 when signaled, 0 when not; *bad = 1 for a handle that is closed or not one of these objects. consume: an auto-reset event is reset by the wait that it satisfies. */
static int obj_signaled(const char *api, uint64_t h, int consume, int *bad)
{
    int i;

    *bad = 0;
    if (ss_thread_owns_handle(h)) {
        i = handle_index(h);
        if (i == -2) {
            *bad = 1;
            return 0;
        }
        if (i < 1 || (unsigned)i >= nthr) ss_stop(api, "a thread handle value that CreateThread never returned (the handle of the first thread is never issued)");
        if (T[i].closed) {
            *bad = 1;
            return 0;
        }
        return __atomic_load_n(&T[i].state, __ATOMIC_ACQUIRE) == T_DONE;
    }
    {
        int r = ss_event_wait_state(h, consume);

        if (r < 0) {
            *bad = 1;
            return 0;
        }
        return r;
    }
}

/* The result of the wait, or PENDING. Consumes only when satisfied. */
static uint32_t eval_objects(const twait *w, unsigned who, int consume)
{
    uint32_t i;
    const ss_tqueue *q = &T[who].q;
    int bad;

    if (!w->all) {
        for (i = 0; i < w->n; i++) {
            if (obj_signaled(w->api, w->h[i], 0, &bad)) {
                if (consume) obj_signaled(w->api, w->h[i], 1, &bad);
                return i;
            }
        }
    } else if (w->n > 0) {
        int all = 1;

        for (i = 0; i < w->n && all; i++)
            if (!obj_signaled(w->api, w->h[i], 0, &bad)) all = 0;
        if (all) {
            if (consume)
                for (i = 0; i < w->n; i++) obj_signaled(w->api, w->h[i], 1, &bad);
            return 0;
        }
    }
    if (w->msg) {
        int hit;
        uint64_t due;
        ss_spin_lock(&q_lock);
        hit = q->exists && (q->changebits & w->mask) != 0;
        ss_spin_unlock(&q_lock);
        if (hit) return w->n;
        /* #1881: the messages that msg_ready() tests for a message wait, under the mask of this wait: a WM_PAINT, an input event and a due WM_TIMER */
        if ((w->mask & SS_QS_PAINT) && ss_win_has_paint && ss_win_has_paint(who)) return w->n;
        if ((w->mask & (SS_QS_KEY | SS_QS_MOUSEMOVE | SS_QS_MOUSEBUTTON)) && ss_input_has_event && ss_input_has_event(who)) return w->n;
        if ((w->mask & SS_QS_TIMER) && ss_win_next_timer_tick) {
            due = ss_win_next_timer_tick(who);
            if (due != 0 && due <= now_ticks()) return w->n;
        }
    }
    return PENDING;
}

static int msg_ready(const thr *t)
{
    const ss_tqueue *q = &t->q;
    int exists, has_sent, ready = 0;

    ss_spin_lock(&q_lock);
    exists = q->exists;
    has_sent = q->sent_head != NULL;
    ss_spin_unlock(&q_lock);
    if (!exists) return 0;
    if (has_sent) return 1;
    /* decision 0123: a WM_PAINT of a window with an update region, or a WM_TIMER that is due, is a message in the queue (Learn GetMessage/WaitMessage); the retrieval call makes it. The filter of a GetMessage
     * (window, ids) is applied by that call; a wake that finds nothing for its filter waits again. */
    if (ss_input_has_event && ss_input_has_event(t->idx)) return 1;               /* decision 0136: a mouse or key event of the host is waiting for this thread */
    if ((t->w.kind == W_MSG_GET || t->w.kind == W_MSG_WAIT) && ss_win_has_paint && ss_win_has_paint(t->idx)) return 1;
    if (ss_win_next_timer_tick) {
        uint64_t due = ss_win_next_timer_tick(t->idx);

        if (due != 0 && due <= now_ticks()) return 1;
    }
    ss_spin_lock(&q_lock);
    if (t->w.kind == W_MSG_WAIT) ready = (q->changebits & (SS_QS_POSTMESSAGE | SS_QS_ALLPOSTMESSAGE)) != 0;
    else ready = q->quit || ss_thread_queue_find(q, t->w.fhwnd, t->w.fmin, t->w.fmax) >= 0;
    ss_spin_unlock(&q_lock);
    return ready;
}

static void wait_count_add(const twait *w)
{
    uint32_t i;

    if (w->kind == W_CS) __atomic_fetch_add(&wait_cnt_cs, 1u, __ATOMIC_SEQ_CST);
    else if (w->kind == W_OBJECTS) {
        __atomic_fetch_add(&wait_cnt_obj, 1u, __ATOMIC_SEQ_CST);
        for (i = 0; i < w->n; i++)
            __atomic_fetch_add(&coop_ev_waiters[coop_ev_stripe(w->h[i])], 1u, __ATOMIC_SEQ_CST);
    }
    __atomic_fetch_add(&wait_cnt_total, 1u, __ATOMIC_SEQ_CST);
}

static void wait_count_sub(const twait *w)
{
    uint32_t i;

    __atomic_fetch_sub(&wait_cnt_total, 1u, __ATOMIC_RELEASE);
    if (w->kind == W_CS) __atomic_fetch_sub(&wait_cnt_cs, 1u, __ATOMIC_RELEASE);
    else if (w->kind == W_OBJECTS) {
        for (i = 0; i < w->n; i++)
            __atomic_fetch_sub(&coop_ev_waiters[coop_ev_stripe(w->h[i])], 1u, __ATOMIC_RELEASE);
        __atomic_fetch_sub(&wait_cnt_obj, 1u, __ATOMIC_RELEASE);
    }
}

/* A thread that is ending: its state is T_DONE, or it is the place that free_pending gives back. Such a thread never waits and is never made ready again. */
static int is_finishing(const thr *t)
{
    return __atomic_load_n(&t->state, __ATOMIC_ACQUIRE) == T_DONE || t == pending_free;
}

/* Tests the wait of thread t; when satisfied the thread becomes READY. */
static int try_wake(thr *t)
{
    uint32_t r;
    int ok = 0;

    if (is_finishing(t)) return 0;
    switch (t->w.kind) {
    case W_SLEEP:
        if (now_ticks() >= t->w.deadline) {
            t->w.result = 0;
            ok = 1;
        }
        break;
    case W_OBJECTS:
        r = eval_objects(&t->w, t->idx, 1);
        if (r != PENDING) {
            t->w.result = r;
            ok = 1;
        } else if (t->w.has_deadline && now_ticks() >= t->w.deadline) {
            t->w.result = SS_WAIT_TIMEOUT_RESULT;
            ok = 1;
        }
        break;
    case W_MSG_GET:
    case W_MSG_WAIT:
        ok = msg_ready(t);
        break;
    case W_CS:
        ok = ss_sys_cs_try_take(t->w.cs_addr, t->idx) != 0;
        break;
    case W_SENT:
        ss_spin_lock(&q_lock);
        ok = __atomic_load_n(&t->w.sent->done, __ATOMIC_ACQUIRE) || t->q.sent_head != NULL;
        ss_spin_unlock(&q_lock);
        break;
    case W_SUSPEND:
        ok = t->suspend == 0;
        break;
    case W_CV:
        ok = ss_cv_waiter_ready != NULL && ss_cv_waiter_ready(t->w.cv_rec, now_ticks());
        break;
    default:
        break;
    }
    if (ok) {
        wait_count_sub(&t->w);
        t->state = T_READY;
        t->w.kind = W_NONE;
    }
    return ok;
}

/* The waiting threads are tested in the order in which they began to wait, so that one SetEvent of an auto-reset event goes to the one that waited first. */
static void poll_waiters(void)
{
    thr *wlist[SS_THREAD_MAX];
    unsigned i, j, nw = 0, n = __atomic_load_n(&nthr, __ATOMIC_ACQUIRE);

    if (ss_audio_poll) ss_audio_poll();   /* decision 0139: the device signals the notification events that the virtual clock has reached, before any wait is tested */
    if (wait_cnt_total == 0) return;
    for (i = 0; i < n; i++) {
        thr *t = &T[i];

        if (t->is_os || t->state != T_WAITING) continue;
        j = nw++;
        while (j > 0 && wlist[j - 1u]->w.seq > t->w.seq) {
            wlist[j] = wlist[j - 1u];
            j--;
        }
        wlist[j] = t;
    }
    for (i = 0; i < nw; i++) try_wake(wlist[i]);
}

void ss_thread_wake_check(void)
{
    if (ss_is_os_worker) {
        if (__atomic_load_n(&wait_cnt_total, __ATOMIC_SEQ_CST) > 0u) os_notify_coop();
        return;
    }
    if (nthr > 1 && wait_cnt_total > 0) poll_waiters();
}

void ss_thread_wake_cs(uint64_t addr)
{
    thr *wlist[SS_THREAD_MAX];
    unsigned i, j, nw = 0;

    if (ss_is_os_worker) {
        if (__atomic_load_n(&wait_cnt_cs, __ATOMIC_SEQ_CST) > 0u) os_notify_coop();
        return;
    }
    if (nthr < 2 || wait_cnt_cs == 0) return;
    for (i = 0; i < nthr; i++) {
        thr *t = &T[i];

        if (t->is_os || t->state != T_WAITING || t->w.kind != W_CS || t->w.cs_addr != addr) continue;
        j = nw++;
        while (j > 0 && wlist[j - 1u]->w.seq > t->w.seq) {
            wlist[j] = wlist[j - 1u];
            j--;
        }
        wlist[j] = t;
    }
    for (i = 0; i < nw; i++)
        if (try_wake(wlist[i])) break;
}

void ss_thread_wake_event(uint64_t h)
{
    thr *wlist[SS_THREAD_MAX];
    unsigned i, j, nw = 0;

    if (ss_is_os_worker) {
        if (__atomic_load_n(&coop_ev_waiters[coop_ev_stripe(h)], __ATOMIC_SEQ_CST) > 0u) os_notify_coop();
        return;
    }
    if (nthr < 2 || wait_cnt_obj == 0) return;
    for (i = 0; i < nthr; i++) {
        thr *t = &T[i];
        uint32_t k;
        int match = 0;

        if (t->is_os || t->state != T_WAITING || t->w.kind != W_OBJECTS) continue;
        for (k = 0; k < t->w.n; k++) {
            if (t->w.h[k] == h) { match = 1; break; }
        }
        if (!match) continue;
        j = nw++;
        while (j > 0 && wlist[j - 1u]->w.seq > t->w.seq) {
            wlist[j] = wlist[j - 1u];
            j--;
        }
        wlist[j] = t;
    }
    for (i = 0; i < nw; i++) try_wake(wlist[i]);
}

/* ---- the switch ---- */
static void boot_acct_point(double now_ms);
static int boot_idle_seen;

static void free_pending(void)
{
    thr *p = pending_free;

    /* The place is claimed before the reap, which may wait for a libc lock: a thread that waits there does not free the place a second time, nor clears the place of a thread that finishes meanwhile. */
    pending_free = NULL;
    reap_os_threads();
    if (!p) return;
    if (p->state != T_DONE) ss_stop("scheduler", "a thread whose place is given back is not done");
#ifndef __EMSCRIPTEN__
    if (p->cstack) munmap(p->cstack, p->cstack_len + 4096u);
    p->cstack = NULL;
#elif defined(__EMSCRIPTEN__)
    ss_thread_wasm_stack_free(p->idx);
#endif
    free(p->teb);
    free(p->tls);
    free(p->fls);
    p->teb = NULL;
    p->tls = NULL;
    p->fls = NULL;
}

static void switch_to(unsigned to)
{
    thr *from = &T[cur], *t = &T[to];

    if (ss_audio_switch_note) ss_audio_switch_note(cur, to);
    if (from->state != T_DONE) save_ctx(&from->g);
    if (!t->started) t->g.tdepth = trace_depth ? trace_depth() : 0;
    tlog("switch", cur, to);
    /* Charge the tail of the scheduler turn to the outgoing thread before changing cur. */
    if (!boot_idle_seen && ss_audio_now_ms) boot_acct_point(ss_audio_now_ms());
    cur = to;
    t->state = T_RUNNING;
    load_ctx(&t->g);
    set_cur_pointers(t);
#ifdef __EMSCRIPTEN__
    /* decision 0124: the stack is switched by JSPI (ss_thread_wasm.c, harness/web/threads/ss_thread_lib.js); a finished thread does not come back */
    ss_thread_wasm_transfer(from->idx, to, from->state == T_DONE);
#else
    swapcontext(&from->uc, &t->uc);
#endif
    free_pending();
}

/* Decision 0234 (mt3, PROVISIONAL): the scheduling priority of a thread. Learn "Scheduling Priorities": "The system treats all threads with the same priority as equal. The system assigns time slices in a round-robin fashion to all threads with
 * the highest priority. If none of these threads are ready to run, the system assigns time slices in a round-robin fashion to all threads with the next highest priority. If a higher-priority thread becomes available to run, the system
 * ceases to execute the lower-priority thread (without allowing it to finish using its time slice) and assigns a full time slice to the higher-priority thread." The base priority is made of the priority class of the process and the
 * priority level of the thread (the same page); all threads of this environment are in ONE process, so only the level orders them: for every class the table of the page is non-decreasing in the level (IDLE -15, LOWEST -2, BELOW_NORMAL -1, NORMAL 0,
 * ABOVE_NORMAL 1, HIGHEST 2, TIME_CRITICAL 15; the REALTIME levels -7..6 between them), so the level stands for the base priority. Off by default (ss_thread_set_priorities): every thread then counts as priority 0 and the rotation of decision 0122 is unchanged. Not modelled: the dynamic boosts (Learn "Priority Boosts"), THREAD_MODE_BACKGROUND_BEGIN's effect on the CPU priority (the pages say nothing about its value). */
static int prio_on;
static int boot_wall_clock;
static unsigned low_prio_rr;
void ss_thread_set_priorities(int on) { prio_on = on; }
int ss_thread_wall_paced(void)
{
    return __atomic_load_n(&boot_idle_seen, __ATOMIC_ACQUIRE) || (ss_audio_paced && ss_audio_paced());
}
static int32_t prio_of(unsigned i)
{
    if (!prio_on) return 0;
    if (i == 0) return ss_proc_first_thread_priority ? ss_proc_first_thread_priority() : 0;
    if (ss_thread_idle_hook && T[i].ps.prio < 0) {
        /* Keep the boot boost until the splash thread has published its first layered update. It needs
         * this turn to process the startup message before CloseSplash. Once drawing, an overlay (unlike
         * a DwmFlush timer) uses the below-normal quantum until the first idle, so repeated redraws
         * do not get a full round-robin share alongside the ready main thread. Without a wall clock the
         * anti-starvation turn of schedule_ex does not run, so the overlay keeps the boost there. The demotion protects the first thread
         * while it can run: while the first thread waits for the splash (CloseSplash), the splash is an equal of the ready threads
         * (issue #2880), because pick_other() would never choose a below-normal thread while a normal one is ready. */
        if (boot_idle_seen ? T[i].is_dwm :
            (!boot_wall_clock || !T[i].is_dwm || T[i].is_dwm_timer || (T[0].state != T_READY && T[0].state != T_RUNNING))) return 0;
    }
    return T[i].ps.prio;
}

/* #1881: a thread of a sub-program (ControlCreator.exe, prog_slot >= 0) that has a message queue is a GUI thread like T[0]: it gets the UI turns and the DWM catch-up */
static int is_ui_thread(unsigned i) { return i == 0 || T[i].is_dwm || (i > 0 && !T[i].is_os && T[i].prog_slot >= 0 && T[i].q.exists); }
/* the threads that a DWM catch-up may switch away from: T[0] as before, and the other GUI threads that are not DWM threads themselves (a DWM thread is never preempted by one) */
static int may_dwm_preempt(unsigned i) { return i == 0 || (is_ui_thread(i) && !T[i].is_dwm); }
static int is_ui_turn_eligible(unsigned i) { return is_ui_thread(i); }

/* Issue #3440: a spinner is a thread that has run SS_SPIN_RUN_THRESHOLD loop slices in a row (ss_thread_is_spinner, Issue #3451). Any other thread is a producer. A spinner waits for a
 * condition that another thread brings about, and each of its turns lasts to its next loop point (loop_point_too_soon: 0.8 ms, or 0.35 ms above normal priority and during a UI turn). In the round
 * robin of decision 0122, three spinners and one producer would give the producer a few microseconds of progress per 2.4 ms of spinning, and its share would fall with each further spinner. So a
 * round (a spinner's turn that the producers of its priority give way to) takes the processor at most once per SS_SPIN_TURN_PERIOD_MS: the producers run in between, for the period after the round
 * (spin_turn_rule). The next round starts with the ready spinner after the spinner of the last round (pick_spinner_turn), so the spinners take their rounds in turn and each keeps an equal share of
 * loop slices. A spinner of a round that gives its turn to another spinner hands the processor to a ready producer instead (pick_producer_turn), so a round is one turn long. Among spinners alone,
 * with no round, the round robin of decision 0122 is kept. */
#define SS_SPIN_TURN_PERIOD_MS 4.0
static unsigned spin_rr;
static double spin_turn_ms = -1e9;
static int spin_round;

/* The ready producer of priority bp that is not cur, the first after cur in creation order (the round robin among the producers), or -1. */
static int pick_producer_turn(int32_t bp)
{
    unsigned k;

    for (k = 1; k < nthr; k++) {
        unsigned i = (cur + k) % nthr;

        if (!T[i].is_os && T[i].state == T_READY && T[i].suspend == 0 && !ss_thread_is_spinner(i) && prio_of(i) == bp) return (int)i;
    }
    return -1;
}

/* The ready spinner of priority bp that is not cur, the first after the spinner that had the last round, or -1. */
static int pick_spinner_turn(int32_t bp)
{
    unsigned k, base = nthr ? (spin_rr % nthr) : 0u;

    for (k = 1; k <= nthr; k++) {
        unsigned i = (base + k) % nthr;

        if (i != cur && !T[i].is_os && T[i].state == T_READY && T[i].suspend == 0 && ss_thread_is_spinner(i) && prio_of(i) == bp) return (int)i;
    }
    return -1;
}

/* The candidate o of schedule_ex (-1: none), when the ready cur gives up the processor: at a slice point, by Sleep(0), SwitchToThread or a spin-wait back edge (ss_spin_slice). Only a candidate of
 * cur's priority that is not a UI thread is changed (a UI candidate always stands, so the UI turns keep their rate). A spinner that yields ends its turn, and the period starts (spin_turn_ms),
 * whatever the kind of the yield: a yield that left the period unchanged would give the producers no share at all. A spinner of a round that yields to another spinner gives the processor to a
 * ready producer instead, if there is one, and the round ends. A producer that yields: once the period is due and a spinner is ready, a round starts with that spinner. Before that, a spinner
 * candidate is passed over for the next producer, and with no other producer cur keeps the processor (-1). With spinners only and no round, o stands (the round robin). */
static int spin_turn_rule(int o, double now_ms)
{
    int32_t p;
    double clk;
    int s;

    if (o < 0 || is_finishing(&T[cur]) || T[cur].state != T_READY || T[cur].suspend != 0) return o;
    p = prio_of(cur);
    if (prio_of((unsigned)o) != p) return o;
    clk = now_ms >= 0.0 ? now_ms : (double)now_ticks() / (double)SS_TICKS_PER_MS;
    if (ss_thread_is_spinner(cur)) {
        if (!ss_thread_is_spinner((unsigned)o)) {
            spin_turn_ms = clk;
            spin_round = 0;
            return o;
        }
        s = spin_round && !is_ui_thread((unsigned)o) ? pick_producer_turn(p) : -1;
        if (s < 0) return o;
        spin_turn_ms = clk;
        spin_round = 0;
        return s;
    }
    if (is_ui_thread((unsigned)o)) return o;
    if (clk - spin_turn_ms >= SS_SPIN_TURN_PERIOD_MS) {
        s = pick_spinner_turn(p);
        if (s >= 0) {
            spin_rr = (unsigned)s;
            spin_round = 1;
            return s;
        }
    }
    if (!ss_thread_is_spinner((unsigned)o)) return o;
    return pick_producer_turn(p);
}

/* The runnable thread (never `cur` itself) that the scheduler takes next, or -1: the one with the highest priority, and among those with the same priority the first after `cur` in creation order (the round-robin). When all runnable
 * threads have the same priority this is the rotation of decision 0122. */
static int pick_other_filtered(int mode)
{
    unsigned k;
    int best = -1;
    int32_t bp = 0;

    for (k = 1; k < nthr; k++) {
        unsigned i = (cur + k) % nthr;
        int ok = mode == 0 || (mode == 1 ? is_ui_thread(i) : prio_of(i) <= 0);

        if (!T[i].is_os && T[i].state == T_READY && T[i].suspend == 0 && ok) {
            int32_t p = prio_of(i);

            if (best < 0 || p > bp) {
                best = (int)i;
                bp = p;
            }
        }
    }
    return best;
}

static int pick_other(void) { return pick_other_filtered(0); }
static int pick_other_ui(void) { return pick_other_filtered(1); }

static int pick_other_dwm(void)
{
    unsigned k;

    for (k = 1; k < nthr; k++) {
        unsigned i = (cur + k) % nthr;

        if (!T[i].is_os && T[i].state == T_READY && T[i].suspend == 0 && T[i].is_dwm_timer)
            return (int)i;
    }
    return -1;
}

static int pick_other_low_rr(void)
{
    unsigned k, base = nthr ? (low_prio_rr % nthr) : 0u;
    int best = -1;
    int32_t bp = 0;

    for (k = 1; k <= nthr; k++) {
        unsigned i = (base + k) % nthr;

        if (i != cur && !T[i].is_os && T[i].state == T_READY && T[i].suspend == 0 && prio_of(i) < 0) {
            int32_t p = prio_of(i);

            if (best < 0 || p > bp) {
                best = (int)i;
                bp = p;
            }
        }
    }
    return best;
}

static const char *state_name(const thr *t)
{
    switch (t->state) {
    case T_READY: return t->suspend ? "suspended" : t->started ? "ready" : "ready (not started)";
    case T_RUNNING: return "running";
    case T_WAITING: return "waiting";
    default: return "done";
    }
}

static void describe_wait(const thr *t, char *out, size_t n)
{
    const twait *w = &t->w;
    char dl[64] = "no time-out";
    uint32_t i;
    size_t k;

    if (w->has_deadline) snprintf(dl, sizeof dl, "deadline %" PRIu64 " ticks", w->deadline);
    switch (w->kind) {
    case W_SLEEP: snprintf(out, n, "%s: sleep, %s", w->api ? w->api : "?", dl); break;
    case W_OBJECTS:
        k = (size_t)snprintf(out, n, "%s: %u object(s)%s", w->api ? w->api : "?", (unsigned)w->n, w->all ? " (all)" : " (any)");
        for (i = 0; i < w->n && k + 24 < n; i++) k += (size_t)snprintf(out + k, n - k, " %#" PRIx64, w->h[i]);
        if (w->msg && k + 40 < n) k += (size_t)snprintf(out + k, n - k, " + input mask %#x", (unsigned)w->mask);
        if (k + 40 < n) snprintf(out + k, n - k, ", %s", dl);
        break;
    case W_MSG_GET: snprintf(out, n, "%s: GetMessage, filter hwnd %#" PRIx64 " ids %#x..%#x, nothing matches", w->api ? w->api : "?", w->fhwnd, (unsigned)w->fmin, (unsigned)w->fmax); break;
    case W_MSG_WAIT: snprintf(out, n, "%s: WaitMessage", w->api ? w->api : "?"); break;
    case W_CS: snprintf(out, n, "%s: critical section %#" PRIx64 " owned by another thread", w->api ? w->api : "?", w->cs_addr); break;
    case W_SENT: snprintf(out, n, "%s: a message it sent is not processed yet", w->api ? w->api : "?"); break;
    case W_SUSPEND: snprintf(out, n, "%s: suspended itself", w->api ? w->api : "?"); break;
    case W_CV: snprintf(out, n, "%s: condition variable %#" PRIx64 " not signalled", w->api ? w->api : "?", w->cv_addr); break;
    default: snprintf(out, n, "-");
    }
}

static void report_threads(FILE *f)
{
    unsigned i;
    char wd[400];

    fprintf(f, "threads: %u (running index %u), virtual clock %" PRIu64 " ticks (%" PRIu64 " ms)\n", nthr, nthr ? cur : 0u, now_ticks(), now_ticks() / SS_TICKS_PER_MS);
    for (i = 0; i < nthr; i++) {
        const thr *t = &T[i];
        const ss_tqueue *q = &t->q;
        unsigned nsent = 0;
        const ss_sent *s;

        for (s = q->sent_head; s; s = s->next) nsent++;
        wd[0] = 0;
        if (t->state == T_WAITING) describe_wait(t, wd, sizeof wd);
        fprintf(f, "  thread %u: id %#x handle %#" PRIx64 " %s%s start %#" PRIx64 " param %#" PRIx64 " exit %u suspend %u rsp %#" PRIx64 "; queue %s%u posted %u sent%s\n", i, (unsigned)t->vid,
                i ? handle_of(i) : (uint64_t)0, state_name(t), t->closed ? " (handle closed)" : "", t->start, t->param, (unsigned)t->exit_code, (unsigned)t->suspend,
                i == cur ? R[4] : t->g.r[4], q->exists ? "" : "none ", q->exists ? (unsigned)q->count : 0u, nsent, q->quit ? " QUIT pending" : "");
        if (wd[0]) fprintf(f, "      waiting: %s\n", wd);
        if (q->exists) {
            uint32_t k;

            for (k = 0; k < q->count && k < 8; k++) {
                const ss_tmsg *m = &q->q[(q->head + k) % q->cap];

                fprintf(f, "      posted #%u: hwnd %#" PRIx64 " msg %#x wp %#" PRIx64 " lp %#" PRIx64 " time %u\n", (unsigned)k, m->hwnd, (unsigned)m->msg, m->wp, m->lp, (unsigned)m->time);
            }
        }
    }
}

/* decision 0147: the counters of the pseudo-preemption, once it has ended a slice */
static void report_preempt(FILE *f)
{
    if (preempt_armed && (pst.slices || pst.deferred))
        fprintf(f, "preemption (decision 0147): slice = %" PRIu64 " indirect calls = %" PRIu64 " ticks; slices %" PRIu64 ", skipped inside a callback %" PRIu64 ", switches %" PRIu64 ", progress %" PRIu64 "\n",
                slice_dispatches, slice_ticks, pst.slices, pst.deferred, pst.switches, ss_progress_count);
}

void ss_thread_report(FILE *f)
{
    report_threads(f);
    report_preempt(f);
    if (ss_win_report) ss_win_report(f);
}

/* Stops by name; the message carries the whole thread table (and the window table when ss_win.c is linked). */
static void stop_report(const char *api, const char *head) __attribute__((noreturn));
static void stop_report(const char *api, const char *head)
{
    char *buf = NULL;
    size_t len = 0;
    FILE *m = open_memstream(&buf, &len);
    char why[6000];

    if (m) {
        report_threads(m);
        report_preempt(m);
        if (ss_win_report) ss_win_report(m);
        fclose(m);
        snprintf(why, sizeof why, "%s\n%s", head, buf ? buf : "");
        free(buf);
    } else {
        snprintf(why, sizeof why, "%s", head);
    }
    ss_stop(api, why);
}

static int is_input_wait(const thr *t)
{
    if (t->state != T_WAITING) return 0;
    if (t->w.kind == W_MSG_GET || t->w.kind == W_MSG_WAIT) return 1;
    return t->w.kind == W_OBJECTS && t->w.msg && (t->w.mask & ~SS_QS_SENDMESSAGE) != 0;
}

static int next_deadline(uint64_t *out)
{
    unsigned i;
    int found = 0;

    for (i = 0; i < nthr; i++) {
        const thr *t = &T[i];

        if (t->is_os || t->state != T_WAITING) continue;
        if (t->w.has_deadline) {
            if (!found || t->w.deadline < *out) *out = t->w.deadline;
            found = 1;
        }
        /* decision 0123: a thread that waits for a message (GetMessage, WaitMessage, MsgWait with input) is also woken by the due time of one of its window timers (SetTimer) */
        if ((t->w.kind == W_MSG_GET || t->w.kind == W_MSG_WAIT || (t->w.kind == W_OBJECTS && t->w.msg)) && ss_win_next_timer_tick) {
            uint64_t due = ss_win_next_timer_tick(t->idx);

            if (due != 0 && (!found || due < *out)) {
                *out = due;
                found = 1;
            }
        }
    }
    if (ss_audio_next_tick) {
        uint64_t due;

        if (ss_audio_next_tick(&due) && (!found || due < *out)) {
            *out = due;
            found = 1;
        }
    }
    return found;
}

/* Issue #2970: a thread that waits for a critical section is woken only by the thread that holds it, and the holder has to run to leave it. Root cause, measured on 4k-dpr2 (run 51501668854,
 * artifact 17736987823): T[0] waited 62 s for the section 0x16b6aa8 that T[5] owned, while T[1..3] (depth 1, no progress slice) spun in ss_loop_slice for 45 s of wall time. The rotation of
 * decision 0122 gives the holder one turn in as many as the ready threads that spin, so the waiter waits about that many times the holder's processor time. Fix: while a waiter exists and its
 * holder is ready, the holder takes every other turn of the rotation: it runs in place of the thread that the rotation picked, and cs_passed (that thread) runs right after it (see schedule_ex).
 * The wait is then about twice the holder's processor time, whatever the number of spinners, and the other ready threads keep their order. A ready thread of a higher priority still runs first. */
static int cs_donee = -1;   /* the holder that took the turn of the rotation (-1: none) */
static int cs_passed = -1;  /* the thread that the rotation would have run instead of cs_donee; it runs right after cs_donee */

/* One holder per decision: the holder of the first waiter in table order whose holder is ready. While that holder is ready, a second ready holder (of another section that a waiter
 * awaits) gets no turn from this rule: the scheduler does not rank the sections. The scenario of issue #2970 waits for one section. */
static int cs_holder_ready(void)
{
    unsigned i;

    if (wait_cnt_cs == 0) return -1;
    for (i = 0; i < nthr; i++) {
        const thr *w = &T[i];
        int owner;

        if (w->is_os || w->state != T_WAITING || w->w.kind != W_CS) continue;
        owner = ss_sys_cs_owner(w->w.cs_addr);
        if (owner >= 0 && (unsigned)owner < nthr && (unsigned)owner != cur && !T[owner].is_os && T[owner].state == T_READY && T[owner].suspend == 0) return owner;
    }
    return -1;
}

/* The caller made `cur` WAITING, DONE or (a yield, or the end of a slice) READY. Returns when `cur` runs again: 1 when another thread ran in between, 0 when not.
 * Decision 0234 (mt3): with `slice` set the caller is a thread that is still running whose time slice has ended (ss_progress_slice): Learn "Scheduling Priorities" lets it go on unless a thread of the same or a higher priority is ready.
 * A thread that gives the processor up itself (Sleep(0), SwitchToThread: Learn Sleep "relinquish the remainder of its time slice to any other thread that is ready to run") or that waits goes to the ready thread of the highest priority. */
static int ui_turn_active;
static uint64_t ui_turn_until, ui_turn_cooldown;
static double ui_turn_start_ms, ui_turn_until_ms, ui_turn_cooldown_ms;
static double ui_turn_active_min_cd_ms, ui_turn_active_ratio, ui_turn_active_max_cd_ms;
#define UI_TURN_BUDGET_TICKS     20000u  /* 2.0 ms virtual fallback (native) */
#define UI_TURN_COOLDOWN_TICKS   20000u  /* 2.0 ms virtual fallback (native) */
#define UI_TURN_MIN_COOLDOWN_MS  0.4     /* do not arm cooldown for sub-0.4ms quick input/DwmFlush wakes */

static uint64_t ablk_gen;
static double ablk_ms, ablk_est_ms = 25.0, ablk_peak_ms = 28.0, ablk_last_ms = -1.0;
static int ablk_running;

static void audio_block_update(double now_ms, int audio_running)
{
    uint64_t g;

    if (now_ms < 0.0) return;
    if (ablk_running && ablk_last_ms >= 0.0 && now_ms > ablk_last_ms) {
        double dt = now_ms - ablk_last_ms;
        if (dt < 400.0) ablk_ms += dt;
    }
    g = ss_audio_unlock_gen ? ss_audio_unlock_gen() : 0u;
    if (g != ablk_gen) {
        if (ablk_gen != 0u && ablk_ms > 2.0) {
            ablk_est_ms = ablk_est_ms * 0.80 + ablk_ms * 0.20;
            if (ablk_est_ms < 12.0) ablk_est_ms = 12.0;
            if (ablk_est_ms > 85.0) ablk_est_ms = 85.0;
            if (ablk_ms > ablk_peak_ms) ablk_peak_ms = ablk_ms;
            else ablk_peak_ms = ablk_peak_ms * 0.95 + ablk_ms * 0.05;
            if (ablk_peak_ms < 16.0) ablk_peak_ms = 16.0;
            if (ablk_peak_ms > 95.0) ablk_peak_ms = 95.0;
        }
        ablk_gen = g;
        ablk_ms = 0.0;
    }
    ablk_running = audio_running;
    ablk_last_ms = now_ms;
}

static double audio_headroom_ms(double now_ms)
{
    double slack, est, rem;

    (void)now_ms;
    if (!ss_audio_slack_ms) return (ss_audio_has_slack && ss_audio_has_slack()) ? 30.0 : -1.0;
    slack = ss_audio_slack_ms();
    if (slack >= 1e8) return 1e9;
    if (slack < 22.0) return -1.0;
    est = ablk_est_ms * 1.15;
    if (ablk_peak_ms > est) est = ablk_peak_ms;
    rem = (ablk_ms < est) ? (est - ablk_ms) : 10.0;
    if (rem < 10.0) rem = 10.0;
    return slack - (rem + 12.0);
}

static void pick_ui_pacing(double headroom_ms, double *budget_ms, double *min_cd_ms, double *ratio, double *max_cd_ms)
{
    if (headroom_ms >= 20.0) {
        *budget_ms = 4.2;
        *min_cd_ms = 0.6;
        *ratio = 0.65;
        *max_cd_ms = 2.8;
    } else if (headroom_ms >= 8.0) {
        *budget_ms = 3.6;
        *min_cd_ms = 1.4;
        *ratio = 1.65;
        *max_cd_ms = 7.0;
    } else {
        *budget_ms = 2.4;
        *min_cd_ms = 2.0;
        *ratio = 2.20;
        *max_cd_ms = 8.0;
    }
}

static void arm_ui_cooldown(double now_ms)
{
    if (now_ms >= 0.0) {
        double ui_used = now_ms - ui_turn_start_ms;
        double min_cd = ui_turn_active_min_cd_ms > 0.0 ? ui_turn_active_min_cd_ms : 0.6;
        double ratio = ui_turn_active_ratio > 0.0 ? ui_turn_active_ratio : 0.65;
        double max_cd = ui_turn_active_max_cd_ms > 0.0 ? ui_turn_active_max_cd_ms : 2.8;
        double cd = ui_used > 0.0 ? ui_used * ratio : min_cd;
        if (cd < min_cd) cd = min_cd;
        if (cd > max_cd) cd = max_cd;
        ui_turn_cooldown_ms = now_ms + cd;
    } else {
        ui_turn_cooldown = now_ticks() + UI_TURN_COOLDOWN_TICKS;
    }
}

static int vclock_wall_init;
static double vclock_wall0, vclock_last_ms, last_sched_ms = -1e9;
static double deep_poll_ms = -1e9;
static double low_prio_last_ms = -1e9;
static double low_prio_until_ms = -1e9;
static uint64_t vclock_ticks0;

static void vclock_wall_after_idle(double now_ms, int keep_anchor)
{
    uint64_t now;
    double max_gap;

    if (now_ms < 0.0) return;
    now = now_ticks();
    max_gap = boot_idle_seen ? 1000.0 : 200.0;
    if (!keep_anchor || !vclock_wall_init || now_ms < vclock_last_ms || now_ms - vclock_last_ms > max_gap) {
        vclock_wall_init = 1;
        vclock_wall0 = now_ms;
        vclock_last_ms = now_ms;
        vclock_ticks0 = now;
        return;
    }
    {
        double dt = now_ms - vclock_wall0;
        uint64_t expected = dt > 0.0 ? vclock_ticks0 + (uint64_t)(dt * (double)SS_TICKS_PER_MS) : vclock_ticks0;

        if (now > expected || expected > now + 3u * SS_TICKS_PER_MS) {
            vclock_wall0 = now_ms;
            vclock_ticks0 = now;
        }
        vclock_last_ms = now_ms;
    }
}

static void vclock_wall_sync(double now_ms)
{
    double dt, max_gap;
    uint64_t now, target;

    if (now_ms < 0.0) return;
    if (!ss_thread_wall_paced()) {
        vclock_wall_init = 0;
        return;
    }
    now = now_ticks();
    if (!vclock_wall_init) {
        vclock_wall_init = 1;
        vclock_wall0 = now_ms;
        vclock_last_ms = now_ms;
        vclock_ticks0 = now;
        return;
    }
    max_gap = boot_idle_seen ? 1000.0 : 200.0;
    if (now_ms < vclock_last_ms || now_ms - vclock_last_ms > max_gap) {
        vclock_wall0 = now_ms;
        vclock_last_ms = now_ms;
        vclock_ticks0 = now;
        return;
    }
    vclock_last_ms = now_ms;
    dt = now_ms - vclock_wall0;
    if (dt <= 0.0) return;
    target = vclock_ticks0 + (uint64_t)(dt * (double)SS_TICKS_PER_MS);
    if (target > now) {
        ss_sys_clock_advance_to(target);
    } else if (now > target + 1u * SS_TICKS_PER_MS) {
        vclock_wall0 = now_ms;
        vclock_ticks0 = now;
        return;
    }
    if (dt > 60000.0) {
        vclock_wall0 = now_ms;
        vclock_ticks0 = now_ticks();
    }
}

/* Issue #2694: the boot diagnosis, while no idle has been seen. One line "boot-sched:" goes to stderr at the first scheduler point, when ss_audio_paced() changes, and when the virtual clock has moved 1000 ms since
 * the last line; at most BOOT_SCHED_LINES lines per run. The counters only add integers (the real time of the waits in microseconds). Nothing here changes a decision. The line does not start with "fle: ": the harness reads the newest of those as the
 * engine's stop reason (app/src/engine/hz.ts). */
#define BOOT_SCHED_LINES 64u
static unsigned boot_sched_lines;
static int boot_sched_paced = -1;
static uint64_t boot_sched_next;
static uint64_t boot_sched_waits, boot_sched_wait_us, boot_sched_mindt_skips;
static uint64_t boot_sched_lowprio_turns, boot_sched_lowprio_gate_closed;

static const char *boot_sched_state_of(int state, const thr *t)
{
    switch (state) {
    case T_READY: return t->suspend ? "suspended" : t->started ? "ready" : "new";
    case T_RUNNING: return "running";
    case T_WAITING: return "waiting";
    default: return "done";
    }
}

static const char *boot_sched_state(const thr *t)
{
    return boot_sched_state_of(t->state, t);
}

/* Issue #3030: the accounting behind the acct and T0 wait fields of boot_sched_note. While no idle has been seen, each scheduler point charges the whole microseconds of the wall clock (ss_audio_now_ms)
 * since the previous point to the thread that was running (cur), and keeps the deepest callback depth of that thread. An audio wait is charged to the thread that made it. The counters only add integers. */
static int boot_acct_on;
static uint64_t boot_acct_us;

static void boot_acct_point(double now_ms)
{
    uint64_t us;
    unsigned depth;

    if (boot_idle_seen) return;
    depth = ss_callback_depth();
    if (depth > T[cur].depth_max) T[cur].depth_max = depth;
    if (now_ms < 0.0) {
        boot_acct_on = 0;
        return;
    }
    us = (uint64_t)(now_ms * 1000.0 + 0.5);
    /* The clock does not go back (ss_audio_now_ms): a step back is not charged, so the sum would differ from the advance */
    if (boot_acct_on && us >= boot_acct_us) T[cur].wall_us += us - boot_acct_us;
    boot_acct_on = 1;
    boot_acct_us = us;
}

static const char *boot_sched_wkind(int kind)
{
    static const char *const names[] = { "W_NONE", "W_SLEEP", "W_OBJECTS", "W_MSG_GET", "W_MSG_WAIT", "W_CS", "W_SENT", "W_SUSPEND", "W_CV" };

    return (unsigned)kind < sizeof names / sizeof names[0] ? names[kind] : "W_?";
}

/* Issue #3194: the object that a wait names: the section of W_CS, the variable of W_CV, the first handle of W_OBJECTS, the filter window of W_MSG_GET (0 for the others). */
static uint64_t boot_sched_wobj(const twait *w)
{
    if (w->kind == W_CS) return w->cs_addr;
    if (w->kind == W_CV) return w->cv_addr;
    if (w->kind == W_OBJECTS) return w->n ? w->h[0] : 0;
    if (w->kind == W_MSG_GET) return w->fhwnd;
    return 0;
}

/* Issue #3194: the guest word at rsp, read only inside the stack of the thread whose TEB is teb (0 when that is not known). The lifted code keeps no pc: at a call into the runtime
 * this word is the return address of that call, in a loop it is a word of the frame. */
static uint64_t boot_stack_word(const uint8_t *teb, uint64_t rsp)
{
    uint64_t limit = 0, base = 0;

    if (!teb || rsp < 0x10000u) return 0;
    memcpy(&limit, teb + SS_TEB_STACKLIMIT, sizeof limit);
    memcpy(&base, teb + SS_TEB_STACKBASE, sizeof base);
    if (!limit || rsp < limit || rsp >= base || base - rsp < 8u) return 0;
    return ss_ld(rsp, 8);
}

/* Issue #3194: the guest word at the stack pointer of thread i (its saved rsp, or R[4] for the running thread). 0 when the thread is done or the word is not known. */
static uint64_t boot_sched_word(unsigned i)
{
    if (T[i].state == T_DONE) return 0;
    return boot_stack_word(i ? T[i].teb : ss_teb, i == cur ? R[4] : T[i].g.r[4]);
}

/* Issue #3266: the return address of the host call that the running thread is in (boot_stack_word of its R[4]), 0 when it is not known. ss_sys.c takes it for the section that an OS
 * worker takes; it only reads. */
uint64_t ss_thread_call_pc(void)
{
    return boot_stack_word(cur ? T[cur].teb : ss_teb, R[4]);
}

/* Issue #3219: the wait that each OS worker is in, by guest index (ss_thread_current), read by boot_sched_note only. A worker records its wait before the blocking futex call and clears it after
 * the call, with __atomic accesses; it makes no libc call and takes no lock. */
static uint32_t os_wait_kind[SS_THREAD_MAX];
static uint64_t os_wait_obj[SS_THREAD_MAX];
static const char *os_wait_api[SS_THREAD_MAX];
/* Issue #3266: the return address and the kind of the latest OS wait that each OS worker entered. The end clears os_wait_kind only, so these keep the last wait for the boot-sched line;
 * a worker that never waited has 0 and SS_OS_WAIT_NONE. They describe the wait only: the latest sys import call is os_host_pc / os_host_api. */
static uint64_t os_wait_pc[SS_THREAD_MAX];
static uint32_t os_wait_last[SS_THREAD_MAX];
/* Issue #3266: the return address and the name of the latest sys import call (ss_sys.c, ss_sys_check_thread) that each OS worker made. The pc is stored before the name, so a read
 * during a call can pair the pc of that call with the name of the call before it; this is diagnostic only. A worker that made no such call has 0 and NULL. */
static uint64_t os_host_pc[SS_THREAD_MAX];
static const char *os_host_api[SS_THREAD_MAX];
/* Issue #3393: the phase of each OS worker (by guest index), for boot_sched_note only: guest (its Wasm code), host (inside a sys import, ss_sys.c), wait (inside an OS wait) or js (inside a
 * blocking JS call), with the tick at which that phase began, and the counts of the sys imports entered, the OS waits entered and the returns to the guest (a poll of ss_thread_switch included).
 * The worker writes them with __atomic stores and makes no libc call. os_host_depth counts the sys imports that the worker is in (an import may call another), per worker. */
enum { OS_PHASE_GUEST = 0, OS_PHASE_HOST, OS_PHASE_WAIT, OS_PHASE_JS };
static uint32_t os_phase[SS_THREAD_MAX];
static uint64_t os_phase_since_ticks[SS_THREAD_MAX];
static uint64_t os_host_calls[SS_THREAD_MAX];
static uint64_t os_wait_cnt[SS_THREAD_MAX];
static uint64_t os_guest_resumes[SS_THREAD_MAX];
static _Thread_local unsigned os_host_depth;

static const char *os_phase_name(uint32_t phase)
{
    static const char *const names[] = { "guest", "host", "wait", "js" };

    return phase < sizeof names / sizeof names[0] ? names[phase] : "?";
}

/* Issue #3393: the worker enters `phase` now. The tick is stored before the phase, so a reader that sees the phase sees its tick too. A return to the guest counts as a resume. */
static void os_phase_set(unsigned me, uint32_t phase)
{
    if (phase == OS_PHASE_GUEST && __atomic_load_n(&os_phase[me], __ATOMIC_RELAXED) != OS_PHASE_GUEST) __atomic_fetch_add(&os_guest_resumes[me], 1, __ATOMIC_RELAXED);
    __atomic_store_n(&os_phase_since_ticks[me], now_ticks(), __ATOMIC_RELAXED);
    __atomic_store_n(&os_phase[me], phase, __ATOMIC_RELEASE);
}

/* Issue #3393: the worker leaves a wait or a JS call: it is back in the sys import that it is in, or in the guest when it is in none. */
static void os_phase_back(unsigned me)
{
    os_phase_set(me, os_host_depth ? OS_PHASE_HOST : OS_PHASE_GUEST);
}

void ss_thread_host_note(const char *api)
{
    unsigned me = ss_thread_current();

    if (!ss_is_os_worker || me >= SS_THREAD_MAX) return;
    __atomic_store_n(&os_host_pc[me], ss_thread_call_pc(), __ATOMIC_RELAXED);
    __atomic_store_n(&os_host_api[me], api, __ATOMIC_RELAXED);
    __atomic_fetch_add(&os_host_calls[me], 1, __ATOMIC_RELAXED);
    os_host_depth++;
    os_phase_set(me, OS_PHASE_HOST);
}

/* Issue #3407: the argument is stored before the name, so a reader that sees the name sees an argument of that call or a later one (diagnostic only). */
void ss_thread_sys_note(const char *api, uint64_t arg)
{
    unsigned me = ss_thread_current();

    if (me >= SS_THREAD_MAX) return;
    __atomic_store_n(&T[me].sys_arg, arg, __ATOMIC_RELAXED);
    __atomic_store_n(&T[me].sys_api, api, __ATOMIC_RELEASE);
}

void ss_thread_host_leave(void)
{
    unsigned me = ss_thread_current();

    if (!os_host_depth) return;
    os_host_depth--;
    if (me < SS_THREAD_MAX) os_phase_back(me);
}

void ss_thread_js_enter(void)
{
    unsigned me = ss_thread_current();

    if (!ss_is_os_worker || me >= SS_THREAD_MAX) return;
    os_phase_set(me, OS_PHASE_JS);
}

void ss_thread_js_leave(void)
{
    unsigned me = ss_thread_current();

    if (!ss_is_os_worker || me >= SS_THREAD_MAX) return;
    os_phase_back(me);
}

void ss_thread_os_wait_begin(unsigned kind, uint64_t obj, const char *api)
{
    unsigned me = ss_thread_current();

    if (!ss_is_os_worker || me >= SS_THREAD_MAX) return;
    __atomic_store_n(&os_wait_pc[me], ss_thread_call_pc(), __ATOMIC_RELAXED);
    __atomic_store_n(&os_wait_last[me], kind, __ATOMIC_RELAXED);
    __atomic_store_n(&os_wait_obj[me], obj, __ATOMIC_RELAXED);
    __atomic_store_n(&os_wait_api[me], api, __ATOMIC_RELAXED);
    __atomic_fetch_add(&os_wait_cnt[me], 1, __ATOMIC_RELAXED);
    os_phase_set(me, OS_PHASE_WAIT);
    __atomic_store_n(&os_wait_kind[me], kind, __ATOMIC_RELEASE);
}

void ss_thread_os_wait_end(void)
{
    unsigned me = ss_thread_current();

    if (!ss_is_os_worker || me >= SS_THREAD_MAX) return;
    __atomic_store_n(&os_wait_kind[me], SS_OS_WAIT_NONE, __ATOMIC_RELEASE);
    os_phase_back(me);
}

/* Issue #3219: the name of an OS wait in the boot-sched line (its kind and object; for a sent message the API name). Returns the length written, 0 for no wait. */
static size_t os_wait_label(char *buf, size_t n, uint32_t kind, uint64_t obj, const char *api)
{
    switch (kind) {
    case SS_OS_WAIT_CS: return (size_t)snprintf(buf, n, "cs:0x%" PRIx64, obj);
    case SS_OS_WAIT_SRW: return (size_t)snprintf(buf, n, "srw:0x%" PRIx64, obj);
    case SS_OS_WAIT_SENT: return (size_t)snprintf(buf, n, "sent:%s", api ? api : "?");
    case SS_OS_WAIT_OBJECTS: return (size_t)snprintf(buf, n, "objects:0x%" PRIx64, obj);
    case SS_OS_WAIT_MUTEX: return (size_t)snprintf(buf, n, "mutex");
    case SS_OS_WAIT_EVENT: return (size_t)snprintf(buf, n, "event");
    case SS_OS_WAIT_LDR: return (size_t)snprintf(buf, n, "ldr");
    case SS_OS_WAIT_SLEEP: return (size_t)snprintf(buf, n, "sleep");
    case SS_OS_WAIT_CV: return (size_t)snprintf(buf, n, "cv:0x%" PRIx64, obj);
    default: return 0;
    }
}

/* Issue #3407: the bytes budgeted for one spin entry. The longest entry is 85 bytes: " 255:0x" (7), the pc (16 digits), "(", the longest sys import name (37), ",arg=0x" (7), the argument (16 digits), ")". */
#define BOOT_SCHED_SPIN_ENTRY 96u

static void boot_sched_note(double now_ms)
{
    char list[2048], acct[2048], wait0[400], cs[1024], spin[SS_THREAD_MAX * BOOT_SCHED_SPIN_ENTRY], osw[512], oh[1024];
    size_t k = 0, a = 0, c = 0, p = 0, q = 0, ohn = 0;
    unsigned char oh_seen[SS_THREAD_MAX] = { 0 };
    unsigned i, more = 0;
    int paced;
    uint64_t now = now_ticks();

    if (boot_sched_lines >= BOOT_SCHED_LINES) return;
    paced = ss_audio_paced ? ss_audio_paced() : 0;
    if (boot_sched_lines && paced == boot_sched_paced && now < boot_sched_next) return;
    boot_sched_lines++;
    boot_sched_paced = paced;
    boot_sched_next = now + 1000u * SS_TICKS_PER_MS;
    list[0] = 0;
    for (i = 0; i < nthr && k + 64u < sizeof list; i++)
        k += (size_t)snprintf(list + k, sizeof list - k, " %u:%d:%s:%" PRIu64, i, (int)prio_of(i), boot_sched_state(&T[i]), T[i].slices);
    if (i < nthr) snprintf(list + k, sizeof list - k, " +%u more", nthr - i);
    acct[0] = 0;
    for (i = 0; i < nthr && a + 80u < sizeof acct; i++)
        a += (size_t)snprintf(acct + a, sizeof acct - a, " %u:%" PRIu64 ":%u:%" PRIu64, i, T[i].wall_us, T[i].depth_max, T[i].loop_slices);
    if (i < nthr) snprintf(acct + a, sizeof acct - a, " +%u more", nthr - i);
    if (T[0].state == T_WAITING) describe_wait(&T[0], wait0, sizeof wait0);
    else snprintf(wait0, sizeof wait0, "none (%s)", boot_sched_state(&T[0]));
    cs[0] = 0;
    oh[0] = 0;
    for (i = 0; i < nthr && c + 200u < sizeof cs; i++) {
        const thr *w = &T[i];
        int os_held = 0, owner;
        uint64_t acq_pc = 0;

        if (w->is_os || w->state != T_WAITING || w->w.kind != W_CS) continue;
        owner = ss_sys_cs_holder(w->w.cs_addr, &os_held, &acq_pc);
        c += (size_t)snprintf(cs + c, sizeof cs - c, " %u:cs=0x%" PRIx64 ",owner_tid=%d,owner_os=%d", i, w->w.cs_addr, owner, os_held);
        if (owner >= 0 && (unsigned)owner < nthr && !os_held) {
            const thr *h = &T[owner];
            int waiting = h->state == T_WAITING;

            c += (size_t)snprintf(cs + c, sizeof cs - c, ",h_state=%s,h_wkind=%s,h_wobj=0x%" PRIx64 ",h_pc=0x%" PRIx64, boot_sched_state(h),
                                  boot_sched_wkind(waiting ? h->w.kind : W_NONE), waiting ? boot_sched_wobj(&h->w) : (uint64_t)0, boot_sched_word((unsigned)owner));
        }
        if (owner >= 0 && (unsigned)owner < nthr && os_held && !oh_seen[owner] && ohn + 400u < sizeof oh) {
            const thr *h = &T[owner];
            /* one read of the state, so that alive, exited and state agree when the OS worker ends meanwhile */
            int st = __atomic_load_n(&h->state, __ATOMIC_ACQUIRE);
            uint32_t kind = __atomic_load_n(&os_wait_last[owner], __ATOMIC_RELAXED);
            uint64_t opc = __atomic_load_n(&os_wait_pc[owner], __ATOMIC_RELAXED);
            uint64_t obj = __atomic_load_n(&os_wait_obj[owner], __ATOMIC_RELAXED);
            const char *api = __atomic_load_n(&os_wait_api[owner], __ATOMIC_RELAXED);
            uint64_t hpc = __atomic_load_n(&os_host_pc[owner], __ATOMIC_RELAXED);
            const char *hapi = __atomic_load_n(&os_host_api[owner], __ATOMIC_RELAXED);
            uint32_t ph = __atomic_load_n(&os_phase[owner], __ATOMIC_ACQUIRE);
            uint64_t since = __atomic_load_n(&os_phase_since_ticks[owner], __ATOMIC_RELAXED);
            uint64_t hcalls = __atomic_load_n(&os_host_calls[owner], __ATOMIC_RELAXED);
            uint64_t wcnt = __atomic_load_n(&os_wait_cnt[owner], __ATOMIC_RELAXED);
            uint64_t resumes = __atomic_load_n(&os_guest_resumes[owner], __ATOMIC_RELAXED);
            uint64_t phase_ms = now > since ? (now - since) / SS_TICKS_PER_MS : 0;
            char last[96];

            oh_seen[owner] = 1;
            if (ohn == 0) ohn = (size_t)snprintf(oh, sizeof oh, "; os_holder:");
            if (os_wait_label(last, sizeof last, kind, obj, api) == 0) snprintf(last, sizeof last, "none");
            ohn += (size_t)snprintf(oh + ohn, sizeof oh - ohn,
                                    " %d:start_pc=0x%" PRIx64 ",last_pc=0x%" PRIx64 ",last_import=%s,last_wait_pc=0x%" PRIx64 ",last_wait=%s,alive=%d,exited=%d,state=%s,acq_pc=0x%" PRIx64
                                    ",phase=%s,phase_ms=%" PRIu64 ",host_calls=%" PRIu64 ",wait_cnt=%" PRIu64 ",resumes=%" PRIu64,
                                    owner, h->start, hpc, hapi ? hapi : "none", opc, last, st != T_DONE, st == T_DONE, boot_sched_state_of(st, h), acq_pc,
                                    os_phase_name(ph), phase_ms, hcalls, wcnt, resumes);
        }
    }
    if (c == 0) snprintf(cs, sizeof cs, " none");
    /* Issue #3407: each spinning thread also names the sys import it entered last and that call's first argument (api=none,arg=0x0 before any); the pc alone does not show what it waits for. */
    spin[0] = 0;
    for (i = 0; i < nthr; i++) {
        const char *api;
        uint64_t arg = 0;

        if (T[i].state == T_DONE || T[i].slices != 0 || T[i].loop_slices == 0) continue;
        if (p + BOOT_SCHED_SPIN_ENTRY >= sizeof spin) {
            more++;
            continue;
        }
        api = __atomic_load_n(&T[i].sys_api, __ATOMIC_ACQUIRE);
        if (api) arg = __atomic_load_n(&T[i].sys_arg, __ATOMIC_RELAXED);
        p += (size_t)snprintf(spin + p, sizeof spin - p, " %u:0x%" PRIx64 "(%s,arg=0x%" PRIx64 ")", i, boot_sched_word(i), api ? api : "none", arg);
    }
    if (more) p += (size_t)snprintf(spin + p, sizeof spin - p, " +%u more", more);
    if (p == 0) snprintf(spin, sizeof spin, " none");
    osw[0] = 0;
    for (i = 0; i < nthr && q + 96u < sizeof osw; i++) {
        uint32_t kind = __atomic_load_n(&os_wait_kind[i], __ATOMIC_ACQUIRE);
        uint64_t obj = __atomic_load_n(&os_wait_obj[i], __ATOMIC_RELAXED);
        const char *api = __atomic_load_n(&os_wait_api[i], __ATOMIC_RELAXED);

        if (kind == SS_OS_WAIT_NONE) continue;
        q += (size_t)snprintf(osw + q, sizeof osw - q, " %u=", i);
        q += os_wait_label(osw + q, sizeof osw - q, kind, obj, api);
    }
    if (q == 0) snprintf(osw, sizeof osw, " none");
    fprintf(stderr, "boot-sched: vclock %" PRIu64 " ms, audio %.1f ms, paced %d, running thread %u, waits %" PRIu64 " (%.1f ms real), min_dt skips %" PRIu64 ", low turns %" PRIu64 ", low gate closed %" PRIu64 "; threads index:priority:state:slices%s; acct index:wall_us:depth:loop_slices%s; T0 wait: %s; cs donee=%d ready_ret=%d waiters:%s; spin pc:%s; os_wait:%s%s\n",
            now / SS_TICKS_PER_MS, now_ms, paced, cur, boot_sched_waits, (double)boot_sched_wait_us / 1000.0, boot_sched_mindt_skips, boot_sched_lowprio_turns, boot_sched_lowprio_gate_closed, list, acct, wait0,
            cs_donee, cs_holder_ready(), cs, spin, osw, oh);
}

static int schedule_ex(int slice)
{
    for (;;) {
        int o;
        uint64_t dl;
        double now_ms, headroom;
        uint32_t cseq = __atomic_load_n(&coop_wake_seq, __ATOMIC_SEQ_CST);
        int cs_pick = -1, cs_rest = -1;   /* Issue #2970: the holder that this decision gives the turn to, and the thread the rotation picked instead */
        int cs_turn = 0;                  /* Issue #3440: the section rule has chosen the candidate, so the spinner rule (spin_turn_rule) leaves it */

        /* A thread that is ending makes no libc call here: reap frees the place of an OS worker, and that free may wait for a lock held by a parked thread. The next thread reaps in free_pending. */
        if (!is_finishing(&T[cur])) reap_os_threads();

#if defined(__EMSCRIPTEN__) || defined(SS_RING_POLL_HOOK)
        if (ss_input_ring_poll) ss_input_ring_poll();
        if (ss_winmm_midi_in_poll) ss_winmm_midi_in_poll();
#endif
        now_ms = ss_audio_now_ms ? ss_audio_now_ms() : -1.0;
        boot_wall_clock = now_ms >= 0.0;
        if (now_ms >= 0.0) last_sched_ms = now_ms;
        boot_acct_point(now_ms);
        if (!boot_idle_seen) boot_sched_note(now_ms);
        audio_block_update(now_ms, cur != 0 && !T[cur].is_dwm && prio_of(cur) > 0);
        vclock_wall_sync(now_ms);
        /* decision 0280 (PROVISIONAL): the host's input ring is read at every scheduler point, so that an input need not wait for the engine's idle */
        poll_waiters();
        headroom = audio_headroom_ms(now_ms);
        if (ui_turn_active) {
            if (headroom <= 0.0) {
                ui_turn_active = 0;
            } else if ((now_ms >= 0.0 ? now_ms >= ui_turn_until_ms : now_ticks() >= ui_turn_until) ||
                       (cur == 0 && T[0].state == T_WAITING && is_input_wait(&T[0]))) {
                int arm_cd = now_ms < 0.0 || now_ms >= ui_turn_until_ms || (now_ms - ui_turn_start_ms) >= UI_TURN_MIN_COOLDOWN_MS;
                ui_turn_active = 0;
                if (arm_cd) arm_ui_cooldown(now_ms);
            }
        }
        if (!ui_turn_active && slice && prio_of(cur) > 0 && !is_ui_thread(cur) &&
            headroom > 0.0 &&
            (now_ms >= 0.0 ? now_ms >= ui_turn_cooldown_ms : now_ticks() >= ui_turn_cooldown) &&
            pick_other_ui() >= 0) {
            double budget_ms = 4.2, min_cd_ms = 0.6, ratio = 0.65, max_cd_ms = 2.8;

            pick_ui_pacing(headroom, &budget_ms, &min_cd_ms, &ratio, &max_cd_ms);
            ui_turn_active = 1;
            ui_turn_active_min_cd_ms = min_cd_ms;
            ui_turn_active_ratio = ratio;
            ui_turn_active_max_cd_ms = max_cd_ms;
            if (now_ms >= 0.0) {
                ui_turn_start_ms = now_ms;
                ui_turn_until_ms = now_ms + budget_ms;
            } else {
                ui_turn_until = now_ticks() + UI_TURN_BUDGET_TICKS;
            }
        }
        if (ui_turn_active) {
            int uo = pick_other_ui();

            if (uo >= 0 && !(slice && is_ui_turn_eligible(cur) && prio_of((unsigned)uo) < prio_of(cur))) {
                ablk_running = (uo != 0 && !T[(unsigned)uo].is_dwm && prio_of((unsigned)uo) > 0);
                ablk_last_ms = now_ms;
                switch_to((unsigned)uo);
                return 1;
            }
            if (is_ui_turn_eligible(cur) && T[cur].state == T_READY && T[cur].suspend == 0) {
                T[cur].state = T_RUNNING;
                return 0;
            }
            {
                int arm_cd = now_ms < 0.0 || (now_ms - ui_turn_start_ms) >= UI_TURN_MIN_COOLDOWN_MS;
                ui_turn_active = 0;
                if (arm_cd) arm_ui_cooldown(now_ms);
            }
        }
        o = pick_other();
        if (now_ms >= 0.0) {
            if (!slice && prio_of(cur) < 0) low_prio_until_ms = -1e9;
            if (slice && prio_of(cur) < 0 && now_ms < low_prio_until_ms &&
                T[cur].state == T_READY && T[cur].suspend == 0 &&
                !(o >= 0 && prio_of((unsigned)o) > 0)) {
                T[cur].state = T_RUNNING;
                return 0;
            }
        }
        if (boot_idle_seen && now_ms >= 0.0 && (!is_ui_thread(cur) || T[cur].is_dwm_timer) && prio_of(cur) <= 0 &&
            (o < 0 || (prio_of((unsigned)o) <= 0 && !is_ui_thread((unsigned)o)))) {
            int uo = pick_other_ui();
            if (uo >= 0) o = uo;
        }
        if (cs_passed >= 0 && cs_donee == (int)cur) {
            int p = cs_passed;

            cs_donee = cs_passed = -1;
            if (!T[p].is_os && T[p].state == T_READY && T[p].suspend == 0 && (o < 0 || prio_of((unsigned)p) >= prio_of((unsigned)o))) {
                o = p;
                cs_turn = 1;
            }
        } else {
            int ho = cs_holder_ready();

            if (ho >= 0 && (o < 0 || prio_of((unsigned)ho) >= prio_of((unsigned)o))) {
                cs_pick = ho;
                cs_rest = o != ho ? o : -1;
                o = ho;
                cs_turn = 1;
            }
        }
        /* Windows BalanceSetManager anti-starvation floor: rotate a 2 ms quantum every 50 ms across
         * threads that prio_of() leaves below normal, including overlays that have started drawing during boot.
         * Before the first idle, a normal best candidate also makes the floor due: normal threads that never block
         * must not starve a below-normal thread that is still needed (issue #2880). A candidate of higher priority
         * is never passed over. */
        if (slice && now_ms >= 0.0 && prio_of(cur) == 0 && o >= 0 && now_ms - low_prio_last_ms >= 50.0 &&
            (prio_of((unsigned)o) < 0 || (!boot_idle_seen && prio_of((unsigned)o) == 0))) {
            int lo = pick_other_low_rr();

            if (lo >= 0) {
                o = lo;
                low_prio_rr = (unsigned)lo;
                low_prio_last_ms = now_ms;
                low_prio_until_ms = now_ms + 2.0;
                if (!boot_idle_seen) boot_sched_lowprio_turns++;
                ablk_running = 0;
                ablk_last_ms = now_ms;
                switch_to((unsigned)o);
                return 1;
            }
        }
        if (!cs_turn) o = spin_turn_rule(o, now_ms);
        if (o >= 0 && !(slice && prio_of((unsigned)o) < prio_of(cur))) {
            ablk_running = (o != 0 && !T[(unsigned)o].is_dwm && prio_of((unsigned)o) > 0);
            ablk_last_ms = now_ms;
            if (o == cs_pick && cs_rest >= 0) {
                cs_donee = o;
                cs_passed = cs_rest;
            }
            switch_to((unsigned)o);
            return 1;
        }
        if (!boot_idle_seen && slice && now_ms >= 0.0 && prio_of(cur) == 0 && o >= 0 && prio_of((unsigned)o) < 0 &&
            now_ms - low_prio_last_ms < 50.0) {
            boot_sched_lowprio_gate_closed++;
        }
        if (T[cur].state == T_READY && T[cur].suspend == 0) {
            T[cur].state = T_RUNNING;
            return 0;
        }
        if (idle_stop && is_input_wait(&T[0]) && T[0].q.exists && T[0].q.count == 0 && !T[0].q.sent_head && !T[0].q.quit)
            stop_report("MessageLoop", "idle: the first thread waits for input with an empty queue and no other thread can run (only the virtual clock can move)");
        if (!idle_stop && ss_thread_idle_hook && is_input_wait(&T[0]) && T[0].q.exists && T[0].q.count == 0 && !T[0].q.sent_head && !T[0].q.quit) {
            uint64_t nx = 0, adv = 0;
            int hr, have = next_deadline(&nx);
            double after_ms;

            __atomic_store_n(&boot_idle_seen, 1, __ATOMIC_RELEASE);
            if (ss_warn_idle) ss_warn_idle();
            if (ss_host_on_idle) ss_host_on_idle();
            if (ss_audio_idle_begin) ss_audio_idle_begin(cur);
            audio_block_update(now_ms, 0);
            __atomic_store_n(&ss_coop_idle, 1, __ATOMIC_SEQ_CST);
            if (__atomic_load_n(&coop_wake_seq, __ATOMIC_SEQ_CST) != cseq) {
                __atomic_store_n(&ss_coop_idle, 0, __ATOMIC_RELEASE);
                continue;
            }
            hr = ss_thread_idle_hook(now_ticks(), have ? nx : 0u, &adv);
            __atomic_store_n(&ss_coop_idle, 0, __ATOMIC_RELEASE);
            if (ss_audio_idle_note) ss_audio_idle_note();
            after_ms = ss_audio_now_ms ? ss_audio_now_ms() : -1.0;
            audio_block_update(after_ms, 0);
            if (hr == 0) stop_report("MessageLoop", "idle: the host ended the wait (no event came; the session was closed)");
            if (hr == 2 && adv > now_ticks()) {
                if (have && adv > nx) adv = nx;                     /* a deadline is never skipped */
                ss_sys_clock_advance_to(adv);
            }
            vclock_wall_after_idle(after_ms, hr == 2);
            continue;
        }
        /* decision 0139: with an external audio consumer (the AudioWorklet) the idle host above has the first say (it knows the page); when it does not apply (the first thread is not waiting for input) a buffer that plays paces the clock in real time */
        if (ss_audio_paced && ss_audio_wait_until && ss_audio_paced() && next_deadline(&dl)) {
            if (dl > now_ticks()) {
                double after_ms;
                int w;

                if (ss_audio_idle_begin) ss_audio_idle_begin(cur);
                audio_block_update(now_ms, 0);
                __atomic_store_n(&ss_coop_idle, 1, __ATOMIC_SEQ_CST);
                if (__atomic_load_n(&coop_wake_seq, __ATOMIC_SEQ_CST) != cseq) {
                    __atomic_store_n(&ss_coop_idle, 0, __ATOMIC_RELEASE);
                    continue;
                }
                w = ss_audio_wait_until(dl);
                __atomic_store_n(&ss_coop_idle, 0, __ATOMIC_RELEASE);
                if (ss_audio_idle_note) ss_audio_idle_note();
                after_ms = ss_audio_now_ms ? ss_audio_now_ms() : -1.0;
                boot_sched_waits++;
                if (now_ms >= 0.0 && after_ms >= now_ms) boot_sched_wait_us += (uint64_t)((after_ms - now_ms) * 1000.0);
                audio_block_update(after_ms, 0);
                if (w == 0) stop_report("MessageLoop", "idle: the browser ended the wait (the session was closed by the page while the audio device played)");
                if (w == 1) {
                    vclock_wall_after_idle(after_ms, 0);
                    continue;   /* an input event was posted: evaluate again */
                }
                if (dl > now_ticks()) ss_sys_clock_advance_to(dl);
                vclock_wall_after_idle(after_ms, 0);
                continue;
            }
            vclock_wall_after_idle(now_ms, 0);
            continue;
        }
        if (!next_deadline(&dl)) {
            if (has_live_os_thread()) {
                if (ss_futex_wait32) (void)ss_futex_wait32(&coop_wake_seq, cseq, 2000000LL);
                continue;
            }
            stop_report("scheduler", "deadlock: no thread can run and no thread waits with a time-out (nothing can wake any of them)");
        }
        if (dl > now_ticks()) ss_sys_clock_advance_to(dl);
    }
}

static int schedule(void) { return schedule_ex(0); }

/* cur gives up the processor for the wait that begin_wait filled in. Returns when the wait is over. */
static void park(void)
{
    if (is_finishing(&T[cur])) {
        /* A thread that is ending never waits: its state stays T_DONE, and the processor goes on as in thread_finish. */
        schedule();
        ss_stop("scheduler", "a finished thread was resumed");
    }
    T[cur].state = T_WAITING;
    wait_count_add(&T[cur].w);
    T[cur].w.seq = ++wait_seq;
    schedule();
    T[cur].state = T_RUNNING;
}

/* the top of the guest stack of thread idx: the StackBase of its TEB (ss_teb for the first thread, registered by ss_teb_set_stack; the others get theirs in create_thread_core). 0 when none is registered */
static uint64_t stack_top(unsigned idx)
{
    uint8_t *teb = idx ? T[idx].teb : ss_teb;
    uint64_t top = 0;

    if (teb) memcpy(&top, teb + SS_TEB_STACKBASE, sizeof top);
    return top;
}

/* Issue #1502: the guest stack words at rsp: " rsp top-<d> stack <the 8 words from rsp>", d = top - rsp (the distance below the top of the thread's stack). rsp is not printed as an address:
 * under native the stack lies in host memory, and its address moves from run to run. The word at rsp is the return address of the call into the lifted caller */
static void words_at(char *buf, size_t n, uint64_t rsp, uint64_t top)
{
    size_t len;
    unsigned k;
    int m;

    if (n == 0) return;
    if (top && rsp <= top) m = snprintf(buf, n, " rsp top-%#llx stack", (unsigned long long)(top - rsp));
    else m = snprintf(buf, n, " rsp ? stack");
    len = (m < 0) ? 0 : ((size_t)m < n ? (size_t)m : n - 1);
    for (k = 0; k < 8u && len + 1 < n; k++) {
        m = snprintf(buf + len, n - len, " %#llx", (unsigned long long)ss_ld(rsp + 8u * k, 8));
        if (m < 0 || (size_t)m >= n - len) break;
        len += (size_t)m;
    }
}

/* Issue #1502: one "fle-event:" line for an event call while the trace is on (ss_event.c calls it through the hook; the line is written here, so ss_event.c reads no host output) */
void ss_thread_trace_event(const char *what, uint64_t h, uint32_t v)
{
    char buf[480], w[320] = "";
    int n;

    if (!trace_on) return;
    words_at(w, sizeof w, R[4], stack_top(cur));
    n = snprintf(buf, sizeof buf, "fle-event: %s %#llx %u thread %u%s\n", what, (unsigned long long)h, (unsigned)v, ss_thread_current(), w);
    if (n > 0 && (size_t)n < sizeof buf && write(2, buf, (size_t)n) < 0) { /* the line is lost; the event is the same */ }
}

/* Issue #1502: true (and the site is kept) when the running call's site differs from the thread's last traced one; only with the trace on */
static int trace_site_changed(void)
{
    uint64_t site;

    if (!trace_on) return 0;
    site = ss_ld(R[4], 8);
    if (site == T[cur].tr_site) return 0;
    T[cur].tr_site = site;
    return 1;
}

/* Issue #1502: one line per thread of the table (its state, its start address, what it waits for and its stack words) when the trace is on */
void ss_thread_trace_table(void)
{
    unsigned i;
    char buf[480], w[320];
    int n;

    if (!trace_on) return;
    for (i = 0; i < nthr; i++) {
        thr *t = &T[i];
        uint64_t rsp = i == cur ? R[4] : t->g.r[4];

        if (t->state == T_DONE) continue;
        words_at(w, sizeof w, rsp, stack_top(i));
        n = snprintf(buf, sizeof buf, "fle-thread: table %u state %d start %#llx wait %s%s\n", i, t->state, (unsigned long long)t->start,
                     t->state == T_WAITING ? t->w.api : "-", w);
        if (n > 0 && (size_t)n < sizeof buf && write(2, buf, (size_t)n) < 0) { /* the line is lost; the table is the same */ }
    }
}

static void begin_wait(int kind, const char *api, uint32_t ms)
{
    twait *w = &T[cur].w;
    char buf[480], sw[320];
    int n;

    memset(w, 0, sizeof *w);
    w->kind = kind;
    w->api = api;
    T[cur].spin_run = 0;
    if (!api || strcmp(api, "DwmFlush") != 0) T[cur].dwm_vblank_k = 0;
    if (trace_site_changed()) {   /* Issue #1502: the wait of each thread, with its kind, time-out and call site (a loop of Sleep at one site is one line; the trace is on with the window-API trace) */
        words_at(sw, sizeof sw, R[4], stack_top(cur));
        n = snprintf(buf, sizeof buf, "fle-thread: wait %s thread %u kind %d ms %u%s\n", api, cur, kind, ms, sw);
        if (n > 0 && (size_t)n < sizeof buf && write(2, buf, (size_t)n) < 0) { /* the line is lost; the wait is the same */ }
    }
    if (ms != INFINITE_ && (kind == W_SLEEP || kind == W_OBJECTS || kind == W_CV)) {
        w->has_deadline = 1;
        w->deadline = ms_deadline(ms);
    }
}

/* ---- Sleep, SwitchToThread, DwmFlush ---- */
static uint32_t os_sleep_zero;

void ss_thread_sleep(const char *api, uint32_t ms)
{
    if (ss_is_os_worker) {
        if (ms == 0) return;
        if (ss_futex_wait32) {
            ss_thread_os_wait_begin(SS_OS_WAIT_SLEEP, 0, NULL);
            if (ms == INFINITE_) {
                for (;;) (void)ss_futex_wait32(&os_sleep_zero, 0u, 100000000LL);
            }
            (void)ss_futex_wait32(&os_sleep_zero, 0u, (int64_t)ms * 1000000LL);
            ss_thread_os_wait_end();
        }
        return;
    }
    T[cur].spin_run = 0;
    if (nthr < 2) {
        if (ms == INFINITE_) ss_stop(api, "INFINITE would never return (no other thread exists)");
        ss_sys_clock_advance_to(ms_deadline(ms));
        return;
    }
    if (ms == 0) {
        if (!is_finishing(&T[cur])) T[cur].state = T_READY;
        schedule();
        if (is_finishing(&T[cur])) ss_stop("scheduler", "a finished thread was resumed");
        return;
    }
    begin_wait(W_SLEEP, api, ms);
    park();
}

int ss_thread_switch(void)
{
    int r;

    if (ss_is_os_worker) {
        unsigned me = ss_thread_current();

        if (me < SS_THREAD_MAX) __atomic_fetch_add(&os_guest_resumes[me], 1, __ATOMIC_RELAXED);
        return 0;
    }
    if (nthr < 2) return 0;
    if (!is_finishing(&T[cur])) T[cur].state = T_READY;
    r = schedule();
    if (is_finishing(&T[cur])) ss_stop("scheduler", "a finished thread was resumed");
    return r;
}

/* Issue #1578: the slice end inside a callback offers the desk's compose only while no window table is being written (ss_win_table_begin / ss_win_table_end, ss_win.c). */
static void desk_offer_in_callback(void)
{
    if (ss_desk_poll_in_callback && !(ss_win_table_writing && ss_win_table_writing())) ss_desk_poll_in_callback();
}

static int try_deep_callback_step(thr *t, unsigned depth, int count_deferred)
{
    double now_ms;

    if (ss_audio_poll_in_callback) ss_audio_poll_in_callback();
    desk_offer_in_callback();
    now_ms = ss_audio_now_ms ? ss_audio_now_ms() : -1.0;
    boot_acct_point(now_ms);
    if (now_ms >= 0.0 && ss_thread_wall_paced()) {
        double frame_ms = 1000.0 / (double)ss_display_hz();
        double ui_poll = frame_ms < 4.0 ? frame_ms : 4.0;
        double poll_interval = !is_ui_thread(cur) ? 2.0 : ui_poll;

        if (now_ms - deep_poll_ms >= poll_interval) {
            double before_poll = now_ms;

            deep_poll_ms = now_ms;
            vclock_wall_sync(now_ms);
            poll_input_ring_deep();
            poll_waiters();
            now_ms = ss_audio_now_ms ? ss_audio_now_ms() : before_poll;
            if (now_ms > before_poll) deep_poll_ms = now_ms;
        }
        /* At depth == 2 (DispatchMessageW WndProc / LoadLibraryW DllMain, never nested depth >= 3 SetWindowPos->SendMessageW),
         * allow browser-mode preemption for DwmFlush timer catch-up (TTimerThread), higher-priority threads, and UI threads over non-UI background threads. */
        if (depth == 2u) {
            /* #1881: a sub-program GUI thread makes no switch inside BeginPaint..EndPaint (the global paint count would stay raised while it is away, and the present would wait for it) */
            int painting = cur != 0 && ss_win_paint_active && ss_win_paint_active();
            int dwm = (may_dwm_preempt(cur) && !painting && !(ss_win_table_writing && ss_win_table_writing())) ? pick_other_dwm() : -1;

            if (dwm >= 0) {
                t->state = T_READY;
                switch_to((unsigned)dwm);
                if (count_deferred) pst.switches++;
                return 1;
            }
            {
                /* #1881: a higher-priority thread (the audio of P3) still preempts a painting UI thread on purpose: the paint count that it leaves raised is bounded by MID_PAINT_DEFER_MS in the worker */
                int o = pick_other();
                int low_hold = prio_of(cur) < 0 && now_ms < low_prio_until_ms;
                int uo = (boot_idle_seen && !low_hold && !is_ui_thread(cur) && prio_of(cur) <= 0) ? pick_other_ui() : -1;

                if ((o >= 0 && prio_of((unsigned)o) > prio_of(cur) && (!low_hold || prio_of((unsigned)o) > 0)) ||
                    (uo >= 0 && prio_of((unsigned)uo) >= prio_of(cur))) {
                    t->state = T_READY;
                    if (schedule_ex(1) && count_deferred) pst.switches++;
                    return 1;
                }
            }
        }
    }
    if (count_deferred) pst.deferred++;
    return 0;
}

void ss_thread_dwm_catchup(void)
{
    double now_ms, min_dt;
    int dwm;

    if (ss_is_os_worker || !preempt_armed || nthr < 2 || !may_dwm_preempt(cur)) return;
    if (T[cur].state != T_RUNNING) return;
    if (ss_callback_depth() != 2u) return;
    if (ss_win_table_writing && ss_win_table_writing()) return;
    if (cur != 0 && ss_win_paint_active && ss_win_paint_active()) return;
    if (!ss_audio_now_ms || !ss_thread_wall_paced()) return;
    now_ms = ss_audio_now_ms();
    if (now_ms < 0.0) return;
    min_dt = 1000.0 / (double)ss_display_hz();
    if (min_dt > 4.0) min_dt = 4.0;
    if (now_ms - deep_poll_ms < min_dt) return;
    deep_poll_ms = now_ms;
    vclock_wall_sync(now_ms);
    poll_waiters();
    dwm = pick_other_dwm();
    boot_acct_point(now_ms);
    if (dwm >= 0) {
        T[cur].state = T_READY;
        switch_to((unsigned)dwm);
    }
}

/* Decision 0147 (PROVISIONAL). Called by ss_dispatch (ss_dispatch.h) when ss_progress_count reaches ss_progress_limit, i.e. once per slice_dispatches indirect calls of the guest after the first CreateThread.
 * The caller is guest code (never a runtime function: ss_dispatch is reached only from lifted code and from ss_call_guest), so no runtime table is half-updated by the running thread; every register of the
 * guest is in R/X/FL ... and is saved by the switch. Inside a callback of the runtime (a window procedure under DispatchMessageW, an EnumWindows callback ...) the slice is skipped on native; in browser mode,
 * depth == 2 permits safe higher-priority audio preemption and periodic host polling without re-entering depth >= 3 layout callbacks. */
void ss_progress_slice(void)
{
    thr *t;
    unsigned depth;

    if (ss_is_os_worker) {
        ss_progress_limit = UINT64_MAX;
        return;
    }
    T[cur].spin_run = 0;
    ss_progress_limit = ss_progress_count + slice_dispatches;
    if (!preempt_armed || nthr < 2) return;
    t = &T[cur];
    if (t->state != T_RUNNING) return;
    depth = ss_callback_depth();
    if (depth > SS_PREEMPT_MAX_DEPTH) {
        (void)try_deep_callback_step(t, depth, 1);
        return;
    }
    pst.slices++;
    t->slices++;
    if (!(ss_audio_now_ms && ss_thread_wall_paced() && ss_audio_now_ms() >= 0.0)) {
        pst.ticks += slice_ticks;
        ss_sys_clock_advance_to(now_ticks() + slice_ticks);
    }
    t->state = T_READY;
    if (schedule_ex(1)) pst.switches++;
}

/* The minimum interval between two scheduler points of a loop (ss_loop_slice, ss_spin_slice) outside a callback: a point that is not yet due is skipped. */
static int loop_point_too_soon(void)
{
    if (ss_audio_now_ms && (boot_idle_seen || (ss_audio_paced && ss_audio_paced()))) {
        double now_ms = ss_audio_now_ms();
        double min_dt = (ui_turn_active || (cur != 0 && prio_of(cur) > 0)) ? 0.35 : 0.8;
        if (now_ms >= 0.0 && now_ms - last_sched_ms < min_dt) {
            boot_sched_mindt_skips++;
            return 1;
        }
    }
    return 0;
}

/* #1352: the scheduler point of a back edge of the lifted code (ss_loop_tick, ss_dispatch.h). The same rule as ss_progress_slice, but no virtual time moves: a loop that makes no indirect call
 * advances nothing (the clock moves with the progress of the indirect calls), so only the threads whose time has come are woken. Inside a callback no switch happens on native; in browser mode,
 * audio refill, periodic host polling, and safe depth == 2 higher-priority audio preemption run here. */
void ss_loop_slice(void)
{
    thr *t;
    unsigned depth;

    if (ss_is_os_worker) return;
    T[cur].loop_slices++;
    T[cur].spin_run++;
    ss_loop_limit = ss_loop_count + SS_LOOP_SLICE_BACKEDGES;
    if (!preempt_armed || nthr < 2) return;
    t = &T[cur];
    if (t->state != T_RUNNING) return;
    depth = ss_callback_depth();
    if (depth > SS_PREEMPT_MAX_DEPTH) {
        (void)try_deep_callback_step(t, depth, 0);
        return;
    }
    if (loop_point_too_soon()) return;
    t->state = T_READY;
    schedule_ex(1);
}

/* Defers cooperative slice preemption across multi-call guest initialization sequences (e.g. LoadILVideoLibrary: LoadLibraryW + GetProcAddress). */
void ss_thread_defer_slice(void)
{
    if (ss_is_os_worker || !preempt_armed || nthr < 2) return;
    ss_progress_limit = ss_progress_count + slice_dispatches;
    ss_loop_limit = ss_loop_count + SS_LOOP_SLICE_BACKEDGES;
    if (ss_audio_now_ms) {
        double now_ms = ss_audio_now_ms();
        if (now_ms >= 0.0) last_sched_ms = now_ms;
    }
}

/* #1393: the back edge of a spin-wait (ss_spin_tick, ss_dispatch.h). The thread waits for the holder of the lock it spins on, and only a ready thread can release it: the holder may
 * be preempted inside the lock, and inside a callback (depth above SS_PREEMPT_MAX_DEPTH) ss_loop_slice never gives the processor. So a spin that has run inside a callback for
 * SS_SPIN_DEEP_BACKEDGES back edges gives the processor to any ready thread (schedule(), as Sleep(0) does). Until then, inside a callback, each slice polls the audio device and the host
 * as ss_loop_slice does, so a long spin does not starve the audio. Outside a callback the spin gives the processor at each scheduler point of ss_loop_slice (the same minimum interval).
 * A spin inside a window procedure keeps the callback state of its own thread (save_ctx, load_ctx), as a wait or a Sleep there does. */
static unsigned spin_deep_left;

void ss_spin_slice(void)
{
    thr *t;
    unsigned depth;

    if (ss_is_os_worker) return;
    T[cur].spin_run++;
    depth = ss_callback_depth();
    ss_loop_limit = ss_loop_count + SS_LOOP_SLICE_BACKEDGES;
    if (!preempt_armed || nthr < 2) return;
    t = &T[cur];
    if (t->state != T_RUNNING) return;
    if (depth > SS_PREEMPT_MAX_DEPTH) {
        if (spin_deep_left == 0) spin_deep_left = SS_SPIN_DEEP_BACKEDGES;
        if (spin_deep_left > SS_LOOP_SLICE_BACKEDGES) {
            spin_deep_left -= SS_LOOP_SLICE_BACKEDGES;
            (void)try_deep_callback_step(t, depth, 0);
            return;
        }
    }
    spin_deep_left = 0;
    if (depth <= SS_PREEMPT_MAX_DEPTH && loop_point_too_soon()) return;
    pst.spins++;
    if (depth > SS_PREEMPT_MAX_DEPTH) pst.spins_deep++;
    t->state = T_READY;
    if (schedule()) pst.switches++;
}

/* #1382: the libc's pthread mutexes (dlmalloc's global lock, and the others of the libc and Blend2D; lift/harness/web/link.rsp wraps pthread_mutex_lock and pthread_mutex_unlock). Every guest
 * thread runs on the ONE host thread, so all of them have its tid, and musl's debug check (pthread_mutex_timedlock.c: "pthread mutex deadlock detected") traps when a thread takes a mutex
 * that another thread holds. A mutex that another guest thread holds is waited for as Sleep(1) waits: the holder runs and releases it. A mutex that the same guest thread holds is not taken
 * twice (the libc's mutexes are not recursive): that is a release that was skipped, and the run stops with the guest's rsp and the return address at it. */
#include <errno.h>
#include <pthread.h>
#define SS_MUTEX_HOLDERS    128u
#define SS_MUTEX_WAIT_LIMIT 100000u   /* Sleep(1) rounds (100 virtual seconds) before a wait is a deadlock */
int __real_pthread_mutex_unlock(pthread_mutex_t *m);
static struct {
    const pthread_mutex_t *m;
    unsigned thread;
    int is_os;
    uint64_t acquire_ra;
} mutex_held[SS_MUTEX_HOLDERS];
static uint32_t mutex_tbl_lock;
static uint32_t mutex_wake_seq;
static uint32_t mutex_waiters;

static int mutex_find_locked(const pthread_mutex_t *m)
{
    unsigned k;
    for (k = 0; k < SS_MUTEX_HOLDERS; k++)
        if (mutex_held[k].m == m) return (int)k;
    return -1;
}

/* Diagnostics must not fault on an unavailable stack word (e.g. a host call before guest entry). */
static uint64_t mutex_stack_word(uint64_t addr)
{
    if (addr < 0x10000u) return 0;
    if (ss_guest_readable) {
        if (addr > UINT32_MAX || !ss_guest_readable(addr)) return 0;
    } else {
        const uint8_t *teb = ss_teb_cur ? ss_teb_cur : ss_teb;
        uint64_t limit, base;

        memcpy(&limit, teb + SS_TEB_STACKLIMIT, sizeof limit);
        memcpy(&base, teb + SS_TEB_STACKBASE, sizeof base);
        if (!limit || addr < limit || addr > base || base - addr < 8u) return 0;
    }
    return ss_ld(addr, 8);
}

static void mutex_put_locked(const pthread_mutex_t *m, unsigned tid, int is_os)
{
    unsigned k;
    for (k = 0; k < SS_MUTEX_HOLDERS; k++)
        if (!mutex_held[k].m) {
            mutex_held[k].acquire_ra = mutex_stack_word(R[4]);
            mutex_held[k].m = m;
            mutex_held[k].thread = tid;
            mutex_held[k].is_os = is_os;
            return;
        }
    ss_spin_unlock(&mutex_tbl_lock);
    ss_stop("pthread_mutex_lock", "more mutexes held at once than the table keeps");
}

/* Issue #1541: the current guest stack and the return address recorded when each currently held libc mutex was acquired. */
void ss_thread_log_locks(const char *what)
{
    struct { uintptr_t addr; uint64_t acquire_ra; } locks[SS_MUTEX_HOLDERS];
    uint64_t rsp = R[4];
    unsigned k, held = 0, j;

    ss_spin_lock(&mutex_tbl_lock);
    for (k = 0; k < SS_MUTEX_HOLDERS; k++) {
        if (mutex_held[k].m && mutex_held[k].thread == cur && mutex_held[k].is_os == ss_is_os_worker) {
            locks[held].addr = (uintptr_t)mutex_held[k].m;
            locks[held++].acquire_ra = mutex_held[k].acquire_ra;
        }
    }
    ss_spin_unlock(&mutex_tbl_lock);
    fprintf(stderr, "fle: %s: thread %u holds %u libc mutex(es); guest stack at rsp:", what, cur, held);
    for (j = 0; j < 24; j++) {
        uint64_t offset = 8u * j;
        fprintf(stderr, " %llx", (unsigned long long)(rsp <= UINT64_MAX - offset ? mutex_stack_word(rsp + offset) : 0));
    }
    fprintf(stderr, "\n");
    for (j = 0; j < held; j++)
        fprintf(stderr, "fle: %s: thread %u holds libc mutex 0x%llx; acquisition return address 0x%llx\n",
                what, cur, (unsigned long long)locks[j].addr, (unsigned long long)locks[j].acquire_ra);
}

int __wrap_pthread_mutex_lock(pthread_mutex_t *m)
{
    unsigned waits = 0, miss = 0;
    int r = pthread_mutex_trylock(m);

    while (r == EBUSY) {
        int k, holder_os = 0;
        unsigned holder_tid = 0;

        ss_spin_lock(&mutex_tbl_lock);
        k = mutex_find_locked(m);
        if (k >= 0) {
            holder_tid = mutex_held[k].thread;
            holder_os = mutex_held[k].is_os;
        }
        ss_spin_unlock(&mutex_tbl_lock);

        if (k < 0) {
            if (!ss_is_os_worker && !has_live_os_thread()) {
                char why[200];
                uint64_t rsp = R[4];

                snprintf(why, sizeof why, "the mutex is held by this guest thread (not taken through the wrapper): the libc's mutexes are not recursive, so a release was skipped (rsp %#llx, the return address at it %#llx)",
                         (unsigned long long)rsp, (unsigned long long)ss_ld(rsp, 8));
                ss_thread_log_locks("pthread_mutex_lock");
                ss_stop("pthread_mutex_lock", why);
            }
            if (++miss > 64u && ss_futex_wait32) {
                uint32_t seq = __atomic_load_n(&mutex_wake_seq, __ATOMIC_ACQUIRE);
                __atomic_fetch_add(&mutex_waiters, 1u, __ATOMIC_SEQ_CST);
                r = pthread_mutex_trylock(m);
                if (r == EBUSY) {
                    ss_thread_os_wait_begin(SS_OS_WAIT_MUTEX, 0, NULL);
                    (void)ss_futex_wait32(&mutex_wake_seq, seq, 500000LL);
                    ss_thread_os_wait_end();
                }
                __atomic_fetch_sub(&mutex_waiters, 1u, __ATOMIC_RELEASE);
                if (r != EBUSY) break;
            }
            r = pthread_mutex_trylock(m);
            continue;
        }
        if (holder_tid == cur && holder_os == ss_is_os_worker) {
            char why[200];
            uint64_t rsp = R[4];

            snprintf(why, sizeof why, "the mutex is held by this guest thread (taken through the wrapper): the libc's mutexes are not recursive, so a release was skipped (rsp %#llx, the return address at it %#llx)",
                     (unsigned long long)rsp, (unsigned long long)ss_ld(rsp, 8));
            ss_thread_log_locks("pthread_mutex_lock");
            ss_stop("pthread_mutex_lock", why);
        }
        if (ss_is_os_worker || holder_os) {
            int spin;
            for (spin = 0; spin < 32; spin++) {
                r = pthread_mutex_trylock(m);
                if (r != EBUSY) break;
            }
            if (r != EBUSY) break;
            if (ss_futex_wait32) {
                uint32_t seq = __atomic_load_n(&mutex_wake_seq, __ATOMIC_ACQUIRE);
                __atomic_fetch_add(&mutex_waiters, 1u, __ATOMIC_SEQ_CST);
                r = pthread_mutex_trylock(m);
                if (r == EBUSY) {
                    ss_thread_os_wait_begin(SS_OS_WAIT_MUTEX, 0, NULL);
                    (void)ss_futex_wait32(&mutex_wake_seq, seq, 500000LL);
                    ss_thread_os_wait_end();
                }
                __atomic_fetch_sub(&mutex_waiters, 1u, __ATOMIC_RELEASE);
                if (r != EBUSY) break;
            }
            r = pthread_mutex_trylock(m);
            continue;
        }
        if (++waits > SS_MUTEX_WAIT_LIMIT) ss_stop("pthread_mutex_lock", "deadlock: the mutex stays held by another thread");
        ss_thread_sleep("pthread_mutex_lock", 1);
        r = pthread_mutex_trylock(m);
    }
    if (r == 0) {
        ss_spin_lock(&mutex_tbl_lock);
        mutex_put_locked(m, cur, ss_is_os_worker);
        ss_spin_unlock(&mutex_tbl_lock);
    }
    return r;
}

int __wrap_pthread_mutex_unlock(pthread_mutex_t *m)
{
    int k, r;

    ss_spin_lock(&mutex_tbl_lock);
    k = mutex_find_locked(m);
    if (k >= 0) mutex_held[k].m = NULL;
    ss_spin_unlock(&mutex_tbl_lock);
    r = __real_pthread_mutex_unlock(m);
    __atomic_fetch_add(&mutex_wake_seq, 1u, __ATOMIC_RELEASE);
    if (ss_futex_notify && __atomic_load_n(&mutex_waiters, __ATOMIC_SEQ_CST) > 0u)
        (void)ss_futex_notify(&mutex_wake_seq, UINT32_MAX);
    return r;
}

void ss_thread_preempt_stats(ss_preempt_stats *out)
{
    *out = pst;
    out->armed = preempt_armed;
    out->progress = ss_progress_count;
}

static void preempt_arm(void)
{
    if (preempt_armed || preempt_env_read) return;
    preempt_env_read = 1;
    preempt_armed = 1;
    ss_progress_limit = ss_progress_count + slice_dispatches;
    ss_loop_limit = ss_loop_count + SS_LOOP_SLICE_BACKEDGES;
}

/* Issue #1402: the rate the page measured for requestAnimationFrame, put in at an idle (ss_g3_hz, lift/harness/sigengine_idle.c). 0 = none put: the environment's rate stands. */
static uint32_t display_hz_put;
static uint32_t dwm_latched_hz;

int ss_display_hz_put(uint32_t hz)
{
    if (hz < 24u || hz > 1000u) return 0;
    display_hz_put = hz;
    fprintf(stderr, "hz: the page's refresh rate %u Hz is put in%s\n", (unsigned)hz,
            dwm_latched_hz ? ": the guest took its rate, so DwmFlush keeps that pace" : ": DwmFlush follows it from the next call");
    return 1;
}

void ss_thread_latch_dwm_hz(uint32_t hz)
{
    if (dwm_latched_hz || hz < 24u || hz > 1000u) return;
    dwm_latched_hz = hz;
    fprintf(stderr, "hz: DwmGetCompositionTimingInfo gave the guest %u Hz: DwmFlush keeps that pace (a display rate put in later does not change it)\n", (unsigned)hz);
}

/* Issue #1402: the number of DwmFlush calls so far (the page reads it at each idle; ss_g3_dwm_count). */
static uint64_t dwm_flushes;

uint64_t ss_thread_dwm_flushes(void)
{
    return dwm_flushes;
}

void ss_thread_mark_ui_overlay(void)
{
    if (nthr && !ss_is_os_worker) {
        T[cur].is_dwm = 1;
        T[cur].is_dwm_timer = 0;
    }
}

/* ui1 (decision 0166): the refresh rate of the virtual display. SS_DWM_HZ in the environment (read once) overrides the compile-time default SS_DWM_HZ (60); 24..1000 are accepted. */
uint32_t ss_display_hz(void)
{
    static uint32_t hz;

    if (!hz) {
        const char *e = getenv("SS_DWM_HZ");
        unsigned long v = 0;

        hz = SS_DWM_HZ;
        if (e && e[0]) {
            char *end = NULL;

            v = strtoul(e, &end, 10);
            if (end && *end == 0 && v >= 24ul && v <= 1000ul) hz = (uint32_t)v;
            else fprintf(stderr, "fle: SS_DWM_HZ=\"%s\" is not a number of hertz in 24..1000: ignored, %u Hz\n", e, (unsigned)hz);
        }
    }
    if (dwm_latched_hz) return dwm_latched_hz;
    return display_hz_put ? display_hz_put : hz;
}

/* ui1 (decision 0166): the number EnumDisplaySettingsW reports (ss_monitor.c calls this through a weak reference). SS_DISPLAYSETTINGS_FREQUENCY in the environment (24..1000) if set, else the same value as DwmFlush (ss_display_hz), else the compile-time default
 * SS_DISPLAYSETTINGS_FREQUENCY of ss_monitor.h. If both variables are set and differ, a line goes to stderr.
 * Precedence (Issue #1848): the rate the guest took from DwmGetCompositionTimingInfo, once it has taken one; then the page's put (Issue #1402); then the environment variable above. */
#define SS_DISPLAYSETTINGS_FREQUENCY 60
uint32_t ss_display_settings_hz(void)
{
    static uint32_t hz;

    if (dwm_latched_hz) return dwm_latched_hz;
    if (display_hz_put) return display_hz_put;
    if (!hz) {
        const char *e = getenv("SS_DISPLAYSETTINGS_FREQUENCY");
        uint32_t dwm = ss_display_hz();

        hz = dwm;
        if (e && e[0]) {
            char *end = NULL;
            unsigned long v = strtoul(e, &end, 10);

            if (end && *end == 0 && v >= 24ul && v <= 1000ul) {
                hz = (uint32_t)v;
                if (hz != dwm) fprintf(stderr, "fle: SS_DISPLAYSETTINGS_FREQUENCY=%u differs from DwmFlush's %u Hz (SS_DWM_HZ): the guest reads one and is paced by the other\n", (unsigned)hz, (unsigned)dwm);
            } else fprintf(stderr, "fle: SS_DISPLAYSETTINGS_FREQUENCY=\"%s\" is not a number of hertz in 24..1000: ignored\n", e);
        }
    }
    return hz;
}

/* DwmFlush waits for the next boundary of the virtual refresh (60 Hz unless SS_DWM_HZ says otherwise) of the virtual clock, strictly after now: frame k begins at ceil(k * 10^7 / HZ) ticks (100 ns) since the virtual boot. */
uint64_t ss_thread_next_frame_tick(uint64_t now)
{
    uint64_t hz = ss_display_hz();
    uint64_t k = now * hz / 10000000u + 1u;

    return (k * 10000000u + (hz - 1u)) / hz;
}

#define DWM_IDLE_RESET_TICKS (UINT64_C(250) * SS_TICKS_PER_MS)
#define DWM_MAX_CATCHUP_VBLANKS 30u

void ss_imp_DwmFlush(void)
{
    uint64_t now = now_ticks();
    uint64_t hz = ss_display_hz();
    uint64_t dl;
    double now_ms;

    if (nthr) {
        T[cur].is_dwm = 1;
        T[cur].is_dwm_timer = 1;
    }
    dwm_flushes++;
    if (nthr < 2) {
        dl = ss_thread_next_frame_tick(now);
        ss_sys_clock_advance_to(dl);
        R[0] = 0;
        return;
    }
    now_ms = ss_audio_now_ms ? ss_audio_now_ms() : -1.0;
    if (now_ms >= 0.0 && ss_thread_wall_paced()) {
        thr *t = &T[cur];
        uint64_t cur_k, next_k;

        vclock_wall_sync(now_ms);
        now = now_ticks();
        cur_k = now * hz / UINT64_C(10000000);
        if (t->dwm_vblank_k == 0u || t->dwm_hz != (uint32_t)hz ||
            now < t->dwm_last_ret_ticks || now - t->dwm_last_ret_ticks > DWM_IDLE_RESET_TICKS) {
            t->dwm_hz = (uint32_t)hz;
            t->dwm_vblank_k = cur_k;
        } else if (cur_k > t->dwm_vblank_k + DWM_MAX_CATCHUP_VBLANKS) {
            t->dwm_vblank_k = cur_k - DWM_MAX_CATCHUP_VBLANKS;
        }
        next_k = t->dwm_vblank_k + 1u;
        if (next_k <= cur_k) {
            t->dwm_vblank_k = next_k;
            t->dwm_last_ret_ticks = now;
            R[0] = 0;
            return;
        }
        t->dwm_vblank_k = next_k;
        dl = (next_k * UINT64_C(10000000) + (hz - 1u)) / hz;
    } else {
        dl = ss_thread_next_frame_tick(now);
    }
    begin_wait(W_SLEEP, "DwmFlush", INFINITE_);
    T[cur].w.has_deadline = 1;
    T[cur].w.deadline = dl;
    park();
    T[cur].dwm_last_ret_ticks = now_ticks();
    R[0] = 0;
}

/* ---- thread creation and exit ---- */
static uint64_t va_alloc(uint64_t size)
{
    uint64_t sv[5] = { R[0], R[1], R[2], R[8], R[9] }, base;

    R[1] = 0;
    R[2] = size;
    R[8] = MEM_COMMIT_RESERVE;
    R[9] = PAGE_READWRITE_;
    ss_imp_VirtualAlloc();
    base = R[0];
    R[0] = sv[0];
    R[1] = sv[1];
    R[2] = sv[2];
    R[8] = sv[3];
    R[9] = sv[4];
    return base;
}

static void va_free(uint64_t base)
{
    uint64_t sv[4] = { R[0], R[1], R[2], R[8] };

    R[1] = base;
    R[2] = 0;
    R[8] = MEM_RELEASE_;
    ss_imp_VirtualFree();
    R[0] = sv[0];
    R[1] = sv[1];
    R[2] = sv[2];
    R[8] = sv[3];
}

static int thread_close_hook(uint64_t h)
{
    int i;

    if (!ss_thread_owns_handle(h)) return 0;
    ss_spin_lock(&thr_lock);
    i = handle_index(h);
    if (i == -2) {
        ss_spin_unlock(&thr_lock);
        fail(SS_W32_ERR_INVALID_HANDLE, 0);
        return 1;
    }
    if (i < 1 || (unsigned)i >= nthr) {
        ss_spin_unlock(&thr_lock);
        ss_stop("CloseHandle", "thread handle value was not issued by this runtime");
    }
    if (T[i].closed) {
        ss_spin_unlock(&thr_lock);
        fail(SS_W32_ERR_INVALID_HANDLE, 0);
        return 1;
    }
    T[i].closed = 1;
    ss_spin_unlock(&thr_lock);
    R[0] = 1;
    return 1;
}

static void thread_finish(uint32_t code) __attribute__((noreturn));

static uint32_t ldr_spin;
static uint32_t ldr_owner;
static uint32_t ldr_owner_os;
static uint32_t ldr_rec;
static uint32_t ldr_wake_seq;
static uint32_t ldr_waiters;

/* Serialize DLL_THREAD_ATTACH / DLL_THREAD_DETACH across OS workers and cooperative threads
 * (Windows LdrpLoaderLock): Delphi DLLs (iltools_x64.dll, quickfontcache_x64.dll) share a single
 * static ExitJmpBuf / InitContext in .bss during DllMain and corrupt each other if entered concurrently. */
static void loader_lock(void)
{
    unsigned me = cur;
    uint32_t me_os = ss_is_os_worker ? 1u : 0u;

    for (;;) {
        uint32_t owner_os, seq;

        ss_spin_lock(&ldr_spin);
        if (ldr_rec == 0u || (ldr_owner == me && ldr_owner_os == me_os)) {
            ldr_owner = me;
            ldr_owner_os = me_os;
            ldr_rec++;
            ss_spin_unlock(&ldr_spin);
            return;
        }
        owner_os = ldr_owner_os;
        if (me_os) {
            __atomic_fetch_add(&ldr_waiters, 1u, __ATOMIC_SEQ_CST);
            seq = __atomic_load_n(&ldr_wake_seq, __ATOMIC_ACQUIRE);
            ss_spin_unlock(&ldr_spin);
            if (ss_futex_wait32) {
                ss_thread_os_wait_begin(SS_OS_WAIT_LDR, 0, NULL);
                (void)ss_futex_wait32(&ldr_wake_seq, seq, 2000000LL);
                ss_thread_os_wait_end();
            }
            __atomic_fetch_sub(&ldr_waiters, 1u, __ATOMIC_SEQ_CST);
            continue;
        }
        if (owner_os && ss_futex_wait32 && pick_other() < 0) {
            __atomic_fetch_add(&ldr_waiters, 1u, __ATOMIC_SEQ_CST);
            seq = __atomic_load_n(&ldr_wake_seq, __ATOMIC_ACQUIRE);
            ss_spin_unlock(&ldr_spin);
            ss_thread_os_wait_begin(SS_OS_WAIT_LDR, 0, NULL);
            (void)ss_futex_wait32(&ldr_wake_seq, seq, 1000000LL);
            ss_thread_os_wait_end();
            __atomic_fetch_sub(&ldr_waiters, 1u, __ATOMIC_SEQ_CST);
            ss_thread_sleep("loader_lock", 0);
            continue;
        }
        ss_spin_unlock(&ldr_spin);
        ss_thread_sleep("loader_lock", 0);
    }
}

static void loader_unlock(void)
{
    int released = 0;

    ss_spin_lock(&ldr_spin);
    if (ldr_rec > 0u && --ldr_rec == 0u) {
        ldr_owner = 0u;
        ldr_owner_os = 0u;
        released = 1;
    }
    ss_spin_unlock(&ldr_spin);
    if (released && __atomic_load_n(&ldr_waiters, __ATOMIC_SEQ_CST) > 0u) {
        __atomic_fetch_add(&ldr_wake_seq, 1u, __ATOMIC_RELEASE);
        if (ss_futex_notify) (void)ss_futex_notify(&ldr_wake_seq, UINT32_MAX);
    }
}

static void realmod_thread_notify_locked(uint32_t reason)
{
    if (!ss_realmod_thread_notify || !SS_REALMOD_PRESENT()) return;
    loader_lock();
    ss_realmod_thread_notify(reason);
    loader_unlock();
}

static void thread_main(void)
{
    thr *t = &T[cur];
    uint32_t code;

    free_pending();
    t->started = 1;
    tlog("start", t->idx, 0);
    realmod_thread_notify_locked(2);
    if (t->nbody) {
        t->nbody(t->narg);
        thread_finish(0);
    }
    code = (uint32_t)ss_call_guest(t->start, t->param, 0, 0, 0);
    thread_finish(code);
}

static void thread_finish(uint32_t code)
{
    thr *t = &T[cur];

    if (ss_is_os_worker) {
        os_exit_code = code;
        longjmp(os_exit_jb, 1);
    }
    if (ss_win_cleanup_thread) ss_win_cleanup_thread(t->idx);
    if (ss_gl_cleanup_thread) ss_gl_cleanup_thread(t->idx);
    realmod_thread_notify_locked(3);
    t->exit_code = code;
    tlog("exit", t->idx, code);
    if (t->stack_base) va_free(t->stack_base);
    t->stack_base = 0;
    t->state = T_DONE;
    t->done_seq = ++done_clock;
    t->w.kind = W_NONE;
    pending_free = t;
    schedule();
    ss_stop("scheduler", "a finished thread was resumed");
}

#ifdef __EMSCRIPTEN__
/* The body of a new thread on its own JSPI stack (called by the exported entry of ss_thread_wasm.c, which the JS scheduler starts with WebAssembly.promising): the switch that
 * started it has made it the current thread. It does not return: thread_finish hands over to the next thread and the stack is ended. */
void ss_thread_wasm_entry_cur(unsigned idx)
{
    if (idx != cur) ss_stop("scheduler", "a JSPI stack was started for a thread that is not the current one");
    thread_main();
}

/* The body of a dedicated OS Web Worker pthread (M3-B): runs completely off Worker #1's JSPI scheduler. */
void ss_thread_os_entry_cur(unsigned idx)
{
    thr *t = &T[idx];
    uint32_t code = 0;

    ss_is_os_worker = 1;
    cur = idx;
    load_ctx(&t->g);
    set_cur_pointers(t);
    tlog("start-os", t->idx, 0);
    realmod_thread_notify_locked(2);
    if (setjmp(os_exit_jb) == 0) {
        if (t->nbody) {
            t->nbody(t->narg);
            code = 0;
        } else {
            code = (uint32_t)ss_call_guest(t->start, t->param, 0, 0, 0);
        }
    } else {
        code = os_exit_code;
        ss_plugin_top = NULL;
    }
    realmod_thread_notify_locked(3);
    t->exit_code = code;
    tlog("exit-os", t->idx, code);
    if (t->stack_base) {
        va_free(t->stack_base);
        t->stack_base = 0;
    }
    ss_teb_cur = NULL;
    ss_tls_cur = NULL;
    free(t->teb);
    free(t->tls);
    free(t->fls);
    t->teb = NULL;
    t->tls = NULL;
    t->fls = NULL;
    ss_spin_lock(&thr_lock);
    t->done_seq = ++done_clock;
    ss_spin_unlock(&thr_lock);
    __atomic_store_n(&t->state, T_DONE, __ATOMIC_RELEASE);
    __atomic_store_n(&t->os_done_futex, 1u, __ATOMIC_RELEASE);
    if (ss_futex_notify) (void)ss_futex_notify(&t->os_done_futex, UINT32_MAX);
    os_notify_coop();
}
#endif

static int guest_read_ok(uint64_t a, uint64_t n)
{
    if (!ss_guest_readable) return 0;
    if (a < UINT64_C(0x10000) || a > UINT64_C(0xFFFF0000) - n) return 0;
    return ss_guest_readable(a) && ss_guest_readable(a + n - 1u);
}

/* Identify Delphi 64-bit real-time audio TThread subclasses from CreateThread's System.ThreadWrapper
 * param ({ thread_proc, tthread_obj }):
 *  1) TMixerThread_ASIO / TMixerThread_ASIOHM (FL creates TMixerThread_ASIO suspended at prio 0,
 *     resumes it at prio 0, and sets SetThreadPriority(15) + MMCSS Pro Audio inside Execute());
 *  2) QuickFontCache's TSTBThread whose TSharedThreadBank ([obj+0x50]) has Pro Audio flag bit 0 set
 *     ([bank+0x18] & 1, set before TThread.Start()/ResumeThread; causes Execute() to register MMCSS
 *     "Pro Audio"). Non-audio TSTBThread banks (bit 0 == 0, e.g. Theme Settings TLoadThumbJob using
 *     non-locked VFS/WIC/GDI) stay cooperative on Worker #1. Case 2 is SS_ASIO_POOL (see os_promote_admitted). */
static int asio_thread_kind(uint64_t param)
{
    uint64_t obj, vmt, name_va;
    uint8_t len;

    if (!guest_read_ok(param, 16u)) return SS_ASIO_NONE;
    obj = ss_ld(param + 8u, 8);
    if (!guest_read_ok(obj, 8u)) return SS_ASIO_NONE;
    vmt = ss_ld(obj, 8);
    if (vmt < UINT64_C(0x100D0) || !guest_read_ok(vmt - 0xC8u, 0xD0u)) return SS_ASIO_NONE;
    if (ss_ld(vmt - 0xC8u, 8) != vmt) return SS_ASIO_NONE;
    name_va = ss_ld(vmt - 0x88u, 8);
    if (!guest_read_ok(name_va, 11u)) return SS_ASIO_NONE;
    len = (uint8_t)ss_ld(name_va, 1);
    if (len >= 17u && guest_read_ok(name_va, 18u) &&
        memcmp((const void *)(uintptr_t)(name_va + 1u), "TMixerThread_ASIO", 17u) == 0) {
        return SS_ASIO_MIXER;
    }
    if (len == 10u && memcmp((const void *)(uintptr_t)(name_va + 1u), "TSTBThread", 10u) == 0) {
        if (guest_read_ok(obj + 0x50u, 8u)) {
            uint64_t bank = ss_ld(obj + 0x50u, 8);
            if (bank != 0 && guest_read_ok(bank + 0x18u, 1u) && (ss_ld(bank + 0x18u, 1) & 1u) != 0) {
                return SS_ASIO_POOL;
            }
        }
    }
    return SS_ASIO_NONE;
}

static int try_promote_os(thr *t)
{
    t->is_os = 1;
    t->started = 1;
    t->os_done_futex = 0;
    __atomic_store_n(&t->state, T_RUNNING, __ATOMIC_RELEASE);
    if (ss_thread_wasm_os_spawn(t->idx, &t->os_done_futex)) return 1;
    t->is_os = 0;
    t->os_pool = 0;
    t->started = 0;
    __atomic_store_n(&t->state, T_READY, __ATOMIC_RELEASE);
    return 0;
}

/* Gives the thread t (not started yet) a dedicated OS worker when kind allows it. A refused thread, or one whose spawn fails, stays cooperative on Worker #1 at TIME_CRITICAL priority. */
static int promote_asio_thread(thr *t, int kind)
{
    if (kind == SS_ASIO_NONE) return 0;
    if (t->ps.prio < 15) t->ps.prio = 15;
    if (!os_promote_admitted(kind)) return 0;
    t->os_pool = kind == SS_ASIO_POOL;
    return try_promote_os(t);
}

/* The class of a suspended thread at its first ResumeThread. A Pro Audio pool thread keeps its class when SetThreadPriority(15) ran before the resume: the priority alone must not admit it past
 * SS_OS_POOL_WORKERS. Any other thread at priority 15 is the mixer when a driver exists (the thread is not known by its name). */
static int resume_asio_kind(const thr *t)
{
    int kind = t->nbody ? SS_ASIO_NONE : asio_thread_kind(t->param);

    if (kind == SS_ASIO_POOL) return kind;
    if (t->ps.prio >= 15 && ss_asio_has_driver && ss_asio_has_driver()) return SS_ASIO_MIXER;
    return kind;
}

/* A place that create_thread_core took and could not fill: it is a finished thread's place again, so the next CreateThread may take it. A new place (fresh) is uncounted in nthr again, unless
 * another creator has taken a later place meanwhile: the indexes, ids and handles of the CreateThread calls after a failure are then the same as without it. */
static void unfill_place(unsigned i, int fresh)
{
    unsigned counted = i + 1u;

    memset(&T[i], 0, sizeof T[i]);
    T[i].idx = i;
    T[i].state = T_DONE;
    T[i].closed = 1;
    T[i].done_seq = ++done_clock;
    if (fresh) __atomic_compare_exchange_n(&nthr, &counted, i, 0, __ATOMIC_RELEASE, __ATOMIC_RELAXED);
}

/* The body of CreateThread (R[0] = the handle, or 0 with the last error set). `nbody` is NULL for a CreateThread of the guest; ss_thread_spawn passes a C function (decision 0171). */
static void create_thread_core(const char *api, uint64_t stk, uint64_t start, uint64_t param, uint32_t flags, uint64_t ptid, void (*nbody)(uint64_t), uint64_t narg)
{
    (void)api;
    {
        uint64_t reserve, gbase, top;
        unsigned i, slot;
        int fresh;
        thr *t;

        ensure_init();
        reap_os_threads();
        slot = nthr;
        if (nthr >= SS_THREAD_MAX) slot = reusable_slot();   /* decision 0196: when the table is full, the place of a finished thread nobody can name any more */
        if (slot == 0) {
            fail(8, 0); /* ERROR_NOT_ENOUGH_MEMORY (8): the page names no code for a limit */
            return;
        }
        /* The place is taken here, before anything that may wait (a libc lock of free or malloc, the guest stack): another CreateThread does not take it, and the scheduler does not run it
         * while it is half made (state 0 is T_READY). A new place counts in nthr at once, and a failure uncounts it again (unfill_place). */
        i = slot;
        fresh = i == nthr;
        t = &T[i];
        t->reserved = 1;
        __atomic_store_n(&t->state, T_DONE, __ATOMIC_RELEASE);
        if (fresh) __atomic_store_n(&nthr, i + 1u, __ATOMIC_RELEASE);
        free(t->q.q);   /* a place used before: the queue of the finished thread (its sent messages are gone with it) */
        memset(&t->q, 0, sizeof t->q);   /* cleared at once: a call that reaches the place while it is taken finds no freed messages */
        if (next_hser + 2u >= SS_THREAD_REGION_SIZE / 4u) ss_stop(api, "the thread handle region is exhausted");
        /* The guest stack: with STACK_SIZE_PARAM_IS_A_RESERVATION dwStackSize is the reserve size, else the reserve is the default (1 MiB) and dwStackSize is the commit size (Learn). Here everything is committed (a choice),
         * and at least 64 KiB so that the first frames fit (a choice). */
        reserve = (flags & SS_STACK_SIZE_PARAM_IS_A_RESERVATION) && stk ? stk : SS_THREAD_DEFAULT_STACK;
        reserve = (reserve + SS_PAGE_SIZE - 1) & ~(SS_PAGE_SIZE - 1);
        if (reserve < 0x10000) reserve = 0x10000;
        gbase = va_alloc(reserve);
        if (!gbase) {
            unfill_place(i, fresh);
            R[0] = 0;
            return; /* the last error was set by VirtualAlloc */
        }
        memset(t, 0, sizeof *t);
        t->reserved = 1;
        t->state = T_DONE;
        t->idx = i;
        t->vid = SS_EMULATED_TID + i;
        t->hser = next_hser++;
        t->prog_slot = nbody ? (int8_t)-1 : T[cur].prog_slot;
        t->start = start;
        t->param = param;
        t->nbody = nbody;
        t->narg = narg;
        t->stack_base = gbase;
        t->stack_size = reserve;
        t->teb = (uint8_t *)calloc(1, SS_TEB_SIZE);
        t->tls = (uint64_t *)calloc(SS_THREAD_TLS_SLOTS, sizeof(uint64_t));
        t->fls = (uint64_t *)calloc(SS_THREAD_FLS_SLOTS, sizeof(uint64_t));
#ifdef __EMSCRIPTEN__
        /* the host C stack of the thread is a region for the wasm shadow stack (__stack_pointer); the JSPI stack itself belongs to V8 (decision 0124) */
        if (!t->teb || !t->tls || !t->fls || !ss_thread_wasm_stack_alloc(i)) {
            free(t->teb);
            free(t->tls);
            free(t->fls);
            va_free(gbase);
            unfill_place(i, fresh);
            fail(8, 0);
            return;
        }
#else
        t->cstack_len = (size_t)SS_THREAD_CSTACK_BYTES;
        t->cstack = mmap(NULL, t->cstack_len + 4096u, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS | MAP_NORESERVE | MAP_STACK, -1, 0);
        if (!t->teb || !t->tls || !t->fls || t->cstack == MAP_FAILED) {
            if (t->cstack && t->cstack != MAP_FAILED) munmap(t->cstack, t->cstack_len + 4096u);
            free(t->teb);
            free(t->tls);
            free(t->fls);
            va_free(gbase);
            unfill_place(i, fresh);
            fail(8, 0);
            return;
        }
        mprotect(t->cstack, 4096u, PROT_NONE); /* the guard page at the low end of the host stack */
#endif
        top = gbase + reserve;
        memcpy(t->teb + SS_TEB_STACKBASE, &top, 8);
        memcpy(t->teb + SS_TEB_STACKLIMIT, &gbase, 8);
        /* The initial guest state: nothing is inherited (Learn does not say); the state of a thread at its start is the reset state of the machine: flags undefined, x87 reset (037F, 0, FFFF), MXCSR 1F80. */
        memset(&t->g, 0, sizeof t->g);
        t->g.fl.cf = t->g.fl.pf = t->g.fl.af = t->g.fl.zf = t->g.fl.sf = t->g.fl.of = SS_UNDEF;
        t->g.x87.cw = 0x037F;
        t->g.x87.sw = 0;
        t->g.x87.tw = 0xFFFF;
        t->g.mxcsr = 0x1F80;
        t->g.r[4] = (top - 64u) & ~UINT64_C(15);
#ifndef __EMSCRIPTEN__
        getcontext(&t->uc);
        t->uc.uc_stack.ss_sp = (char *)t->cstack + 4096u;
        t->uc.uc_stack.ss_size = t->cstack_len;
        t->uc.uc_link = NULL;
        makecontext(&t->uc, (void (*)(void))thread_main, 0);
#endif
        t->ps.prio = 0;
        t->suspend = (flags & SS_CREATE_SUSPENDED) ? 1u : 0u;
        t->reserved = 0;
        t->state = T_READY;
        preempt_arm();
        if (!hook_registered) {
            ss_vfs_add_close_hook(thread_close_hook);
            hook_registered = 1;
        }
        if (ptid) ss_st(ptid, 4, t->vid);
        tlog("create", i, (unsigned)flags);
        R[0] = handle_of(i);
        if (!ss_is_os_worker && !(flags & SS_CREATE_SUSPENDED) && !nbody) (void)promote_asio_thread(t, asio_thread_kind(param));
    }
}

void ss_imp_CreateThread(void)
{
    static const char api[] = "CreateThread";
    uint64_t attrs = R[1], stk = R[2], start = R[8], param = R[9];
    uint32_t flags = (uint32_t)ss_arg(5);
    uint64_t ptid = ss_arg(6);

    if (attrs != 0) ss_stop(api, "lpThreadAttributes is not NULL: security descriptors and inheritance are not modelled (decision 0122)");
    if (flags & ~(SS_CREATE_SUSPENDED | SS_STACK_SIZE_PARAM_IS_A_RESERVATION)) {
        char why[160];

        snprintf(why, sizeof why, "dwCreationFlags %#x has a bit that the page does not list (CREATE_SUSPENDED 0x4, STACK_SIZE_PARAM_IS_A_RESERVATION 0x10000)", (unsigned)flags);
        ss_stop(api, why);
    }
    create_thread_core(api, stk, start, param, flags, ptid, NULL, 0);
}

/* Decision 0171: a new cooperative thread (the same table, stacks and scheduling as CreateThread) whose body is the C function `body(arg)`; guest code it runs goes through ss_call_guest. Returns the
 * thread's handle (0 on failure; the last error is set). Used by the timer queue (ss_timerq.c). The thread ends when `body` returns. */
uint64_t ss_thread_spawn(void (*body)(uint64_t), uint64_t arg)
{
    uint64_t saved = R[0];
    uint64_t h;

    create_thread_core("ss_thread_spawn", 0, 0, 0, 0, 0, body, arg);
    h = R[0];
    R[0] = saved;
    return h;
}

/* M3-B: spawn a thread on a dedicated OS Web Worker pthread when supported, falling back to cooperative otherwise. */
uint64_t ss_thread_spawn_os(void (*body)(uint64_t), uint64_t arg, int *is_os_out)
{
    uint64_t saved = R[0];
    uint64_t h;
    int idx;

    if (is_os_out) *is_os_out = 0;
    create_thread_core("ss_thread_spawn_os", 0, 0, 0, SS_CREATE_SUSPENDED, 0, body, arg);
    h = R[0];
    R[0] = saved;
    if (!h) return 0;
    idx = handle_index(h);
    if (idx >= 1) {
        thr *t = &T[idx];
        t->suspend = 0;
        t->is_os = 1;
        t->started = 1;
        t->os_done_futex = 0;
        __atomic_store_n(&t->state, T_RUNNING, __ATOMIC_RELEASE);
        if (ss_thread_wasm_os_spawn((unsigned)idx, &t->os_done_futex)) {
            if (is_os_out) *is_os_out = 1;
            return h;
        }
        t->is_os = 0;
        t->started = 0;
        __atomic_store_n(&t->state, T_READY, __ATOMIC_RELEASE);
        ss_thread_wake_check();
    }
    return h;
}

/* The thread that `h` names: a handle that CreateThread returned (NULL when it was closed), or the pseudo handle of GetCurrentThread (the running thread). */
static thr *thread_of(const char *api, uint64_t h)
{
    int i;

    ensure_init();
    if (h == SS_PSEUDO_THREAD_HANDLE) return &T[cur];
    if (!ss_thread_owns_handle(h)) ss_stop(api, "handle was not issued as a thread by this runtime (other handle kinds, INVALID_HANDLE_VALUE and NULL are not defined here)");
    i = handle_index(h);
    if (i == -2) return NULL;
    if (i < 1 || (unsigned)i >= nthr) ss_stop(api, "thread handle value was never returned by CreateThread");
    if (T[i].closed) return NULL;
    return &T[i];
}

void ss_thread_note_priority(uint64_t handle, int32_t level)
{
    int i = -1;

    if (!trace_on || !nthr) return;
    if (handle == SS_PSEUDO_THREAD_HANDLE) i = (int)cur;
    else if (ss_thread_owns_handle(handle)) i = handle_index(handle);
    if (i >= 0) tlog("priority-set", (unsigned)i, (unsigned)level);
}

ss_thread_pstate *ss_thread_pstate_of(uint64_t handle, int *ok)
{
    thr *t;

    *ok = 1;
    if (handle == SS_PSEUDO_THREAD_HANDLE) return nthr && cur ? &T[cur].ps : NULL;
    if (!ss_thread_owns_handle(handle)) {
        *ok = 0;
        return NULL;
    }
    t = thread_of("SetThreadPriority", handle);
    if (!t) {
        *ok = 0;
        return NULL;
    }
    return t->idx ? &t->ps : NULL;
}

void ss_imp_ResumeThread(void)
{
    static const char api[] = "ResumeThread";
    thr *t = thread_of(api, R[1]);
    uint32_t prev;

    if (!t) {
        fail(SS_W32_ERR_INVALID_HANDLE, 0xFFFFFFFFu);
        return;
    }
    if (__atomic_load_n(&t->state, __ATOMIC_ACQUIRE) == T_DONE) ss_stop(api, "ResumeThread of a thread that has terminated: the page does not say what it returns");
    prev = t->suspend;
    if (prev > 0) t->suspend--;
    R[0] = prev;
    if (prev > 0 && t->suspend == 0 && !t->started && !t->is_os && !ss_is_os_worker) {
        /* Promote FL's TIME_CRITICAL ASIO mixer thread (TMixerThread_ASIO) to a dedicated OS Web Worker. */
        if (promote_asio_thread(t, resume_asio_kind(t))) return;
    }
    if (prev > 0 && t->suspend == 0) ss_thread_wake_check();
}

void ss_imp_SuspendThread(void)
{
    static const char api[] = "SuspendThread";
    thr *t = thread_of(api, R[1]);
    uint32_t prev;

    if (!t) {
        fail(SS_W32_ERR_INVALID_HANDLE, 0xFFFFFFFFu);
        return;
    }
    if (t->state == T_DONE) ss_stop(api, "SuspendThread of a thread that has terminated: the page does not say what it returns");
    if (t->suspend >= SS_MAXIMUM_SUSPEND_COUNT) ss_stop(api, "the suspend count would pass MAXIMUM_SUSPEND_COUNT: the page gives no error code");
    prev = t->suspend;
    t->suspend++;
    if (t == &T[cur]) {
        /* a thread that suspends itself stops here until another thread resumes it */
        if (nthr < 2) ss_stop(api, "the only thread suspends itself: nothing can resume it");
        begin_wait(W_SUSPEND, api, INFINITE_);
        park();
    }
    R[0] = prev;
}

/* Decision 0200 (wrp3, wall W23): a minimal PEB for the TEB field ProcessEnvironmentBlock (TEB+0x60; Learn, TEB structure, winternl.h). Serum2's UCRT thread start (f_8a05724 -> f_8a057cc)
 * reads gs:[0x30] -> [+0x60] -> [PEB+0x20] (ProcessParameters; Learn PEB structure) -> [+8] and tests bit 31: the TEB of every thread but the first held 0, so the first Serum 2 worker thread stored
 * through NULL + 0x20. The PEB and the process parameters are zeroed host blocks (bit 31 of the flags word clear = a desktop process, the answer of docs/investigations/teb-peb-model.md section 3.1;
 * S-wrp3-peb-minimal). */
static uint64_t peb_va;
static uint64_t peb_get(void)
{
    if (!peb_va) {
        uint8_t *peb = (uint8_t *)calloc(1, 0x800), *params = (uint8_t *)calloc(1, 0x800);
        uint64_t pv = (uint64_t)(uintptr_t)params;
        memcpy(peb + 0x20, &pv, 8);
        peb_va = (uint64_t)(uintptr_t)peb;
    }
    return peb_va;
}

static void teb_peb(uint8_t *teb)
{
    uint64_t peb_now, p;

    memcpy(&peb_now, teb + 0x60, 8);
    if (!peb_now) { p = peb_get(); memcpy(teb + 0x60, &p, 8); }
}

/* The first thread has no ss_teb_cur (NULL, ss_thread.c), so its TEB is ss_teb; the running thread's TEB is ss_teb_cur. */
void ss_thread_set_peb(void)
{
    teb_peb(ss_teb);
    if (ss_teb_cur) teb_peb(ss_teb_cur);
}

void ss_imp_ExitThread(void)
{
    uint32_t code = (uint32_t)R[1];

    if (!nthr || cur == 0) ss_stop_process_end("ExitThread", "the first thread (the one that entered the guest) called ExitThread: the process would end (not modelled)");
    thread_finish(code);
}

void ss_thread_end_running(uint32_t code)
{
    if (!nthr || cur == 0) ss_stop_process_end("ExitProcess", "the first thread would end the process (not modelled)");
    thread_finish(code);
}

int ss_thread_get_prog_slot(void)
{
    return nthr ? (int)T[cur].prog_slot : -1;
}

void ss_thread_set_prog_slot(int slot)
{
    if (nthr && cur > 0) T[cur].prog_slot = (int8_t)slot;
}

void ss_thread_terminate_prog(int slot, uint32_t code)
{
    unsigned i, n;

    if (slot < 0 || !nthr) return;
    if (ss_win_cleanup_thread) ss_win_cleanup_thread(cur);
    if (ss_gl_cleanup_thread) ss_gl_cleanup_thread(cur);
    n = __atomic_load_n(&nthr, __ATOMIC_ACQUIRE);
    for (i = 1; i < n; i++) {
        if (i == cur) continue;
        if (T[i].prog_slot != (int8_t)slot) continue;
        if (__atomic_load_n(&T[i].state, __ATOMIC_ACQUIRE) == T_DONE) continue;
        if (ss_win_cleanup_thread) ss_win_cleanup_thread(i);
        if (ss_gl_cleanup_thread) ss_gl_cleanup_thread(i);
        T[i].exit_code = code;
        if (T[i].stack_base) {
            va_free(T[i].stack_base);
            T[i].stack_base = 0;
        }
        T[i].w.kind = W_NONE;
        T[i].done_seq = ++done_clock;
        __atomic_store_n(&T[i].state, T_DONE, __ATOMIC_RELEASE);
    }
    ss_thread_wake_check();
}

void ss_imp_GetExitCodeThread(void)
{
    static const char api[] = "GetExitCodeThread";
    uint64_t pcode = R[2];
    thr *t = thread_of(api, R[1]);

    if (pcode == 0) ss_stop(api, "lpExitCode is NULL: the page gives no behaviour");
    if (!t) {
        fail(SS_W32_ERR_INVALID_HANDLE, 0);
        return;
    }
    ss_st(pcode, 4, __atomic_load_n(&t->state, __ATOMIC_ACQUIRE) == T_DONE ? t->exit_code : SS_STILL_ACTIVE);
    R[0] = 1;
}

/* ---- WaitForSingleObject (ss_event.c), WaitForMultipleObjects and MsgWaitForMultipleObjects ---- */
uint32_t ss_thread_wait_objects(const char *api, uint32_t n, const uint64_t *h, int all, uint32_t ms, int msg, uint32_t mask)
{
    twait w;
    uint32_t r, i, j;
    int bad;

    ensure_init();
    for (i = 0; i < n; i++) {
        (void)obj_signaled(api, h[i], 0, &bad);
        if (bad) {
            ss_set_last_error(SS_W32_ERR_INVALID_HANDLE);
            return SS_WAIT_FAILED_RESULT;
        }
        for (j = 0; j < i; j++)
            if (h[j] == h[i]) ss_stop(api, "the handle array holds the same handle twice: the page says it may not (behaviour not given)");
    }
    if (ss_is_os_worker && n == 1u && !msg && !ss_thread_owns_handle(h[0])) {
        int er = ss_event_wait_os(h[0], ms);
        if (er > 0) return 0u;
        if (er == 0) return SS_WAIT_TIMEOUT_RESULT;
        ss_set_last_error(SS_W32_ERR_INVALID_HANDLE);
        return SS_WAIT_FAILED_RESULT;
    }
    memset(&w, 0, sizeof w);
    w.api = api;
    w.n = n;
    memcpy(w.h, h, n * sizeof h[0]);
    w.all = all;
    w.msg = msg;
    w.mask = mask;
    if (msg) ss_thread_queue(cur, 1);
    r = eval_objects(&w, cur, 1);
    if (r != PENDING) {
        if (msg) {
            ss_spin_lock(&q_lock);
            T[cur].q.changebits = 0;
            ss_spin_unlock(&q_lock);
        }
        return r;
    }
    if (ms == 0) {
        if (msg) {
            ss_spin_lock(&q_lock);
            T[cur].q.changebits = 0;
            ss_spin_unlock(&q_lock);
        }
        return SS_WAIT_TIMEOUT_RESULT;
    }
    if (ss_is_os_worker) {
        double start_ms = ss_audio_now_ms ? ss_audio_now_ms() : -1.0;
        double dl_ms = (ms == INFINITE_ || start_ms < 0.0) ? -1.0 : (start_ms + (double)ms);
        uint32_t *mwaiters = NULL;
        uint32_t *mword = ss_event_multi_futex(&mwaiters);
        int single_thr = (n == 1u && !msg && ss_thread_owns_handle(h[0])) ? handle_index(h[0]) : -1;

        for (;;) {
            uint32_t seq;
            int64_t wait_ns = 5000000LL;

            if (single_thr >= 1 && T[single_thr].is_os) {
                seq = __atomic_load_n(&T[single_thr].os_done_futex, __ATOMIC_ACQUIRE);
                r = eval_objects(&w, cur, 1);
                if (r != PENDING) return r;
                if (dl_ms >= 0.0) {
                    double rem = dl_ms - ss_audio_now_ms();
                    if (rem <= 0.0) return SS_WAIT_TIMEOUT_RESULT;
                    if (rem < 5.0) wait_ns = (int64_t)(rem * 1000000.0);
                    if (wait_ns < 50000LL) wait_ns = 50000LL;
                }
                ss_thread_os_wait_begin(SS_OS_WAIT_OBJECTS, n ? h[0] : 0, NULL);
                if (ss_futex_wait32) (void)ss_futex_wait32(&T[single_thr].os_done_futex, seq, wait_ns);
                ss_thread_os_wait_end();
                continue;
            }
            __atomic_fetch_add(mwaiters, 1u, __ATOMIC_SEQ_CST);
            seq = __atomic_load_n(mword, __ATOMIC_ACQUIRE);
            r = eval_objects(&w, cur, 1);
            if (r != PENDING) {
                __atomic_fetch_sub(mwaiters, 1u, __ATOMIC_RELEASE);
                if (msg) {
                    ss_spin_lock(&q_lock);
                    T[cur].q.changebits = 0;
                    ss_spin_unlock(&q_lock);
                }
                return r;
            }
            if (dl_ms >= 0.0) {
                double rem = dl_ms - ss_audio_now_ms();
                if (rem <= 0.0) {
                    __atomic_fetch_sub(mwaiters, 1u, __ATOMIC_RELEASE);
                    if (msg) {
                        ss_spin_lock(&q_lock);
                        T[cur].q.changebits = 0;
                        ss_spin_unlock(&q_lock);
                    }
                    return SS_WAIT_TIMEOUT_RESULT;
                }
                if (rem < 5.0) wait_ns = (int64_t)(rem * 1000000.0);
                if (wait_ns < 50000LL) wait_ns = 50000LL;
            }
            ss_thread_os_wait_begin(SS_OS_WAIT_OBJECTS, n ? h[0] : 0, NULL);
            if (ss_futex_wait32) (void)ss_futex_wait32(mword, seq, wait_ns);
            ss_thread_os_wait_end();
            __atomic_fetch_sub(mwaiters, 1u, __ATOMIC_RELEASE);
            if (ms != INFINITE_ && dl_ms < 0.0) return SS_WAIT_TIMEOUT_RESULT;
        }
    }
    if (trace_site_changed()) {   /* Issue #1502: the objects of the wait (a thread's handle is one of the pseudo handles of ss_thread), at a call site that changed */
        char buf[480], sw[320];
        int m;

        words_at(sw, sizeof sw, R[4], stack_top(cur));
        m = snprintf(buf, sizeof buf, "fle-thread: wait-objects %s thread %u n %u all %d h0 %#llx h1 %#llx ms %u%s\n", api, cur, n, all,
                     (unsigned long long)(n > 0 ? h[0] : 0), (unsigned long long)(n > 1 ? h[1] : 0), ms, sw);
        if (m > 0 && (size_t)m < sizeof buf && write(2, buf, (size_t)m) < 0) { /* the line is lost; the wait is the same */ }
    }
    if (nthr < 2) {
        ss_stop(api, ms == INFINITE_ ? "INFINITE time-out on objects that are not signaled would never return (no other thread exists)"
                                       : "a finite time-out on objects that are not signaled: no other thread exists, so only the virtual clock could end it (not modelled for one thread)");
    }
    begin_wait(W_OBJECTS, api, ms);
    T[cur].w.n = n;
    memcpy(T[cur].w.h, h, n * sizeof h[0]);
    T[cur].w.all = all;
    T[cur].w.msg = msg;
    T[cur].w.mask = mask;
    park();
    r = T[cur].w.result;
    if (msg) {
        ss_spin_lock(&q_lock);
        T[cur].q.changebits = 0;
        ss_spin_unlock(&q_lock);
    }
    return r;
}

void ss_imp_WaitForMultipleObjects(void)
{
    static const char api[] = "WaitForMultipleObjects";
    uint32_t n = (uint32_t)R[1], all = (uint32_t)R[8] != 0, ms = (uint32_t)R[9];
    uint64_t ph = R[2], h[SS_MAXIMUM_WAIT_OBJECTS];
    uint32_t i;

    if (n == 0 || n > SS_MAXIMUM_WAIT_OBJECTS) {
        fail(SS_W32_ERR_INVALID_PARAMETER, SS_WAIT_FAILED_RESULT); /* the page: nCount cannot be zero, and at most MAXIMUM_WAIT_OBJECTS; no code is named: 87 is a choice */
        return;
    }
    if (ph == 0) ss_stop(api, "lpHandles is NULL: the page gives no behaviour");
    for (i = 0; i < n; i++) h[i] = ss_ld(ph + 8u * i, 8);
    R[0] = ss_thread_wait_objects(api, n, h, (int)all, ms, 0, 0);
}

/* kernel32!WaitForMultipleObjectsEx: DWORD f(DWORD nCount rcx, const HANDLE *lpHandles rdx, BOOL bWaitAll r8d, DWORD dwMilliseconds r9d, BOOL bAlertable [5]) (decision 0126, PROVISIONAL, wall 66). Learn
 * (WaitForMultipleObjectsEx): "Waits until one or all of the specified objects are in the signaled state, an I/O completion routine or asynchronous procedure call (APC) is queued to the thread, or the time-out interval
 * elapses"; bAlertable: "If this parameter is TRUE and the thread is in the waiting state, the function returns when the system queues an I/O completion routine or APC, and the thread runs the routine or function.
 * Otherwise, the function does not return and the completion routine or APC function is not executed"; "A completion routine is queued when the ReadFileEx or WriteFileEx function in which it was specified has
 * completed ... An APC is queued when you call QueueUserAPC"; WAIT_IO_COMPLETION 0xC0 is the result when an APC ended the wait. This runtime answers no ReadFileEx, WriteFileEx or QueueUserAPC (no row), so no
 * completion routine and no APC can ever be queued to a thread: bAlertable changes nothing, and the wait is the wait of WaitForMultipleObjects (S-alertable-no-apc: it follows from the missing APIs; it is revised the
 * day one of them is answered). The guest passes bAlertable 0 or 1 (the call at 0x481242 passes 0 in the fifth slot). Every other rule is WaitForMultipleObjects'. */
void ss_imp_WaitForMultipleObjectsEx(void)
{
    static const char api[] = "WaitForMultipleObjectsEx";
    uint32_t n = (uint32_t)R[1], all = (uint32_t)R[8] != 0, ms = (uint32_t)R[9];
    uint64_t ph = R[2], h[SS_MAXIMUM_WAIT_OBJECTS];
    uint32_t i;

    if (n == 0 || n > SS_MAXIMUM_WAIT_OBJECTS) {
        fail(SS_W32_ERR_INVALID_PARAMETER, SS_WAIT_FAILED_RESULT);
        return;
    }
    if (ph == 0) ss_stop(api, "lpHandles is NULL: the page gives no behaviour");
    for (i = 0; i < n; i++) h[i] = ss_ld(ph + 8u * i, 8);
    R[0] = ss_thread_wait_objects(api, n, h, (int)all, ms, 0, 0);
}

void ss_imp_MsgWaitForMultipleObjects(void)
{
    static const char api[] = "MsgWaitForMultipleObjects";
    uint32_t n = (uint32_t)R[1], all = (uint32_t)R[8] != 0, ms = (uint32_t)R[9], mask = (uint32_t)ss_arg(5);
    uint64_t ph = R[2], h[SS_MAXIMUM_WAIT_OBJECTS];
    uint32_t i;

    if (n > SS_MAXIMUM_WAIT_OBJECTS - 1u) {
        fail(SS_W32_ERR_INVALID_PARAMETER, SS_WAIT_FAILED_RESULT);
        return;
    }
    if (all) ss_stop(api, "fWaitAll TRUE (all the objects signaled and an input event): not modelled");
    if (n > 0 && ph == 0) ss_stop(api, "pHandles is NULL with nCount > 0: the page gives no behaviour");
    for (i = 0; i < n; i++) h[i] = ss_ld(ph + 8u * i, 8);
    R[0] = ss_thread_wait_objects(api, n, h, 0, ms, 1, mask);
}

/* user32!MsgWaitForMultipleObjectsEx: DWORD f(DWORD nCount rcx, const HANDLE *pHandles rdx, DWORD dwMilliseconds r8d, DWORD dwWakeMask r9d, DWORD dwFlags [5]). */
void ss_imp_MsgWaitForMultipleObjectsEx(void)
{
    static const char api[] = "MsgWaitForMultipleObjectsEx";
    uint32_t n = (uint32_t)R[1], ms = (uint32_t)R[8], mask = (uint32_t)R[9], flags = (uint32_t)ss_arg(5);
    uint64_t ph = R[2], h[SS_MAXIMUM_WAIT_OBJECTS];
    uint32_t i;

    if (n > SS_MAXIMUM_WAIT_OBJECTS - 1u) {
        fail(SS_W32_ERR_INVALID_PARAMETER, SS_WAIT_FAILED_RESULT);
        return;
    }
    if ((flags & 1u) && n > 0) ss_stop(api, "MWMO_WAITALL with handles: not modelled");
    if (n > 0 && ph == 0) ss_stop(api, "pHandles is NULL with nCount > 0: the page gives no behaviour");
    for (i = 0; i < n; i++) h[i] = ss_ld(ph + 8u * i, 8);
    R[0] = ss_thread_wait_objects(api, n, h, 0, ms, 1, mask);
}

/* ---- critical sections (ss_sys.c) ---- */
void ss_thread_wait_cs(const char *api, uint64_t addr)
{
    begin_wait(W_CS, api, INFINITE_);
    T[cur].w.cs_addr = addr;
    park();
}

/* ---- condition variables (ss_sys.c, SleepConditionVariableCS) ----
 * ss_thread_wait_cv parks the running thread on the variable at addr until its record rec is ready (ss_cv_waiter_ready: a wake of the variable from any
 * thread, which then calls ss_thread_wake_check, or the time-out of the record, which the scheduler decides under the list lock) or ms elapses (INFINITE_:
 * no time-out). The caller holds no section here. Called only when more than one guest thread exists (with one thread nothing could set the flag). */
void ss_thread_wait_cv(const char *api, uint64_t addr, uint32_t ms, void *rec)
{
    begin_wait(W_CV, api, ms);
    T[cur].w.cv_addr = addr;
    T[cur].w.cv_rec = rec;
    park();
}

/* ---- the message queues ---- */
void ss_thread_queue_lock(void) { ss_spin_lock(&q_lock); }
void ss_thread_queue_unlock(void) { ss_spin_unlock(&q_lock); }

void ss_thread_sent_done(ss_sent *s)
{
    __atomic_store_n(&s->done, 1, __ATOMIC_RELEASE);
    __atomic_fetch_add(&sent_wake_seq, 1u, __ATOMIC_RELEASE);
    if (ss_futex_notify) (void)ss_futex_notify(&sent_wake_seq, UINT32_MAX);
    ss_thread_wake_check();
}

ss_tqueue *ss_thread_queue(unsigned idx, int create)
{
    ensure_init();
    if (idx >= __atomic_load_n(&nthr, __ATOMIC_ACQUIRE)) return NULL;
    if (!T[idx].q.exists) {
        if (!create) return NULL;
        T[idx].q.exists = 1;
    }
    return &T[idx].q;
}

static int match(const ss_tmsg *m, uint64_t fhwnd, uint32_t fmin, uint32_t fmax)
{
    if (fhwnd == (uint64_t)-1) {
        if (m->hwnd != 0) return 0;
    } else if (fhwnd != 0 && m->hwnd != fhwnd) {
        return 0;
    }
    if (fmin == 0 && fmax == 0) return 1;
    return m->msg >= fmin && m->msg <= fmax;
}

int ss_thread_queue_find(const ss_tqueue *q, uint64_t fhwnd, uint32_t fmin, uint32_t fmax)
{
    uint32_t i;

    for (i = 0; i < q->count; i++)
        if (match(&q->q[(q->head + i) % q->cap], fhwnd, fmin, fmax)) return (int)i;
    return -1;
}

ss_tmsg ss_thread_queue_remove(ss_tqueue *q, int pos)
{
    ss_tmsg m = q->q[(q->head + (uint32_t)pos) % q->cap];
    uint32_t i;

    for (i = (uint32_t)pos; i + 1 < q->count; i++) q->q[(q->head + i) % q->cap] = q->q[(q->head + i + 1) % q->cap];
    q->count--;
    return m;
}

int ss_thread_post(unsigned idx, uint64_t hwnd, uint32_t msg, uint64_t wp, uint64_t lp)
{
    ss_tqueue *q;
    ss_tmsg *m;
    int32_t ptx = 0, pty = 0;

    if (ss_input_pointer) ss_input_pointer(&ptx, &pty);         /* decision 0136: the cursor position when the message was posted (Learn MSG.pt) */
    ss_spin_lock(&q_lock);
    q = ss_thread_queue(idx, 1);
    if (!q || q->count >= SS_QUEUE_LIMIT) {
        ss_spin_unlock(&q_lock);
        return 0;
    }
    if (q->count == q->cap) {
        uint32_t nc = q->cap ? q->cap * 2u : 16u, i;
        ss_tmsg *nq = (ss_tmsg *)malloc(nc * sizeof *nq);

        if (!nq) {
            ss_spin_unlock(&q_lock);
            ss_stop("PostMessageW", "out of memory");
        }
        for (i = 0; i < q->count; i++) nq[i] = q->q[(q->head + i) % q->cap];
        free(q->q);
        q->q = nq;
        q->cap = nc;
        q->head = 0;
    }
    m = &q->q[(q->head + q->count) % q->cap];
    m->hwnd = hwnd;
    m->msg = msg;
    m->wp = wp;
    m->lp = lp;
    m->time = (uint32_t)(now_ticks() / SS_TICKS_PER_MS);
    m->ptx = ptx;
    m->pty = pty;
    q->count++;
    q->changebits |= SS_QS_POSTMESSAGE | SS_QS_ALLPOSTMESSAGE;
    ss_spin_unlock(&q_lock);
    ss_thread_wake_check();
    return 1;
}

void ss_thread_send(unsigned to, ss_sent *s)
{
    ss_tqueue *q;

    ss_spin_lock(&q_lock);
    q = ss_thread_queue(to, 1);
    __atomic_store_n(&s->done, 0, __ATOMIC_RELAXED);
    s->next = NULL;
    s->sender = cur;
    if (q->sent_tail) q->sent_tail->next = s;
    else q->sent_head = s;
    q->sent_tail = s;
    q->changebits |= SS_QS_SENDMESSAGE;
    ss_spin_unlock(&q_lock);
    ss_thread_wake_check();
}

ss_sent *ss_thread_dequeue_sent(unsigned idx)
{
    ss_tqueue *q;
    ss_sent *s;

    ss_spin_lock(&q_lock);
    q = ss_thread_queue(idx, 0);
    if (!q || !q->sent_head) {
        ss_spin_unlock(&q_lock);
        return NULL;
    }
    s = q->sent_head;
    q->sent_head = s->next;
    if (!q->sent_head) q->sent_tail = NULL;
    s->next = NULL;
    ss_spin_unlock(&q_lock);
    return s;
}

void ss_thread_wait_message(const char *api, int kind, uint64_t fhwnd, uint32_t fmin, uint32_t fmax)
{
    begin_wait(kind == 2 ? W_MSG_WAIT : W_MSG_GET, api, INFINITE_);
    T[cur].w.fhwnd = fhwnd;
    T[cur].w.fmin = fmin;
    T[cur].w.fmax = fmax;
    park();
}

void ss_thread_wait_sent(const char *api, ss_sent *s, unsigned to)
{
    (void)to;
    if (ss_is_os_worker) {
        while (!__atomic_load_n(&s->done, __ATOMIC_ACQUIRE)) {
            uint32_t seq = __atomic_load_n(&sent_wake_seq, __ATOMIC_ACQUIRE);
            if (__atomic_load_n(&s->done, __ATOMIC_ACQUIRE)) return;
            ss_thread_os_wait_begin(SS_OS_WAIT_SENT, 0, api);
            if (ss_futex_wait32) (void)ss_futex_wait32(&sent_wake_seq, seq, 2000000LL);
            ss_thread_os_wait_end();
        }
        return;
    }
    for (;;) {
        if (__atomic_load_n(&s->done, __ATOMIC_ACQUIRE)) return;
        begin_wait(W_SENT, api, INFINITE_);
        T[cur].w.sent = s;
        park();
        if (__atomic_load_n(&s->done, __ATOMIC_ACQUIRE)) return;
        if (ss_win_process_sent) ss_win_process_sent(api);
    }
}
