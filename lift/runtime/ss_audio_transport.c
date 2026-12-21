/* The transport of the audio output between the engine and the page (decisions 0139 and 0175, PROVISIONAL; split from ss_audio_ring.c by decision 0241): on wasm, host-imported functions (env.ss_js_*) supplied by
 * app/src/engine/wasm-runtime.ts work on the SharedArrayBuffer ring of the page (globalThis.ssAudioSab, harness/web/audio/ring.js) - frames handed over, the read position of the AudioWorklet, the frames put over the
 * handed-over ones (ss_tp_rewrite), the state, the real-time wait of the pacing and the telemetry to the page; natively nothing (no external consumer). ss_audio_ring.c holds the ring, the lead and the pacing rules
 * and calls this file through ss_audio_transport.h. A test that needs another consumer links its own file with the same functions in place of this one (lift/harness/audio/sim_transport.c). */
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_audio_ring.h"
#include "ss_audio_transport.h"
#include "ss_callback.h"
#include "ss_hle.h"
#include "ss_sys.h"
#include "ss_thread.h"
#include "ss_wall_ia2.h"

#ifdef __EMSCRIPTEN__
/* Host-imported audio transport functions provided by app/src/engine/wasm-runtime.ts (env.*). */
__attribute__((import_module("env"), import_name("ss_js_init")))
extern int ss_js_init(void);
__attribute__((import_module("env"), import_name("ss_js_consumed")))
extern double ss_js_consumed(void);
__attribute__((import_module("env"), import_name("ss_js_rd_age_ms")))
extern double ss_js_rd_age_ms(void);
__attribute__((import_module("env"), import_name("ss_js_publish")))
extern void ss_js_publish(const float *p, unsigned n, double first, unsigned rate);
__attribute__((import_module("env"), import_name("ss_js_publish_planar")))
extern void ss_js_publish_planar(const float *l, const float *r, unsigned n, double first, unsigned rate);
__attribute__((import_module("env"), import_name("ss_js_capture_planar")))
extern void ss_js_capture_planar(float *l, float *r, unsigned n);
__attribute__((import_module("env"), import_name("ss_js_rewrite")))
extern void ss_js_rewrite(const float *p, unsigned n, double first, unsigned guard);
__attribute__((import_module("env"), import_name("ss_js_state")))
extern void ss_js_state(unsigned state, unsigned rate);
__attribute__((import_module("env"), import_name("ss_js_now")))
extern double ss_js_now(void);
__attribute__((import_module("env"), import_name("ss_js_unlock")))
extern void ss_js_unlock(double first, unsigned n);
__attribute__((import_module("env"), import_name("ss_js_pulse")))
extern void ss_js_pulse(double real, double virt, double consumed, double written, unsigned nthr, const double *tot, const double *mx, const double *cnt, int mixer, double uc_n, double uc_sum, double uc_max, double uc_over78);
/* ASYNC (JSPI): wrapped in WebAssembly.Suspending by wasm-runtime.ts; returns 2 after timeout. */
__attribute__((import_module("env"), import_name("ss_js_wait")))
extern int ss_js_wait(double ms);
__attribute__((import_module("env"), import_name("ss_js_asio_wait")))
extern void ss_js_asio_wait(unsigned lead, unsigned timeout_ms);
__attribute__((import_module("env"), import_name("ss_js_asio_wake")))
extern void ss_js_asio_wake(unsigned lead);
__attribute__((import_module("env"), import_name("ss_js_asio_input")))
extern void ss_js_asio_input(unsigned on);
__attribute__((import_module("env"), import_name("ss_js_sample_rate")))
extern uint32_t ss_js_sample_rate(void);
__attribute__((import_module("env"), import_name("ss_js_record_input")))
extern int ss_js_record_input(unsigned on);
/* ASYNC (JSPI): yields a host task while permission is pending. */
__attribute__((import_module("env"), import_name("ss_js_record_input_poll")))
extern int ss_js_record_input_poll(void);

/* ABI of MIC_REPLY (app/src/audio/ring-layout.ts). */
enum { MIC_PENDING = 0, MIC_READY = 1, MIC_DENIED = -1, MIC_NO_DEVICE = -2 };
#define RECORD_ARM_VA UINT64_C(0x11caab0)
static int record_capture, record_waiting;

static int record_preflight(void)
{
    int reply;
    const char *notice;

    if (record_waiting) return 1;
    record_waiting = 1;
    reply = ss_js_record_input(1);
    while (reply == MIC_PENDING) {
        /* As for the file picker: keep cooperative guest threads runnable and
         * yield a host task to the browser between polls. No wait on the mixer. */
        ss_thread_sleep("Record", 1);
        reply = ss_js_record_input_poll();
    }
    if (reply == MIC_READY) {
        record_capture = 1;
        record_waiting = 0;
        return 0;
    }
    record_capture = 0;
    /* Run the native setter with false before the modal loop. Its callback
     * return address is not RecordActionExecute's, and its false branch cannot
     * start recording. The caller now also sees a disarmed button. */
    (void)ss_call_guest(RECORD_ARM_VA, 0, 0, 0, 0);
    if (reply == MIC_DENIED) notice = "Microphone access was denied.\nAllow access in your browser and try again.";
    else if (reply == MIC_NO_DEVICE) notice = "No microphone was found.\nConnect a microphone and try again.";
    else notice = "The microphone could not be opened.\nPress Record to try again.";
    ss_msgbox_notice(notice);
    record_waiting = 0;
    return 1;
}

int ss_hle_record_arm(void)
{
    /* RecBtn uses ShortcutsModule.RecordAction in the toolbar DFM. The call site
     * 0xf33c68 loads the button's Down byte into rcx (movzbq 0x49e(%rax),%rcx) and
     * calls the arm setter at 0x11caab0 (rva 0xdcaab0, image base 0x400000 in
     * lift/out-app/host/binaries/win64/FLEngine_x64.dll). The setter's entry tests
     * cl (mov %ecx,%ebx; test %bl,%bl), so R[1] is the on/off flag. The return
     * address 0xf33c75 is checked below. Other callers can still disarm, but
     * cannot open a microphone. */
    if (ss_is_os_worker) return 0;
    if ((R[1] & 0xffu) == 0) {
        if (record_capture) {
            record_capture = 0;
            ss_js_record_input(0);
        }
        return 0;
    }
    if (ss_ld(R[4], 8) != UINT64_C(0xf33c75)) return 0;
    {
        /* Recfilter1MenuClick (0x11ff950) reads the mask of the recording filter
         * through the pointer stored at 0x15e2c08; Tag 4 (Audio) is bit 4. The
         * pointer is checked before the mask is read: a read at 0 is a fault under
         * SS_CHECK_HI32. While it is 0 the lifted setter runs unchanged and no
         * microphone is requested. Notes and automation need no microphone. */
        uint64_t filter = ss_ld(UINT64_C(0x15e2c08), 8);
        if (!filter) return 0;
        return (ss_ld(filter, 4) & 4u) ? record_preflight() : 0;
    }
}

int ss_hle_record_audio_setup(void)
{
    /* The Edison and Playlist choices of the native prompt (0xf22f20) call
     * this setup instead of arming through the normal transport setter. */
    uint64_t ret;
    if (ss_is_os_worker) return 0;
    ret = ss_ld(R[4], 8);
    return ret == UINT64_C(0xf27f0b) || ret == UINT64_C(0xf2c01e) ? record_preflight() : 0;
}

int ss_tp_can_wait(void) { return 1; }
uint32_t ss_tp_sample_rate(void) { uint32_t r = ss_js_sample_rate(); return r ? r : SS_AUDIO_DEFAULT_RATE; }
uint32_t ss_tp_quantum_frames(void) { return ss_audio_external() ? 128u : 1u; }
double ss_tp_rd_age_ms(void) { return ss_audio_external() ? ss_js_rd_age_ms() : 0.0; }
void ss_tp_asio_wait(uint32_t lead, uint32_t timeout_ms) { if (ss_audio_external()) ss_js_asio_wait(lead, timeout_ms); }
void ss_tp_asio_wake(uint32_t lead) { if (ss_audio_external()) ss_js_asio_wake(lead); }
void ss_tp_asio_input(uint32_t on) { if (ss_audio_external()) ss_js_asio_input(on); }
static _Thread_local int ext_cached = -1;
int ss_audio_external(void)
{
    if (ext_cached < 0) ext_cached = ss_js_init();
    return ext_cached;
}
double ss_tp_consumed(void) { return ss_js_consumed(); }
void ss_tp_publish(const float *lr, uint32_t n, double first, uint32_t rate) { ss_js_publish(lr, n, first, rate); }
void ss_tp_publish_planar(const float *l, const float *r, uint32_t n, double first, uint32_t rate) { ss_js_publish_planar(l, r, n, first, rate); }
void ss_tp_capture_planar(float *l, float *r, uint32_t n) { ss_js_capture_planar(l, r, n); }
void ss_tp_state(uint32_t state, uint32_t rate) { ss_js_state(state, rate); }
void ss_tp_rewrite(const float *lr, uint32_t n, double first, uint32_t guard) { ss_js_rewrite(lr, n, first, guard); }
double ss_tp_now(void) { return ss_js_now(); }
double ss_audio_now_ms(void) { return ss_audio_external() ? ss_tp_now() : -1.0; }
int ss_tp_wait(double ms) { return ss_js_wait(ms); }
/* per-thread run time between switches (wall ms), the compute time of the mixer's committed blocks, and the telemetry */
#define SL_MAX 64u
static double sl_total[SL_MAX], sl_max[SL_MAX], sl_n[SL_MAX], sl_start = -1.0, last_pulse = -1e9, uc_n, uc_sum, uc_max, uc_over78;
static int mixer_thr = -1;
unsigned ss_thread_current(void) __attribute__((weak));
void ss_audio_switch_note(unsigned from, unsigned to)
{
    double now;

    (void)to;
    if (!ss_audio_external()) return;
    now = ss_tp_now();
    if (sl_start >= 0.0 && from < SL_MAX) {
        double d = now - sl_start;

        sl_total[from] += d;
        sl_n[from] += 1.0;
        if (d > sl_max[from]) sl_max[from] = d;
    }
    sl_start = now;
    if (now - last_pulse >= 500.0) {
        last_pulse = now;
        ss_js_pulse(now, (double)ss_sys_clock_ticks(), (double)ss_audio_consumed(), (double)ss_audio_ring_get()->write_frames, SL_MAX, sl_total, sl_max, sl_n, mixer_thr, uc_n, uc_sum, uc_max, uc_over78);
    }
}
void ss_audio_idle_begin(unsigned from)
{
    double now;

    if (!ss_audio_external()) return;
    now = ss_tp_now();
    if (sl_start >= 0.0 && from < SL_MAX) {
        double d = now - sl_start;

        sl_total[from] += d;
        if (d > sl_max[from]) sl_max[from] = d;
    }
    sl_start = -1.0;
}
void ss_audio_idle_note(void)
{
    if (!ss_audio_external()) return;
    sl_start = ss_tp_now();
}
void ss_audio_unlock_note(double first_frame, uint32_t frames)
{
    if (!ss_audio_external()) return;
    ss_js_unlock(first_frame, frames);
    if (ss_is_os_worker) return;
    if (ss_thread_current) mixer_thr = (int)ss_thread_current();
    if (sl_start >= 0.0) {   /* the mixer ran since its slice began: this is the time it took to produce the block it just committed (and whatever else the slice did before) */
        double d = ss_tp_now() - sl_start;

        uc_n += 1.0;
        uc_sum += d;
        if (d > uc_max) uc_max = d;
        if (d > 78.0) uc_over78 += 1.0;
    }
}
#else
/* Native: no transport. The play position is the virtual clock (ss_audio_ring.c), nothing is handed to a page. The scenarios of decision 0241 (lift/harness/audio/sim_transport.c) link their own transport instead of this file
 * to stand for the AudioWorklet. */
int ss_audio_external(void) { return 0; }
double ss_tp_consumed(void) { return 0.0; }
void ss_tp_publish(const float *lr, uint32_t n, double first, uint32_t rate) { (void)lr; (void)n; (void)first; (void)rate; }
void ss_tp_publish_planar(const float *l, const float *r, uint32_t n, double first, uint32_t rate) { (void)l; (void)r; (void)n; (void)first; (void)rate; }
void ss_tp_capture_planar(float *l, float *r, uint32_t n) { if (l && n) memset(l, 0, (size_t)n * sizeof(float)); if (r && n) memset(r, 0, (size_t)n * sizeof(float)); }
void ss_tp_state(uint32_t state, uint32_t rate) { (void)state; (void)rate; }
void ss_tp_rewrite(const float *lr, uint32_t n, double first, uint32_t guard) { (void)lr; (void)n; (void)first; (void)guard; }
double ss_tp_now(void) { return 0.0; }
double ss_audio_now_ms(void) { return -1.0; }
int ss_tp_wait(double ms) { (void)ms; return 2; }
int ss_tp_can_wait(void) { return 0; }
uint32_t ss_tp_sample_rate(void) { return SS_AUDIO_DEFAULT_RATE; }
uint32_t ss_tp_quantum_frames(void) { return 1u; }
double ss_tp_rd_age_ms(void) { return 0.0; }
void ss_audio_unlock_note(double first_frame, uint32_t frames) { (void)first_frame; (void)frames; }
void ss_audio_switch_note(unsigned from, unsigned to) { (void)from; (void)to; }
void ss_audio_idle_begin(unsigned from) { (void)from; }
void ss_audio_idle_note(void) {}
void ss_tp_asio_wait(uint32_t lead, uint32_t timeout_ms) { (void)lead; (void)timeout_ms; }
void ss_tp_asio_wake(uint32_t lead) { (void)lead; }
void ss_tp_asio_input(uint32_t on) { (void)on; }
int ss_hle_record_arm(void) { return 0; }
int ss_hle_record_audio_setup(void) { return 0; }
#endif
