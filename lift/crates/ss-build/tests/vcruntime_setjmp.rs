//! Issue #3087: the vcruntime140 setjmp and longjmp (runtime/ss_crt_vital.c) and the landing of a setjmp call through the IAT.
//!
//! Part 1 lifts a synthetic PE whose caller calls `__intrinsic_setjmp` through its IAT slot and then `longjmp`. The return address of the setjmp
//! call is a landing: it is a function of its own in the module, and the caller imports `ss_landing_run` to run the rest of its frame.
//! Part 2 runs the C runtime without a wasm module. The lifted caller's part is emulated: the import call stores the return address at rsp-8
//! (runtime/ss_env.h, c_stub_inner), and the rest of the frame runs under the landing registration that ss_landing_run makes.

use ss_wasmgen::{compile, Config};
use std::collections::HashMap;
use std::path::Path;
use std::process::Command;

const IMAGE_BASE: u64 = 0x400000;
/// The import directory: one descriptor for vcruntime140.dll, its IAT at 0x3060 (`__intrinsic_setjmp` at 0x3060, `longjmp` at 0x3068).
const IDATA_RVA: u32 = 0x3000;

/// `__intrinsic_setjmp`, `longjmp` and the caller (at RVA 0x1000): the setjmp call returns to 0x1014 (the landing); if it returns 0, the caller
/// calls longjmp(buf, 7) and comes back to 0x1014 with RAX = 7, so it returns from the landing (jnz).
fn caller() -> Vec<u8> {
    vec![
        0x48, 0x81, 0xec, 0x28, 0x01, 0x00, 0x00, // sub rsp,0x128
        0x48, 0x8d, 0x4c, 0x24, 0x20, // lea rcx,[rsp+0x20]
        0x31, 0xd2, // xor edx,edx
        0xff, 0x15, 0x4c, 0x20, 0x00, 0x00, // call [rip+0x204c]  (__intrinsic_setjmp, next ip 0x1014)
        0x85, 0xc0, // test eax,eax                          (0x1014: the landing)
        0x75, 0x10, // jnz 0x1028
        0x48, 0x8d, 0x4c, 0x24, 0x20, // lea rcx,[rsp+0x20]
        0xba, 0x07, 0x00, 0x00, 0x00, // mov edx,7
        0xff, 0x15, 0x40, 0x20, 0x00, 0x00, // call [rip+0x2040]  (longjmp, next ip 0x1028)
        0x48, 0x81, 0xc4, 0x28, 0x01, 0x00, 0x00, // add rsp,0x128     (0x1028)
        0xc3, // ret
    ]
}

const LANDING: u64 = IMAGE_BASE + 0x1014;

fn w16(b: &mut [u8], o: usize, v: u16) {
    b[o..o + 2].copy_from_slice(&v.to_le_bytes());
}
fn w32(b: &mut [u8], o: usize, v: u32) {
    b[o..o + 4].copy_from_slice(&v.to_le_bytes());
}
fn w64(b: &mut [u8], o: usize, v: u64) {
    b[o..o + 8].copy_from_slice(&v.to_le_bytes());
}

/// A PE32+ with .text (RVA 0x1000, the caller), .pdata (one function) and .idata (the import directory of vcruntime140.dll, which names the
/// setjmp import `setjmp_name` and `longjmp`). Image base 0x400000.
fn pe(code: &[u8], setjmp_name: &str) -> Vec<u8> {
    let mut b = vec![0u8; 0xc00];
    let (lf, opt) = (0x80usize, 0x80 + 24);
    let sec = opt + 240;
    w16(&mut b, 0, 0x5a4d);
    w32(&mut b, 0x3c, lf as u32);
    w32(&mut b, lf, 0x4550);
    let f = lf + 4;
    w16(&mut b, f, 0x8664);
    w16(&mut b, f + 2, 3);
    w16(&mut b, f + 16, 240);
    w16(&mut b, f + 18, 0x2022);
    w16(&mut b, opt, 0x20b);
    w32(&mut b, opt + 16, 0x1000);
    w64(&mut b, opt + 24, IMAGE_BASE);
    w32(&mut b, opt + 32, 0x1000);
    w32(&mut b, opt + 36, 0x200);
    w32(&mut b, opt + 56, 0x4000);
    w32(&mut b, opt + 60, 0x400);
    w16(&mut b, opt + 68, 3);
    w32(&mut b, opt + 108, 16);
    w32(&mut b, opt + 112 + 8, IDATA_RVA);
    w32(&mut b, opt + 112 + 12, 40);
    w32(&mut b, opt + 112 + 3 * 8, 0x2000);
    w32(&mut b, opt + 112 + 3 * 8 + 4, 12);
    let mut section = |i: usize, name: &[u8], vs: u32, rva: u32, rs: u32, rp: u32, ch: u32| {
        let s = sec + 40 * i;
        b[s..s + name.len()].copy_from_slice(name);
        w32(&mut b, s + 8, vs);
        w32(&mut b, s + 12, rva);
        w32(&mut b, s + 16, rs);
        w32(&mut b, s + 20, rp);
        w32(&mut b, s + 36, ch);
    };
    section(0, b".text", 0x400, 0x1000, 0x400, 0x400, 0x60000020);
    section(1, b".pdata", 0x200, 0x2000, 0x200, 0x800, 0x40000040);
    section(2, b".idata", 0x200, IDATA_RVA, 0x200, 0xa00, 0xc0000040);
    b[0x400..0x400 + code.len()].copy_from_slice(code);
    w32(&mut b, 0x800, 0x1000);
    w32(&mut b, 0x804, 0x1000 + code.len() as u32);
    w32(&mut b, 0x808, 0x2100);
    b[0x900..0x904].copy_from_slice(&[1, 0, 0, 0]);
    // the import directory (RVA 0x3000 = file 0xa00): the descriptor, then the null descriptor. The thunks (ILT at +0x40, IAT at +0x60) name the
    // hint/name entries at +0x100 and +0x120; the DLL name is at +0x80.
    let at = |rva: u32| rva as usize - IDATA_RVA as usize + 0xa00;
    let (hn_setjmp, hn_longjmp) = (IDATA_RVA + 0x100, IDATA_RVA + 0x120);
    w32(&mut b, at(IDATA_RVA), IDATA_RVA + 0x40);
    w32(&mut b, at(IDATA_RVA) + 12, IDATA_RVA + 0x80);
    w32(&mut b, at(IDATA_RVA) + 16, IDATA_RVA + 0x60);
    for thunk in [IDATA_RVA + 0x40, IDATA_RVA + 0x60] {
        w64(&mut b, at(thunk), hn_setjmp as u64);
        w64(&mut b, at(thunk) + 8, hn_longjmp as u64);
    }
    let dll = b"vcruntime140.dll";
    b[at(IDATA_RVA + 0x80)..at(IDATA_RVA + 0x80) + dll.len()].copy_from_slice(dll);
    for (rva, s) in [(hn_setjmp, setjmp_name), (hn_longjmp, "longjmp")] {
        let o = at(rva) + 2;
        b[o..o + s.len()].copy_from_slice(s.as_bytes());
    }
    b
}

fn have(tool: &str) -> bool {
    Command::new(tool).arg("--version").output().is_ok()
}

#[test]
fn the_setjmp_call_through_the_iat_is_a_landing_of_the_lifted_caller() {
    let data = pe(&caller(), "__intrinsic_setjmp");
    let mut ci: HashMap<String, String> = HashMap::new();
    ci.insert(
        "vcruntime140.dll!__intrinsic_setjmp".into(),
        "ss_imp___intrinsic_setjmp".into(),
    );
    ci.insert("vcruntime140.dll!longjmp".into(), "ss_imp_longjmp".into());
    let conf = Config {
        export_funcs: true,
        hybrid_r: Some(0x2000),
        c_imports: Some(ci),
        ..Config::default()
    };
    let c = compile(&data, &[], &[], &conf).expect("compile");
    assert_eq!(&c.wasm[..4], b"\0asm");
    assert!(c.fidx.contains_key(&(IMAGE_BASE + 0x1000)), "the caller is a function");
    assert!(
        c.fidx.contains_key(&LANDING),
        "the return address of the setjmp call is a lowered function of its own (the landing)"
    );
    for name in ["ss_imp___intrinsic_setjmp", "ss_imp_longjmp", "ss_landing_run"] {
        assert!(
            c.wasm.windows(name.len()).any(|w| w == name.as_bytes()),
            "the module imports {name}"
        );
    }
    let dir = Path::new(env!("CARGO_TARGET_TMPDIR")).join("vcruntime_setjmp");
    std::fs::create_dir_all(&dir).unwrap();
    let wasm = dir.join("caller.wasm");
    std::fs::write(&wasm, &c.wasm).unwrap();
    if have("wasm-validate") {
        let o = Command::new("wasm-validate").arg(&wasm).output().unwrap();
        assert!(
            o.status.success(),
            "wasm-validate: {}",
            String::from_utf8_lossy(&o.stderr)
        );
    } else {
        eprintln!("SKIPPED wasm-validate: not installed");
    }
}

#[test]
fn a_call_of_another_import_at_the_same_place_is_not_a_landing() {
    let data = pe(&caller(), "_strlen");
    let conf = Config {
        export_funcs: true,
        hybrid_r: Some(0x2000),
        c_imports: Some(HashMap::new()),
        ..Config::default()
    };
    let c = compile(&data, &[], &[], &conf).expect("compile");
    assert!(!c.fidx.contains_key(&LANDING), "only the setjmp imports make a landing");
    assert!(
        !c.wasm.windows(14).any(|w| w == b"ss_landing_run"),
        "no landing, no ss_landing_run"
    );
}

/// The runtime part. `ss_landing_run` (ss_seh.c) is emulated: the registration (LAND, rsp) and the rest of the frame in one function.
const CRT_HARNESS: &str = r#"
#include <setjmp.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_imports.h"
#include "ss_crt_vital.h"
#include "ss_dispatch.h"
#include "ss_x87ctl.h"
#include "ss_xmm.h"

uint64_t R[16];
ss_xmm X[16];

void ss_set_last_error(uint32_t code) { (void)code; }
void ss_ucrt_set_errno(int e) { (void)e; }

uint64_t ss_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9)
{
    (void)va; (void)rcx; (void)rdx; (void)r8; (void)r9;
    return 0;
}

static jmp_buf stop_jmp;
static char stop_api[64];

void ss_stop(const char *api, const char *why)
{
    (void)why;
    snprintf(stop_api, sizeof stop_api, "%s", api ? api : "");
    longjmp(stop_jmp, 1);
}

#define LAND 0x401014ull
#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

static uint8_t stack_mem[4096] __attribute__((aligned(16)));
static uint64_t jb[32] __attribute__((aligned(16)));
static uint64_t sp;
static int landed;

static uint64_t jba(void) { return (uint64_t)(uintptr_t)jb; }

/* the call of an import by lifted code: its return address is stored at rsp-8 and R[4] is that address (c_stub_inner) */
static void call_import(void (*fn)(void), uint64_t ret)
{
    R[4] = sp;
    ss_st(sp - 8, 8, ret);
    R[4] = sp - 8;
    fn();
    R[4] = sp;
}

static void load_guest_state(void)
{
    int n;
    R[1] = jba();
    R[2] = 0x55;
    R[3] = 0xb1; R[5] = 0xb5; R[6] = 0xb6; R[7] = 0xb7;
    for (n = 12; n < 16; n++) R[n] = 0xc0 + (uint64_t)n;
    for (n = 6; n < 16; n++) { X[n].u64[0] = 0x1000 + (uint64_t)n; X[n].u64[1] = 0x2000 + (uint64_t)n; }
    ss_mxcsr = 0x3fc0;
    ss_x87.cw = 0x027f;
}

static void clobber_guest_state(void)
{
    int n;
    R[3] = 0; R[5] = 0; R[6] = 0; R[7] = 0;
    for (n = 12; n < 16; n++) R[n] = 0;
    for (n = 6; n < 16; n++) { X[n].u64[0] = 0; X[n].u64[1] = 0; }
    ss_mxcsr = 0x1f80;
    ss_x87.cw = 0x037f;
}

static void check_saved_buffer(void)
{
    uint64_t b = jba();
    int n;
    CHECK(ss_ld(b + 0x00, 8) == 0x55);
    CHECK(ss_ld(b + 0x08, 8) == 0xb1);
    CHECK(ss_ld(b + 0x10, 8) == sp);
    CHECK(ss_ld(b + 0x18, 8) == 0xb5);
    CHECK(ss_ld(b + 0x20, 8) == 0xb6);
    CHECK(ss_ld(b + 0x28, 8) == 0xb7);
    for (n = 12; n < 16; n++) CHECK(ss_ld(b + 0x30 + 8 * (uint64_t)(n - 12), 8) == 0xc0 + (uint64_t)n);
    CHECK(ss_ld(b + 0x50, 8) == LAND);
    CHECK(ss_ld(b + 0x58, 4) == 0x3fc0);
    CHECK(ss_ld(b + 0x5c, 2) == 0x027f);
    for (n = 6; n < 16; n++) {
        CHECK(ss_ld(b + 0x60 + 16 * (uint64_t)(n - 6), 8) == 0x1000 + (uint64_t)n);
        CHECK(ss_ld(b + 0x68 + 16 * (uint64_t)(n - 6), 8) == 0x2000 + (uint64_t)n);
    }
}

static void check_restored_state(uint64_t want)
{
    int n;
    CHECK(R[0] == want);
    CHECK(R[4] == sp);
    CHECK(R[3] == 0xb1); CHECK(R[5] == 0xb5); CHECK(R[6] == 0xb6); CHECK(R[7] == 0xb7);
    for (n = 12; n < 16; n++) CHECK(R[n] == 0xc0 + (uint64_t)n);
    for (n = 6; n < 16; n++) {
        CHECK(X[n].u64[0] == 0x1000 + (uint64_t)n);
        CHECK(X[n].u64[1] == 0x2000 + (uint64_t)n);
    }
    CHECK(ss_mxcsr == 0x3fc0);
    CHECK(ss_x87.cw == 0x027f);
}

/* ss_landing_run for the landing LAND: the frame's rest runs after the registration; the longjmp comes back here */
static void run_landing(uint64_t value)
{
    ss_landing lj;

    landed = 0;
    ss_landing_push(&lj, LAND, R[4]);
    if (SS_LANDING_SETJMP(&lj) == 0) {
        clobber_guest_state();
        R[4] = sp - 0x100;
        R[1] = jba();
        R[2] = value;
        ss_imp_longjmp();
        fprintf(stderr, "FAIL longjmp returned\n");
        exit(1);
    }
    landed = 1;
    check_restored_state(value ? value : 1);
    ss_landing_pop(&lj);
}

int main(void)
{
    static void (*const setjmps[])(void) = { ss_imp___intrinsic_setjmp, ss_imp__setjmp, ss_imp__setjmpex };
    unsigned k;

    sp = (uint64_t)(uintptr_t)(stack_mem + 2048);

    for (k = 0; k < 3; k++) {
        R[4] = sp;
        load_guest_state();
        call_import(setjmps[k], LAND);
        CHECK(R[0] == 0);
        check_saved_buffer();
    }

    R[4] = sp;
    load_guest_state();
    call_import(ss_imp___intrinsic_setjmp, LAND);
    run_landing(7);
    CHECK(landed);

    R[4] = sp;
    load_guest_state();
    call_import(ss_imp__setjmpex, LAND);
    run_landing(0);
    CHECK(landed);

    R[4] = sp;
    load_guest_state();
    call_import(ss_imp__setjmp, LAND);
    R[1] = jba();
    R[2] = 3;
    R[4] = sp;
    if (setjmp(stop_jmp) == 0) {
        ss_imp_longjmp();
        fprintf(stderr, "FAIL longjmp returned without a landing\n");
        exit(1);
    }
    CHECK(strcmp(stop_api, "longjmp") == 0);

    printf("ok\n");
    return 0;
}
"#;

fn run_crt_harness() -> std::process::Output {
    let runtime_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
    let dir = Path::new(env!("CARGO_TARGET_TMPDIR")).join("vcruntime_setjmp");
    std::fs::create_dir_all(&dir).unwrap();
    let c_path = dir.join("crt_harness.c");
    let bin_path = dir.join("crt_harness.bin");
    std::fs::write(&c_path, CRT_HARNESS).unwrap();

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
        .arg(runtime_dir.join("ss_crt_vital.c"))
        .arg(runtime_dir.join("ss_x87ctl.c"))
        .arg("-o")
        .arg(&bin_path)
        .arg("-lm")
        .arg("-Wl,--unresolved-symbols=ignore-all")
        .output()
        .expect("invoke cc");
    assert!(
        compile.status.success(),
        "cc failed:\n{}\n{}",
        String::from_utf8_lossy(&compile.stdout),
        String::from_utf8_lossy(&compile.stderr)
    );
    Command::new(&bin_path).output().expect("run the C harness")
}

#[test]
fn setjmp_saves_the_jump_buffer_and_longjmp_returns_to_the_landing_with_the_value() {
    let run = run_crt_harness();
    let out = String::from_utf8_lossy(&run.stdout);
    assert!(
        run.status.success(),
        "stdout: {out}\nstderr: {}",
        String::from_utf8_lossy(&run.stderr)
    );
    assert_eq!(out.trim(), "ok");
}
