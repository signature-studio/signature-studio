/* The virtual LoadImageW and LoadImageA: user32!LoadImageW(hInst, name, type, cx, cy, fuLoad) for the forms the guest uses
 * (docs/decisions/0061-virtual-load-image.md; the pages read and the source of every number are listed there and in
 * docs/investigations/loadimage-caller.md). LoadImageA answers an integer identifier as LoadImageW does and a name string with NULL
 * and ERROR_CALL_NOT_IMPLEMENTED (ss_loadimage.c). Same convention as ss_imports.h: arguments in R[1] (rcx), R[2] (rdx), R[8] (r8),
 * R[9] (r9), the fifth and sixth at [rsp+0x28] and [rsp+0x30] (ss_arg, ss_env.h); the Win32 return value in R[0]; the guest
 * return address stays on the stack for the caller's ret. Stateless: a handle is a pure function of the arguments.
 *
 * Nothing is read from the host: no cursor, no theme, no mouse setting, no display. The only data read is the guest's own PE
 * resource directory, to check that an RT_GROUP_CURSOR exists (ss_res.h). No cursor image or hot spot is read.
 *
 * Answered:
 *  (a) hInst NULL, IMAGE_CURSOR 32x32, name MAKEINTRESOURCE(one of the 18 standard IDC_ identifiers): the handle of that cursor in
 *      ss_cursor.h (the same one LoadCursorW(NULL, IDC_ARROW) gives for IDC_ARROW);
 *  (a') hInst NULL, IMAGE_ICON 0 or 32, name MAKEINTRESOURCE(one of the 7 standard IDI_ identifiers): the handle of that icon (ss_cursor.h);
 *  (b) hInst the lifted DLL (0x400000), name MAKEINTRESOURCE(32762..32767) (RT_GROUP_CURSOR ids of the DLL): a handle in the
 *      region below.
 * An identifier of (a) or (a') that is not one of those names returns NULL and ERROR_RESOURCE_TYPE_NOT_FOUND (no stop). Every other
 * argument stops the run through ss_stop (ss_env.h): "fle: LoadImageW: <why>" and abort(). A value is never made up. */
#ifndef SS_LOADIMAGE_H
#define SS_LOADIMAGE_H

#include <stdint.h>

/* Learn "LoadImageW" (OFFICIAL): the type values, and LR_SHARED = 0x00008000. */
#define SS_IMAGE_BITMAP 0
#define SS_IMAGE_ICON   1
#define SS_IMAGE_CURSOR 2
#define SS_LR_SHARED    0x00008000u

/* The only size the guest asks for (the guest's immediates cx = cy = 0x20); any other size stops. */
#define SS_LI_SIZE 32

/* The RT_GROUP_CURSOR ids of the DLL that the guest loads through LoadImageW with hInst = the DLL: 32762 ..= 32767 (read from
 * the DLL's resource directory; decision 0061). The DLL also has 32761 (not loaded by the guest: stops) and no 32649. */
#define SS_LI_MODULE_FIRST 32762
#define SS_LI_MODULE_LAST  32767

/* The one id the guest loads with hInst = the DLL that the DLL does not have (IDC_HAND, 32649; the guest's esi = -21 call):
 * when the DLL's RT_GROUP_CURSOR directory has no such id, LoadImageW returns NULL and leaves the last error alone (decision 0062,
 * PROVISIONAL: Learn names NULL as the failure value and no GetLastError value). Any other id the DLL lacks still stops. */
#define SS_LI_MODULE_MISSING 32649

/* Handles of the cursors loaded from the DLL (decision 0061, a PROVISIONAL choice; no page gives a value):
 * SS_LI_MODULE_HANDLE_BASE + 4 * (id - SS_LI_MODULE_FIRST + 1). The region lies directly after the one of the standard cursors
 * (ss_cursor.h: 0x7FCA0000 + 1 MiB = up to 0x7FDA0000), below 0x80000000 for the same reason as there, and does not overlap the one of the virtual
 * GDI objects (ss_gdi.h: 0x7FBA0000), nor the one of the virtual screen DCs (ss_gdc.h: 0x7FA90000). The region is 0x210000 (Issue #1573: 2 MiB
 * + 64 KiB), up to 0x7FFB0000, where the monitor's region starts (ss_monitor.h). */
#define SS_LI_MODULE_HANDLE_BASE UINT64_C(0x7FDA0000)
#define SS_LI_REGION_SIZE        UINT64_C(0x00210000)

/* Decision 0104 (PROVISIONAL, a token like the ones above): the cursors loaded from a real module (ss_realmod.h; hInst = its base) have
 * the handle SS_LI_MODULE_HANDLE_BASE + SS_LI_REALMOD_STRIDE * (index + 1) + 4 * (id - SS_LI_MODULE_FIRST + 1), index = the position of the
 * module in ss_realmod_table (at most 1023 modules: table_check of ss_realmod.c stops at the 1024th, RM_MAX of ss_realmod.c being 1024; the largest handle is base + 0x1FFFFC (index 1022, named slot 0x1FF), below SS_HOOK_HANDLE_BASE 0x7FFA0000 of ss_win.c; Issue #3052 halved the stride from 0x1000 for that), so that two modules' cursors with the same id are two handles. Inside the region.
 * Overlap: index 1023 would give k = 1024, so its handles start at 0x7FFA0000 = SS_HOOK_HANDLE_BASE, and the hook handles of the first installs would fall in them (the same happened at index 511 with the former 512 modules). The build keeps the modules at 1023 or fewer (plugins.rs, the_images_of_the_folders_and_the_builtin_rows_get_their_bases_without_overlap). */
#define SS_LI_REALMOD_STRIDE     UINT64_C(0x00000800)

/* Decision 0125 (PROVISIONAL, S-loadcursor-handle): the cursors that user32!LoadCursorW(hInstance, L"name") loads from the NAMED RT_GROUP_CURSOR entries of a module take the slots
 * SS_LI_NAMED_FIRST + p (p = the position of the name in the directory, below SS_LI_NAMED_MAX) of the same 4-byte slots as above: base + SS_LI_REALMOD_STRIDE * k + 4 * (SS_LI_NAMED_FIRST + p).
 * The ordinal cursors use the slots 1..6, so the two do not meet. Inside the 1 MiB region (the largest is base + 0x8000 + 4 * 0x1FF). */
#define SS_LI_NAMED_FIRST        0x100u
#define SS_LI_NAMED_MAX          0x100u

/* user32!LoadImageW: HANDLE f(HINSTANCE hInst rcx, LPCWSTR name rdx, UINT type r8, int cx r9, int cy [rsp+0x28], UINT fuLoad
 * [rsp+0x30]). */
void ss_imp_LoadImageW(void);
/* user32!LoadImageA: the same arguments; an integer resource is LoadImageW's, a name string fails (ERROR_CALL_NOT_IMPLEMENTED). */
void ss_imp_LoadImageA(void);

/* Inspection (for tests and tools; pure). The handle that LoadImageW answers for a DLL cursor id (0 when that id is not
 * answered), and the id of a handle of that region that LoadImageW answers (0 when h is not such a handle). */
uint64_t ss_loadimage_module_handle_of(uint32_t id);
uint32_t ss_loadimage_module_id_of(uint64_t h);

#endif
