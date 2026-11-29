/* OpenGL and pixel-format bridge (Issue #1554, step ②; see fle_opengl.c). Convention as fle_imports.h: arguments in R[1] (rcx), R[2] (rdx), R[8] (r8), R[9] (r9), float arguments in X[0..3]; the return value in R[0]. */
#ifndef FLE_OPENGL_H
#define FLE_OPENGL_H

/* gdi32!ChoosePixelFormat: int f(HDC rcx, const PIXELFORMATDESCRIPTOR *rdx). */
void fle_imp_ChoosePixelFormat(void);
/* gdi32!SetPixelFormat: BOOL f(HDC rcx, int edx, const PIXELFORMATDESCRIPTOR *r8). */
void fle_imp_SetPixelFormat(void);
/* gdi32!SwapBuffers: BOOL f(HDC rcx). */
void fle_imp_SwapBuffers(void);

/* opengl32!wglCreateContext: HGLRC f(HDC rcx). */
void fle_imp_wglCreateContext(void);
/* opengl32!wglMakeCurrent: BOOL f(HDC rcx, HGLRC rdx). */
void fle_imp_wglMakeCurrent(void);
/* opengl32!wglGetCurrentContext: HGLRC f(void). */
void fle_imp_wglGetCurrentContext(void);
/* opengl32!wglDeleteContext: BOOL f(HGLRC rcx). */
void fle_imp_wglDeleteContext(void);

/* opengl32!glGetString: const GLubyte *f(GLenum ecx). */
void fle_imp_glGetString(void);
/* opengl32!glGetError: GLenum f(void). */
void fle_imp_glGetError(void);
/* opengl32!glViewport: void f(GLint ecx, GLint edx, GLsizei r8d, GLsizei r9d). */
void fle_imp_glViewport(void);
/* opengl32!glClear: void f(GLbitfield ecx). */
void fle_imp_glClear(void);
/* opengl32!glClearColor: void f(GLclampf xmm0, GLclampf xmm1, GLclampf xmm2, GLclampf xmm3). */
void fle_imp_glClearColor(void);

#endif
