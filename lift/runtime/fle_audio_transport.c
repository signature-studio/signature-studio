/* The transport of the audio output between the engine and the page (decisions 0139 and 0175, PROVISIONAL; split from fle_audio_ring.c by decision 0241): on wasm, host-imported functions (env.fle_js_*) supplied by
 * app/src/engine/wasm-runtime.ts work on the SharedArrayBuffer ring of the page (globalThis.fleAudioSab, harness/web/audio/ring.js) - frames handed over, the read position of the AudioWorklet, the frames put over the
 * handed-over ones (fle_tp_rewrite), the state, the real-time wait of the pacing and the telemetry to the page; natively nothing (no external consumer). fle_audio_ring.c holds the ring, the lead and the pacing rules
 * and calls this file through fle_audio_transport.h. A test that needs another consumer links its own file with the same functions in place of this one (lift/harness/audio/sim_transport.c). */
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "fle_runtime.h"
#include "fle_audio_ring.h"
#include "fle_audio_transport.h"
#include "fle_sys.h"

#ifdef __EMSCRIPTEN__
/* Host-imported audio transport functions provided by app/src/engine/wasm-runtime.ts (env.*). */
__attribute__((import_module("env"), import_name("fle_js_init")))
extern int fle_js_init(void);
__attribute__((import_module("env"), import_name("fle_js_consumed")))
extern double fle_js_consumed(void);
__attribute__((import_module("env"), import_name("fle_js_rd_age_ms")))
extern double fle_js_rd_age_ms(void);
__attribute__((import_module("env"), import_name("fle_js_publish")))
extern void fle_js_publish(const float *p, unsigned n, double first, unsigned rate);
__attribute__((import_module("env"), import_name("fle_js_publish_planar")))
extern void fle_js_publish_planar(const float *l, const float *r, unsigned n, double first, unsigned rate);
__attribute__((import_module("env"), import_name("fle_js_capture_planar")))
extern void fle_js_capture_planar(float *l, float *r, unsigned n);
__attribute__((import_module("env"), import_name("fle_js_rewrite")))
extern void fle_js_rewrite(const float *p, unsigned n, double first, unsigned guard);
__attribute__((import_module("env"), import_name("fle_js_state")))
extern void fle_js_state(unsigned state, unsigned rate);
__attribute__((import_module("env"), import_name("fle_js_now")))
extern double fle_js_now(void);
__attribute__((import_module("env"), import_name("fle_js_unlock")))
extern void fle_js_unlock(double first, unsigned n);
__attribute__((import_module("env"), import_name("fle_js_pulse")))
extern void fle_js_pulse(double real, double virt, double consumed, double written, unsigned nthr, const double *tot, const double *mx, const double *cnt, int mixer, double uc_n, double uc_sum, double uc_max, double uc_over78);
/* ASYNC (JSPI): wrapped in WebAssembly.Suspending by wasm-runtime.ts; returns 2 after timeout. */
__attribute__((import_module("env"), import_name("fle_js_wait")))
extern int fle_js_wait(double ms);
__attribute__((import_module("env"), import_name("fle_js_asio_wait")))
extern void fle_js_asio_wait(unsigned lead, unsigned timeout_ms);
__attribute__((import_module("env"), import_name("fle_js_asio_wake")))
extern void fle_js_asio_wake(unsigned lead);
int fle_tp_can_wait(void) { return 1; }
uint32_t fle_tp_quantum_frames(void) { return fle_audio_external() ? 128u : 1u; }
double fle_tp_rd_age_ms(void) { return fle_audio_external() ? fle_js_rd_age_ms() : 0.0; }
void fle_tp_asio_wait(uint32_t lead, uint32_t timeout_ms) { if (fle_audio_external()) fle_js_asio_wait(lead, timeout_ms); }
void fle_tp_asio_wake(uint32_t lead) { if (fle_audio_external()) fle_js_asio_wake(lead); }
static _Thread_local int ext_cached = -1;
int fle_audio_external(void)
{
    if (ext_cached < 0) ext_cached = fle_js_init();
    return ext_cached;
}
double fle_tp_consumed(void) { return fle_js_consumed(); }
void fle_tp_publish(const float *lr, uint32_t n, double first, uint32_t rate) { fle_js_publish(lr, n, first, rate); }
void fle_tp_publish_planar(const float *l, const float *r, uint32_t n, double first, uint32_t rate) { fle_js_publish_planar(l, r, n, first, rate); }
void fle_tp_capture_planar(float *l, float *r, uint32_t n) { fle_js_capture_planar(l, r, n); }
void fle_tp_state(uint32_t state, uint32_t rate) { fle_js_state(state, rate); }
void fle_tp_rewrite(const float *lr, uint32_t n, double first, uint32_t guard) { fle_js_rewrite(lr, n, first, guard); }
double fle_tp_now(void) { return fle_js_now(); }
double fle_audio_now_ms(void) { return fle_audio_external() ? fle_tp_now() : -1.0; }
int fle_tp_wait(double ms) { return fle_js_wait(ms); }
/* per-thread run time between switches (wall ms), the compute time of the mixer's committed blocks, and the telemetry */
#define SL_MAX 64u
static double sl_total[SL_MAX], sl_max[SL_MAX], sl_n[SL_MAX], sl_start = -1.0, last_pulse = -1e9, uc_n, uc_sum, uc_max, uc_over78;
static int mixer_thr = -1;
unsigned fle_thread_current(void) __attribute__((weak));
void fle_audio_switch_note(unsigned from, unsigned to)
{
    double now;

    (void)to;
    if (!fle_audio_external()) return;
    now = fle_tp_now();
    if (sl_start >= 0.0 && from < SL_MAX) {
        double d = now - sl_start;

        sl_total[from] += d;
        sl_n[from] += 1.0;
        if (d > sl_max[from]) sl_max[from] = d;
    }
    sl_start = now;
    if (now - last_pulse >= 500.0) {
        last_pulse = now;
        fle_js_pulse(now, (double)fle_sys_clock_ticks(), (double)fle_audio_consumed(), (double)fle_audio_ring_get()->write_frames, SL_MAX, sl_total, sl_max, sl_n, mixer_thr, uc_n, uc_sum, uc_max, uc_over78);
    }
}
void fle_audio_idle_begin(unsigned from)
{
    double now;

    if (!fle_audio_external()) return;
    now = fle_tp_now();
    if (sl_start >= 0.0 && from < SL_MAX) {
        double d = now - sl_start;

        sl_total[from] += d;
        if (d > sl_max[from]) sl_max[from] = d;
    }
    sl_start = -1.0;
}
void fle_audio_idle_note(void)
{
    if (!fle_audio_external()) return;
    sl_start = fle_tp_now();
}
void fle_audio_unlock_note(double first_frame, uint32_t frames)
{
    if (!fle_audio_external()) return;
    fle_js_unlock(first_frame, frames);
    if (fle_is_os_worker) return;
    if (fle_thread_current) mixer_thr = (int)fle_thread_current();
    if (sl_start >= 0.0) {   /* the mixer ran since its slice began: this is the time it took to produce the block it just committed (and whatever else the slice did before) */
        double d = fle_tp_now() - sl_start;

        uc_n += 1.0;
        uc_sum += d;
        if (d > uc_max) uc_max = d;
        if (d > 78.0) uc_over78 += 1.0;
    }
}
#else
/* Native: no transport. The play position is the virtual clock (fle_audio_ring.c), nothing is handed to a page. The scenarios of decision 0241 (lift/harness/audio/sim_transport.c) link their own transport instead of this file
 * to stand for the AudioWorklet. */
int fle_audio_external(void) { return 0; }
double fle_tp_consumed(void) { return 0.0; }
void fle_tp_publish(const float *lr, uint32_t n, double first, uint32_t rate) { (void)lr; (void)n; (void)first; (void)rate; }
void fle_tp_publish_planar(const float *l, const float *r, uint32_t n, double first, uint32_t rate) { (void)l; (void)r; (void)n; (void)first; (void)rate; }
void fle_tp_capture_planar(float *l, float *r, uint32_t n) { if (l && n) memset(l, 0, (size_t)n * sizeof(float)); if (r && n) memset(r, 0, (size_t)n * sizeof(float)); }
void fle_tp_state(uint32_t state, uint32_t rate) { (void)state; (void)rate; }
void fle_tp_rewrite(const float *lr, uint32_t n, double first, uint32_t guard) { (void)lr; (void)n; (void)first; (void)guard; }
double fle_tp_now(void) { return 0.0; }
double fle_audio_now_ms(void) { return -1.0; }
int fle_tp_wait(double ms) { (void)ms; return 2; }
int fle_tp_can_wait(void) { return 0; }
uint32_t fle_tp_quantum_frames(void) { return 1u; }
double fle_tp_rd_age_ms(void) { return 0.0; }
void fle_audio_unlock_note(double first_frame, uint32_t frames) { (void)first_frame; (void)frames; }
void fle_audio_switch_note(unsigned from, unsigned to) { (void)from; (void)to; }
void fle_audio_idle_begin(unsigned from) { (void)from; }
void fle_audio_idle_note(void) {}
void fle_tp_asio_wait(uint32_t lead, uint32_t timeout_ms) { (void)lead; (void)timeout_ms; }
void fle_tp_asio_wake(uint32_t lead) { (void)lead; }
#endif

