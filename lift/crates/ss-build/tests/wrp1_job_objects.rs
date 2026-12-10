use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

/// The scratch directory of the test: inside the repository (AGENTS.md forbids files outside it), removed on exit.
struct ScratchDir(PathBuf);

impl Drop for ScratchDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// The job-object walls of runtime/ss_wall_wrp1.c (Issue #1742: the two rows of harness/seeds/ship6-imports.txt), each checked for its stops (a stop names
/// the API). Guest addresses are host addresses here (as in c_runtime_fixes.rs). The stubs are the runtime
/// functions that the walls call and that are not linked: ss_stop, the last error, the close hook and the UTF-16 string reader (the same semantics as
/// runtime/ss_env.c).
const C_WRP1_JOB_HARNESS: &str = r##"
#include <setjmp.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_imports.h"
#include "ss_vfs.h"
#include "ss_wall_wrp1.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

uint64_t R[16];

static int g_expect_stop;
static jmp_buf g_stop_jmp;
static char g_stop_api[64];
static char g_stop_why[512];
static uint32_t g_last_error;
static int (*g_close_hook)(uint64_t h);
static uint64_t g_h1, g_h2, g_h3, g_h4;
static uint8_t g_info[112];
static uint16_t g_name_sig[] = {'S', 'i', 'g', 0};
static uint16_t g_name_sig_lower[] = {'s', 'i', 'g', 0};
static uint16_t g_name_long[262];

void ss_stop(const char *api, const char *why)
{
    if (g_expect_stop) {
        snprintf(g_stop_api, sizeof g_stop_api, "%s", api ? api : "");
        snprintf(g_stop_why, sizeof g_stop_why, "%s", why ? why : "");
        longjmp(g_stop_jmp, 1);
    }
    fprintf(stderr, "UNEXPECTED ss_stop(%s): %s\n", api ? api : "", why ? why : "");
    abort();
}

void ss_set_last_error(uint32_t code)
{
    g_last_error = code;
}

void ss_vfs_add_close_hook(int (*hook)(uint64_t h))
{
    g_close_hook = hook;
}

uint16_t *ss_w_read_alloc(const char *api, uint64_t guest, size_t maxlen, size_t *len)
{
    size_t n = 0, i;
    uint16_t *p;
    if (guest == 0) ss_stop(api, "NULL string pointer");
    while (ss_ld(guest + 2u * n, 2) != 0) {
        n++;
        if (n > maxlen) ss_stop(api, "string longer than the supported limit");
    }
    p = malloc((n + 1) * sizeof *p);
    if (!p) ss_stop(api, "out of memory");
    for (i = 0; i <= n; i++) p[i] = (uint16_t)ss_ld(guest + 2u * i, 2);
    *len = n;
    return p;
}

static void call_create(uint64_t attrs, uint64_t name)
{
    R[1] = attrs;
    R[2] = name;
    ss_imp_CreateJobObjectW();
}

static uint64_t call_set_info(uint64_t h, uint32_t cls, uint64_t info, uint32_t cb)
{
    R[1] = h;
    R[2] = cls;
    R[8] = info;
    R[9] = cb;
    ss_imp_SetInformationJobObject();
    return R[0];
}

static void stop_create_with_attributes(void) { call_create(1, 0); }
static void stop_create_long_name(void) { call_create(0, (uint64_t)(uintptr_t)g_name_long); }
static void stop_set_short_buffer(void) { call_set_info(g_h1, 9u, (uint64_t)(uintptr_t)g_info, 8u); }
static void stop_set_other_class(void) { call_set_info(g_h1, 1u, (uint64_t)(uintptr_t)g_info, 108u); }
static void stop_set_unissued(void) { call_set_info(SS_JOB_HANDLE_BASE + 4u * 1000u, 9u, (uint64_t)(uintptr_t)g_info, 108u); }

static void expect_stop(void (*fn)(void), const char *api)
{
    g_expect_stop = 1;
    if (setjmp(g_stop_jmp) == 0) {
        fn();
        g_expect_stop = 0;
        fprintf(stderr, "FAIL: no stop in %s\n", api);
        exit(1);
    }
    g_expect_stop = 0;
    CHECK(strcmp(g_stop_api, api) == 0);
}

int main(void)
{
    size_t i;

    for (i = 0; i < 261; i++) g_name_long[i] = 'a';
    memset(g_info, 0, sizeof g_info);
    CHECK(ss_job_live() == 0);

    call_create(0, 0);
    g_h1 = R[0];
    CHECK(g_h1 == SS_JOB_HANDLE_BASE + 4u);
    CHECK(ss_job_live() == 1);

    call_create(0, (uint64_t)(uintptr_t)g_name_sig);
    g_h2 = R[0];
    CHECK(g_h2 == SS_JOB_HANDLE_BASE + 8u);
    CHECK(ss_job_live() == 2);

    g_last_error = 0;
    call_create(0, (uint64_t)(uintptr_t)g_name_sig);
    g_h3 = R[0];
    CHECK(g_h3 != g_h2 && g_h3 != 0);
    CHECK(ss_job_live() == 2);
    CHECK(g_last_error == 183u);

    call_create(0, (uint64_t)(uintptr_t)g_name_sig_lower);
    g_h4 = R[0];
    CHECK(g_h4 != 0);
    CHECK(ss_job_live() == 3);

    CHECK(g_close_hook(0x1234u) == 0);
    CHECK(g_close_hook(g_h3) == 1 && R[0] == 1);
    CHECK(ss_job_live() == 3);
    CHECK(g_close_hook(g_h2) == 1 && R[0] == 1);
    CHECK(ss_job_live() == 2);

    call_create(0, (uint64_t)(uintptr_t)g_name_sig);
    CHECK(R[0] != 0);
    CHECK(ss_job_live() == 3);

    CHECK(call_set_info(g_h1, 9u, (uint64_t)(uintptr_t)g_info, 108u) == 1);
    CHECK(call_set_info(g_h1, 9u, (uint64_t)(uintptr_t)g_info, 20u) == 1);
    CHECK(call_set_info(0, 9u, (uint64_t)(uintptr_t)g_info, 108u) == 0);
    CHECK(g_last_error == 6u);

    expect_stop(stop_create_with_attributes, "CreateJobObjectW");
    expect_stop(stop_create_long_name, "CreateJobObjectW");
    expect_stop(stop_set_short_buffer, "SetInformationJobObject");
    expect_stop(stop_set_other_class, "SetInformationJobObject");
    expect_stop(stop_set_unissued, "SetInformationJobObject");

    CHECK(g_close_hook(g_h1) == 1 && R[0] == 1);
    CHECK(ss_job_live() == 2);
    g_last_error = 0;
    CHECK(call_set_info(g_h1, 9u, (uint64_t)(uintptr_t)g_info, 108u) == 0);
    CHECK(g_last_error == 6u);
    CHECK(g_close_hook(g_h1) == 1 && R[0] == 0);
    CHECK(g_last_error == 6u);

    R[1] = g_h4;
    R[2] = UINT64_C(0xFFFFFFFFFFFFFFFF);
    ss_imp_AssignProcessToJobObject();
    CHECK(R[0] == 1);
    R[1] = g_h1;
    R[2] = UINT64_C(0xFFFFFFFFFFFFFFFF);
    ss_imp_AssignProcessToJobObject();
    CHECK(R[0] == 0);
    CHECK(g_last_error == 6u);

    printf("ok\n");
    return 0;
}
"##;

fn run_wrp1_job_suite() {
    let runtime_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
    let scratch = ScratchDir(
        Path::new(env!("CARGO_MANIFEST_DIR")).join(format!("../../../.tmp-wrp1-job-objects-{}", std::process::id())),
    );
    fs::create_dir_all(&scratch.0).expect("create the scratch directory");
    let c_path = scratch.0.join("job_objects.c");
    let bin_path = scratch.0.join("job_objects");

    fs::write(&c_path, C_WRP1_JOB_HARNESS).expect("write C job object harness");

    let compile = Command::new("cc")
        .args([
            "-std=gnu11",
            "-O2",
            "-Wall",
            "-Wextra",
            "-Werror",
            "-Wno-attributes",
            "-Wno-deprecated-declarations",
            "-Wno-maybe-uninitialized",
        ])
        .arg(format!("-I{}", runtime_dir.display()))
        .arg(&c_path)
        .arg(runtime_dir.join("ss_wall_wrp1.c"))
        .arg("-o")
        .arg(&bin_path)
        .output()
        .expect("invoke cc to compile the job object test");

    assert!(
        compile.status.success(),
        "cc failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        compile.status,
        String::from_utf8_lossy(&compile.stdout),
        String::from_utf8_lossy(&compile.stderr),
    );

    let run = Command::new(&bin_path).output().expect("run compiled job object test");

    assert!(
        run.status.success(),
        "job object test failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        run.status,
        String::from_utf8_lossy(&run.stdout),
        String::from_utf8_lossy(&run.stderr),
    );
}

#[test]
fn the_job_object_walls_answer_as_the_wrapper_needs() {
    run_wrp1_job_suite();
}
