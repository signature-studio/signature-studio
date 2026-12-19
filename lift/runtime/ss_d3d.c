/* Direct3D 11 and DXGI answers (Issue #2535, phase 1; ss_d3d.h). This environment has no display adapter, so no device, context, swap chain or factory is made.
 * Each creation call answers DXGI_ERROR_UNSUPPORTED (0x887A0004; Learn, DXGI_ERROR: "The requested functionality is not supported by the device or the driver."), the failure
 * that the caller's "could not create" path takes. Every interface pointer that the call was given is set to NULL (the COM convention, as ss_filedlg.c does). The feature level is
 * not written: Learn gives it "if successful". The first call of each name is printed by ss_warn (not modelled), as the other answers the runtime does not model. */
#include <stdint.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_d3d.h"

#define SS_DXGI_ERROR_UNSUPPORTED 0x887A0004u

static void ss_d3d_unsupported(const char *api, const uint64_t *outs, unsigned n)
{
    unsigned i;

    for (i = 0; i < n; i++)
        if (outs[i]) ss_st(outs[i], 8, 0);
    ss_warn(api, SS_DXGI_ERROR_UNSUPPORTED);
    R[0] = SS_DXGI_ERROR_UNSUPPORTED;
}

void ss_imp_D3D11CreateDevice(void)
{
    static const char api[] = "D3D11CreateDevice";
    const uint64_t outs[] = { ss_arg(8), ss_arg(10) };

    ss_d3d_unsupported(api, outs, 2);
}

void ss_imp_D3D11CreateDeviceAndSwapChain(void)
{
    static const char api[] = "D3D11CreateDeviceAndSwapChain";
    const uint64_t outs[] = { ss_arg(9), ss_arg(10), ss_arg(12) };

    ss_d3d_unsupported(api, outs, 3);
}

void ss_imp_CreateDXGIFactory(void)
{
    static const char api[] = "CreateDXGIFactory";
    const uint64_t outs[] = { ss_arg(2) };

    ss_d3d_unsupported(api, outs, 1);
}

void ss_imp_CreateDXGIFactory1(void)
{
    static const char api[] = "CreateDXGIFactory1";
    const uint64_t outs[] = { ss_arg(2) };

    ss_d3d_unsupported(api, outs, 1);
}

void ss_imp_CreateDXGIFactory2(void)
{
    static const char api[] = "CreateDXGIFactory2";
    const uint64_t outs[] = { ss_arg(3) };

    ss_d3d_unsupported(api, outs, 1);
}
