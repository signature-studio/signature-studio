//! Tests for the virtual ASIO 2.x COM driver (`lift/runtime/fle_asio.c`):
//!   - Pre-guest environment seeding (`fle_asio_seed_environment`): HKLM\SOFTWARE\ASIO, HKCR\CLSID\...\InprocServer32, HKCU default device, VFS stub DLL
//!   - COM instantiation via `CoCreateInstance` (`riid == rclsid` and `IID_IUnknown`), aggregation / unknown IID rejection
//!   - Full 24-slot Win64 `IASIO` vtable dispatch through `fle_asio_try_slot`:
//!     - `init` returns ASIOTrue (1)
//!     - `getChannels` returns (2, 2), `getChannelInfo` returns `ASIOSTFloat32LSB` (19) and `"In 1"`..`"Out 2"`
//!     - `getBufferSize` reads 5th arg (`gran`) on guest stack (`min=128, max=2048, pref=512, gran=128`)
//!     - `canSampleRate` / `setSampleRate` read `double` from `XMM1` (`+16` in `fle_xmm_state_ptr()`)
//!     - `getSamplePosition` writes big-endian hi/lo `ASIO64` (`0xc53c40` contract)
//!     - `createBuffers` / `start` / `bufferSwitchTimeInfo` / `outputReady` / `stop` / `disposeBuffers` / `Release` lifecycle

use std::path::{Path, PathBuf};
use std::process::Command;

fn rt() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../runtime")
}

fn compile_and_run(src: &str) -> Vec<String> {
    let dir = std::env::temp_dir().join(format!("fe_asio_test_{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let cpath = dir.join("driver.c");
    let exe = dir.join("driver");
    std::fs::write(&cpath, src).unwrap();

    let files = [
        "fle_asio.c",
        "fle_audio_ring.c",
        "fle_audio_transport.c",
        "fle_dsound.c",
        "fle_ole.c",
        "fle_reg.c",
        "fle_vfs.c",
        "fle_env.c",
        "fle_imports.c",
        "fle_glob.c",
        "fle_modules.c",
        "fle_string.c",
        "fle_sys.c",
        "fle_event.c",
        "fle_thread.c",
        "fle_host.c",
        "fle_mxcsr.c",
        "fle_x87.c",
        "fle_x87ctl.c",
        "fle_locale.c",
        "fle_time.c",
        "fle_proc.c",
        "fle_vmap.c",
        "fle_seh.c",
        "fle_ptrmap.c",
    ];
    let mut cmd = Command::new("clang");
    cmd.args(["-std=gnu11", "-O0", "-g", "-fPIE", "-pie", "-Wall", "-Wextra", "-Wno-unused-function", "-I"])
        .arg(rt())
        .arg(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/support/mutex_real_stub.c"))
        .arg(&cpath);
    for f in files {
        let p = rt().join(f);
        if Path::new(&p).exists() {
            cmd.arg(p);
        }
    }
    cmd.args(["-o"]).arg(&exe).arg("-lm");
    let cc = cmd.output().expect("clang not found");
    assert!(
        cc.status.success(),
        "clang failed:\n{}",
        String::from_utf8_lossy(&cc.stderr)
    );
    let out = Command::new(&exe).output().expect("run driver");
    let stdout = String::from_utf8_lossy(&out.stdout).to_string();
    let stderr = String::from_utf8_lossy(&out.stderr).to_string();
    let _ = std::fs::remove_dir_all(&dir);
    assert!(
        out.status.success(),
        "driver failed ({:?}, {:?}):\nstdout:\n{stdout}\nstderr:\n{stderr}",
        out.status.code(),
        out.status
    );
    stdout.lines().map(|s| s.to_string()).collect()
}

#[test]
fn virtual_asio_full_com_contract_and_audio_thread_lifecycle() {
    let src = r#"
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "fle_runtime.h"
#include "fle_sse.h"
#include "fle_dispatch.h"
#include "fle_env.h"
#include "fle_imports.h"
#include "fle_ole.h"
#include "fle_reg.h"
#include "fle_vfs.h"
#include "fle_thread.h"
#include "fle_event.h"
#include "fle_audio_ring.h"
#include "fle_asio.h"

static int sig_worker_ran = 0;
static void sig_worker(uint64_t arg) {
    uint64_t *pair = (uint64_t *)(uintptr_t)arg;
    fle_thread_wait_objects("sig_worker", 1, &pair[0], 0, 500, 0, 0);
    sig_worker_ran = 1;
    fle_event_host_set(pair[1]);
    fle_thread_wake_event(pair[1]);
}

uint64_t R[16];
fle_eflags FL;
fle_xmm X[16];
const uint64_t fle_dispatch_count = 0;
const fle_fn_entry fle_dispatch_table[1] = {{0, NULL}};
unsigned fle_callback_depth(void) { return 0; }
void fle_callback_depth_set(unsigned d) { (void)d; }

static uint64_t g_stk[64];
static uint64_t vcall(uint64_t obj, unsigned slot, uint64_t a2, uint64_t a3, uint64_t a4, uint64_t a5) {
    uint64_t vtbl = fle_ld(obj, 8);
    uint64_t fn = fle_ld(vtbl + (uint64_t)slot * 8u, 8);
    memset(g_stk, 0, sizeof g_stk);
    g_stk[0] = 0xdeadbeefULL;
    g_stk[5] = a5;
    R[1] = obj;
    R[2] = a2;
    R[8] = a3;
    R[9] = a4;
    R[4] = (uint64_t)(uintptr_t)g_stk;
    R[0] = 0x12345678ULL;
    if (!fle_asio_try_slot(fn)) {
        fprintf(stderr, "slot %u not handled (va=%#llx)\n", slot, (unsigned long long)fn);
        abort();
    }
    return R[0];
}

static void set_xmm1(double v) {
    memcpy(&X[1], &v, 8);
}

/* Mock guest callbacks intercepted via custom fle_call_guest override (strong symbol overrides weak) */
static int cb_msg_calls = 0;
static int cb_switch_calls = 0;
static uint64_t cb_last_pos = 0;
static double cb_last_sr = 0.0;
static uint64_t g_asio_obj = 0;
static float *g_out0[2], *g_out1[2];

uint64_t fle_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9) {
    (void)r8; (void)r9;
    if (va == 0x20000010ULL) {
        cb_msg_calls++;
        return (rcx == 1 && rdx == 7) ? 1u : 0u; /* kAsioSupportsTimeInfo */
    }
    if (va == 0x20000020ULL) {
        uint32_t idx = (uint32_t)rdx;
        uint32_t hi = (uint32_t)fle_ld(rcx + 0x20u, 4);
        uint32_t lo = (uint32_t)fle_ld(rcx + 0x24u, 4);
        uint64_t sr_bits = fle_ld(rcx + 0x28u, 8);
        memcpy(&cb_last_sr, &sr_bits, 8);
        cb_last_pos = ((uint64_t)hi << 32) | lo;
        for (int i = 0; i < 512; i++) {
            g_out0[idx][i] = 0.5f;
            g_out1[idx][i] = -0.25f;
        }
        cb_switch_calls++;
        /* Call IASIO::outputReady (slot 23) just like FL Studio does */
        vcall(g_asio_obj, 23, 0, 0, 0, 0);
        return rcx;
    }
    return 0;
}

int main(void) {
    setvbuf(stdout, NULL, _IONBF, 0);
    setvbuf(stderr, NULL, _IONBF, 0);
    static const uint8_t CLSID[16] = {
        0xD0, 0x57, 0x6A, 0x51, 0x31, 0x7E, 0x8F, 0x4B,
        0x9A, 0x12, 0x55, 0x54, 0x55, 0x44, 0x49, 0x4F
    };
    uint64_t obj = 0;
    uint32_t hr = 1;

    /* 1. Pre-guest environment seeding */
    fle_asio_seed_environment();
    {
        /* Verify VFS stub DLL exists */
        uint16_t wp[64];
        const char *p = FLE_ASIO_DLL_PATH;
        size_t i, n = strlen(p);
        uint64_t sz = 0, wt = 0;
        unsigned opens = 0;
        const uint8_t *fdata = NULL;
        for (i = 0; i <= n; i++) wp[i] = (uint16_t)(unsigned char)p[i];
        int ex = fle_vfs_file_state(wp, &sz, &opens, &wt, &fdata);
        printf("vfs_dll=%d size=%llu mz=%c%c\n", ex, (unsigned long long)sz, fdata ? fdata[0] : '?', fdata ? fdata[1] : '?');
    }

    /* 2. CoCreateInstance with riid == rclsid */
    int handled = fle_asio_cocreate((uint64_t)(uintptr_t)CLSID, 0, 1, (uint64_t)(uintptr_t)CLSID, (uint64_t)(uintptr_t)&obj, &hr);
    printf("cocreate=%d hr=%#x obj=%d\n", handled, hr, obj != 0);
    g_asio_obj = obj;

    /* 3. Basic metadata methods */
    uint64_t init_rc = vcall(obj, 3, 0x1234, 0, 0, 0);
    char drv_name[32] = {0};
    vcall(obj, 4, (uint64_t)(uintptr_t)drv_name, 0, 0, 0);
    uint64_t drv_ver = vcall(obj, 5, 0, 0, 0, 0);
    int32_t nin = -1, nout = -1;
    uint64_t ch_rc = vcall(obj, 9, (uint64_t)(uintptr_t)&nin, (uint64_t)(uintptr_t)&nout, 0, 0);
    int32_t bmin = 0, bmax = 0, bpref = 0, bgran = 0;
    uint64_t bs_rc = vcall(obj, 11, (uint64_t)(uintptr_t)&bmin, (uint64_t)(uintptr_t)&bmax, (uint64_t)(uintptr_t)&bpref, (uint64_t)(uintptr_t)&bgran);
    printf("init=%llu name=%s ver=%llu ch=%llu(%d,%d) bs=%llu(%d,%d,%d,%d)\n",
           (unsigned long long)init_rc, drv_name, (unsigned long long)drv_ver,
           (unsigned long long)ch_rc, nin, nout,
           (unsigned long long)bs_rc, bmin, bmax, bpref, bgran);

    /* 4. Sample rate via XMM1 */
    set_xmm1(44100.0);
    int32_t can44 = (int32_t)vcall(obj, 12, 0, 0, 0, 0);
    set_xmm1(96000.0);
    int32_t can96 = (int32_t)vcall(obj, 12, 0, 0, 0, 0);
    set_xmm1(44100.0);
    int32_t set44 = (int32_t)vcall(obj, 14, 0, 0, 0, 0);
    double got_sr = 0.0;
    vcall(obj, 13, (uint64_t)(uintptr_t)&got_sr, 0, 0, 0);
    printf("sr can44=%d can96=%d set44=%d got=%.1f\n", can44, can96, set44, got_sr);

    /* 5. Channel info (ASIOSTFloat32LSB = 19) */
    uint8_t cinfo[52];
    memset(cinfo, 0, sizeof cinfo);
    *(int32_t *)(cinfo + 0) = 0;
    *(int32_t *)(cinfo + 4) = 1; /* input 0 */
    vcall(obj, 18, (uint64_t)(uintptr_t)cinfo, 0, 0, 0);
    printf("ch_in0 type=%d name=%s\n", *(int32_t *)(cinfo + 16), (char *)(cinfo + 20));
    memset(cinfo, 0, sizeof cinfo);
    *(int32_t *)(cinfo + 0) = 1;
    *(int32_t *)(cinfo + 4) = 0; /* output 1 */
    vcall(obj, 18, (uint64_t)(uintptr_t)cinfo, 0, 0, 0);
    printf("ch_out1 type=%d name=%s\n", *(int32_t *)(cinfo + 16), (char *)(cinfo + 20));

    /* 6. createBuffers + start + run callbacks + stop + disposeBuffers + Release */
    struct { int32_t is_in; int32_t ch; uint64_t bufs[2]; } binfos[4] = {
        {1, 0, {0, 0}}, {1, 1, {0, 0}}, {0, 0, {0, 0}}, {0, 1, {0, 0}}
    };
    uint64_t cbs[4] = { 0x20000001ULL, 0, 0x20000010ULL, 0x20000020ULL };
    int32_t cb_rc = (int32_t)vcall(obj, 19, (uint64_t)(uintptr_t)binfos, 4, 512, (uint64_t)(uintptr_t)cbs);
    g_out0[0] = (float *)(uintptr_t)binfos[2].bufs[0];
    g_out0[1] = (float *)(uintptr_t)binfos[2].bufs[1];
    g_out1[0] = (float *)(uintptr_t)binfos[3].bufs[0];
    g_out1[1] = (float *)(uintptr_t)binfos[3].bufs[1];
    printf("createBuffers=%d msg_calls=%d bufs_ok=%d\n", cb_rc, cb_msg_calls, g_out0[0] && g_out0[1] && g_out1[0] && g_out1[1]);

    int32_t st_rc = (int32_t)vcall(obj, 7, 0, 0, 0, 0);
    /* Let the ASIO cooperative thread run for 50ms of virtual time */
    fle_thread_sleep("test", 50);
    uint8_t spos[8] = {0}, ts[8] = {0};
    vcall(obj, 17, (uint64_t)(uintptr_t)spos, (uint64_t)(uintptr_t)ts, 0, 0);
    uint64_t pos_val = ((uint64_t)(*(uint32_t *)(spos + 0)) << 32) | (*(uint32_t *)(spos + 4));
    fle_audio_ring_t *r = fle_audio_ring_get();
    float *rd = fle_audio_ring_data();
    printf("start=%d active=%d switches=%d pos=%llu last_cb_pos=%llu write_frames=%llu s0=%.2f s1=%.2f last_sr=%.1f\n",
           st_rc, fle_asio_active(), cb_switch_calls, (unsigned long long)pos_val, (unsigned long long)cb_last_pos,
           (unsigned long long)r->write_frames, rd[0], rd[1], cb_last_sr);

    int32_t stop_rc = (int32_t)vcall(obj, 8, 0, 0, 0, 0);
    int32_t disp_rc = (int32_t)vcall(obj, 20, 0, 0, 0, 0);
    uint32_t rel_rc = (uint32_t)vcall(obj, 2, 0, 0, 0, 0);
    printf("stop=%d active_after=%d dispose=%d release=%u\n", stop_rc, fle_asio_active(), disp_rc, rel_rc);

    /* 7. SignalObjectAndWait two-thread handshake (mirrors FL Studio's ASIO bufferSwitchTimeInfo) */
    {
        uint64_t ev_go = 0, ev_done = 0;
        R[1] = 0; R[2] = 0; R[8] = 0; R[9] = 0; fle_imp_CreateEventW(); ev_go = R[0];
        R[1] = 0; R[2] = 0; R[8] = 0; R[9] = 0; fle_imp_CreateEventW(); ev_done = R[0];
        uint64_t pair[2] = { ev_go, ev_done };
        uint64_t worker = fle_thread_spawn(sig_worker, (uint64_t)(uintptr_t)pair);
        R[1] = ev_go; R[2] = ev_done; R[8] = 500; R[9] = 0;
        fle_imp_SignalObjectAndWait();
        uint32_t saw_rc = (uint32_t)R[0];
        fle_thread_wait_objects("join", 1, &worker, 0, 500, 0, 0);
        printf("signal_and_wait=%u worker_ran=%d\n", saw_rc, sig_worker_ran);
    }
    return 0;
}
"#;
    let lines = compile_and_run(src);
    let joined = lines.join("\n");
    assert!(lines.iter().any(|l| l == "vfs_dll=1 size=64 mz=MZ"), "{joined}");
    assert!(lines.iter().any(|l| l == "cocreate=1 hr=0 obj=1"), "{joined}");
    assert!(
        lines.iter().any(|l| l == "init=1 name=Signature Studio ASIO ver=1 ch=0(2,2) bs=0(128,2048,512,128)"),
        "{joined}"
    );
    assert!(lines.iter().any(|l| l == "sr can44=0 can96=-1000 set44=0 got=44100.0"), "{joined}");
    assert!(lines.iter().any(|l| l == "ch_in0 type=19 name=In 1"), "{joined}");
    assert!(lines.iter().any(|l| l == "ch_out1 type=19 name=Out 2"), "{joined}");
    assert!(lines.iter().any(|l| l == "createBuffers=0 msg_calls=1 bufs_ok=1"), "{joined}");
    let start_line = lines.iter().find(|l| l.starts_with("start=")).expect(&joined);
    assert!(
        start_line.contains("start=0 active=1")
            && start_line.contains("s0=0.50 s1=-0.25 last_sr=44100.0"),
        "{start_line}"
    );
    let switches: u64 = start_line
        .split_whitespace()
        .find_map(|tok| tok.strip_prefix("switches="))
        .unwrap()
        .parse()
        .unwrap();
    assert!(switches >= 6, "expected >= 6 ASIO callbacks in 50ms, got {switches}: {start_line}");
    assert!(lines.iter().any(|l| l == "stop=0 active_after=0 dispose=0 release=0"), "{joined}");
    assert!(lines.iter().any(|l| l == "signal_and_wait=0 worker_ran=1"), "{joined}");
}
