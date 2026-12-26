//! Issue #3042 (Type-B B1-3): the C++ exception handling of vcruntime140 on x64, EH3 part (runtime/ss_vcruntime.c, `__CxxFrameHandler3`).
//!
//! The C harness lays out a synthetic FuncInfo (one try block with one handler, an IP-to-state map and an unwind map), a ThrowInfo with one
//! CatchableType and the TypeDescriptors, all in one byte array: an RVA is an offset into it and the image base is its start. The handler runs natively
//! with the arguments of the unwinder (ExceptionRecord in R[1], DispatcherContext in R[9]). The harness takes one case as its argument and prints "ok" when
//! every check of the case passes; a failed check prints its line and exits 1, and a stop that is not expected exits 1 too.
//!
//! Not covered here (Issue #3042 stays open): a catch that takes the thrown type and a destructor's unwind action. Both stop the run by name in the code, but no
//! test fixes that stop as the expected result, since neither is modelled yet. Also not covered: the throw itself (`_CxxThrowException` stops by name in
//! ss_env.c, tested by c_runtime_fixes.rs), the EH4 layout (`__CxxFrameHandler4` stops by name) and the per-thread exception state (`__current_exception*`,
//! `uncaught_exceptions`). The x64 `setjmp`/`longjmp` is in ss_crt_vital.c (Issue #3087), tested by vcruntime_setjmp.rs.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;

const C_VCRUNTIME_EH_HARNESS: &str = r#"
#include <setjmp.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_vcruntime.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

#define EXPECT_STOP(api, stmt) do { \
    stop_api[0] = 0; \
    if (setjmp(stop_jmp) == 0) { \
        stmt; \
        fprintf(stderr, "FAIL %s:%d: the run did not stop\n", __FILE__, __LINE__); \
        exit(1); \
    } \
    CHECK(strcmp(stop_api, api) == 0); \
} while (0)

uint64_t R[16];

static jmp_buf stop_jmp;
static char stop_api[64];
static char stop_why[512];
static uint8_t img[0x2000] __attribute__((aligned(16)));
static uint32_t heap_top = 0x40;
static uint8_t rec[0x100] __attribute__((aligned(16)));
static uint8_t dc[0x50] __attribute__((aligned(16)));
static uint32_t fi_rva;
static uint32_t fi_rva_override;
static uint32_t ip_entries = 3;
static int image_null;

void ss_stop(const char *api, const char *why)
{
    snprintf(stop_api, sizeof stop_api, "%s", api ? api : "");
    snprintf(stop_why, sizeof stop_why, "%s", why ? why : "");
    longjmp(stop_jmp, 1);
}

static int in_range(uint64_t a, const void *p, size_t n)
{
    uint64_t base = (uint64_t)(uintptr_t)p;

    return a >= base && a - base < n;
}

/* The probe of the guest memory: the synthetic image, the records and the FuncInfo RVA are readable, and no other address is. With a NULL image base the
 * low page is accepted too, as the wasm probe accepts it (ss_thread_wasm.c): the handler must refuse it before the probe is asked. */
int ss_guest_readable(uint64_t a)
{
    return in_range(a, img, sizeof img) || in_range(a, rec, sizeof rec) || in_range(a, dc, sizeof dc) || in_range(a, &fi_rva, sizeof fi_rva) ||
           (image_null && a < 0x10000u);
}

static uint32_t alloc(uint32_t n)
{
    uint32_t off = heap_top;

    heap_top += (n + 15u) & ~15u;
    return off;
}

static void put(uint32_t off, uint64_t v, unsigned n)
{
    memcpy(img + off, &v, n);
}

static void put_rec(uint32_t off, uint64_t v, unsigned n)
{
    memcpy(rec + off, &v, n);
}

static uint64_t at(uint32_t off)
{
    return (uint64_t)(uintptr_t)(img + off);
}

/* A TypeDescriptor with the decorated name at +0x10. */
static uint32_t put_type(const char *name)
{
    size_t n = strlen(name);
    uint32_t td = alloc(0x10 + (uint32_t)n + 1u);

    memcpy(img + td + 0x10, name, n + 1);
    return td;
}

/* A ThrowInfo whose CatchableTypeArray has one type, td. */
static uint32_t put_throw(uint32_t td)
{
    uint32_t ct = alloc(28), arr = alloc(8), ti = alloc(16);

    put(ct, 0, 4);
    put(ct + 4, td, 4);
    put(ct + 8, 0, 12);
    put(ct + 20, 0, 4);
    put(ct + 24, 0, 4);
    put(arr, 1, 4);
    put(arr + 4, ct, 4);
    put(ti, 0, 4);
    put(ti + 4, 0, 4);
    put(ti + 8, 0, 4);
    put(ti + 12, arr, 4);
    return ti;
}

/* A FuncInfo of the function at RVA 0x1000: one try block [0, 0] with one handler (htd is its TypeDescriptor, 0 for catch(...)), the IP map
 * 0x1000 -> -1, 0x1008 -> 0 (the try), 0x1020 -> -1, and the unwind map of state 0 (to -1, with the action given). */
static uint32_t put_fi(uint32_t magic, uint32_t htd, uint32_t action)
{
    uint32_t ipm = alloc(24), um = alloc(8), harr = alloc(16), tm = alloc(20), fi = alloc(36);

    put(ipm, 0x1000, 4);
    put(ipm + 4, (uint32_t)-1, 4);
    put(ipm + 8, 0x1008, 4);
    put(ipm + 12, 0, 4);
    put(ipm + 16, 0x1020, 4);
    put(ipm + 20, (uint32_t)-1, 4);
    put(um, (uint32_t)-1, 4);
    put(um + 4, action, 4);
    put(harr, 0, 4);
    put(harr + 4, htd, 4);
    put(harr + 8, 0, 4);
    put(harr + 12, 0x1234, 4);
    put(tm, 0, 4);
    put(tm + 4, 0, 4);
    put(tm + 8, 0, 4);
    put(tm + 12, 1, 4);
    put(tm + 16, harr, 4);
    put(fi, magic, 4);
    put(fi + 4, 1, 4);
    put(fi + 8, um, 4);
    put(fi + 12, 1, 4);
    put(fi + 16, tm, 4);
    put(fi + 20, ip_entries, 4);
    put(fi + 24, ipm, 4);
    put(fi + 28, 0, 4);
    put(fi + 32, 0, 4);
    return fi;
}

/* Runs __CxxFrameHandler3 for a throw of the type `thrown` (NULL: no type) at the return address pc_rva of a frame whose handler takes `caught` (NULL:
 * catch(...)). nargs is the number of ExceptionInformation entries, and the thrower's image is the array (the fourth entry). */
static void run(uint32_t magic, const char *caught, const char *thrown, uint32_t pc_rva, uint32_t flags, uint32_t nargs, uint32_t action)
{
    uint32_t htd = caught ? put_type(caught) : 0;
    uint32_t ti = put_throw(put_type(thrown ? thrown : ".?AVunused@@"));
    uint32_t fi;

    fi = put_fi(magic, htd, action);
    fi_rva = fi_rva_override ? fi_rva_override : fi;
    memset(rec, 0, sizeof rec);
    memset(dc, 0, sizeof dc);
    put_rec(4, flags, 4);
    put_rec(0x18, nargs, 4);
    put_rec(0x20, 0x19930520u, 8);
    put_rec(0x28, at(alloc(16)), 8);
    put_rec(0x30, at(ti), 8);
    put_rec(0x38, at(0), 8);
    {
        uint64_t hdp = (uint64_t)(uintptr_t)&fi_rva, pc = at(pc_rva), image = image_null ? 0 : at(0);

        memcpy(dc + 0x00, &pc, 8);
        memcpy(dc + 0x08, &image, 8);
        memcpy(dc + 0x38, &hdp, 8);
    }
    R[1] = (uint64_t)(uintptr_t)rec;
    R[2] = 0;
    R[8] = 0;
    R[9] = (uint64_t)(uintptr_t)dc;
    R[0] = 99;
    ss_imp___CxxFrameHandler3();
}

static void check_continue(void)
{
    CHECK(R[0] == 1);
}

int main(int argc, char **argv)
{
    const char *c = argc > 1 ? argv[1] : "";

    if (strcmp(c, "other") == 0) {
        run(0x19930520u, ".?AVB@@", ".?AVA@@", 0x1010, 0, 4, 0);
        check_continue();
    } else if (strcmp(c, "outside") == 0) {
        run(0x19930520u, ".?AVA@@", ".?AVA@@", 0x1030, 0, 4, 0);
        check_continue();
    } else if (strcmp(c, "edge") == 0) {
        run(0x19930520u, ".?AVA@@", ".?AVA@@", 0x1008, 0, 4, 0);
        check_continue();
    } else if (strcmp(c, "unwind") == 0) {
        run(0x19930520u, ".?AVA@@", ".?AVA@@", 0x1010, 2, 4, 0);
        check_continue();
    } else if (strcmp(c, "magic") == 0) {
        EXPECT_STOP("__CxxFrameHandler3", run(0x19930522u, ".?AVA@@", ".?AVA@@", 0x1010, 0, 4, 0));
    } else if (strcmp(c, "not_throw") == 0) {
        EXPECT_STOP("__CxxFrameHandler3", run(0x19930520u, ".?AVA@@", ".?AVA@@", 0x1010, 0, 0, 0));
    } else if (strcmp(c, "three") == 0) {
        EXPECT_STOP("__CxxFrameHandler3", run(0x19930520u, ".?AVB@@", ".?AVA@@", 0x1010, 0, 3, 0));
        CHECK(strstr(stop_why, "fewer than four ExceptionInformation entries") != NULL);
    } else if (strcmp(c, "unreadable") == 0) {
        fi_rva_override = 0x7fff0000u;
        EXPECT_STOP("__CxxFrameHandler3", run(0x19930520u, ".?AVA@@", ".?AVA@@", 0x1010, 0, 4, 0));
        CHECK(strstr(stop_why, "the FuncInfo at") != NULL);
        CHECK(strstr(stop_why, "is not readable") != NULL);
    } else if (strcmp(c, "low_page") == 0) {
        image_null = 1;
        EXPECT_STOP("__CxxFrameHandler3", run(0x19930520u, ".?AVA@@", ".?AVA@@", 0x1010, 0, 4, 0));
        CHECK(strstr(stop_why, "the FuncInfo at") != NULL);
        CHECK(strstr(stop_why, "is not readable") != NULL);
    } else if (strcmp(c, "count") == 0) {
        ip_entries = 0x20000u;
        EXPECT_STOP("__CxxFrameHandler3", run(0x19930520u, ".?AVA@@", ".?AVA@@", 0x1010, 0, 4, 0));
        CHECK(strstr(stop_why, "the IP-to-state map has 131072 entries") != NULL);
    } else {
        fprintf(stderr, "unknown case %s\n", c);
        return 2;
    }
    printf("ok\n");
    return 0;
}
"#;

/// The harness, compiled once for the tests of this file.
fn harness_binary() -> &'static Path {
    static BIN: OnceLock<PathBuf> = OnceLock::new();
    BIN.get_or_init(|| {
        let runtime_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
        let dir = Path::new(env!("CARGO_TARGET_TMPDIR")).join("vcruntime_eh");
        fs::create_dir_all(&dir).unwrap();
        let c_path = dir.join("eh_harness.c");
        let bin_path = dir.join("eh_harness.bin");
        fs::write(&c_path, C_VCRUNTIME_EH_HARNESS).unwrap();

        let compile = Command::new("cc")
            .args([
                "-std=gnu11",
                "-O0",
                "-Wall",
                "-Wextra",
                "-Werror",
                "-Wno-unused-parameter",
                "-Wno-attributes",
            ])
            .arg(format!("-I{}", runtime_dir.display()))
            .arg(&c_path)
            .arg(runtime_dir.join("ss_vcruntime.c"))
            .arg("-o")
            .arg(&bin_path)
            .output()
            .expect("invoke cc to compile the vcruntime EH harness");
        assert!(
            compile.status.success(),
            "cc failed:\nstdout:\n{}\nstderr:\n{}",
            String::from_utf8_lossy(&compile.stdout),
            String::from_utf8_lossy(&compile.stderr),
        );
        bin_path
    })
}

fn run_case(case: &str) {
    let run = Command::new(harness_binary())
        .arg(case)
        .output()
        .expect("run the vcruntime EH harness");
    let stdout = String::from_utf8_lossy(&run.stdout);
    let stderr = String::from_utf8_lossy(&run.stderr);
    assert!(
        run.status.success() && stdout.trim() == "ok",
        "case `{case}` failed (status {:?}):\nstdout:\n{stdout}\nstderr:\n{stderr}",
        run.status,
    );
}

/// A catch of another type does not take the throw: the search continues (ExceptionContinueSearch).
#[test]
fn a_catch_of_another_type_continues_the_search() {
    run_case("other");
}

/// A frame whose return address lies outside its try block continues the search.
#[test]
fn a_frame_outside_its_try_block_continues_the_search() {
    run_case("outside");
}

/// The state is looked up at ControlPc - 1: a return address at the first byte after the call (the try edge) is not inside the try.
#[test]
fn the_state_of_a_return_address_is_looked_up_one_byte_back() {
    run_case("edge");
}

/// Pass 2 of a frame without an unwind action (no destructor of its objects) continues the unwind.
#[test]
fn an_unwind_without_a_destructor_continues() {
    run_case("unwind");
}

/// A FuncInfo that is not the EH3 layout (the EH4 magic) stops by name.
#[test]
fn a_funcinfo_that_is_not_eh3_stops_by_name() {
    run_case("magic");
}

/// An exception whose ExceptionInformation is not a C++ throw (no ThrowInfo) stops by name.
#[test]
fn an_exception_that_is_not_a_cxx_throw_stops_by_name() {
    run_case("not_throw");
}

/// Three ExceptionInformation entries have no ImageBase, so the ThrowInfo has no image to be read against: the record is not a C++ throw and stops by name.
#[test]
fn three_arguments_have_no_thrower_image_and_stop_by_name() {
    run_case("three");
}

/// A FuncInfo outside the readable guest memory stops by name: the probe is asked before the FuncInfo is read.
#[test]
fn an_unreadable_funcinfo_stops_by_name() {
    run_case("unreadable");
}

/// A FuncInfo at a low address (a NULL image base, so the RVA is the address) stops by name: the low page is refused before the probe is asked.
#[test]
fn a_low_page_funcinfo_stops_by_name() {
    run_case("low_page");
}

/// A table count over EH3_MAX_ENTRIES (a malformed FuncInfo) stops by name before the table is read.
#[test]
fn an_oversized_table_count_stops_by_name() {
    run_case("count");
}

/// Issue #3042: the EH3 frame handler is routed from vcruntime140 by its row of ship6-imports.txt (the B1-3a precedent), and that row is the only one.
#[test]
fn the_eh3_frame_handler_is_routed_from_vcruntime140() {
    let manifest = Path::new(env!("CARGO_MANIFEST_DIR"));
    let seeds = fs::read_to_string(manifest.join("../../harness/seeds/ship6-imports.txt")).unwrap();
    let row = "vcruntime140.dll __CxxFrameHandler3 ss_imp___CxxFrameHandler3";

    assert!(
        seeds.lines().any(|line| line == row),
        "ship6-imports.txt has the row `{row}`"
    );
    assert_eq!(
        seeds.lines().filter(|line| line.contains("__CxxFrameHandler3")).count(),
        1,
        "ship6-imports.txt has one row for __CxxFrameHandler3"
    );
}

/// Issue #3042: ss_imp___CxxFrameHandler3 is declared in ss_vcruntime.h and defined in ss_vcruntime.c only.
#[test]
fn the_eh3_frame_handler_is_defined_once_in_ss_vcruntime() {
    let runtime = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
    let header = fs::read_to_string(runtime.join("ss_vcruntime.h")).unwrap();
    let source = fs::read_to_string(runtime.join("ss_vcruntime.c")).unwrap();
    let handler = "ss_imp___CxxFrameHandler3";

    assert!(
        header.contains(&format!("void {handler}(void);")),
        "ss_vcruntime.h declares {handler}"
    );
    assert!(
        source.contains(&format!("void {handler}(void)")),
        "ss_vcruntime.c defines {handler}"
    );
    for other in ["ss_env.c", "ss_crt_vital.c", "ss_seh.c"] {
        let text = fs::read_to_string(runtime.join(other)).unwrap();
        assert!(!text.contains(handler), "{handler} is not defined in {other}");
    }
}
