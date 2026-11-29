/* OpenGL and pixel-format bridge (Issue #1554, step ②). The FLEX engines call these before any drawing: the pixel format of a window's DC
 * (gdi32), the rendering context and its current binding (opengl32 wgl*), and glGetString, glGetError, glViewport, glClear, glClearColor.
 * The design is in pm-work/findings/opengl-bridge.md: the GL state is kept here, per context. The drawing of the next step goes into the
 * surface of the window the DC belongs to, so the window's picture reaches the browser by the existing path (fle_raster.c, fle_desk.c,
 * app/src/engine/desk-gl.ts); the page draws nothing of its own.
 *
 * One pixel format is offered (index 1): RGBA, colour bits 32 (the bits asked for may be fewer), double buffered, depth 24. A DC takes its
 * format once. Up to 8 DCs and 8 contexts. Learn (Microsoft): ChoosePixelFormat returns the index of the format that matches the descriptor,
 * 0 when none does, and the descriptor must ask for PFD_DRAW_TO_WINDOW and PFD_SUPPORT_OPENGL with PFD_TYPE_RGBA; SetPixelFormat returns
 * TRUE on success and FALSE for another index or a DC that has a format already; wglCreateContext returns NULL for a DC without a format;
 * wglMakeCurrent with a NULL context releases the current one and ignores hdc; SwapBuffers returns FALSE for a DC without a format.
 * glGetError returns the first error flag since the last call and clears it (GL_INVALID_ENUM, GL_INVALID_VALUE). Without a current
 * context the gl functions change nothing (the page gives no behaviour for them; here a no-op). */
#include <stdint.h>

#include "fle_runtime.h"
#include "fle_sse.h"
#include "fle_opengl.h"

#define FLE_PFD_SIZE 40u
#define FLE_PFD_DRAW_TO_WINDOW 0x4u
#define FLE_PFD_SUPPORT_OPENGL 0x20u
#define FLE_PFD_TYPE_RGBA 0u
#define FLE_PFD_MAX_COLOR_BITS 32u
#define FLE_GL_FORMAT 1u
#define FLE_GL_DCS 8
#define FLE_GL_CONTEXTS 8
#define FLE_GL_CONTEXT_BASE 0x6000u

#define FLE_GL_NO_ERROR 0u
#define FLE_GL_INVALID_ENUM 0x0500u
#define FLE_GL_INVALID_VALUE 0x0501u
#define FLE_GL_VENDOR 0x1F00u
#define FLE_GL_RENDERER 0x1F01u
#define FLE_GL_VERSION 0x1F02u
#define FLE_GL_EXTENSIONS 0x1F03u
/* GL_COLOR_BUFFER_BIT, GL_DEPTH_BUFFER_BIT, GL_ACCUM_BUFFER_BIT, GL_STENCIL_BUFFER_BIT */
#define FLE_GL_CLEAR_BITS (0x4000u | 0x0100u | 0x0200u | 0x0400u)

static const char gl_vendor[] = "fle";
static const char gl_renderer[] = "fle runtime (software)";
static const char gl_version[] = "1.1.0";
static const char gl_extensions[] = "";

static struct { int used; uint64_t hdc; } dcs[FLE_GL_DCS];
static struct { int live; uint64_t hdc; } ctxs[FLE_GL_CONTEXTS];
static int current = -1;
static uint32_t gl_error;
static int32_t viewport[4];
static float clear_color[4];

static int dc_index(uint64_t hdc) {
    int i;
    for (i = 0; i < FLE_GL_DCS; i++)
        if (dcs[i].used && dcs[i].hdc == hdc) return i;
    return -1;
}

static int ctx_index(uint64_t h) {
    uint64_t i;
    if (h < FLE_GL_CONTEXT_BASE || h >= FLE_GL_CONTEXT_BASE + FLE_GL_CONTEXTS) return -1;
    i = h - FLE_GL_CONTEXT_BASE;
    return ctxs[i].live ? (int)i : -1;
}

/* PIXELFORMATDESCRIPTOR of the guest: nSize (WORD, offset 0), dwFlags (DWORD, 4), iPixelType (BYTE, 8), cColorBits (BYTE, 9). */
static int descriptor_ok(uint64_t pfd) {
    uint32_t flags;
    if (pfd == 0 || fle_ld(pfd, 2) != FLE_PFD_SIZE) return 0;
    flags = (uint32_t)fle_ld(pfd + 4, 4);
    if ((flags & (FLE_PFD_DRAW_TO_WINDOW | FLE_PFD_SUPPORT_OPENGL)) != (FLE_PFD_DRAW_TO_WINDOW | FLE_PFD_SUPPORT_OPENGL)) return 0;
    return fle_ld(pfd + 8, 1) == FLE_PFD_TYPE_RGBA && fle_ld(pfd + 9, 1) <= FLE_PFD_MAX_COLOR_BITS;
}

/* gdi32!ChoosePixelFormat: int f(HDC hdc rcx, const PIXELFORMATDESCRIPTOR *ppfd rdx). */
void fle_imp_ChoosePixelFormat(void)
{
    R[0] = R[1] != 0 && descriptor_ok(R[2]) ? FLE_GL_FORMAT : 0;
}

/* gdi32!SetPixelFormat: BOOL f(HDC hdc rcx, int format edx, const PIXELFORMATDESCRIPTOR *ppfd r8). */
void fle_imp_SetPixelFormat(void)
{
    uint64_t hdc = R[1];
    int i;

    if (hdc == 0 || (uint32_t)R[2] != FLE_GL_FORMAT || !descriptor_ok(R[8]) || dc_index(hdc) >= 0) {
        R[0] = 0;
        return;
    }
    for (i = 0; i < FLE_GL_DCS; i++) {
        if (!dcs[i].used) {
            dcs[i].used = 1;
            dcs[i].hdc = hdc;
            R[0] = 1;
            return;
        }
    }
    R[0] = 0;
}

/* gdi32!SwapBuffers: BOOL f(HDC hdc rcx). The picture of the window is shown by the compositor's path; this step has nothing to swap yet. */
void fle_imp_SwapBuffers(void)
{
    R[0] = R[1] != 0 && dc_index(R[1]) >= 0;
}

/* opengl32!wglCreateContext: HGLRC f(HDC hdc rcx). */
void fle_imp_wglCreateContext(void)
{
    int i;

    R[0] = 0;
    if (dc_index(R[1]) < 0) return;
    for (i = 0; i < FLE_GL_CONTEXTS; i++) {
        if (!ctxs[i].live) {
            ctxs[i].live = 1;
            ctxs[i].hdc = R[1];
            R[0] = FLE_GL_CONTEXT_BASE + (uint64_t)i;
            return;
        }
    }
}

/* opengl32!wglMakeCurrent: BOOL f(HDC hdc rcx, HGLRC hglrc rdx). */
void fle_imp_wglMakeCurrent(void)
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
void fle_imp_wglGetCurrentContext(void)
{
    R[0] = current >= 0 ? FLE_GL_CONTEXT_BASE + (uint64_t)current : 0;
}

/* opengl32!wglDeleteContext: BOOL f(HGLRC hglrc rcx). A context that is current is released first. */
void fle_imp_wglDeleteContext(void)
{
    int i = ctx_index(R[1]);

    R[0] = i >= 0;
    if (i < 0) return;
    ctxs[i].live = 0;
    if (current == i) current = -1;
}

/* opengl32!glGetString: const GLubyte *f(GLenum name ecx). The strings are the runtime's own (the guest reads them at this address). */
void fle_imp_glGetString(void)
{
    R[0] = 0;
    if (current < 0) return;
    switch ((uint32_t)R[1]) {
    case FLE_GL_VENDOR: R[0] = (uint64_t)(uintptr_t)gl_vendor; return;
    case FLE_GL_RENDERER: R[0] = (uint64_t)(uintptr_t)gl_renderer; return;
    case FLE_GL_VERSION: R[0] = (uint64_t)(uintptr_t)gl_version; return;
    case FLE_GL_EXTENSIONS: R[0] = (uint64_t)(uintptr_t)gl_extensions; return;
    default: gl_error = FLE_GL_INVALID_ENUM; return;
    }
}

/* opengl32!glGetError: GLenum f(void). */
void fle_imp_glGetError(void)
{
    R[0] = gl_error;
    gl_error = FLE_GL_NO_ERROR;
}

/* opengl32!glViewport: void f(GLint x ecx, GLint y edx, GLsizei width r8d, GLsizei height r9d). A negative size is GL_INVALID_VALUE. */
void fle_imp_glViewport(void)
{
    int32_t w = (int32_t)R[8], h = (int32_t)R[9];

    if (current < 0) return;
    if (w < 0 || h < 0) {
        gl_error = FLE_GL_INVALID_VALUE;
        return;
    }
    viewport[0] = (int32_t)R[1];
    viewport[1] = (int32_t)R[2];
    viewport[2] = w;
    viewport[3] = h;
}

/* opengl32!glClearColor: void f(GLclampf red xmm0, green xmm1, blue xmm2, alpha xmm3). Each value is clamped to [0, 1]. */
void fle_imp_glClearColor(void)
{
    int i;

    if (current < 0) return;
    for (i = 0; i < 4; i++) {
        float v = X[i].f32[0];
        clear_color[i] = v < 0.0f ? 0.0f : v > 1.0f ? 1.0f : v;
    }
}

/* opengl32!glClear: void f(GLbitfield mask ecx). A bit that is not a buffer bit is GL_INVALID_VALUE. */
void fle_imp_glClear(void)
{
    if (current < 0) return;
    if ((uint32_t)R[1] & ~FLE_GL_CLEAR_BITS) gl_error = FLE_GL_INVALID_VALUE;
}
