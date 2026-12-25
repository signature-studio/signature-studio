/* winmm answers (docs/decisions/0030-apis-a9-a10.md, and the MIDI ports of the page: docs/decisions/0030 and AUD-01): the MIDI devices, multimedia-timer bookkeeping. Every rule is
 * from the Microsoft Learn page named in the comment; what a page leaves open stops the run through ss_stop. */
#include <stdint.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_imports.h"
#include "ss_env.h"
#include "ss_sys.h"
#include "ss_winmm.h"

/* ---- MIDI devices ----
 * The ports of the page (the Web MIDI bridge, app/src/audio/web-midi.ts) are the devices of this environment: ss_midi_host_count gives how many are connected
 * (dir 0 inputs, 1 outputs). A handle keeps the token of its port (ss_midi_host_port, given the index the guest opened), so a port that is plugged in or out
 * while a handle is open does not move the handle to another port. A short message goes to the page through ss_midi_host_send (the status in the low byte
 * of msg, then the data bytes, n of them); a long message is passed byte by byte (ss_midi_host_long_byte) and sent by ss_midi_host_long_send. The name of a
 * port is the name of its device (ss_midi_host_name); a port with no name is named by its number ("Web MIDI 1").
 * The messages of the page's inputs come in through ss_js_midi_poll at every scheduler point (ss_winmm_midi_in_poll, as the input ring is read: decision 0280);
 * each is queued for the started input handles of its port and given to the guest as MIM_DATA by ss_winmm_midi_in_deliver, on a thread that waits for it. */
extern uint32_t ss_midi_host_count(uint32_t dir);
extern uint32_t ss_midi_host_port(uint32_t dir, uint32_t index);
extern void ss_midi_host_send(uint32_t token, uint32_t msg, uint32_t n);
extern void ss_midi_host_long_byte(uint32_t b);
extern void ss_midi_host_long_send(uint32_t token);
/* The name of the port at this index of dir, as UTF-16 units: at most cap units are written at dst, and the length of the whole name is returned (0: no name). */
extern uint32_t ss_midi_host_name(uint32_t dir, uint32_t index, uint16_t *dst, uint32_t cap);
/* The page's queued input messages: 2 words per message (the port token, the packed message); returns how many were written (at most max). A plain import, as ss_js_wv2_poll is (ss_webview2.c). */
extern uint32_t ss_js_midi_poll(uint32_t *buf, uint32_t max);
/* The guest callback mechanism (ss_callback.c) and the event and thread calls of the input thread. A link without one of them has no such delivery (weak, as in ss_asio.c). */
extern uint64_t ss_call_guest_args(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9, const uint64_t *extra, unsigned n_extra) __attribute__((weak));
extern int ss_event_host_set(uint64_t h) __attribute__((weak));
extern void ss_imp_CreateEventW(void) __attribute__((weak));
extern uint64_t ss_thread_spawn(void (*body)(uint64_t), uint64_t arg) __attribute__((weak));
extern uint32_t ss_thread_wait_objects(const char *api, uint32_t n, const uint64_t *h, int all, uint32_t ms, int msg, uint32_t mask) __attribute__((weak));

/* INFINITE (Learn WaitForSingleObject: the time-out that never expires; the value is the one ss_event.h uses). */
#define SS_MIDI_INFINITE 0xFFFFFFFFu

/* A SysEx starts with this byte (MIDI standard): the page has no SysEx access, so a long message that starts with it is refused (midiOutLongMsg). */
#define SS_MIDI_SYSEX_START 0xF0u
/* Control change 123, All Notes Off (MIDI standard), sent on each of the 16 channels by midiOutReset. */
#define SS_MIDI_CC_ALL_NOTES_OFF 123u

typedef struct { uint32_t msg, ts; } ss_midi_in_msg;
static struct {
    uint32_t used, out, started, dev, type;
    uint64_t cb, inst, start;
    uint32_t head, count;
    ss_midi_in_msg q[SS_WINMM_MIDI_IN_QUEUE];
    uint32_t nhdrs;
    uint64_t hdrs[SS_WINMM_MIDI_HDRS];
} ss_midi_handles[SS_WINMM_MIDI_HANDLES];

static uint64_t ss_midi_in_event;
static int ss_midi_in_thread_on;

/* The slot of an open handle of the given direction, or -1: a handle that is not open, or one of the other direction, is invalid. */
static int ss_midi_slot(uint64_t h, uint32_t out)
{
    if (h == 0 || h > SS_WINMM_MIDI_HANDLES) return -1;
    if (!ss_midi_handles[h - 1].used || ss_midi_handles[h - 1].out != out) return -1;
    return (int)(h - 1);
}

/* The virtual clock in milliseconds (ss_sys.h counts 100 ns ticks): dwParam2 of MIM_DATA is the time in ms since midiInStart. */
static uint64_t ss_midi_now_ms(void) { return ss_sys_clock_ticks() / SS_TICKS_PER_MS; }

static int ss_midi_any_started(void)
{
    uint32_t s;

    for (s = 0; s < SS_WINMM_MIDI_HANDLES; s++)
        if (ss_midi_handles[s].used && !ss_midi_handles[s].out && ss_midi_handles[s].started) return 1;
    return 0;
}

/* A callback of a handle (Learn midiOpen, the callback types): CALLBACK_FUNCTION calls the guest function with (hMidi, wMsg, dwInstance, dwParam1, dwParam2) and
 * CALLBACK_EVENT sets the event; CALLBACK_NULL has nothing to call. The handle of the callback is the handle value the guest holds (slot + 1). */
static void ss_midi_notify(int s, uint32_t msg, uint64_t p1, uint64_t p2)
{
    uint64_t extra[1];

    if (ss_midi_handles[s].type == SS_CALLBACK_FUNCTION) {
        extra[0] = p2;
        if (ss_call_guest_args) ss_call_guest_args(ss_midi_handles[s].cb, (uint64_t)s + 1u, msg, ss_midi_handles[s].inst, p1, extra, 1u);
    } else if (ss_midi_handles[s].type == SS_CALLBACK_EVENT) {
        if (ss_event_host_set) ss_event_host_set(ss_midi_handles[s].cb);
    }
}

/* The thread of the input: it waits for the event that the input poll sets when a message is queued, gives the messages to the guest (ss_winmm_midi_in_deliver), and
 * ends when no input is started any more (midiInStop, midiInReset and midiInClose set the event for that). */
static void ss_midi_in_body(uint64_t arg)
{
    uint64_t h = ss_midi_in_event;

    (void)arg;
    for (;;) {
        ss_thread_wait_objects("midiInGetMessage", 1, &h, 0, SS_MIDI_INFINITE, 0, 0);
        ss_winmm_midi_in_deliver();
        if (!ss_midi_any_started()) break;
    }
    ss_midi_in_thread_on = 0;
}

/* Starts the input thread (once) and its event, when the link has them. */
static void ss_midi_in_thread_start(void)
{
    uint64_t r0, r1, r2, r8, r9;

    if (ss_midi_in_thread_on || !ss_thread_spawn || !ss_event_host_set || !ss_thread_wait_objects || !ss_imp_CreateEventW) return;
    if (ss_midi_in_event == 0) {
        r0 = R[0]; r1 = R[1]; r2 = R[2]; r8 = R[8]; r9 = R[9];
        R[1] = 0; R[2] = 0; R[8] = 0; R[9] = 0;
        ss_imp_CreateEventW();
        ss_midi_in_event = R[0];
        R[0] = r0; R[1] = r1; R[2] = r2; R[8] = r8; R[9] = r9;
        if (ss_midi_in_event == 0) return;
    }
    ss_midi_in_thread_on = 1;
    /* A full thread table is a resource limit like out of memory (the runtime has no thread to answer for the input with): the run stops, as the OOM stops do */
    if (ss_thread_spawn(ss_midi_in_body, 0) == 0) ss_stop("midiInStart", "no thread could be made for the MIDI input (the thread table is full)");
}

/* MSDN midiInGetNumDevs, midiOutGetNumDevs: "A return value of zero means that there are no devices (not that there is no error)." */
void ss_imp_midiInGetNumDevs(void) { R[0] = ss_midi_host_count(0); }
void ss_imp_midiOutGetNumDevs(void) { R[0] = ss_midi_host_count(1); }

/* MSDN joyGetNumDevs: "the number of joystick devices supported by the driver"; no joystick is attached to the virtual machine, so the count
 * is zero (joyGetPosEx and joyGetDevCaps are not answered: they stop by name). */
void ss_imp_joyGetNumDevs(void) { R[0] = 0; }

/* A FIELD of MIDIINCAPSW or MIDIOUTCAPSW is written only when the caller's cb covers it: the page says "cbmic" or "cbmoc" bytes are copied. */
#define SS_MIDI_FIELD(off, size, v) do { if ((off) + (size) <= cb) ss_st(p + (off), (size), (v)); } while (0)

/* The name of a device as UTF-16 in szPname (32 WCHAR at offset 8, the last one NUL): the port's name from the page, or "Web MIDI n" (n from 1) when it has none.
 * A name longer than the 31 units before the NUL is cut to them, and a high surrogate that ends the cut is dropped (it would be a lone surrogate). */
#define SS_MIDI_NAME_UNITS 31u
static void ss_midi_put_name(uint64_t p, uint32_t cb, uint32_t id, uint32_t out)
{
    static const char pre[] = "Web MIDI ";
    char digits[12];
    uint16_t name[SS_MIDI_NAME_UNITS] = { 0 };
    uint32_t len = ss_midi_host_name(out ? 1u : 0u, id, name, SS_MIDI_NAME_UNITS), n = id + 1u, i = 0, nd = 0;

    if (len > SS_MIDI_NAME_UNITS) len = SS_MIDI_NAME_UNITS;
    if (len > 0 && name[len - 1] >= 0xD800u && name[len - 1] <= 0xDBFFu) len--;
    if (len > 0) {
        for (i = 0; i < len; i++) SS_MIDI_FIELD(8u + 2u * i, 2, name[i]);
        SS_MIDI_FIELD(8u + 2u * i, 2, 0);
        return;
    }
    do { digits[nd++] = (char)('0' + n % 10u); n /= 10u; } while (n != 0);
    for (; pre[i] != 0; i++) SS_MIDI_FIELD(8u + 2u * i, 2, (uint8_t)pre[i]);
    while (nd > 0) { char c = digits[--nd]; SS_MIDI_FIELD(8u + 2u * i, 2, (uint8_t)c); i++; }
    SS_MIDI_FIELD(8u + 2u * i, 2, 0);
}

/* MIDIINCAPSW (76 bytes: wMid, wPid, vDriverVersion, szPname[32], dwSupport) and MIDIOUTCAPSW (84 bytes: the same, then wTechnology, wVoices, wNotes,
 * wChannelMask, dwSupport), Learn: MIDIINCAPSW, MIDIOUTCAPSW. No manufacturer or product is named (wMid, wPid 0); an output is MOD_MIDIPORT (1), a port
 * that answers all 16 channels (wChannelMask 0xFFFF); no voices and no notes (the page does not describe a synthesizer here). */
static void ss_midi_put_caps(uint64_t p, uint32_t cb, uint32_t id, uint32_t out)
{
    SS_MIDI_FIELD(0, 2, 0);
    SS_MIDI_FIELD(2, 2, 0);
    SS_MIDI_FIELD(4, 4, 0x0100u);
    ss_midi_put_name(p, cb, id, out);
    if (out) {
        SS_MIDI_FIELD(72, 2, 1);
        SS_MIDI_FIELD(74, 2, 0);
        SS_MIDI_FIELD(76, 2, 0);
        SS_MIDI_FIELD(78, 2, 0xFFFFu);
        SS_MIDI_FIELD(80, 4, 0);
    } else {
        SS_MIDI_FIELD(72, 4, 0);
    }
}

/* MSDN midiInGetDevCapsW: the identifier "varies from zero to one less than the number of devices present";
 * MMSYSERR_BADDEVICEID is "The specified device identifier is out of range"; "If cbmic is zero, nothing is copied,
 * and the function returns MMSYSERR_NOERROR"; MMSYSERR_INVALPARAM is "The specified pointer or structure is
 * invalid". The pages do not say which error wins when a NULL pointer and an out-of-range identifier both apply, so a NULL
 * pointer is answered first (Issue #3046). The identifier may also be "a properly cast device handle": a value above 32 bits
 * names no device of this runtime and is out of range. A zero cb is answered after the NULL pointer and before the identifier
 * (the page: "If cbmic is zero, nothing is copied, and the function returns MMSYSERR_NOERROR"), so an out-of-range identifier with cb 0 is NOERROR. */
static void ss_winmm_devcaps(const char *api, int is_out)
{
    uint64_t id = R[1], pcaps = R[2];
    uint32_t cb = (uint32_t)R[8];
    uint32_t count = ss_midi_host_count(is_out ? 1u : 0u);

    if (pcaps == 0) { ss_warn_once(api, "caps pointer is NULL: MMSYSERR_INVALPARAM"); R[0] = SS_MMSYSERR_INVALPARAM; return; }
    if (cb == 0) { R[0] = SS_MMSYSERR_NOERROR; return; }
    if (id > 0xFFFFFFFFu && id != UINT64_C(0xFFFFFFFFFFFFFFFF)) { ss_warn_once(api, "device identifier above 32 bits names no device of this runtime: MMSYSERR_BADDEVICEID"); R[0] = SS_MMSYSERR_BADDEVICEID; return; }
    if (is_out && (uint32_t)id == SS_MIDI_MAPPER) {
        /* Decision 0126 (PROVISIONAL), wall 78 (S-midi-mapper-nodriver): MIDI_MAPPER with no output port. The page of midiOutGetDevCapsW lists MMSYSERR_NODRIVER
         * ("The driver is not installed.") and does not say which error the mapper gives when no device exists: a CHOICE WITHOUT A SOURCE. With a port present, the
         * mapper is the first port. */
        if (count == 0) { ss_warn_once(api, "MIDI_MAPPER with no output port: MMSYSERR_NODRIVER (decision 0126, S-midi-mapper-nodriver)"); R[0] = SS_MMSYSERR_NODRIVER; return; }
        id = 0;
    }
    if (id >= count) { ss_warn_once(api, "device identifier is out of range: MMSYSERR_BADDEVICEID"); R[0] = SS_MMSYSERR_BADDEVICEID; return; }
    ss_midi_put_caps(pcaps, cb, (uint32_t)id, is_out);
    R[0] = SS_MMSYSERR_NOERROR;
}

void ss_imp_midiInGetDevCapsW(void) { ss_winmm_devcaps("midiInGetDevCapsW", 0); }
void ss_imp_midiOutGetDevCapsW(void) { ss_winmm_devcaps("midiOutGetDevCapsW", 1); }

/* MSDN midiOutGetErrorTextW: "If cchText is zero, nothing is copied, and the function returns
 * MMSYSERR_NOERROR." The text of an error is a system string that the page does not give, so every error number
 * below SS_WINMM_ERRTEXT_LIMIT (the MMSYSERR and MIDIERR ranges, 0 to 127 here) gets the default text, and a
 * larger number is MMSYSERR_BADERRNUM ("Error number out of range"). The page does not define the range, so both
 * the limit and the default text are choices of this runtime (Issue #3046). */
#define SS_WINMM_ERRTEXT_LIMIT 128u
#define SS_WINMM_ERRTEXT_UNITS 13u
static const uint16_t ss_winmm_errtext_default[SS_WINMM_ERRTEXT_UNITS] = { 'U', 'n', 'k', 'n', 'o', 'w', 'n', ' ', 'e', 'r', 'r', 'o', 'r' };

void ss_imp_midiOutGetErrorTextW(void)
{
    uint32_t err = (uint32_t)R[1], cch = (uint32_t)R[8];
    uint64_t dst = R[2];
    size_t n = SS_WINMM_ERRTEXT_UNITS;
    uint16_t text[SS_WINMM_ERRTEXT_UNITS + 1];

    if (cch == 0) { R[0] = SS_MMSYSERR_NOERROR; return; }
    if (dst == 0) { ss_warn_once("midiOutGetErrorTextW", "pszText is NULL: MMSYSERR_INVALPARAM"); R[0] = SS_MMSYSERR_INVALPARAM; return; }
    if (err >= SS_WINMM_ERRTEXT_LIMIT) { ss_warn_once("midiOutGetErrorTextW", "error number is 128 or more (the page gives no range): MMSYSERR_BADERRNUM"); R[0] = SS_MMSYSERR_BADERRNUM; return; }
    ss_warn_once("midiOutGetErrorTextW", "the page gives no text for this error number: the default text \"Unknown error\" is returned (assumption)");
    if (n > cch - 1u) n = cch - 1u;
    memcpy(text, ss_winmm_errtext_default, n * sizeof text[0]);
    text[n] = 0;
    ss_w_write(dst, text, n + 1u);
    R[0] = SS_MMSYSERR_NOERROR;
}

/* MSDN midiInOpen, midiOutOpen: "MIDIERR_NODEVICE: No MIDI port was found. This error occurs only when the mapper is opened." "MMSYSERR_BADDEVICEID: The specified
 * device identifier is out of range." The identifier is a UINT; MIDI_MAPPER is (UINT)-1 and opens the first port. The five callback types are the only flag
 * values the page lists; anything else is MMSYSERR_INVALFLAG, and a NULL handle pointer is MMSYSERR_INVALPARAM (Issue #3046). The handle location is left alone on failure. The callback (dwCallback, dwInstance)
 * is kept with the handle: CALLBACK_FUNCTION and CALLBACK_EVENT are delivered (MIM_OPEN here, then the messages, MIM_CLOSE on close); CALLBACK_NULL has none. The window and
 * thread callbacks are not modelled (their messages would need the window table and the thread queue of the page's threads): after the device checks, they are refused
 * with MMSYSERR_INVALFLAG (the page lists it for the open; the choice of it for these two types is this runtime's, and the run goes on). The page lists
 * MMSYSERR_NOMEM for an allocation that fails; the table of handles being full is that case here (a limit of this runtime, a choice). */
static void ss_winmm_open(const char *api, uint32_t out)
{
    uint64_t phm = R[1], cb = R[8], inst = R[9];
    uint32_t id = (uint32_t)R[2], open = (uint32_t)ss_arg(5), type = open & SS_CALLBACK_TYPEMASK, count = ss_midi_host_count(out ? 1u : 0u), i;

    if (phm == 0) { ss_warn_once(api, "phm is NULL: MMSYSERR_INVALPARAM"); R[0] = SS_MMSYSERR_INVALPARAM; return; }
    if ((open & ~SS_CALLBACK_TYPEMASK) != 0) { ss_warn_once(api, "fdwOpen has a flag other than a callback type: MMSYSERR_INVALFLAG"); R[0] = SS_MMSYSERR_INVALFLAG; return; }
    if (type != SS_CALLBACK_NULL && type != SS_CALLBACK_WINDOW && type != SS_CALLBACK_THREAD &&
        type != SS_CALLBACK_FUNCTION && type != SS_CALLBACK_EVENT) {
        ss_warn_once(api, "fdwOpen callback type is not one of the five on the page: MMSYSERR_INVALFLAG");
        R[0] = SS_MMSYSERR_INVALFLAG;
        return;
    }
    if (count == 0) {
        ss_warn_once(api, "no device of this kind is present: MIDIERR_NODEVICE for the mapper, MMSYSERR_BADDEVICEID otherwise");
        R[0] = id == SS_MIDI_MAPPER ? SS_MIDIERR_NODEVICE : SS_MMSYSERR_BADDEVICEID;
        return;
    }
    if (id == SS_MIDI_MAPPER) id = 0;
    if (id >= count) { ss_warn_once(api, "device identifier is out of range: MMSYSERR_BADDEVICEID"); R[0] = SS_MMSYSERR_BADDEVICEID; return; }
    if (type == SS_CALLBACK_WINDOW || type == SS_CALLBACK_THREAD) { ss_warn_once(api, "window and thread callbacks are not modelled: MMSYSERR_INVALFLAG (decision of this runtime)"); R[0] = SS_MMSYSERR_INVALFLAG; return; }
    for (i = 0; i < SS_WINMM_MIDI_HANDLES && ss_midi_handles[i].used; i++) ;
    if (i == SS_WINMM_MIDI_HANDLES) { ss_warn_once(api, "the table of open MIDI handles is full (a limit of this runtime): MMSYSERR_NOMEM"); R[0] = SS_MMSYSERR_NOMEM; return; }
    ss_midi_handles[i].used = 1;
    ss_midi_handles[i].out = out;
    ss_midi_handles[i].started = 0;
    ss_midi_handles[i].dev = ss_midi_host_port(out ? 1u : 0u, id);
    ss_midi_handles[i].type = type;
    ss_midi_handles[i].cb = cb;
    ss_midi_handles[i].inst = inst;
    ss_midi_handles[i].head = 0;
    ss_midi_handles[i].count = 0;
    ss_midi_handles[i].nhdrs = 0;
    ss_st(phm, 8, i + 1u);
    ss_midi_notify((int)i, out ? SS_MOM_OPEN : SS_MIM_OPEN, 0, 0);
    R[0] = SS_MMSYSERR_NOERROR;
}

void ss_imp_midiInOpen(void) { ss_winmm_open("midiInOpen", 0); }
void ss_imp_midiOutOpen(void) { ss_winmm_open("midiOutOpen", 1); }

/* Learn midiInReset, midiInStop, midiInClose: the input buffers still queued are returned to the application: each is marked done (MHDR_DONE, MHDR_INQUEUE cleared,
 * dwBytesRecorded 0) and MIM_LONGDATA is sent with it. The headers are taken off the queue before the callbacks run (a callback may queue another buffer). */
static void ss_midi_in_return_headers(int s)
{
    uint64_t hdrs[SS_WINMM_MIDI_HDRS];
    uint32_t n = ss_midi_handles[s].nhdrs, i;
    uint64_t flags;

    for (i = 0; i < n; i++) hdrs[i] = ss_midi_handles[s].hdrs[i];
    ss_midi_handles[s].nhdrs = 0;
    for (i = 0; i < n; i++) {
        flags = (uint32_t)ss_ld(hdrs[i] + SS_MIDIHDR_FLAGS, 4);
        ss_st(hdrs[i] + SS_MIDIHDR_FLAGS, 4, (flags & ~(uint64_t)SS_MHDR_INQUEUE) | SS_MHDR_DONE);
        ss_st(hdrs[i] + SS_MIDIHDR_RECORDED, 4, 0);
        ss_midi_notify(s, SS_MIM_LONGDATA, hdrs[i], 0);
    }
}

/* Stops the input of slot s: the queued messages are dropped, the queued buffers are returned, and the input thread is woken to end when no input is started any more. */
static void ss_midi_in_stop(int s)
{
    ss_midi_handles[s].started = 0;
    ss_midi_handles[s].count = 0;
    ss_midi_in_return_headers(s);
    if (ss_midi_in_thread_on && !ss_midi_any_started() && ss_event_host_set) ss_event_host_set(ss_midi_in_event);
}

/* MSDN midiInClose, midiOutClose: MMSYSERR_INVALHANDLE "The specified device handle is invalid." for a handle that is not open. */
static void ss_winmm_close(uint32_t out)
{
    int s = ss_midi_slot(R[1], out);

    if (s < 0) { R[0] = SS_MMSYSERR_INVALHANDLE; return; }
    if (!out) ss_midi_in_stop(s);
    ss_midi_notify(s, out ? SS_MOM_CLOSE : SS_MIM_CLOSE, 0, 0);
    ss_midi_handles[s].used = 0;
    R[0] = SS_MMSYSERR_NOERROR;
}

void ss_imp_midiInClose(void) { ss_winmm_close(0); }
void ss_imp_midiOutClose(void) { ss_winmm_close(1); }

/* MSDN midiInStart, midiInStop, midiInReset, midiOutReset: the handle must be open (INVALHANDLE otherwise). Start marks the input and starts its thread; Stop and Reset
 * unmark it (Reset and Stop return the queued buffers, see ss_midi_in_return_headers). A message the page sends while the input is not started is not queued (Learn: the
 * input receives only while started). */
void ss_imp_midiInStart(void)
{
    int s = ss_midi_slot(R[1], 0);

    if (s < 0) { R[0] = SS_MMSYSERR_INVALHANDLE; return; }
    ss_midi_handles[s].started = 1;
    ss_midi_handles[s].start = ss_midi_now_ms();
    ss_midi_in_thread_start();
    R[0] = SS_MMSYSERR_NOERROR;
}

void ss_imp_midiInStop(void)
{
    int s = ss_midi_slot(R[1], 0);

    if (s < 0) { R[0] = SS_MMSYSERR_INVALHANDLE; return; }
    ss_midi_in_stop(s);
    R[0] = SS_MMSYSERR_NOERROR;
}

void ss_imp_midiInReset(void)
{
    int s = ss_midi_slot(R[1], 0);

    if (s < 0) { R[0] = SS_MMSYSERR_INVALHANDLE; return; }
    ss_midi_in_stop(s);
    R[0] = SS_MMSYSERR_NOERROR;
}

/* MSDN midiOutReset: "Turns off all notes on all MIDI channels for the specified MIDI output device." The page does not name the messages: All Notes Off
 * (control change 123, value 0) is sent on each of the 16 channels (the MIDI standard), in the packed form of midiOutShortMsg (status, data 1, data 2; 3 bytes). */
void ss_imp_midiOutReset(void)
{
    int s = ss_midi_slot(R[1], 1);
    uint32_t ch;

    if (s < 0) { R[0] = SS_MMSYSERR_INVALHANDLE; return; }
    for (ch = 0; ch < 16u; ch++)
        ss_midi_host_send(ss_midi_handles[s].dev, (0xB0u + ch) | (SS_MIDI_CC_ALL_NOTES_OFF << 8), 3u);
    R[0] = SS_MMSYSERR_NOERROR;
}

/* MSDN midiOutShortMsg: "MMSYSERR_INVALHANDLE: The specified device handle is invalid." The message is a DWORD: the status in the low byte, the data bytes above it.
 * A status of 0xC0 to 0xDF has one data byte (two bytes sent), any other channel status has two (three bytes), and a real-time status (0xF8 to 0xFF) is one
 * byte (the MIDI standard). A data byte as the status (running status) and a system common message (0xF0 to 0xF7, SysEx among them) are not described by the
 * page: the call is refused with MMSYSERR_INVALPARAM and nothing is sent (the run goes on). */
void ss_imp_midiOutShortMsg(void)
{
    int s = ss_midi_slot(R[1], 1);
    uint32_t msg = (uint32_t)R[2], status = msg & 0xFFu, n;

    if (s < 0) { R[0] = SS_MMSYSERR_INVALHANDLE; return; }
    if (status < 0x80u || (status >= 0xF0u && status < 0xF8u)) { R[0] = SS_MMSYSERR_INVALPARAM; return; }
    n = status >= 0xF8u ? 1u : (status >= 0xC0u && status <= 0xDFu) ? 2u : 3u;
    ss_midi_host_send(ss_midi_handles[s].dev, msg & 0xFFFFFFu, n);
    R[0] = SS_MMSYSERR_NOERROR;
}

/* MSDN midiOutLongMsg: the message is the first dwBytesRecorded bytes of lpData, and the header must be prepared ("MIDIERR_UNPREPARED: The MIDI header has
 * not been prepared"). The message is sent at once (nothing is queued here), so MHDR_DONE is set on return and MOM_DONE is sent with the header. A count above dwBufferLength, or a NULL lpData with a
 * count, is not described by the page: INVALPARAM (a choice). A SysEx (a message that starts with 0xF0) is refused with INVALPARAM too, and nothing is sent: the Web MIDI
 * access is asked without SysEx (sysex: false, app/src/audio/web-midi.ts), so the page has no SysEx access; the header is not marked done and no MOM_DONE is sent.
 * The page does not say what a port without SysEx does with the call, so the refusal is returned to the guest and not answered with a done header. */
void ss_imp_midiOutLongMsg(void)
{
    int s = ss_midi_slot(R[1], 1);
    uint64_t pmh = R[2], data;
    uint32_t cbmh = (uint32_t)R[8], flags, n, i;

    if (s < 0) { R[0] = SS_MMSYSERR_INVALHANDLE; return; }
    if (pmh == 0 || cbmh < SS_MIDIHDR_SIZE) { R[0] = SS_MMSYSERR_INVALPARAM; return; }
    flags = (uint32_t)ss_ld(pmh + SS_MIDIHDR_FLAGS, 4);
    if (!(flags & SS_MHDR_PREPARED)) { R[0] = SS_MIDIERR_UNPREPARED; return; }
    n = (uint32_t)ss_ld(pmh + SS_MIDIHDR_RECORDED, 4);
    data = ss_ld(pmh + SS_MIDIHDR_LPDATA, 8);
    if (n > (uint32_t)ss_ld(pmh + SS_MIDIHDR_BUFLEN, 4) || (n != 0 && data == 0)) { R[0] = SS_MMSYSERR_INVALPARAM; return; }
    if (n != 0 && ss_ld(data, 1) == SS_MIDI_SYSEX_START) { R[0] = SS_MMSYSERR_INVALPARAM; return; }
    for (i = 0; i < n; i++) ss_midi_host_long_byte((uint32_t)ss_ld(data + i, 1));
    ss_midi_host_long_send(ss_midi_handles[s].dev);
    ss_st(pmh + SS_MIDIHDR_FLAGS, 4, flags | SS_MHDR_DONE);
    ss_midi_notify(s, SS_MOM_DONE, pmh, 0);
    R[0] = SS_MMSYSERR_NOERROR;
}

/* MSDN midiOutPrepareHeader, midiOutUnprepareHeader, midiInPrepareHeader, midiInUnprepareHeader, midiInAddBuffer: the header (MIDIHDR, above) is marked
 * MHDR_PREPARED or cleared. "MMSYSERR_INVALHANDLE" for a handle of the other direction or none; "MMSYSERR_INVALPARAM: The specified pointer or structure is
 * invalid" for a NULL header or a cbmh below sizeof(MIDIHDR). Unprepare of a header that is still queued is MIDIERR_STILLPLAYING. A header goes to the queue
 * of an input with midiInAddBuffer (MIDIERR_UNPREPARED if not prepared; MMSYSERR_NOMEM when the queue of this runtime is full); no input buffer is filled, because no
 * SysEx is received (no SysEx access). The queued buffers leave the queue with midiInReset, midiInStop or midiInClose (ss_midi_in_return_headers). */
static void ss_winmm_header(uint32_t out, int op)
{
    int s = ss_midi_slot(R[1], out);
    uint64_t pmh = R[2];
    uint32_t cbmh = (uint32_t)R[8], flags, i;

    if (s < 0) { R[0] = SS_MMSYSERR_INVALHANDLE; return; }
    if (pmh == 0 || cbmh < SS_MIDIHDR_SIZE) { R[0] = SS_MMSYSERR_INVALPARAM; return; }
    flags = (uint32_t)ss_ld(pmh + SS_MIDIHDR_FLAGS, 4);
    if (op == 0) {
        ss_st(pmh + SS_MIDIHDR_FLAGS, 4, flags | SS_MHDR_PREPARED);
    } else if (op == 1) {
        if (flags & SS_MHDR_INQUEUE) { R[0] = SS_MIDIERR_STILLPLAYING; return; }
        ss_st(pmh + SS_MIDIHDR_FLAGS, 4, flags & ~SS_MHDR_PREPARED);
    } else {
        if (!(flags & SS_MHDR_PREPARED)) { R[0] = SS_MIDIERR_UNPREPARED; return; }
        if (flags & SS_MHDR_INQUEUE) { R[0] = SS_MIDIERR_STILLPLAYING; return; }
        for (i = 0; i < ss_midi_handles[s].nhdrs && ss_midi_handles[s].hdrs[i] != pmh; i++) ;
        if (i == ss_midi_handles[s].nhdrs) {
            if (ss_midi_handles[s].nhdrs == SS_WINMM_MIDI_HDRS) { R[0] = SS_MMSYSERR_NOMEM; return; }
            ss_midi_handles[s].hdrs[ss_midi_handles[s].nhdrs++] = pmh;
        }
        ss_st(pmh + SS_MIDIHDR_FLAGS, 4, flags | SS_MHDR_INQUEUE);
    }
    R[0] = SS_MMSYSERR_NOERROR;
}

void ss_imp_midiOutPrepareHeader(void) { ss_winmm_header(1, 0); }
void ss_imp_midiOutUnprepareHeader(void) { ss_winmm_header(1, 1); }
void ss_imp_midiInPrepareHeader(void) { ss_winmm_header(0, 0); }
void ss_imp_midiInUnprepareHeader(void) { ss_winmm_header(0, 1); }
void ss_imp_midiInAddBuffer(void) { ss_winmm_header(0, 2); }

/* A message of an input port, from the page (ss_winmm_midi_in_poll): queued for each started input handle that was opened on that port. A full queue drops the
 * message (a limit of this runtime). The input thread is woken for it. */
void ss_winmm_midi_host_input(uint32_t token, uint32_t msg)
{
    uint32_t s, any = 0;

    for (s = 0; s < SS_WINMM_MIDI_HANDLES; s++) {
        uint32_t pos;

        if (!ss_midi_handles[s].used || ss_midi_handles[s].out || !ss_midi_handles[s].started || ss_midi_handles[s].dev != token) continue;
        if (ss_midi_handles[s].count == SS_WINMM_MIDI_IN_QUEUE) continue;
        pos = (ss_midi_handles[s].head + ss_midi_handles[s].count) % SS_WINMM_MIDI_IN_QUEUE;
        ss_midi_handles[s].q[pos].msg = msg & 0xFFFFFFu;
        ss_midi_handles[s].q[pos].ts = (uint32_t)(ss_midi_now_ms() - ss_midi_handles[s].start);
        ss_midi_handles[s].count++;
        any = 1;
    }
    if (any && ss_midi_in_thread_on && ss_event_host_set) ss_event_host_set(ss_midi_in_event);
}

/* MIM_DATA (Learn midiInOpen, MIM_DATA): dwParam1 is the packed MIDI message, dwParam2 the time in ms since midiInStart. Each queued message of a started
 * input is given to its callback, in the order the page sent them. */
void ss_winmm_midi_in_deliver(void)
{
    uint32_t s;

    for (s = 0; s < SS_WINMM_MIDI_HANDLES; s++) {
        while (ss_midi_handles[s].used && !ss_midi_handles[s].out && ss_midi_handles[s].started && ss_midi_handles[s].count > 0) {
            ss_midi_in_msg m = ss_midi_handles[s].q[ss_midi_handles[s].head];

            ss_midi_handles[s].head = (ss_midi_handles[s].head + 1u) % SS_WINMM_MIDI_IN_QUEUE;
            ss_midi_handles[s].count--;
            ss_midi_notify((int)s, SS_MIM_DATA, m.msg, m.ts);
        }
    }
}

/* The page's input messages are taken at every scheduler point (ss_thread.c calls this where it reads the input ring): up to SS_WINMM_MIDI_POLL_MAX per call. */
void ss_winmm_midi_in_poll(void)
{
    static uint32_t buf[2 * SS_WINMM_MIDI_POLL_MAX];
    uint32_t n, i;

    n = ss_js_midi_poll(buf, SS_WINMM_MIDI_POLL_MAX);
    for (i = 0; i < n && i < SS_WINMM_MIDI_POLL_MAX; i++) ss_winmm_midi_host_input(buf[2u * i], buf[2u * i + 1u]);
}

/* ---- Multimedia timer resolution ---- */
static struct { uint32_t period, count; } ss_winmm_periods[SS_WINMM_PERIOD_SLOTS];

uint32_t ss_winmm_period_outstanding(void)
{
    uint32_t i, n = 0;
    for (i = 0; i < SS_WINMM_PERIOD_SLOTS; i++) n += ss_winmm_periods[i].count;
    return n;
}

uint32_t ss_winmm_period_lowest(void)
{
    uint32_t i, low = 0;
    for (i = 0; i < SS_WINMM_PERIOD_SLOTS; i++)
        if (ss_winmm_periods[i].count != 0 && (low == 0 || ss_winmm_periods[i].period < low)) low = ss_winmm_periods[i].period;
    return low;
}

static int ss_winmm_in_range(uint32_t period) { return period >= SS_WINMM_PERIOD_MIN_MS && period <= SS_WINMM_PERIOD_MAX_MS; }

/* MSDN timeBeginPeriod: TIMERR_NOERROR, or TIMERR_NOCANDO "if the resolution specified in uPeriod is out of
 * range". The range is the one timeGetDevCaps reports (inference: the page does not define it). Each call must be
 * matched by a timeEndPeriod with the same value, and "an application can make multiple timeBeginPeriod calls as
 * long as each call is matched", so the calls are counted per value. */
void ss_imp_timeBeginPeriod(void)
{
    uint32_t period = (uint32_t)R[1], i, free_slot = SS_WINMM_PERIOD_SLOTS;

    if (!ss_winmm_in_range(period)) { ss_warn_once("timeBeginPeriod", "resolution is out of the range timeGetDevCaps reports: TIMERR_NOCANDO"); R[0] = SS_TIMERR_NOCANDO; return; }
    for (i = 0; i < SS_WINMM_PERIOD_SLOTS; i++) {
        if (ss_winmm_periods[i].count != 0 && ss_winmm_periods[i].period == period) {
            if (ss_winmm_periods[i].count == UINT32_MAX) { ss_warn_once("timeBeginPeriod", "too many unmatched calls for one period: TIMERR_NOCANDO"); R[0] = SS_TIMERR_NOCANDO; return; }
            ss_winmm_periods[i].count++;
            R[0] = SS_TIMERR_NOERROR;
            return;
        }
        if (ss_winmm_periods[i].count == 0 && free_slot == SS_WINMM_PERIOD_SLOTS) free_slot = i;
    }
    if (free_slot == SS_WINMM_PERIOD_SLOTS) { ss_warn_once("timeBeginPeriod", "too many different periods outstanding (limit of this runtime): TIMERR_NOCANDO"); R[0] = SS_TIMERR_NOCANDO; return; }
    ss_winmm_periods[free_slot].period = period;
    ss_winmm_periods[free_slot].count = 1;
    R[0] = SS_TIMERR_NOERROR;
}

/* MSDN timeEndPeriod: TIMERR_NOERROR, or TIMERR_NOCANDO if uPeriod is out of range. A value in range that no
 * timeBeginPeriod call is waiting for is not described by the page: it is answered TIMERR_NOCANDO (Issue #3046). */
void ss_imp_timeEndPeriod(void)
{
    uint32_t period = (uint32_t)R[1], i;

    if (!ss_winmm_in_range(period)) { ss_warn_once("timeEndPeriod", "resolution is out of the range timeGetDevCaps reports: TIMERR_NOCANDO"); R[0] = SS_TIMERR_NOCANDO; return; }
    for (i = 0; i < SS_WINMM_PERIOD_SLOTS; i++) {
        if (ss_winmm_periods[i].count != 0 && ss_winmm_periods[i].period == period) {
            ss_winmm_periods[i].count--;
            R[0] = SS_TIMERR_NOERROR;
            return;
        }
    }
    ss_warn_once("timeEndPeriod", "no matching timeBeginPeriod for this period: TIMERR_NOCANDO");
    R[0] = SS_TIMERR_NOCANDO;
}

/* MSDN timeGetDevCaps: fills a TIMECAPS (UINT wPeriodMin, UINT wPeriodMax); TIMERR_NOCANDO when ptc is NULL, "or
 * the cbtc parameter is invalid". Which sizes are invalid is not said; only the exact size of TIMECAPS (8) is
 * answered, every other size is TIMERR_NOCANDO (Issue #3046). */
void ss_imp_timeGetDevCaps(void)
{
    uint64_t ptc = R[1];
    uint32_t cb = (uint32_t)R[2];

    if (ptc == 0) { ss_warn_once("timeGetDevCaps", "ptc is NULL: TIMERR_NOCANDO"); R[0] = SS_TIMERR_NOCANDO; return; }
    if (cb != SS_WINMM_TIMECAPS_SIZE) { ss_warn_once("timeGetDevCaps", "cbtc is not sizeof(TIMECAPS) = 8: TIMERR_NOCANDO"); R[0] = SS_TIMERR_NOCANDO; return; }
    ss_st(ptc, 4, SS_WINMM_PERIOD_MIN_MS);
    ss_st(ptc + 4, 4, SS_WINMM_PERIOD_MAX_MS);
    R[0] = SS_TIMERR_NOERROR;
}

/* ---- msacm32!acmMetrics (decision 0098, PROVISIONAL) ----
 * MMRESULT acmMetrics(HACMOBJ hao, UINT uMetric, LPVOID pMetric). Learn (acmMetrics): ACM_METRIC_MAX_SIZE_FORMAT "Returned value is the
 * size of the largest WAVEFORMATEX structure. If hao is NULL, the return value is the largest WAVEFORMATEX structure in the system. ...
 * The pMetric parameter must point to a buffer of a size equal to a DWORD value."; "Returns zero if successful or an error otherwise".
 * The guest asks (NULL, 50, &dword) and ignores the result code; it allocates the returned number of bytes for a format buffer.
 * This environment has no ACM driver of its own (the same kind of setting as "no MIDI device" above), so the largest WAVEFORMATEX is the
 * structure itself: 18 bytes. The page gives no number; the value is a choice. The other forms (another metric, a non-NULL hao, a NULL
 * pMetric) are answered with the error the page lists for them (Issue #3046): a metric other than 50 is MMSYSERR_INVALPARAM,
 * a non-NULL hao is MMSYSERR_INVALHANDLE (no ACM object exists here), and a NULL pMetric is MMSYSERR_INVALPARAM. */
void ss_imp_acmMetrics(void)
{
    static const char api[] = "acmMetrics";
    uint64_t hao = R[1], p = R[8];
    uint32_t metric = (uint32_t)R[2];

    if (metric != SS_ACM_METRIC_MAX_SIZE_FORMAT) { ss_warn_once(api, "uMetric is not ACM_METRIC_MAX_SIZE_FORMAT (50): MMSYSERR_INVALPARAM (decision 0098)"); R[0] = SS_MMSYSERR_INVALPARAM; return; }
    if (hao != 0) { ss_warn_once(api, "hao is not NULL: no ACM object exists (decision 0098): MMSYSERR_INVALHANDLE"); R[0] = SS_MMSYSERR_INVALHANDLE; return; }
    if (p == 0) { ss_warn_once(api, "pMetric is NULL: MMSYSERR_INVALPARAM (decision 0098)"); R[0] = SS_MMSYSERR_INVALPARAM; return; }
    ss_st(p, 4, SS_ACM_WAVEFORMATEX_SIZE);
    R[0] = SS_MMSYSERR_NOERROR;
}
