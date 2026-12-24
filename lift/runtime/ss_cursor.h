/* The virtual standard cursor: user32!LoadCursorW(NULL, IDC_*) (docs/decisions/0059-virtual-cursors.md; the pages read and
 * the source of every number are listed there and in docs/investigations/loadcursor-caller.md). Same convention as
 * ss_imports.h: arguments in R[1] (rcx), R[2] (rdx); the Win32 return value in R[0]; the guest return address stays on the
 * stack for the caller's ret. Stateless: a handle is a pure function of the IDC_ identifier, so there is no thread rule.
 *
 * Nothing is read from the host: no cursor, no theme, no mouse settings, no display, no module resource. The handle value is a
 * value of this lift environment (no page gives one), fixed, so that a run does not depend on the machine it runs on.
 *
 * Answered: hInstance NULL and lpCursorName one of the fourteen standard identifiers (ss_cursor_image_handle_of). Every other argument (a
 * non-NULL hInstance, a string name, another identifier) stops the run through ss_stop (ss_env.h): "fle: LoadCursorW: <why>" and
 * abort(). A value is never made up for it. */
#ifndef SS_CURSOR_H
#define SS_CURSOR_H

#include <stdint.h>

/* Learn "About Cursors": IDC_ARROW is MAKEINTRESOURCE(32512) (OFFICIAL). It is one of the fourteen identifiers answered (ss_cursor_image_handle_of). */
#define SS_CURSOR_IDC_ARROW 32512

/* Handles of the virtual standard cursors (decision 0059, a PROVISIONAL choice): SS_CURSOR_HANDLE_BASE + 4 * (idc - 32512 + 1),
 * so a given IDC_ identifier has the same handle on every call and the handle does not depend on the order of the calls. The
 * pages give no value for a cursor handle. Learn "About Cursors" says that HCURSOR and HICON refer to the same underlying
 * object type, and Learn "Interprocess communication" (64-bit Windows programming) says that only the lower 32 bits of a
 * handle are significant for the handle kinds it lists (windows, GDI pens and brushes; cursors are not listed), so the
 * values stay below 0x80000000 (truncation and sign extension give the same 64-bit value). The region lies directly after the
 * one of the virtual GDI objects (ss_gdi.h: 0x7FBA0000 + 1 MiB) and does not overlap it, nor the one of the virtual screen
 * DCs (ss_gdc.h: 0x7FA90000 + 1 MiB). */
#define SS_CURSOR_HANDLE_BASE UINT64_C(0x7FCA0000)
#define SS_CURSOR_REGION_SIZE UINT64_C(0x00100000)

/* The other thirteen standard cursors that the guest loads through user32!LoadCursorW(NULL, IDC_*) or user32!LoadImageW(NULL, IDC_*, IMAGE_CURSOR,
 * 32, 32, LR_SHARED) (decision 0061; ss_loadimage.c). Learn "About Cursors" (OFFICIAL) gives the numbers. IDC_HAND is loaded with LoadCursorW by
 * the HeartCore.core_64 of kHs Filter (Issue #3077), so both functions answer the same fourteen identifiers (ss_cursor_image_handle_of). */
#define SS_CURSOR_IDC_IBEAM       32513
#define SS_CURSOR_IDC_WAIT        32514
#define SS_CURSOR_IDC_CROSS       32515
#define SS_CURSOR_IDC_UPARROW     32516
#define SS_CURSOR_IDC_SIZENWSE    32642
#define SS_CURSOR_IDC_SIZENESW    32643
#define SS_CURSOR_IDC_SIZEWE      32644
#define SS_CURSOR_IDC_SIZENS      32645
#define SS_CURSOR_IDC_SIZEALL     32646
#define SS_CURSOR_IDC_NO          32648
#define SS_CURSOR_IDC_HAND        32649
#define SS_CURSOR_IDC_APPSTARTING 32650
#define SS_CURSOR_IDC_HELP        32651

/* user32!LoadCursorW: HCURSOR f(HINSTANCE hInstance, LPCWSTR lpCursorName). rcx, rdx. */
void ss_imp_LoadCursorW(void);

/* Decision 0260 (PROVISIONAL), #1392: the picture of a cursor, for the page (which shows it with CSS cursor: url(...), app/src/ui/cursor.ts). Two sources: a resource of a module
 * (ss_res.c ss_cursor_picture: the RT_CURSOR of the name or ordinal that LoadCursorW loaded) and the bitmaps of a cursor made by CreateIconIndirect (ss_gdi.c ss_gdi_cursor_picture).
 * rgba is the picture (width * height * 4 bytes, the top row first, R G B A; transparent pixels are 0 0 0 0). The rule (Learn, CreateIconIndirect: the colour bitmap is the picture): when the colour
 * bitmap is 32 bits and one alpha byte (the 4th byte of a pixel) is not 0, the alpha is used and the AND mask is ignored (alpha 1); else AND 0 is the XOR colour, opaque; AND 1 and XOR 0 is
 * transparent; AND 1 and XOR not 0 is opaque black (the screen is inverted there: no CSS form; invert). The counts: invert, transparent (AND 1 and XOR 0, or alpha 0), opaque (AND 0, or alpha 255). */
#define SS_CURSOR_PIC_MAX 256u         /* the largest picture: a cursor is at most 256 pixels square here */

typedef struct {
    uint32_t width, height;             /* the pixels */
    uint32_t hot_x, hot_y;              /* the hot spot */
    uint32_t cursor_id;                 /* a resource: the id of the RT_CURSOR the group names; 0 for a made cursor */
    uint32_t named;                     /* 1: a resource loaded by name (name holds it); 0: a resource loaded by ordinal (ordinal holds it); 2: made by CreateIconIndirect (no resource) */
    uint32_t ordinal;                   /* 0: the ordinal 32762..32767; with named 1: the position of the name among the named groups of the directory */
    uint32_t invert, alpha, transparent, opaque;   /* alpha: 1 when the picture is drawn with the alpha bytes (see above), else 0 */
    char name[64];                      /* a resource loaded by name: the group's name (ASCII; any other character is '?') */
    const uint8_t *rgba;                /* width * height * 4 bytes, top row first */
    const uint8_t *raw;                 /* a made cursor: width * height * 6 bytes, per pixel a (the AND bit), nz (the XOR value is not 0), r, g, b (the XOR colour), al (the alpha byte, 0 unless 32 bits); else NULL */
} ss_cursor_pic;

/* user32!GetClipCursor (decision 0098, PROVISIONAL): BOOL f(LPRECT lpRect). rcx. This environment never confines the cursor (ClipCursor is not
 * answered and the guest does not import it), so the RECT receives "the dimensions of the screen" (Learn): the virtual display of decision 0053
 * with the origin of decision 0057, the same four numbers as the monitor rectangle of decision 0065 (ss_monitor.h). Returns 1. A NULL lpRect
 * stops by name (the page defines no failure for it). */
void ss_imp_GetClipCursor(void);

/* Inspection (for tests and tools; pure, none of them moves any state). The handle of IDC_ARROW (0 for any other identifier;
 * the other standard identifiers are in ss_cursor_image_handle_of), and the identifier of a handle that LoadCursorW answers
 * (ss_cursor_image_idc_of; 0 when h is not such a handle). */
uint64_t ss_cursor_handle_of(uint32_t idc);
uint32_t ss_cursor_idc_of(uint64_t h);

/* Decision 0113 wall 8 (pure): 1 when h is a shared cursor of the virtual cursor tables: one of the standard cursors (ss_cursor_image_idc_of: LoadCursorW, LoadImageW with a
 * NULL hInst), or a handle of the form LoadImageW(hInst, id, IMAGE_CURSOR, 32, 32, LR_SHARED) answers for a module's RT_GROUP_CURSOR id: 0x7FDA0000 + 0x1000 * k +
 * 4 * (id - 32762 + 1) with k = 0 (the lifted DLL) or 1..8 (a real module) and id in 32762 ..= 32767 (the constants of the header of the module that makes them). LoadImageW is
 * stateless (a handle is a function of the arguments), so this says "has the form", not "was issued". Else 0. */
int ss_cursor_is_shared_handle(uint64_t h);

/* The same for the fourteen identifiers that LoadCursorW(NULL, ...) and LoadImageW(NULL, ...) answer (IDC_ARROW and the thirteen above; 0 for
 * any other identifier). The handle of an identifier is the one formula of ss_cursor_handle_of, so IDC_ARROW has the same handle in LoadCursorW
 * and in LoadImageW (decision 0061). */
uint64_t ss_cursor_image_handle_of(uint32_t idc);
uint32_t ss_cursor_image_idc_of(uint64_t h);

#endif
