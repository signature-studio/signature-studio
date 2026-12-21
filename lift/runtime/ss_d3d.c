/* Direct3D 11 and DXGI stand-in objects (Issue #2635; ss_d3d.h). This environment has no display adapter and nothing is drawn (drawing is phase 2 of Issue #2535), so the creation calls succeed and hand out
 * COM objects that are real in part only: IUnknown works (QueryInterface answers the interfaces the object implements, E_NOINTERFACE and NULL for the others; AddRef and Release count). The methods that are answered
 * are the rows of d3d_methods, each with the result of its Learn page: a method without an HRESULT result answers the default of its type (a FLOAT result is in xmm0), a creation or getting method hands out a stand-in
 * (a resource stand-in answers IUnknown only), and Present and GetDeviceRemovedReason answer S_OK. Every other method answers E_NOTIMPL (0x80004001; Learn "COM Error Codes") and does nothing; the first call of each
 * name is printed by ss_warn.
 *
 * The objects are made as ss_dsound.c makes its own: a host allocation whose first 8 bytes are the vtable pointer; the vtable slots are pseudo-VAs of a range of their own (SS_D3D_SLOT_BASE + SS_D3D_SLOT_STEP * method id)
 * that the guest's own `call [reg+disp]` leaves in ss_dispatch_miss, which asks ss_win_try_thunk (ss_win.c), and that asks ss_d3d_try_slot. The vtables have the slots of the interfaces in the order of the SDK headers
 * (the names and the GUIDs are those of wine's IDL, which follows them: the inherited methods first). The HRESULTs are the values of the Learn pages that name them. */
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_sse.h"
#include "ss_d3d.h"

#define HR_OK                  0x00000000u
#define HR_FALSE               0x00000001u   /* S_FALSE: a creation with a NULL out pointer is the validation pass (Learn "ID3D11Device::CreateBuffer") */
#define HR_NOTIMPL             0x80004001u   /* E_NOTIMPL */
#define HR_NOINTERFACE         0x80004002u   /* E_NOINTERFACE */
#define HR_POINTER             0x80004003u   /* E_POINTER: IUnknown::QueryInterface with ppvObject NULL (Learn) */
#define HR_INVALIDARG          0x80070057u   /* E_INVALIDARG */
#define HR_INVALID_CALL        0x887A0001u   /* DXGI_ERROR_INVALID_CALL: IDXGIFactory::CreateSwapChain with a NULL ppSwapChain (Learn) */
#define HR_OUTOFMEMORY         0x8007000Eu   /* E_OUTOFMEMORY */
#define D3D_FEATURE_LEVEL_11_0 0x0000B000u   /* Learn D3D_FEATURE_LEVEL: D3D_FEATURE_LEVEL_11_0 = 0xb000 */

#define MAX_OBJ 64u     /* a limit of this environment: stand-in objects alive at once */
#define VT_MAX  115u    /* the largest vtable: ID3D11DeviceContext (IUnknown 3, ID3D11DeviceChild 4, ID3D11DeviceContext 108) */
#define NAMES_OF(a) (sizeof(a) / sizeof((a)[0]))

/* ---- identities: the GUIDs as they lie in memory (the uuid attributes of wine's IDL) ---- */
static const uint8_t IID_IUnknown_[16] = { 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xC0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46 };   /* {00000000-0000-0000-C000-000000000046} */
static const uint8_t IID_ID3D11Device_[16] = { 0xDB, 0x6D, 0x6F, 0xDB, 0x77, 0xAC, 0x88, 0x4E, 0x82, 0x53, 0x81, 0x9D, 0xF9, 0xBB, 0xF1, 0x40 };   /* {db6f6ddb-ac77-4e88-8253-819df9bbf140} */
static const uint8_t IID_ID3D11DeviceChild_[16] = { 0xC8, 0xE5, 0x41, 0x18, 0xB0, 0x16, 0x9B, 0x48, 0xBC, 0xC8, 0x44, 0xCF, 0xB0, 0xD5, 0xDE, 0xAE };   /* {1841e5c8-16b0-489b-bcc8-44cfb0d5deae} */
static const uint8_t IID_ID3D11DeviceContext_[16] = { 0x6C, 0xA9, 0xBF, 0xC0, 0x89, 0xE0, 0xFB, 0x44, 0x8E, 0xAF, 0x26, 0xF8, 0x79, 0x61, 0x90, 0xDA };   /* {c0bfa96c-e089-44fb-8eaf-26f8796190da} */
static const uint8_t IID_IDXGIObject_[16] = { 0xB8, 0x2F, 0xC2, 0xAE, 0xF3, 0x76, 0x39, 0x46, 0x9B, 0xE0, 0x28, 0xEB, 0x43, 0xA6, 0x7A, 0x2E };   /* {aec22fb8-76f3-4639-9be0-28eb43a67a2e} */
static const uint8_t IID_IDXGIDeviceSubObject_[16] = { 0x79, 0x03, 0x3E, 0x3D, 0xDE, 0xF9, 0x58, 0x4D, 0xBB, 0x6C, 0x18, 0xD6, 0x29, 0x92, 0xF1, 0xA6 };   /* {3d3e0379-f9de-4d58-bb6c-18d62992f1a6} */
static const uint8_t IID_IDXGISwapChain_[16] = { 0xA0, 0x36, 0x0D, 0x31, 0xE7, 0xD2, 0x0A, 0x4C, 0xAA, 0x04, 0x6A, 0x9D, 0x23, 0xB8, 0x88, 0x6A };   /* {310d36a0-d2e7-4c0a-aa04-6a9d23b8886a} */
static const uint8_t IID_IDXGIFactory_[16] = { 0xEC, 0x66, 0x71, 0x7B, 0xC7, 0x21, 0xAE, 0x44, 0xB2, 0x1A, 0xC9, 0xAE, 0x32, 0x1A, 0xE3, 0x69 };   /* {7b7166ec-21c7-44ae-b21a-c9ae321ae369} */
static const uint8_t IID_IDXGIFactory1_[16] = { 0x78, 0xAE, 0x0A, 0x77, 0x6F, 0xF2, 0xBA, 0x4D, 0xA8, 0x29, 0x25, 0x3C, 0x83, 0xD1, 0xB3, 0x87 };   /* {770aae78-f26f-4dba-a829-253c83d1b387} */
static const uint8_t IID_IDXGIFactory2_[16] = { 0x1C, 0x3A, 0xC8, 0x50, 0x72, 0xE0, 0x48, 0x4C, 0x87, 0xB0, 0x36, 0x30, 0xFA, 0x36, 0xA6, 0xD0 };   /* {50c83a1c-e072-4c48-87b0-3630fa36a6d0} */

static const char *const names_device[] = {
    "IUnknown::QueryInterface", "IUnknown::AddRef", "IUnknown::Release", "ID3D11Device::CreateBuffer",
    "ID3D11Device::CreateTexture1D", "ID3D11Device::CreateTexture2D", "ID3D11Device::CreateTexture3D",
    "ID3D11Device::CreateShaderResourceView", "ID3D11Device::CreateUnorderedAccessView",
    "ID3D11Device::CreateRenderTargetView", "ID3D11Device::CreateDepthStencilView",
    "ID3D11Device::CreateInputLayout", "ID3D11Device::CreateVertexShader", "ID3D11Device::CreateGeometryShader",
    "ID3D11Device::CreateGeometryShaderWithStreamOutput", "ID3D11Device::CreatePixelShader",
    "ID3D11Device::CreateHullShader", "ID3D11Device::CreateDomainShader", "ID3D11Device::CreateComputeShader",
    "ID3D11Device::CreateClassLinkage", "ID3D11Device::CreateBlendState", "ID3D11Device::CreateDepthStencilState",
    "ID3D11Device::CreateRasterizerState", "ID3D11Device::CreateSamplerState", "ID3D11Device::CreateQuery",
    "ID3D11Device::CreatePredicate", "ID3D11Device::CreateCounter", "ID3D11Device::CreateDeferredContext",
    "ID3D11Device::OpenSharedResource", "ID3D11Device::CheckFormatSupport",
    "ID3D11Device::CheckMultisampleQualityLevels", "ID3D11Device::CheckCounterInfo", "ID3D11Device::CheckCounter",
    "ID3D11Device::CheckFeatureSupport", "ID3D11Device::GetPrivateData", "ID3D11Device::SetPrivateData",
    "ID3D11Device::SetPrivateDataInterface", "ID3D11Device::GetFeatureLevel", "ID3D11Device::GetCreationFlags",
    "ID3D11Device::GetDeviceRemovedReason", "ID3D11Device::GetImmediateContext", "ID3D11Device::SetExceptionMode",
    "ID3D11Device::GetExceptionMode"
};

static const char *const names_context[] = {
    "IUnknown::QueryInterface", "IUnknown::AddRef", "IUnknown::Release", "ID3D11DeviceChild::GetDevice",
    "ID3D11DeviceChild::GetPrivateData", "ID3D11DeviceChild::SetPrivateData",
    "ID3D11DeviceChild::SetPrivateDataInterface", "ID3D11DeviceContext::VSSetConstantBuffers",
    "ID3D11DeviceContext::PSSetShaderResources", "ID3D11DeviceContext::PSSetShader",
    "ID3D11DeviceContext::PSSetSamplers", "ID3D11DeviceContext::VSSetShader", "ID3D11DeviceContext::DrawIndexed",
    "ID3D11DeviceContext::Draw", "ID3D11DeviceContext::Map", "ID3D11DeviceContext::Unmap",
    "ID3D11DeviceContext::PSSetConstantBuffers", "ID3D11DeviceContext::IASetInputLayout",
    "ID3D11DeviceContext::IASetVertexBuffers", "ID3D11DeviceContext::IASetIndexBuffer",
    "ID3D11DeviceContext::DrawIndexedInstanced", "ID3D11DeviceContext::DrawInstanced",
    "ID3D11DeviceContext::GSSetConstantBuffers", "ID3D11DeviceContext::GSSetShader",
    "ID3D11DeviceContext::IASetPrimitiveTopology", "ID3D11DeviceContext::VSSetShaderResources",
    "ID3D11DeviceContext::VSSetSamplers", "ID3D11DeviceContext::Begin", "ID3D11DeviceContext::End",
    "ID3D11DeviceContext::GetData", "ID3D11DeviceContext::SetPredication",
    "ID3D11DeviceContext::GSSetShaderResources", "ID3D11DeviceContext::GSSetSamplers",
    "ID3D11DeviceContext::OMSetRenderTargets", "ID3D11DeviceContext::OMSetRenderTargetsAndUnorderedAccessViews",
    "ID3D11DeviceContext::OMSetBlendState", "ID3D11DeviceContext::OMSetDepthStencilState",
    "ID3D11DeviceContext::SOSetTargets", "ID3D11DeviceContext::DrawAuto",
    "ID3D11DeviceContext::DrawIndexedInstancedIndirect", "ID3D11DeviceContext::DrawInstancedIndirect",
    "ID3D11DeviceContext::Dispatch", "ID3D11DeviceContext::DispatchIndirect", "ID3D11DeviceContext::RSSetState",
    "ID3D11DeviceContext::RSSetViewports", "ID3D11DeviceContext::RSSetScissorRects",
    "ID3D11DeviceContext::CopySubresourceRegion", "ID3D11DeviceContext::CopyResource",
    "ID3D11DeviceContext::UpdateSubresource", "ID3D11DeviceContext::CopyStructureCount",
    "ID3D11DeviceContext::ClearRenderTargetView", "ID3D11DeviceContext::ClearUnorderedAccessViewUint",
    "ID3D11DeviceContext::ClearUnorderedAccessViewFloat", "ID3D11DeviceContext::ClearDepthStencilView",
    "ID3D11DeviceContext::GenerateMips", "ID3D11DeviceContext::SetResourceMinLOD",
    "ID3D11DeviceContext::GetResourceMinLOD", "ID3D11DeviceContext::ResolveSubresource",
    "ID3D11DeviceContext::ExecuteCommandList", "ID3D11DeviceContext::HSSetShaderResources",
    "ID3D11DeviceContext::HSSetShader", "ID3D11DeviceContext::HSSetSamplers",
    "ID3D11DeviceContext::HSSetConstantBuffers", "ID3D11DeviceContext::DSSetShaderResources",
    "ID3D11DeviceContext::DSSetShader", "ID3D11DeviceContext::DSSetSamplers",
    "ID3D11DeviceContext::DSSetConstantBuffers", "ID3D11DeviceContext::CSSetShaderResources",
    "ID3D11DeviceContext::CSSetUnorderedAccessViews", "ID3D11DeviceContext::CSSetShader",
    "ID3D11DeviceContext::CSSetSamplers", "ID3D11DeviceContext::CSSetConstantBuffers",
    "ID3D11DeviceContext::VSGetConstantBuffers", "ID3D11DeviceContext::PSGetShaderResources",
    "ID3D11DeviceContext::PSGetShader", "ID3D11DeviceContext::PSGetSamplers", "ID3D11DeviceContext::VSGetShader",
    "ID3D11DeviceContext::PSGetConstantBuffers", "ID3D11DeviceContext::IAGetInputLayout",
    "ID3D11DeviceContext::IAGetVertexBuffers", "ID3D11DeviceContext::IAGetIndexBuffer",
    "ID3D11DeviceContext::GSGetConstantBuffers", "ID3D11DeviceContext::GSGetShader",
    "ID3D11DeviceContext::IAGetPrimitiveTopology", "ID3D11DeviceContext::VSGetShaderResources",
    "ID3D11DeviceContext::VSGetSamplers", "ID3D11DeviceContext::GetPredication",
    "ID3D11DeviceContext::GSGetShaderResources", "ID3D11DeviceContext::GSGetSamplers",
    "ID3D11DeviceContext::OMGetRenderTargets", "ID3D11DeviceContext::OMGetRenderTargetsAndUnorderedAccessViews",
    "ID3D11DeviceContext::OMGetBlendState", "ID3D11DeviceContext::OMGetDepthStencilState",
    "ID3D11DeviceContext::SOGetTargets", "ID3D11DeviceContext::RSGetState", "ID3D11DeviceContext::RSGetViewports",
    "ID3D11DeviceContext::RSGetScissorRects", "ID3D11DeviceContext::HSGetShaderResources",
    "ID3D11DeviceContext::HSGetShader", "ID3D11DeviceContext::HSGetSamplers",
    "ID3D11DeviceContext::HSGetConstantBuffers", "ID3D11DeviceContext::DSGetShaderResources",
    "ID3D11DeviceContext::DSGetShader", "ID3D11DeviceContext::DSGetSamplers",
    "ID3D11DeviceContext::DSGetConstantBuffers", "ID3D11DeviceContext::CSGetShaderResources",
    "ID3D11DeviceContext::CSGetUnorderedAccessViews", "ID3D11DeviceContext::CSGetShader",
    "ID3D11DeviceContext::CSGetSamplers", "ID3D11DeviceContext::CSGetConstantBuffers",
    "ID3D11DeviceContext::ClearState", "ID3D11DeviceContext::Flush", "ID3D11DeviceContext::GetType",
    "ID3D11DeviceContext::GetContextFlags", "ID3D11DeviceContext::FinishCommandList"
};

static const char *const names_swapchain[] = {
    "IUnknown::QueryInterface", "IUnknown::AddRef", "IUnknown::Release", "IDXGIObject::SetPrivateData",
    "IDXGIObject::SetPrivateDataInterface", "IDXGIObject::GetPrivateData", "IDXGIObject::GetParent",
    "IDXGIDeviceSubObject::GetDevice", "IDXGISwapChain::Present", "IDXGISwapChain::GetBuffer",
    "IDXGISwapChain::SetFullscreenState", "IDXGISwapChain::GetFullscreenState", "IDXGISwapChain::GetDesc",
    "IDXGISwapChain::ResizeBuffers", "IDXGISwapChain::ResizeTarget", "IDXGISwapChain::GetContainingOutput",
    "IDXGISwapChain::GetFrameStatistics", "IDXGISwapChain::GetLastPresentCount"
};

static const char *const names_factory[] = {
    "IUnknown::QueryInterface", "IUnknown::AddRef", "IUnknown::Release", "IDXGIObject::SetPrivateData",
    "IDXGIObject::SetPrivateDataInterface", "IDXGIObject::GetPrivateData", "IDXGIObject::GetParent",
    "IDXGIFactory::EnumAdapters", "IDXGIFactory::MakeWindowAssociation", "IDXGIFactory::GetWindowAssociation",
    "IDXGIFactory::CreateSwapChain", "IDXGIFactory::CreateSoftwareAdapter", "IDXGIFactory1::EnumAdapters1",
    "IDXGIFactory1::IsCurrent", "IDXGIFactory2::IsWindowedStereoEnabled", "IDXGIFactory2::CreateSwapChainForHwnd",
    "IDXGIFactory2::CreateSwapChainForCoreWindow", "IDXGIFactory2::GetSharedResourceAdapterLuid",
    "IDXGIFactory2::RegisterStereoStatusWindow", "IDXGIFactory2::RegisterStereoStatusEvent",
    "IDXGIFactory2::UnregisterStereoStatus", "IDXGIFactory2::RegisterOcclusionStatusWindow",
    "IDXGIFactory2::RegisterOcclusionStatusEvent", "IDXGIFactory2::UnregisterOcclusionStatus",
    "IDXGIFactory2::CreateSwapChainForComposition"
};

/* the resources (ID3D11Buffer, ID3D11Texture1D/2D/3D: IUnknown, ID3D11DeviceChild, ID3D11Resource, and the GetDesc of the kind) and the views (ID3D11View: IUnknown, ID3D11DeviceChild, GetResource, and GetDesc) */
#define NAMES_RESOURCE "IUnknown::QueryInterface", "IUnknown::AddRef", "IUnknown::Release", \
    "ID3D11DeviceChild::GetDevice", "ID3D11DeviceChild::GetPrivateData", "ID3D11DeviceChild::SetPrivateData", \
    "ID3D11DeviceChild::SetPrivateDataInterface", "ID3D11Resource::GetType", "ID3D11Resource::SetEvictionPriority", \
    "ID3D11Resource::GetEvictionPriority"
#define NAMES_VIEW "IUnknown::QueryInterface", "IUnknown::AddRef", "IUnknown::Release", \
    "ID3D11DeviceChild::GetDevice", "ID3D11DeviceChild::GetPrivateData", "ID3D11DeviceChild::SetPrivateData", \
    "ID3D11DeviceChild::SetPrivateDataInterface", "ID3D11View::GetResource"
static const char *const names_buffer[] = { NAMES_RESOURCE, "ID3D11Buffer::GetDesc" };
static const char *const names_texture1d[] = { NAMES_RESOURCE, "ID3D11Texture1D::GetDesc" };
static const char *const names_texture2d[] = { NAMES_RESOURCE, "ID3D11Texture2D::GetDesc" };
static const char *const names_texture3d[] = { NAMES_RESOURCE, "ID3D11Texture3D::GetDesc" };
static const char *const names_srv[] = { NAMES_VIEW, "ID3D11ShaderResourceView::GetDesc" };
static const char *const names_rtv[] = { NAMES_VIEW, "ID3D11RenderTargetView::GetDesc" };
static const char *const names_dsv[] = { NAMES_VIEW, "ID3D11DepthStencilView::GetDesc" };

static const uint8_t *const iids_device[]    = { IID_ID3D11Device_, NULL };
static const uint8_t *const iids_context[]   = { IID_ID3D11DeviceChild_, IID_ID3D11DeviceContext_, NULL };
static const uint8_t *const iids_swapchain[] = { IID_IDXGIObject_, IID_IDXGIDeviceSubObject_, IID_IDXGISwapChain_, NULL };
static const uint8_t *const iids_factory[]   = { IID_IDXGIObject_, IID_IDXGIFactory_, IID_IDXGIFactory1_, IID_IDXGIFactory2_, NULL };
static const uint8_t *const iids_none[]      = { NULL };

/* ---- the kinds of object: each has one vtable, the interfaces its QueryInterface answers (besides IUnknown), and its method names in vtable order ---- */
enum { K_DEVICE, K_CONTEXT, K_SWAPCHAIN, K_FACTORY, K_BUFFER, K_TEXTURE1D, K_TEXTURE2D, K_TEXTURE3D, K_SRV, K_RTV, K_DSV, K_COUNT };
static const uint8_t *const *const kind_iids[K_COUNT] = { iids_device, iids_context, iids_swapchain, iids_factory, iids_none, iids_none, iids_none, iids_none, iids_none, iids_none, iids_none };
static const char *const *const kind_names[K_COUNT] = { names_device, names_context, names_swapchain, names_factory, names_buffer, names_texture1d, names_texture2d, names_texture3d, names_srv, names_rtv, names_dsv };
static const unsigned kind_slots[K_COUNT] = { NAMES_OF(names_device), NAMES_OF(names_context), NAMES_OF(names_swapchain), NAMES_OF(names_factory), NAMES_OF(names_buffer), NAMES_OF(names_texture1d), NAMES_OF(names_texture2d), NAMES_OF(names_texture3d), NAMES_OF(names_srv), NAMES_OF(names_rtv), NAMES_OF(names_dsv) };
_Static_assert(VT_MAX >= NAMES_OF(names_device) && VT_MAX >= NAMES_OF(names_context) && VT_MAX >= NAMES_OF(names_swapchain) && VT_MAX >= NAMES_OF(names_factory)
    && VT_MAX >= NAMES_OF(names_buffer) && VT_MAX >= NAMES_OF(names_texture1d) && VT_MAX >= NAMES_OF(names_texture2d) && VT_MAX >= NAMES_OF(names_texture3d)
    && VT_MAX >= NAMES_OF(names_srv) && VT_MAX >= NAMES_OF(names_rtv) && VT_MAX >= NAMES_OF(names_dsv), "a vtable is larger than VT_MAX");

/* The method id of slot 0 of a kind: the slots of all kinds are numbered one after the other (the pseudo-VA of id k is SS_D3D_SLOT_BASE + SS_D3D_SLOT_STEP * k). */
static unsigned kind_base(unsigned kind)
{
    unsigned k, b = 0;

    for (k = 0; k < kind; k++) b += kind_slots[k];
    return b;
}

/* ---- the methods that are answered: the name (as in the tables above), the operation, and the result (OP_VALUE: the value; OP_CREATE: the kind of the object handed out, and null_out: the result when its out pointer is NULL).
 * A method that is not listed answers E_NOTIMPL. ---- */
enum d3d_op { OP_QI, OP_ADDREF, OP_RELEASE, OP_VALUE, OP_FLOAT_ZERO, OP_CREATE, OP_IMMEDIATE_CONTEXT };

struct d3d_method {
    const char *name;
    enum d3d_op op;
    uint32_t value;
    uint32_t null_out;
};

static const struct d3d_method d3d_methods[] = {
    { "IUnknown::QueryInterface", OP_QI, 0, 0 },
    { "IUnknown::AddRef", OP_ADDREF, 0, 0 },
    { "IUnknown::Release", OP_RELEASE, 0, 0 },
    { "ID3D11Device::CreateBuffer", OP_CREATE, K_BUFFER, HR_FALSE },
    { "ID3D11Device::CreateTexture1D", OP_CREATE, K_TEXTURE1D, HR_FALSE },
    { "ID3D11Device::CreateTexture2D", OP_CREATE, K_TEXTURE2D, HR_FALSE },
    { "ID3D11Device::CreateTexture3D", OP_CREATE, K_TEXTURE3D, HR_FALSE },
    { "ID3D11Device::CreateShaderResourceView", OP_CREATE, K_SRV, HR_FALSE },
    { "ID3D11Device::CreateRenderTargetView", OP_CREATE, K_RTV, HR_FALSE },
    { "ID3D11Device::CreateDepthStencilView", OP_CREATE, K_DSV, HR_FALSE },
    { "ID3D11Device::GetFeatureLevel", OP_VALUE, D3D_FEATURE_LEVEL_11_0, 0 },
    { "ID3D11Device::GetCreationFlags", OP_VALUE, 0, 0 },
    { "ID3D11Device::GetExceptionMode", OP_VALUE, 0, 0 },
    { "ID3D11Device::GetDeviceRemovedReason", OP_VALUE, HR_OK, 0 },
    { "ID3D11Device::GetImmediateContext", OP_IMMEDIATE_CONTEXT, 0, 0 },
    { "ID3D11DeviceContext::GetType", OP_VALUE, 0, 0 },              /* D3D11_DEVICE_CONTEXT_IMMEDIATE (Learn); no deferred context is made */
    { "ID3D11DeviceContext::GetContextFlags", OP_VALUE, 0, 0 },
    { "ID3D11DeviceContext::GetResourceMinLOD", OP_FLOAT_ZERO, 0, 0 },
    { "IDXGIFactory::CreateSwapChain", OP_CREATE, K_SWAPCHAIN, HR_INVALID_CALL },
    { "IDXGIFactory1::IsCurrent", OP_VALUE, 1, 0 },
    { "IDXGIFactory2::IsWindowedStereoEnabled", OP_VALUE, 0, 0 },
    { "IDXGISwapChain::Present", OP_VALUE, HR_OK, 0 },
    { "IDXGISwapChain::GetBuffer", OP_CREATE, K_TEXTURE2D, HR_INVALIDARG },      /* the riid is not compared, as in CreateDXGIFactory */
};

/* a device and its immediate context point to each other while both live: the device holds one reference to the context (`immediate`), and the context
 * points back to its device (`device`). The end of either one clears the other's pointer (obj_release, obj_destroy), so no call reaches a freed object */
typedef struct d3d_obj {
    uint64_t vtbl;           /* first: the guest reads it */
    uint32_t refs;
    unsigned kind;
    struct d3d_obj *immediate;   /* a device: its immediate context, of which the device holds one reference */
    struct d3d_obj *device;      /* a context: its device, while the device lives */
} d3d_obj;

static d3d_obj *objs[MAX_OBJ];
static uint64_t vt[K_COUNT][VT_MAX];
static const struct d3d_method *method_of[K_COUNT][VT_MAX];   /* NULL: the slot answers E_NOTIMPL */
static int vt_ready;

static const struct d3d_method *find_method(const char *name)
{
    unsigned i;

    for (i = 0; i < NAMES_OF(d3d_methods); i++)
        if (strcmp(d3d_methods[i].name, name) == 0) return &d3d_methods[i];
    return NULL;
}

static void vt_init(void)
{
    unsigned k, i;

    if (vt_ready) return;
    for (k = 0; k < K_COUNT; k++)
        for (i = 0; i < kind_slots[k]; i++) {
            vt[k][i] = SS_D3D_SLOT_BASE + SS_D3D_SLOT_STEP * (uint64_t)(kind_base(k) + i);
            method_of[k][i] = find_method(kind_names[k][i]);
        }
    vt_ready = 1;
}

static int guid_eq(uint64_t g, const uint8_t want[16])
{
    unsigned i;

    for (i = 0; i < 16; i++)
        if ((uint8_t)ss_ld(g + i, 1) != want[i]) return 0;
    return 1;
}

static int answers(unsigned kind, uint64_t iid)
{
    const uint8_t *const *p;

    if (guid_eq(iid, IID_IUnknown_)) return 1;
    for (p = kind_iids[kind]; *p; p++)
        if (guid_eq(iid, *p)) return 1;
    return 0;
}

static d3d_obj *obj_of(uint64_t p)
{
    unsigned i;

    for (i = 0; i < MAX_OBJ; i++)
        if (objs[i] && (uint64_t)(uintptr_t)objs[i] == p) return objs[i];
    return NULL;
}

/* `this` (R[1]) of a method of the given kind: a stand-in object that this runtime made, and the interface pointer of the method's own kind (a stop by name otherwise) */
static d3d_obj *this_obj(unsigned kind, const char *name)
{
    d3d_obj *o = obj_of(R[1]);

    if (!o) ss_stop(name, "`this` is not a D3D object that this runtime made");
    if (o->kind != kind) ss_stop(name, "the interface pointer is not the one this method belongs to");
    return o;
}

static d3d_obj *obj_new(const char *api, unsigned kind)
{
    unsigned i;
    d3d_obj *o;

    for (i = 0; i < MAX_OBJ; i++)
        if (!objs[i]) break;
    if (i == MAX_OBJ) ss_stop(api, "more D3D objects than the model holds (64)");
    o = calloc(1, sizeof *o);
    if (!o) return NULL;
    vt_init();
    o->vtbl = (uint64_t)(uintptr_t)vt[kind];
    o->refs = 1;
    o->kind = kind;
    objs[i] = o;
    return o;
}

/* the end of an object: a context that ends (the guest released it too often, while its device lives) is cleared from its device's `immediate` */
static void obj_destroy(d3d_obj *o)
{
    unsigned i;

    if (o->device) o->device->immediate = NULL;
    for (i = 0; i < MAX_OBJ; i++)
        if (objs[i] == o) objs[i] = NULL;
    free(o);
}

/* the last Release ends the object. A device lets go of its immediate context (the one reference it holds) and clears the context's `device` first */
static uint32_t obj_release(d3d_obj *o)
{
    uint32_t refs = --o->refs;

    if (refs == 0) {
        d3d_obj *ctx = o->immediate;

        if (ctx) {
            o->immediate = NULL;
            ctx->device = NULL;
            obj_release(ctx);
        }
        obj_destroy(o);
    }
    return refs;
}

/* IUnknown::QueryInterface(this rcx, riid rdx, ppvObject r8): a stand-in answers the IIDs of its interfaces and IUnknown with the same pointer; any other IID gets E_NOINTERFACE and NULL (Learn) */
static void m_qi(unsigned kind, const char *name)
{
    d3d_obj *o = this_obj(kind, name);
    uint64_t iid = R[2], pp = R[8];

    if (pp == 0) {
        R[0] = HR_POINTER;
        return;
    }
    if (iid == 0) {
        R[0] = HR_INVALIDARG;
        return;
    }
    if (answers(kind, iid)) {
        o->refs++;
        ss_st(pp, 8, (uint64_t)(uintptr_t)o);
        R[0] = HR_OK;
        return;
    }
    ss_st(pp, 8, 0);
    R[0] = HR_NOINTERFACE;
}

/* IUnknown::AddRef and Release return the new count (Learn) */
static void m_addref(unsigned kind, const char *name)
{
    d3d_obj *o = this_obj(kind, name);

    R[0] = ++o->refs;
}

static void m_release(unsigned kind, const char *name)
{
    d3d_obj *o = this_obj(kind, name);

    R[0] = obj_release(o);
}

/* a method whose result is an HRESULT or a value of another type (in R[0]): the value */
static void m_value(unsigned kind, const char *name, uint32_t value)
{
    this_obj(kind, name);
    R[0] = value;
}

/* a FLOAT result is in xmm0: ID3D11DeviceContext::GetResourceMinLOD answers 0.0 */
static void m_float_zero(unsigned kind, const char *name)
{
    this_obj(kind, name);
    X[0].f32[0] = 0.0f;
}

/* ID3D11Device::GetImmediateContext (void; ppImmediateContext is rdx): the context of the device, one reference more. A device whose context the guest
 * released too often has none left, and the call is a stop by name (the stand-in cannot hand out a freed object) */
static void m_immediate_context(unsigned kind, const char *name)
{
    d3d_obj *dev = this_obj(kind, name);

    if (R[2] == 0) return;
    if (!dev->immediate) ss_stop(name, "the immediate context was released more often than the device holds it");
    dev->immediate->refs++;
    ss_st(R[2], 8, (uint64_t)(uintptr_t)dev->immediate);
}

/* one stand-in of `kind` with one reference, written to the out pointer `out` (not NULL) */
static uint32_t hand_out(const char *api, unsigned kind, uint64_t out)
{
    d3d_obj *o = obj_new(api, kind);

    if (!o) return HR_OUTOFMEMORY;
    ss_st(out, 8, (uint64_t)(uintptr_t)o);
    return HR_OK;
}

/* a creation or getting method: its out pointer is the fourth argument (r9). A NULL one gets no object, and the result is the method's null_out: S_FALSE for
 * the validation pass of ID3D11Device::Create* (Learn "ID3D11Device::CreateBuffer"), DXGI_ERROR_INVALID_CALL for IDXGIFactory::CreateSwapChain (Learn), and
 * E_INVALIDARG for IDXGISwapChain::GetBuffer (Learn names no NULL result; E_INVALIDARG is the result of CreateDXGIFactory's NULL out pointer too) */
static void m_create(unsigned kind, const char *name, const struct d3d_method *m)
{
    this_obj(kind, name);
    R[0] = R[9] == 0 ? m->null_out : hand_out(name, m->value, R[9]);
}

/* every other method: nothing is done, E_NOTIMPL is the result (drawing and the rest are phase 2 of Issue #2535) */
static void m_notimpl(unsigned kind, const char *name)
{
    this_obj(kind, name);
    ss_warn(name, HR_NOTIMPL);
    R[0] = HR_NOTIMPL;
}

/* the method slots: a pseudo-VA of the range is a slot of one of the kinds (ss_win_try_thunk asks this first when the guest calls through a vtable) */
int ss_d3d_try_slot(uint64_t va)
{
    unsigned id, kind, idx;
    const char *name;
    const struct d3d_method *m;

    vt_init();
    if (va < SS_D3D_SLOT_BASE || va - SS_D3D_SLOT_BASE >= SS_D3D_SLOT_STEP * (uint64_t)kind_base(K_COUNT) || (va - SS_D3D_SLOT_BASE) % SS_D3D_SLOT_STEP != 0) return 0;
    id = (unsigned)((va - SS_D3D_SLOT_BASE) / SS_D3D_SLOT_STEP);
    kind = 0;
    while (id >= kind_base(kind + 1)) kind++;
    idx = id - kind_base(kind);
    name = kind_names[kind][idx];
    m = method_of[kind][idx];
    if (!m) {
        m_notimpl(kind, name);
        return 1;
    }
    switch (m->op) {
    case OP_QI: m_qi(kind, name); break;
    case OP_ADDREF: m_addref(kind, name); break;
    case OP_RELEASE: m_release(kind, name); break;
    case OP_VALUE: m_value(kind, name, m->value); break;
    case OP_FLOAT_ZERO: m_float_zero(kind, name); break;
    case OP_CREATE: m_create(kind, name, m); break;
    case OP_IMMEDIATE_CONTEXT: m_immediate_context(kind, name); break;
    }
    return 1;
}

/* D3D11CreateDevice and D3D11CreateDeviceAndSwapChain (sc_out is 0 for the first). The device makes its immediate context and holds one reference to it, so the context lives as long as the device. Each out
 * pointer that is given gets its object (the context one reference more); a NULL one gets none, and a device that nobody is given is released at once. */
static uint32_t make_device(const char *api, uint64_t sc_out, uint64_t dev_out, uint64_t ctx_out, uint64_t feature_level)
{
    d3d_obj *dev, *sc;

    dev = obj_new(api, K_DEVICE);
    if (!dev) return HR_OUTOFMEMORY;
    dev->immediate = obj_new(api, K_CONTEXT);
    if (!dev->immediate) {
        obj_release(dev);
        return HR_OUTOFMEMORY;
    }
    dev->immediate->device = dev;
    if (sc_out) {
        sc = obj_new(api, K_SWAPCHAIN);
        if (!sc) {
            obj_release(dev);
            return HR_OUTOFMEMORY;
        }
        ss_st(sc_out, 8, (uint64_t)(uintptr_t)sc);
    }
    if (ctx_out) {
        dev->immediate->refs++;
        ss_st(ctx_out, 8, (uint64_t)(uintptr_t)dev->immediate);
    }
    if (dev_out) ss_st(dev_out, 8, (uint64_t)(uintptr_t)dev);
    else obj_release(dev);
    if (feature_level) ss_st(feature_level, 4, D3D_FEATURE_LEVEL_11_0);
    return HR_OK;
}

/* d3d11.dll!D3D11CreateDevice(rcx pAdapter, rdx DriverType, r8 Software, r9 Flags, [5] pFeatureLevels, [6] FeatureLevels, [7] SDKVersion, [8] ppDevice, [9] pFeatureLevel, [10] ppImmediateContext) */
void ss_imp_D3D11CreateDevice(void)
{
    static const char api[] = "D3D11CreateDevice";

    R[0] = make_device(api, 0, ss_arg(8), ss_arg(10), ss_arg(9));
}

/* d3d11.dll!D3D11CreateDeviceAndSwapChain: the same first four, then [5] pFeatureLevels, [6] FeatureLevels, [7] SDKVersion, [8] pSwapChainDesc (not read), [9] ppSwapChain, [10] ppDevice, [11] pFeatureLevel, [12] ppImmediateContext */
void ss_imp_D3D11CreateDeviceAndSwapChain(void)
{
    static const char api[] = "D3D11CreateDeviceAndSwapChain";

    R[0] = make_device(api, ss_arg(9), ss_arg(10), ss_arg(12), ss_arg(11));
}

/* dxgi.dll!CreateDXGIFactory(rcx riid, rdx ppFactory): the riid is not compared; the factory answers the IIDs of IDXGIFactory and its bases through QueryInterface */
static void create_factory(const char *api, uint64_t out)
{
    R[0] = out == 0 ? HR_INVALIDARG : hand_out(api, K_FACTORY, out);
}

void ss_imp_CreateDXGIFactory(void)
{
    static const char api[] = "CreateDXGIFactory";

    create_factory(api, ss_arg(2));
}

void ss_imp_CreateDXGIFactory1(void)
{
    static const char api[] = "CreateDXGIFactory1";

    create_factory(api, ss_arg(2));
}

/* dxgi.dll!CreateDXGIFactory2(rcx Flags, rdx riid, r8 ppFactory) */
void ss_imp_CreateDXGIFactory2(void)
{
    static const char api[] = "CreateDXGIFactory2";

    create_factory(api, ss_arg(3));
}
