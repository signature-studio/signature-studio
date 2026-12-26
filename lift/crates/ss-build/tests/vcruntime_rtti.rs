//! Issue #3391 (Type-B B1-3a): the MSVC x64 run-time type information of vcruntime140 (runtime/ss_vcruntime.c): __RTDynamicCast, __RTtypeid and
//! __RTCastToVoid. The C harness lays out synthetic Complete Object Locators, Class Hierarchy Descriptors and Base Class Descriptors in one byte array (an RVA
//! is an offset into it, and the image base is its start) and runs the handlers natively. The harness takes one case as its argument and prints "ok" when every
//! check of the case passes; a failed check prints its line and exits 1, and a stop that is not expected exits 1 too.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;

/// The cases: single inheritance (S : P), multiple inheritance with a secondary vtable and VfDelta (M : P, Q at 0x10), a virtual base (VD : virtual VB, with
/// the vbptr at 8 and the vbtable entry for vdisp 4 at 0x38), the failures (a downcast, an ambiguous base, NULL, and the stops of a reference cast and of
/// typeid(NULL)), and a COL with signature 0 (every handler stops by its name).
const C_VCRUNTIME_RTTI_HARNESS: &str = r#"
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
static uint8_t img[0x2000] __attribute__((aligned(16)));
static uint32_t heap_top = 0x40;

void ss_stop(const char *api, const char *why)
{
    (void)why;
    snprintf(stop_api, sizeof stop_api, "%s", api ? api : "");
    longjmp(stop_jmp, 1);
}

struct base_desc { uint32_t td; int32_t mdisp, pdisp, vdisp; };

static uint64_t va(uint32_t off)
{
    return (uint64_t)(uintptr_t)(img + off);
}

static void put(uint32_t off, uint64_t v, unsigned n)
{
    memcpy(img + off, &v, n);
}

static uint32_t alloc(uint32_t n)
{
    uint32_t off = heap_top;

    heap_top += (n + 15u) & ~15u;
    return off;
}

/* A TypeDescriptor: pVFTable and spare (16 B), then the name, which the handlers do not read. */
static uint32_t put_type(void)
{
    uint32_t td = alloc(32);

    put(td, 0, 8);
    put(td + 8, 0, 8);
    return td;
}

/* A Class Hierarchy Descriptor of n bases (b[0] is the class itself), its base array, and the Base Class Descriptors after the array. */
static uint32_t put_chd(uint32_t n, const struct base_desc *b)
{
    uint32_t chd = alloc(16), bca = alloc(4 * n), i;

    put(chd, 0, 4);
    put(chd + 4, 0, 4);
    put(chd + 8, n, 4);
    put(chd + 12, bca, 4);
    for (i = 0; i < n; i++) {
        uint32_t bcd = alloc(28);

        put(bca + 4u * i, bcd, 4);
        put(bcd, b[i].td, 4);
        put(bcd + 4, 0, 4);
        put(bcd + 8, (uint32_t)b[i].mdisp, 4);
        put(bcd + 12, (uint32_t)b[i].pdisp, 4);
        put(bcd + 16, (uint32_t)b[i].vdisp, 4);
        put(bcd + 20, 0, 4);
        put(bcd + 24, chd, 4);
    }
    return chd;
}

/* A Complete Object Locator: its pSelf is its own RVA, so the image base is the array's start. */
static uint32_t put_col(uint32_t sig, int32_t offset, uint32_t td, uint32_t chd)
{
    uint32_t col = alloc(24);

    put(col, sig, 4);
    put(col + 4, (uint32_t)offset, 4);
    put(col + 8, 0, 4);
    put(col + 12, td, 4);
    put(col + 16, chd, 4);
    put(col + 20, col, 4);
    return col;
}

/* A vtable whose slot [-1] holds the address of the COL. The vtable's own offset is returned. */
static uint32_t put_vtable(uint32_t col)
{
    uint32_t slot = alloc(16);

    put(slot, va(col), 8);
    return slot + 8;
}

static void put_vfptr(uint32_t at, uint32_t col)
{
    put(at, va(put_vtable(col)), 8);
}

static uint64_t dyn_cast(uint64_t inptr, int32_t vfdelta, uint64_t target, uint32_t is_reference)
{
    uint64_t stack[8] = { 0 };

    stack[5] = is_reference;
    R[1] = inptr;
    R[2] = (uint64_t)(int64_t)vfdelta;
    R[8] = 0;
    R[9] = target;
    R[4] = (uint64_t)(uintptr_t)stack;
    ss_imp___RTDynamicCast();
    return R[0];
}

static uint64_t typeid_of(uint64_t inptr)
{
    R[1] = inptr;
    ss_imp___RTtypeid();
    return R[0];
}

static uint64_t cast_to_void(uint64_t inptr)
{
    R[1] = inptr;
    ss_imp___RTCastToVoid();
    return R[0];
}

static void case_single(void)
{
    uint32_t td_s = put_type(), td_p = put_type(), td_x = put_type();
    const struct base_desc b[2] = { { td_s, 0, -1, 0 }, { td_p, 0, -1, 0 } };
    uint32_t col = put_col(1, 0, td_s, put_chd(2, b));
    uint32_t obj = alloc(16);
    uint64_t o = va(obj);

    put_vfptr(obj, col);
    CHECK(dyn_cast(o, 0, va(td_s), 0) == o);
    CHECK(dyn_cast(o, 0, va(td_p), 0) == o);
    CHECK(dyn_cast(o, 0, va(td_x), 0) == 0);
    CHECK(typeid_of(o) == va(td_s));
    CHECK(cast_to_void(o) == o);
}

static void case_multiple(void)
{
    uint32_t td_m = put_type(), td_p = put_type(), td_q = put_type(), td_x = put_type();
    const struct base_desc b[3] = { { td_m, 0, -1, 0 }, { td_p, 0, -1, 0 }, { td_q, 0x10, -1, 0 } };
    uint32_t chd = put_chd(3, b);
    uint32_t col = put_col(1, 0, td_m, chd);
    uint32_t col_q = put_col(1, 0x10, td_m, chd);
    uint32_t obj = alloc(0x20);
    uint64_t o = va(obj);

    put_vfptr(obj, col);
    put_vfptr(obj + 0x10, col_q);
    CHECK(dyn_cast(o, 0, va(td_m), 0) == o);
    CHECK(dyn_cast(o, 0, va(td_p), 0) == o);
    CHECK(dyn_cast(o, 0, va(td_q), 0) == o + 0x10);
    CHECK(dyn_cast(o, 0, va(td_x), 0) == 0);
    CHECK(dyn_cast(o + 0x10, 0, va(td_m), 0) == o);
    CHECK(dyn_cast(o + 0x10, 0, va(td_p), 0) == o);
    CHECK(dyn_cast(o + 0x10, 0, va(td_q), 0) == o + 0x10);
    CHECK(dyn_cast(o + 0x10, -0x10, va(td_p), 0) == o);
    CHECK(dyn_cast(o - 0x10, 0x10, va(td_q), 0) == o + 0x10);
    CHECK(typeid_of(o + 0x10) == va(td_m));
    CHECK(cast_to_void(o + 0x10) == o);
}

static void case_virtual(void)
{
    uint32_t td_vd = put_type(), td_vb = put_type(), td_x = put_type();
    const struct base_desc b[2] = { { td_vd, 0, -1, 0 }, { td_vb, 0, 8, 4 } };
    uint32_t col = put_col(1, 0, td_vd, put_chd(2, b));
    uint32_t obj = alloc(0x80);
    uint32_t vbtable = alloc(16);
    uint64_t o = va(obj);

    put_vfptr(obj, col);
    put(obj + 8, va(vbtable), 8);
    put(vbtable + 4, 0x38, 4);
    CHECK(dyn_cast(o, 0, va(td_vd), 0) == o);
    CHECK(dyn_cast(o, 0, va(td_vb), 0) == o + 0x40);
    CHECK(dyn_cast(o, 0, va(td_x), 0) == 0);
    CHECK(typeid_of(o) == va(td_vd));
    CHECK(cast_to_void(o) == o);
}

static void case_failures(void)
{
    uint32_t td_b = put_type(), td_d = put_type(), td_e = put_type();
    const struct base_desc bb[1] = { { td_b, 0, -1, 0 } };
    const struct base_desc eb[3] = { { td_e, 0, -1, 0 }, { td_b, 0, -1, 0 }, { td_b, 0x30, -1, 0 } };
    uint32_t col_b = put_col(1, 0, td_b, put_chd(1, bb));
    uint32_t col_e = put_col(1, 0, td_e, put_chd(3, eb));
    uint32_t b_obj = alloc(0x40), e_obj = alloc(0x40);
    uint64_t bo = va(b_obj), eo = va(e_obj);

    put_vfptr(b_obj, col_b);
    put_vfptr(e_obj, col_e);
    CHECK(dyn_cast(bo, 0, va(td_d), 0) == 0);
    CHECK(dyn_cast(eo, 0, va(td_b), 0) == 0);
    CHECK(dyn_cast(eo, 0, va(td_e), 0) == eo);
    CHECK(dyn_cast(0, 0, va(td_b), 0) == 0);
    CHECK(cast_to_void(0) == 0);
    EXPECT_STOP("__RTDynamicCast", dyn_cast(bo, 0, va(td_d), 1));
    EXPECT_STOP("__RTDynamicCast", dyn_cast(eo, 0, va(td_b), 1));
    EXPECT_STOP("__RTDynamicCast", dyn_cast(0, 0, va(td_b), 1));
    EXPECT_STOP("__RTtypeid", typeid_of(0));
}

static void case_signature(void)
{
    uint32_t td = put_type();
    const struct base_desc b[1] = { { td, 0, -1, 0 } };
    uint32_t col = put_col(0, 0, td, put_chd(1, b));
    uint32_t obj = alloc(16);
    uint64_t o = va(obj);

    put_vfptr(obj, col);
    EXPECT_STOP("__RTDynamicCast", dyn_cast(o, 0, va(td), 0));
    EXPECT_STOP("__RTtypeid", typeid_of(o));
    EXPECT_STOP("__RTCastToVoid", cast_to_void(o));
}

int main(int argc, char **argv)
{
    if (argc != 2) return 2;
    if (strcmp(argv[1], "single") == 0) case_single();
    else if (strcmp(argv[1], "multiple") == 0) case_multiple();
    else if (strcmp(argv[1], "virtual") == 0) case_virtual();
    else if (strcmp(argv[1], "failures") == 0) case_failures();
    else if (strcmp(argv[1], "signature") == 0) case_signature();
    else return 2;
    printf("ok\n");
    return 0;
}
"#;

/// The harness, compiled once for the tests of this file.
fn harness_binary() -> &'static Path {
    static BIN: OnceLock<PathBuf> = OnceLock::new();
    BIN.get_or_init(|| {
        let runtime_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
        let dir = Path::new(env!("CARGO_TARGET_TMPDIR")).join("vcruntime_rtti");
        fs::create_dir_all(&dir).unwrap();
        let c_path = dir.join("rtti_harness.c");
        let bin_path = dir.join("rtti_harness.bin");
        fs::write(&c_path, C_VCRUNTIME_RTTI_HARNESS).unwrap();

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
            .expect("invoke cc to compile the vcruntime RTTI harness");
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
        .expect("run the vcruntime RTTI harness");
    let stdout = String::from_utf8_lossy(&run.stdout);
    let stderr = String::from_utf8_lossy(&run.stderr);
    assert!(
        run.status.success() && stdout.trim() == "ok",
        "case `{case}` failed (status {:?}):\nstdout:\n{stdout}\nstderr:\n{stderr}",
        run.status,
    );
}

/// A single inheritance chain (S : P at 0): the bases are found, an unrelated type is not, and typeid and __RTCastToVoid name the complete object.
#[test]
fn single_inheritance_finds_the_base_and_the_complete_object() {
    run_case("single");
}

/// Multiple inheritance (Q at 0x10): the pointer is adjusted to Q, a secondary vtable (COL.offset 0x10) gives the complete object, and VfDelta is read
/// with both signs (the vfptr is at inptr + VfDelta).
#[test]
fn multiple_inheritance_adjusts_the_pointer_through_secondary_vtables_and_vfdelta() {
    run_case("multiple");
}

/// A virtual base (VB at the vbptr + 0x38 through the vbtable entry for vdisp 4) is found with its pdisp and vdisp.
#[test]
fn virtual_base_is_found_through_its_vbtable() {
    run_case("virtual");
}

/// A downcast, an ambiguous base and a NULL pointer give NULL for a pointer cast; a reference cast that fails, and typeid of NULL, stop by name.
#[test]
fn failed_casts_give_null_and_the_reference_and_typeid_failures_stop() {
    run_case("failures");
}

/// A COL with signature 0 (the x86 layout) is not modelled: each handler stops by its name.
#[test]
fn a_locator_that_is_not_the_x64_layout_stops_each_handler_by_name() {
    run_case("signature");
}

/// Issue #3391: each handler is declared in ss_vcruntime.h, defined in ss_vcruntime.c, and routed by a row of ship6-imports.txt (vcruntime140.dll). The
/// handlers are defined once: ss_crt_vital.c and ss_crt_vital.h do not define the RTTI entries.
#[test]
fn rtti_handlers_are_routed_from_vcruntime140_and_defined_once_in_ss_vcruntime() {
    let manifest = Path::new(env!("CARGO_MANIFEST_DIR"));
    let runtime = manifest.join("../../runtime");
    let seeds = fs::read_to_string(manifest.join("../../harness/seeds/ship6-imports.txt")).unwrap();
    let header = fs::read_to_string(runtime.join("ss_vcruntime.h")).unwrap();
    let source = fs::read_to_string(runtime.join("ss_vcruntime.c")).unwrap();
    let crt_source = fs::read_to_string(runtime.join("ss_crt_vital.c")).unwrap();
    let crt_header = fs::read_to_string(runtime.join("ss_crt_vital.h")).unwrap();

    for api in ["__RTDynamicCast", "__RTtypeid", "__RTCastToVoid"] {
        let handler = format!("ss_imp_{api}");
        let row = format!("vcruntime140.dll {api} {handler}");
        assert!(
            seeds.lines().any(|line| line == row),
            "ship6-imports.txt has no row `{row}`"
        );
        assert!(
            header.contains(&format!("void {handler}(void);")),
            "ss_vcruntime.h declares {handler}"
        );
        assert!(
            source.contains(&format!("void {handler}(void)")),
            "ss_vcruntime.c defines {handler}"
        );
        assert!(
            !crt_source.contains(&handler) && !crt_header.contains(&handler),
            "{handler} is defined in ss_vcruntime.c only"
        );
    }
}
