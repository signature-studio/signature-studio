/* Guest GL calls stage commands for the render worker, which owns the GPU objects.
 * GPU-dependent queries publish an ordered continuation and wait for metadata, not pixels. */
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

/* The browser reads the shared queue through ss_gl_queue_state; the wasm build hides other symbols (-fvisibility=hidden). This is the
 * attribute of EMSCRIPTEN_KEEPALIVE (emscripten.h), written out so that the file has no conditional build flag (L-002). */
#define SS_GL_HOST_EXPORT __attribute__((used, visibility("default")))

#include "ss_runtime.h"
#include "ss_xmm.h"
#include "ss_opengl.h"
#include "ss_gl_state.h"
#include "ss_modules.h"
#include "ss_host.h"
#include "ss_futex.h"
#include "ss_thread.h"
#include "ss_gdc.h"
#include "ss_win.h"
#include "ss_wall_ia2.h"

extern const ss_resp_entry ss_resp_table[] __attribute__((weak));
extern const uint64_t ss_resp_count __attribute__((weak));

#define SS_PFD_SIZE 40u
#define SS_PFD_DRAW_TO_WINDOW 0x4u
#define SS_PFD_SUPPORT_OPENGL 0x20u
#define SS_PFD_TYPE_RGBA 0u
#define SS_PFD_MAX_COLOR_BITS 32u
#define SS_GL_FORMAT 1u
#define SS_GL_DCS 8
#define SS_GL_CONTEXTS 8
#define SS_GL_CONTEXT_BASE 0x6000u
/* GL_MAX_TEXTURE_SIZE and GL_MAX_VIEWPORT_DIMS: the WebGL2 back end clamps a larger target to its own limit (gl-bridge.ts maxSize). */
#define SS_GL_MAX_TEXTURE_SIZE 8192u
#define SS_GL_RASTER_KEYS 80u
#define SS_GL_VERTEX_ARRAYS 256u
/* glIsEnabled: the capabilities that are on. cap_ok admits 60 capabilities, so 64 slots hold all of them. */
#define SS_GL_CAP_SLOTS 64u
/* The GL version this runtime implements (gl_version, the core profile of 3.2 and the compatibility one) and its extension count (gl_extensions is empty). */
#define SS_GL_MAJOR_VERSION 3u
#define SS_GL_MINOR_VERSION 2u
#define SS_GL_NUM_EXTENSIONS 0u
/* The wglCreateContextAttribsARB attribute list: at most this many (name, value) pairs. */
#define SS_WGL_ATTRIB_PAIRS 32u
#define SS_WGL_CONTEXT_MAJOR_VERSION 0x2091u
#define SS_WGL_CONTEXT_MINOR_VERSION 0x2092u
#define SS_WGL_CONTEXT_FLAGS 0x2094u
#define SS_WGL_CONTEXT_PROFILE_MASK 0x9126u
#define SS_WGL_CONTEXT_DEBUG_BIT 0x1u
#define SS_WGL_CONTEXT_FORWARD_COMPATIBLE_BIT 0x2u
#define SS_WGL_CONTEXT_CORE_PROFILE_BIT 0x1u
#define SS_WGL_CONTEXT_COMPATIBILITY_PROFILE_BIT 0x2u
/* The WGL_ARB_pixel_format attributes that wglChoosePixelFormatARB models, and the values of SS_GL_FORMAT they are compared with. */
#define SS_WGL_ACCELERATION 0x2003u
#define SS_WGL_FULL_ACCELERATION 0x2027u
#define SS_WGL_DRAW_TO_WINDOW 0x2001u
#define SS_WGL_SUPPORT_OPENGL 0x2010u
#define SS_WGL_DOUBLE_BUFFER 0x2011u
#define SS_WGL_PIXEL_TYPE 0x2013u
#define SS_WGL_TYPE_RGBA 0x202Bu
#define SS_WGL_COLOR_BITS 0x2014u
#define SS_WGL_RED_BITS 0x2015u
#define SS_WGL_GREEN_BITS 0x2017u
#define SS_WGL_BLUE_BITS 0x2019u
#define SS_WGL_ALPHA_BITS 0x201Bu
#define SS_WGL_DRAW_TO_BITMAP 0x2002u
#define SS_WGL_SUPPORT_GDI 0x200Fu
#define SS_WGL_STEREO 0x2012u
#define SS_WGL_DEPTH_BITS 0x2022u
#define SS_WGL_STENCIL_BITS 0x2023u
#define SS_WGL_SAMPLE_BUFFERS 0x2041u
#define SS_WGL_SAMPLES 0x2042u
#define SS_GL_FORMAT_COLOR_BITS 32
#define SS_GL_FORMAT_DEPTH_BITS 24

#define SS_GL_NO_ERROR 0u
#define SS_GL_INVALID_ENUM 0x0500u
#define SS_GL_INVALID_VALUE 0x0501u
#define SS_GL_INVALID_OPERATION 0x0502u
#define SS_GL_OUT_OF_MEMORY 0x0505u
#define SS_GL_VENDOR 0x1F00u
#define SS_GL_RENDERER 0x1F01u
#define SS_GL_VERSION 0x1F02u
#define SS_GL_EXTENSIONS 0x1F03u
/* GL_COLOR_BUFFER_BIT, GL_DEPTH_BUFFER_BIT, GL_ACCUM_BUFFER_BIT, GL_STENCIL_BUFFER_BIT */
#define SS_GL_CLEAR_BITS (0x4000u | 0x0100u | 0x0200u | 0x0400u)
/* GL_BLEND, GL_CULL_FACE, GL_DEPTH_TEST, GL_SCISSOR_TEST */
#define SS_GL_BLEND 0x0BE2u
#define SS_GL_CULL_FACE 0x0B44u
#define SS_GL_DEPTH_TEST 0x0B71u
#define SS_GL_SCISSOR_TEST 0x0C11u
/* blend factors (GL 1.1): GL_ZERO (0) and GL_ONE (1) for both arguments; GL_SRC_COLOR and GL_ONE_MINUS_SRC_COLOR (0x0300, 0x0301) as dfactor only;
 * GL_SRC_ALPHA to GL_ONE_MINUS_DST_ALPHA (0x0302..0x0305) for both; GL_DST_COLOR, GL_ONE_MINUS_DST_COLOR and GL_SRC_ALPHA_SATURATE (0x0306..0x0308) as sfactor only */
#define SS_GL_ONE 1u
#define SS_GL_SRC_COLOR 0x0300u
#define SS_GL_SRC_ALPHA 0x0302u
#define SS_GL_ONE_MINUS_DST_ALPHA 0x0305u
#define SS_GL_SRC_ALPHA_SATURATE 0x0308u

static const char gl_vendor[] = "Signature Studio";
static const char gl_renderer[] = "Signature Studio WebGL2";
static const char gl_version[] = "3.2 Signature Studio";
static const char gl_extensions[] = "";
static const char gl_shading_language[] = "1.50";
static const char wgl_extensions[] = "WGL_ARB_extensions_string WGL_EXT_extensions_string WGL_ARB_pixel_format "
    "WGL_ARB_create_context WGL_ARB_create_context_profile WGL_EXT_swap_control";

static struct { uint64_t hwnd; uint32_t lid; } dcs[SS_GL_DCS];
/* A vertex array object of the guest: name 0 is a free slot; bound is set once the name has been bound (glIsVertexArray).
 * element_buffer is the GL_ELEMENT_ARRAY_BUFFER binding of this array (GL 3.2 keeps it in the vertex array object). */
struct gl_vertex_array {
    uint32_t name;
    int bound;
    uint32_t element_buffer;
};
/* used: the context has been current (a context that has been current cannot take the lists of another one); shared: it has taken them;
 * drawable: the DC it was last made current on (wglMakeCurrent), the only DC whose SwapBuffers names it. */
static struct gl_context {
    int live, used, shared;
    unsigned owner;
    uint64_t drawable;
    uint32_t error, unpack, array_buffer, texture[8], active_texture, program;
    /* The bound guest vertex array (0: the default one) and the element array binding of the default one. Vertex array names are not shared by
     * wglShareLists, so the table is per context. */
    uint32_t vertex_array, default_element_buffer;
    struct gl_vertex_array arrays[SS_GL_VERTEX_ARRAYS];
    uint32_t draw_framebuffer, read_framebuffer, renderbuffer;
    uint32_t framebuffers[256];
    int32_t viewport[4], scissor[4];
    int viewport_set, scissor_set;
    /* glIsEnabled: the capabilities that glEnable has turned on and glDisable has not turned off (caps_on[0 .. caps_count - 1]). */
    uint32_t caps_on[SS_GL_CAP_SLOTS], caps_count;
    /* wglSwapIntervalEXT: the value the guest set (1 at creation). The browser paces the presentation, so no interval is applied. */
    int32_t swap_interval;
    uint32_t profile, flags;
    uint32_t surface[10];
    uint32_t surface_gen;
    ss_gl_state_t *raster;
} ctxs[SS_GL_CONTEXTS];
/* The producer's latest emitted raster records, scoped to each context incarnation. */
static _Alignas(8) uint8_t raster_memory[SS_GL_CONTEXTS][3072];
static unsigned bindings[SS_THREAD_MAX]; /* context index + 1, zero if unbound */
static uint32_t next_object = 1, next_uniform = 1;
/* Cooperative guest UI threads have independent current contexts on the same host worker.
 * A separate native worker (e.g. the audio mixer) must neither mutate nor wait on this stream. */
static long stream_owner;

static unsigned gl_thread(void) { return ss_thread_current ? ss_thread_current() : 0; }
static int owns_stream(void) {
    return __atomic_load_n(&stream_owner, __ATOMIC_ACQUIRE) == ss_host_tid();
}
static int current_index(void) { return owns_stream() ? (int)bindings[gl_thread()] - 1 : -1; }
static struct gl_context *bound(void) {
    int i = current_index();
    return i < 0 ? NULL : &ctxs[i];
}

static void set_error(uint32_t error) {
    struct gl_context *c = bound();
    if (c && !c->error) c->error = error;
}

/* One staging batch and the immutable FIFO nodes handed to the render worker. The native
 * links also let the C harness inspect nodes without truncating native pointers to wasm32. */
static uint32_t wr[SS_GL_BATCH_WORDS];
static uint32_t wr_len;
static ss_gl_queue queue;
static struct gl_batch {
    struct gl_batch *next;
    uint8_t *payload;
    uint32_t cost;
    ss_gl_frame frame;
} *first_batch, *last_batch, *retired_batches;
static uint8_t *payload;
static uint32_t payload_cap, payload_used, backlog;
static uint32_t sequence;
static uint32_t release_epoch;
static int publish_frame(uint64_t hdc);
static int failed_notified;
static uint32_t lost_notified;
/* The two notices of ADR-010: the whole stream stopped, and a window's GL was stopped by the reader (ss_opengl.h). */
static const char notice_failed[] = "OpenGL drawing stopped for all plug-in windows. The rest of the program keeps running.";
static const char notice_lost[] = "OpenGL drawing stopped for a plug-in window. The rest of the program keeps running.";

static int fail_stream(void) {
    free(payload);
    payload = NULL;
    payload_cap = payload_used = wr_len = 0;
    __atomic_store_n(&queue.failed, 1u, __ATOMIC_RELEASE);
    set_error(SS_GL_OUT_OF_MEMORY);
    return 0;
}

static int format_index(const ss_gdc_info *info) {
    for (int i = 0; i < SS_GL_DCS; i++)
        if (dcs[i].hwnd == info->hwnd && dcs[i].lid == info->lid) return i;
    return -1;
}

static int has_format(uint64_t hdc) {
    ss_gdc_info info;
    return hdc && ss_gdc_dc_info(hdc, &info) && info.hwnd && format_index(&info) >= 0;
}

static int window_dc(uint64_t hdc) {
    ss_gdc_info info;
    return hdc && ss_gdc_dc_info(hdc, &info) && info.hwnd;
}

/* The fifth and later x64 arguments follow the return address and 32-byte home area. */
static uint64_t stack_arg(unsigned index) { return ss_ld(R[4] + 8u + 8u * index, 8); }

static int ctx_index(uint64_t h) {
    uint64_t i;
    if (h < SS_GL_CONTEXT_BASE || h >= SS_GL_CONTEXT_BASE + SS_GL_CONTEXTS) return -1;
    i = h - SS_GL_CONTEXT_BASE;
    return ctxs[i].live ? (int)i : -1;
}

/* Spill a full batch without presenting. Only explicit SWAP records change the front buffer. */
static int rec_put(uint32_t ctx, uint32_t op, uint32_t argc, const uint32_t *args) {
    uint32_t i;
    if (queue.failed || (wr_len + 1u + argc > SS_GL_BATCH_WORDS && !publish_frame(0))) return 0;
    wr[wr_len++] = (ctx << SS_GL_RECORD_CTX_SHIFT) | (argc << SS_GL_RECORD_ARGC_SHIFT) | op;
    for (i = 0; i < argc; i++) wr[wr_len++] = args[i];
    return 1;
}

/* A call of the current context. Without a current context nothing is recorded. */
static int rec_call(uint32_t op, uint32_t argc, const uint32_t *args) {
    int current = current_index();
    if (current < 0) return 0;
    ss_gl_state_t *raster = ctxs[current].raster;
    uint32_t kind = 0, id = 0, len = 0, rec[6];
    switch (op) {
    case SS_GL_OP_ENABLE: case SS_GL_OP_DISABLE:
        kind = SS_GL_OP_ENABLE;
        id = args[0];
        break;
    case SS_GL_OP_VIEWPORT: case SS_GL_OP_SCISSOR: case SS_GL_OP_CLEAR_COLOR: case SS_GL_OP_BLEND_EQUATION_SEPARATE:
        kind = op;
        break;
    /* glBlendFunc and glBlendFuncSeparate set the same blend factors: one key, so the ledger replays the last of them. */
    case SS_GL_OP_BLEND_FUNC: case SS_GL_OP_BLEND_FUNC_SEPARATE:
        kind = SS_GL_OP_BLEND_FUNC;
        break;
    case SS_GL_OP_RASTER:
        kind = op;
        id = args[0];
        break;
    }
    if (kind) {
        len = (argc + 1u) * sizeof rec[0];
        rec[0] = op;
        memcpy(rec + 1, args, argc * sizeof rec[0]);
        uint32_t old_len;
        const void *old = ss_gl_state_get(raster, kind, id, &old_len);
        if (!queue.failed && old && len == old_len && !memcmp(old, rec, len)) return 1;
    }
    if (!rec_put((uint32_t)current + 1u, op, argc, args)) {
        set_error(SS_GL_OUT_OF_MEMORY);
        return 0;
    }
    /* If an unrecognized ledger key ever exceeds its budget, its command is still sent. */
    if (kind) ss_gl_state_put(raster, kind, id, rec, len);
    return 1;
}

/* Snapshot inputs before the guest can reuse them. Reserve enough command space for the
 * matching upload record so its payload can never be separated by a continuation. */
static uint8_t *payload_reserve(uint32_t bytes, uint32_t *offset) {
    uint32_t start = (payload_used + 3u) & ~3u;
    if (queue.failed || bytes > SS_GL_PAYLOAD_BYTES) {
        set_error(SS_GL_OUT_OF_MEMORY);
        return NULL;
    }
    if (wr_len + 10u > SS_GL_BATCH_WORDS || bytes > SS_GL_PAYLOAD_BYTES - start) {
        if (!publish_frame(0)) return NULL;
        start = 0;
    }
    if (bytes + start > payload_cap) {
        uint32_t cap = payload_cap ? payload_cap : 4096u;
        while (cap < bytes + start) cap *= 2u;
        void *p = realloc(payload, cap);
        if (!p) { fail_stream(); return NULL; }
        payload = p;
        payload_cap = cap;
    }
    if (start > payload_used) memset(payload + payload_used, 0, start - payload_used);
    *offset = start;
    payload_used = start + bytes;
    return payload + start;
}

static int copy_input(uint64_t addr, uint32_t bytes, uint32_t *offset) {
    uint8_t *p;
    *offset = UINT32_MAX;
    if (!addr || !bytes) return 1;
    p = payload_reserve(bytes, offset);
    if (!p) return 0;
    memcpy(p, (const void *)ss_addr(addr, bytes, 0), bytes);
    return 1;
}

static int drawable_info(uint64_t dc, ss_win_dcq *win) {
    ss_gdc_info info;
    return dc && ss_gdc_dc_info(dc, &info) && info.hwnd &&
        ss_win_dc_query(info.hwnd, win);
}

static void record_surface(struct gl_context *c, int force) {
    ss_win_dcq win;
    uint32_t a[10] = {0};
    int first = c->surface_gen != sequence + 1u;
    if (!force && !first) return;
    if (drawable_info(c->drawable, &win)) {
        a[0] = win.root_lid;
        a[1] = (uint32_t)win.org_x;
        a[2] = (uint32_t)win.org_y;
        a[3] = (uint32_t)win.cx;
        a[4] = (uint32_t)win.cy;
        a[5] = (uint32_t)win.clip_l;
        a[6] = (uint32_t)win.clip_t;
        a[7] = (uint32_t)win.clip_r;
        a[8] = (uint32_t)win.clip_b;
        a[9] = (uint32_t)win.visible;
    }
    if ((first && a[0]) || memcmp(a, c->surface, sizeof a) != 0) {
        if (!rec_call(SS_GL_OP_SURFACE, 10, a)) return;
        memcpy(c->surface, a, sizeof a);
    }
    /* Without a window the surface is looked up again at the next clear or draw, so a window that appears later in the frame gets its SURFACE before it is drawn. */
    c->surface_gen = a[0] ? sequence + 1u : 0;
}

static uint32_t float_bits(float f) {
    uint32_t u;
    memcpy(&u, &f, sizeof u);
    return u;
}

/* glViewport and glScissor: a negative size is GL_INVALID_VALUE and changes nothing. */
static void rect_call(int32_t *rect, int *set, uint32_t op, int32_t x, int32_t y, int32_t w, int32_t h) {
    uint32_t a[4];
    if (w < 0 || h < 0) {
        set_error(SS_GL_INVALID_VALUE);
        return;
    }
    a[0] = (uint32_t)x;
    a[1] = (uint32_t)y;
    a[2] = (uint32_t)w;
    a[3] = (uint32_t)h;
    if (rec_call(op, 4, a)) {
        memcpy(rect, a, sizeof a);
        *set = 1;
    }
}

/* The GL 1.1 capabilities of glEnable and glDisable (gl.h): a valid capability that the reader does not support is recorded and ignored there. */
static int cap_ok(uint32_t cap) {
    static const uint32_t caps[] = {
        0x0BC0, 0x0D80, 0x0BE2, 0x0BF1, 0x0BF2, 0x0B57, 0x0B44, 0x0B71, 0x0BD0, 0x0B60, 0x0B50, 0x0B20, 0x0B24, 0x0BA1,
        0x0B10, 0x8037, 0x2A01, 0x2A02, 0x0B41, 0x0B42, 0x0C11, 0x0B90, 0x0DE0, 0x0DE1, 0x0C60, 0x0C61, 0x0C62, 0x0C63,
    };
    uint32_t i;
    if ((cap >= 0x3000u && cap <= 0x3005u) || (cap >= 0x4000u && cap <= 0x4007u) || (cap >= 0x0D90u && cap <= 0x0D98u) || (cap >= 0x0DB0u && cap <= 0x0DB8u))
        return 1;
    for (i = 0; i < sizeof caps / sizeof caps[0]; i++)
        if (caps[i] == cap) return 1;
    return 0;
}

/* glBlendFunc: each argument is checked against its own set of the GL 1.1 specification. */
static int sfactor_ok(uint32_t f) {
    return f <= SS_GL_ONE || (f >= SS_GL_SRC_ALPHA && f <= SS_GL_SRC_ALPHA_SATURATE);
}

static int dfactor_ok(uint32_t f) {
    return f <= SS_GL_ONE || (f >= SS_GL_SRC_COLOR && f <= SS_GL_ONE_MINUS_DST_ALPHA);
}

/* PIXELFORMATDESCRIPTOR of the guest: nSize (WORD, offset 0), dwFlags (DWORD, 4), iPixelType (BYTE, 8), cColorBits (BYTE, 9). */
static int descriptor_ok(uint64_t pfd) {
    uint32_t flags;
    if (pfd == 0 || ss_ld(pfd, 2) != SS_PFD_SIZE) return 0;
    flags = (uint32_t)ss_ld(pfd + 4, 4);
    if ((flags & (SS_PFD_DRAW_TO_WINDOW | SS_PFD_SUPPORT_OPENGL)) != (SS_PFD_DRAW_TO_WINDOW | SS_PFD_SUPPORT_OPENGL)) return 0;
    return ss_ld(pfd + 8, 1) == SS_PFD_TYPE_RGBA && ss_ld(pfd + 9, 1) <= SS_PFD_MAX_COLOR_BITS;
}

SS_GL_HOST_EXPORT const void *ss_gl_queue_state(void) { return &queue; }

/* gdi32!ChoosePixelFormat: int f(HDC hdc rcx, const PIXELFORMATDESCRIPTOR *ppfd rdx). */
void ss_imp_ChoosePixelFormat(void)
{
    R[0] = R[1] != 0 && descriptor_ok(R[2]) ? SS_GL_FORMAT : 0;
}

/* gdi32!SetPixelFormat: BOOL f(HDC hdc rcx, int format edx, const PIXELFORMATDESCRIPTOR *ppfd r8). */
void ss_imp_SetPixelFormat(void)
{
    uint64_t hdc = R[1];
    ss_gdc_info info;
    ss_win_dcq win;
    long unowned = 0, caller = ss_host_tid();
    R[0] = 0;
    if (hdc == 0 || (uint32_t)R[2] != SS_GL_FORMAT || !descriptor_ok(R[8]) || !ss_gdc_dc_info(hdc, &info) || !info.hwnd) return;
    if (!__atomic_compare_exchange_n(&stream_owner, &unowned, caller, 0, __ATOMIC_ACQ_REL, __ATOMIC_RELAXED) && unowned != caller) return;
    if (format_index(&info) >= 0) return;
    for (int i = 0; i < SS_GL_DCS; i++) {
        if (!dcs[i].hwnd || !ss_win_dc_query(dcs[i].hwnd, &win) || win.lid != dcs[i].lid) {
            dcs[i].hwnd = info.hwnd;
            dcs[i].lid = info.lid;
            R[0] = 1;
            return;
        }
    }
}

/* Publish a batch. Only a SWAP changes the front buffer; deletion publishes even when no
 * later swap will happen, so the renderer can release the last context's resources. */
static void free_batch(struct gl_batch *b) {
    backlog -= b->cost;
    free(b->payload);
    free(b);
}

static int publish_frame(uint64_t hdc) {
    uint32_t released = __atomic_load_n(&queue.release_epoch, __ATOMIC_ACQUIRE);
    if (released != release_epoch) {
        struct gl_batch **at = &retired_batches;
        while (*at) {
            struct gl_batch *b = *at;
            if (__atomic_load_n(&b->frame.leased, __ATOMIC_ACQUIRE)) at = &b->next;
            else {
                *at = b->next;
                free_batch(b);
            }
        }
        release_epoch = released;
    }
    uint32_t ack = __atomic_load_n(&queue.acknowledged, __ATOMIC_ACQUIRE);
    while (first_batch && first_batch->frame.gen < ack && first_batch != last_batch) {
        struct gl_batch *old = first_batch;
        first_batch = old->next;
        __atomic_store_n(&queue.head, (uint32_t)(uintptr_t)&first_batch->frame, __ATOMIC_RELEASE);
        if (__atomic_load_n(&old->frame.leased, __ATOMIC_ACQUIRE)) {
            old->next = retired_batches;
            retired_batches = old;
        } else free_batch(old);
    }
    if (queue.failed) return 0;
    uint32_t size = sizeof(struct gl_batch) + wr_len * sizeof wr[0];
    uint32_t cost = size + payload_cap;
    if (cost > SS_GL_BACKLOG_BYTES - backlog || sequence == UINT32_MAX) return fail_stream();
    struct gl_batch *b = malloc(size);
    if (!b) return fail_stream();
    b->next = NULL;
    b->payload = payload;
    b->cost = cost;
    ss_gl_frame *f = &b->frame;
    f->magic = SS_GL_FRAME_MAGIC;
    f->version = SS_GL_FRAME_VERSION;
    f->gen = ++sequence;
    f->words = wr_len;
    f->next = 0;
    f->dc_lo = (uint32_t)hdc;
    f->dc_hi = (uint32_t)(hdc >> 32);
    f->payload_ptr = (uint32_t)(uintptr_t)payload;
    f->payload_bytes = payload_used;
    f->leased = 0;
    f->cost = cost;
    memcpy(f->ring, wr, wr_len * sizeof wr[0]);
    uint32_t addr = (uint32_t)(uintptr_t)f;
    if (last_batch) {
        last_batch->next = b;
        __atomic_store_n(&last_batch->frame.next, addr, __ATOMIC_RELEASE);
    } else {
        first_batch = b;
        __atomic_store_n(&queue.head, addr, __ATOMIC_RELEASE);
    }
    last_batch = b;
    backlog += cost;
    wr_len = 0;
    payload = NULL;
    payload_cap = payload_used = 0;
    return 1;
}

/* A stopped stream is told to the user with the box of ADR-010: failed once, and one more box each time the reader has stopped more windows than the last
 * box counted. Each kind has its own flag or count, so a later kind is never hidden by an earlier one. The box is shown from SwapBuffers, not from the
 * record that failed, so it never opens in the middle of a GL call. */
static void report_stream(void) {
    uint32_t lost = __atomic_load_n(&queue.reader_lost, __ATOMIC_ACQUIRE);
    if (!failed_notified && __atomic_load_n(&queue.failed, __ATOMIC_ACQUIRE)) {
        failed_notified = 1;
        ss_msgbox_notice(notice_failed);
    }
    if (lost > lost_notified) {
        lost_notified = lost;
        ss_msgbox_notice(notice_lost);
    }
}

/* gdi32!SwapBuffers: BOOL f(HDC hdc rcx). */
void ss_imp_SwapBuffers(void)
{
    uint64_t hdc = R[1];
    int current = current_index();
    uint32_t ctx = current >= 0 && ctxs[current].drawable == hdc ? (uint32_t)current + 1u : 0u;
    int ok;
    R[0] = 0;
    if (!owns_stream() || !has_format(hdc)) return;
    if (ctx) record_surface(&ctxs[current], 1);
    ok = rec_put(ctx, SS_GL_OP_SWAP, 0, NULL) && publish_frame(hdc);
    /* The notice runs a modal loop that calls guest window procedures, which may write R[0]: the result is stored after it. */
    report_stream();
    R[0] = ok;
}

/* The handle of a new context of the DC, or 0 when none can be made. */
static uint64_t create_context(uint64_t hdc) {
    int i;

    if (!owns_stream() || !has_format(hdc)) return 0;
    for (i = 0; i < SS_GL_CONTEXTS; i++) {
        if (!ctxs[i].live) {
            if (!rec_put((uint32_t)i + 1u, SS_GL_OP_CONTEXT_CREATE, 0, NULL)) return 0;
            memset(&ctxs[i], 0, sizeof ctxs[i]);
            ctxs[i].raster = ss_gl_state_init(raster_memory[i], sizeof raster_memory[i], SS_GL_RASTER_KEYS);
            ctxs[i].live = 1;
            ctxs[i].unpack = 4;
            ctxs[i].swap_interval = 1;
            ctxs[i].profile = SS_WGL_CONTEXT_COMPATIBILITY_PROFILE_BIT;
            return SS_GL_CONTEXT_BASE + (uint64_t)i;
        }
    }
    return 0;
}

/* opengl32!wglCreateContext: HGLRC f(HDC hdc rcx). */
void ss_imp_wglCreateContext(void)
{
    R[0] = create_context(R[1]);
}

/* wglShareLists: the objects of context a become those of context b. b must be a new context that has never been current and is not shared yet. */
static int share_lists(int a, int b) {
    uint32_t src = (uint32_t)a + 1u;
    if (a < 0 || b < 0 || a == b || ctxs[b].used || ctxs[b].shared) return 0;
    if (!rec_put((uint32_t)b + 1u, SS_GL_OP_SHARE, 1, &src)) return 0;
    ctxs[b].shared = 1;
    ctxs[a].shared = 1;
    return 1;
}

/* opengl32!wglCreateContextAttribsARB: HGLRC f(HDC hdc rcx, HGLRC share rdx, const int *attribs r8). The context is the GL version this runtime implements
 * (SS_GL_MAJOR_VERSION.SS_GL_MINOR_VERSION: the core or the compatibility profile). A later version, another profile, or an attribute that is not one of the
 * four below is refused with 0. A NULL list asks for the default (GL 1.0). A share context must be a live context: the new one takes its objects (SS_GL_OP_SHARE). */
void ss_imp_wglCreateContextAttribsARB(void)
{
    uint64_t attribs = R[8];
    uint64_t share = R[2];
    int32_t major = 1, minor = 0, profile = 0, flags = 0;
    int source = -1, created = -1;
    uint32_t i;

    R[0] = 0;
    if (!owns_stream()) return;
    if (share && (source = ctx_index(share)) < 0) return;
    for (i = 0; attribs && i <= SS_WGL_ATTRIB_PAIRS; i++) {
        uint32_t name = (uint32_t)ss_ld(attribs + 8u * (uint64_t)i, 4);
        if (!name) break;
        if (i == SS_WGL_ATTRIB_PAIRS) return;
        int32_t value = (int32_t)ss_ld(attribs + 8u * (uint64_t)i + 4u, 4);
        switch (name) {
        case SS_WGL_CONTEXT_MAJOR_VERSION: major = value; break;
        case SS_WGL_CONTEXT_MINOR_VERSION: minor = value; break;
        case SS_WGL_CONTEXT_FLAGS: flags = value; break;
        case SS_WGL_CONTEXT_PROFILE_MASK: profile = value; break;
        default: return;
        }
    }
    if (major < 1 || minor < 0 || major > (int32_t)SS_GL_MAJOR_VERSION || (major == (int32_t)SS_GL_MAJOR_VERSION && minor > (int32_t)SS_GL_MINOR_VERSION)) return;
    if (profile != 0 && profile != (int32_t)SS_WGL_CONTEXT_CORE_PROFILE_BIT && profile != (int32_t)SS_WGL_CONTEXT_COMPATIBILITY_PROFILE_BIT) return;
    if (flags & ~(int32_t)(SS_WGL_CONTEXT_DEBUG_BIT | SS_WGL_CONTEXT_FORWARD_COMPATIBLE_BIT)) return;
    R[0] = create_context(R[1]);
    if (!R[0]) return;
    created = (int)(R[0] - SS_GL_CONTEXT_BASE);
    if (profile || (major == 3 && minor >= 2))
        ctxs[created].profile = profile ? (uint32_t)profile : SS_WGL_CONTEXT_CORE_PROFILE_BIT;
    /* WGL and GL use opposite bit positions for the debug and forward-compatible flags. */
    ctxs[created].flags = ((uint32_t)flags >> 1) | (((uint32_t)flags & SS_WGL_CONTEXT_DEBUG_BIT) << 1);
    if (source < 0) return;
    /* share_lists fails only when rec_put does, and that has failed the stream: no record after it can name the slot, so the slot is freed here. */
    if (!share_lists(source, created)) {
        ctxs[created].live = 0;
        R[0] = 0;
    }
}

/* opengl32!wglGetCurrentDC: HDC f(void). The DC the current context is bound to. */
void ss_imp_wglGetCurrentDC(void)
{
    int current = current_index();
    R[0] = current >= 0 ? ctxs[current].drawable : 0;
}

/* The WGL extension namespace is separate from GL_EXTENSIONS. */
void ss_imp_wglGetExtensionsStringARB(void)
{
    R[0] = window_dc(R[1]) ? (uint64_t)(uintptr_t)wgl_extensions : 0;
}

void ss_imp_wglGetExtensionsStringEXT(void)
{
    R[0] = bound() ? (uint64_t)(uintptr_t)wgl_extensions : 0;
}

/* wglSwapIntervalEXT: BOOL f(int interval ecx). A negative interval needs WGL_EXT_swap_control_tear, which is not advertised, so it is refused. */
void ss_imp_wglSwapIntervalEXT(void)
{
    struct gl_context *c = bound();
    int32_t interval = (int32_t)R[1];
    R[0] = 0;
    if (!c || interval < 0) return;
    c->swap_interval = interval;
    R[0] = 1;
}

/* wglGetSwapIntervalEXT: int f(void). */
void ss_imp_wglGetSwapIntervalEXT(void)
{
    struct gl_context *c = bound();
    R[0] = c ? (uint32_t)c->swap_interval : 0;
}

/* Values of the single RGBA8 / depth24-stencil8 window format. */
static int pixel_format_value(uint32_t name) {
    switch (name) {
    case SS_WGL_DRAW_TO_WINDOW: case SS_WGL_SUPPORT_OPENGL: case SS_WGL_DOUBLE_BUFFER: return 1;
    case SS_WGL_PIXEL_TYPE: return SS_WGL_TYPE_RGBA;
    case SS_WGL_ACCELERATION: return SS_WGL_FULL_ACCELERATION;
    case SS_WGL_COLOR_BITS: return SS_GL_FORMAT_COLOR_BITS;
    case SS_WGL_DEPTH_BITS: return SS_GL_FORMAT_DEPTH_BITS;
    case SS_WGL_RED_BITS: case SS_WGL_GREEN_BITS: case SS_WGL_BLUE_BITS: case SS_WGL_ALPHA_BITS: case SS_WGL_STENCIL_BITS: return 8;
    case SS_WGL_DRAW_TO_BITMAP: case SS_WGL_SUPPORT_GDI: case SS_WGL_STEREO: case SS_WGL_SAMPLE_BUFFERS: case SS_WGL_SAMPLES: return 0;
    case 0x2000u: return 1; /* WGL_NUMBER_PIXEL_FORMATS_ARB */
    default: return -1;
    }
}

static int pixel_format_meets(uint32_t name, int32_t value) {
    int actual = pixel_format_value(name);
    if (actual < 0) return -1;
    switch (name) {
    case SS_WGL_PIXEL_TYPE: case SS_WGL_ACCELERATION:
    case SS_WGL_DRAW_TO_WINDOW: case SS_WGL_SUPPORT_OPENGL: case SS_WGL_DOUBLE_BUFFER:
    case SS_WGL_DRAW_TO_BITMAP: case SS_WGL_SUPPORT_GDI: case SS_WGL_STEREO: return value == actual;
    default: return value <= actual;
    }
}

/* wglChoosePixelFormatARB: BOOL f(HDC hdc rcx, const int *piAttribIList rdx, const float *pfAttribFList r8, UINT nMaxFormats r9d, int *piFormats [stack 5],
 * UINT *nNumFormats [stack 6]). The one format is SS_GL_FORMAT. It is returned when every attribute of the list is met, and no format when one is not (TRUE with
 * a count of 0). An attribute that is not modelled fails the call (0). */
void ss_imp_wglChoosePixelFormatARB(void)
{
    uint64_t attribs = R[2], formats = stack_arg(4), count = stack_arg(5);
    uint32_t i, found = 1;

    R[0] = 0;
    if (!window_dc(R[1]) || !count || (R[9] && !formats)) return;
    for (i = 0; attribs && i <= SS_WGL_ATTRIB_PAIRS; i++) {
        uint32_t name = (uint32_t)ss_ld(attribs + 8u * (uint64_t)i, 4);
        if (!name) break;
        if (i == SS_WGL_ATTRIB_PAIRS) return;
        int meets = pixel_format_meets(name, (int32_t)ss_ld(attribs + 8u * (uint64_t)i + 4u, 4));
        if (meets < 0) return;
        if (!meets) found = 0;
    }
    for (i = 0; R[8] && i <= SS_WGL_ATTRIB_PAIRS; i++) {
        uint32_t raw = (uint32_t)ss_ld(R[8] + 8u * (uint64_t)i, 4);
        float key, value;
        memcpy(&key, &raw, 4);
        if (!key) break;
        if (i == SS_WGL_ATTRIB_PAIRS || !(key > 0 && key < 65536) || key != (float)(uint32_t)key) return;
        raw = (uint32_t)ss_ld(R[8] + 8u * (uint64_t)i + 4, 4);
        memcpy(&value, &raw, 4);
        if (!(value >= -2147483648.0f && value < 2147483648.0f) || value != (float)(int32_t)value) return;
        int meets = pixel_format_meets((uint32_t)key, (int32_t)value);
        if (meets < 0) return;
        if (!meets) found = 0;
    }
    if (found && formats && R[9]) ss_st(formats, 4, SS_GL_FORMAT);
    if (count) ss_st(count, 4, found);
    R[0] = 1;
}

static void pixel_format_attribs(int floats) {
    uint32_t n = (uint32_t)R[9];
    uint64_t attrs = stack_arg(4), output = stack_arg(5);
    R[0] = 0;
    if (!window_dc(R[1]) || (uint32_t)R[8] || n > SS_WGL_ATTRIB_PAIRS || (n && (!attrs || !output))) return;
    int values[SS_WGL_ATTRIB_PAIRS];
    for (uint32_t i = 0; i < n; i++) {
        uint32_t key = (uint32_t)ss_ld(attrs + 4u * i, 4);
        if (key != 0x2000u && (uint32_t)R[2] != SS_GL_FORMAT) return;
        if ((values[i] = pixel_format_value(key)) < 0) return;
    }
    for (uint32_t i = 0; i < n; i++) ss_st(output + 4u * i, 4, floats ? float_bits((float)values[i]) : (uint32_t)values[i]);
    R[0] = 1;
}

void ss_imp_wglGetPixelFormatAttribivARB(void) { pixel_format_attribs(0); }
void ss_imp_wglGetPixelFormatAttribfvARB(void) { pixel_format_attribs(1); }

/* opengl32!wglMakeCurrent: BOOL f(HDC hdc rcx, HGLRC hglrc rdx). The binding is a record (SS_GL_OP_BIND) of the frame being written, so the reader
 * knows the DC of the context's records. */
void ss_imp_wglMakeCurrent(void)
{
    uint64_t hdc = R[1], h = R[2];
    uint32_t a[2];
    if (!owns_stream()) { R[0] = h == 0; return; }
    unsigned me = gl_thread();
    int i, previous = (int)bindings[me] - 1;

    if (h == 0) {
        if (previous >= 0) ctxs[previous].owner = 0;
        bindings[me] = 0;
        R[0] = 1;
        return;
    }
    i = ctx_index(h);
    if (i < 0 || !has_format(hdc) || (ctxs[i].owner && ctxs[i].owner != me + 1u)) {
        R[0] = 0;
        return;
    }
    a[0] = (uint32_t)hdc;
    a[1] = (uint32_t)(hdc >> 32);
    if (!rec_put((uint32_t)i + 1u, SS_GL_OP_BIND, 2, a)) {
        R[0] = 0;
        return;
    }
    if (previous >= 0) ctxs[previous].owner = 0;
    bindings[me] = (unsigned)i + 1u;
    ctxs[i].owner = me + 1u;
    ctxs[i].used = 1;
    if (ctxs[i].drawable != hdc) memset(ctxs[i].surface, 0, sizeof ctxs[i].surface);
    ctxs[i].drawable = hdc;
    record_surface(&ctxs[i], 1);
    R[0] = 1;
}

/* opengl32!wglGetCurrentContext: HGLRC f(void). */
void ss_imp_wglGetCurrentContext(void)
{
    int current = current_index();
    R[0] = current >= 0 ? SS_GL_CONTEXT_BASE + (uint64_t)current : 0;
}

/* opengl32!wglDeleteContext: BOOL f(HGLRC hglrc rcx). */
void ss_imp_wglDeleteContext(void)
{
    if (!owns_stream()) { R[0] = 0; return; }
    int i = ctx_index(R[1]);
    unsigned me = gl_thread();

    R[0] = i >= 0 && (!ctxs[i].owner || ctxs[i].owner == me + 1u);
    if (!R[0]) return;
    if (!rec_put((uint32_t)i + 1u, SS_GL_OP_CONTEXT_DELETE, 0, NULL) || !publish_frame(0)) {
        R[0] = 0;
        return;
    }
    ctxs[i].live = 0;
    if (bindings[me] == (unsigned)i + 1u) bindings[me] = 0;
}

/* ss_thread.c: the thread in slot idx has ended. Its binding and the owner it set are released (the slot is reused by a later thread). */
void ss_gl_cleanup_thread(unsigned idx)
{
    if (idx >= SS_THREAD_MAX || !bindings[idx]) return;
    if (ctxs[bindings[idx] - 1u].owner == idx + 1u) ctxs[bindings[idx] - 1u].owner = 0;
    bindings[idx] = 0;
}

/* An unused destination joins the source's object namespace. */
void ss_imp_wglShareLists(void)
{
    if (!owns_stream()) { R[0] = 0; return; }
    R[0] = share_lists(ctx_index(R[1]), ctx_index(R[2]));
}

/* Return a lifted dispatch VA, never a native/wasm function pointer. Shipping builds populate ss_resp_table from the import rows. opengl32.dll exports
 * GL 1.1 only, so the GL 1.5 and later names (glGenBuffers and the rest) and the WGL extensions are got this way alone: every name of an opengl32.dll row is
 * answered, whatever its prefix. */
void ss_imp_wglGetProcAddress(void)
{
    uint64_t addr = R[1];
    char name[64];
    size_t n;
    R[0] = 0;
    if (!bound() || addr <= 0xffffu || !ss_resp_table || !&ss_resp_count) return;
    for (n = 0; n < sizeof name; n++) {
        name[n] = (char)ss_ld(addr + n, 1);
        if (!name[n]) break;
    }
    if (n == sizeof name) return;
    for (uint64_t i = 0; i < ss_resp_count; i++) {
        const ss_resp_entry *r = &ss_resp_table[i];
        if (strcmp(r->dll, "opengl32.dll") == 0 && strcmp(r->name, name) == 0) {
            R[0] = r->va;
            return;
        }
    }
}

/* opengl32!glGetString: const GLubyte *f(GLenum name ecx). The strings are the runtime's own (the guest reads them at this address). */
void ss_imp_glGetString(void)
{
    R[0] = 0;
    if (!bound()) return;
    switch ((uint32_t)R[1]) {
    case SS_GL_VENDOR: R[0] = (uint64_t)(uintptr_t)gl_vendor; return;
    case SS_GL_RENDERER: R[0] = (uint64_t)(uintptr_t)gl_renderer; return;
    case SS_GL_VERSION: R[0] = (uint64_t)(uintptr_t)gl_version; return;
    case SS_GL_EXTENSIONS: R[0] = (uint64_t)(uintptr_t)gl_extensions; return;
    case 0x8B8Cu: R[0] = (uint64_t)(uintptr_t)gl_shading_language; return;
    default: set_error(SS_GL_INVALID_ENUM); return;
    }
}

/* opengl32!glGetStringi: const GLubyte *f(GLenum name ecx, GLuint index edx). The only name is GL_EXTENSIONS, and there are SS_GL_NUM_EXTENSIONS of them: any index
 * is out of range. */
void ss_imp_glGetStringi(void)
{
    R[0] = 0;
    if (!bound()) return;
    if ((uint32_t)R[1] != SS_GL_EXTENSIONS) { set_error(SS_GL_INVALID_ENUM); return; }
    set_error(SS_GL_INVALID_VALUE);
}

/* opengl32!glGetError: GLenum f(void). */
void ss_imp_glGetError(void)
{
    struct gl_context *c = bound();
    R[0] = c ? c->error : SS_GL_NO_ERROR;
    if (c) c->error = SS_GL_NO_ERROR;
}

/* opengl32!glViewport: void f(GLint x ecx, GLint y edx, GLsizei width r8d, GLsizei height r9d). A negative size is GL_INVALID_VALUE. */
void ss_imp_glViewport(void)
{
    struct gl_context *c = bound();
    if (c) rect_call(c->viewport, &c->viewport_set, SS_GL_OP_VIEWPORT, (int32_t)R[1], (int32_t)R[2], (int32_t)R[8], (int32_t)R[9]);
}

/* opengl32!glScissor: void f(GLint x ecx, GLint y edx, GLsizei width r8d, GLsizei height r9d). A negative size is GL_INVALID_VALUE. */
void ss_imp_glScissor(void)
{
    struct gl_context *c = bound();
    if (c) rect_call(c->scissor, &c->scissor_set, SS_GL_OP_SCISSOR, (int32_t)R[1], (int32_t)R[2], (int32_t)R[8], (int32_t)R[9]);
}

/* opengl32!glClearColor: void f(GLclampf red xmm0, green xmm1, blue xmm2, alpha xmm3). Each value is clamped to [0, 1]. */
void ss_imp_glClearColor(void)
{
    uint32_t a[4];
    int i;

    if (!bound()) return;
    for (i = 0; i < 4; i++) {
        float v = X[i].f32[0];
        a[i] = float_bits(v < 0.0f ? 0.0f : v > 1.0f ? 1.0f : v);
    }
    rec_call(SS_GL_OP_CLEAR_COLOR, 4, a);
}

/* opengl32!glClear: void f(GLbitfield mask ecx). A bit that is not a buffer bit is GL_INVALID_VALUE. */
void ss_imp_glClear(void)
{
    uint32_t mask = (uint32_t)R[1];
    struct gl_context *c = bound();

    if (!c) return;
    if (mask & ~SS_GL_CLEAR_BITS) {
        set_error(SS_GL_INVALID_VALUE);
        return;
    }
    record_surface(c, 0);
    rec_call(SS_GL_OP_CLEAR, 1, &mask);
}

static int cap_index(const struct gl_context *c, uint32_t cap) {
    for (uint32_t i = 0; i < c->caps_count; i++)
        if (c->caps_on[i] == cap) return (int)i;
    return -1;
}

static void cap_set(struct gl_context *c, uint32_t cap, int on) {
    int i = cap_index(c, cap);
    if (on && i < 0 && c->caps_count < SS_GL_CAP_SLOTS) c->caps_on[c->caps_count++] = cap;
    else if (!on && i >= 0) c->caps_on[i] = c->caps_on[--c->caps_count];
}

/* glEnable and glDisable: void f(GLenum cap ecx). A cap that is not a GL 1.1 capability is GL_INVALID_ENUM. */
static void cap_call(uint32_t op)
{
    struct gl_context *c = bound();
    uint32_t cap = (uint32_t)R[1];

    if (!cap_ok(cap)) {
        set_error(SS_GL_INVALID_ENUM);
        return;
    }
    if (rec_call(op, 1, &cap) && c) cap_set(c, cap, op == SS_GL_OP_ENABLE);
}

void ss_imp_glEnable(void)
{
    cap_call(SS_GL_OP_ENABLE);
}

void ss_imp_glDisable(void)
{
    cap_call(SS_GL_OP_DISABLE);
}

/* opengl32!glIsEnabled: GLboolean f(GLenum cap ecx). Answered from the guest side (cap_set), so no record is sent. The capabilities start off, as the
 * reader's state does. A name that is not a GL 1.1 capability is GL_INVALID_ENUM. */
void ss_imp_glIsEnabled(void)
{
    struct gl_context *c = bound();
    uint32_t cap = (uint32_t)R[1];

    R[0] = 0;
    if (!c) return;
    if (!cap_ok(cap)) {
        set_error(SS_GL_INVALID_ENUM);
        return;
    }
    R[0] = cap_index(c, cap) >= 0;
}

/* opengl32!glBlendFunc: void f(GLenum sfactor ecx, GLenum dfactor edx). A factor that the specification does not allow for its argument is GL_INVALID_ENUM. */
void ss_imp_glBlendFunc(void)
{
    uint32_t a[2];

    a[0] = (uint32_t)R[1];
    a[1] = (uint32_t)R[2];
    if (!sfactor_ok(a[0]) || !dfactor_ok(a[1])) {
        set_error(SS_GL_INVALID_ENUM);
        return;
    }
    rec_call(SS_GL_OP_BLEND_FUNC, 2, a);
}

/* opengl32!glBlendFuncSeparate: void f(GLenum srcRGB ecx, GLenum dstRGB edx, GLenum srcAlpha r8d, GLenum dstAlpha r9d). Each factor is checked as glBlendFunc
 * checks its argument: the source factors for the two source arguments, the destination factors for the two destination arguments. */
void ss_imp_glBlendFuncSeparate(void)
{
    uint32_t a[4];

    a[0] = (uint32_t)R[1];
    a[1] = (uint32_t)R[2];
    a[2] = (uint32_t)R[8];
    a[3] = (uint32_t)R[9];
    if (!sfactor_ok(a[0]) || !dfactor_ok(a[1]) || !sfactor_ok(a[2]) || !dfactor_ok(a[3])) {
        set_error(SS_GL_INVALID_ENUM);
        return;
    }
    rec_call(SS_GL_OP_BLEND_FUNC_SEPARATE, 4, a);
}

/* The blend equations of GL 2.0 (gl.h): FUNC_ADD, FUNC_SUBTRACT, FUNC_REVERSE_SUBTRACT, MIN and MAX. Any other mode is GL_INVALID_ENUM. */
static void blend_equation_call(uint32_t rgb, uint32_t alpha) {
    uint32_t a[2] = {rgb, alpha};
    if (!((rgb == 0x8006u || rgb == 0x800Au || rgb == 0x800Bu || rgb == 0x8007u || rgb == 0x8008u) &&
          (alpha == 0x8006u || alpha == 0x800Au || alpha == 0x800Bu || alpha == 0x8007u || alpha == 0x8008u))) {
        set_error(SS_GL_INVALID_ENUM);
        return;
    }
    rec_call(SS_GL_OP_BLEND_EQUATION_SEPARATE, 2, a);
}

/* opengl32!glBlendEquation: void f(GLenum mode ecx). The mode is the equation of both the colour and the alpha channels. */
void ss_imp_glBlendEquation(void)
{
    blend_equation_call((uint32_t)R[1], (uint32_t)R[1]);
}

/* opengl32!glBlendEquationSeparate: void f(GLenum modeRGB ecx, GLenum modeAlpha edx). */
void ss_imp_glBlendEquationSeparate(void)
{
    blend_equation_call((uint32_t)R[1], (uint32_t)R[2]);
}

enum { GL_BUFFER = 1, GL_TEXTURE, GL_SHADER, GL_PROGRAM, GL_VERTEX_ARRAY, GL_FRAMEBUFFER, GL_RENDERBUFFER };
enum { GL_UNIFORM_FLOAT, GL_UNIFORM_INT, GL_UNIFORM_UINT, GL_UNIFORM_MATRIX };
#define GL_FRAMEBUFFER_TARGET 0x8D40u
#define GL_READ_FRAMEBUFFER_TARGET 0x8CA8u
#define GL_DRAW_FRAMEBUFFER_TARGET 0x8CA9u
#define GL_RENDERBUFFER_TARGET 0x8D41u

static uint32_t new_object(uint32_t kind, uint32_t type) {
    uint32_t a[] = {kind, next_object, type};
    if (!rec_call(SS_GL_OP_NEW, 3, a)) return 0;
    return next_object++;
}

static void gen_objects(uint32_t kind) {
    int32_t n = (int32_t)R[1];
    if (!bound()) return;
    if (n < 0 || (n && !R[2])) { set_error(SS_GL_INVALID_VALUE); return; }
    for (int32_t i = 0; i < n; i++) {
        uint32_t obj = new_object(kind, 0);
        if (!obj) break;
        ss_st(R[2] + 4u * (uint64_t)i, 4, obj);
    }
}

static void delete_object(uint32_t kind, uint32_t id) {
    uint32_t a[] = {kind, id};
    if (id) rec_call(SS_GL_OP_DELETE, 2, a);
}

static void delete_objects(uint32_t kind) {
    struct gl_context *c = bound();
    int32_t n = (int32_t)R[1];
    if (!c) return;
    if (n < 0) { set_error(SS_GL_INVALID_VALUE); return; }
    for (int32_t i = 0; i < n; i++) {
        uint32_t id = (uint32_t)ss_ld(R[2] + 4u * (uint64_t)i, 4);
        delete_object(kind, id);
        if (kind == GL_BUFFER) {
            if (c->array_buffer == id) c->array_buffer = 0;
            if (c->default_element_buffer == id) c->default_element_buffer = 0;
            for (unsigned j = 0; j < SS_GL_VERTEX_ARRAYS; j++)
                if (c->arrays[j].element_buffer == id) c->arrays[j].element_buffer = 0;
        } else {
            for (unsigned j = 0; j < sizeof c->texture / sizeof c->texture[0]; j++)
                if (c->texture[j] == id) c->texture[j] = 0;
        }
    }
}

void ss_imp_glGenBuffers(void) { gen_objects(GL_BUFFER); }
void ss_imp_glGenTextures(void) { gen_objects(GL_TEXTURE); }
void ss_imp_glDeleteBuffers(void) { delete_objects(GL_BUFFER); }
void ss_imp_glDeleteTextures(void) { delete_objects(GL_TEXTURE); }
void ss_imp_glDeleteShader(void) { delete_object(GL_SHADER, (uint32_t)R[1]); }
void ss_imp_glDeleteProgram(void) { delete_object(GL_PROGRAM, (uint32_t)R[1]); }

static uint32_t *framebuffer_slot(struct gl_context *c, uint32_t name) {
    for (unsigned i = 0; i < sizeof c->framebuffers / sizeof c->framebuffers[0]; i++)
        if (c->framebuffers[i] == name) return &c->framebuffers[i];
    return NULL;
}

void ss_imp_glGenFramebuffers(void) {
    struct gl_context *c = bound();
    int32_t n = (int32_t)R[1];
    if (!c) return;
    if (n < 0 || (n && !R[2])) { set_error(SS_GL_INVALID_VALUE); return; }
    for (int32_t i = 0; i < n; i++) {
        uint32_t *slot = framebuffer_slot(c, 0);
        if (!slot) { set_error(SS_GL_OUT_OF_MEMORY); return; }
        if (!(*slot = new_object(GL_FRAMEBUFFER, 0))) return;
        ss_st(R[2] + 4u * (uint64_t)i, 4, *slot);
    }
}

void ss_imp_glDeleteFramebuffers(void) {
    struct gl_context *c = bound();
    int32_t n = (int32_t)R[1];
    if (!c) return;
    if (n < 0 || (n && !R[2])) { set_error(SS_GL_INVALID_VALUE); return; }
    for (int32_t i = 0; i < n; i++) {
        uint32_t name = (uint32_t)ss_ld(R[2] + 4u * (uint64_t)i, 4);
        uint32_t *slot = name ? framebuffer_slot(c, name) : NULL;
        uint32_t a[] = {GL_FRAMEBUFFER, name};
        if (!slot || !rec_call(SS_GL_OP_DELETE, 2, a)) continue;
        *slot = 0;
        if (c->read_framebuffer == name) c->read_framebuffer = 0;
        if (c->draw_framebuffer == name) c->draw_framebuffer = 0;
    }
}

static int framebuffer_target_ok(uint32_t target) {
    if (target == GL_FRAMEBUFFER_TARGET || target == GL_READ_FRAMEBUFFER_TARGET || target == GL_DRAW_FRAMEBUFFER_TARGET) return 1;
    set_error(SS_GL_INVALID_ENUM);
    return 0;
}

void ss_imp_glBindFramebuffer(void) {
    struct gl_context *c = bound();
    uint32_t a[] = {(uint32_t)R[1], (uint32_t)R[2]};
    if (!c || !framebuffer_target_ok(a[0])) return;
    if (a[1] && !framebuffer_slot(c, a[1])) { set_error(SS_GL_INVALID_OPERATION); return; }
    if (!rec_call(SS_GL_OP_BIND_FRAMEBUFFER, 2, a)) return;
    if (a[0] != GL_READ_FRAMEBUFFER_TARGET) c->draw_framebuffer = a[1];
    if (a[0] != GL_DRAW_FRAMEBUFFER_TARGET) c->read_framebuffer = a[1];
}

void ss_imp_glGenRenderbuffers(void) { gen_objects(GL_RENDERBUFFER); }
void ss_imp_glDeleteRenderbuffers(void) {
    struct gl_context *c = bound();
    int32_t n = (int32_t)R[1];
    if (!c) return;
    if (n < 0 || (n && !R[2])) { set_error(SS_GL_INVALID_VALUE); return; }
    for (int32_t i = 0; i < n; i++) {
        uint32_t name = (uint32_t)ss_ld(R[2] + 4u * (uint64_t)i, 4);
        delete_object(GL_RENDERBUFFER, name);
        if (c->renderbuffer == name) c->renderbuffer = 0;
    }
}

void ss_imp_glBindRenderbuffer(void) {
    struct gl_context *c = bound();
    uint32_t name = (uint32_t)R[2];
    if (!c) return;
    if ((uint32_t)R[1] != GL_RENDERBUFFER_TARGET) { set_error(SS_GL_INVALID_ENUM); return; }
    if (rec_call(SS_GL_OP_BIND_RENDERBUFFER, 1, &name)) c->renderbuffer = name;
}

void ss_imp_glRenderbufferStorage(void) {
    struct gl_context *c = bound();
    uint32_t a[] = {(uint32_t)R[2], (uint32_t)R[8], (uint32_t)R[9]};
    if (!c) return;
    if ((uint32_t)R[1] != GL_RENDERBUFFER_TARGET) { set_error(SS_GL_INVALID_ENUM); return; }
    if (!c->renderbuffer) { set_error(SS_GL_INVALID_OPERATION); return; }
    if (a[1] > SS_GL_MAX_TEXTURE_SIZE || a[2] > SS_GL_MAX_TEXTURE_SIZE) { set_error(SS_GL_INVALID_VALUE); return; }
    rec_call(SS_GL_OP_RENDERBUFFER_STORAGE, 3, a);
}

static int attachment_target_ok(struct gl_context *c, uint32_t target, uint32_t object_target, uint32_t expected) {
    if (!c || !framebuffer_target_ok(target)) return 0;
    if (object_target != expected) { set_error(SS_GL_INVALID_ENUM); return 0; }
    if (!(target == GL_READ_FRAMEBUFFER_TARGET ? c->read_framebuffer : c->draw_framebuffer)) {
        set_error(SS_GL_INVALID_OPERATION);
        return 0;
    }
    return 1;
}

void ss_imp_glFramebufferTexture2D(void) {
    uint32_t a[] = {(uint32_t)R[1], (uint32_t)R[2], (uint32_t)R[9], (uint32_t)stack_arg(4)};
    if (attachment_target_ok(bound(), a[0], (uint32_t)R[8], 0x0DE1u)) rec_call(SS_GL_OP_FRAMEBUFFER_TEXTURE, 4, a);
}

void ss_imp_glFramebufferRenderbuffer(void) {
    uint32_t a[] = {(uint32_t)R[1], (uint32_t)R[2], (uint32_t)R[9]};
    if (attachment_target_ok(bound(), a[0], (uint32_t)R[8], GL_RENDERBUFFER_TARGET)) rec_call(SS_GL_OP_FRAMEBUFFER_RENDERBUFFER, 3, a);
}

void ss_imp_glBlitFramebuffer(void) {
    struct gl_context *c = bound();
    if (!c) return;
    uint32_t a[10] = {(uint32_t)R[1], (uint32_t)R[2], (uint32_t)R[8], (uint32_t)R[9]};
    for (unsigned i = 4; i < 10; i++) a[i] = (uint32_t)stack_arg(i);
    if (a[8] & ~(0x4000u | 0x0100u | 0x0400u)) { set_error(SS_GL_INVALID_VALUE); return; }
    if (a[9] != 0x2600u && a[9] != 0x2601u) { set_error(SS_GL_INVALID_ENUM); return; }
    if (!c->read_framebuffer || !c->draw_framebuffer) record_surface(c, 0);
    rec_call(SS_GL_OP_BLIT_FRAMEBUFFER, 10, a);
}

void ss_imp_glDrawBuffers(void) {
    uint32_t a[4], n = (uint32_t)R[1]; /* WebGL2 guarantees four draw buffers. */
    if (!bound()) return;
    if (n > 4 || (n && !R[2])) { set_error(SS_GL_INVALID_VALUE); return; }
    for (uint32_t i = 0; i < n; i++) a[i] = (uint32_t)ss_ld(R[2] + 4u * i, 4);
    rec_call(SS_GL_OP_DRAW_BUFFERS, n, a);
}

void ss_imp_glReadBuffer(void) {
    uint32_t mode = (uint32_t)R[1];
    rec_call(SS_GL_OP_READ_BUFFER, 1, &mode);
}

static struct gl_vertex_array *vertex_array_find(struct gl_context *c, uint32_t name) {
    for (unsigned i = 0; name && i < SS_GL_VERTEX_ARRAYS; i++)
        if (c->arrays[i].name == name) return &c->arrays[i];
    return NULL;
}

/* The element array binding is that of the bound vertex array; name 0 has its own (vertex_array_find returns NULL for it). */
static uint32_t *element_binding(struct gl_context *c) {
    struct gl_vertex_array *v = vertex_array_find(c, c->vertex_array);
    return v ? &v->element_buffer : &c->default_element_buffer;
}

static uint32_t *buffer_binding(struct gl_context *c, uint32_t target) {
    switch (target) {
    case 0x8892: return &c->array_buffer;
    case 0x8893: return element_binding(c);
    default: set_error(SS_GL_INVALID_ENUM); return NULL;
    }
}

void ss_imp_glBindBuffer(void) {
    struct gl_context *c = bound();
    uint32_t a[] = {(uint32_t)R[1], (uint32_t)R[2]};
    uint32_t *b = c ? buffer_binding(c, a[0]) : NULL;
    if (b && rec_call(SS_GL_OP_BIND_BUFFER, 2, a)) *b = a[1];
}

void ss_imp_glBufferData(void) {
    struct gl_context *c = bound();
    uint32_t a[] = {(uint32_t)R[1], (uint32_t)R[2], (uint32_t)R[9], UINT32_MAX};
    uint32_t *b = c ? buffer_binding(c, a[0]) : NULL;
    if (!b) return;
    if ((int64_t)R[2] < 0 || R[2] > INT32_MAX) { set_error(SS_GL_INVALID_VALUE); return; }
    if (!*b) { set_error(SS_GL_INVALID_OPERATION); return; }
    if (a[2] != 0x88E0u && a[2] != 0x88E4u && a[2] != 0x88E8u) {
        set_error(SS_GL_INVALID_ENUM);
        return;
    }
    if (copy_input(R[8], a[1], &a[3])) rec_call(SS_GL_OP_BUFFER_DATA, 4, a);
}

/* The producer checks the wire range; WebGL2 validates it against the buffer allocation. */
void ss_imp_glBufferSubData(void) {
    struct gl_context *c = bound();
    uint32_t a[] = {(uint32_t)R[1], (uint32_t)R[2], (uint32_t)R[8], UINT32_MAX};
    uint32_t *b = c ? buffer_binding(c, a[0]) : NULL;
    if (!b) return;
    if ((int64_t)R[2] < 0 || (int64_t)R[8] < 0 || R[2] > INT32_MAX || R[8] > INT32_MAX) { set_error(SS_GL_INVALID_VALUE); return; }
    if (!*b) { set_error(SS_GL_INVALID_OPERATION); return; }
    if (!R[8]) return;
    if (!R[9]) { set_error(SS_GL_INVALID_VALUE); return; }
    if (copy_input(R[9], a[2], &a[3])) rec_call(SS_GL_OP_BUFFER_SUB_DATA, 4, a);
}

/* Vertex array objects. A name comes from NEW (kind GL_VERTEX_ARRAY) and is kept in this context's table. The reader keeps one WebGL2 VAO per
 * name, and the attribute records that follow apply to the VAO bound at that point of the stream (ss_opengl.h). */
static struct gl_vertex_array *vertex_array_free(struct gl_context *c) {
    for (unsigned i = 0; i < SS_GL_VERTEX_ARRAYS; i++)
        if (!c->arrays[i].name) return &c->arrays[i];
    return NULL;
}

void ss_imp_glGenVertexArrays(void) {
    struct gl_context *c = bound();
    int32_t n = (int32_t)R[1];
    if (!c) return;
    if (n < 0) { set_error(SS_GL_INVALID_VALUE); return; }
    for (int32_t i = 0; i < n; i++) {
        struct gl_vertex_array *slot = vertex_array_free(c);
        uint32_t name;
        if (!slot) { set_error(SS_GL_OUT_OF_MEMORY); return; }
        name = new_object(GL_VERTEX_ARRAY, 0);
        if (!name) return;
        slot->name = name;
        slot->bound = 0;
        ss_st(R[2] + 4u * (uint64_t)i, 4, name);
    }
}

void ss_imp_glBindVertexArray(void) {
    struct gl_context *c = bound();
    uint32_t a[] = {(uint32_t)R[1]};
    struct gl_vertex_array *v = NULL;
    if (!c) return;
    if (a[0]) {
        v = vertex_array_find(c, a[0]);
        if (!v) { set_error(SS_GL_INVALID_OPERATION); return; }
    }
    if (rec_call(SS_GL_OP_BIND_VERTEX_ARRAY, 1, a)) {
        c->vertex_array = a[0];
        if (v) v->bound = 1;
    }
}

/* Deleting the bound vertex array binds the default one. A name that is not generated, and 0, are ignored. */
void ss_imp_glDeleteVertexArrays(void) {
    struct gl_context *c = bound();
    int32_t n = (int32_t)R[1];
    if (!c) return;
    if (n < 0) { set_error(SS_GL_INVALID_VALUE); return; }
    for (int32_t i = 0; i < n; i++) {
        uint32_t name = (uint32_t)ss_ld(R[2] + 4u * (uint64_t)i, 4);
        struct gl_vertex_array *v = vertex_array_find(c, name);
        uint32_t a[] = {GL_VERTEX_ARRAY, name};
        if (v && rec_call(SS_GL_OP_DELETE, 2, a)) {
            v->name = 0;
            v->bound = 0;
            v->element_buffer = 0;
            if (c->vertex_array == name) c->vertex_array = 0;
        }
    }
}

void ss_imp_glIsVertexArray(void) {
    struct gl_context *c = bound();
    struct gl_vertex_array *v = c ? vertex_array_find(c, (uint32_t)R[1]) : NULL;
    R[0] = v && v->bound;
}

void ss_imp_glCreateShader(void) {
    uint32_t type = (uint32_t)R[1];
    R[0] = 0;
    if (type != 0x8B30u && type != 0x8B31u) { set_error(SS_GL_INVALID_ENUM); return; }
    R[0] = new_object(GL_SHADER, type);
}

void ss_imp_glCreateProgram(void) { R[0] = new_object(GL_PROGRAM, 0); }

/* Return max+1 for unterminated input. */
static uint32_t guest_length(uint64_t src, uint32_t max) {
    uint32_t n;
    for (n = 0; n < max; n++) if (ss_ld(src + n, 1) == 0) return n;
    return max + 1u;
}

void ss_imp_glShaderSource(void) {
    uint32_t a[] = {(uint32_t)R[1], 0, UINT32_MAX};
    int32_t count = (int32_t)R[2];
    uint32_t lengths[256];
    uint8_t *out;
    if (!bound()) return;
    if (count < 0 || count > 256 || (count > 0 && !R[8])) { set_error(SS_GL_INVALID_VALUE); return; }
    for (int32_t i = 0; i < count; i++) {
        uint64_t src = ss_ld(R[8] + 8u * (uint64_t)i, 8);
        int32_t len = R[9] ? (int32_t)ss_ld(R[9] + 4u * (uint64_t)i, 4) : -1;
        uint32_t room = SS_GL_PAYLOAD_BYTES - a[1];
        if (!src) { set_error(SS_GL_INVALID_VALUE); return; }
        lengths[i] = len < 0 ? guest_length(src, room) : (uint32_t)len;
        if (lengths[i] > room) { set_error(SS_GL_OUT_OF_MEMORY); return; }
        a[1] += lengths[i];
    }
    if (a[1]) {
        out = payload_reserve(a[1], &a[2]);
        if (!out) return;
        for (int32_t i = 0; i < count; i++) {
            uint64_t src = ss_ld(R[8] + 8u * (uint64_t)i, 8);
            if (lengths[i]) memcpy(out, (const void *)ss_addr(src, lengths[i], 0), lengths[i]);
            out += lengths[i];
        }
    }
    rec_call(SS_GL_OP_SHADER_SOURCE, 3, a);
}

static void reg_call(uint32_t op, uint32_t count) {
    uint32_t a[] = {(uint32_t)R[1], (uint32_t)R[2], (uint32_t)R[8], (uint32_t)R[9]};
    rec_call(op, count, a);
}

static int stencil_op_ok(uint32_t op) {
    return !op || (op >= 0x1E00u && op <= 0x1E03u) || op == 0x150Au || op == 0x8507u || op == 0x8508u;
}

static void raster_call(uint32_t key, uint32_t x, uint32_t y, uint32_t z, uint32_t w) {
    uint32_t a[] = {key, x, y, z, w};
    if (((key == SS_GL_DEPTH_FUNC || key == SS_GL_STENCIL_FUNC) && (x < 0x0200u || x > 0x0207u)) ||
        (key == SS_GL_CULL_MODE && x != 0x0404u && x != 0x0405u && x != 0x0408u) ||
        (key == SS_GL_FRONT_FACE && x != 0x0900u && x != 0x0901u) ||
        (key == SS_GL_STENCIL_OP && (!stencil_op_ok(x) || !stencil_op_ok(y) || !stencil_op_ok(z)))) {
        set_error(SS_GL_INVALID_ENUM);
        return;
    }
    rec_call(SS_GL_OP_RASTER, 5, a);
}

void ss_imp_glColorMask(void) { raster_call(SS_GL_COLOR_MASK, (uint8_t)R[1] != 0, (uint8_t)R[2] != 0, (uint8_t)R[8] != 0, (uint8_t)R[9] != 0); }
void ss_imp_glDepthMask(void) { raster_call(SS_GL_DEPTH_MASK, (uint8_t)R[1] != 0, 0, 0, 0); }
void ss_imp_glDepthFunc(void) { raster_call(SS_GL_DEPTH_FUNC, (uint32_t)R[1], 0, 0, 0); }
void ss_imp_glCullFace(void) { raster_call(SS_GL_CULL_MODE, (uint32_t)R[1], 0, 0, 0); }
void ss_imp_glFrontFace(void) { raster_call(SS_GL_FRONT_FACE, (uint32_t)R[1], 0, 0, 0); }
void ss_imp_glStencilFunc(void) { raster_call(SS_GL_STENCIL_FUNC, (uint32_t)R[1], (uint32_t)R[2], (uint32_t)R[8], 0); }
void ss_imp_glStencilOp(void) { raster_call(SS_GL_STENCIL_OP, (uint32_t)R[1], (uint32_t)R[2], (uint32_t)R[8], 0); }
void ss_imp_glStencilMask(void) { raster_call(SS_GL_STENCIL_MASK, (uint32_t)R[1], 0, 0, 0); }
void ss_imp_glClearDepth(void) {
    double d = X[0].f64[0];
    raster_call(SS_GL_CLEAR_DEPTH, float_bits((float)(d < 0 ? 0 : d > 1 ? 1 : d)), 0, 0, 0);
}
void ss_imp_glClearStencil(void) { raster_call(SS_GL_CLEAR_STENCIL, (uint32_t)R[1], 0, 0, 0); }

static void attrib_value(unsigned n) {
    uint32_t a[] = {(uint32_t)R[1], 0, 0, 0, float_bits(1.0f)};
    if (a[0] >= 16) { set_error(SS_GL_INVALID_VALUE); return; }
    for (unsigned i = 1; i <= n && i < 4; i++) a[i] = float_bits(X[i].f32[0]);
    if (n == 4) a[4] = (uint32_t)stack_arg(4);
    rec_call(SS_GL_OP_ATTRIB_VALUE, 5, a);
}
void ss_imp_glVertexAttrib1f(void) { attrib_value(1); }
void ss_imp_glVertexAttrib2f(void) { attrib_value(2); }
void ss_imp_glVertexAttrib3f(void) { attrib_value(3); }
void ss_imp_glVertexAttrib4f(void) { attrib_value(4); }

void ss_imp_glCompileShader(void) { reg_call(SS_GL_OP_COMPILE, 1); }
void ss_imp_glAttachShader(void) { reg_call(SS_GL_OP_ATTACH, 2); }
void ss_imp_glDetachShader(void) { reg_call(SS_GL_OP_DETACH, 2); }
void ss_imp_glLinkProgram(void) { reg_call(SS_GL_OP_LINK, 1); }

void ss_imp_glBindAttribLocation(void) {
    uint32_t a[] = {(uint32_t)R[1], (uint32_t)R[2], 0, UINT32_MAX};
    if (!bound()) return;
    if (a[1] >= 16 || !R[8]) { set_error(SS_GL_INVALID_VALUE); return; }
    a[2] = guest_length(R[8], 1024);
    if (!a[2] || a[2] > 1024) { set_error(SS_GL_INVALID_VALUE); return; }
    if (copy_input(R[8], a[2], &a[3])) rec_call(SS_GL_OP_BIND_ATTRIB_LOCATION, 4, a);
}

void ss_imp_glUseProgram(void) {
    struct gl_context *c = bound();
    uint32_t a = (uint32_t)R[1];
    if (c && rec_call(SS_GL_OP_USE, 1, &a)) c->program = a;
}

/* Virtual locations let the guest submit the first draw without waiting for a browser link.
 * The renderer resolves the name after LINK; an inactive uniform is a no-op on replay. */
void ss_imp_glGetUniformLocation(void) {
    uint32_t a[] = {(uint32_t)R[1], next_uniform, 0, UINT32_MAX};
    R[0] = UINT32_MAX;
    if (!bound() || !R[2] || !a[0]) return;
    a[2] = guest_length(R[2], 1024);
    if (!a[2] || a[2] > 1024 || (a[2] >= 3 && ss_ld(R[2], 3) == 0x5f6c67u)) return;
    if (copy_input(R[2], a[2], &a[3]) && rec_call(SS_GL_OP_UNIFORM_LOCATION, 4, a)) R[0] = next_uniform++;
}

static void uniform_data(uint32_t type, uint32_t cols, uint32_t rows, int32_t count, uint32_t transpose, uint64_t data) {
    struct gl_context *c = bound();
    uint32_t a[] = {(uint32_t)R[1], type, cols, rows, (uint32_t)count, transpose, UINT32_MAX};
    uint32_t stride = cols * rows * 4u;
    if (!c || (int32_t)R[1] == -1) return;
    if (count < 0 || (count && !data)) { set_error(SS_GL_INVALID_VALUE); return; }
    if (!count) return;
    if (!c->program) { set_error(SS_GL_INVALID_OPERATION); return; }
    if ((uint32_t)count > SS_GL_PAYLOAD_BYTES / stride) { set_error(SS_GL_OUT_OF_MEMORY); return; }
    if (copy_input(data, (uint32_t)count * stride, &a[6])) rec_call(SS_GL_OP_UNIFORM, 7, a);
}

/* Scalar arguments use the x64 slot corresponding to their position, not a packed float register list. */
static void uniform_scalar(uint32_t type, uint32_t n) {
    uint32_t a[] = {(uint32_t)R[1], type, n, 1, 1, 0, UINT32_MAX};
    uint32_t v[4];
    uint8_t *dest;
    struct gl_context *c = bound();
    if (!c || (int32_t)R[1] == -1) return;
    if (!c->program) { set_error(SS_GL_INVALID_OPERATION); return; }
    v[0] = type == GL_UNIFORM_FLOAT ? float_bits(X[1].f32[0]) : (uint32_t)R[2];
    v[1] = type == GL_UNIFORM_FLOAT ? float_bits(X[2].f32[0]) : (uint32_t)R[8];
    v[2] = type == GL_UNIFORM_FLOAT ? float_bits(X[3].f32[0]) : (uint32_t)R[9];
    if (n == 4) v[3] = (uint32_t)stack_arg(4);
    dest = payload_reserve(n * 4u, &a[6]);
    if (!dest) return;
    memcpy(dest, v, n * 4u);
    rec_call(SS_GL_OP_UNIFORM, 7, a);
}

#define SS_GL_UNIFORMS(n, suffix, kind) \
    void ss_imp_glUniform##n##suffix(void) { uniform_scalar(kind, n); } \
    void ss_imp_glUniform##n##suffix##v(void) { uniform_data(kind, n, 1, (int32_t)R[2], 0, R[8]); }
SS_GL_UNIFORMS(1, f, GL_UNIFORM_FLOAT)
SS_GL_UNIFORMS(2, f, GL_UNIFORM_FLOAT)
SS_GL_UNIFORMS(3, f, GL_UNIFORM_FLOAT)
SS_GL_UNIFORMS(4, f, GL_UNIFORM_FLOAT)
SS_GL_UNIFORMS(1, i, GL_UNIFORM_INT)
SS_GL_UNIFORMS(2, i, GL_UNIFORM_INT)
SS_GL_UNIFORMS(3, i, GL_UNIFORM_INT)
SS_GL_UNIFORMS(4, i, GL_UNIFORM_INT)
SS_GL_UNIFORMS(1, ui, GL_UNIFORM_UINT)
SS_GL_UNIFORMS(2, ui, GL_UNIFORM_UINT)
SS_GL_UNIFORMS(3, ui, GL_UNIFORM_UINT)
SS_GL_UNIFORMS(4, ui, GL_UNIFORM_UINT)
#undef SS_GL_UNIFORMS

#define SS_GL_MATRIX(name, cols, rows) \
    void ss_imp_glUniformMatrix##name##fv(void) { uniform_data(GL_UNIFORM_MATRIX, cols, rows, (int32_t)R[2], (uint8_t)R[8] != 0, R[9]); }
SS_GL_MATRIX(2, 2, 2)
SS_GL_MATRIX(3, 3, 3)
SS_GL_MATRIX(4, 4, 4)
SS_GL_MATRIX(2x3, 2, 3)
SS_GL_MATRIX(2x4, 2, 4)
SS_GL_MATRIX(3x2, 3, 2)
SS_GL_MATRIX(3x4, 3, 4)
SS_GL_MATRIX(4x2, 4, 2)
SS_GL_MATRIX(4x3, 4, 3)
#undef SS_GL_MATRIX

void ss_imp_glActiveTexture(void) {
    struct gl_context *c = bound();
    uint32_t unit = (uint32_t)R[1] - 0x84C0u;
    if (!c) return;
    if (unit >= sizeof c->texture / sizeof c->texture[0]) { set_error(SS_GL_INVALID_ENUM); return; }
    if (rec_call(SS_GL_OP_ACTIVE_TEXTURE, 1, &unit)) c->active_texture = unit;
}

/* Phase 1 supports GL_UNPACK_ALIGNMENT only. GL_PACK_ALIGNMENT (0x0D05) is refused with GL_INVALID_ENUM, because glReadPixels is not in Phase 1
 * either: the pack alignment would have no effect, and an accepted value would hide that. */
void ss_imp_glPixelStorei(void) {
    struct gl_context *c = bound();
    uint32_t n = (uint32_t)R[2];
    if (!c) return;
    if ((uint32_t)R[1] != 0x0CF5u) { set_error(SS_GL_INVALID_ENUM); return; }
    if (n != 1 && n != 2 && n != 4 && n != 8) { set_error(SS_GL_INVALID_VALUE); return; }
    if (rec_call(SS_GL_OP_UNPACK_ALIGNMENT, 1, &n)) c->unpack = n;
}

void ss_imp_glBindTexture(void) {
    struct gl_context *c = bound();
    uint32_t a[] = {(uint32_t)R[1], (uint32_t)R[2]};
    if (!c) return;
    if (a[0] != 0x0DE1u) { set_error(SS_GL_INVALID_ENUM); return; }
    if (rec_call(SS_GL_OP_BIND_TEXTURE, 2, a)) c->texture[c->active_texture] = a[1];
}

static void texture_image(int sub) {
    struct gl_context *c = bound();
    uint32_t a[9], bpp;
    uint64_t row, size, src;
    if (!c) return;
    a[0] = (uint32_t)R[1]; a[1] = (uint32_t)R[2]; a[2] = (uint32_t)R[8]; a[3] = (uint32_t)R[9];
    for (unsigned i = 4; i < 8; i++) a[i] = (uint32_t)stack_arg(i);
    src = stack_arg(8);
    if (a[0] != 0x0DE1u) { set_error(SS_GL_INVALID_ENUM); return; }
    if (!c->texture[c->active_texture]) { set_error(SS_GL_INVALID_OPERATION); return; }
    /* Both commands use width/height at words 4/5 after normalizing TexImage2D's border. */
    if (!sub) {
        if (a[5]) { set_error(SS_GL_INVALID_VALUE); return; }
        a[5] = a[4]; a[4] = a[3]; a[3] = 0;
    }
    if ((int32_t)a[1] < 0 || a[4] > SS_GL_MAX_TEXTURE_SIZE || a[5] > SS_GL_MAX_TEXTURE_SIZE || (sub && (!src || a[2] > INT32_MAX || a[3] > INT32_MAX))) {
        set_error(SS_GL_INVALID_VALUE); return;
    }
    switch (a[6]) {
    case 0x1903u: bpp = 1; break; /* RED */
    case 0x8227u: bpp = 2; break; /* RG */
    case 0x1907u: bpp = 3; break; /* RGB */
    case 0x1908u: bpp = 4; break; /* RGBA */
    case 0x1902u: case 0x84F9u: bpp = 0; break; /* DEPTH_COMPONENT / DEPTH_STENCIL, sized by the type */
    default: set_error(SS_GL_INVALID_ENUM); return;
    }
    switch (a[7]) {
    case 0x1401u: /* UNSIGNED_BYTE */
        if (!bpp) { set_error(SS_GL_INVALID_OPERATION); return; }
        break;
    case 0x1403u: case 0x1405u: /* UNSIGNED_SHORT, UNSIGNED_INT (depth) */
        if (a[6] != 0x1902u) { set_error(SS_GL_INVALID_OPERATION); return; }
        bpp = a[7] == 0x1403u ? 2 : 4;
        break;
    case 0x84FAu: /* UNSIGNED_INT_24_8 */
        if (a[6] != 0x84F9u) { set_error(SS_GL_INVALID_OPERATION); return; }
        bpp = 4;
        break;
    case 0x8363u: /* UNSIGNED_SHORT_5_6_5: RGB only */
        if (a[6] != 0x1907u) { set_error(SS_GL_INVALID_OPERATION); return; }
        bpp = 2;
        break;
    case 0x8033u: /* UNSIGNED_SHORT_4_4_4_4: RGBA only */
    case 0x8034u: /* UNSIGNED_SHORT_5_5_5_1: RGBA only */
        if (a[6] != 0x1908u) { set_error(SS_GL_INVALID_OPERATION); return; }
        bpp = 2;
        break;
    default: set_error(SS_GL_INVALID_ENUM); return;
    }
    if (sub && (!a[4] || !a[5])) return; /* an empty sub-image changes nothing and has no payload to record (ss_opengl.h) */
    row = (uint64_t)a[4] * bpp;
    size = a[5] ? ((row + c->unpack - 1u) & ~((uint64_t)c->unpack - 1u)) * (a[5] - 1u) + row : 0;
    if (src && size > SS_GL_PAYLOAD_BYTES) { set_error(SS_GL_OUT_OF_MEMORY); return; }
    if (copy_input(src, src ? (uint32_t)size : 0, &a[8])) rec_call(sub ? SS_GL_OP_TEX_SUB_IMAGE : SS_GL_OP_TEX_IMAGE, 9, a);
}

void ss_imp_glTexImage2D(void) { texture_image(0); }
void ss_imp_glTexSubImage2D(void) { texture_image(1); }
void ss_imp_glTexParameteri(void) {
    if ((uint32_t)R[1] != 0x0DE1u) { set_error(SS_GL_INVALID_ENUM); return; }
    reg_call(SS_GL_OP_TEX_PARAMETER, 3);
}

/* LOD limits take floats; WebGL2 cannot set the desktop LOD bias. */
void ss_imp_glTexParameterf(void) {
    struct gl_context *c = bound();
    float p = X[2].f32[0];
    uint32_t a[3] = {(uint32_t)R[1], (uint32_t)R[2], 0};
    if (!c) return;
    if (a[0] != 0x0DE1u) { set_error(SS_GL_INVALID_ENUM); return; }
    if (a[1] == 0x8501u) { set_error(SS_GL_INVALID_ENUM); return; }
    if (a[1] == 0x813Au || a[1] == 0x813Bu) {
        a[2] = float_bits(p);
        rec_call(SS_GL_OP_TEX_PARAMETER_FLOAT, 3, a);
        return;
    }
    if (!(p >= -2147483648.0f && p < 2147483648.0f) || p != (float)(int32_t)p) { set_error(SS_GL_INVALID_VALUE); return; }
    a[2] = (uint32_t)(int32_t)p;
    rec_call(SS_GL_OP_TEX_PARAMETER, 3, a);
}

/* opengl32!glGenerateMipmap: void f(GLenum target ecx). The texture bound to the active unit is the one made. */
void ss_imp_glGenerateMipmap(void) {
    struct gl_context *c = bound();
    uint32_t target = (uint32_t)R[1];
    if (!c) return;
    if (target != 0x0DE1u) { set_error(SS_GL_INVALID_ENUM); return; }
    if (!c->texture[c->active_texture]) { set_error(SS_GL_INVALID_OPERATION); return; }
    rec_call(SS_GL_OP_GENERATE_MIPMAP, 1, &target);
}

void ss_imp_glVertexAttribPointer(void) {
    struct gl_context *c = bound();
    uint32_t a[6] = {(uint32_t)R[1], (uint32_t)R[2], (uint32_t)R[8], (uint8_t)R[9] != 0};
    if (!c) return;
    a[4] = (uint32_t)stack_arg(4);
    if (a[0] >= 16 || a[1] < 1 || a[1] > 4 || a[4] > 255 || stack_arg(5) > INT32_MAX) { set_error(SS_GL_INVALID_VALUE); return; }
    if (!c->array_buffer) { set_error(SS_GL_INVALID_OPERATION); return; }
    a[5] = (uint32_t)stack_arg(5);
    rec_call(SS_GL_OP_ATTRIB_POINTER, 6, a);
}

static void enable_attrib(uint32_t enabled) {
    uint32_t a[] = {(uint32_t)R[1], enabled};
    if (a[0] >= 16) { set_error(SS_GL_INVALID_VALUE); return; }
    rec_call(SS_GL_OP_ATTRIB_ENABLE, 2, a);
}

void ss_imp_glEnableVertexAttribArray(void) { enable_attrib(1); }
void ss_imp_glDisableVertexAttribArray(void) { enable_attrib(0); }

/* opengl32!glVertexAttribDivisor: void f(GLuint index ecx, GLuint divisor edx). The divisor is vertex array state, like the attribute's enable. */
void ss_imp_glVertexAttribDivisor(void) {
    uint32_t a[] = {(uint32_t)R[1], (uint32_t)R[2]};
    if (!bound()) return;
    if (a[0] >= 16) { set_error(SS_GL_INVALID_VALUE); return; }
    rec_call(SS_GL_OP_VERTEX_ATTRIB_DIVISOR, 2, a);
}

void ss_imp_glDrawArrays(void) {
    struct gl_context *c = bound();
    if (!c) return;
    if ((uint32_t)R[1] > 6) { set_error(SS_GL_INVALID_ENUM); return; }
    if ((int32_t)R[2] < 0 || (int32_t)R[8] < 0) { set_error(SS_GL_INVALID_VALUE); return; }
    if (!c->program) { set_error(SS_GL_INVALID_OPERATION); return; }
    record_surface(c, 0);
    reg_call(SS_GL_OP_DRAW_ARRAYS, 3);
}

void ss_imp_glDrawElements(void) {
    struct gl_context *c = bound();
    uint32_t type = (uint32_t)R[8];
    if (!c) return;
    if ((uint32_t)R[1] > 6 || (type != 0x1401u && type != 0x1403u && type != 0x1405u)) { set_error(SS_GL_INVALID_ENUM); return; }
    if ((int32_t)R[2] < 0 || R[9] > INT32_MAX) { set_error(SS_GL_INVALID_VALUE); return; }
    if (!c->program || !*element_binding(c)) { set_error(SS_GL_INVALID_OPERATION); return; }
    record_surface(c, 0);
    reg_call(SS_GL_OP_DRAW_ELEMENTS, 4);
}

/* opengl32!glDrawArraysInstanced: void f(GLenum mode ecx, GLint first edx, GLsizei count r8d, GLsizei primcount r9d). */
void ss_imp_glDrawArraysInstanced(void) {
    struct gl_context *c = bound();
    if (!c) return;
    if ((uint32_t)R[1] > 6) { set_error(SS_GL_INVALID_ENUM); return; }
    if ((int32_t)R[2] < 0 || (int32_t)R[8] < 0 || (int32_t)R[9] < 0) { set_error(SS_GL_INVALID_VALUE); return; }
    if (!c->program) { set_error(SS_GL_INVALID_OPERATION); return; }
    record_surface(c, 0);
    reg_call(SS_GL_OP_DRAW_ARRAYS_INSTANCED, 4);
}

/* opengl32!glDrawElementsInstanced: void f(GLenum mode ecx, GLsizei count edx, GLenum type r8d, const void *indices r9, GLsizei primcount [stack]). */
void ss_imp_glDrawElementsInstanced(void) {
    struct gl_context *c = bound();
    uint32_t type = (uint32_t)R[8];
    uint32_t a[] = {(uint32_t)R[1], (uint32_t)R[2], type, (uint32_t)R[9], (uint32_t)stack_arg(4)};
    if (!c) return;
    if ((uint32_t)R[1] > 6 || (type != 0x1401u && type != 0x1403u && type != 0x1405u)) { set_error(SS_GL_INVALID_ENUM); return; }
    if ((int32_t)R[2] < 0 || R[9] > INT32_MAX || (int32_t)a[4] < 0) { set_error(SS_GL_INVALID_VALUE); return; }
    if (!c->program || !*element_binding(c)) { set_error(SS_GL_INVALID_OPERATION); return; }
    record_surface(c, 0);
    rec_call(SS_GL_OP_DRAW_ELEMENTS_INSTANCED, 5, a);
}

/* The integer state of pname (glGetIntegerv and its siblings): the n values are put in v. 0 when the runtime does not answer the name. */
static uint32_t raster_value(struct gl_context *c, uint32_t key, uint32_t i, uint32_t fallback) {
    uint32_t len, value;
    const uint8_t *record = ss_gl_state_get(c->raster, SS_GL_OP_RASTER, key, &len);
    if (!record || len < (3u + i) * 4u) return fallback;
    memcpy(&value, record + (2u + i) * 4u, 4);
    return value;
}

static int integer_state(struct gl_context *c, uint32_t pname, uint32_t v[4], uint32_t *n) {
    *n = 1;
    switch (pname) {
    case 0x0BA2u: case 0x0C10u: { /* VIEWPORT, SCISSOR_BOX */
        int viewport = pname == 0x0BA2u;
        const int32_t *r = viewport ? c->viewport : c->scissor;
        memset(v, 0, 4 * sizeof v[0]);
        if (viewport ? c->viewport_set : c->scissor_set) memcpy(v, r, 4 * sizeof v[0]);
        else {
            ss_win_dcq win;
            if (drawable_info(c->drawable, &win)) { v[2] = (uint32_t)win.cx; v[3] = (uint32_t)win.cy; }
        }
        *n = 4;
        break;
    }
    case 0x0D33u: v[0] = SS_GL_MAX_TEXTURE_SIZE; break; /* MAX_TEXTURE_SIZE: texture_image refuses a larger texture */
    case 0x0D3Au: v[0] = v[1] = SS_GL_MAX_TEXTURE_SIZE; *n = 2; break; /* MAX_VIEWPORT_DIMS */
    case 0x8869u: v[0] = 16; break; /* MAX_VERTEX_ATTRIBS */
    case 0x8872u: case 0x8B4Du: v[0] = 8; break; /* supported texture units */
    case 0x8894u: v[0] = c->array_buffer; break;
    case 0x8895u: v[0] = *element_binding(c); break; /* ELEMENT_ARRAY_BUFFER_BINDING: of the bound vertex array */
    case 0x8069u: v[0] = c->texture[c->active_texture]; break;
    case 0x84E0u: v[0] = 0x84C0u + c->active_texture; break;
    case 0x0CF5u: v[0] = c->unpack; break;
    case 0x8B8Du: v[0] = c->program; break;
    case 0x85B5u: v[0] = c->vertex_array; break; /* VERTEX_ARRAY_BINDING */
    case 0x8CA6u: v[0] = c->draw_framebuffer; break;
    case 0x8CAAu: v[0] = c->read_framebuffer; break;
    case 0x8CA7u: v[0] = c->renderbuffer; break;
    case 0x84E8u: v[0] = SS_GL_MAX_TEXTURE_SIZE; break; /* MAX_RENDERBUFFER_SIZE */
    case 0x8824u: case 0x8CDFu: v[0] = 4; break; /* MAX_DRAW_BUFFERS, MAX_COLOR_ATTACHMENTS */
    case 0x821Bu: v[0] = SS_GL_MAJOR_VERSION; break; /* MAJOR_VERSION */
    case 0x821Cu: v[0] = SS_GL_MINOR_VERSION; break; /* MINOR_VERSION */
    case 0x821Du: v[0] = SS_GL_NUM_EXTENSIONS; break; /* NUM_EXTENSIONS */
    case 0x821Eu: v[0] = c->flags; break; /* CONTEXT_FLAGS */
    case 0x9126u: v[0] = c->profile; break; /* CONTEXT_PROFILE_MASK */
    case 0x0C23u: /* COLOR_WRITEMASK */
        for (uint32_t i = 0; i < 4; i++) v[i] = raster_value(c, SS_GL_COLOR_MASK, i, 1);
        *n = 4;
        break;
    case 0x0B72u: v[0] = raster_value(c, SS_GL_DEPTH_MASK, 0, 1); break;
    case 0x0B74u: v[0] = raster_value(c, SS_GL_DEPTH_FUNC, 0, 0x0201u); break;
    case 0x0B45u: v[0] = raster_value(c, SS_GL_CULL_MODE, 0, 0x0405u); break;
    case 0x0B46u: v[0] = raster_value(c, SS_GL_FRONT_FACE, 0, 0x0901u); break;
    case 0x0B92u: case 0x8800u: v[0] = raster_value(c, SS_GL_STENCIL_FUNC, 0, 0x0207u); break;
    case 0x0B97u: case 0x8CA3u: v[0] = raster_value(c, SS_GL_STENCIL_FUNC, 1, 0); break;
    case 0x0B93u: case 0x8CA4u: v[0] = raster_value(c, SS_GL_STENCIL_FUNC, 2, UINT32_MAX); break;
    case 0x0B94u: case 0x8801u: v[0] = raster_value(c, SS_GL_STENCIL_OP, 0, 0x1E00u); break;
    case 0x0B95u: case 0x8802u: v[0] = raster_value(c, SS_GL_STENCIL_OP, 1, 0x1E00u); break;
    case 0x0B96u: case 0x8803u: v[0] = raster_value(c, SS_GL_STENCIL_OP, 2, 0x1E00u); break;
    case 0x0B98u: case 0x8CA5u: v[0] = raster_value(c, SS_GL_STENCIL_MASK, 0, UINT32_MAX); break;
    case 0x0B91u: v[0] = raster_value(c, SS_GL_CLEAR_STENCIL, 0, 0); break;
    default: return 0;
    }
    return 1;
}

void ss_imp_glGetIntegerv(void) {
    struct gl_context *c = bound();
    uint32_t v[4], n;
    if (!c || !R[2]) return;
    if (!integer_state(c, (uint32_t)R[1], v, &n)) { set_error(SS_GL_INVALID_ENUM); return; }
    for (uint32_t i = 0; i < n; i++) ss_st(R[2] + 4u * i, 4, v[i]);
}

/* opengl32!glGetBooleanv: void f(GLenum pname ecx, GLboolean *data rdx). An integer state is TRUE (1) when it is not 0. */
void ss_imp_glGetBooleanv(void) {
    struct gl_context *c = bound();
    uint32_t v[4], n;
    if (!c || !R[2]) return;
    if (!integer_state(c, (uint32_t)R[1], v, &n)) { set_error(SS_GL_INVALID_ENUM); return; }
    for (uint32_t i = 0; i < n; i++) ss_st(R[2] + i, 1, v[i] != 0);
}

/* opengl32!glGetFloatv: void f(GLenum pname ecx, GLfloat *data rdx). Each integer state is converted to a float. */
void ss_imp_glGetFloatv(void) {
    struct gl_context *c = bound();
    uint32_t v[4], n;
    if (!c || !R[2]) return;
    if ((uint32_t)R[1] == 0x0B73u) { /* DEPTH_CLEAR_VALUE */
        ss_st(R[2], 4, raster_value(c, SS_GL_CLEAR_DEPTH, 0, float_bits(1)));
        return;
    }
    if (!integer_state(c, (uint32_t)R[1], v, &n)) { set_error(SS_GL_INVALID_ENUM); return; }
    for (uint32_t i = 0; i < n; i++) ss_st(R[2] + 4u * i, 4, float_bits((float)(int32_t)v[i]));
}

static void wake_queries(void) {
    __atomic_add_fetch(&queue.query_epoch, 1u, __ATOMIC_RELEASE);
    if (ss_futex_notify) ss_futex_notify(&queue.query_epoch, 1);
}

/* Never wait on the audio worker (bound() checks stream ownership). Use the synchronous
 * futex because a lifted GL call may also run outside a JSPI promising entry. */
static int gpu_query(uint32_t kind, uint32_t object, uint32_t param, uint64_t name) {
    uint32_t a[] = {kind, object, param, 0};
    if (!bound()) return 0;
    if (!ss_futex_wait32_sync || __atomic_load_n(&queue.reply_state, __ATOMIC_ACQUIRE) == SS_GL_REPLY_PENDING) {
        set_error(SS_GL_INVALID_OPERATION);
        return 0;
    }
    if (name && !copy_input(name, param, &a[3])) return 0;
    if (!rec_call(SS_GL_OP_QUERY, 4, a)) return 0;
    __atomic_store_n(&queue.reply_state, SS_GL_REPLY_PENDING, __ATOMIC_RELEASE);
    if (!publish_frame(0)) {
        __atomic_store_n(&queue.reply_state, SS_GL_REPLY_IDLE, __ATOMIC_RELEASE);
        return 0;
    }
    wake_queries();
    ss_futex_wait32_sync(&queue.reply_state, SS_GL_REPLY_PENDING, INT64_C(250000000));
    if (__atomic_load_n(&queue.reply_state, __ATOMIC_ACQUIRE) != SS_GL_REPLY_READY) {
        set_error(SS_GL_INVALID_OPERATION);
        return 0;
    }
    if (queue.reply_error) { set_error(queue.reply_error); return 0; }
    return 1;
}

void ss_imp_glFlush(void) {
    if (bound() && rec_call(SS_GL_OP_FLUSH, 0, NULL) && publish_frame(0)) wake_queries();
}
void ss_imp_glFinish(void) { gpu_query(SS_GL_QUERY_FINISH, 0, 0, 0); }
void ss_imp_glValidateProgram(void) { reg_call(SS_GL_OP_VALIDATE, 1); }

static void status_call(uint32_t kind) {
    if (!bound()) return;
    if (!R[8]) { set_error(SS_GL_INVALID_VALUE); return; }
    if (gpu_query(kind, (uint32_t)R[1], (uint32_t)R[2], 0)) ss_st(R[8], 4, queue.reply_value);
}

void ss_imp_glGetShaderiv(void) { status_call(SS_GL_QUERY_SHADER); }
void ss_imp_glGetProgramiv(void) { status_call(SS_GL_QUERY_PROGRAM); }

static void copy_reply_text(uint64_t text, uint64_t length, uint32_t max) {
    uint32_t n = queue.reply_length;
    if (n > SS_GL_REPLY_BYTES) n = SS_GL_REPLY_BYTES;
    if (n >= max) n = max ? max - 1 : 0;
    if (length) ss_st(length, 4, n);
    if (max && text) {
        for (uint32_t i = 0; i < n; i++) ss_st(text + i, 1, queue.reply_text[i]);
        ss_st(text + n, 1, 0);
    }
}

static void info_log_call(uint32_t kind) {
    int32_t max = (int32_t)R[2];
    if (max < 0) { set_error(SS_GL_INVALID_VALUE); return; }
    if (gpu_query(kind, (uint32_t)R[1], 0, 0)) copy_reply_text(R[9], R[8], (uint32_t)max);
}

void ss_imp_glGetShaderInfoLog(void) { info_log_call(SS_GL_QUERY_SHADER_LOG); }
void ss_imp_glGetProgramInfoLog(void) { info_log_call(SS_GL_QUERY_PROGRAM_LOG); }

void ss_imp_glGetAttribLocation(void) {
    R[0] = UINT32_MAX;
    if (!bound()) return;
    if (!R[2]) { set_error(SS_GL_INVALID_VALUE); return; }
    uint32_t n = guest_length(R[2], 1024);
    if (n > 1024) { set_error(SS_GL_INVALID_VALUE); return; }
    if (gpu_query(SS_GL_QUERY_ATTRIB_LOCATION, (uint32_t)R[1], n, R[2])) R[0] = queue.reply_value;
}

static void active_call(uint32_t kind) {
    if (!bound()) return;
    int32_t max = (int32_t)R[8];
    if (max < 0) { set_error(SS_GL_INVALID_VALUE); return; }
    uint64_t size = stack_arg(4), type = stack_arg(5), name = stack_arg(6);
    if (!size || !type || (max && !name)) { set_error(SS_GL_INVALID_VALUE); return; }
    if (gpu_query(kind, (uint32_t)R[1], (uint32_t)R[2], 0)) {
        ss_st(size, 4, queue.reply_size);
        ss_st(type, 4, queue.reply_type);
        copy_reply_text(name, R[9], (uint32_t)max);
    }
}

void ss_imp_glGetActiveAttrib(void) { active_call(SS_GL_QUERY_ACTIVE_ATTRIB); }
void ss_imp_glGetActiveUniform(void) { active_call(SS_GL_QUERY_ACTIVE_UNIFORM); }

void ss_imp_glCheckFramebufferStatus(void) {
    struct gl_context *c = bound();
    uint32_t target = (uint32_t)R[1];
    R[0] = 0;
    if (!c || !framebuffer_target_ok(target)) return;
    if (!(target == GL_READ_FRAMEBUFFER_TARGET ? c->read_framebuffer : c->draw_framebuffer)) record_surface(c, 0);
    if (gpu_query(SS_GL_QUERY_FRAMEBUFFER, target, 0, 0)) R[0] = queue.reply_value;
}
