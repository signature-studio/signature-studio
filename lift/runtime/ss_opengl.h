/* OpenGL and pixel-format bridge (Issue #1554, step ②; Issue #2516, Phase 1; see ss_opengl.c). Convention as ss_imports.h: arguments in R[1] (rcx), R[2] (rdx), R[8] (r8), R[9] (r9), float arguments in X[0..3]; the return value in R[0]. */
#ifndef SS_OPENGL_H
#define SS_OPENGL_H

#include <stdint.h>

/* Command records (Issue #2516). A GL call of the current context appends one record to the frame being written: a header word
 * (the context slot + 1 in bits 31..24, the argument count in bits 23..16, the opcode in bits 15..0), then the argument words
 * (a float is its IEEE 754 bit pattern). A reader skips the arguments of an opcode it does not know by the argument count.
 * SS_GL_OP_SWAP ends a frame: its context field is the current context of the DC (0 when that context is not current) and it has no arguments.
 * SS_GL_OP_CONTEXT_DELETE (wglDeleteContext) names the deleted context in its context field and has no arguments: the reader frees what it kept for it.
 * SS_GL_OP_BIND (wglMakeCurrent) names the context and the DC it is bound to (dc_lo, dc_hi): a frame holds the records of every context, so the
 * reader sizes a context's surface from its own DC, not from the DC of the SwapBuffers that ends the frame.
 * CREATE starts a fresh incarnation of a context slot; DELETE is ordered before that slot can be reused.
 * A state record (viewport, scissor, clear color, blend, capability) is sent when its value changes (ss_gl_state.h), not on every call. A window that joins
 * later takes the latest value of each key from the reader's checkpoint (app/src/engine/gl-recovery.ts), not from a replay of the producer. */
#define SS_GL_OP_VIEWPORT   1u   /* x, y, width, height (int32) */
#define SS_GL_OP_SCISSOR    2u   /* x, y, width, height (int32) */
#define SS_GL_OP_CLEAR_COLOR 3u  /* red, green, blue, alpha (float, each clamped to [0, 1]) */
#define SS_GL_OP_CLEAR      4u   /* mask (GL_COLOR_BUFFER_BIT, GL_DEPTH_BUFFER_BIT, GL_ACCUM_BUFFER_BIT, GL_STENCIL_BUFFER_BIT) */
#define SS_GL_OP_ENABLE     5u   /* cap (a GL 1.1 capability; the reader applies the ones it supports) */
#define SS_GL_OP_DISABLE    6u   /* cap */
#define SS_GL_OP_BLEND_FUNC 7u   /* sfactor, dfactor */
#define SS_GL_OP_SWAP       8u   /* end of the frame (SwapBuffers) */
#define SS_GL_OP_CONTEXT_DELETE 9u /* the context is deleted (wglDeleteContext) */
#define SS_GL_OP_BIND       10u  /* the context is bound to a DC: dc_lo, dc_hi (wglMakeCurrent) */
#define SS_GL_OP_SHARE      11u  /* destination in header, source context in argument */
#define SS_GL_OP_SURFACE    12u  /* root_lid, x, y, width, height, clip_left, clip_top, clip_right, clip_bottom, visible */
#define SS_GL_OP_NEW        13u  /* object kind (buffer, texture, shader, program, vertex array), name, shader type */
#define SS_GL_OP_DELETE     14u  /* kind, name */
#define SS_GL_OP_BIND_BUFFER 15u /* target, name */
#define SS_GL_OP_BUFFER_DATA 16u /* target, size, usage, payload offset or UINT32_MAX */
#define SS_GL_OP_SHADER_SOURCE 17u /* shader, byte length, payload offset */
#define SS_GL_OP_COMPILE    18u
#define SS_GL_OP_ATTACH     19u
#define SS_GL_OP_LINK       20u
#define SS_GL_OP_USE        21u
#define SS_GL_OP_UNIFORM_LOCATION 22u /* program, virtual location, byte length, payload offset */
#define SS_GL_OP_UNIFORM    23u /* location, type (float/int/uint/matrix), columns, rows, count, transpose, payload offset */
#define SS_GL_OP_BIND_TEXTURE 24u
#define SS_GL_OP_TEX_IMAGE  25u /* target, level, internalformat, 0 (the border slot of TexImage2D), width, height, format, type, payload offset (UINT32_MAX: no data) */
#define SS_GL_OP_TEX_SUB_IMAGE 26u /* target, level, xoffset, yoffset, width, height, format, type, payload offset (always with data) */
#define SS_GL_OP_TEX_PARAMETER 27u
#define SS_GL_OP_ATTRIB_POINTER 28u
#define SS_GL_OP_ATTRIB_ENABLE 29u /* index, enabled */
#define SS_GL_OP_DRAW_ARRAYS 30u
#define SS_GL_OP_DRAW_ELEMENTS 31u
#define SS_GL_OP_ACTIVE_TEXTURE 32u
#define SS_GL_OP_UNPACK_ALIGNMENT 33u
#define SS_GL_OP_BIND_ATTRIB_LOCATION 34u /* program, index, byte length, payload offset */
#define SS_GL_OP_CONTEXT_CREATE 35u
#define SS_GL_OP_BIND_VERTEX_ARRAY 36u /* name (0: the default vertex array of the context) */
#define SS_GL_OP_BUFFER_SUB_DATA 37u /* target, offset, size, payload offset (always with data) */
#define SS_GL_OP_DRAW_ARRAYS_INSTANCED 38u /* mode, first, count, primcount */
#define SS_GL_OP_DRAW_ELEMENTS_INSTANCED 39u /* mode, count, type, indices, primcount */
#define SS_GL_OP_VERTEX_ATTRIB_DIVISOR 40u /* index, divisor */
#define SS_GL_OP_GENERATE_MIPMAP 41u /* target */
#define SS_GL_OP_BLEND_FUNC_SEPARATE 42u /* srcRGB, dstRGB, srcAlpha, dstAlpha (the ledger key is that of BLEND_FUNC: the last call of either is replayed) */
#define SS_GL_OP_BLEND_EQUATION_SEPARATE 43u /* modeRGB, modeAlpha (glBlendEquation sends its mode for both) */
#define SS_GL_OP_DETACH     44u /* program, shader (glDetachShader; no ledger key: the attachment is replayed in order) */
#define SS_GL_OP_BIND_FRAMEBUFFER 45u /* target, name */
#define SS_GL_OP_BIND_RENDERBUFFER 46u /* name */
#define SS_GL_OP_RENDERBUFFER_STORAGE 47u /* format, width, height */
#define SS_GL_OP_FRAMEBUFFER_TEXTURE 48u /* target, attachment, texture, level */
#define SS_GL_OP_FRAMEBUFFER_RENDERBUFFER 49u /* target, attachment, renderbuffer */
#define SS_GL_OP_BLIT_FRAMEBUFFER 50u /* src/dst rectangles, mask, filter */
#define SS_GL_OP_DRAW_BUFFERS 51u /* inline list of draw buffers */
#define SS_GL_OP_READ_BUFFER 52u /* mode */
#define SS_GL_OP_RASTER 53u /* state key (enum below), values */
#define SS_GL_OP_ATTRIB_VALUE 54u /* index, x, y, z, w (float bits) */
#define SS_GL_OP_QUERY 55u /* query kind (enum below), object/target, pname/index or name length, name offset */
#define SS_GL_OP_FLUSH 56u
#define SS_GL_OP_TEX_PARAMETER_FLOAT 57u /* target, pname, float bits */
#define SS_GL_OP_VALIDATE 58u /* program */

enum ss_gl_raster_key {
    SS_GL_COLOR_MASK, SS_GL_DEPTH_MASK, SS_GL_DEPTH_FUNC, SS_GL_CULL_MODE, SS_GL_FRONT_FACE,
    SS_GL_STENCIL_FUNC, SS_GL_STENCIL_OP, SS_GL_STENCIL_MASK, SS_GL_CLEAR_DEPTH, SS_GL_CLEAR_STENCIL
};
enum ss_gl_query_kind {
    SS_GL_QUERY_SHADER, SS_GL_QUERY_PROGRAM, SS_GL_QUERY_SHADER_LOG, SS_GL_QUERY_PROGRAM_LOG,
    SS_GL_QUERY_ATTRIB_LOCATION, SS_GL_QUERY_ACTIVE_ATTRIB, SS_GL_QUERY_ACTIVE_UNIFORM,
    SS_GL_QUERY_FRAMEBUFFER, SS_GL_QUERY_FINISH
};

#define SS_GL_REPLY_BYTES 4096u
enum { SS_GL_REPLY_IDLE, SS_GL_REPLY_PENDING, SS_GL_REPLY_READY };

#define SS_GL_RECORD_CTX_SHIFT 24u
#define SS_GL_RECORD_ARGC_SHIFT 16u

/* Single-producer/single-consumer FIFO. A full staging batch publishes a continuation, not a SWAP.
 * The producer release-stores the oldest retained node in head (before it frees the node it replaces)
 * and each successor in next. The consumer acquire-loads those addresses and release-stores
 * acknowledged only after consuming a node. The producer may free nodes strictly older than
 * acknowledged; the acknowledged node remains the reader's cursor for finding its successor.
 * The renderer can set leased before acknowledging a node with upload data. The producer then retires
 * rather than frees it, keeping the immutable input snapshot usable for new or restored WebGL contexts.
 * A retired node stays charged to SS_GL_BACKLOG_BYTES until it is freed, so leases cannot exceed the budget.
 * To return a lease, the reader clears leased and increments release_epoch. It must not access the node
 * again after clearing leased unless it is still pinned by the FIFO cursor. Only the producer frees memory.
 * On allocation failure/backlog exhaustion, failed is set and GL stops rather than overwriting live data
 * or blocking the engine. SwapBuffers reports terminal producer or reader failures through ADR-010.
 * Phase 1 limits (reported to the program by glGetError, never silently replayed): GL_MAX_TEXTURE_SIZE is 8192 (a larger
 * texture is INVALID_VALUE); client-side vertex arrays are not supported (glVertexAttribPointer without a bound
 * GL_ARRAY_BUFFER and glDrawElements without a bound GL_ELEMENT_ARRAY_BUFFER are INVALID_OPERATION); a vertex
 * attribute stride above 255 is INVALID_VALUE; a context holds at most SS_GL_VERTEX_ARRAYS (256) vertex array names, and
 * glGenVertexArrays beyond them is OUT_OF_MEMORY. */
#define SS_GL_FRAME_MAGIC   0x52464c47u /* "GLFR" as bytes 'G' 'L' 'F' 'R' */
#define SS_GL_FRAME_VERSION 5u
#define SS_GL_BATCH_WORDS    4096u
#define SS_GL_PAYLOAD_BYTES (16u * 1024u * 1024u)
#define SS_GL_BACKLOG_BYTES (64u * 1024u * 1024u)
typedef struct {
    uint32_t head, acknowledged, failed;
    uint32_t reader_lost; /* the number of windows whose GL the reader stopped: the reader adds 1 for each (GlQueueReader.reportLoss) */
    uint32_t release_epoch;
    /* Only one query can be in flight. A timeout leaves PENDING untouched; the renderer
     * may still finish writing, and the producer cannot reuse the slot until READY. */
    uint32_t query_epoch, reply_state, reply_error, reply_value, reply_size, reply_type, reply_length;
    uint8_t reply_text[SS_GL_REPLY_BYTES];
} ss_gl_queue;
typedef struct {
    uint32_t magic, version;
    uint32_t gen, words, next;
    uint32_t dc_lo, dc_hi;
    uint32_t payload_ptr, payload_bytes;
    uint32_t leased, cost;
    uint32_t ring[];
} ss_gl_frame;

/* Shared FIFO directory (ss_gl_queue). */
const void *ss_gl_queue_state(void);
/* ss_thread.c: the thread in slot idx has ended; releases its current context. */
void ss_gl_cleanup_thread(unsigned idx);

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
/* opengl32!glBlendFuncSeparate: void f(GLenum ecx, GLenum edx, GLenum r8d, GLenum r9d). */
void ss_imp_glBlendFuncSeparate(void);
/* opengl32!glBlendEquation: void f(GLenum ecx). */
void ss_imp_glBlendEquation(void);
/* opengl32!glBlendEquationSeparate: void f(GLenum ecx, GLenum edx). */
void ss_imp_glBlendEquationSeparate(void);

void ss_imp_glGenBuffers(void);
void ss_imp_glBindBuffer(void);
void ss_imp_glBufferData(void);
void ss_imp_glDeleteBuffers(void);
void ss_imp_glCreateShader(void);
void ss_imp_glShaderSource(void);
void ss_imp_glCompileShader(void);
void ss_imp_glDeleteShader(void);
void ss_imp_glCreateProgram(void);
void ss_imp_glAttachShader(void);
void ss_imp_glDetachShader(void);
void ss_imp_glBindAttribLocation(void);
void ss_imp_glLinkProgram(void);
void ss_imp_glUseProgram(void);
void ss_imp_glDeleteProgram(void);
void ss_imp_glGetUniformLocation(void);
void ss_imp_glUniform1f(void);
void ss_imp_glUniform1fv(void);
void ss_imp_glUniform2f(void);
void ss_imp_glUniform2fv(void);
void ss_imp_glUniform3f(void);
void ss_imp_glUniform3fv(void);
void ss_imp_glUniform4f(void);
void ss_imp_glUniform4fv(void);
void ss_imp_glUniform1i(void);
void ss_imp_glUniform1iv(void);
void ss_imp_glUniform2i(void);
void ss_imp_glUniform2iv(void);
void ss_imp_glUniform3i(void);
void ss_imp_glUniform3iv(void);
void ss_imp_glUniform4i(void);
void ss_imp_glUniform4iv(void);
void ss_imp_glUniform1ui(void);
void ss_imp_glUniform1uiv(void);
void ss_imp_glUniform2ui(void);
void ss_imp_glUniform2uiv(void);
void ss_imp_glUniform3ui(void);
void ss_imp_glUniform3uiv(void);
void ss_imp_glUniform4ui(void);
void ss_imp_glUniform4uiv(void);
void ss_imp_glUniformMatrix2fv(void);
void ss_imp_glUniformMatrix3fv(void);
void ss_imp_glUniformMatrix4fv(void);
void ss_imp_glUniformMatrix2x3fv(void);
void ss_imp_glUniformMatrix2x4fv(void);
void ss_imp_glUniformMatrix3x2fv(void);
void ss_imp_glUniformMatrix3x4fv(void);
void ss_imp_glUniformMatrix4x2fv(void);
void ss_imp_glUniformMatrix4x3fv(void);
void ss_imp_glGenTextures(void);
void ss_imp_glDeleteTextures(void);
void ss_imp_glBindTexture(void);
void ss_imp_glActiveTexture(void);
void ss_imp_glPixelStorei(void);
void ss_imp_glTexImage2D(void);
void ss_imp_glTexSubImage2D(void);
void ss_imp_glTexParameteri(void);
void ss_imp_glTexParameterf(void);
void ss_imp_glVertexAttribPointer(void);
void ss_imp_glEnableVertexAttribArray(void);
void ss_imp_glDisableVertexAttribArray(void);
void ss_imp_glDrawArrays(void);
void ss_imp_glDrawElements(void);
void ss_imp_glGetIntegerv(void);
void ss_imp_glGetBooleanv(void);
void ss_imp_glGetFloatv(void);
void ss_imp_glFlush(void);
void ss_imp_glFinish(void);
void ss_imp_glGenVertexArrays(void);
void ss_imp_glBindVertexArray(void);
void ss_imp_glDeleteVertexArrays(void);
void ss_imp_glIsVertexArray(void);
void ss_imp_glBufferSubData(void);
void ss_imp_glDrawArraysInstanced(void);
void ss_imp_glDrawElementsInstanced(void);
void ss_imp_glVertexAttribDivisor(void);
void ss_imp_glGenerateMipmap(void);
void ss_imp_glGetStringi(void);
void ss_imp_wglGetCurrentDC(void);
void ss_imp_wglGetExtensionsStringARB(void);
void ss_imp_wglGetExtensionsStringEXT(void);
void ss_imp_wglSwapIntervalEXT(void);
void ss_imp_wglGetSwapIntervalEXT(void);
void ss_imp_wglCreateContextAttribsARB(void);
void ss_imp_wglChoosePixelFormatARB(void);
void ss_imp_wglGetPixelFormatAttribivARB(void);
void ss_imp_wglGetPixelFormatAttribfvARB(void);
void ss_imp_glGetShaderiv(void);
void ss_imp_glGetProgramiv(void);
void ss_imp_glGetShaderInfoLog(void);
void ss_imp_glGetProgramInfoLog(void);
void ss_imp_glIsEnabled(void);
void ss_imp_glGenFramebuffers(void);
void ss_imp_glDeleteFramebuffers(void);
void ss_imp_glBindFramebuffer(void);
void ss_imp_glFramebufferTexture2D(void);
void ss_imp_glCheckFramebufferStatus(void);
void ss_imp_glGenRenderbuffers(void);
void ss_imp_glDeleteRenderbuffers(void);
void ss_imp_glBindRenderbuffer(void);
void ss_imp_glRenderbufferStorage(void);
void ss_imp_glFramebufferRenderbuffer(void);
void ss_imp_glBlitFramebuffer(void);
void ss_imp_glDrawBuffers(void);
void ss_imp_glReadBuffer(void);
void ss_imp_glGetAttribLocation(void);
void ss_imp_glGetActiveAttrib(void);
void ss_imp_glGetActiveUniform(void);
void ss_imp_glValidateProgram(void);
void ss_imp_glColorMask(void);
void ss_imp_glDepthMask(void);
void ss_imp_glDepthFunc(void);
void ss_imp_glCullFace(void);
void ss_imp_glFrontFace(void);
void ss_imp_glStencilFunc(void);
void ss_imp_glStencilOp(void);
void ss_imp_glStencilMask(void);
void ss_imp_glClearDepth(void);
void ss_imp_glClearStencil(void);
void ss_imp_glVertexAttrib1f(void);
void ss_imp_glVertexAttrib2f(void);
void ss_imp_glVertexAttrib3f(void);
void ss_imp_glVertexAttrib4f(void);

#endif
