#include <stdint.h>
#include <stdio.h>

#include "ss_runtime.h"
#include "ss_imports.h"
#include "ss_env.h"
#include "ss_modules.h"
#include "ss_vmap.h"
#include "ss_imagehlp.h"

/* imagehlp!ImageNtHeader (docs/decisions/0029-apis-a6-a12.md). Microsoft Learn, ImageNtHeader (dbghelp.h):
 * "Locates the IMAGE_NT_HEADERS structure in a PE image and returns a pointer to the data." Parameter Base: "The
 * base address of an image that is mapped into memory by a call to the MapViewOfFile function." Return: a pointer
 * to the structure on success, NULL on failure. Layout of the PE file header: Microsoft Learn, PE Format: the
 * 4-byte value at offset 0x3c of the DOS header is the file offset of the "PE\0\0" signature, which is where
 * IMAGE_NT_HEADERS starts.
 *
 * What is answered, Base equal to SS_EXE_HANDLE (0x400000), the lifted DLL, which the harness maps at its ImageBase
 * (decision 0015). The result is Base + e_lfanew. The headers are checked first (MZ at Base, e_lfanew from 0x40, which
 * is the size of the DOS header, to 0xFFF, the harness keeps the headers in the first 4 KiB, and "PE\0\0" at the
 * target); a mapped image that fails the check is a harness fault and stops the run.
 *
 * What is answered, Base the base of a live file view (MapViewOfFile, ss_vmap.c; Issue #1830): the same checks, made
 * only on the bytes inside the view's length (e_lfanew may lie anywhere in the view). The bytes are the guest's, so a
 * view whose header fails the check is not a harness fault: the answer is NULL, the failure value of the page. The
 * last error is left alone (the page names no code).
 *
 * What is not: any other Base stops, and so does an address inside a view (it is not the base of the view). The page
 * names no input that fails for such a Base, and the runtime cannot tell a readable image from an arbitrary pointer
 * (the guest's memory is the host's). Returning NULL for it would be a value this runtime made up: the handles of the
 * other virtual modules point at nothing (decision 0015), and NULL is not a mapped image.
 * Success does not touch the last error (the page does not say it does). */
#define IMG_LFANEW_MIN 0x40u
#define IMG_LFANEW_MAX 0xFFFu

/* Base is the base of a live view of `len` bytes: the checks read nothing beyond the view. */
static void nt_header_in_view(uint64_t base, uint64_t len)
{
    uint32_t lfanew;

    R[0] = 0;
    if (len < IMG_LFANEW_MIN || (uint16_t)ss_ld(base, 2) != 0x5a4d) return;
    lfanew = (uint32_t)ss_ld(base + 0x3c, 4);
    if (lfanew < IMG_LFANEW_MIN || (uint64_t)lfanew + 4u > len) return;
    if ((uint32_t)ss_ld(base + lfanew, 4) != 0x4550) return;
    R[0] = base + lfanew;
}

void ss_imp_ImageNtHeader(void)
{
    static const char api[] = "ImageNtHeader";
    const uint64_t base = R[1];
    uint64_t len = 0;
    uint32_t lfanew;

    if (base != SS_EXE_HANDLE) {
        if (!ss_vmap_view_at_base(base, &len))
            ss_stop(api, "Base is neither the lifted image (0x400000) nor the base of a mapped view; the page does not say which Base fails, so no NULL is invented");
        nt_header_in_view(base, len);
        return;
    }
    if ((uint16_t)ss_ld(base, 2) != 0x5a4d) ss_stop(api, "no MZ signature at the lifted image's base");
    lfanew = (uint32_t)ss_ld(base + 0x3c, 4);
    if (lfanew < IMG_LFANEW_MIN || lfanew > IMG_LFANEW_MAX) ss_stop(api, "e_lfanew of the lifted image is out of range");
    if ((uint32_t)ss_ld(base + lfanew, 4) != 0x4550) ss_stop(api, "no PE signature at e_lfanew of the lifted image");
    R[0] = base + lfanew;
}
