use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

struct TempFiles(Vec<PathBuf>);

impl Drop for TempFiles {
    fn drop(&mut self) {
        for path in &self.0 {
            let _ = fs::remove_file(path);
        }
    }
}

/// Issue #2635: the harness runs runtime/ss_d3d.c natively (the guest address is the host address). Argument n (n >= 5) is read from
/// [rsp + 0x28 + 8 * (n - 5)], so the harness keeps it at stack_words[n]; ss_warn counts the E_NOTIMPL answers by name.
const C_STAND_IN_HARNESS: &str = r##"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_d3d.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

#define E_NOTIMPL_ 0x80004001u
#define E_NOINTERFACE_ 0x80004002u
#define E_POINTER_ 0x80004003u
#define E_INVALIDARG_ 0x80070057u

uint64_t R[16];
static uint64_t stack_words[16];
static unsigned notimpl_calls;
static char notimpl_name[96];
static uint64_t dev, ctx, sc, dev2, ctx2, fac, fac1, fac2;
static uint32_t feature, feature2;

void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "ss_stop %s %s\n", api, why);
    exit(2);
}

void ss_warn(const char *api, uint64_t value)
{
    if (value == E_NOTIMPL_) {
        notimpl_calls++;
        snprintf(notimpl_name, sizeof notimpl_name, "%s", api);
    }
}

static const uint8_t IID_UNKNOWN[16] = { 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xC0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46 };
static const uint8_t IID_DEVICE[16] = { 0xDB, 0x6D, 0x6F, 0xDB, 0x77, 0xAC, 0x88, 0x4E, 0x82, 0x53, 0x81, 0x9D, 0xF9, 0xBB, 0xF1, 0x40 };
static const uint8_t IID_CONTEXT[16] = { 0x6C, 0xA9, 0xBF, 0xC0, 0x89, 0xE0, 0xFB, 0x44, 0x8E, 0xAF, 0x26, 0xF8, 0x79, 0x61, 0x90, 0xDA };
static const uint8_t IID_SWAPCHAIN[16] = { 0xA0, 0x36, 0x0D, 0x31, 0xE7, 0xD2, 0x0A, 0x4C, 0xAA, 0x04, 0x6A, 0x9D, 0x23, 0xB8, 0x88, 0x6A };
static const uint8_t IID_FACTORY[16] = { 0xEC, 0x66, 0x71, 0x7B, 0xC7, 0x21, 0xAE, 0x44, 0xB2, 0x1A, 0xC9, 0xAE, 0x32, 0x1A, 0xE3, 0x69 };
static const uint8_t IID_FACTORY2[16] = { 0x1C, 0x3A, 0xC8, 0x50, 0x72, 0xE0, 0x48, 0x4C, 0x87, 0xB0, 0x36, 0x30, 0xFA, 0x36, 0xA6, 0xD0 };

static uint64_t ptr(const void *p) { return (uint64_t)(uintptr_t)p; }

static uint64_t qword(uint64_t at)
{
    uint64_t v;

    memcpy(&v, (const void *)(uintptr_t)at, 8);
    return v;
}

static uint64_t *vtable(uint64_t obj) { return (uint64_t *)(uintptr_t)qword(obj); }

static uint64_t slot(unsigned id) { return SS_D3D_SLOT_BASE + SS_D3D_SLOT_STEP * (uint64_t)id; }

/* calls the method through its slot with `this` in R[1], as the guest's call [reg+disp] does */
static int call(uint64_t va, uint64_t this_ptr)
{
    R[1] = this_ptr;
    return ss_d3d_try_slot(va);
}

static void create_device(void)
{
    R[1] = 0;
    R[2] = 1;
    R[8] = 0;
    R[9] = 0;
    stack_words[5] = 0;
    stack_words[6] = 0;
    stack_words[7] = 7;
    stack_words[8] = ptr(&dev);
    stack_words[9] = ptr(&feature);
    stack_words[10] = ptr(&ctx);
    ss_imp_D3D11CreateDevice();
}

static void create_device_and_swap_chain(uint64_t desc)
{
    R[1] = 0;
    R[2] = 1;
    R[8] = 0;
    R[9] = 0;
    stack_words[5] = 0;
    stack_words[6] = 0;
    stack_words[7] = 7;
    stack_words[8] = desc;
    stack_words[9] = ptr(&sc);
    stack_words[10] = ptr(&dev2);
    stack_words[11] = ptr(&feature2);
    stack_words[12] = ptr(&ctx2);
    ss_imp_D3D11CreateDeviceAndSwapChain();
}

static void test_device(void)
{
    uint64_t out = 0, *dvt, *cvt;

    create_device();
    CHECK(R[0] == 0);
    CHECK(dev != 0 && ctx != 0);
    CHECK(feature == 0xB000u);
    dvt = vtable(dev);
    cvt = vtable(ctx);
    CHECK(dvt[0] == slot(0) && dvt[3] == slot(3) && dvt[42] == slot(42));
    CHECK(cvt[0] == slot(43) && cvt[114] == slot(43 + 114));

    R[2] = ptr(IID_UNKNOWN);
    R[8] = ptr(&out);
    CHECK(call(dvt[0], dev) == 1 && R[0] == 0 && out == dev);
    CHECK(call(dvt[1], dev) == 1 && R[0] == 3);
    CHECK(call(dvt[2], dev) == 1 && R[0] == 2);

    R[2] = ptr(IID_DEVICE);
    R[8] = ptr(&out);
    CHECK(call(dvt[0], dev) == 1 && R[0] == 0 && out == dev);
    CHECK(call(dvt[2], dev) == 1 && R[0] == 2);

    R[2] = ptr(IID_CONTEXT);
    out = 0xDEADu;
    R[8] = ptr(&out);
    CHECK(call(dvt[0], dev) == 1 && R[0] == E_NOINTERFACE_ && out == 0);

    R[2] = ptr(IID_UNKNOWN);
    R[8] = 0;
    CHECK(call(dvt[0], dev) == 1 && R[0] == E_POINTER_);
    R[2] = 0;
    R[8] = ptr(&out);
    CHECK(call(dvt[0], dev) == 1 && R[0] == E_INVALIDARG_);

    notimpl_calls = 0;
    CHECK(call(dvt[3], dev) == 1 && R[0] == E_NOTIMPL_);
    CHECK(notimpl_calls == 1 && strcmp(notimpl_name, "ID3D11Device::CreateBuffer") == 0);
    CHECK(call(dvt[42], dev) == 1 && R[0] == E_NOTIMPL_);
    CHECK(strcmp(notimpl_name, "ID3D11Device::GetExceptionMode") == 0);

    R[2] = ptr(IID_CONTEXT);
    R[8] = ptr(&out);
    out = 0xDEADu;
    CHECK(call(cvt[0], ctx) == 1 && R[0] == 0 && out == ctx);
    CHECK(call(cvt[2], ctx) == 1 && R[0] == 1);
    CHECK(call(cvt[114], ctx) == 1 && R[0] == E_NOTIMPL_);
    CHECK(strcmp(notimpl_name, "ID3D11DeviceContext::FinishCommandList") == 0);
    CHECK(ss_d3d_try_slot(SS_D3D_SLOT_BASE - SS_D3D_SLOT_STEP) == 0);
    CHECK(ss_d3d_try_slot(SS_D3D_SLOT_BASE + 8) == 0);
    CHECK(ss_d3d_try_slot(slot(43 + 115 + 18 + 25)) == 0);

    CHECK(call(dvt[2], dev) == 1 && R[0] == 1);
}

static void test_device_and_swap_chain(void)
{
    static uint8_t desc[64];
    uint64_t out = 0, *svt;

    create_device_and_swap_chain(ptr(desc));
    CHECK(R[0] == 0);
    CHECK(sc != 0 && dev2 != 0 && ctx2 != 0);
    CHECK(feature2 == 0xB000u);
    svt = vtable(sc);
    CHECK(svt[0] == slot(158) && svt[8] == slot(158 + 8));

    notimpl_calls = 0;
    CHECK(call(svt[8], sc) == 1 && R[0] == E_NOTIMPL_);
    CHECK(notimpl_calls == 1 && strcmp(notimpl_name, "IDXGISwapChain::Present") == 0);

    R[2] = ptr(IID_SWAPCHAIN);
    R[8] = ptr(&out);
    CHECK(call(svt[0], sc) == 1 && R[0] == 0 && out == sc);
    R[2] = ptr(IID_DEVICE);
    R[8] = ptr(&out);
    out = 0xDEADu;
    CHECK(call(svt[0], sc) == 1 && R[0] == E_NOINTERFACE_ && out == 0);

    create_device_and_swap_chain(0);
    CHECK(R[0] == 0 && sc != 0 && feature2 == 0xB000u);
}

static void test_factories(void)
{
    uint64_t out = 0, *fvt;

    R[1] = ptr(IID_FACTORY2);
    R[2] = ptr(&fac);
    ss_imp_CreateDXGIFactory();
    CHECK(R[0] == 0 && fac != 0);
    fvt = vtable(fac);
    CHECK(fvt[0] == slot(176) && fvt[7] == slot(176 + 7));

    R[2] = ptr(IID_FACTORY2);
    R[8] = ptr(&out);
    CHECK(call(fvt[0], fac) == 1 && R[0] == 0 && out == fac);
    R[2] = ptr(IID_DEVICE);
    R[8] = ptr(&out);
    out = 0xDEADu;
    CHECK(call(fvt[0], fac) == 1 && R[0] == E_NOINTERFACE_ && out == 0);

    notimpl_calls = 0;
    CHECK(call(fvt[7], fac) == 1 && R[0] == E_NOTIMPL_);
    CHECK(notimpl_calls == 1 && strcmp(notimpl_name, "IDXGIFactory::EnumAdapters") == 0);

    R[1] = ptr(IID_FACTORY);
    R[2] = ptr(&fac1);
    ss_imp_CreateDXGIFactory1();
    CHECK(R[0] == 0 && fac1 != 0);

    R[1] = 0;
    R[2] = ptr(IID_FACTORY2);
    R[8] = ptr(&fac2);
    ss_imp_CreateDXGIFactory2();
    CHECK(R[0] == 0 && fac2 != 0);

    R[1] = ptr(IID_FACTORY);
    R[2] = 0;
    ss_imp_CreateDXGIFactory();
    CHECK(R[0] == E_INVALIDARG_);
}

int main(void)
{
    R[4] = ptr(stack_words);
    test_device();
    test_device_and_swap_chain();
    test_factories();
    printf("ok\n");
    return 0;
}
"##;

/// Issue #2635: the Direct3D 11 and DXGI creation calls return S_OK and hand out stand-in COM objects. The IUnknown methods work, QueryInterface answers
/// E_NOINTERFACE and NULL for the IIDs the object does not implement, and every other method answers E_NOTIMPL (ss_d3d.c, run natively).
#[test]
fn creation_calls_hand_out_stand_in_objects_whose_other_methods_answer_e_notimpl() {
    let runtime_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
    let base = env::temp_dir().join(format!("ss_d3d_stand_in_{}", std::process::id()));
    let c_path = base.with_extension("c");
    let bin_path = base.with_extension("bin");
    let _cleanup = TempFiles(vec![c_path.clone(), bin_path.clone()]);

    fs::write(&c_path, C_STAND_IN_HARNESS).expect("write the C harness of the d3d stand-in");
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
            "-Wno-unused-parameter",
        ])
        .arg(format!("-I{}", runtime_dir.display()))
        .arg(&c_path)
        .arg(runtime_dir.join("ss_d3d.c"))
        .arg("-o")
        .arg(&bin_path)
        .output()
        .expect("invoke cc to compile the d3d stand-in harness");
    assert!(
        compile.status.success(),
        "cc failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        compile.status,
        String::from_utf8_lossy(&compile.stdout),
        String::from_utf8_lossy(&compile.stderr),
    );

    let run = Command::new(&bin_path).output().expect("run the d3d stand-in harness");
    assert!(
        run.status.success(),
        "d3d stand-in harness failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        run.status,
        String::from_utf8_lossy(&run.stdout),
        String::from_utf8_lossy(&run.stderr),
    );
}

/// Issue #2635: the phase 1 answer (DXGI_ERROR_UNSUPPORTED, 0x887A0004, with NULL outputs) is gone, and the method slots of the stand-in
/// objects are asked from the thunk path of ss_win_try_thunk (ss_win.c), so a guest call through a vtable reaches them.
#[test]
fn phase_one_unsupported_answer_is_gone_and_the_thunk_path_asks_the_stand_in() {
    let runtime_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
    let source = fs::read_to_string(runtime_dir.join("ss_d3d.c")).expect("read runtime/ss_d3d.c");
    assert!(
        !source.contains("DXGI_ERROR_UNSUPPORTED") && !source.contains("0x887A0004"),
        "the phase 1 answer remains in ss_d3d.c"
    );
    assert!(
        source.contains("int ss_d3d_try_slot(uint64_t va)"),
        "ss_d3d.c has no slot hook"
    );

    let win = fs::read_to_string(runtime_dir.join("ss_win.c")).expect("read runtime/ss_win.c");
    assert!(
        win.contains("if (ss_d3d_try_slot && ss_d3d_try_slot(va)) return 1;"),
        "ss_win_try_thunk does not ask ss_d3d_try_slot"
    );
}
