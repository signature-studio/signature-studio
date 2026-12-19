/* Direct3D 11 and DXGI (d3d11.dll, dxgi.dll), Issue #2535 phase 1: the creation entry points answer that no device can be made (ss_d3d.c). Same convention as ss_imports.h for the rows:
 * arguments in R[1] (rcx), R[2] (rdx), R[8] (r8), R[9] (r9), from the fifth on on the guest stack (ss_arg); the result (an HRESULT) in R[0]. The drawing calls are not here (phase 2). */
#pragma once

/* d3d11.dll!D3D11CreateDevice(rcx pAdapter, rdx DriverType, r8 Software, r9 Flags, [5] pFeatureLevels, [6] FeatureLevels, [7] SDKVersion, [8] ppDevice, [9] pFeatureLevel, [10] ppImmediateContext).
 * d3d11.dll!D3D11CreateDeviceAndSwapChain: the same first four, then [5] pFeatureLevels, [6] FeatureLevels, [7] SDKVersion, [8] pSwapChainDesc, [9] ppSwapChain, [10] ppDevice, [11] pFeatureLevel, [12] ppImmediateContext.
 * dxgi.dll!CreateDXGIFactory(rcx riid, rdx ppFactory), CreateDXGIFactory1 (the same), CreateDXGIFactory2(rcx Flags, rdx riid, r8 ppFactory): rows of the response table. */
void ss_imp_D3D11CreateDevice(void);
void ss_imp_D3D11CreateDeviceAndSwapChain(void);
void ss_imp_CreateDXGIFactory(void);
void ss_imp_CreateDXGIFactory1(void);
void ss_imp_CreateDXGIFactory2(void);
