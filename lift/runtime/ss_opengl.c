/* OpenGL and pixel-format bridge (Issue #1554, step ②; Issue #2516, Phase 1). The FLEX engines call these before any drawing: the pixel format of a window's DC
 * (gdi32), the rendering context and its current binding (opengl32 wgl*), and the state calls glGetString, glGetError, glViewport, glScissor, glClear, glClearColor,
 * glEnable, glDisable, glBlendFunc. The GL state is kept here, per context, and every state call that is accepted is also written as a command record (ss_opengl.h)
 * into the frame being written. SwapBuffers ends the frame and publishes it (ss_gl_frame_state, ss_gl_frame_at); the browser replays the records on a WebGL2
 * context (app/src/engine/gl-bridge.ts), so the drawing never goes through a copy of the pixels in this runtime. The buffer, shader, texture and draw calls are
 * the next step, and wglGetProcAddress and wglShareLists are not yet the full WGL behaviour.
 *
 * One pixel format is offered (index 1): RGBA, colour bits 32 (the bits asked for may be fewer), double buffered, depth 24. A DC takes its
 * format once. Up to 8 DCs and 8 contexts. Learn (Microsoft): ChoosePixelFormat returns the index of the format that matches the descriptor,
 * 0 when none does, and the descriptor must ask for PFD_DRAW_TO_WINDOW and PFD_SUPPORT_OPENGL with PFD_TYPE_RGBA; SetPixelFormat returns
 * TRUE on success and FALSE for another index or a DC that has a format already; wglCreateContext returns NULL for a DC without a format;
 * wglMakeCurrent with a NULL context releases the current one and ignores hdc; SwapBuffers returns FALSE for a DC without a format.
 * glGetError returns the first error flag since the last call and clears it (GL_INVALID_ENUM, GL_INVALID_VALUE). Without a current
 * context the gl functions change nothing (the page gives no behaviour for them; here a no-op). wglGetProcAddress answers NULL: the entry points
 * of GL 1.2 and later are not offered yet. */
#include <stdint.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_sse.h"
#include "ss_opengl.h"

#define SS_PFD_SIZE 40u
#define SS_PFD_DRAW_TO_WINDOW 0x4u
#define SS_PFD_SUPPORT_OPENGL 0x20u
#define SS_PFD_TYPE_RGBA 0u
#define SS_PFD_MAX_COLOR_BITS 32u
#define SS_GL_FORMAT 1u
#define SS_GL_DCS 8
#define SS_GL_CONTEXTS 8
#define SS_GL_CONTEXT_BASE 0x6000u

#define SS_GL_NO_ERROR 0u
#define SS_GL_INVALID_ENUM 0x0500u
#define SS_GL_INVALID_VALUE 0x0501u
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
/* blend factors: GL_ZERO (0) and GL_ONE (1), then GL_SRC_COLOR to GL_ONE_MINUS_DST_ALPHA (0x0300..0x0305, both arguments), GL_DST_COLOR and GL_ONE_MINUS_DST_COLOR and GL_SRC_ALPHA_SATURATE (sfactor only) */
#define SS_GL_ONE 1u
#define SS_GL_SRC_COLOR 0x0300u
#define SS_GL_ONE_MINUS_DST_ALPHA 0x0305u
#define SS_GL_SRC_ALPHA_SATURATE 0x0308u

static const char gl_vendor[] = "fle";
static const char gl_renderer[] = "fle runtime (software)";
static const char gl_version[] = "1.1.0";
static const char gl_extensions[] = "";

static struct { int used; uint64_t hdc; } dcs[SS_GL_DCS];
static struct { int live; uint64_t hdc; } ctxs[SS_GL_CONTEXTS];
static int current = -1;
static uint32_t gl_error;
static int32_t viewport[4];
static int32_t scissor[4];
static float clear_color[4];

/* The frame being written (wr, wr_len, wr_dropped), and the published frames: the last SS_GL_FRAME_QUEUE of them, in the slot gen % SS_GL_FRAME_QUEUE. */
static uint32_t wr[SS_GL_RING_WORDS];
static uint32_t wr_len;
static uint32_t wr_dropped;
static ss_gl_frame queue[SS_GL_FRAME_QUEUE];
static uint32_t latest;

static int dc_index(uint64_t hdc) {
    int i;
    for (i = 0; i < SS_GL_DCS; i++)
        if (dcs[i].used && dcs[i].hdc == hdc) return i;
    return -1;
}

static int ctx_index(uint64_t h) {
    uint64_t i;
    if (h < SS_GL_CONTEXT_BASE || h >= SS_GL_CONTEXT_BASE + SS_GL_CONTEXTS) return -1;
    i = h - SS_GL_CONTEXT_BASE;
    return ctxs[i].live ? (int)i : -1;
}

/* Appends a record to the frame being written. A record that does not fit is dropped and counted. One word is kept back for the SWAP
 * record: a record that is not SWAP fills the ring up to its last word but no further, so a frame always ends with its SWAP record. */
static void rec_put(uint32_t ctx, uint32_t op, uint32_t argc, const uint32_t *args) {
    uint32_t i;
    uint32_t room = op == SS_GL_OP_SWAP ? SS_GL_RING_WORDS : SS_GL_RING_WORDS - 1u;
    if (wr_len + 1u + argc > room) {
        wr_dropped++;
        return;
    }
    wr[wr_len++] = (ctx << SS_GL_RECORD_CTX_SHIFT) | (argc << SS_GL_RECORD_ARGC_SHIFT) | op;
    for (i = 0; i < argc; i++) wr[wr_len++] = args[i];
}

/* A call of the current context. Without a current context nothing is recorded. */
static void rec_call(uint32_t op, uint32_t argc, const uint32_t *args) {
    if (current < 0) return;
    rec_put((uint32_t)current + 1u, op, argc, args);
}

static uint32_t float_bits(float f) {
    uint32_t u;
    memcpy(&u, &f, sizeof u);
    return u;
}

/* glViewport and glScissor: a negative size is GL_INVALID_VALUE and changes nothing. */
static void rect_call(int32_t *rect, uint32_t op, int32_t x, int32_t y, int32_t w, int32_t h) {
    uint32_t a[4];
    if (current < 0) return;
    if (w < 0 || h < 0) {
        gl_error = SS_GL_INVALID_VALUE;
        return;
    }
    rect[0] = x;
    rect[1] = y;
    rect[2] = w;
    rect[3] = h;
    a[0] = (uint32_t)x;
    a[1] = (uint32_t)y;
    a[2] = (uint32_t)w;
    a[3] = (uint32_t)h;
    rec_call(op, 4, a);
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
    return f <= SS_GL_ONE || (f >= SS_GL_SRC_COLOR && f <= SS_GL_SRC_ALPHA_SATURATE);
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

const ss_gl_frame *ss_gl_frame_state(void) {
    return &queue[latest % SS_GL_FRAME_QUEUE];
}

const ss_gl_frame *ss_gl_frame_at(uint32_t gen) {
    const ss_gl_frame *f;
    if (gen == 0 || gen > latest) return NULL;
    f = &queue[gen % SS_GL_FRAME_QUEUE];
    return f->gen == gen ? f : NULL;
}

/* gdi32!ChoosePixelFormat: int f(HDC hdc rcx, const PIXELFORMATDESCRIPTOR *ppfd rdx). */
void ss_imp_ChoosePixelFormat(void)
{
    R[0] = R[1] != 0 && descriptor_ok(R[2]) ? SS_GL_FORMAT : 0;
}

/* gdi32!SetPixelFormat: BOOL f(HDC hdc rcx, int format edx, const PIXELFORMATDESCRIPTOR *ppfd r8). */
void ss_imp_SetPixelFormat(void)
{
    uint64_t hdc = R[1];
    int i;

    if (hdc == 0 || (uint32_t)R[2] != SS_GL_FORMAT || !descriptor_ok(R[8]) || dc_index(hdc) >= 0) {
        R[0] = 0;
        return;
    }
    for (i = 0; i < SS_GL_DCS; i++) {
        if (!dcs[i].used) {
            dcs[i].used = 1;
            dcs[i].hdc = hdc;
            R[0] = 1;
            return;
        }
    }
    R[0] = 0;
}

/* gdi32!SwapBuffers: BOOL f(HDC hdc rcx). The frame ends here: the SWAP record names the current context of the DC (0 when the DC's context is not
 * current), the records written since the previous swap are published as the next frame (gen + 1) in its queue slot, and the next frame starts empty.
 * The slot's gen is 0 while its words are copied, so a reader that checks gen before and after its copy never takes a frame that is being written.
 * A swap with no records still counts (gen), so the browser sees the window was shown. */
void ss_imp_SwapBuffers(void)
{
    uint64_t hdc = R[1];
    int slot = hdc != 0 ? dc_index(hdc) : -1;
    uint32_t ctx = current >= 0 && ctxs[current].hdc == hdc ? (uint32_t)current + 1u : 0u;
    ss_gl_frame *f;

    R[0] = slot >= 0;
    if (slot < 0) return;
    rec_put(ctx, SS_GL_OP_SWAP, 0, NULL);
    f = &queue[(latest + 1u) % SS_GL_FRAME_QUEUE];
    f->gen = 0;
    f->magic = SS_GL_FRAME_MAGIC;
    f->version = SS_GL_FRAME_VERSION;
    f->words = wr_len;
    f->dropped = wr_dropped;
    memcpy(f->ring, wr, wr_len * sizeof wr[0]);
    latest++;
    f->gen = latest;
    wr_len = 0;
    wr_dropped = 0;
}

/* opengl32!wglCreateContext: HGLRC f(HDC hdc rcx). */
void ss_imp_wglCreateContext(void)
{
    int i;

    R[0] = 0;
    if (dc_index(R[1]) < 0) return;
    for (i = 0; i < SS_GL_CONTEXTS; i++) {
        if (!ctxs[i].live) {
            ctxs[i].live = 1;
            ctxs[i].hdc = R[1];
            R[0] = SS_GL_CONTEXT_BASE + (uint64_t)i;
            return;
        }
    }
}

/* opengl32!wglMakeCurrent: BOOL f(HDC hdc rcx, HGLRC hglrc rdx). */
void ss_imp_wglMakeCurrent(void)
{
    uint64_t hdc = R[1], h = R[2];
    int i;

    if (h == 0) {
        current = -1;
        R[0] = 1;
        return;
    }
    i = ctx_index(h);
    if (i < 0 || hdc == 0 || dc_index(hdc) < 0) {
        R[0] = 0;
        return;
    }
    current = i;
    R[0] = 1;
}

/* opengl32!wglGetCurrentContext: HGLRC f(void). */
void ss_imp_wglGetCurrentContext(void)
{
    R[0] = current >= 0 ? SS_GL_CONTEXT_BASE + (uint64_t)current : 0;
}

/* opengl32!wglDeleteContext: BOOL f(HGLRC hglrc rcx). A context that is current is released first. The deletion is a record of the frame
 * being written (SS_GL_OP_CONTEXT_DELETE), so the browser frees the context's objects in the same order as the guest. */
void ss_imp_wglDeleteContext(void)
{
    int i = ctx_index(R[1]);

    R[0] = i >= 0;
    if (i < 0) return;
    rec_put((uint32_t)i + 1u, SS_GL_OP_CONTEXT_DELETE, 0, NULL);
    ctxs[i].live = 0;
    if (current == i) current = -1;
}

/* opengl32!wglShareLists: BOOL f(HGLRC hglrc1 rcx, HGLRC hglrc2 rdx). Both contexts must be live and different; the sharing of their objects is not yet done. */
void ss_imp_wglShareLists(void)
{
    R[0] = ctx_index(R[1]) >= 0 && ctx_index(R[2]) >= 0 && R[1] != R[2];
}

/* opengl32!wglGetProcAddress: PROC f(LPCSTR name rcx). NULL for every name (see the header comment). */
void ss_imp_wglGetProcAddress(void)
{
    R[0] = 0;
}

/* opengl32!glGetString: const GLubyte *f(GLenum name ecx). The strings are the runtime's own (the guest reads them at this address). */
void ss_imp_glGetString(void)
{
    R[0] = 0;
    if (current < 0) return;
    switch ((uint32_t)R[1]) {
    case SS_GL_VENDOR: R[0] = (uint64_t)(uintptr_t)gl_vendor; return;
    case SS_GL_RENDERER: R[0] = (uint64_t)(uintptr_t)gl_renderer; return;
    case SS_GL_VERSION: R[0] = (uint64_t)(uintptr_t)gl_version; return;
    case SS_GL_EXTENSIONS: R[0] = (uint64_t)(uintptr_t)gl_extensions; return;
    default: gl_error = SS_GL_INVALID_ENUM; return;
    }
}

/* opengl32!glGetError: GLenum f(void). */
void ss_imp_glGetError(void)
{
    R[0] = gl_error;
    gl_error = SS_GL_NO_ERROR;
}

/* opengl32!glViewport: void f(GLint x ecx, GLint y edx, GLsizei width r8d, GLsizei height r9d). A negative size is GL_INVALID_VALUE. */
void ss_imp_glViewport(void)
{
    rect_call(viewport, SS_GL_OP_VIEWPORT, (int32_t)R[1], (int32_t)R[2], (int32_t)R[8], (int32_t)R[9]);
}

/* opengl32!glScissor: void f(GLint x ecx, GLint y edx, GLsizei width r8d, GLsizei height r9d). A negative size is GL_INVALID_VALUE. */
void ss_imp_glScissor(void)
{
    rect_call(scissor, SS_GL_OP_SCISSOR, (int32_t)R[1], (int32_t)R[2], (int32_t)R[8], (int32_t)R[9]);
}

/* opengl32!glClearColor: void f(GLclampf red xmm0, green xmm1, blue xmm2, alpha xmm3). Each value is clamped to [0, 1]. */
void ss_imp_glClearColor(void)
{
    uint32_t a[4];
    int i;

    if (current < 0) return;
    for (i = 0; i < 4; i++) {
        float v = X[i].f32[0];
        clear_color[i] = v < 0.0f ? 0.0f : v > 1.0f ? 1.0f : v;
        a[i] = float_bits(clear_color[i]);
    }
    rec_call(SS_GL_OP_CLEAR_COLOR, 4, a);
}

/* opengl32!glClear: void f(GLbitfield mask ecx). A bit that is not a buffer bit is GL_INVALID_VALUE. */
void ss_imp_glClear(void)
{
    uint32_t mask = (uint32_t)R[1];

    if (current < 0) return;
    if (mask & ~SS_GL_CLEAR_BITS) {
        gl_error = SS_GL_INVALID_VALUE;
        return;
    }
    rec_call(SS_GL_OP_CLEAR, 1, &mask);
}

/* glEnable and glDisable: void f(GLenum cap ecx). A cap that is not a GL 1.1 capability is GL_INVALID_ENUM. */
static void cap_call(uint32_t op)
{
    uint32_t cap = (uint32_t)R[1];

    if (current < 0) return;
    if (!cap_ok(cap)) {
        gl_error = SS_GL_INVALID_ENUM;
        return;
    }
    rec_call(op, 1, &cap);
}

void ss_imp_glEnable(void)
{
    cap_call(SS_GL_OP_ENABLE);
}

void ss_imp_glDisable(void)
{
    cap_call(SS_GL_OP_DISABLE);
}

/* opengl32!glBlendFunc: void f(GLenum sfactor ecx, GLenum dfactor edx). A factor that the specification does not allow for its argument is GL_INVALID_ENUM. */
void ss_imp_glBlendFunc(void)
{
    uint32_t a[2];

    if (current < 0) return;
    a[0] = (uint32_t)R[1];
    a[1] = (uint32_t)R[2];
    if (!sfactor_ok(a[0]) || !dfactor_ok(a[1])) {
        gl_error = SS_GL_INVALID_ENUM;
        return;
    }
    rec_call(SS_GL_OP_BLEND_FUNC, 2, a);
}
