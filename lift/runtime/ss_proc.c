/* Process and thread answers (docs/decisions/0020-process-and-time.md; the pages read are listed in
 * docs/investigations/import-proctime-spec.md). Single guest thread. A case the pages leave open stops the
 * run through ss_stop (ss_env.h); nothing is turned silently into a success. */
#define _GNU_SOURCE
#include <stdint.h>
#include <stdio.h>
#include <unistd.h>

#include "ss_runtime.h"
#include "ss_host.h"
#include "ss_imports.h"
#include "ss_env.h"
#include "ss_proc.h"
#include "ss_screen.h"
#include "ss_win.h"
/* weak: a link without ss_win.c (the unit tests of this file) has no window-API trace (ss_win.c) */
int ss_win_api_trace_on(void) __attribute__((weak));
#include "ss_com.h"
#include "ss_thread.h"
#include "ss_realmod.h"
#include "ss_sys.h"

static void ss_proc_check_thread(const char *api)
{
    (void)api;
}

/* MSDN GetCurrentProcess: the pseudo handle is "currently (HANDLE)-1". */
void ss_imp_GetCurrentProcess(void)
{
    ss_proc_check_thread("GetCurrentProcess");
    R[0] = SS_PSEUDO_PROCESS_HANDLE;
}

/* MSDN GetCurrentProcessId: DWORD; the page gives no value. SS_EMULATED_PID is a setting of this
 * environment. The result does not depend on the host (no getpid). */
void ss_imp_GetCurrentProcessId(void)
{
    ss_proc_check_thread("GetCurrentProcessId");
    R[0] = SS_EMULATED_PID;
}

/* MSDN GetCurrentThread: "a special constant"; the value is not on the page. -2 is an assumption. */
void ss_imp_GetCurrentThread(void)
{
    ss_proc_check_thread("GetCurrentThread");
    R[0] = SS_PSEUDO_THREAD_HANDLE;
}

/* MSDN SetLastError: VOID; sets the calling thread's last-error code (any 32-bit value). */
void ss_imp_SetLastError(void)
{
    ss_proc_check_thread("SetLastError");
    ss_set_last_error((uint32_t)R[1]);
}

/* ---- Error mode ----
 * MSDN SetErrorMode: the values are 0, SEM_FAILCRITICALERRORS 1, SEM_NOGPFAULTERRORBOX 2,
 * SEM_NOALIGNMENTFAULTEXCEPT 4, SEM_NOOPENFILEERRORBOX 0x8000; the return value is the previous mode;
 * once SEM_NOALIGNMENTFAULTEXCEPT is set, clearing it is ignored (parameter text). Bits outside the four
 * values are not defined by the page: the run stops. The initial mode 0 is the page's "system default". */
static uint32_t ss_proc_error_mode;
static int ss_thread_error_mode_set;
static uint32_t ss_thread_error_mode;

void ss_imp_SetErrorMode(void)
{
    uint32_t mode = (uint32_t)R[1];
    uint32_t prev = ss_proc_error_mode;

    ss_proc_check_thread("SetErrorMode");
    if (mode & ~(SS_SEM_FAILCRITICALERRORS | SS_SEM_NOGPFAULTERRORBOX | SS_SEM_NOALIGNMENTFAULTEXCEPT |
                 SS_SEM_NOOPENFILEERRORBOX))
        ss_stop("SetErrorMode", "a bit that the page does not list");
    if (prev & SS_SEM_NOALIGNMENTFAULTEXCEPT) mode |= SS_SEM_NOALIGNMENTFAULTEXCEPT;
    ss_proc_error_mode = mode;
    R[0] = prev;
}

/* kernel32!GetErrorMode (Issue #2742): UINT f(void). Learn: "Retrieves the process default error mode"; it returns the mode that SetErrorMode keeps, 0 before any call. */
void ss_imp_GetErrorMode(void)
{
    ss_proc_check_thread("GetErrorMode");
    R[0] = ss_proc_error_mode;
}

/* MSDN SetThreadErrorMode: values 0, 1, 2, 0x8000 (the page does not list 4); lpOldMode may be NULL and
 * gets the thread's previous mode; nonzero on success. "A thread inherits the error mode of the process":
 * until this thread sets a mode, the previous mode reported is the process mode (reading of that
 * sentence). */
void ss_imp_SetThreadErrorMode(void)
{
    uint32_t mode = (uint32_t)R[1];
    uint64_t pold = R[2];
    uint32_t prev;

    ss_proc_check_thread("SetThreadErrorMode");
    /* Decision 0126 (PROVISIONAL), wall 67 (S-threaderrormode-alignment): the guest's thread (a thread of FLEngine, 0x819110) passes SEM_NOALIGNMENTFAULTEXCEPT (4), a bit that the page of SetThreadErrorMode does not list
     * (it lists 0, SEM_FAILCRITICALERRORS 1, SEM_NOGPFAULTERRORBOX 2 and SEM_NOOPENFILEERRORBOX 0x8000) and for which it names no failure ("If the function fails, the return value is zero. To get extended error
     * information, call GetLastError": no code). The SetErrorMode page lists the bit and says that once it is set clearing it is ignored: the same bit is accepted here and kept in the thread's mode as any listed one
     * (the success value 1; the bit has no effect in this environment: no alignment fault exists in lifted code). Another bit still stops. */
    if (mode & ~(SS_SEM_FAILCRITICALERRORS | SS_SEM_NOGPFAULTERRORBOX | SS_SEM_NOALIGNMENTFAULTEXCEPT | SS_SEM_NOOPENFILEERRORBOX))
        ss_stop("SetThreadErrorMode", "a bit that neither the page of SetThreadErrorMode nor that of SetErrorMode lists");
    {
        /* Decision 0122: the thread error mode belongs to the running guest thread (the first thread keeps the statics above). */
        ss_thread_pstate *ps = ss_thread_pstate_of ? ({ int ok; ss_thread_pstate_of(SS_PSEUDO_THREAD_HANDLE, &ok); }) : NULL;
        uint32_t *mode_p = ps ? &ps->error_mode : &ss_thread_error_mode;
        int *set_p = ps ? &ps->error_mode_set : &ss_thread_error_mode_set;

        prev = *set_p ? *mode_p : ss_proc_error_mode;
        if (pold) ss_st(pold, 4, prev);
        *mode_p = mode;
        *set_p = 1;
    }
    R[0] = 1;
}

/* ---- Priorities ----
 * Only the two pseudo handles exist in this environment (no OpenProcess or CreateThread answer), so any
 * other handle is outside what the run can have produced: stop. The page's failure conditions for
 * background mode name the codes 402/403 (process) and 400/401 (thread) in System Error Codes. A value that
 * the page does not list stops the run. */
static uint32_t ss_prio_class = SS_NORMAL_PRIORITY_CLASS; /* the page: "no special scheduling needs" */
static int ss_proc_background;
static int32_t ss_thread_prio;                              /* the page: threads start at NORMAL (0) */

/* Decision 0234 (mt3): the scheduler (ss_thread.c) reads the level of the first thread here; the other threads keep theirs in ss_thread_pstate. */
int32_t ss_proc_first_thread_priority(void) { return ss_thread_prio; }
static int ss_thread_background;

void ss_imp_SetPriorityClass(void)
{
    uint64_t h = R[1];
    uint32_t cls = (uint32_t)R[2];

    ss_proc_check_thread("SetPriorityClass");
    if (h != SS_PSEUDO_PROCESS_HANDLE) ss_stop("SetPriorityClass", "a handle that GetCurrentProcess did not return");
    switch (cls) {
    case SS_PROCESS_MODE_BACKGROUND_BEGIN:
        if (ss_proc_background) {
            ss_set_last_error(SS_ERR_PROCESS_MODE_ALREADY_BACKGROUND);
            R[0] = 0;
            return;
        }
        ss_proc_background = 1;
        break;
    case SS_PROCESS_MODE_BACKGROUND_END:
        if (!ss_proc_background) {
            ss_set_last_error(SS_ERR_PROCESS_MODE_NOT_BACKGROUND);
            R[0] = 0;
            return;
        }
        ss_proc_background = 0;
        break;
    case SS_NORMAL_PRIORITY_CLASS:
    case SS_IDLE_PRIORITY_CLASS:
    case SS_HIGH_PRIORITY_CLASS:
    case SS_REALTIME_PRIORITY_CLASS:
    case SS_BELOW_NORMAL_PRIORITY_CLASS:
    case SS_ABOVE_NORMAL_PRIORITY_CLASS:
        ss_prio_class = cls;
        break;
    default:
        ss_stop("SetPriorityClass", "a priority class that the page does not list");
    }
    R[0] = 1;
}

/* kernel32!GetThreadPriority: int f(HANDLE hThread rcx) (decision 0129, wall 10). Learn: "Retrieves the priority value for the specified thread"; "If the function succeeds, the return value is the thread's priority
 * level" (one of -15, -2, -1, 0, 1, 2, 15, and -7 to 6 for a REALTIME class); "If the function fails, the return value is THREAD_PRIORITY_ERROR_RETURN" (0x7FFFFFFF in winbase.h: UNOFFICIAL; the page names the
 * constant only) and the last error says why. The value is the one SetThreadPriority kept for the thread (decision 0122 kept it and never used it; decision 0234 (mt3)'s scheduler orders the ready threads by it): the start value is NORMAL (0), the page's "threads start at
 * NORMAL" of SetThreadPriority. The pseudo handle of GetCurrentThread names the running thread; a handle that CreateThread returned names that thread; a closed one fails with ERROR_INVALID_HANDLE (6, the choice
 * made for SetThreadPriority); any other handle value stops (as SetThreadPriority does). THREAD_MODE_BACKGROUND_* are not priority values (they are modes) and are not returned. */
void ss_imp_GetThreadPriority(void)
{
    uint64_t h = R[1];
    int ok = 1;
    ss_thread_pstate *ps = NULL;

    ss_proc_check_thread("GetThreadPriority");
    if (h != SS_PSEUDO_THREAD_HANDLE && !(ss_thread_owns_handle && ss_thread_owns_handle(h)))
        ss_stop("GetThreadPriority", "a handle that GetCurrentThread or CreateThread did not return");
    if (ss_thread_pstate_of) ps = ss_thread_pstate_of(h, &ok);
    if (!ok) {
        ss_set_last_error(SS_W32_ERR_INVALID_HANDLE);
        R[0] = 0x7FFFFFFFu;
        return;
    }
    R[0] = (uint32_t)(ps ? ps->prio : ss_thread_prio);
}

void ss_imp_SetThreadPriority(void)
{
    uint64_t h = R[1];
    int32_t p = (int32_t)(uint32_t)R[2];
    /* Decision 0122: a handle that CreateThread returned names that thread (the page: hThread is "a handle to the thread whose priority value is to be set"); the pseudo handle of
     * GetCurrentThread names the running thread. The first thread keeps the statics above. The priority is kept and the scheduler orders the ready threads by it (decision 0234 (mt3); decision 0122 had ignored it, a choice). */
    int ok = 1;
    ss_thread_pstate *ps = NULL;
    int32_t *prio_p = &ss_thread_prio;
    int *bg_p = &ss_thread_background;

    ss_proc_check_thread("SetThreadPriority");
    if (h != SS_PSEUDO_THREAD_HANDLE && !(ss_thread_owns_handle && ss_thread_owns_handle(h)))
        ss_stop("SetThreadPriority", "a handle that GetCurrentThread or CreateThread did not return");
    if (ss_thread_pstate_of) ps = ss_thread_pstate_of(h, &ok);
    if (!ok) {
        ss_set_last_error(SS_W32_ERR_INVALID_HANDLE); /* a thread handle that was closed: the page names no code; 6 as for the other handle kinds */
        R[0] = 0;
        return;
    }
    if (ps) {
        prio_p = &ps->prio;
        bg_p = &ps->background;
    }
    switch (p) {
    case SS_THREAD_MODE_BACKGROUND_BEGIN:
        if (h != SS_PSEUDO_THREAD_HANDLE) ss_stop("SetThreadPriority", "THREAD_MODE_BACKGROUND_BEGIN with a handle other than GetCurrentThread's: the page says it is for the calling thread only");
        if (*bg_p) {
            ss_set_last_error(SS_ERR_THREAD_MODE_ALREADY_BACKGROUND);
            R[0] = 0;
            return;
        }
        *bg_p = 1;
        break;
    case SS_THREAD_MODE_BACKGROUND_END:
        if (h != SS_PSEUDO_THREAD_HANDLE) ss_stop("SetThreadPriority", "THREAD_MODE_BACKGROUND_END with a handle other than GetCurrentThread's: the page says it is for the calling thread only");
        if (!*bg_p) {
            ss_set_last_error(SS_ERR_THREAD_MODE_NOT_BACKGROUND);
            R[0] = 0;
            return;
        }
        *bg_p = 0;
        break;
    case -15: case -2: case -1: case 0: case 1: case 2: case 15:
        *prio_p = p;
        if (ss_thread_note_priority) ss_thread_note_priority(h, p);
        break;
    case -7: case -6: case -5: case -4: case -3: case 3: case 4: case 5: case 6:
        /* the page: allowed "if the thread has the REALTIME_PRIORITY_CLASS base class" */
        if (ss_prio_class != SS_REALTIME_PRIORITY_CLASS)
            ss_stop("SetThreadPriority", "a REALTIME-only priority value while the class is not REALTIME");
        *prio_p = p;
        if (ss_thread_note_priority) ss_thread_note_priority(h, p);
        break;
    default:
        ss_stop("SetThreadPriority", "a priority value that the page does not list");
    }
    R[0] = 1;
}

uint32_t ss_proc_priority_class(void) { return ss_prio_class; }

/* MSDN SwitchToThread: zero when "there are no other threads ready to execute". With nobody ready the call
 * gives up nothing, but it takes time, so the clock moves on (decision 0424): a loop that yields until a
 * sleeping thread's time has come ends. The page gives no count after which the call must stop. */
void ss_imp_SwitchToThread(void)
{
    ss_proc_check_thread("SwitchToThread");
    if (ss_thread_switch && ss_thread_count && ss_thread_count() > 1) {
        /* Decision 0122: another thread that is ready runs now and the return value is 1 (the page: nonzero when execution switched to another thread); with none ready it is 0. */
        if (ss_thread_switch()) {
            R[0] = 1;
            return;
        }
    }
    ss_sys_clock_yield();
    R[0] = 0;
}

/* msvcp140!_Thrd_yield (Issue #2894): void f(void), the yield of std::this_thread::yield. It gives up the time that SwitchToThread gives, and no result is returned. */
void ss_imp__Thrd_yield(void)
{
    ss_imp_SwitchToThread();
}

/* MSDN OutputDebugStringW: "If the application does not have a debugger and the system debugger is not
 * active, OutputDebugString does nothing." The run has no debugger. The string (optional, may be NULL) is
 * not read. */
void ss_imp_OutputDebugStringW(void)
{
    ss_proc_check_thread("OutputDebugStringW");
}

/* Issue #3114: the recent GetFileAttributesW and GetProcAddress results (ss_vfs.c, ss_modules.c). Weak: a program that links neither file keeps the stop line as before. */
void ss_vfs_attr_trace_text(char *out, size_t cap) __attribute__((weak));
void ss_modules_proc_trace_text(char *out, size_t cap) __attribute__((weak));
/* Issue #3192: the recent GetLastError results (ss_imports.c). Weak, as above. */
void ss_imports_last_error_trace_text(char *out, size_t cap) __attribute__((weak));

/* ---- Requests to end the process ----
 * Reaching one of these means the program asked to stop. Returning would let it run on after an exit
 * request, and a clean exit would hide that the run ended there, so the run is stopped with a message
 * that names the call and its arguments (decision 0020). The stop is ss_stop_process_end: a plugin call
 * does not catch an exit request (Issue #2515). */
void ss_imp_ExitProcess(void)
{
    char why[4096];

    /* Issue #1499 (Phase B): a program started by ShellExecute (ss_realmod.c) is a thread of this engine: its ExitProcess ends that thread only, and returns here
     * only when the running thread is not a program's. */
    if (SS_REALMOD_PRESENT()) ss_realmod_program_end((uint32_t)R[1]);
    snprintf(why, sizeof why, "the program asked to end the process (exit code %u); stopped here, not exited", (unsigned)(uint32_t)R[1]);
    if (ss_vfs_attr_trace_text) ss_vfs_attr_trace_text(why, sizeof why);
    if (ss_modules_proc_trace_text) ss_modules_proc_trace_text(why, sizeof why);
    if (ss_imports_last_error_trace_text) ss_imports_last_error_trace_text(why, sizeof why);
    ss_stop_process_end("ExitProcess", why);
}

void ss_imp_TerminateProcess(void)
{
    char why[200];
    uint64_t h = R[1];

    if (h == SS_PSEUDO_PROCESS_HANDLE) {
        snprintf(why, sizeof why, "the program asked to terminate itself (exit code %u); stopped here", (unsigned)(uint32_t)R[2]);
        ss_stop_process_end("TerminateProcess", why);
    }
    snprintf(why, sizeof why, "handle %#llx is not the current process (no other process exists here)", (unsigned long long)h);
    ss_stop_process_end("TerminateProcess", why);
}

/* ---- Exception, unwinding and debugger APIs that stop by name (decision 0078) ----
 * dsp_ippv2_x64.dll imports these for its fatal-error handlers (__report_gsfailure, __scrt_fastfail, the invalid-parameter
 * handler) and its C++ exception code. Reading its code, every call site is on one of those paths and none is on the
 * DLL_PROCESS_ATTACH line or on the line of an IPP function (the sites are listed in decision 0078). Producing a machine context
 * (RtlCaptureContext, RtlVirtualUnwind) or a function table entry (RtlLookupFunctionEntry) for lifted code needs a CONTEXT and unwind
 * data, which this runtime does not have (the register file R[] is not a CONTEXT). Reaching one therefore ends the run, naming the
 * call, as RaiseException does above. Nothing is returned for any of them. */
#define SS_NAMED_STOP(api, why) \
    void ss_imp_##api(void) { ss_stop(#api, why); }

SS_NAMED_STOP(RtlCaptureContext, "the machine context of lifted code is not modelled (reached only on a fatal-error path of the lifted DLL)")
SS_NAMED_STOP(RtlLookupFunctionEntry, "no unwind data is modelled (reached only on a fatal-error or exception path of the lifted DLL)")
SS_NAMED_STOP(RtlVirtualUnwind, "no unwind data is modelled (reached only on a fatal-error or exception path of the lifted DLL)")
/* Decision 0132: RtlUnwindEx is the continuation of RaiseException in ss_seh.c when that file is linked (weak reference: a program that does not link it keeps the
 * named stop of decision 0078, with its text). */
void ss_seh_unwind_ex(void) __attribute__((weak));
void ss_imp_RtlUnwindEx(void)
{
    if (ss_seh_unwind_ex) ss_seh_unwind_ex();
    ss_stop("RtlUnwindEx", "structured exception handling is not modelled (reached only when the lifted DLL unwinds a C++ exception)");
}
/* kernel32!RtlUnwind (Issue #2435): RtlUnwindEx with no context record, the same registers (TargetFrame rcx, TargetIp rdx, ExceptionRecord r8, ReturnValue r9); its stops are those of RtlUnwindEx. */
void ss_imp_RtlUnwind(void)
{
    ss_imp_RtlUnwindEx();
}
/* ntdll!RtlPcToFileHeader: the image table of ss_seh.c answers when that file is linked (weak reference, as RtlUnwindEx above; without it the stop by name keeps its text). */
void ss_seh_pc_to_file_header(void) __attribute__((weak));
void ss_imp_RtlPcToFileHeader(void)
{
    if (ss_seh_pc_to_file_header) {
        ss_seh_pc_to_file_header();
        return;
    }
    ss_stop("RtlPcToFileHeader", "no image-from-address lookup is modelled (reached only on an exception path of the lifted DLL)");
}
SS_NAMED_STOP(UnhandledExceptionFilter, "no exception is modelled (reached only on a fatal-error path of the lifted DLL)")
SS_NAMED_STOP(SetUnhandledExceptionFilter, "no exception is modelled (reached only on a fatal-error path of the lifted DLL)")

/* kernel32!IsDebuggerPresent: BOOL f(void) (decision 0126, PROVISIONAL, wall 99; it was a named stop of decision 0078 that assumed a fatal-error path). Learn: "If the current process is running in the context of a debugger, the return
 * value is nonzero. If the current process is not running in the context of a debugger, the return value is zero." This virtual process has no debugger (nothing attaches to it: S-no-debugger, the definition of the environment, not a
 * measurement of a real machine): 0. The guest's use at 0x526700 is the thread-naming idiom (Learn "How to: Set a Thread Name in Native Code": the exception 0x406D1388 is raised "if the debugger is present"): with 0 the guest does
 * not raise it. */
void ss_imp_IsDebuggerPresent(void)
{
    R[0] = 0;
}

/* kernel32!SetHandleCount (MSDN: SetHandleCount, decision 0102 W10, provisional): "Changes the number of file handles available to a process.
 * ... For Windows Win32 systems, this API has no effect"; the return value is "the number of available file handles". The page does not say
 * what number that is when the call has no effect; the requested count is returned (the caller's own request stays available). The
 * start-up of a statically linked MSVC CRT calls it once, at the end of _ioinit, and does not use the result. */
void ss_imp_SetHandleCount(void)
{
    R[0] = (uint32_t)R[1];
}

/* kernel32!EncodePointer / DecodePointer (MSDN: EncodePointer, DecodePointer; decision 0102 W8, provisional; EncodePointer was a named
 * stop in decision 0078, whose reading was that only the C++ exception code of dsp_ippv2_x64.dll reaches it; the start-up of a statically
 * linked MSVC CRT in freetype_x64.dll reaches it, and DecodePointer after it). The EncodePointer page (archived, v=vs.85): "Encodes
 * the specified pointer", "The function returns the encoded pointer", it "obfuscates the pointer value with a secret ... different for
 * each process", and "A pointer must be decoded before it can be used" (DecodePointer is the inverse; its page was not fetched). The
 * transform is a bijection on 64 bits with a fixed process secret: rotate-right by (secret & 63) of (p ^ secret). The page gives no
 * value and no relation to NULL (NULL does not encode to NULL here, as the page makes no promise); the secret below is this runtime's
 * own constant, so the values are deterministic from run to run and are not Windows's. */
#define SS_POINTER_COOKIE UINT64_C(0x5A3C96E1D2B478F0)

static uint64_t ror64(uint64_t v, unsigned n)
{
    n &= 63u;
    return n ? (v >> n) | (v << (64u - n)) : v;
}

void ss_imp_EncodePointer(void)
{
    R[0] = ror64(R[1] ^ SS_POINTER_COOKIE, (unsigned)(SS_POINTER_COOKIE & 63u));
}

void ss_imp_DecodePointer(void)
{
    unsigned n = (unsigned)(SS_POINTER_COOKIE & 63u);
    uint64_t v = R[1];
    v = n ? (v << n) | (v >> (64u - n)) : v;
    R[0] = v ^ SS_POINTER_COOKIE;
}

/* MSDN RaiseException: with no frame-based handler the default action "is to call the ExitProcess
 * function". Structured exception handling is not modelled in the lifted code, so no handler can be
 * found and the request is treated like ExitProcess: stop, naming the code, flags and argument count. */
/* Decision 0132: with ss_seh.c linked (weak reference) RaiseException dispatches the exception to the guest's frame-based handlers (the named stop below is what a
 * program without ss_seh.c does, and what decision 0020 specified). */
void ss_seh_raise(void) __attribute__((weak));

void ss_imp_RaiseException(void)
{
    char why[220];

    if (ss_seh_raise) ss_seh_raise();

    snprintf(why, sizeof why,
             "exception code %#x, flags %#x, %u argument(s) raised; no structured exception handling is modelled, stopped here",
             (unsigned)(uint32_t)R[1], (unsigned)(uint32_t)R[2], (unsigned)(uint32_t)R[8]);
    ss_stop("RaiseException", why);
}

/* shcore!GetProcessDpiAwareness (decision 0099, provisional): HRESULT GetProcessDpiAwareness(HANDLE hprocess, PROCESS_DPI_AWARENESS *value).
 * Learn (shellscalingapi.h, Windows 8.1 and later, Shcore.dll): hprocess "NULL: the current process is queried"; S_OK, E_INVALIDARG ("the
 * handle or pointer passed in is not valid"), E_ACCESSDENIED. This environment has one process and cannot create another handle (no
 * OpenProcess), so NULL and the GetCurrentProcess pseudo handle are the current process and any other handle is not valid. The awareness of
 * the current process is a setting of this environment (Issue #1347): PROCESS_DPI_PER_MONITOR_AWARE (2), so that the process is told the DPI of
 * the display (ss_screen.h, from the page's device pixel ratio) and the guest takes its per-monitor path (== 2). rcx, rdx. */
void ss_imp_GetProcessDpiAwareness(void)
{
    uint64_t h = R[1], pv = R[2];

    ss_proc_check_thread("GetProcessDpiAwareness");
    if ((h != 0 && h != SS_PSEUDO_PROCESS_HANDLE) || pv == 0) {
        R[0] = SS_HR_E_INVALIDARG;
        return;
    }
    ss_st(pv, 4, SS_PROCESS_DPI_PER_MONITOR_AWARE);
    if (ss_win_api_trace_on && ss_win_api_trace_on()) fprintf(stderr, "window-api: GetProcessDpiAwareness -> %u\n", (unsigned)SS_PROCESS_DPI_PER_MONITOR_AWARE);
    R[0] = SS_HR_S_OK;
}

/* rpcrt4!UuidCreate (decision 0118 wall 7, provisional): RPC_STATUS UuidCreate(UUID *Uuid). Learn (UuidCreate): "The UuidCreate function creates a new UUID";
 * Uuid "Returns a pointer to the created UUID"; the return values are RPC_S_OK (the call succeeded), RPC_S_UUID_LOCAL_ONLY and RPC_S_UUID_NO_ADDRESS. The page
 * says that the UUID "cannot be traced to the ethernet address of the computer" and gives no algorithm and no version. A new UUID per call is the page's;
 * the values are a choice of this environment: no host randomness, clock or address is used (a run must give the same answers every time), so the UUIDs
 * are the version 4 form of RFC 4122 section 4.4 ("Set the two most significant bits (bits 6 and 7) of the clock_seq_hi_and_reserved to zero and one,
 * respectively. Set the four most significant bits (bits 12 through 15) of the time_hi_and_version field to the 4-bit version number [4]. Set all the other
 * bits to randomly (or pseudo-randomly) chosen values") filled from SplitMix64 (Steele, Lea, Flood, "Fast splittable pseudorandom number generators", OOPSLA
 * 2014; the constants are those of that generator) started from SS_UUID_SEED. The UUID structure is the GUID structure of guiddef.h (Learn, GUID): Data1 (4
 * bytes), Data2 (2), Data3 (2), Data4 (8), little endian in memory on this platform, so the version nibble is the high nibble of byte 7 and the variant bits
 * are the top two bits of byte 8. A NULL pointer is not defined by the page: it stops. The result is RPC_S_OK (0): RPC_S_UUID_LOCAL_ONLY is for a UUID that
 * is unique to this computer only, which the page does not say of this one. */
static uint64_t ss_uuid_state = SS_UUID_SEED;

static uint64_t ss_uuid_next(void)
{
    uint64_t z = (ss_uuid_state += UINT64_C(0x9E3779B97F4A7C15));

    z = (z ^ (z >> 30)) * UINT64_C(0xBF58476D1CE4E5B9);
    z = (z ^ (z >> 27)) * UINT64_C(0x94D049BB133111EB);
    return z ^ (z >> 31);
}

void ss_imp_UuidCreate(void)
{
    uint64_t p = R[1];
    uint8_t b[16];
    uint64_t lo, hi;
    unsigned i;

    ss_proc_check_thread("UuidCreate");
    if (p == 0) ss_stop("UuidCreate", "Uuid is NULL: the page does not define it (decision 0118)");
    lo = ss_uuid_next();
    hi = ss_uuid_next();
    for (i = 0; i < 8; i++) {
        b[i] = (uint8_t)(lo >> (8 * i));
        b[8 + i] = (uint8_t)(hi >> (8 * i));
    }
    b[7] = (uint8_t)((b[7] & 0x0Fu) | 0x40u);
    b[8] = (uint8_t)((b[8] & 0x3Fu) | 0x80u);
    for (i = 0; i < 16; i++) ss_st(p + i, 1, b[i]);
    R[0] = 0;
}

/* kernel32!CreateProcessW: BOOL f(lpApplicationName rcx, lpCommandLine rdx, ..., lpProcessInformation [10]).
 * Child OS subprocesses (e.g. ilbridge / external plugin verifier) are unavailable inside the browser WASM runtime;
 * zero lpProcessInformation and return FALSE with ERROR_NOT_SUPPORTED (50) so callers degrade gracefully. */
void ss_imp_CreateProcessW(void)
{
    uint64_t pi = ss_arg(10);
    unsigned i;

    ss_proc_check_thread("CreateProcessW");
    if (pi != 0) {
        for (i = 0; i < 24; i++) ss_st(pi + i, 1, 0);
    }
    ss_set_last_error(50u); /* ERROR_NOT_SUPPORTED */
    R[0] = 0;
}

/* kernel32!GetExitCodeProcess: BOOL f(HANDLE hProcess rcx, LPDWORD lpExitCode rdx). */
void ss_imp_GetExitCodeProcess(void)
{
    uint64_t h = R[1], pout = R[2];

    ss_proc_check_thread("GetExitCodeProcess");
    if (pout == 0) {
        ss_set_last_error(87u); /* ERROR_INVALID_PARAMETER */
        R[0] = 0;
        return;
    }
    if (h == SS_PSEUDO_PROCESS_HANDLE) {
        ss_st(pout, 4, 259u); /* STILL_ACTIVE */
        R[0] = 1;
        return;
    }
    ss_set_last_error(6u); /* ERROR_INVALID_HANDLE */
    R[0] = 0;
}
