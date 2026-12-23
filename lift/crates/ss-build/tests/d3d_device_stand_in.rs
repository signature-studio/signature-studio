use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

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
/// Issue #2910: each case (the argument of the binary) checks one part of the answers of ss_d3d.c; the vtable slots are numbered as the
/// tables of ss_d3d.c (the BASE_ values are the first slot of a kind, the device has 43 slots, the context 115, the swap chain 18, the factory 25).
const C_STAND_IN_HARNESS: &str = r##"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_sse.h"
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
#define DXGI_INVALID_CALL_ 0x887A0001u
#define S_FALSE_ 1u

#define BASE_DEVICE 0u
#define BASE_CONTEXT 43u
#define BASE_SWAPCHAIN 158u
#define BASE_FACTORY 176u
#define BASE_BUFFER 201u
#define BASE_TEXTURE1D 212u
#define BASE_TEXTURE2D 223u
#define BASE_TEXTURE3D 234u
#define BASE_SRV 245u
#define BASE_RTV 254u
#define BASE_DSV 263u
#define SLOTS_ALL 272u

uint64_t R[16];
ss_xmm X[16];
static uint64_t stack_words[16];
static unsigned notimpl_calls;
static char notimpl_name[96];
static uint8_t desc[64];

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

/* calls the method through its slot with `this` in R[1], as the guest's call [reg+disp] does; the other arguments are set by the caller */
static int call(uint64_t va, uint64_t this_ptr)
{
    R[1] = this_ptr;
    return ss_d3d_try_slot(va);
}

/* the same with rdx, r8 and r9 given: returns the result (R[0]) */
static uint32_t call_with(uint64_t va, uint64_t this_ptr, uint64_t rdx, uint64_t r8, uint64_t r9)
{
    R[2] = rdx;
    R[8] = r8;
    R[9] = r9;
    CHECK(call(va, this_ptr) == 1);
    return (uint32_t)R[0];
}

/* a method that answers E_NOTIMPL, and whose name ss_warn printed */
static void expect_notimpl(uint64_t va, uint64_t this_ptr, const char *name)
{
    unsigned before = notimpl_calls;

    CHECK(call(va, this_ptr) == 1 && R[0] == E_NOTIMPL_);
    CHECK(notimpl_calls == before + 1 && strcmp(notimpl_name, name) == 0);
}

/* d3d11.dll!D3D11CreateDevice with the given out pointers (0: none); the feature level is written to `feature` */
static uint32_t create_device(uint64_t dev_out, uint64_t ctx_out, uint32_t *feature)
{
    R[1] = 0;
    R[2] = 1;
    R[8] = 0;
    R[9] = 0;
    stack_words[5] = 0;
    stack_words[6] = 0;
    stack_words[7] = 7;
    stack_words[8] = dev_out;
    stack_words[9] = ptr(feature);
    stack_words[10] = ctx_out;
    ss_imp_D3D11CreateDevice();
    return (uint32_t)R[0];
}

/* d3d11.dll!D3D11CreateDeviceAndSwapChain with the given out pointers (0: none) */
static uint32_t create_device_and_swap_chain(uint64_t sc_out, uint64_t dev_out, uint64_t ctx_out, uint32_t *feature)
{
    R[1] = 0;
    R[2] = 1;
    R[8] = 0;
    R[9] = 0;
    stack_words[5] = 0;
    stack_words[6] = 0;
    stack_words[7] = 7;
    stack_words[8] = ptr(desc);
    stack_words[9] = sc_out;
    stack_words[10] = dev_out;
    stack_words[11] = ptr(feature);
    stack_words[12] = ctx_out;
    ss_imp_D3D11CreateDeviceAndSwapChain();
    return (uint32_t)R[0];
}

/* dxgi.dll!CreateDXGIFactory (riid in rcx, ppFactory in rdx) */
static uint32_t create_factory(uint64_t out)
{
    R[1] = ptr(IID_FACTORY);
    R[2] = out;
    ss_imp_CreateDXGIFactory();
    return (uint32_t)R[0];
}

/* a resource stand-in made with one reference: its only interface is IUnknown (the other IIDs get E_NOINTERFACE), its other methods
 * answer E_NOTIMPL, and its last Release ends it. `desc_index` is the slot of its GetDesc (10 for a resource, 8 for a view). */
static void check_resource(uint64_t obj, unsigned base, unsigned desc_index, const char *desc_name)
{
    uint64_t *vt = vtable(obj), out = 0;

    CHECK(vt[0] == slot(base) && vt[desc_index] == slot(base + desc_index));
    CHECK(call(vt[1], obj) == 1 && R[0] == 2);
    CHECK(call(vt[2], obj) == 1 && R[0] == 1);
    R[2] = ptr(IID_UNKNOWN);
    R[8] = ptr(&out);
    CHECK(call(vt[0], obj) == 1 && R[0] == 0 && out == obj);
    CHECK(call(vt[2], obj) == 1 && R[0] == 1);
    R[2] = ptr(IID_DEVICE);
    R[8] = ptr(&out);
    out = 0xDEADu;
    CHECK(call(vt[0], obj) == 1 && R[0] == E_NOINTERFACE_ && out == 0);
    expect_notimpl(vt[desc_index], obj, desc_name);
    CHECK(call(vt[2], obj) == 1 && R[0] == 0);
}

/* a creation through the device's slot `index` (the out pointer is r9): the stand-in it hands out is checked by check_resource */
static void check_creation(uint64_t dev, unsigned index, unsigned base, unsigned desc_index, const char *desc_name)
{
    uint64_t obj = 0;

    CHECK(call_with(vtable(dev)[index], dev, ptr(desc), 0, ptr(&obj)) == 0 && obj != 0);
    check_resource(obj, base, desc_index, desc_name);
}

/* IUnknown of the device, the context, the swap chain and the factory: the creation calls hand out the objects of their out pointers,
 * QueryInterface answers the interfaces of each object, and the counts of AddRef and Release follow the references */
static void case_iunknown(void)
{
    uint32_t feature = 0, feature2 = 0;
    uint64_t dev = 0, ctx = 0, sc = 0, dev2 = 0, ctx2 = 0, fac = 0, out = 0, *dvt, *cvt, *svt, *fvt;

    CHECK(create_device(ptr(&dev), ptr(&ctx), &feature) == 0);
    CHECK(dev != 0 && ctx != 0 && feature == 0xB000u);
    dvt = vtable(dev);
    cvt = vtable(ctx);
    CHECK(dvt[0] == slot(BASE_DEVICE) && dvt[3] == slot(3) && dvt[42] == slot(42));
    CHECK(cvt[0] == slot(BASE_CONTEXT) && cvt[114] == slot(BASE_CONTEXT + 114));

    /* the device: one reference from the creation, QueryInterface and AddRef add one each, Release takes one back */
    R[2] = ptr(IID_UNKNOWN);
    R[8] = ptr(&out);
    CHECK(call(dvt[0], dev) == 1 && R[0] == 0 && out == dev);
    CHECK(call(dvt[1], dev) == 1 && R[0] == 3);
    CHECK(call(dvt[2], dev) == 1 && R[0] == 2);
    R[2] = ptr(IID_DEVICE);
    R[8] = ptr(&out);
    out = 0xDEADu;
    CHECK(call(dvt[0], dev) == 1 && R[0] == 0 && out == dev);
    CHECK(call(dvt[2], dev) == 1 && R[0] == 2);
    R[2] = ptr(IID_CONTEXT);
    out = 0xDEADu;
    CHECK(call(dvt[0], dev) == 1 && R[0] == E_NOINTERFACE_ && out == 0);
    R[2] = ptr(IID_UNKNOWN);
    R[8] = 0;
    CHECK(call(dvt[0], dev) == 1 && R[0] == E_POINTER_);
    R[2] = 0;
    R[8] = ptr(&out);
    CHECK(call(dvt[0], dev) == 1 && R[0] == E_INVALIDARG_);
    CHECK(call(dvt[2], dev) == 1 && R[0] == 1);

    /* the context: the creation's out pointer and the device's own reference (2), QueryInterface adds one */
    R[2] = ptr(IID_CONTEXT);
    R[8] = ptr(&out);
    out = 0xDEADu;
    CHECK(call(cvt[0], ctx) == 1 && R[0] == 0 && out == ctx);
    CHECK(call(cvt[2], ctx) == 1 && R[0] == 2);
    R[2] = ptr(IID_DEVICE);
    out = 0xDEADu;
    CHECK(call(cvt[0], ctx) == 1 && R[0] == E_NOINTERFACE_ && out == 0);

    /* the swap chain of D3D11CreateDeviceAndSwapChain */
    CHECK(create_device_and_swap_chain(ptr(&sc), ptr(&dev2), ptr(&ctx2), &feature2) == 0);
    CHECK(sc != 0 && dev2 != 0 && ctx2 != 0 && feature2 == 0xB000u);
    svt = vtable(sc);
    CHECK(svt[0] == slot(BASE_SWAPCHAIN) && svt[8] == slot(BASE_SWAPCHAIN + 8));
    R[2] = ptr(IID_SWAPCHAIN);
    R[8] = ptr(&out);
    CHECK(call(svt[0], sc) == 1 && R[0] == 0 && out == sc);
    CHECK(call(svt[2], sc) == 1 && R[0] == 1);
    R[2] = ptr(IID_DEVICE);
    R[8] = ptr(&out);
    out = 0xDEADu;
    CHECK(call(svt[0], sc) == 1 && R[0] == E_NOINTERFACE_ && out == 0);

    /* NULL out pointers: the creation still succeeds, and no object is handed out */
    CHECK(create_device_and_swap_chain(0, 0, 0, &feature2) == 0);

    /* the factory */
    CHECK(create_factory(ptr(&fac)) == 0 && fac != 0);
    fvt = vtable(fac);
    CHECK(fvt[0] == slot(BASE_FACTORY) && fvt[7] == slot(BASE_FACTORY + 7));
    R[2] = ptr(IID_FACTORY2);
    R[8] = ptr(&out);
    CHECK(call(fvt[0], fac) == 1 && R[0] == 0 && out == fac);
    CHECK(call(fvt[2], fac) == 1 && R[0] == 1);
    R[2] = ptr(IID_DEVICE);
    R[8] = ptr(&out);
    out = 0xDEADu;
    CHECK(call(fvt[0], fac) == 1 && R[0] == E_NOINTERFACE_ && out == 0);
    CHECK(create_factory(0) == E_INVALIDARG_);

    CHECK(ss_d3d_try_slot(SS_D3D_SLOT_BASE - SS_D3D_SLOT_STEP) == 0);
    CHECK(ss_d3d_try_slot(SS_D3D_SLOT_BASE + 8) == 0);
    CHECK(ss_d3d_try_slot(slot(SLOTS_ALL)) == 0);
}

/* the three factory entry points hand out a factory with one reference and S_OK; each factory answers the IIDs of IDXGIFactory2 and its bases, and a NULL
 * ppFactory is E_INVALIDARG (the riid is not compared) */
static void case_factories(void)
{
    uint64_t fac = 0, fac1 = 0, fac2 = 0, out = 0, *fvt;
    uint64_t facs[3];
    unsigned i;

    CHECK(create_factory(ptr(&fac)) == 0 && fac != 0);
    R[1] = ptr(IID_FACTORY);
    R[2] = ptr(&fac1);
    ss_imp_CreateDXGIFactory1();
    CHECK(R[0] == 0 && fac1 != 0);
    R[1] = 0;
    R[2] = ptr(IID_FACTORY2);
    R[8] = ptr(&fac2);
    ss_imp_CreateDXGIFactory2();
    CHECK(R[0] == 0 && fac2 != 0);

    facs[0] = fac;
    facs[1] = fac1;
    facs[2] = fac2;
    for (i = 0; i < 3; i++) {
        fvt = vtable(facs[i]);
        CHECK(fvt[0] == slot(BASE_FACTORY) && fvt[7] == slot(BASE_FACTORY + 7));
        R[2] = ptr(IID_FACTORY2);
        R[8] = ptr(&out);
        out = 0xDEADu;
        CHECK(call(fvt[0], facs[i]) == 1 && R[0] == 0 && out == facs[i]);
        CHECK(call(fvt[2], facs[i]) == 1 && R[0] == 1);
        CHECK(call(fvt[2], facs[i]) == 1 && R[0] == 0);
    }

    R[1] = ptr(IID_FACTORY);
    R[2] = 0;
    ss_imp_CreateDXGIFactory1();
    CHECK(R[0] == E_INVALIDARG_);
    R[1] = 0;
    R[2] = ptr(IID_FACTORY2);
    R[8] = 0;
    ss_imp_CreateDXGIFactory2();
    CHECK(R[0] == E_INVALIDARG_);
}

/* the guest releases the immediate context once more than its references allow: the context ends, and releasing the device after it is clean (the
 * device has no pointer to the freed context) */
static void case_over_release_then_device(void)
{
    uint32_t feature = 0;
    uint64_t dev = 0, ctx = 0, *dvt, *cvt;

    CHECK(create_device(ptr(&dev), ptr(&ctx), &feature) == 0);
    dvt = vtable(dev);
    cvt = vtable(ctx);
    CHECK(call(cvt[2], ctx) == 1 && R[0] == 1);
    CHECK(call(cvt[2], ctx) == 1 && R[0] == 0);
    CHECK(call(dvt[2], dev) == 1 && R[0] == 0);
}

/* the same over-release, then GetImmediateContext: the device has no context left, so the call is a stop by name (the harness exits with status 2)
 * instead of a hand-out of the freed context */
static void case_over_release_get_immediate(void)
{
    uint32_t feature = 0;
    uint64_t dev = 0, ctx = 0, out = 0, *dvt, *cvt;

    CHECK(create_device(ptr(&dev), ptr(&ctx), &feature) == 0);
    dvt = vtable(dev);
    cvt = vtable(ctx);
    CHECK(call(cvt[2], ctx) == 1 && R[0] == 1);
    CHECK(call(cvt[2], ctx) == 1 && R[0] == 0);
    R[2] = ptr(&out);
    call(dvt[40], dev);
    CHECK(0);
}

/* the device ends first, while the guest holds the context: the context keeps its count, and its own last Release ends it without a pointer to the
 * ended device */
static void case_device_first_then_context(void)
{
    uint32_t feature = 0;
    uint64_t dev = 0, ctx = 0, *dvt, *cvt;

    CHECK(create_device(ptr(&dev), ptr(&ctx), &feature) == 0);
    dvt = vtable(dev);
    cvt = vtable(ctx);
    CHECK(call(dvt[2], dev) == 1 && R[0] == 0);
    CHECK(call(cvt[1], ctx) == 1 && R[0] == 2);
    CHECK(call(cvt[2], ctx) == 1 && R[0] == 1);
    CHECK(call(cvt[2], ctx) == 1 && R[0] == 0);
}

/* the methods without an HRESULT result answer the default of their type; GetResourceMinLOD (FLOAT) answers 0.0 in xmm0 */
static void case_default_values(void)
{
    uint32_t feature = 0;
    uint64_t dev = 0, ctx = 0, fac = 0, *dvt, *cvt, *fvt;

    CHECK(create_device(ptr(&dev), ptr(&ctx), &feature) == 0);
    CHECK(create_factory(ptr(&fac)) == 0);
    dvt = vtable(dev);
    cvt = vtable(ctx);
    fvt = vtable(fac);

    notimpl_calls = 0;
    CHECK(call(dvt[37], dev) == 1 && R[0] == 0xB000u);
    CHECK(call(dvt[38], dev) == 1 && R[0] == 0);
    CHECK(call(dvt[42], dev) == 1 && R[0] == 0);
    CHECK(call(cvt[112], ctx) == 1 && R[0] == 0);
    CHECK(call(cvt[113], ctx) == 1 && R[0] == 0);
    CHECK(call(fvt[13], fac) == 1 && R[0] == 1);
    CHECK(call(fvt[14], fac) == 1 && R[0] == 0);
    X[0].f32[0] = 1.0f;
    CHECK(call(cvt[56], ctx) == 1 && X[0].f32[0] == 0.0f);
    CHECK(notimpl_calls == 0);
}

/* GetDeviceRemovedReason answers S_OK: the device is not removed */
static void case_device_removed_reason(void)
{
    uint32_t feature = 0;
    uint64_t dev = 0, *dvt;

    CHECK(create_device(ptr(&dev), 0, &feature) == 0 && dev != 0);
    dvt = vtable(dev);
    notimpl_calls = 0;
    CHECK(call(dvt[39], dev) == 1 && R[0] == 0);
    CHECK(notimpl_calls == 0);
}

/* GetImmediateContext hands out the context of the device with one reference more; the device holds one reference, and its Release lets go of it */
static void case_immediate_context(void)
{
    uint32_t feature = 0;
    uint64_t dev = 0, ctx = 0, out = 0, *dvt, *cvt, dev2 = 0, ctx2 = 0;

    /* the creation's out pointer and the device's reference: 2 */
    CHECK(create_device(ptr(&dev), ptr(&ctx), &feature) == 0);
    dvt = vtable(dev);
    cvt = vtable(ctx);
    R[2] = ptr(&out);
    CHECK(call(dvt[40], dev) == 1 && out == ctx);
    CHECK(call(cvt[1], ctx) == 1 && R[0] == 4);
    CHECK(call(cvt[2], ctx) == 1 && R[0] == 3);
    CHECK(call(cvt[2], ctx) == 1 && R[0] == 2);
    CHECK(call(dvt[2], dev) == 1 && R[0] == 0);
    CHECK(call(cvt[2], ctx) == 1 && R[0] == 0);

    /* with ppImmediateContext NULL the device still has its context: the device's reference, and GetImmediateContext's */
    CHECK(create_device(ptr(&dev2), 0, &feature) == 0 && dev2 != 0);
    dvt = vtable(dev2);
    R[2] = ptr(&ctx2);
    CHECK(call(dvt[40], dev2) == 1 && ctx2 != 0);
    cvt = vtable(ctx2);
    CHECK(call(cvt[1], ctx2) == 1 && R[0] == 3);
    CHECK(call(cvt[2], ctx2) == 1 && R[0] == 2);
    CHECK(call(cvt[2], ctx2) == 1 && R[0] == 1);
    CHECK(call(dvt[2], dev2) == 1 && R[0] == 0);

    /* with ppDevice NULL the device is released at once: the out pointer of the context is its only other holder */
    ctx = 0;
    CHECK(create_device(0, ptr(&ctx), &feature) == 0 && ctx != 0);
    cvt = vtable(ctx);
    CHECK(call(cvt[2], ctx) == 1 && R[0] == 0);

    /* the device of D3D11CreateDeviceAndSwapChain: the same */
    CHECK(create_device_and_swap_chain(0, ptr(&dev2), ptr(&ctx2), &feature) == 0);
    dvt = vtable(dev2);
    cvt = vtable(ctx2);
    out = 0;
    R[2] = ptr(&out);
    CHECK(call(dvt[40], dev2) == 1 && out == ctx2);
    CHECK(call(cvt[1], ctx2) == 1 && R[0] == 4);
}

/* the creation calls that hand out resources (and GetBuffer, CreateSwapChain): S_OK with one reference, the stand-in answers IUnknown only, and
 * its other methods answer E_NOTIMPL. A NULL out pointer gets no object: S_FALSE for the device's Create* (the validation pass), E_INVALIDARG for
 * GetBuffer and DXGI_ERROR_INVALID_CALL for CreateSwapChain (the null_out of each row of d3d_methods). */
static void case_resources(void)
{
    uint32_t feature = 0;
    uint64_t dev = 0, sc = 0, fac = 0, tex = 0, sc2 = 0, out = 0, *dvt, *svt, *fvt;

    CHECK(create_device(ptr(&dev), 0, &feature) == 0);
    dvt = vtable(dev);
    CHECK(call_with(dvt[3], dev, ptr(desc), 0, 0) == S_FALSE_);
    check_creation(dev, 3, BASE_BUFFER, 10, "ID3D11Buffer::GetDesc");
    check_creation(dev, 4, BASE_TEXTURE1D, 10, "ID3D11Texture1D::GetDesc");
    check_creation(dev, 5, BASE_TEXTURE2D, 10, "ID3D11Texture2D::GetDesc");
    check_creation(dev, 6, BASE_TEXTURE3D, 10, "ID3D11Texture3D::GetDesc");
    check_creation(dev, 7, BASE_SRV, 8, "ID3D11ShaderResourceView::GetDesc");
    check_creation(dev, 9, BASE_RTV, 8, "ID3D11RenderTargetView::GetDesc");
    check_creation(dev, 10, BASE_DSV, 8, "ID3D11DepthStencilView::GetDesc");

    /* IDXGISwapChain::GetBuffer (rdx Buffer, r8 riid, r9 ppSurface): a backbuffer, a 2D texture */
    CHECK(create_device_and_swap_chain(ptr(&sc), 0, 0, &feature) == 0);
    svt = vtable(sc);
    CHECK(call_with(svt[9], sc, 0, ptr(IID_UNKNOWN), ptr(&tex)) == 0 && tex != 0);
    check_resource(tex, BASE_TEXTURE2D, 10, "ID3D11Texture2D::GetDesc");
    CHECK(call_with(svt[9], sc, 0, ptr(IID_UNKNOWN), 0) == E_INVALIDARG_);

    /* IDXGIFactory::CreateSwapChain (rdx pDevice, r8 pDesc, r9 ppSwapChain): a swap chain that answers IDXGISwapChain */
    CHECK(create_factory(ptr(&fac)) == 0);
    fvt = vtable(fac);
    CHECK(call_with(fvt[10], fac, dev, ptr(desc), 0) == DXGI_INVALID_CALL_);
    CHECK(call_with(fvt[10], fac, dev, ptr(desc), ptr(&sc2)) == 0 && sc2 != 0);
    CHECK(vtable(sc2)[0] == slot(BASE_SWAPCHAIN));
    R[2] = ptr(IID_SWAPCHAIN);
    R[8] = ptr(&out);
    CHECK(call(vtable(sc2)[0], sc2) == 1 && R[0] == 0 && out == sc2);
    CHECK(call(vtable(sc2)[2], sc2) == 1 && R[0] == 1);
    CHECK(call(vtable(sc2)[2], sc2) == 1 && R[0] == 0);
}

/* IDXGISwapChain::Present answers S_OK (nothing is shown or drawn) */
static void case_present(void)
{
    uint32_t feature = 0;
    uint64_t sc = 0, *svt;

    CHECK(create_device_and_swap_chain(ptr(&sc), 0, 0, &feature) == 0 && sc != 0);
    svt = vtable(sc);
    notimpl_calls = 0;
    CHECK(call_with(svt[8], sc, 1, 0, 0) == 0);
    CHECK(call_with(svt[8], sc, 0, 0, 0) == 0);
    CHECK(notimpl_calls == 0);
}

/* the methods that are not answered: E_NOTIMPL, with the name ss_warn prints (the out-writing GetDevice among them: it is not answered) */
static void case_unlisted(void)
{
    uint32_t feature = 0;
    uint64_t dev = 0, ctx = 0, fac = 0, sc = 0, *dvt, *cvt, *fvt, *svt;

    CHECK(create_device_and_swap_chain(ptr(&sc), ptr(&dev), ptr(&ctx), &feature) == 0);
    CHECK(create_factory(ptr(&fac)) == 0);
    dvt = vtable(dev);
    cvt = vtable(ctx);
    fvt = vtable(fac);
    svt = vtable(sc);
    expect_notimpl(dvt[8], dev, "ID3D11Device::CreateUnorderedAccessView");
    expect_notimpl(dvt[12], dev, "ID3D11Device::CreateVertexShader");
    expect_notimpl(dvt[41], dev, "ID3D11Device::SetExceptionMode");
    expect_notimpl(cvt[3], ctx, "ID3D11DeviceChild::GetDevice");
    expect_notimpl(cvt[114], ctx, "ID3D11DeviceContext::FinishCommandList");
    expect_notimpl(fvt[7], fac, "IDXGIFactory::EnumAdapters");
    expect_notimpl(svt[12], sc, "IDXGISwapChain::GetDesc");
    CHECK(ss_d3d_try_slot(slot(SLOTS_ALL)) == 0);
}

int main(int argc, char **argv)
{
    static const struct {
        const char *name;
        void (*run)(void);
    } cases[] = {
        { "iunknown", case_iunknown },
        { "factories", case_factories },
        { "default_values", case_default_values },
        { "device_removed_reason", case_device_removed_reason },
        { "immediate_context", case_immediate_context },
        { "over_release_then_device", case_over_release_then_device },
        { "over_release_get_immediate", case_over_release_get_immediate },
        { "device_first_then_context", case_device_first_then_context },
        { "resources", case_resources },
        { "present", case_present },
        { "unlisted", case_unlisted },
    };
    unsigned i;

    R[4] = ptr(stack_words);
    if (argc != 2) {
        fprintf(stderr, "usage: harness CASE\n");
        return 3;
    }
    for (i = 0; i < sizeof cases / sizeof cases[0]; i++) {
        if (strcmp(argv[1], cases[i].name) == 0) {
            cases[i].run();
            printf("ok\n");
            return 0;
        }
    }
    fprintf(stderr, "no case %s\n", argv[1]);
    return 3;
}
"##;

/// Builds C_STAND_IN_HARNESS with runtime/ss_d3d.c, runs its case `case`, and returns the output of the run.
fn run_stand_in_harness(case: &str) -> Output {
    let runtime_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
    let base = env::temp_dir().join(format!("ss_d3d_{case}_{}", std::process::id()));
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

    Command::new(&bin_path)
        .arg(case)
        .output()
        .expect("run the d3d stand-in harness")
}

/// Runs the case `case`, and asserts that every check of the case holds (exit 0).
fn run_stand_in_case(case: &str) {
    let run = run_stand_in_harness(case);
    assert!(
        run.status.success(),
        "d3d stand-in case {case} failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        run.status,
        String::from_utf8_lossy(&run.stdout),
        String::from_utf8_lossy(&run.stderr),
    );
}

/// Runs the case `case`, and asserts that it ends by ss_stop (exit status 2) on the API `api`: the guest's misuse is not handed out as a result.
fn run_stand_in_case_stops(case: &str, api: &str) {
    let run = run_stand_in_harness(case);
    let stderr = String::from_utf8_lossy(&run.stderr);
    assert!(
        run.status.code() == Some(2) && stderr.starts_with(&format!("ss_stop {api} ")),
        "d3d stand-in case {case} did not stop on {api} (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        run.status,
        String::from_utf8_lossy(&run.stdout),
        stderr,
    );
}

/// Issue #2635, #2910: the creation calls hand out stand-in objects whose IUnknown works (QueryInterface answers E_NOINTERFACE and NULL for the
/// IIDs the object does not implement), and the counts follow the references.
#[test]
fn creation_calls_hand_out_stand_in_objects_that_answer_iunknown() {
    run_stand_in_case("iunknown");
}

/// Issue #2910 (a): a method without an HRESULT result answers the default of its type (GetFeatureLevel 11_0, GetType IMMEDIATE, IsCurrent TRUE,
/// IsWindowedStereoEnabled FALSE, GetResourceMinLOD 0.0 in xmm0) and does not answer E_NOTIMPL.
#[test]
fn non_hresult_methods_answer_the_default_of_their_type() {
    run_stand_in_case("default_values");
}

/// Issue #2910 (b): ID3D11Device::GetDeviceRemovedReason answers S_OK.
#[test]
fn get_device_removed_reason_answers_s_ok() {
    run_stand_in_case("device_removed_reason");
}

/// Issue #2910 (c): ID3D11Device::GetImmediateContext hands out the context that the creation made, with one reference more (the references of the
/// device and of the context are checked, for each way the creation can be called).
#[test]
fn get_immediate_context_hands_out_the_device_context_with_one_more_reference() {
    run_stand_in_case("immediate_context");
}

/// Issue #2910 (c): the guest releases the context once more than its references allow. The context ends, and the device is then released without a
/// call to the freed context (the device and the context point to each other only while both live).
#[test]
fn context_over_release_leaves_the_device_releasable() {
    run_stand_in_case("over_release_then_device");
}

/// Issue #2910 (c): after such an over-release, GetImmediateContext stops by name (ss_stop, exit status 2) instead of handing out the freed context.
#[test]
fn get_immediate_context_after_a_context_over_release_stops_by_name() {
    run_stand_in_case_stops("over_release_get_immediate", "ID3D11Device::GetImmediateContext");
}

/// Issue #2910 (c): the device may end while the guest holds its context. The context keeps its count, and its own last Release ends it.
#[test]
fn device_released_before_its_context_leaves_the_context_releasable() {
    run_stand_in_case("device_first_then_context");
}

/// Issue #2635, #2910: CreateDXGIFactory, CreateDXGIFactory1 and CreateDXGIFactory2 hand out a factory (S_OK, the out pointer is written), which answers
/// the IIDs of IDXGIFactory2 and its bases; a NULL out pointer is E_INVALIDARG.
#[test]
fn dxgi_factory_entry_points_hand_out_factories_that_answer_the_factory_interfaces() {
    run_stand_in_case("factories");
}

/// Issue #2910 (d): the resource creation calls and GetBuffer, CreateSwapChain hand out stand-ins with one reference; each answers IUnknown only,
/// and its other methods answer E_NOTIMPL. A NULL out pointer gets no object: S_FALSE (Create*), E_INVALIDARG (GetBuffer), DXGI_ERROR_INVALID_CALL
/// (CreateSwapChain).
#[test]
fn resource_creation_hands_out_stand_ins_that_answer_only_iunknown() {
    run_stand_in_case("resources");
}

/// Issue #2910 (e): IDXGISwapChain::Present answers S_OK.
#[test]
fn present_answers_s_ok() {
    run_stand_in_case("present");
}

/// Issue #2910 (f): the methods that are not answered (the list in the report of Issue #2910) still answer E_NOTIMPL, and ss_warn names them.
#[test]
fn methods_that_are_not_answered_still_answer_e_notimpl() {
    run_stand_in_case("unlisted");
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
