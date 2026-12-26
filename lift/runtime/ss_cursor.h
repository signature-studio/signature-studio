/* The virtual standard cursor: user32!LoadCursorW(NULL, IDC_*) (docs/decisions/0059-virtual-cursors.md; the pages read and
 * the source of every number are listed there and in docs/investigations/loadcursor-caller.md). Same convention as
 * ss_imports.h: arguments in R[1] (rcx), R[2] (rdx); the Win32 return value in R[0]; the guest return address stays on the
 * stack for the caller's ret. Stateless: a handle is a pure function of the IDC_ identifier, so there is no thread rule.
 *
 * Nothing is read from the host: no cursor, no theme, no mouse settings, no display, no module resource. The handle value is a
 * value of this lift environment (no page gives one), fixed, so that a run does not depend on the machine it runs on.
 *
 * Answered: hInstance NULL and lpCursorName one of the eighteen standard identifiers (ss_cursor_image_handle_of). An identifier that is not one
 * of them returns NULL and sets ERROR_RESOURCE_TYPE_NOT_FOUND (no stop). Every other argument (a non-NULL hInstance, a string name) stops the
 * run through ss_stop (ss_env.h): "fle: LoadCursorW: <why>" and abort(). A value is never made up for it. */
#ifndef SS_CURSOR_H
#define SS_CURSOR_H

#include <stdint.h>

/* Learn "About Cursors": IDC_ARROW is MAKEINTRESOURCE(32512) (OFFICIAL). It is one of the eighteen identifiers answered (ss_cursor_image_handle_of). */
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

/* The standard icons (LoadImageW(NULL, IDI_*, IMAGE_ICON, 0 or 32, 0 or 32, LR_SHARED); ss_loadimage.c) take the handles of the same region at a
 * fixed offset of 4 KiB: SS_ICON_HANDLE_BASE + 4 * (idi - 32512 + 1). The largest cursor handle is SS_CURSOR_HANDLE_BASE + 4 * 161, so the two sets
 * do not meet. HCURSOR and HICON are one object type (above), so an icon of this region is a shared handle too (ss_cursor_is_shared_handle). */
#define SS_ICON_HANDLE_BASE (SS_CURSOR_HANDLE_BASE + UINT64_C(0x1000))

/* The standard cursors other than IDC_ARROW that the guest loads through user32!LoadCursorW(NULL, IDC_*) or user32!LoadImageW(NULL, IDC_*, IMAGE_CURSOR,
 * 32, 32, LR_SHARED) (decision 0061; ss_loadimage.c). The numbers of the sixteen identifiers that Learn "About Cursors" lists as defined in
 * WinUser.h (OFFICIAL; the page read in Issue #3388, updated 2026-09-21, includes IDC_PIN 32671 and IDC_PERSON 32672). IDC_HAND is loaded with
 * LoadCursorW by the HeartCore.core_64 of kHs Filter (Issue #3077). IDC_SIZE (32640) and IDC_ICON (32641) are not on that page; Wine's winuser.h
 * has the same values, and the Windows SDK header was not read in this lift. IDC_PEN (32631) is listed on the page as an additional cursor with no
 * identifier in WinUser.h, so it is not answered. All eighteen identifiers are answered (ss_cursor_image_handle_of). */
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
#define SS_CURSOR_IDC_SIZE        32640
#define SS_CURSOR_IDC_ICON        32641
#define SS_CURSOR_IDC_PIN         32671
#define SS_CURSOR_IDC_PERSON      32672

/* The standard icons (IDI_*). Learn "LoadImageW" gives LR_SHARED and the rule that a system icon needs it; the numbers are the SDK header's
 * (mingw-w64 winuser.h: IDI_SHIELD only for WINVER >= 0x0600). IDI_WARNING, IDI_ERROR and IDI_INFORMATION are the numbers of IDI_EXCLAMATION,
 * IDI_HAND and IDI_ASTERISK, so they have no entry of their own. */
#define SS_ICON_IDI_APPLICATION 32512
#define SS_ICON_IDI_HAND        32513
#define SS_ICON_IDI_QUESTION    32514
#define SS_ICON_IDI_EXCLAMATION 32515
#define SS_ICON_IDI_ASTERISK    32516
#define SS_ICON_IDI_WINLOGO     32517
#define SS_ICON_IDI_SHIELD      32518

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

/* Decision 0113 wall 8 (pure): 1 when h is a shared cursor or icon of the virtual tables: one of the standard cursors (ss_cursor_image_idc_of: LoadCursorW, LoadImageW with a
 * NULL hInst), one of the standard icons (ss_cursor_icon_idi_of), or a handle of the form LoadImageW(hInst, id, IMAGE_CURSOR, 32, 32, LR_SHARED) answers for a module's RT_GROUP_CURSOR id: 0x7FDA0000 + 0x800 * k +
 * 4 * (id - 32762 + 1) with k = 0 (the lifted DLL) or 1..1023 (a real module, ss_realmod.c) and id in 32762 ..= 32767 (the constants of the header of the module that makes them). LoadImageW is
 * stateless (a handle is a function of the arguments), so this says "has the form", not "was issued". Else 0. */
int ss_cursor_is_shared_handle(uint64_t h);

/* The same for the eighteen identifiers that LoadCursorW(NULL, ...) and LoadImageW(NULL, ...) answer (IDC_ARROW and the seventeen above; 0 for
 * any other identifier). The handle of an identifier is the one formula of ss_cursor_handle_of, so IDC_ARROW has the same handle in LoadCursorW
 * and in LoadImageW (decision 0061). */
uint64_t ss_cursor_image_handle_of(uint32_t idc);
uint32_t ss_cursor_image_idc_of(uint64_t h);

/* The same for the seven standard icons that LoadImageW(NULL, IDI_*, IMAGE_ICON, ..., LR_SHARED) answers (0 for any other identifier). */
uint64_t ss_cursor_icon_handle_of(uint32_t idi);
uint32_t ss_cursor_icon_idi_of(uint64_t h);

#endif
