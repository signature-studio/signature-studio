/* OpenGL and pixel-format bridge (Issue #1554, step ②; Issue #2516, Phase 1; see ss_opengl.c). Convention as ss_imports.h: arguments in R[1] (rcx), R[2] (rdx), R[8] (r8), R[9] (r9), float arguments in X[0..3]; the return value in R[0]. */
#ifndef SS_OPENGL_H
#define SS_OPENGL_H

#include <stdint.h>

/* Command records (Issue #2516). A GL call of the current context appends one record to the frame being written: a header word
 * (the context slot + 1 in bits 31..24, the argument count in bits 23..16, the opcode in bits 15..0), then the argument words
 * (a float is its IEEE 754 bit pattern). A reader skips the arguments of an opcode it does not know by the argument count.
 * SS_GL_OP_SWAP ends a frame: its context field is the current context of the DC (0 when that context is not current) and it has no arguments.
 * SS_GL_OP_CONTEXT_DELETE (wglDeleteContext) names the deleted context in its context field and has no arguments: the reader frees what it kept for it. */
#define SS_GL_OP_VIEWPORT   1u   /* x, y, width, height (int32) */
#define SS_GL_OP_SCISSOR    2u   /* x, y, width, height (int32) */
#define SS_GL_OP_CLEAR_COLOR 3u  /* red, green, blue, alpha (float, each clamped to [0, 1]) */
#define SS_GL_OP_CLEAR      4u   /* mask (GL_COLOR_BUFFER_BIT, GL_DEPTH_BUFFER_BIT, GL_ACCUM_BUFFER_BIT, GL_STENCIL_BUFFER_BIT) */
#define SS_GL_OP_ENABLE     5u   /* cap (a GL 1.1 capability; the reader applies the ones it supports) */
#define SS_GL_OP_DISABLE    6u   /* cap */
#define SS_GL_OP_BLEND_FUNC 7u   /* sfactor, dfactor */
#define SS_GL_OP_SWAP       8u   /* end of the frame (SwapBuffers) */
#define SS_GL_OP_CONTEXT_DELETE 9u /* the context is deleted (wglDeleteContext) */

#define SS_GL_RECORD_CTX_SHIFT 24u
#define SS_GL_RECORD_ARGC_SHIFT 16u

/* The frames the browser reads (ss_gl_frame_state, ss_gl_frame_at). Every SwapBuffers publishes one frame: the records written since the
 * previous swap, from every DC and context of the runtime (a frame is not per window). The last SS_GL_FRAME_QUEUE frames are kept, in the
 * slot gen % SS_GL_FRAME_QUEUE. The replay of a context is stateful, so a reader must replay every gen in order; a frame that is no longer in
 * the queue (the reader lagged by SS_GL_FRAME_QUEUE frames or more) is reported as missing by ss_gl_frame_at, never replaced silently.
 * gen counts the swaps from 1 (0 before the first swap). dropped counts the records that did not fit in the ring (SS_GL_RING_WORDS of
 * ss_opengl.c) since the previous swap. A slot that is being written has gen 0 until its words are complete. */
#define SS_GL_FRAME_MAGIC   0x52464c47u /* "GLFR" as bytes 'G' 'L' 'F' 'R' */
#define SS_GL_FRAME_VERSION 1u
#define SS_GL_RING_WORDS    4096u
#define SS_GL_FRAME_QUEUE   4u
typedef struct {
    uint32_t magic, version;
    uint32_t gen;
    uint32_t words;
    uint32_t dropped;
    uint32_t reserved[3];
    uint32_t ring[SS_GL_RING_WORDS];
} ss_gl_frame;

/* The latest published frame (gen 0 before the first swap). */
const ss_gl_frame *ss_gl_frame_state(void);
/* The frame with this gen, or NULL when it has not been published yet or is no longer in the queue. */
const ss_gl_frame *ss_gl_frame_at(uint32_t gen);

/* gdi32!ChoosePixelFormat: int f(HDC rcx, const PIXELFORMATDESCRIPTOR *rdx). */
void ss_imp_ChoosePixelFormat(void);
/* gdi32!SetPixelFormat: BOOL f(HDC rcx, int edx, const PIXELFORMATDESCRIPTOR *r8). */
void ss_imp_SetPixelFormat(void);
/* gdi32!SwapBuffers: BOOL f(HDC rcx). */
void ss_imp_SwapBuffers(void);

/* opengl32!wglCreateContext: HGLRC f(HDC rcx). */
void ss_imp_wglCreateContext(void);
/* opengl32!wglMakeCurrent: BOOL f(HDC rcx, HGLRC rdx). */
void ss_imp_wglMakeCurrent(void);
/* opengl32!wglGetCurrentContext: HGLRC f(void). */
void ss_imp_wglGetCurrentContext(void);
/* opengl32!wglDeleteContext: BOOL f(HGLRC rcx). */
void ss_imp_wglDeleteContext(void);
/* opengl32!wglShareLists: BOOL f(HGLRC rcx, HGLRC rdx). */
void ss_imp_wglShareLists(void);
/* opengl32!wglGetProcAddress: PROC f(LPCSTR rcx). */
void ss_imp_wglGetProcAddress(void);

/* opengl32!glGetString: const GLubyte *f(GLenum ecx). */
void ss_imp_glGetString(void);
/* opengl32!glGetError: GLenum f(void). */
void ss_imp_glGetError(void);
/* opengl32!glViewport: void f(GLint ecx, GLint edx, GLsizei r8d, GLsizei r9d). */
void ss_imp_glViewport(void);
/* opengl32!glScissor: void f(GLint ecx, GLint edx, GLsizei r8d, GLsizei r9d). */
void ss_imp_glScissor(void);
/* opengl32!glClear: void f(GLbitfield ecx). */
void ss_imp_glClear(void);
/* opengl32!glClearColor: void f(GLclampf xmm0, GLclampf xmm1, GLclampf xmm2, GLclampf xmm3). */
void ss_imp_glClearColor(void);
/* opengl32!glEnable: void f(GLenum ecx). */
void ss_imp_glEnable(void);
/* opengl32!glDisable: void f(GLenum ecx). */
void ss_imp_glDisable(void);
/* opengl32!glBlendFunc: void f(GLenum ecx, GLenum edx). */
void ss_imp_glBlendFunc(void);

#endif
