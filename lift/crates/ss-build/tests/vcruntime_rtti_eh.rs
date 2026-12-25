//! Issue #3042 のうち MSVC x64 RTTI を検査する。setjmp/longjmp は `vcruntime_setjmp.rs` で別途検査する。
//! C++ EH3/EH4 の検査は含まない。catch 後の継続には、`ss-decode/src/seh.rs` と `ss-wasmgen/src/lib.rs` が C++ の
//! 例外メタデータから着地を供給し、`ss_seh_unwind_ex` が対象フレームの登録を取得できる必要がある。

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;

/// The image is one byte array, and its base is the COL's pSelf (the RVA of the COL), so the RVAs are offsets from img. Class D has the base B at mdisp 0x10
/// and a virtual base VB (vbptr at 8, the vbtable entry at 4 holds 0x38, so VB is at 0x40). Class E has B twice, which is ambiguous. The subobject B of D
/// (at 0x310) has a vfptr of its own, whose COL gives the complete object D at offset 0x10. The object at 0x2F0 has a COL whose offset is -0x10 (a signed
/// 32-bit field), so its complete object is D at 0x300.
const RTTI_HARNESS: &str = r#"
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

#define TD_D  0x180u
#define TD_B  0x1A0u
#define TD_VB 0x1C0u
#define TD_X  0x1E0u
#define TD_E  0x4C0u

uint64_t R[16];

static jmp_buf stop_jmp;
static char stop_api[64];
static uint8_t img[0x800] __attribute__((aligned(16)));
static uint64_t d, e;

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

/* The COL at col (its pTypeDescriptor is b[0], the class itself), the Class Hierarchy Descriptor at chd and its base array at bca; the Base Class
 * Descriptor of base i follows the array. */
static uint32_t bcd_at(uint32_t bca, uint32_t n, uint32_t i) { return bca + 4u * n + 28u * i; }

static void put_class(uint32_t col, uint32_t chd, uint32_t bca, uint32_t n, uint32_t flags, const struct base_desc *b)
{
    uint32_t i;

    put(col, 1, 4);
    put(col + 4, 0, 4);
    put(col + 8, 0, 4);
    put(col + 12, b[0].td, 4);
    put(col + 16, chd, 4);
    put(col + 20, col, 4);
    put(chd, 0, 4);
    put(chd + 4, flags, 4);
    put(chd + 8, n, 4);
    put(chd + 12, bca, 4);
    for (i = 0; i < n; i++) {
        uint32_t bcd = bcd_at(bca, n, i);

        put(bca + 4u * i, bcd, 4);
        put(bcd, b[i].td, 4);
        put(bcd + 4, i == 0 ? n - 1 : 0, 4);
        put(bcd + 8, (uint32_t)b[i].mdisp, 4);
        put(bcd + 12, (uint32_t)b[i].pdisp, 4);
        put(bcd + 16, (uint32_t)b[i].vdisp, 4);
        put(bcd + 20, 0, 4);
        put(bcd + 24, chd, 4);
    }
}

static void setup(void)
{
    static const struct base_desc d_bases[3] = { { TD_D, 0, -1, 0 }, { TD_B, 0x10, -1, 0 }, { TD_VB, 8, 8, 4 } };
    static const struct base_desc e_bases[3] = { { TD_E, 0, -1, 0 }, { TD_B, 0x10, -1, 0 }, { TD_B, 0x30, -1, 0 } };

    memset(img, 0, sizeof img);
    d = va(0x300);
    e = va(0x500);
    put_class(0x100, 0x200, 0x220, 3, 3, d_bases);
    put_class(0x400, 0x440, 0x460, 3, 5, e_bases);
    memcpy(img + TD_D + 16, ".?AVD@@", sizeof ".?AVD@@");
    memcpy(img + TD_B + 16, ".?AVB@@", sizeof ".?AVB@@");
    memcpy(img + TD_VB + 16, ".?AVVB@@", sizeof ".?AVVB@@");
    memcpy(img + TD_X + 16, ".?AVX@@", sizeof ".?AVX@@");
    memcpy(img + TD_E + 16, ".?AVE@@", sizeof ".?AVE@@");
    put(0x2A0, va(0x100), 8);
    put(0x300, va(0x2A8), 8);
    put(0x308, va(0x3C0), 8);
    put(0x3C4, 0x30, 4);
    put(0x4E0, va(0x400), 8);
    put(0x500, va(0x4E8), 8);
    put(0x600, 1, 4);
    put(0x604, 0x10, 4);
    put(0x608, 0, 4);
    put(0x60C, TD_D, 4);
    put(0x610, 0x200, 4);
    put(0x614, 0x600, 4);
    put(0x6A0, va(0x600), 8);
    put(0x310, va(0x6A8), 8);
    put(0x2C0, 1, 4);
    put(0x2C4, 0xFFFFFFF0u, 4);
    put(0x2C8, 0, 4);
    put(0x2CC, TD_D, 4);
    put(0x2D0, 0x200, 4);
    put(0x2D4, 0x2C0, 4);
    put(0x2D8, va(0x2C0), 8);
    put(0x2F0, va(0x2E0), 8);
}

static uint64_t cast(uint64_t vfptr_at, int32_t vfdelta, uint64_t source, uint64_t target, uint32_t is_reference)
{
    uint64_t stack[8] = { 0 };

    stack[5] = is_reference;
    R[1] = vfptr_at;
    R[2] = (uint64_t)(int64_t)vfdelta;
    R[8] = source;
    R[9] = target;
    R[4] = (uint64_t)(uintptr_t)stack;
    ss_imp___RTDynamicCast();
    return R[0];
}

static uint64_t typeid_of(uint64_t obj)
{
    R[1] = obj;
    ss_imp___RTtypeid();
    return R[0];
}

static uint64_t cast_to_void(uint64_t obj)
{
    R[1] = obj;
    ss_imp___RTCastToVoid();
    return R[0];
}

static void call_cast_d_b(void) { cast(d, 0, va(TD_D), va(TD_B), 0); }
static void call_ref_fail(void) { cast(d, 0, va(TD_D), va(TD_X), 1); }
static void call_typeid_null(void) { typeid_of(0); }
static void call_typeid_d(void) { typeid_of(d); }
static void call_void_d(void) { cast_to_void(d); }

static void expect_stop(void (*call)(void), const char *api)
{
    stop_api[0] = 0;
    if (setjmp(stop_jmp) == 0) {
        call();
        fprintf(stderr, "FAIL %s returned instead of stopping\n", api);
        exit(1);
    }
    CHECK(strcmp(stop_api, api) == 0);
}

static void run_casts(void)
{
    CHECK(cast(d, 0, va(TD_D), va(TD_D), 0) == d);
    CHECK(cast(d, 0, va(TD_D), va(TD_B), 0) == va(0x310));
    CHECK(cast(d, 0, va(TD_D), va(TD_VB), 0) == va(0x340));
    CHECK(cast(d, 0, va(TD_D), va(TD_X), 0) == 0);
    CHECK(cast(0, 0, va(TD_D), va(TD_B), 0) == 0);
    CHECK(cast(0, 0, va(TD_D), va(TD_B), 1) == 0);
    CHECK(cast(va(0x310), 0, va(TD_B), va(TD_D), 0) == d);
    CHECK(cast(va(0x310), 0, va(TD_B), va(TD_VB), 0) == va(0x340));
    CHECK(cast(va(0x310), 0x10, va(TD_D), va(TD_B), 0) == va(0x310));
    CHECK(cast(va(0x2F0), -0x10, va(TD_D), va(TD_D), 0) == d);
    CHECK(cast(va(0x2F0), -0x10, va(TD_D), va(TD_B), 0) == va(0x310));
    CHECK(cast(e, 0, va(TD_E), va(TD_E), 0) == e);
    CHECK(cast(e, 0, va(TD_E), va(TD_B), 0) == 0);

    /* The source must match both its type and its address, including across images. */
    {
        uint8_t other_td[32] = { 0 };
        uint64_t desc = (uint64_t)(uintptr_t)other_td;

        memcpy(other_td + 16, img + TD_B + 16, sizeof ".?AVB@@");
        CHECK(cast(va(0x310), 0, desc, va(TD_D), 0) == d);
        CHECK(cast(d, 0, desc, va(TD_D), 0) == 0);
        CHECK(cast(d, 0, va(TD_D), desc, 0) == va(0x310));
    }

    /* Private source: neither a downcast to the complete type nor a cross-cast may use it. */
    put(bcd_at(0x220, 3, 1) + 20, 0x05, 4);
    CHECK(cast(va(0x310), 0, va(TD_B), va(TD_D), 0) == 0);
    CHECK(cast(va(0x310), 0, va(TD_B), va(TD_VB), 0) == 0);
}

static void run_cast_stops(void)
{
    expect_stop(call_ref_fail, "__RTDynamicCast");
    setup();
    put(0x100, 0, 4);
    expect_stop(call_cast_d_b, "__RTDynamicCast");
}

static void run_subtrees(void)
{
    /* E has two B subobjects; each B points to the same virtual base VB. */
    static const struct base_desc diamond[5] = {
        { TD_E, 0, -1, 0 }, { TD_B, 0x10, -1, 0 }, { TD_VB, 0, 8, 4 }, { TD_B, 0x30, -1, 0 }, { TD_VB, 0, 8, 4 },
    };
    static const struct base_desc single[3] = { { TD_D, 0, -1, 0 }, { TD_B, 0, -1, 0 }, { TD_VB, 0, -1, 0 } };

    put_class(0x400, 0x440, 0x6C0, 5, 7, diamond);
    put(bcd_at(0x6C0, 5, 1) + 4, 1, 4);
    put(bcd_at(0x6C0, 5, 3) + 4, 1, 4);
    put(0x508, va(0x590), 8);
    put(0x594, 0x48, 4);
    put(0x550, va(0x568), 8);
    /* This secondary vfptr has its own COL, with the same CHD. */
    memcpy(img + 0x5A0, img + 0x400, 24);
    put(0x5A4, 0x50, 4);
    put(0x5B4, 0x5A0, 4);
    put(0x560, va(0x5A0), 8);
    CHECK(cast(e, 0, va(TD_E), va(TD_VB), 0) == va(0x550));
    CHECK(cast(va(0x550), 0, va(TD_VB), va(TD_B), 0) == 0);
    CHECK(cast(va(0x550), 0, va(TD_VB), va(TD_E), 0) == e);

    put_class(0x100, 0x200, 0x220, 3, 0, single);
    put(bcd_at(0x220, 3, 1) + 4, 1, 4);
    CHECK(cast(d, 0, va(TD_VB), va(TD_B), 0) == d);
    put(bcd_at(0x220, 3, 2) + 20, 0x05, 4);
    CHECK(cast(d, 0, va(TD_VB), va(TD_B), 0) == 0);
}

static void run_typeid(void)
{
    CHECK(typeid_of(d) == va(TD_D));
    CHECK(typeid_of(e) == va(TD_E));
    CHECK(typeid_of(va(0x310)) == va(TD_D));
    expect_stop(call_typeid_null, "__RTtypeid");
    setup();
    put(0x100, 0, 4);
    expect_stop(call_typeid_d, "__RTtypeid");
}

static void run_cast_to_void(void)
{
    CHECK(cast_to_void(0) == 0);
    CHECK(cast_to_void(d) == d);
    CHECK(cast_to_void(e) == e);
    CHECK(cast_to_void(va(0x310)) == d);
    /* A constructor's vfptr may still require a signed vtordisp adjustment. */
    put(0x604, 0x14, 4);
    put(0x608, 4, 4);
    put(0x30C, UINT32_C(0xFFFFFFFC), 4);
    CHECK(cast_to_void(va(0x310)) == d);
    CHECK(cast(va(0x310), 0, va(TD_B), va(TD_D), 0) == d);
    setup();
    put(0x100, 0, 4);
    expect_stop(call_void_d, "__RTCastToVoid");
}

int main(int argc, char **argv)
{
    const char *which = argc > 1 ? argv[1] : "";

    setup();
    if (strcmp(which, "casts") == 0) run_casts();
    else if (strcmp(which, "subtrees") == 0) run_subtrees();
    else if (strcmp(which, "cast_stops") == 0) run_cast_stops();
    else if (strcmp(which, "typeid") == 0) run_typeid();
    else if (strcmp(which, "cast_to_void") == 0) run_cast_to_void();
    else {
        fprintf(stderr, "unknown case %s\n", which);
        return 2;
    }
    printf("ok\n");
    return 0;
}
"#;

fn harness_binary() -> &'static PathBuf {
    static BIN: OnceLock<PathBuf> = OnceLock::new();
    BIN.get_or_init(|| {
        let runtime_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
        let dir = Path::new(env!("CARGO_TARGET_TMPDIR")).join("vcruntime_rtti_eh");
        std::fs::create_dir_all(&dir).unwrap();
        let c_path = dir.join("rtti_harness.c");
        let bin_path = dir.join("rtti_harness.bin");
        std::fs::write(&c_path, RTTI_HARNESS).unwrap();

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
            .arg("-lm")
            .output()
            .expect("invoke cc");
        assert!(
            compile.status.success(),
            "cc failed:\n{}\n{}",
            String::from_utf8_lossy(&compile.stdout),
            String::from_utf8_lossy(&compile.stderr)
        );
        bin_path
    })
}

fn run_case(case: &str) {
    let run = Command::new(harness_binary())
        .arg(case)
        .output()
        .expect("run the C harness");
    let out = String::from_utf8_lossy(&run.stdout);
    assert!(
        run.status.success(),
        "{case}: stdout: {out}\nstderr: {}",
        String::from_utf8_lossy(&run.stderr)
    );
    assert_eq!(out.trim(), "ok", "{case}");
}

#[test]
fn dynamic_cast_checks_source_identity_visibility_and_pointer_adjustments() {
    run_case("casts");
}

#[test]
fn dynamic_cast_distinguishes_shared_virtual_bases_from_ambiguous_targets() {
    run_case("subtrees");
}

#[test]
fn dynamic_cast_of_a_failing_reference_or_a_non_x64_locator_stops_by_name() {
    run_case("cast_stops");
}

#[test]
fn typeid_answers_the_complete_object_of_a_subobject_and_stops_on_null_or_a_non_x64_locator() {
    run_case("typeid");
}

#[test]
fn cast_to_void_answers_the_complete_object_and_stops_on_a_non_x64_locator() {
    run_case("cast_to_void");
}
