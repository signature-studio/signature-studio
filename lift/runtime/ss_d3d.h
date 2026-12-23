/* Direct3D 11 and DXGI (d3d11.dll, dxgi.dll), Issue #2635: the creation entry points return S_OK and hand out stand-in COM objects (ss_d3d.c; IUnknown works, the methods that ss_d3d.c lists answer their results, every other method answers E_NOTIMPL). Same convention as ss_imports.h for the rows:
 * arguments in R[1] (rcx), R[2] (rdx), R[8] (r8), R[9] (r9), from the fifth on on the guest stack (ss_arg); the result (an HRESULT) in R[0]. The drawing calls are not here (phase 2 of Issue #2535). */
#pragma once

#include <stdint.h>

/* The pseudo-VAs of the method slots of the stand-in objects: SS_D3D_SLOT_BASE + SS_D3D_SLOT_STEP * method id (the method slots of all the kinds, ss_d3d.c). The range lies above the OLE slots (0x7FF990000000, ss_ole.h)
 * and below the VFS file handles (0x7FFA00000000, ss_vfs.h), where no other range is. */
#define SS_D3D_SLOT_BASE UINT64_C(0x7FF9A0000000)
#define SS_D3D_SLOT_STEP UINT64_C(0x10)

/* d3d11.dll!D3D11CreateDevice(rcx pAdapter, rdx DriverType, r8 Software, r9 Flags, [5] pFeatureLevels, [6] FeatureLevels, [7] SDKVersion, [8] ppDevice, [9] pFeatureLevel, [10] ppImmediateContext).
 * d3d11.dll!D3D11CreateDeviceAndSwapChain: the same first four, then [5] pFeatureLevels, [6] FeatureLevels, [7] SDKVersion, [8] pSwapChainDesc, [9] ppSwapChain, [10] ppDevice, [11] pFeatureLevel, [12] ppImmediateContext.
 * dxgi.dll!CreateDXGIFactory(rcx riid, rdx ppFactory), CreateDXGIFactory1 (the same), CreateDXGIFactory2(rcx Flags, rdx riid, r8 ppFactory): rows of the response table. */
void ss_imp_D3D11CreateDevice(void);
void ss_imp_D3D11CreateDeviceAndSwapChain(void);
void ss_imp_CreateDXGIFactory(void);
void ss_imp_CreateDXGIFactory1(void);
void ss_imp_CreateDXGIFactory2(void);

/* The method slot hook of ss_win_try_thunk (ss_win.c): 1 and the method has run when `va` is a slot of a stand-in object, else 0. */
int ss_d3d_try_slot(uint64_t va);
