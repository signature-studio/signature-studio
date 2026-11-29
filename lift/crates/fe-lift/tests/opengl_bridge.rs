//! Issue #1554 step ②: the pixel-format and OpenGL initialisation bridge of the runtime (runtime/fle_opengl.c), the part the FLEX engines
//! need before any drawing: ChoosePixelFormat, SetPixelFormat, wglCreateContext, wglMakeCurrent, glGetString, glViewport, glClearColor,
//! glClear, glGetError, SwapBuffers, and the unbinding and deletion of the context.
//!
//! The driver is C. It is compiled with clang together with runtime/fle_opengl.c and calls the fle_imp_* functions the way the import
//! thunks do: the integer arguments in R[1] (rcx), R[2] (rdx), R[8] (r8), R[9] (r9), the float arguments in X[0..3] (xmm0..xmm3), the
//! results in R[0]. The expected lines are written here from the definitions (Microsoft Learn: ChoosePixelFormat, SetPixelFormat,
//! wglCreateContext, wglMakeCurrent, SwapBuffers; the OpenGL 1.1 specification for glGetError: GL_INVALID_VALUE is 0x0501), not read
//! back from the C code.

use std::path::PathBuf;
use std::process::Command;

fn manifest() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
}

fn runtime_dir() -> PathBuf {
    manifest().join("../../runtime")
}

const DRIVER: &str = r#"
#include <stdio.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include "fle_runtime.h"
#include "fle_sse.h"
#include "fle_opengl.h"

uint64_t R[16];
fle_xmm X[16];
void fle_stop(const char *api, const char *why) { printf("STOP %s: %s\n", api, why); exit(3); }

static unsigned char pfd[40];

static void set_pfd(uint32_t flags)
{
    uint16_t n = 40, v = 1;
    memset(pfd, 0, sizeof pfd);
    memcpy(pfd, &n, 2);
    memcpy(pfd + 2, &v, 2);
    memcpy(pfd + 4, &flags, 4);
    pfd[8] = 0;   /* PFD_TYPE_RGBA */
    pfd[9] = 32;  /* cColorBits */
}

static void floats(float r, float g, float b, float a)
{
    X[0].f32[0] = r;
    X[1].f32[0] = g;
    X[2].f32[0] = b;
    X[3].f32[0] = a;
}

int main(void)
{
    const uint64_t hdc = 0x1001, other = 0x1002;
    uint64_t ctx;

    set_pfd(0x4 | 0x20 | 0x1); /* PFD_DRAW_TO_WINDOW | PFD_SUPPORT_OPENGL | PFD_DOUBLEBUFFER */
    R[1] = hdc; R[2] = (uint64_t)(uintptr_t)pfd; fle_imp_ChoosePixelFormat(); printf("ChoosePixelFormat %llu\n", (unsigned long long)R[0]);
    R[1] = hdc; R[2] = 1; R[8] = (uint64_t)(uintptr_t)pfd; fle_imp_SetPixelFormat(); printf("SetPixelFormat %llu\n", (unsigned long long)R[0]);
    R[1] = hdc; R[2] = 1; R[8] = (uint64_t)(uintptr_t)pfd; fle_imp_SetPixelFormat(); printf("SetPixelFormat-again %llu\n", (unsigned long long)R[0]);
    R[1] = other; fle_imp_wglCreateContext(); printf("wglCreateContext-no-format %llu\n", (unsigned long long)R[0]);
    R[1] = hdc; fle_imp_wglCreateContext(); ctx = R[0]; printf("wglCreateContext %s\n", ctx != 0 ? "nonzero" : "zero");
    R[1] = hdc; R[2] = ctx; fle_imp_wglMakeCurrent(); printf("wglMakeCurrent %llu\n", (unsigned long long)R[0]);
    R[1] = 0; fle_imp_wglGetCurrentContext(); printf("wglGetCurrentContext %s\n", R[0] == ctx ? "same" : "other");
    R[1] = 0x1F02; fle_imp_glGetString(); printf("glGetString-version %s\n", R[0] ? (const char *)(uintptr_t)R[0] : "NULL");
    R[1] = 0x1234; fle_imp_glGetString(); printf("glGetString-bad-enum %s\n", R[0] ? "non-NULL" : "NULL");
    fle_imp_glGetError(); printf("glGetError-after-bad-enum %llu\n", (unsigned long long)R[0]);
    R[1] = 0; R[2] = 0; R[8] = 640; R[9] = 480; fle_imp_glViewport(); printf("glViewport ok\n");
    floats(0.0f, 0.0f, 0.0f, 1.0f); fle_imp_glClearColor(); printf("glClearColor ok\n");
    R[1] = 0x4000 | 0x100; fle_imp_glClear(); printf("glClear ok\n");
    fle_imp_glGetError(); printf("glGetError %llu\n", (unsigned long long)R[0]);
    R[1] = 0; R[2] = 0; R[8] = (uint64_t)(uint32_t)-1; R[9] = 10; fle_imp_glViewport();
    fle_imp_glGetError(); printf("glViewport-negative-width %llu\n", (unsigned long long)R[0]);
    fle_imp_glGetError(); printf("glGetError-cleared %llu\n", (unsigned long long)R[0]);
    R[1] = 0x9999; fle_imp_glClear(); fle_imp_glGetError(); printf("glClear-bad-bits %llu\n", (unsigned long long)R[0]);
    R[1] = hdc; fle_imp_SwapBuffers(); printf("SwapBuffers %llu\n", (unsigned long long)R[0]);
    R[1] = other; fle_imp_SwapBuffers(); printf("SwapBuffers-no-format %llu\n", (unsigned long long)R[0]);
    R[1] = 0; R[2] = 0; fle_imp_wglMakeCurrent(); printf("wglMakeCurrent-unbind %llu\n", (unsigned long long)R[0]);
    R[1] = 0; fle_imp_wglGetCurrentContext(); printf("wglGetCurrentContext-after-unbind %llu\n", (unsigned long long)R[0]);
    R[1] = 0x1F02; fle_imp_glGetString(); printf("glGetString-no-context %s\n", R[0] ? "non-NULL" : "NULL");
    R[1] = ctx; fle_imp_wglDeleteContext(); printf("wglDeleteContext %llu\n", (unsigned long long)R[0]);
    R[1] = ctx; fle_imp_wglDeleteContext(); printf("wglDeleteContext-again %llu\n", (unsigned long long)R[0]);
    return 0;
}
"#;

const EXPECTED: [&str; 24] = [
    "ChoosePixelFormat 1",
    "SetPixelFormat 1",
    "SetPixelFormat-again 0",
    "wglCreateContext-no-format 0",
    "wglCreateContext nonzero",
    "wglMakeCurrent 1",
    "wglGetCurrentContext same",
    "glGetString-version 1.1.0",
    "glGetString-bad-enum NULL",
    "glGetError-after-bad-enum 1280",
    "glViewport ok",
    "glClearColor ok",
    "glClear ok",
    "glGetError 0",
    "glViewport-negative-width 1281",
    "glGetError-cleared 0",
    "glClear-bad-bits 1281",
    "SwapBuffers 1",
    "SwapBuffers-no-format 0",
    "wglMakeCurrent-unbind 1",
    "wglGetCurrentContext-after-unbind 0",
    "glGetString-no-context NULL",
    "wglDeleteContext 1",
    "wglDeleteContext-again 0",
];

fn run() -> Vec<String> {
    let dir = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join(format!("opengl_bridge-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let c = dir.join("driver.c");
    std::fs::write(&c, DRIVER).unwrap();
    let exe = dir.join("driver");
    let build = Command::new("clang")
        .args(["-O0", "-std=gnu11", "-Wall", "-Wextra", "-fPIE", "-pie", "-I"])
        .arg(runtime_dir())
        .arg(&c)
        .arg(runtime_dir().join("fle_opengl.c"))
        .arg("-o")
        .arg(&exe)
        .output()
        .expect("clang not found");
    assert!(build.status.success(), "clang failed: {}", String::from_utf8_lossy(&build.stderr));
    let out = Command::new(&exe).output().unwrap();
    assert!(out.status.success(), "the driver stopped: {}", String::from_utf8_lossy(&out.stdout));
    String::from_utf8(out.stdout).unwrap().lines().map(str::to_string).collect()
}

/// The sequence of the initialisation calls answers the expected values, in order, with no error (the page's values; the
/// negative cases answer FALSE or the error the page names).
#[test]
fn the_initialisation_sequence_answers_without_error() {
    assert_eq!(run(), EXPECTED);
}

/// The rows of the bridge are the functions the step names: each is declared in runtime/fle_opengl.h and defined in runtime/fle_opengl.c.
#[test]
fn every_bridge_function_is_declared_and_defined() {
    let header = std::fs::read_to_string(runtime_dir().join("fle_opengl.h")).unwrap();
    let source = std::fs::read_to_string(runtime_dir().join("fle_opengl.c")).unwrap();
    for api in [
        "ChoosePixelFormat",
        "SetPixelFormat",
        "SwapBuffers",
        "wglCreateContext",
        "wglMakeCurrent",
        "wglDeleteContext",
        "glGetString",
        "glGetError",
        "glViewport",
        "glClear",
        "glClearColor",
    ] {
        assert!(header.contains(&format!("void fle_imp_{api}(void);")), "{api}: not declared in fle_opengl.h");
        assert!(source.contains(&format!("void fle_imp_{api}(void)\n")), "{api}: not defined in fle_opengl.c");
    }
}
