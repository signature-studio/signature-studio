/* winmm: the MIDI devices (the ports the page has connected, through the Web MIDI bridge) and the multimedia-timer calls
 * (docs/decisions/0030-apis-a9-a10.md; the pages read are listed there). Same convention as ss_imports.h:
 * arguments in R[1] (rcx), R[2] (rdx), R[8] (r8), R[9] (r9), stack arguments through ss_arg (ss_env.h); the
 * Win32 return value in R[0]; the guest return address stays on the stack for the caller's ret.
 *
 * The number of MIDI devices is the number of ports the page reports (ss_midi_host_count): zero without Web MIDI, or when the
 * person refuses it. The pages say a count of zero "means that there are no devices (not that there is no error)". A handle
 * is valid from its open until its close, and only for the direction it was opened with. A request that the pages define as a
 * failure (a NULL pointer, an invalid flag or device) returns that failure value and prints one "fle-warn: <api>: <why>" line for
 * the first such request of each API (ss_warn_once, ss_env.h; Issue #3046): a NULL pointer, an invalid flag, device, timer resolution or ACM metric.
 * An invalid MIDI handle or header is answered with its code without a line (those answers were not stop sites before Issue #3046). A case that the pages leave open stops the run through
 * ss_stop (ss_env.h): "fle: <api>: <why>" and abort(). The calls answer on the calling guest thread;
 * the one exception is the MIDI input: midiInStart starts one runtime thread (ss_midi_in_body, through ss_thread_spawn) that
 * waits for the input's event and gives the page's messages to the input's callback (MIM_DATA).
 *
 * timeGetTime is answered by the virtual clock in ss_sys.c (decision 0017). The timer-resolution calls here do
 * not touch that clock: it has no scheduler, Sleep(ms) adds exactly ms, so a requested resolution changes
 * nothing that the guest can observe except the bookkeeping that these functions return. */
#ifndef SS_WINMM_H
#define SS_WINMM_H

#include <stdint.h>

/* MMRESULT values. The Microsoft Learn pages name these codes but give no numbers; the numbers are from the
 * Windows SDK headers as mirrored by mingw-w64 (mmsyscom.h, mmeapi.h, timeapi.h) and the windows-sys constants
 * (both agree). Non-official sources. */
#define SS_MMSYSERR_NOERROR      0u
#define SS_MMSYSERR_BADDEVICEID  2u
#define SS_MMSYSERR_INVALHANDLE  5u
#define SS_MMSYSERR_NODRIVER     6u   /* decision 0126: the number is from the same headers (MMSYSERR_BASE 0 + 6) */
#define SS_MMSYSERR_NOMEM        7u
#define SS_MMSYSERR_BADERRNUM    9u   /* MMSYSERR_BASE 0 + 9 */
#define SS_MMSYSERR_INVALFLAG    10u  /* MMSYSERR_BASE 0 + 10 */
#define SS_MMSYSERR_INVALPARAM   11u
#define SS_MIDIERR_UNPREPARED    64u  /* MIDIERR_BASE 64 + 0 */
#define SS_MIDIERR_STILLPLAYING  65u  /* MIDIERR_BASE 64 + 1 */
#define SS_MIDIERR_NODEVICE      68u
#define SS_TIMERR_NOERROR        0u
#define SS_TIMERR_NOCANDO        97u

/* midiOutOpen fdwOpen callback type (the page lists the five names; the numbers are from the same headers). */
#define SS_CALLBACK_TYPEMASK     0x00070000u
#define SS_CALLBACK_NULL         0x00000000u
#define SS_CALLBACK_WINDOW       0x00010000u
#define SS_CALLBACK_THREAD       0x00020000u
#define SS_CALLBACK_FUNCTION     0x00030000u
#define SS_CALLBACK_EVENT        0x00050000u

/* MIDI_MAPPER is (UINT)-1. */
#define SS_MIDI_MAPPER           0xFFFFFFFFu

/* MIDI handles open at once (a limit of this runtime; a handle is the slot number + 1, never 0). */
#define SS_WINMM_MIDI_HANDLES    16u
/* Messages of an input handle that wait for MIM_DATA, the input buffers it holds (midiInAddBuffer), and the messages the page's input takes per scheduler point. */
#define SS_WINMM_MIDI_IN_QUEUE   64u
#define SS_WINMM_MIDI_HDRS       8u
#define SS_WINMM_MIDI_POLL_MAX   16u

/* Callback messages of the MIDI devices (the numbers are from the Windows SDK header mmsystem.h as mirrored by mingw-w64; Learn names them: MIM_OPEN, MIM_CLOSE, MIM_DATA,
 * MIM_LONGDATA, MOM_OPEN, MOM_CLOSE, MOM_DONE). */
#define SS_MIM_OPEN              0x3C1u
#define SS_MIM_CLOSE             0x3C2u
#define SS_MIM_DATA              0x3C3u
#define SS_MIM_LONGDATA          0x3C4u
#define SS_MOM_OPEN              0x3C7u
#define SS_MOM_CLOSE             0x3C8u
#define SS_MOM_DONE              0x3C9u

/* MIDIHDR, x64 layout (the guest is x86-64): lpData at 0 (8), dwBufferLength at 8, dwBytesRecorded at 12, dwUser at 16 (8), dwFlags at 24,
 * lpNext at 32 (8), reserved at 40 (8), dwOffset at 48, dwReserved[8] at 56 (64): 120 bytes. The flags: MHDR_DONE 0x1, MHDR_PREPARED 0x2,
 * MHDR_INQUEUE 0x4 (Learn, MIDIHDR). */
#define SS_MIDIHDR_SIZE          120u
#define SS_MIDIHDR_LPDATA        0u
#define SS_MIDIHDR_BUFLEN        8u
#define SS_MIDIHDR_RECORDED      12u
#define SS_MIDIHDR_FLAGS         24u
#define SS_MHDR_DONE             0x1u
#define SS_MHDR_PREPARED         0x2u
#define SS_MHDR_INQUEUE          0x4u

/* TIMECAPS (two UINT, 8 bytes): the resolution range that timeGetDevCaps reports and that timeBeginPeriod and
 * timeEndPeriod accept. SETTING OF THIS ENVIRONMENT: the minimum is 1 ms because the virtual clock counts in
 * whole milliseconds; the maximum 1000000 is a value commonly reported on real systems (unofficial, from
 * memory; the pages give none). */
#define SS_WINMM_TIMECAPS_SIZE   8u
#define SS_WINMM_PERIOD_MIN_MS   1u
#define SS_WINMM_PERIOD_MAX_MS   1000000u

/* At most this many different periods may be outstanding at once (a limit of this runtime). */
#define SS_WINMM_PERIOD_SLOTS    32u

/* Outstanding timeBeginPeriod requests (for tests and tools). The count of requests not yet ended, and the
 * lowest requested period (0 when none), which is the one the pages say Windows uses. */
uint32_t ss_winmm_period_outstanding(void);
uint32_t ss_winmm_period_lowest(void);

/* winmm!midiInGetNumDevs, midiOutGetNumDevs: UINT f(void). */
void ss_imp_midiInGetNumDevs(void);
void ss_imp_midiOutGetNumDevs(void);

/* winmm!midiInGetDevCapsW, midiOutGetDevCapsW: MMRESULT f(UINT_PTR uDeviceID, LPMIDIxxCAPSW, UINT cb).
 * rcx, rdx, r8d. */
void ss_imp_midiInGetDevCapsW(void);
void ss_imp_midiOutGetDevCapsW(void);

/* winmm!midiOutGetErrorTextW: MMRESULT f(MMRESULT, LPWSTR, UINT). ecx, rdx, r8d. */
void ss_imp_midiOutGetErrorTextW(void);

/* winmm!midiInOpen, midiOutOpen: MMRESULT f(LPHMIDIIN, UINT uDeviceID, DWORD_PTR cb, DWORD_PTR inst, DWORD fdwOpen).
 * rcx, edx, r8, r9, then fdwOpen on the stack. winmm!midiInClose, midiOutClose, midiInStart, midiInStop, midiInReset, midiOutReset:
 * MMRESULT f(HMIDI...). rcx. winmm!midiOutShortMsg: MMRESULT f(HMIDIOUT, DWORD). rcx, edx. */
void ss_imp_midiInOpen(void);
void ss_imp_midiOutOpen(void);
void ss_imp_midiInClose(void);
void ss_imp_midiOutClose(void);
void ss_imp_midiInStart(void);
void ss_imp_midiInStop(void);
void ss_imp_midiInReset(void);
void ss_imp_midiOutReset(void);
void ss_imp_midiOutShortMsg(void);
void ss_imp_midiOutLongMsg(void);

/* winmm!midiInPrepareHeader, midiInUnprepareHeader, midiInAddBuffer, midiOutPrepareHeader, midiOutUnprepareHeader: MMRESULT f(HMIDI..., LPMIDIHDR, UINT cbmh).
 * rcx, rdx, r8d. */
void ss_imp_midiInPrepareHeader(void);
void ss_imp_midiInUnprepareHeader(void);
void ss_imp_midiInAddBuffer(void);
void ss_imp_midiOutPrepareHeader(void);
void ss_imp_midiOutUnprepareHeader(void);

/* The page's MIDI input (ss_winmm.c): a message of the input port with the token `token` (ss_midi_host_port) and the packed message (status in the low byte) is queued for the
 * started input handles of that port; ss_winmm_midi_in_deliver gives the queued messages to their callbacks (MIM_DATA), and ss_winmm_midi_in_poll takes the page's messages
 * (ss_js_midi_poll) at a scheduler point. Called by the runtime (ss_thread.c) and by the tests of the runtime. */
void ss_winmm_midi_host_input(uint32_t token, uint32_t msg);
void ss_winmm_midi_in_deliver(void);
void ss_winmm_midi_in_poll(void);

/* winmm!timeBeginPeriod, timeEndPeriod: MMRESULT f(UINT). ecx. winmm!timeGetDevCaps: MMRESULT f(LPTIMECAPS, UINT).
 * rcx, edx. */
void ss_imp_timeBeginPeriod(void);
void ss_imp_timeEndPeriod(void);
void ss_imp_timeGetDevCaps(void);

/* msacm32!acmMetrics (decision 0098, PROVISIONAL): MMRESULT f(HACMOBJ hao, UINT uMetric, LPVOID pMetric). rcx, edx, r8.
 * Only (NULL, ACM_METRIC_MAX_SIZE_FORMAT, non-NULL) is answered: this environment has no ACM driver whose WAVEFORMATEX is larger than
 * the structure itself, so the largest WAVEFORMATEX is sizeof(WAVEFORMATEX) = 18 (Learn, WAVEFORMATEX: 3 x 2 + 2 x 4 + 2 x 2 = 18).
 * The metric number 50 is from the Windows SDK header as mirrored by mingw-w64 (msacm.h; the Learn page lists names only) and is what
 * the guest passes. Every other form is answered with the error the page lists for it (ss_winmm.c): another metric and a NULL pMetric are
 * MMSYSERR_INVALPARAM, a non-NULL hao is MMSYSERR_INVALHANDLE. */
#define SS_ACM_METRIC_MAX_SIZE_FORMAT 50u
#define SS_ACM_WAVEFORMATEX_SIZE      18u
void ss_imp_acmMetrics(void);

#endif
