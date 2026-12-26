/* Event objects for IAT slots reached by a tail jump (docs/decisions/0050-event-sync.md; the pages read are listed in
 * docs/investigations/event-sync-run.md). Same convention as ss_imports.h: arguments in R[1] (rcx), R[2] (rdx), R[8] (r8),
 * R[9] (r9); the Win32 return value in R[0]; the guest return address stays on the stack for the caller's ret.
 * Single guest thread only: an event is a state machine {manual-reset or auto-reset, signaled or not}, and a wait that
 * would have to block (the event is not signaled and the time-out is not 0) stops the run through ss_stop (ss_env.h),
 * because there is no other thread that could ever signal it and the virtual clock (ss_sys.h) is not moved by a wait. A
 * case the Microsoft pages leave open, and every case this runtime does not implement, stops the run too.
 * Threads, mutexes, semaphores, timers, WaitForMultipleObjects and the alertable waits are not implemented. */
#ifndef SS_EVENT_H
#define SS_EVENT_H

#include <stdint.h>

/* Handles of event objects (decision 0050): SS_EVENT_HANDLE_BASE + 4 * (i + 1) for the i-th event, never reused, in a
 * region of SS_EVENT_REGION_SIZE bytes above the file-mapping handles (ss_vmap.h). The page gives no value for a
 * handle, so the value is a choice. */
#define SS_EVENT_HANDLE_BASE UINT64_C(0x7FFA80000000)
#define SS_EVENT_REGION_SIZE UINT64_C(0x10000000)

/* WaitForSingleObject results (Microsoft Learn, WaitForSingleObject, "Return value") and INFINITE (Learn: the
 * dwMilliseconds text; the number 0xFFFFFFFF is from windows-sys, docs.rs, unofficial). */
#define SS_WAIT_OBJECT_0 0x00000000u
#define SS_WAIT_TIMEOUT  0x00000102u
#define SS_WAIT_FAILED   0xFFFFFFFFu
#define SS_WAIT_INFINITE 0xFFFFFFFFu

/* kernel32!CreateEventW: HANDLE f(LPSECURITY_ATTRIBUTES, BOOL bManualReset, BOOL bInitialState, LPCWSTR lpName).
 * kernel32!SetEvent, ResetEvent: BOOL f(HANDLE). kernel32!WaitForSingleObject: DWORD f(HANDLE, DWORD dwMilliseconds). */
void ss_imp_CreateEventW(void);
void ss_imp_OpenEventW(void);
void ss_imp_CreateMutexW(void);
void ss_imp_ReleaseMutex(void);
void ss_imp_CreateSemaphoreW(void);
void ss_imp_ReleaseSemaphore(void);
void ss_imp_SetEvent(void);
void ss_imp_ResetEvent(void);
void ss_imp_WaitForSingleObject(void);
void ss_imp_WaitForSingleObjectEx(void);
void ss_imp_SignalObjectAndWait(void);

/* Decision 0122: -1 when `h` is not a live event handle, else its state (0 or 1); with consume != 0 a signaled auto-reset event becomes nonsignaled (the wait of a thread is satisfied by it).
 * ss_thread.c uses it to test the waits of the threads. */
int ss_event_wait_state(uint64_t h, int consume);

/* Decision 0139: the host-side SetEvent of the audio device (ss_event.c): 1 when `h` is a live event handle (it is signaled), else 0. */
int ss_event_host_set(uint64_t h);
/* Dedicated OS Web Worker futex wait helper: returns 1 when signaled (consumed if auto-reset), 0 on timeout, -1 on invalid handle. */
int ss_event_wait_os(uint64_t h, uint32_t ms);
/* Striped futex wake word for an event handle (for multi-object OS worker waits). */
uint32_t *ss_event_futex_word(uint64_t h, uint32_t **waiters_out);
/* Global multi-object futex wake word (woken whenever any event is signaled while multi-object OS waiters exist). */
uint32_t *ss_event_multi_futex(uint32_t **waiters_out);

/* Live event handles (for tests and tools), and the state of one handle: -1 when `h` is not a live event handle, 0
 * when it is not signaled, 1 when it is signaled. Neither moves any state. */
uint64_t ss_event_handle_count(void);
int ss_event_state(uint64_t h);

#endif
