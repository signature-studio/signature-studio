/* Virtual ASIO 2.x COM driver ("Signature Studio ASIO"). See ss_asio.h.
 *
 * Binary contract verified from FLEngine_x64.dll:
 *   - Discovery: HKLM\SOFTWARE\ASIO\<name> (CLSID, Description), HKCR\CLSID\<CLSID>\InprocServer32 (""), FileExists(dll)
 *   - Default driver selection: HKCU\Software\Image-Line\FL Studio 26\Devices\Audio output -> "Device name" = "1Signature Studio ASIO"
 *   - Instantiation: CoCreateInstance(&clsid, NULL, CLSCTX_INPROC_SERVER, &clsid, &ppv) (riid == rclsid)
 *   - IASIO Win64 vtable: 24 slots (0x00..0xb8); init returns ASIOBool 1; canSampleRate/setSampleRate take double in XMM1
 *   - ASIO64 (ASIOSamples / ASIOTimeStamp): big-endian hi/lo uint32 pair (hi at +0, lo at +4; verified at 0xc53c40)
 *   - ASIOTime (128 B): speed @+0x10, systemTime(ns) @+0x18, samplePosition @+0x20, sampleRate @+0x28, flags @+0x30
 *   - Channel format: ASIOSTFloat32LSB = 19, 2 inputs ("In 1", "In 2") and 2 outputs ("Out 1", "Out 2")
 *
 * Plain standard C, zero platform #ifdefs, zero env vars. */
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_futex.h"
#include "ss_env.h"
#include "ss_callback.h"
#include "ss_event.h"
#include "ss_imports.h"
#include "ss_reg.h"
#include "ss_sys.h"
#include "ss_thread.h"
#include "ss_vfs.h"
#include "ss_audio_ring.h"
#include "ss_audio_transport.h"
#include "ss_asio.h"

/* Weak hooks so native unit tests linking a subset of runtime files keep building cleanly. */
uint64_t ss_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9) __attribute__((weak));
void ss_imp_CreateEventW(void) __attribute__((weak));
void ss_imp_ResetEvent(void) __attribute__((weak));
void ss_imp_CloseHandle(void) __attribute__((weak));
int ss_event_host_set(uint64_t h) __attribute__((weak));
void ss_vfs_restore_put(const uint16_t *w, size_t n, uint8_t *data, uint64_t size) __attribute__((weak));
void ss_imp_RegCreateKeyExW(void) __attribute__((weak));
void ss_imp_RegSetValueExW(void) __attribute__((weak));
void ss_imp_RegCloseKey(void) __attribute__((weak));

/* ---- COM & Steinberg ASIO constants ---- */
#define HR_S_OK                0x00000000u
#define HR_E_NOINTERFACE       0x80004002u
#define HR_E_POINTER           0x80004003u
#define HR_E_OUTOFMEMORY       0x8007000Eu
#define HR_CLASS_E_NOAGG       0x80040110u

#define ASE_OK                 0
#define ASE_SUCCESS            0x3f4847a0
#define ASE_NotPresent         (-1000)
#define ASE_HWMalfunction      (-999)
#define ASE_InvalidParameter   (-998)
#define ASE_InvalidMode        (-997)
#define ASE_NoMemory           (-994)

#define ASIOST_FLOAT32LSB      19

#define ASIO_TIME_SYS_VALID    0x01u
#define ASIO_TIME_POS_VALID    0x02u
#define ASIO_TIME_RATE_VALID   0x04u
#define ASIO_TIME_SPEED_VALID  0x08u

#define ASIO_SEL_SUPPORTED     1
#define ASIO_SUPPORTS_TIMEINFO 7

#define ASIO_NUM_IN            2u
#define ASIO_NUM_OUT           2u
#define ASIO_MIN_BUF           128u
#define ASIO_MAX_BUF           2048u
#define ASIO_PREF_BUF          512u
#define ASIO_GRAN_BUF          128u
#define ASIO_MAX_CH_ALLOCS     32u
#define ASIO_LEAD_TARGET_MS    75u
#define ASIO_TIME_CRITICAL     15
#define ASIO_PSEUDO_CUR_THREAD UINT64_C(0xFFFFFFFFFFFFFFFE)

/* {516A57D0-7E31-4B8F-9A12-55545544494F} */
static const uint8_t CLSID_SIGNATURE_STUDIO_ASIO[16] = {
    0xD0, 0x57, 0x6A, 0x51,
    0x31, 0x7E,
    0x8F, 0x4B,
    0x9A, 0x12, 0x55, 0x54, 0x55, 0x44, 0x49, 0x4F
};

/* {00000000-0000-0000-C000-000000000046} */
static const uint8_t IID_IUNKNOWN[16] = {
    0x00, 0x00, 0x00, 0x00,
    0x00, 0x00,
    0x00, 0x00,
    0xC0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46
};

/* ---- 24-slot Win64 IASIO vtable order ---- */
enum {
    M_QI = 0,
    M_ADDREF,
    M_RELEASE,
    M_INIT,
    M_GET_DRIVER_NAME,
    M_GET_DRIVER_VERSION,
    M_GET_ERROR_MESSAGE,
    M_START,
    M_STOP,
    M_GET_CHANNELS,
    M_GET_LATENCIES,
    M_GET_BUFFER_SIZE,
    M_CAN_SAMPLE_RATE,
    M_GET_SAMPLE_RATE,
    M_SET_SAMPLE_RATE,
    M_GET_CLOCK_SOURCES,
    M_SET_CLOCK_SOURCE,
    M_GET_SAMPLE_POSITION,
    M_GET_CHANNEL_INFO,
    M_CREATE_BUFFERS,
    M_DISPOSE_BUFFERS,
    M_CONTROL_PANEL,
    M_FUTURE,
    M_OUTPUT_READY,
    M_COUNT
};

static uint64_t vt_asio[M_COUNT];
static int vt_ready;

typedef struct asio_drv {
    uint64_t vtbl;
    uint32_t refs;
    int inited;
    int bufs_created;
    int running;
    int waiting;
    int os_worker;
    uint64_t sys_hwnd;
    double sample_rate;
    uint32_t buf_size;
    uint32_t buf_index;
    uint64_t gen;
    uint64_t sample_pos;
    uint64_t unlock_gen;
    uint64_t output_ready_cnt;
    uint64_t cb_buffer_switch;
    uint64_t cb_sample_rate_changed;
    uint64_t cb_asio_message;
    uint64_t cb_buffer_switch_time_info;
    int use_time_info;
    int in_active[ASIO_NUM_IN];
    int out_active[ASIO_NUM_OUT];
    float *in_buf[ASIO_NUM_IN][2];
    float *out_buf[ASIO_NUM_OUT][2];
    float *allocs[ASIO_MAX_CH_ALLOCS * 2u];
    uint32_t n_allocs;
    uint8_t *time_buf;
    float *silence_buf;
    uint64_t stop_ev;
    uint64_t wake_ev;
    uint64_t thr_handle;
    unsigned thr_idx;
} asio_drv;

static asio_drv *active_drv;
static int asio_inited_count;

/* ---- Lock-free ASIO quantum render-time CPU % telemetry (seqlock writer on ASIO pthread, reader on main worker) ---- */
#define ASIO_Q_RING 256u
typedef struct {
    uint32_t seq;
    uint64_t quanta;
    double sum_pct;
    double max_pct;
    uint64_t over50;
    uint64_t over80;
    uint64_t over100;
    double last_quantum_ms;
    uint32_t ring_pos;
    uint32_t ring_fill;
    float ring_pct[ASIO_Q_RING];
} asio_q_stats_t;

static asio_q_stats_t asio_q_stats;
static double asio_stats_out[8];

static void asio_q_record(double render_ms, double quantum_ms)
{
    double pct = (render_ms / quantum_ms) * 100.0;
    uint32_t s = __atomic_load_n(&asio_q_stats.seq, __ATOMIC_RELAXED);

    __atomic_store_n(&asio_q_stats.seq, s + 1u, __ATOMIC_RELEASE);
    __atomic_thread_fence(__ATOMIC_RELEASE);
    asio_q_stats.quanta++;
    asio_q_stats.sum_pct += pct;
    if (pct > asio_q_stats.max_pct) asio_q_stats.max_pct = pct;
    if (pct >= 50.0) asio_q_stats.over50++;
    if (pct >= 80.0) asio_q_stats.over80++;
    if (pct >= 100.0) asio_q_stats.over100++;
    asio_q_stats.last_quantum_ms = quantum_ms;
    asio_q_stats.ring_pct[asio_q_stats.ring_pos] = (float)pct;
    asio_q_stats.ring_pos = (asio_q_stats.ring_pos + 1u) & (ASIO_Q_RING - 1u);
    if (asio_q_stats.ring_fill < ASIO_Q_RING) asio_q_stats.ring_fill++;
    __atomic_store_n(&asio_q_stats.seq, s + 2u, __ATOMIC_RELEASE);
}

static int cmp_float_asc(const void *a, const void *b)
{
    float fa = *(const float *)a;
    float fb = *(const float *)b;

    return (fa > fb) - (fa < fb);
}

const double *ss_asio_stats(void)
{
    asio_q_stats_t snap;
    float sorted[ASIO_Q_RING];
    unsigned tries;
    int got = 0;
    double avg = 0.0, p95 = 0.0;

    for (tries = 0; tries < 8u; tries++) {
        uint32_t s1 = __atomic_load_n(&asio_q_stats.seq, __ATOMIC_ACQUIRE);
        if (s1 & 1u) continue;
        memcpy(&snap, &asio_q_stats, sizeof snap);
        __atomic_thread_fence(__ATOMIC_ACQUIRE);
        if (__atomic_load_n(&asio_q_stats.seq, __ATOMIC_RELAXED) == s1) {
            got = 1;
            break;
        }
    }
    if (!got) return asio_stats_out;
    if (snap.quanta > 0u) avg = snap.sum_pct / (double)snap.quanta;
    if (snap.ring_fill > 0u) {
        uint32_t n = snap.ring_fill > ASIO_Q_RING ? ASIO_Q_RING : snap.ring_fill;
        uint32_t idx;

        memcpy(sorted, snap.ring_pct, n * sizeof(float));
        qsort(sorted, n, sizeof(float), cmp_float_asc);
        idx = (uint32_t)((n * 95u) / 100u);
        if (idx >= n) idx = n - 1u;
        p95 = (double)sorted[idx];
    }
    asio_stats_out[0] = (double)snap.quanta;
    asio_stats_out[1] = avg;
    asio_stats_out[2] = p95;
    asio_stats_out[3] = snap.max_pct;
    asio_stats_out[4] = (double)snap.over50;
    asio_stats_out[5] = (double)snap.over80;
    asio_stats_out[6] = (double)snap.over100;
    asio_stats_out[7] = snap.last_quantum_ms;
    return asio_stats_out;
}

static void vt_init(void)
{
    unsigned i;

    if (vt_ready) return;
    for (i = 0; i < M_COUNT; i++)
        vt_asio[i] = SS_ASIO_SLOT_BASE + SS_ASIO_SLOT_STEP * (uint64_t)i;
    vt_ready = 1;
}

static int guid_eq(uint64_t addr, const uint8_t want[16])
{
    uint8_t b[16];
    unsigned i;

    if (addr == 0) return 0;
    for (i = 0; i < 16; i++) b[i] = (uint8_t)ss_ld(addr + i, 1);
    return memcmp(b, want, 16) == 0;
}

static void store_cstr(uint64_t dst, const char *s, size_t max_bytes)
{
    size_t i, n;

    if (dst == 0 || max_bytes == 0) return;
    n = strlen(s);
    if (n >= max_bytes) n = max_bytes - 1u;
    for (i = 0; i < n; i++) ss_st(dst + i, 1, (uint8_t)s[i]);
    ss_st(dst + n, 1, 0);
}

/* Verified at 0xc53c40 (ASIO64toInt64): big-endian hi/lo uint32 pair. */
static void store_asio64(uint64_t dst, uint64_t v)
{
    ss_st(dst, 4, (uint32_t)(v >> 32));
    ss_st(dst + 4u, 4, (uint32_t)(v & 0xFFFFFFFFu));
}

static void store_double(uint64_t dst, double v)
{
    uint64_t bits = 0;

    memcpy(&bits, &v, 8);
    ss_st(dst, 8, bits);
}

static double read_xmm1_double(void)
{
    const uint8_t *x = (const uint8_t *)ss_xmm_state_ptr();
    double v = 0.0;

    if (x) memcpy(&v, x + 16, 8);
    return v;
}

static uint64_t asio_now_ns(void)
{
    /* The guest converts systemTime to milliseconds (0xc56ae0), or calls timeGetTime
     * if time info is absent. Use the guest clock in both cases: performance.now()
     * is relative to each worker's creation, not to the Windows/input clock. */
    return ss_sys_clock_sample_ticks() * UINT64_C(100);
}

static uint32_t asio_target_lead(const asio_drv *d)
{
    uint32_t bs = d && d->buf_size ? d->buf_size : ASIO_PREF_BUF;
    uint32_t rate = d && d->sample_rate > 0.0 ? (uint32_t)d->sample_rate : 44100u;
    uint32_t want = (uint32_t)(((uint64_t)rate * ASIO_LEAD_TARGET_MS) / 1000u);
    /* One lead for every thread path, so the output latency GetLatencies reports before Start is the one the playing thread keeps,
     * whichever thread Start makes. The lead is the larger of the two paths' needs: ASIO_LEAD_TARGET_MS of blocks on the cooperative
     * thread, and 6 blocks of 512 or 3 of 1024 on an OS Web Worker (absorbs multi-track DSP / JIT / GC spikes). The OS floor applies on
     * both paths: 2048-frame blocks get 3 blocks (6144 frames) everywhere, 2048 frames (46 ms) more than the cooperative path alone needs.
     * On an OS Web Worker the shared lead is the latency cost of that single value: 512-frame blocks get 3584 frames (81 ms at 44.1 kHz)
     * and 128-frame blocks 3328 frames (75 ms). That latency is accepted for P3 (Song Mode without dropouts), the top priority in AGENTS.md. */
    uint32_t coop_blocks = (want + bs - 1u) / bs;
    uint32_t os_blocks = (bs >= 1024u) ? 3u : 6u;
    uint32_t blocks = coop_blocks > os_blocks ? coop_blocks : os_blocks;
    uint32_t lead;

    lead = blocks * bs;
    if (lead > SS_AUDIO_RING_FRAMES / 2u) lead = (SS_AUDIO_RING_FRAMES / 2u / bs) * bs;
    if (lead < bs * 2u) lead = bs * 2u;
    return lead;
}

/* ---- Host-side Win32 event/handle helpers preserving guest registers ---- */
static uint64_t host_create_event(int manual)
{
    uint64_t r0, r1, r2, r8, r9, h;

    if (!ss_imp_CreateEventW) return 0;
    r0 = R[0]; r1 = R[1]; r2 = R[2]; r8 = R[8]; r9 = R[9];
    R[1] = 0;
    R[2] = manual ? 1u : 0u;
    R[8] = 0;
    R[9] = 0;
    ss_imp_CreateEventW();
    h = R[0];
    R[0] = r0; R[1] = r1; R[2] = r2; R[8] = r8; R[9] = r9;
    return h;
}

static void host_reset_event(uint64_t h)
{
    uint64_t r0, r1;

    if (!h || !ss_imp_ResetEvent) return;
    r0 = R[0]; r1 = R[1];
    R[1] = h;
    ss_imp_ResetEvent();
    R[0] = r0; R[1] = r1;
}

static void host_close_handle(uint64_t h)
{
    uint64_t r0, r1;

    if (!h || !ss_imp_CloseHandle) return;
    r0 = R[0]; r1 = R[1];
    R[1] = h;
    ss_imp_CloseHandle();
    R[0] = r0; R[1] = r1;
}

/* ---- Planar float32 publish into both C audio ring and external SAB transport ---- */
static void asio_publish_block(asio_drv *d, const float *outL, const float *outR, uint32_t bs, uint32_t lead)
{
    ss_audio_ring_t *r = ss_audio_ring_get();
    float *ring_data = ss_audio_ring_data();
    uint64_t first = r->write_frames;
    uint32_t cap = r->capacity;
    uint32_t i;
    ss_audio_block *b;

    /* Copy into internal C ring only without an external consumer (native harnesses / ring inspectors). */
    if (!ss_audio_external()) {
        for (i = 0; i < bs; i++) {
            uint32_t pos = (uint32_t)((first + i) % cap);
            ring_data[(size_t)pos * 2u] = outL[i];
            ring_data[(size_t)pos * 2u + 1u] = outR[i];
        }
    }
    b = &r->blocks[r->blocks_total % SS_AUDIO_BLOCK_LOG];
    b->first_frame = first;
    b->frames = bs;
    b->virt_ticks = ss_sys_clock_ticks();
    b->consumed = r->external_consumer ? r->read_frames : ss_audio_consumed();
    r->blocks_total++;
    r->lead_frames = lead;
    r->write_frames = first + bs;
    if (ss_audio_external()) {
        ss_tp_publish_planar(outL, outR, bs, (double)first, (uint32_t)d->sample_rate);
    }
    __atomic_fetch_add(&d->sample_pos, (uint64_t)bs, __ATOMIC_RELEASE);
    __atomic_fetch_add(&d->unlock_gen, UINT64_C(1), __ATOMIC_RELEASE);
    ss_audio_unlock_note((double)first, bs);
}

/* ---- Dedicated TIME_CRITICAL audio thread driving ASIO callbacks (OS Web Worker pthread on browser wasm, cooperative fallback on native) ---- */
static void asio_thread_body(uint64_t arg)
{
    asio_drv *d = (asio_drv *)(uintptr_t)arg;
    uint64_t my_gen = __atomic_load_n(&d->gen, __ATOMIC_ACQUIRE);
    int is_os = ss_is_os_worker;
    int started_playing = !is_os;

    d->thr_idx = ss_thread_current ? ss_thread_current() : 0u;
    if (ss_thread_pstate_of) {
        int ok = 0;
        ss_thread_pstate *ps = ss_thread_pstate_of(ASIO_PSEUDO_CUR_THREAD, &ok);
        if (ok && ps) {
            ps->prio = ASIO_TIME_CRITICAL;
            if (ss_thread_note_priority) ss_thread_note_priority(ASIO_PSEUDO_CUR_THREAD, ASIO_TIME_CRITICAL);
        }
    }

    while (__atomic_load_n(&d->running, __ATOMIC_ACQUIRE) && __atomic_load_n(&d->gen, __ATOMIC_ACQUIRE) == my_gen) {
        ss_audio_ring_t *r = ss_audio_ring_get();
        uint32_t bs = d->buf_size;
        uint32_t lead = asio_target_lead(d);
        uint32_t rate = d->sample_rate > 0.0 ? (uint32_t)d->sample_rate : 44100u;
        uint32_t burst = 0;
        uint64_t c;

        ss_audio_ring_sync_consumer();
        c = r->read_frames;
        if (r->write_frames < c) r->write_frames = c;

        while (__atomic_load_n(&d->running, __ATOMIC_ACQUIRE) && __atomic_load_n(&d->gen, __ATOMIC_ACQUIRE) == my_gen &&
               (r->write_frames - c) < lead && burst < 8u) {
            uint32_t idx = d->buf_index;
            float *inL = d->in_active[0] ? d->in_buf[0][idx] : NULL;
            float *inR = d->in_active[1] ? d->in_buf[1][idx] : NULL;
            float *outL = d->out_active[0] ? d->out_buf[0][idx] : NULL;
            float *outR = d->out_active[1] ? d->out_buf[1][idx] : NULL;

            if (inL || inR) ss_tp_capture_planar(inL, inR, bs);
            if (outL) memset(outL, 0, (size_t)bs * sizeof(float));
            if (outR) memset(outR, 0, (size_t)bs * sizeof(float));

            if (ss_call_guest) {
                int called = 0;
                double q_t0 = 0.0;
                if (ss_audio_external()) q_t0 = ss_tp_now();
                if (d->use_time_info && d->cb_buffer_switch_time_info && d->time_buf) {
                    uint64_t tva = (uint64_t)(uintptr_t)d->time_buf;
                    memset(d->time_buf, 0, 128u);
                    store_double(tva + 0x10u, 1.0);
                    store_asio64(tva + 0x18u, asio_now_ns());
                    store_asio64(tva + 0x20u, __atomic_load_n(&d->sample_pos, __ATOMIC_ACQUIRE));
                    store_double(tva + 0x28u, d->sample_rate);
                    ss_st(tva + 0x30u, 4, ASIO_TIME_SYS_VALID | ASIO_TIME_POS_VALID | ASIO_TIME_RATE_VALID | ASIO_TIME_SPEED_VALID);
                    ss_call_guest(d->cb_buffer_switch_time_info, tva, (uint64_t)idx, 1u, 0u);
                    called = 1;
                } else if (d->cb_buffer_switch) {
                    ss_call_guest(d->cb_buffer_switch, (uint64_t)idx, 1u, 0u, 0u);
                    called = 1;
                }
                if (called && ss_audio_external() && rate > 0u && bs > 0u) {
                    double render_ms = ss_tp_now() - q_t0;
                    double quantum_ms = (double)bs * 1000.0 / (double)rate;
                    if (render_ms < 0.0) render_ms = 0.0;
                    if (quantum_ms > 0.0) asio_q_record(render_ms, quantum_ms);
                }
            }

            if (!__atomic_load_n(&d->running, __ATOMIC_ACQUIRE) || __atomic_load_n(&d->gen, __ATOMIC_ACQUIRE) != my_gen) break;
            if (!outL) outL = d->silence_buf;
            if (!outR) outR = outL;
            asio_publish_block(d, outL, outR, bs, lead);
            d->buf_index = idx ^ 1u;
            burst++;

            ss_audio_ring_sync_consumer();
            c = r->read_frames;
            if (r->write_frames < c) r->write_frames = c;
        }

        if (!__atomic_load_n(&d->running, __ATOMIC_ACQUIRE) || __atomic_load_n(&d->gen, __ATOMIC_ACQUIRE) != my_gen) break;
        if (!started_playing && r->write_frames > c) {
            started_playing = 1;
            ss_audio_ring_set_state(SS_AUDIO_PLAYING);
        }

        {
            uint64_t fill = r->write_frames > c ? r->write_frames - c : 0u;
            uint64_t rem = fill > (lead - bs) ? fill - (lead - bs) : bs;
            uint32_t wait_ms = (uint32_t)((rem * 1000u + (uint64_t)rate - 1u) / (uint64_t)rate);
            uint64_t hs[2];
            uint32_t wr;

            if (wait_ms < 2u) wait_ms = 2u;
            if (wait_ms > 20u) wait_ms = 20u;
            if (is_os && ss_audio_external()) {
                ss_tp_asio_wait(lead, wait_ms);
                continue;
            }
            hs[0] = d->stop_ev;
            hs[1] = d->wake_ev;
            d->waiting = 1;
            if (ss_thread_wait_objects && d->stop_ev && d->wake_ev) {
                wr = ss_thread_wait_objects("ASIO", 2u, hs, 0, wait_ms, 0, 0);
            } else if (ss_thread_sleep) {
                ss_thread_sleep("ASIO", wait_ms);
                wr = SS_WAIT_TIMEOUT;
            } else {
                d->waiting = 0;
                break;
            }
            d->waiting = 0;
            if (wr == SS_WAIT_OBJECT_0) break;
        }
    }
    if (is_os && ss_audio_external()) ss_tp_asio_wake(0u);
}

/* ---- Internal lifecycle helpers ---- */
static void asio_stop_internal(asio_drv *d)
{
    uint64_t th;

    if (!d || !__atomic_load_n(&d->running, __ATOMIC_ACQUIRE)) return;
    if (__atomic_load_n(&active_drv, __ATOMIC_ACQUIRE) == d) {
        ss_audio_ring_set_state(SS_AUDIO_OPEN);
    }
    __atomic_store_n(&d->running, 0, __ATOMIC_RELEASE);
    __atomic_fetch_add(&d->gen, UINT64_C(1), __ATOMIC_RELEASE);
    if (__atomic_load_n(&d->os_worker, __ATOMIC_ACQUIRE) && ss_audio_external()) {
        ss_tp_asio_wake(0u);
    }
    if (d->stop_ev && ss_event_host_set) {
        ss_event_host_set(d->stop_ev);
        if (ss_thread_wake_event) ss_thread_wake_event(d->stop_ev);
    }
    th = d->thr_handle;
    d->thr_handle = 0;
    if (th && ss_thread_wait_objects) {
        unsigned cur_idx = ss_thread_current ? ss_thread_current() : 0u;
        if (cur_idx != d->thr_idx) {
            ss_thread_wait_objects("IASIO::stop", 1u, &th, 0, 5000u, 0, 0);
        }
        host_close_handle(th);
    }
    __atomic_store_n(&d->os_worker, 0, __ATOMIC_RELEASE);
    if (__atomic_load_n(&active_drv, __ATOMIC_ACQUIRE) == d) {
        __atomic_store_n(&active_drv, NULL, __ATOMIC_RELEASE);
    }
}

static void asio_dispose_internal(asio_drv *d)
{
    uint32_t i;

    if (!d) return;
    if (d->running) asio_stop_internal(d);
    for (i = 0; i < d->n_allocs; i++) {
        free(d->allocs[i]);
        d->allocs[i] = NULL;
    }
    d->n_allocs = 0;
    memset(d->in_active, 0, sizeof d->in_active);
    memset(d->out_active, 0, sizeof d->out_active);
    memset(d->in_buf, 0, sizeof d->in_buf);
    memset(d->out_buf, 0, sizeof d->out_buf);
    free(d->time_buf);
    d->time_buf = NULL;
    free(d->silence_buf);
    d->silence_buf = NULL;
    d->cb_buffer_switch = 0;
    d->cb_sample_rate_changed = 0;
    d->cb_asio_message = 0;
    d->cb_buffer_switch_time_info = 0;
    d->use_time_info = 0;
    d->bufs_created = 0;
}

static asio_drv *this_drv(void)
{
    if (R[1] == 0) ss_stop("IASIO", "this pointer is NULL");
    return (asio_drv *)(uintptr_t)ss_addr(R[1], sizeof(asio_drv), 0);
}

/* ---- IASIO method implementations ---- */
static void m_qi(void)
{
    asio_drv *d = this_drv();
    uint64_t riid = R[2], ppv = R[8];

    if (ppv == 0) { R[0] = HR_E_POINTER; return; }
    ss_st(ppv, 8, 0);
    if (guid_eq(riid, IID_IUNKNOWN) || guid_eq(riid, CLSID_SIGNATURE_STUDIO_ASIO)) {
        d->refs++;
        ss_st(ppv, 8, (uint64_t)(uintptr_t)d);
        R[0] = HR_S_OK;
        return;
    }
    R[0] = HR_E_NOINTERFACE;
}

static void m_addref(void)
{
    asio_drv *d = this_drv();

    d->refs++;
    R[0] = d->refs;
}

static void m_release(void)
{
    asio_drv *d = this_drv();
    uint32_t left;

    if (d->refs > 0) d->refs--;
    left = d->refs;
    if (left == 0) {
        asio_dispose_internal(d);
        if (d->inited) {
            d->inited = 0;
            __atomic_fetch_sub(&asio_inited_count, 1, __ATOMIC_RELEASE);
        }
        host_close_handle(d->stop_ev);
        host_close_handle(d->wake_ev);
        d->stop_ev = 0;
        d->wake_ev = 0;
        free(d);
    }
    R[0] = left;
}

static void m_init(void)
{
    asio_drv *d = this_drv();

    d->sys_hwnd = R[2];
    if (!d->inited) {
        d->inited = 1;
        __atomic_fetch_add(&asio_inited_count, 1, __ATOMIC_RELEASE);
    }
    ss_audio_ring_open((uint32_t)d->sample_rate);
    R[0] = 1; /* ASIOTrue */
}

static void m_get_driver_name(void)
{
    (void)this_drv();
    store_cstr(R[2], SS_ASIO_DRV_NAME, 32u);
    R[0] = 0;
}

static void m_get_driver_version(void)
{
    (void)this_drv();
    R[0] = 1;
}

static void m_get_error_message(void)
{
    (void)this_drv();
    store_cstr(R[2], "", 124u);
    R[0] = 0;
}

static void m_start(void)
{
    asio_drv *d = this_drv();
    ss_audio_ring_t *r;
    uint64_t h;
    int is_os = 0;

    if (!d->bufs_created) { R[0] = (uint32_t)ASE_InvalidMode; return; }
    if (__atomic_load_n(&d->running, __ATOMIC_ACQUIRE)) { R[0] = ASE_OK; return; }

    if (!d->stop_ev) d->stop_ev = host_create_event(1);
    if (!d->wake_ev) d->wake_ev = host_create_event(0);
    host_reset_event(d->stop_ev);
    host_reset_event(d->wake_ev);

    ss_audio_ring_open((uint32_t)d->sample_rate);
    ss_audio_clock_start();
    ss_audio_ring_sync_consumer();
    r = ss_audio_ring_get();
    /* Both thread paths write from the play cursor: a Stop can leave the write cursor ahead of it, and a path that kept that position
     * would put its first block behind the output latency GetLatencies reports. */
    r->write_frames = r->read_frames;
    __atomic_store_n(&d->os_worker, 0, __ATOMIC_RELEASE);
    r->lead_frames = asio_target_lead(d);

    d->waiting = 0;
    d->buf_index = 0;
    __atomic_store_n(&d->sample_pos, UINT64_C(0), __ATOMIC_RELEASE);
    __atomic_fetch_add(&d->gen, UINT64_C(1), __ATOMIC_RELEASE);
    __atomic_store_n(&d->running, 1, __ATOMIC_RELEASE);
    __atomic_store_n(&active_drv, d, __ATOMIC_RELEASE);

    if (!ss_thread_spawn && !ss_thread_spawn_os) {
        __atomic_store_n(&d->running, 0, __ATOMIC_RELEASE);
        __atomic_store_n(&active_drv, NULL, __ATOMIC_RELEASE);
        ss_audio_ring_set_state(SS_AUDIO_OPEN);
        R[0] = (uint32_t)ASE_HWMalfunction;
        return;
    }
    if (ss_thread_spawn_os) {
        h = ss_thread_spawn_os(asio_thread_body, (uint64_t)(uintptr_t)d, &is_os);
    } else {
        h = ss_thread_spawn(asio_thread_body, (uint64_t)(uintptr_t)d);
    }
    if (h == 0) {
        __atomic_store_n(&d->running, 0, __ATOMIC_RELEASE);
        __atomic_store_n(&active_drv, NULL, __ATOMIC_RELEASE);
        ss_audio_ring_set_state(SS_AUDIO_OPEN);
        R[0] = (uint32_t)ASE_HWMalfunction;
        return;
    }
    __atomic_store_n(&d->os_worker, is_os, __ATOMIC_RELEASE);
    if (!is_os) {
        ss_audio_ring_set_state(SS_AUDIO_PLAYING);
    }
    d->thr_handle = h;
    if (ss_thread_pstate_of) {
        int ok = 0;
        ss_thread_pstate *ps = ss_thread_pstate_of(h, &ok);
        if (ok && ps) {
            ps->prio = ASIO_TIME_CRITICAL;
            if (ss_thread_note_priority) ss_thread_note_priority(h, ASIO_TIME_CRITICAL);
        }
    }
    R[0] = ASE_OK;
}

static void m_stop(void)
{
    asio_drv *d = this_drv();

    asio_stop_internal(d);
    R[0] = ASE_OK;
}

static void m_get_channels(void)
{
    (void)this_drv();
    if (R[2]) ss_st(R[2], 4, ASIO_NUM_IN);
    if (R[8]) ss_st(R[8], 4, ASIO_NUM_OUT);
    R[0] = ASE_OK;
}

/* The output latency the host compensates with (PDC). A block written at a callback is audible after lead - bs frames: the write cursor holds
 * `lead` frames ahead of the play cursor and the block is the last bs of them (asio_thread_body). The input latency stays bs (one captured
 * block), so the round trip the host sees is bs + (lead - bs) = lead. That input side is a stated condition, not one the driver enforces: the
 * capture (ss_js_capture_planar in app/src/engine/wasm-runtime.ts) reads the oldest unread frames, so when the input backlog grows the input
 * latency exceeds bs and the real round trip exceeds lead. */
static uint32_t asio_output_latency(const asio_drv *d)
{
    uint32_t bs = d->buf_size ? d->buf_size : ASIO_PREF_BUF;

    return asio_target_lead(d) - bs;
}

static void m_get_latencies(void)
{
    asio_drv *d = this_drv();
    uint32_t bs = d->buf_size ? d->buf_size : ASIO_PREF_BUF;

    if (R[2]) ss_st(R[2], 4, bs);
    if (R[8]) ss_st(R[8], 4, asio_output_latency(d));
    R[0] = ASE_OK;
}

static void m_get_buffer_size(void)
{
    uint64_t p_min = R[2], p_max = R[8], p_pref = R[9], p_gran = ss_arg(5);

    (void)this_drv();
    if (p_min) ss_st(p_min, 4, ASIO_MIN_BUF);
    if (p_max) ss_st(p_max, 4, ASIO_MAX_BUF);
    if (p_pref) ss_st(p_pref, 4, ASIO_PREF_BUF);
    if (p_gran) ss_st(p_gran, 4, ASIO_GRAN_BUF);
    R[0] = ASE_OK;
}

static void m_can_sample_rate(void)
{
    double sr = read_xmm1_double();

    (void)this_drv();
    R[0] = (sr == 44100.0) ? (uint32_t)ASE_OK : (uint32_t)ASE_NotPresent;
}

static void m_get_sample_rate(void)
{
    asio_drv *d = this_drv();

    if (R[2] == 0) { R[0] = (uint32_t)ASE_InvalidParameter; return; }
    store_double(R[2], d->sample_rate);
    R[0] = ASE_OK;
}

static void m_set_sample_rate(void)
{
    asio_drv *d = this_drv();
    double sr = read_xmm1_double();

    if (sr == 0.0) sr = 44100.0;
    if (sr != 44100.0) { R[0] = (uint32_t)ASE_NotPresent; return; }
    d->sample_rate = sr;
    ss_audio_ring_open((uint32_t)sr);
    R[0] = ASE_OK;
}

static void m_get_clock_sources(void)
{
    uint64_t clocks = R[2], p_num = R[8];
    int32_t cap;

    (void)this_drv();
    if (clocks == 0 || p_num == 0) { R[0] = (uint32_t)ASE_InvalidParameter; return; }
    cap = (int32_t)ss_ld(p_num, 4);
    if (cap >= 1) {
        ss_st(clocks + 0u, 4, 0u);
        ss_st(clocks + 4u, 4, 0xFFFFFFFFu);
        ss_st(clocks + 8u, 4, 0xFFFFFFFFu);
        ss_st(clocks + 12u, 4, 1u);
        store_cstr(clocks + 16u, "WebAudio Clock", 32u);
        ss_st(p_num, 4, 1u);
    } else {
        ss_st(p_num, 4, 0u);
    }
    R[0] = ASE_OK;
}

static void m_set_clock_source(void)
{
    int32_t ref = (int32_t)R[2];

    (void)this_drv();
    R[0] = (ref == 0) ? (uint32_t)ASE_OK : (uint32_t)ASE_InvalidParameter;
}

static void m_get_sample_position(void)
{
    asio_drv *d = this_drv();

    if (R[2]) store_asio64(R[2], __atomic_load_n(&d->sample_pos, __ATOMIC_ACQUIRE));
    if (R[8]) store_asio64(R[8], asio_now_ns());
    R[0] = ASE_OK;
}

static void m_get_channel_info(void)
{
    asio_drv *d = this_drv();
    uint64_t info = R[2];
    int32_t ch, is_in;
    char nm[32];

    if (info == 0) { R[0] = (uint32_t)ASE_InvalidParameter; return; }
    ch = (int32_t)ss_ld(info + 0u, 4);
    is_in = (int32_t)ss_ld(info + 4u, 4);
    if (is_in) {
        if (ch < 0 || (uint32_t)ch >= ASIO_NUM_IN) { R[0] = (uint32_t)ASE_InvalidParameter; return; }
        ss_st(info + 8u, 4, (uint32_t)(d->in_active[ch] ? 1 : 0));
        snprintf(nm, sizeof nm, "In %d", ch + 1);
    } else {
        if (ch < 0 || (uint32_t)ch >= ASIO_NUM_OUT) { R[0] = (uint32_t)ASE_InvalidParameter; return; }
        ss_st(info + 8u, 4, (uint32_t)(d->out_active[ch] ? 1 : 0));
        snprintf(nm, sizeof nm, "Out %d", ch + 1);
    }
    ss_st(info + 12u, 4, 0u);
    ss_st(info + 16u, 4, ASIOST_FLOAT32LSB);
    store_cstr(info + 20u, nm, 32u);
    R[0] = ASE_OK;
}

static void m_create_buffers(void)
{
    asio_drv *d = this_drv();
    uint64_t infos = R[2];
    int32_t num_ch = (int32_t)R[8];
    int32_t buf_sz = (int32_t)R[9];
    uint64_t cbs = ss_arg(5);
    int32_t i;

    if (infos == 0 || cbs == 0 || num_ch <= 0 || (uint32_t)num_ch > ASIO_MAX_CH_ALLOCS || buf_sz < 64 || buf_sz > 8192) {
        R[0] = (uint32_t)ASE_InvalidParameter;
        return;
    }
    if (d->bufs_created || d->running) asio_dispose_internal(d);

    d->cb_buffer_switch = ss_ld(cbs + 0u, 8);
    d->cb_sample_rate_changed = ss_ld(cbs + 8u, 8);
    d->cb_asio_message = ss_ld(cbs + 16u, 8);
    d->cb_buffer_switch_time_info = ss_ld(cbs + 24u, 8);

    d->time_buf = calloc(1, 128u);
    d->silence_buf = calloc((size_t)buf_sz, sizeof(float));
    if (!d->time_buf || !d->silence_buf) {
        asio_dispose_internal(d);
        R[0] = (uint32_t)ASE_NoMemory;
        return;
    }

    for (i = 0; i < num_ch; i++) {
        uint64_t ent = infos + (uint64_t)i * 24u;
        int32_t is_in = (int32_t)ss_ld(ent + 0u, 4);
        int32_t ch = (int32_t)ss_ld(ent + 4u, 4);
        float *b0 = calloc((size_t)buf_sz, sizeof(float));
        float *b1 = calloc((size_t)buf_sz, sizeof(float));

        if (!b0 || !b1) {
            free(b0);
            free(b1);
            asio_dispose_internal(d);
            R[0] = (uint32_t)ASE_NoMemory;
            return;
        }
        d->allocs[d->n_allocs++] = b0;
        d->allocs[d->n_allocs++] = b1;
        ss_st(ent + 8u, 8, (uint64_t)(uintptr_t)b0);
        ss_st(ent + 16u, 8, (uint64_t)(uintptr_t)b1);
        if (is_in && ch >= 0 && (uint32_t)ch < ASIO_NUM_IN) {
            d->in_active[ch] = 1;
            d->in_buf[ch][0] = b0;
            d->in_buf[ch][1] = b1;
        } else if (!is_in && ch >= 0 && (uint32_t)ch < ASIO_NUM_OUT) {
            d->out_active[ch] = 1;
            d->out_buf[ch][0] = b0;
            d->out_buf[ch][1] = b1;
        }
    }

    d->buf_size = (uint32_t)buf_sz;
    d->bufs_created = 1;
    d->use_time_info = d->cb_buffer_switch_time_info != 0;
    if (d->cb_asio_message && ss_call_guest) {
        uint64_t sup = ss_call_guest(d->cb_asio_message, ASIO_SEL_SUPPORTED, ASIO_SUPPORTS_TIMEINFO, 0, 0);
        d->use_time_info = ((int32_t)sup != 0 && d->cb_buffer_switch_time_info != 0);
    }
    ss_audio_ring_open((uint32_t)d->sample_rate);
    R[0] = ASE_OK;
}

static void m_dispose_buffers(void)
{
    asio_drv *d = this_drv();

    asio_dispose_internal(d);
    R[0] = ASE_OK;
}

static void m_control_panel(void)
{
    (void)this_drv();
    R[0] = ASE_OK;
}

static void m_future(void)
{
    (void)this_drv();
    R[0] = (uint32_t)ASE_NotPresent;
}

static void m_output_ready(void)
{
    asio_drv *d = this_drv();

    d->output_ready_cnt++;
    R[0] = ASE_OK;
}

static void dispatch_slot(unsigned id)
{
    switch (id) {
    case M_QI: m_qi(); break;
    case M_ADDREF: m_addref(); break;
    case M_RELEASE: m_release(); break;
    case M_INIT: m_init(); break;
    case M_GET_DRIVER_NAME: m_get_driver_name(); break;
    case M_GET_DRIVER_VERSION: m_get_driver_version(); break;
    case M_GET_ERROR_MESSAGE: m_get_error_message(); break;
    case M_START: m_start(); break;
    case M_STOP: m_stop(); break;
    case M_GET_CHANNELS: m_get_channels(); break;
    case M_GET_LATENCIES: m_get_latencies(); break;
    case M_GET_BUFFER_SIZE: m_get_buffer_size(); break;
    case M_CAN_SAMPLE_RATE: m_can_sample_rate(); break;
    case M_GET_SAMPLE_RATE: m_get_sample_rate(); break;
    case M_SET_SAMPLE_RATE: m_set_sample_rate(); break;
    case M_GET_CLOCK_SOURCES: m_get_clock_sources(); break;
    case M_SET_CLOCK_SOURCE: m_set_clock_source(); break;
    case M_GET_SAMPLE_POSITION: m_get_sample_position(); break;
    case M_GET_CHANNEL_INFO: m_get_channel_info(); break;
    case M_CREATE_BUFFERS: m_create_buffers(); break;
    case M_DISPOSE_BUFFERS: m_dispose_buffers(); break;
    case M_CONTROL_PANEL: m_control_panel(); break;
    case M_FUTURE: m_future(); break;
    case M_OUTPUT_READY: m_output_ready(); break;
    default: ss_stop("IASIO", "unrecognized vtable slot");
    }
}

/* ---- Public runtime hooks ---- */
int ss_asio_cocreate(uint64_t rclsid, uint64_t outer, uint32_t clsctx, uint64_t riid, uint64_t ppv, uint32_t *hr)
{
    asio_drv *d;

    (void)clsctx;
    if (!guid_eq(rclsid, CLSID_SIGNATURE_STUDIO_ASIO)) return 0;
    if (outer != 0) {
        *hr = HR_CLASS_E_NOAGG;
        return 1;
    }
    if (!guid_eq(riid, IID_IUNKNOWN) && !guid_eq(riid, CLSID_SIGNATURE_STUDIO_ASIO)) {
        *hr = HR_E_NOINTERFACE;
        return 1;
    }
    d = calloc(1, sizeof *d);
    if (!d) {
        *hr = HR_E_OUTOFMEMORY;
        return 1;
    }
    vt_init();
    d->vtbl = (uint64_t)(uintptr_t)vt_asio;
    d->refs = 1;
    d->sample_rate = 44100.0;
    d->buf_size = ASIO_PREF_BUF;
    ss_st(ppv, 8, (uint64_t)(uintptr_t)d);
    *hr = HR_S_OK;
    return 1;
}

int ss_asio_try_slot(uint64_t va)
{
    if (va < SS_ASIO_SLOT_BASE ||
        va >= SS_ASIO_SLOT_BASE + SS_ASIO_SLOT_STEP * (uint64_t)M_COUNT ||
        ((va - SS_ASIO_SLOT_BASE) % SS_ASIO_SLOT_STEP) != 0) {
        return 0;
    }
    dispatch_slot((unsigned)((va - SS_ASIO_SLOT_BASE) / SS_ASIO_SLOT_STEP));
    return 1;
}

int ss_asio_has_driver(void)
{
    return __atomic_load_n(&active_drv, __ATOMIC_ACQUIRE) != NULL ||
           __atomic_load_n(&asio_inited_count, __ATOMIC_ACQUIRE) > 0;
}

int ss_asio_active(void)
{
    asio_drv *d = __atomic_load_n(&active_drv, __ATOMIC_ACQUIRE);

    return d != NULL && __atomic_load_n(&d->running, __ATOMIC_ACQUIRE);
}

void ss_asio_poll(void)
{
    asio_drv *d = __atomic_load_n(&active_drv, __ATOMIC_ACQUIRE);
    ss_audio_ring_t *r;
    uint64_t c;
    uint32_t lead;

    if (!d || !__atomic_load_n(&d->running, __ATOMIC_ACQUIRE) || __atomic_load_n(&d->os_worker, __ATOMIC_ACQUIRE) || !d->waiting) return;
    ss_audio_ring_sync_consumer();
    r = ss_audio_ring_get();
    c = r->read_frames;
    lead = asio_target_lead(d);
    if (d->wake_ev && ss_event_host_set && r->write_frames < c + lead) {
        ss_event_host_set(d->wake_ev);
    }
}

int ss_asio_next_tick(uint64_t *out)
{
    asio_drv *d = __atomic_load_n(&active_drv, __ATOMIC_ACQUIRE);
    ss_audio_ring_t *r;
    uint64_t c, due, t;
    uint32_t lead, bs;

    if (!d || !__atomic_load_n(&d->running, __ATOMIC_ACQUIRE) || __atomic_load_n(&d->os_worker, __ATOMIC_ACQUIRE)) return 0;
    r = ss_audio_ring_get();
    c = ss_audio_consumed();
    bs = d->buf_size ? d->buf_size : ASIO_PREF_BUF;
    lead = asio_target_lead(d);
    due = (r->write_frames > (uint64_t)(lead - bs)) ? (r->write_frames - (uint64_t)(lead - bs)) : c;
    t = ss_audio_tick_of_frame(due);
    if (t == 0) return 0;
    *out = t;
    return 1;
}

double ss_asio_slack_ms(void)
{
    asio_drv *d = __atomic_load_n(&active_drv, __ATOMIC_ACQUIRE);
    ss_audio_ring_t *r;
    uint64_t c;

    if (!d || !__atomic_load_n(&d->running, __ATOMIC_ACQUIRE) || __atomic_load_n(&d->os_worker, __ATOMIC_ACQUIRE)) return 1e9;
    if (!ss_audio_external()) return 0.0;
    r = ss_audio_ring_get();
    c = ss_audio_consumed();
    if (r->write_frames <= c || d->sample_rate <= 0.0) return 0.0;
    return (double)(r->write_frames - c) * 1000.0 / d->sample_rate;
}

uint64_t ss_asio_unlock_gen(void)
{
    asio_drv *d = __atomic_load_n(&active_drv, __ATOMIC_ACQUIRE);

    return d ? __atomic_load_n(&d->unlock_gen, __ATOMIC_ACQUIRE) : 0u;
}

/* ---- Pre-guest environment seeding (VFS stub DLL + HKLM/HKCR/HKCU registry entries) ---- */
static uint64_t seed_callv(void (*fn)(void), const uint64_t *a)
{
    static uint64_t stk[32];
    int i;

    memset(stk, 0, sizeof stk);
    stk[0] = UINT64_C(0xdead5eed);
    R[1] = a[0];
    R[2] = a[1];
    R[8] = a[2];
    R[9] = a[3];
    for (i = 4; i < 12; i++) stk[i + 1] = a[i];
    R[4] = (uint64_t)(uintptr_t)stk;
    R[0] = 0;
    fn();
    return R[0];
}

static void seed_reg_sz(uint64_t root, const char *subkey, const char *name, const char *val)
{
    uint16_t wsub[256], wnm[128], wval[256];
    uint64_t h = 0;
    size_t i, sl = strlen(subkey), nl = strlen(name), vl = strlen(val);

    if (!ss_imp_RegCreateKeyExW || !ss_imp_RegSetValueExW || !ss_imp_RegCloseKey) return;
    if (sl >= 255 || nl >= 127 || vl >= 255) return;
    for (i = 0; i <= sl; i++) wsub[i] = (uint16_t)(unsigned char)subkey[i];
    for (i = 0; i <= nl; i++) wnm[i] = (uint16_t)(unsigned char)name[i];
    for (i = 0; i <= vl; i++) wval[i] = (uint16_t)(unsigned char)val[i];

    {
        uint64_t ca[12] = { root, (uint64_t)(uintptr_t)wsub, 0, 0, 0, 0x20006u, 0, (uint64_t)(uintptr_t)&h, 0, 0, 0, 0 };
        if ((uint32_t)seed_callv(ss_imp_RegCreateKeyExW, ca) != 0) return;
    }
    {
        uint64_t sa[12] = { h, (uint64_t)(uintptr_t)wnm, 0, SS_REG_SZ, (uint64_t)(uintptr_t)wval, (uint64_t)(2u * (vl + 1u)), 0, 0, 0, 0, 0, 0 };
        (void)seed_callv(ss_imp_RegSetValueExW, sa);
    }
    {
        uint64_t xa[12] = { h, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0 };
        (void)seed_callv(ss_imp_RegCloseKey, xa);
    }
}

void ss_asio_seed_environment(void)
{
    static int seeded;
    uint64_t saved[16];

    if (seeded) return;
    seeded = 1;

    if (ss_vfs_restore_put) {
        static const char dll_path[] = SS_ASIO_DLL_PATH;
        uint16_t wp[128];
        size_t i, n = strlen(dll_path);
        uint8_t *stub = calloc(1, 64u);

        if (stub) {
            stub[0] = 'M';
            stub[1] = 'Z';
            for (i = 0; i < n; i++) wp[i] = (uint16_t)(unsigned char)dll_path[i];
            ss_vfs_restore_put(wp, n, stub, 64u);
        }
    }

    memcpy(saved, R, sizeof saved);
    seed_reg_sz(SS_HKEY_LOCAL_MACHINE, "SOFTWARE\\ASIO\\" SS_ASIO_DRV_NAME, "CLSID", SS_ASIO_CLSID_STR);
    seed_reg_sz(SS_HKEY_LOCAL_MACHINE, "SOFTWARE\\ASIO\\" SS_ASIO_DRV_NAME, "Description", SS_ASIO_DRV_NAME);
    seed_reg_sz(SS_HKEY_CLASSES_ROOT, "CLSID\\" SS_ASIO_CLSID_STR "\\InprocServer32", "", SS_ASIO_DLL_PATH);
    seed_reg_sz(SS_HKEY_CURRENT_USER, "Software\\Image-Line\\FL Studio 26\\Devices\\Audio output", "Device name", "1" SS_ASIO_DRV_NAME);
    memcpy(R, saved, sizeof saved);
    ss_set_last_error(0);
}
