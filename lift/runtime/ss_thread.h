/* Cooperative guest threads (docs/decisions/0122-cooperative-threads.md, PROVISIONAL; the static survey is docs/investigations/thread-model.md, option T2).
 *
 * The guest's threads run the guest's own instructions, one at a time, all on the one host thread (so ss_host_tid() and the 14 single-thread checks
 * of decision 0054 are unchanged). A thread is given up only inside one of the waiting or yielding APIs below; between two of them a thread runs
 * without interruption -- EXCEPT for the deterministic pseudo-preemption of decision 0147 (the block "decision 0147" below): after the first CreateThread, a slice ends
 * every SS_PREEMPT_SLICE_DISPATCHES indirect calls of the guest and may give the processor to another ready thread. Which thread runs next is a CHOICE WITHOUT A SOURCE (decision 0122): round robin by creation order, priorities ignored; with ss_thread_set_priorities(1) (decision 0234 (mt3), Learn "Scheduling Priorities") the ready thread of the highest priority, the same priority in rotation. When
 * every thread waits, the virtual clock (ss_sys.h) is moved to the smallest deadline; when no thread can ever run again, the run stops by name.
 *
 * The FIRST thread (the one that called into the guest: the harness's) keeps the legacy single-thread storage (ss_tls_values, the last error of
 * ss_imports.c, the static priority state of ss_proc.c, the __thread locale of ss_locale.c, ss_teb): a program that never creates a thread behaves
 * exactly as before. Only a thread that CreateThread made has its own slots, which the accessors below hand out (NULL for the first thread).
 *
 * Same convention as ss_imports.h for the rows: arguments in R[1] (rcx), R[2] (rdx), R[8] (r8), R[9] (r9), from the fifth on on the guest stack
 * (ss_arg); the Win32 return value in R[0]; the guest return address stays on the stack for the caller's ret.
 *
 * Native only: the stack switch is makecontext/swapcontext. The emscripten build compiles but stops by name at the first CreateThread (stage S3, JSPI,
 * is not built here). Every function below that other runtime files call is declared weak there (SS_THREAD_REF): a program that links no ss_thread.c
 * has one thread, as before. */
#ifndef SS_THREAD_H
#define SS_THREAD_H

#include <stdint.h>
#include <stdio.h>

#ifdef SS_THREAD_IMPL
#define SS_THREAD_REF
#else
#define SS_THREAD_REF __attribute__((weak))
#endif

/* Handle of the thread with table index i (i = 0 is the first thread, the one that called CreateFruityInstance): SS_THREAD_HANDLE_BASE + 4 * (i + 1),
 * never reused (a choice without a source: Learn gives no value for a handle). The first thread's handle is never handed out (no import returns it:
 * OpenThread is not imported). The region lies above the Authenticode handles (0x7FFA90000000, ss_vfs.h) and below the stub rows of the FRUITY harness
 * (0x7FFB00000000). */
#define SS_THREAD_HANDLE_BASE UINT64_C(0x7FFAA0000000)
#define SS_THREAD_REGION_SIZE UINT64_C(0x10000000)
/* The most threads this table holds (a limit of this environment, not a Windows rule). The guest thread id of table index i is SS_EMULATED_TID + i
 * (ss_imports.h, decision 0056). */
#define SS_THREAD_MAX 256u

#define SS_STILL_ACTIVE                      259u        /* Learn GetExitCodeThread: the constant STILL_ACTIVE (259 is its value in winbase.h) */
#define SS_CREATE_SUSPENDED                  0x00000004u /* Learn CreateThread flags table */
#define SS_STACK_SIZE_PARAM_IS_A_RESERVATION 0x00010000u /* Learn CreateThread flags table */
#define SS_THREAD_DEFAULT_STACK              (UINT64_C(1) << 20) /* Learn CreateThread Remarks: "By default, every thread has one megabyte of stack space" */
#define SS_THREAD_CSTACK_BYTES               (UINT64_C(16) << 20) /* the host C stack of a thread: a limit of this environment */
#define SS_MAXIMUM_SUSPEND_COUNT             127u        /* the pages name the constant only; 127 is the winnt.h value (unofficial) */
#define SS_MAXIMUM_WAIT_OBJECTS              64u         /* the pages name the constant only; 64 is the winnt.h value (unofficial) */
#define SS_THREAD_TLS_SLOTS                  1088u       /* equals SS_TLS_MAX_INDEXES of ss_imports.c (tests/wall_fr8.rs checks it) */
#define SS_THREAD_FLS_SLOTS                  4096u       /* equals SS_FLS_MAX_INDEXES of ss_imports.c */

/* Wait results (Learn WaitForSingleObject, WaitForMultipleObjects, MsgWaitForMultipleObjects). */
#define SS_WAIT_TIMEOUT_RESULT 0x00000102u   /* the MsgWait page says "258L" = 0x102 */
#define SS_WAIT_FAILED_RESULT  0xFFFFFFFFu

/* Queue status bits (Learn GetQueueStatus) and the message ids used here (Learn WM_QUIT: 0x0012 in winuser.h, the pages name the constant). */
#define SS_QS_KEY            0x0001u
#define SS_QS_MOUSEMOVE      0x0002u
#define SS_QS_MOUSEBUTTON    0x0004u
#define SS_QS_POSTMESSAGE    0x0008u
#define SS_QS_TIMER          0x0010u
#define SS_QS_PAINT          0x0020u
#define SS_QS_SENDMESSAGE    0x0040u
#define SS_QS_HOTKEY         0x0080u
#define SS_QS_ALLPOSTMESSAGE 0x0100u
#define SS_WM_QUIT           0x0012u
#define SS_QUEUE_LIMIT       10000u      /* Learn PostMessage: "There is a limit of 10,000 posted messages per message queue" */
#define SS_ERROR_NOT_ENOUGH_QUOTA   1816u /* System Error Codes 1700-3999: ERROR_NOT_ENOUGH_QUOTA 1816 (0x718) */
#define SS_ERROR_INVALID_THREAD_ID  1444u /* System Error Codes 1300-1699: ERROR_INVALID_THREAD_ID 1444 (0x5A4) */

/* The virtual refresh rate of DwmFlush (decision 0122, with decision 0098's EnumDisplaySettingsW 60 Hz): frame k begins at ceil(k * 10^7 / HZ) ticks of 100 ns
 * since the virtual boot (the clock's zero, ss_sys.h). The 60 was A CHOICE WITHOUT A SOURCE (the Learn page does not say how long DwmFlush waits or what it waits for);
 * on a real Windows the guest runs at the monitor's refresh rate (decision 0166, ui1: the guest's UI cycle follows DwmFlush, measured 2.00x the cycles and the draws at 120).
 * ui1 (decision 0166, PROVISIONAL): SS_DWM_HZ is the DEFAULT (60u); the environment variable SS_DWM_HZ=<hertz>, which the manifest's
 * engine.env can carry like the other SS_* variables, overrides it at run time (ss_display_hz(): read once, 24..1000, anything else is ignored with a line on stderr). The same
 * number is what EnumDisplaySettingsW reports (ss_monitor.c), so the two cannot disagree unless SS_DISPLAYSETTINGS_FREQUENCY is also set. Unset: 60, the arithmetic and the results are those of decision 0122. */
#define SS_DWM_HZ 60u
/* The effective refresh rate (hertz) of the virtual display: the environment variable SS_DWM_HZ, else the SS_DWM_HZ default above. */
uint32_t ss_display_hz(void) SS_THREAD_REF;
/* The refresh rate EnumDisplaySettingsW reports (see ss_thread.c): SS_DISPLAYSETTINGS_FREQUENCY in the environment, else ss_display_hz(). */
uint32_t ss_display_settings_hz(void) SS_THREAD_REF;
/* Issue #1402: the page's measured rate of requestAnimationFrame, put in at an idle (ss_g3_hz): 24..1000, else 0 and nothing changes. Once put, and until the guest has taken its rate
 * (ss_thread_latch_dwm_hz), ss_display_hz() and ss_display_settings_hz() answer it; after that they answer the latched rate and a put does not change them. */
int ss_display_hz_put(uint32_t hz) SS_THREAD_REF;
/* The rate the guest was first given by DwmGetCompositionTimingInfo (ss_dwm.c), latched at that first call. From then on ss_display_hz() answers it (DwmFlush and the frame pacing
 * use it) and a later ss_display_hz_put does not change that pace: the guest caches 1000 / rate ms per tick (TSharedAnimTimer, Start), so the flush rate must stay the rate it was told. 0 = not latched yet. */
void ss_thread_latch_dwm_hz(uint32_t hz) SS_THREAD_REF;
/* Issue #1402: the number of DwmFlush calls so far. */
uint64_t ss_thread_dwm_flushes(void) SS_THREAD_REF;
/* Marks the calling cooperative thread as an active UI overlay animator (e.g. TLayeredControlThread / TDragThumbForm) so post-boot scheduling does not starve it at below-normal priority. */
void ss_thread_mark_ui_overlay(void) SS_THREAD_REF;
/* Lets a ready DwmFlush timer thread (TTimerThread) catch up missed vblanks after a heavy paint/blit before WndProc clears posted_pending. */
void ss_thread_dwm_catchup(void) SS_THREAD_REF;
/* Defers cooperative slice preemption (resets dispatch/backedge limits and last_sched_ms) across multi-call guest init sequences that must not yield mid-way. */
void ss_thread_defer_slice(void) SS_THREAD_REF;
/* True once cold boot reached its first idle (or external audio is actively pacing), enabling wall-clock sync without letting boot splash starve init. */
int ss_thread_wall_paced(void) SS_THREAD_REF;

/* ---- decision 0147 (PROVISIONAL): deterministic pseudo-preemption (an exception to decision 0122's "a thread is given up only inside one of the waiting or yielding APIs") ----
 * From the first CreateThread on, every SS_PREEMPT_SLICE_DISPATCHES indirect calls of the guest (ss_progress_count of ss_dispatch.h; the count is the same for native, wasm, -O0 and -O2) end one slice: the virtual
 * clock is moved by SS_PREEMPT_SLICE_TICKS, the waits whose time has come are tested and the next ready thread (creation order; with ss_thread_set_priorities(1) one of the same or a higher priority than the running one) runs; the preempted thread stays ready. A slice ends a thread's turn only while the
 * thread is not inside a callback of the runtime (ss_callback_depth() <= SS_PREEMPT_MAX_DEPTH: the thread's own outermost guest call is depth 1, a window procedure called by DispatchMessageW is depth 2); inside a
 * callback the slice is skipped (the clock is not moved either), so a window procedure, EnumWindows callback or timer procedure still runs without interruption, as under decision 0122. Every value is a CHOICE
 * WITHOUT A SOURCE (S-vclock-*, decision 0147; SS_PREEMPT_SLICE_TICKS was corrected by decision 0279). There is NO environment variable for them: SS_PREEMPT, SS_PREEMPT_DISPATCHES and SS_PREEMPT_TICKS,
 * which decision 0147 named, do not exist in this runtime (nothing reads them; decision 0243 folded them into these constants). */
#define SS_PREEMPT_SLICE_DISPATCHES 4096u   /* S-vclock-slice-progress */
#define SS_PREEMPT_SLICE_TICKS      2500u   /* S-vclock-slice-time: 0.25 ms of 100 ns ticks, so 4096 indirect calls = 0.25 ms, about 61 ns each (decision 0279; decision 0147 chose 10000u = 1 ms = 244 ns, 2.13 times the 114 ns the lifted mixer measured per indirect call in decision 0275) */
#define SS_PREEMPT_MAX_DEPTH        1u      /* S-vclock-depth */
/* #1352: a back edge of the lifted code (ss_loop_tick, ss_dispatch.h) is a scheduler point every SS_LOOP_SLICE_BACKEDGES back edges from the first CreateThread on. Unlike a slice it moves no
 * clock (the clock is the indirect calls' progress, decision 0147), and the rule for a callback is the same (no switch at a depth above SS_PREEMPT_MAX_DEPTH; the audio device is refilled there). */
#define SS_LOOP_SLICE_BACKEDGES     4096u
/* #1393: a spin-wait back edge inside a callback gives the processor only after this many back edges (ss_spin_slice): a spin that ends sooner is not interrupted, a stuck one is. */
#define SS_SPIN_DEEP_BACKEDGES      1048576u

typedef struct {
    int armed;                     /* the first CreateThread has happened and SS_PREEMPT is not 0 */
    uint64_t slices;               /* slice ends that moved the clock (the thread was not inside a callback) */
    uint64_t deferred;             /* slice ends skipped because the thread was inside a callback */
    uint64_t switches;             /* slice ends that gave the processor to another thread */
    uint64_t ticks;                /* virtual ticks added by slices */
    uint64_t progress;             /* ss_progress_count now */
    uint64_t spins;                /* spin-wait back edges that gave the processor, #1393 (ss_spin_slice) */
    uint64_t spins_deep;           /* the same, inside a callback of the runtime (depth above SS_PREEMPT_MAX_DEPTH) */
} ss_preempt_stats;

/* ---- the message queue of one thread (used by ss_win.c; Learn "About Messages and Message Queues") ---- */
typedef struct {
    uint64_t hwnd;                 /* 0 for a thread message (Learn MSG: "NULL when the message is a thread message") */
    uint32_t msg;
    uint64_t wp, lp;
    uint32_t time;                 /* the virtual clock in ms when it was posted */
    int32_t ptx, pty;              /* the cursor position when it was posted: (0, 0) (the virtual cursor has no position; a choice) */
} ss_tmsg;

typedef struct ss_sent {          /* a message sent by another thread, waiting for the receiving thread's retrieval call (Learn SendMessage) */
    uint64_t hwnd;
    uint32_t msg;
    uint64_t wp, lp;
    uint64_t result;
    int done;
    unsigned sender;               /* thread index of the blocked sender */
    struct ss_sent *next;
} ss_sent;

typedef struct {
    int exists;                    /* a thread has no queue until a call that needs one (Learn: made at the thread's first call of a user function) */
    ss_tmsg *q;                   /* the posted messages, first in first out */
    uint32_t head, count, cap;
    ss_sent *sent_head, *sent_tail;
    int quit;                      /* PostQuitMessage: WM_QUIT is not in the FIFO, it is delivered when no other posted message matches */
    int32_t quit_code;
    uint32_t changebits;           /* QS_ bits of the input added since the thread last looked (Learn GetQueueStatus low word / MsgWait "new input") */
} ss_tqueue;

/* The per-thread state of ss_proc.c: priority, background mode, thread error mode. */
typedef struct {
    int32_t prio;                  /* THREAD_PRIORITY_NORMAL (0) at creation (Learn CreateThread) */
    int background;
    uint32_t error_mode;
    int error_mode_set;
} ss_thread_pstate;

/* ---- the rows (appended to imports_table.rs) ---- */
/* kernel32!CreateThread: HANDLE f(LPSECURITY_ATTRIBUTES rcx, SIZE_T dwStackSize rdx, LPTHREAD_START_ROUTINE r8, LPVOID lpParameter r9, DWORD dwCreationFlags [5], LPDWORD lpThreadId [6]).
 * kernel32!ResumeThread, SuspendThread: DWORD f(HANDLE rcx). kernel32!ExitThread: VOID f(DWORD rcx), does not return. kernel32!GetExitCodeThread: BOOL f(HANDLE rcx, LPDWORD rdx).
 * kernel32!WaitForMultipleObjects: DWORD f(DWORD nCount ecx, const HANDLE *lpHandles rdx, BOOL bWaitAll r8d, DWORD dwMilliseconds r9d).
 * user32!MsgWaitForMultipleObjects: DWORD f(DWORD nCount ecx, const HANDLE *pHandles rdx, BOOL fWaitAll r8d, DWORD dwMilliseconds r9d, DWORD dwWakeMask [5]).
 * dwmapi!DwmFlush: HRESULT f(void) (dwmapi.dll is virtual module N = 39). */
void ss_imp_CreateThread(void);
void ss_imp_ResumeThread(void);
void ss_imp_SuspendThread(void);
void ss_imp_ExitThread(void) __attribute__((noreturn));
void ss_imp_GetExitCodeThread(void);
void ss_imp_WaitForMultipleObjects(void);
/* Decision 0126 (wall 66): kernel32!WaitForMultipleObjectsEx: as WaitForMultipleObjects (no APC or completion routine can be queued here: bAlertable changes nothing). */
void ss_imp_WaitForMultipleObjectsEx(void);
void ss_imp_MsgWaitForMultipleObjects(void);
void ss_imp_MsgWaitForMultipleObjectsEx(void);
void ss_imp_DwmFlush(void);

/* ---- what the other runtime files call ---- */
/* The index of the running thread (0 = the first thread; 0 too when no thread was ever created). */
unsigned ss_thread_current(void) SS_THREAD_REF;
/* kernel32!Sleep: ms 0 gives the processor to another ready thread (returns at once when there is none); INFINITE (0xFFFFFFFF) never times out. */
void ss_thread_sleep(const char *api, uint32_t ms) SS_THREAD_REF;
/* Decision 0171: a new thread that runs the C function body(arg) (see ss_thread.c); returns its handle, 0 on failure. */
uint64_t ss_thread_spawn(void (*body)(uint64_t), uint64_t arg) SS_THREAD_REF;
/* Dedicated OS Web Worker pthread spawn (M3-B); falls back to cooperative ss_thread_spawn when OS workers are unavailable. Sets *is_os_out = 1 on OS worker spawn. */
uint64_t ss_thread_spawn_os(void (*body)(uint64_t), uint64_t arg, int *is_os_out) SS_THREAD_REF;
/* Queue synchronization + cross-worker sent-message completion wake helpers. */
void ss_thread_queue_lock(void) SS_THREAD_REF;
void ss_thread_queue_unlock(void) SS_THREAD_REF;
void ss_thread_sent_done(ss_sent *s) SS_THREAD_REF;
/* Issue #1499 (Phase B): the running thread ends with `code`, as ExitThread ends it (a program's thread that calls ExitProcess). Does not return. The first thread is not ended here. */
void ss_thread_end_running(uint32_t code) SS_THREAD_REF;
/* Sub-program thread-group slot (inherited across CreateThread from a ShellExecute program like PluginManager.exe): -1 for FL Studio threads. */
int ss_thread_get_prog_slot(void) SS_THREAD_REF;
void ss_thread_set_prog_slot(int slot) SS_THREAD_REF;
void ss_thread_terminate_prog(int slot, uint32_t code) SS_THREAD_REF;
/* kernel32!SwitchToThread: 1 when another thread ran, 0 when there was none ready. */
int ss_thread_switch(void) SS_THREAD_REF;
/* Waits for the objects (events: ss_event.c; threads). ms is the time-out in ms (0xFFFFFFFF = INFINITE). `msg` != 0 adds the input of the thread's queue (MsgWait...,
 * `mask` = dwWakeMask). Returns the DWORD result (WAIT_OBJECT_0 + i, WAIT_OBJECT_0 + n for input, WAIT_TIMEOUT, WAIT_FAILED with the last error set). */
uint32_t ss_thread_wait_objects(const char *api, uint32_t n, const uint64_t *h, int all, uint32_t ms, int msg, uint32_t mask) SS_THREAD_REF;
/* True when `h` lies in the thread handle region (an issued or a never issued value). */
int ss_thread_owns_handle(uint64_t h) SS_THREAD_REF;
/* ss_sys.c: the running thread found the critical section at `addr` owned by another thread; returns with the section acquired. */
void ss_thread_wait_cs(const char *api, uint64_t addr) SS_THREAD_REF;
/* Something that a waiting thread may wait for happened (an event was set, a section left, a message posted ...): the waiting threads are tested now, in the order they began to wait. */
void ss_thread_wake_check(void) SS_THREAD_REF;
void ss_thread_wake_cs(uint64_t addr) SS_THREAD_REF;
/* ss_sys.c: SleepConditionVariableCS parks a cooperative thread on the variable at addr for ms (SS_INFINITE: no time-out) until its waiter record rec is
 * ready (a wake of the variable, then ss_thread_wake_check, or the time-out decided by ss_cv_waiter_ready). Used when more than one guest thread exists. */
void ss_thread_wait_cv(const char *api, uint64_t addr, uint32_t ms, void *rec) SS_THREAD_REF;
void ss_thread_wake_event(uint64_t h) SS_THREAD_REF;
/* Slots of the running thread, NULL for the first thread (which keeps the legacy storage of its file). */
uint64_t *ss_thread_tls_values(void) SS_THREAD_REF;
/* Decision 0200 (wrp3): the PEB pointer of the running thread's TEB (ss_teb_cur), set when it is 0 (ss_thread.c). */
void ss_thread_set_peb(void) SS_THREAD_REF;
uint32_t *ss_thread_slot_last_error(void) SS_THREAD_REF;
uint32_t *ss_thread_slot_lcid(void) SS_THREAD_REF;
uint64_t *ss_thread_slot_fls(void) SS_THREAD_REF;
/* The priority state of the thread that `handle` names: the pseudo handle of GetCurrentThread (0xFFFFFFFFFFFFFFFE) is the running thread; a handle that CreateThread returned is that
 * thread; ok = 0 for any other value. NULL (with ok = 1) for the first thread, which keeps the static state of ss_proc.c. */
ss_thread_pstate *ss_thread_pstate_of(uint64_t handle, int *ok) SS_THREAD_REF;
/* Decision 0234 (mt3): SetThreadPriority tells the scheduler that the priority level of the thread that `handle` names is now `level` (the scheduler reads the levels at every choice of the next thread; this call only writes a line of the thread trace). */
void ss_thread_note_priority(uint64_t handle, int32_t level) SS_THREAD_REF;
/* The message queue of thread idx (made when `create`); NULL when it has none. */
ss_tqueue *ss_thread_queue(unsigned idx, int create) SS_THREAD_REF;
/* Appends a posted message (time and pt filled in) and wakes the owner when it waits; 0 when the queue is full (the caller sets ERROR_NOT_ENOUGH_QUOTA). */
int ss_thread_post(unsigned idx, uint64_t hwnd, uint32_t msg, uint64_t wp, uint64_t lp) SS_THREAD_REF;
/* Index of the posted message that matches the filter (hwnd NULL: any; (uint64_t)-1: thread messages only; else that window; min = max = 0: any id), or -1. */
int ss_thread_queue_find(const ss_tqueue *q, uint64_t fhwnd, uint32_t fmin, uint32_t fmax) SS_THREAD_REF;
/* Removes the posted message at queue position `pos` (from ss_thread_queue_find) and returns it. */
ss_tmsg ss_thread_queue_remove(ss_tqueue *q, int pos) SS_THREAD_REF;
/* Blocks the running thread until its queue has something for it (kind: 1 = GetMessage with the filter, 2 = WaitMessage); a sent message wakes it too. Returns after one wake. */
void ss_thread_wait_message(const char *api, int kind, uint64_t fhwnd, uint32_t fmin, uint32_t fmax) SS_THREAD_REF;
/* A sender waits for its sent message to be processed by thread `to` (cross-thread SendMessageW); it also wakes when a message is sent to it (so it can process it). */
void ss_thread_wait_sent(const char *api, ss_sent *s, unsigned to) SS_THREAD_REF;
/* Issue #3219: an OS worker (ss_is_os_worker) that blocks in a futex wait names the wait for the boot-sched line (ss_thread.c): the kind, the object (the section, the first handle, or 0),
 * and for SS_OS_WAIT_SENT the API name. The end clears it. Other threads are not recorded. */
enum { SS_OS_WAIT_NONE = 0, SS_OS_WAIT_CS, SS_OS_WAIT_SRW, SS_OS_WAIT_SENT, SS_OS_WAIT_OBJECTS, SS_OS_WAIT_MUTEX, SS_OS_WAIT_EVENT, SS_OS_WAIT_LDR, SS_OS_WAIT_SLEEP, SS_OS_WAIT_CV };
void ss_thread_os_wait_begin(unsigned kind, uint64_t obj, const char *api) SS_THREAD_REF;
void ss_thread_os_wait_end(void) SS_THREAD_REF;
/* Issue #3266: the return address of the host call that the running thread is in (0 when it is not known), read only; ss_sys.c takes it for the section that an OS worker takes. */
uint64_t ss_thread_call_pc(void) SS_THREAD_REF;
/* Issue #3266: an OS worker notes the sys import call that it enters (its name and the return address), for the boot-sched line only; ss_sys.c calls it at the start of each sys import. */
void ss_thread_host_note(const char *api) SS_THREAD_REF;
/* Issue #3407: the running thread notes the sys import that it enters and that call's first argument (R[1]) in its own record, for the boot-sched line only; ss_sys.c calls it at the start
 * of each sys import, on every thread (cooperative or an OS worker). */
void ss_thread_sys_note(const char *api, uint64_t arg) SS_THREAD_REF;
/* Issue #3393: the sys import that ss_thread_host_note entered returns (ss_sys.c, through its cleanup scope); an OS worker that is in a blocking JS call (ss_thread_wasm.c) enters and leaves it
 * with ss_thread_js_enter and ss_thread_js_leave. They record the phase of the worker for the boot-sched line only. */
void ss_thread_host_leave(void) SS_THREAD_REF;
void ss_thread_js_enter(void) SS_THREAD_REF;
void ss_thread_js_leave(void) SS_THREAD_REF;
/* Number of threads in the table (0 until the first CreateThread: the first thread is entered then); the virtual id and the index of a thread (-1 when no thread has that id). */
unsigned ss_thread_count(void) SS_THREAD_REF;
unsigned ss_thread_vid(unsigned idx) SS_THREAD_REF;
int ss_thread_index_of_vid(uint32_t vid) SS_THREAD_REF;
/* 1 when thread idx has finished. */
int ss_thread_is_done(unsigned idx) SS_THREAD_REF;
/* Decision 0280, L1c (PROVISIONAL): 1 when thread idx waits in its message loop (GetMessage, WaitMessage, MsgWaitForMultipleObjects) */
int ss_thread_in_message_wait(unsigned idx) SS_THREAD_REF;
/* The frame boundary DwmFlush waits for: the first 60 Hz boundary strictly after `now` (ticks of 100 ns). */
uint64_t ss_thread_next_frame_tick(uint64_t now) SS_THREAD_REF;
/* TlsFree: the slot of every other thread is cleared (Learn TlsFree does not say; the index is gone for all threads). */
void ss_thread_tls_clear(uint32_t idx) SS_THREAD_REF;
/* ss_win.c: a message sent to thread `to` (cross-thread SendMessageW) and the one the receiving thread takes next. */
void ss_thread_send(unsigned to, ss_sent *s) SS_THREAD_REF;
ss_sent *ss_thread_dequeue_sent(unsigned idx) SS_THREAD_REF;

/* The input-idle stop (decision 0122, stop condition (b)): when set, the scheduler stops by name at the first moment the first thread waits for input with an empty queue and no
 * other thread can run. Off by default; the FRUITY harness switches it on. */
void ss_thread_set_idle_stop(int on) SS_THREAD_REF;
/* Decision 0147: the counters of the pseudo-preemption (all zero, armed 0, while no thread was ever created). */
void ss_thread_preempt_stats(ss_preempt_stats *out) SS_THREAD_REF;
/* Prints the thread table, the queues and the virtual clock (the harness report). */
void ss_thread_report(FILE *f) SS_THREAD_REF;
/* Issue #1541: a log line of the libc mutexes the current guest thread holds, and the words at its guest stack pointer. */
void ss_thread_log_locks(const char *what) SS_THREAD_REF;
/* A trace of every switch on stderr (write(2)), for diagnosis. */
void ss_thread_set_trace(int on) SS_THREAD_REF;
int ss_thread_trace_on(void) SS_THREAD_REF;   /* Issue #1502: the trace is on (the other modules' diagnostic lines follow it) */
/* Issue #1502: one "fle-event:" line for an event call, and one line per thread of the table (the trace only) */
void ss_thread_trace_event(const char *what, uint64_t h, uint32_t v) SS_THREAD_REF;
void ss_thread_trace_table(void) SS_THREAD_REF;
/* Decision 0234 (mt3, PROVISIONAL): 1 = the scheduler orders the ready threads by their scheduling priority (Learn "Scheduling Priorities": the levels SetThreadPriority kept), 0 (the default) = the rotation in creation order of decision 0122, the priorities are only kept. */
void ss_thread_set_priorities(int on) SS_THREAD_REF;

#endif
