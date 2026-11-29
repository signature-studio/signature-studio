//! Issue #1578: the desk's compose is offered at a slice end of a callback too (runtime/fle_thread.c fle_progress_slice, the depth above FLE_PREEMPT_MAX_DEPTH: no switch there, and before this change
//! the slice end did nothing but the audio hand-over). Native, the real runtime files (the list of tests/gpu7_ring_poll.rs) and stub guest functions (the scaffold of harness/gpu7/ring_poll.c).
//! Expected values are written here from the design of the issue, not read back from the C code:
//!   (i)   at a callback depth above FLE_PREEMPT_MAX_DEPTH, 8 slice ends (8 * FLE_PREEMPT_SLICE_DISPATCHES indirect calls) offer the compose at least 8 times (the hook is called once per slice end);
//!   (ii)  while the window table is being written (fle_win_table_begin without its end; nested brackets too) no offer is made; after the last end, one slice end offers it once;
//!   (iii) at depth 1 (no callback) the offer is not made by the slice end (the scheduler's own points are unchanged).

mod etxt_common;

use std::path::PathBuf;
use std::process::Command;

fn manifest() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
}
fn rt() -> PathBuf {
    manifest().join("../../runtime")
}
fn work() -> PathBuf {
    let d = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join("desk_compose_cadence");
    std::fs::create_dir_all(&d).unwrap();
    d
}

/// the runtime files that fle_thread.c needs natively (the list of gpu7_ring_poll.rs), fle_win.c among them (the table's brackets)
const OBJS: [&str; 31] = [
    "fle_api2_call", "fle_appview", "fle_callback", "fle_class", "fle_comctl", "fle_cursor", "fle_env", "fle_event", "fle_gdc", "fle_gdi", "fle_host", "fle_imports", "fle_glob", "fle_input", "fle_layered", "fle_locale", "fle_mxcsr",
    "fle_raster", "fle_sys", "fle_thread", "fle_time", "fle_token", "fle_vfs", "fle_visrgn", "fle_vmap", "fle_vol", "fle_wall_ia2", "fle_wall_ia2w", "fle_win", "fle_x87", "fle_x87ctl",
];

const PROG: &str = r##"
#define _GNU_SOURCE
#include <stdint.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "fle_runtime.h"
#include "fle_sse.h"
#include "fle_dispatch.h"
#include "fle_imports.h"
#include "fle_env.h"
#include "fle_modules.h"
#include "fle_callback.h"
#include "fle_class.h"
#include "fle_sys.h"
#include "fle_proc.h"
#include "fle_event.h"
#include "fle_win.h"
#include "fle_thread.h"
#include "fle_vfs.h"
#include "fle_locale.h"
#include "fle_sysinfo.h"
#include "fle_x87ctl.h"
#include "fle_mxcsr.h"
#include "fle_input.h"
void fle_imp_CreateThread(void);
void fle_imp_WaitForSingleObject(void);
void fle_win_table_begin(void);
void fle_win_table_end(void);
unsigned fle_win_table_writing(void);

uint64_t R[16];
fle_eflags FL;
fle_xmm X[16];
static uint64_t stk[0x4000] __attribute__((aligned(4096)));
#define E0 ((uint64_t)(uintptr_t)stk + 0x10000 + 8)
#define RET0 UINT64_C(0xdead0000)
#define A(x) ((uint64_t)(uintptr_t)(x))
#define INF 0xFFFFFFFFu
#define CALL4(f, a, b, c, d) do { R[1] = (a); R[2] = (b); R[8] = (c); R[9] = (d); R[4] -= 8; fle_st(R[4], 8, 0xAAAA0000); f(); R[4] += 8; } while (0)
static uint64_t H_CREATE(uint64_t start, uint64_t param, uint32_t flags, uint64_t ptid) { uint64_t sp0 = R[4]; R[4] = (R[4] - 0x40) & ~UINT64_C(15); R[4] -= 8; fle_st(R[4], 8, 0xAAAA0000); fle_st(R[4] + 0x28, 8, flags); fle_st(R[4] + 0x30, 8, ptid); R[1] = 0; R[2] = 0; R[8] = start; R[9] = param; fle_imp_CreateThread(); R[4] = sp0; return R[0]; }
static uint32_t W1(uint64_t h, uint32_t ms) { CALL4(fle_imp_WaitForSingleObject, h, ms, 0, 0); return (uint32_t)R[0]; }
static void boot(void) { R[4] = E0; fle_st(E0, 8, RET0); fle_teb_set_stack(A(stk), A(stk) + sizeof stk); }

#define VA(k) (0x1000u + 0x10u * (k))
static void th_done(void) { R[0] = 0; }
const fle_fn_entry fle_dispatch_table[] = { { VA(0), th_done } };
const uint64_t fle_dispatch_count = sizeof fle_dispatch_table / sizeof fle_dispatch_table[0];

/* the hook of the desk: fle_thread.c calls it at a slice end of a callback when the window table is not being written; the test counts the calls */
static int offers;
void fle_desk_poll_in_callback(void) { offers++; }

static int checks, failed;
#define CHECK(c, ...) do { checks++; if (!(c)) { failed++; printf("FAIL line %d: ", __LINE__); printf(__VA_ARGS__); printf("\n"); } } while (0)

/* n slice ends, as fle_dispatch.h counts them: one per FLE_PREEMPT_SLICE_DISPATCHES indirect calls of the guest */
static void slices(unsigned n)
{
    uint64_t end = fle_progress_count + (uint64_t)n * FLE_PREEMPT_SLICE_DISPATCHES;
    while (fle_progress_count < end) {
        if (__builtin_expect(++fle_progress_count >= fle_progress_limit, 0) && fle_progress_slice) fle_progress_slice();
    }
}

int main(void)
{
    uint64_t h;
    int before, d;

    boot();
    h = H_CREATE(VA(0), 0, 0, 0);       /* from the first CreateThread on the slices are counted (preempt armed) */
    W1(h, INF);

    /* (iii) at depth 1, the slice ends do not offer the compose */
    fle_callback_depth_set(1);
    before = offers;
    slices(8);
    d = offers - before;
    CHECK(d == 0, "(iii) at depth 1: %d offers in 8 slice ends (must be 0)", d);

    /* (i) inside a callback (depth 2: a window procedure called by DispatchMessageW), 8 slice ends offer the compose at least 8 times */
    fle_callback_depth_set(2);
    before = offers;
    slices(8);
    d = offers - before;
    printf("(i) depth %u, 8 slice ends: %d offers (must be at least 8)\n", fle_callback_depth(), d);
    CHECK(d >= 8, "(i) inside a callback: %d offers in 8 slice ends (must be at least 8)", d);

    /* (ii) while the window table is being written, no offer; nested brackets too; after the last end, one slice end offers once */
    fle_win_table_begin();
    before = offers;
    slices(8);
    d = offers - before;
    printf("(ii) window table being written (count %u): %d offers in 8 slice ends (must be 0)\n", fle_win_table_writing(), d);
    CHECK(d == 0, "(ii) while the table is written: %d offers (must be 0)", d);
    fle_win_table_begin();
    fle_win_table_end();
    CHECK(fle_win_table_writing() == 1, "(ii) a nested bracket keeps the count at 1: %u", fle_win_table_writing());
    fle_win_table_end();
    CHECK(fle_win_table_writing() == 0, "(ii) the count is 0 after the last end: %u", fle_win_table_writing());
    before = offers;
    slices(1);
    d = offers - before;
    printf("(ii) after the writes: %d offer in 1 slice end (must be 1)\n", d);
    CHECK(d == 1, "(ii) after the writes: %d offers in one slice end (must be 1)", d);

    printf("desk_compose_cadence: %d checks, %d failed\n", checks, failed);
    return failed ? 1 : 0;
}
"##;

#[test]
fn a_slice_end_inside_a_callback_offers_the_compose_and_not_while_the_window_table_is_written() {
    let dir = work();
    let tag = etxt_common::per_process("cadence");
    let obj = dir.join(&tag);
    std::fs::create_dir_all(&obj).unwrap();
    let mut objs: Vec<PathBuf> = Vec::new();
    for n in OBJS.iter() {
        let o = obj.join(format!("{n}.o"));
        let cc = Command::new("clang")
            .args(["-O0", "-std=gnu11", "-w", "-fPIE", "-c", "-I"])
            .arg(rt())
            .arg(rt().join(format!("{n}.c")))
            .arg("-o")
            .arg(&o)
            .env("TMPDIR", &dir)
            .output()
            .expect("clang not found");
        assert!(cc.status.success(), "clang failed for {n}: {}", String::from_utf8_lossy(&cc.stderr));
        objs.push(o);
    }
    let src = obj.join("desk_compose_cadence.c");
    std::fs::write(&src, PROG).unwrap();
    let exe = work().join(etxt_common::uniq("cadence"));
    let cc = Command::new("clang")
        .args(["-O0", "-std=gnu11", "-w", "-fPIE", "-pthread", "-I"])
        .arg(rt())
        .arg(&src)
        .arg(manifest().join("tests/support/mutex_real_stub.c"))
        .args(&objs)
        .arg("-o")
        .arg(&exe)
        .arg("-lm")
        .output()
        .expect("clang not found");
    assert!(cc.status.success(), "clang failed: {}", String::from_utf8_lossy(&cc.stderr));
    let run = Command::new(&exe).output().expect("run");
    let out = String::from_utf8_lossy(&run.stdout).to_string();
    assert!(run.status.success() && out.contains(", 0 failed"), "{out}\n{}", String::from_utf8_lossy(&run.stderr));
    print!("{out}");
    let _ = std::fs::remove_dir_all(&obj);
    let _ = std::fs::remove_file(&exe);
}
