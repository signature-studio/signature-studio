/* imagehlp!ImageNtHeader (docs/decisions/0029-apis-a6-a12.md). It reads the PE headers that the guest points
 * at: the lifted image (0x400000) or the base of a live file view made by MapViewOfFile (ss_vmap.c), and reads
 * nothing beyond the view. A view whose header fails the check answers NULL; any other Base stops. Nothing is read
 * from the host. As in ss_imports.h, the stub sets the Win32 return value in R[0] and leaves the guest return
 * address on the stack for the caller's ret. */
#ifndef SS_IMAGEHLP_H
#define SS_IMAGEHLP_H

#include <stdint.h>

/* imagehlp!ImageNtHeader: PIMAGE_NT_HEADERS ImageNtHeader(PVOID Base). rcx = Base. */
void ss_imp_ImageNtHeader(void);

#endif
