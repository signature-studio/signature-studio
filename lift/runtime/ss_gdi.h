/* The virtual GDI object table: gdi32!CreatePalette, gdi32!DeleteObject, gdi32!GetStockObject and user32!LoadIconW
 * (docs/decisions/0054-virtual-gdi-objects.md; the pages read and the sources of every number are listed there and in
 * docs/investigations/gdi-objects-caller.md). Same convention as ss_imports.h: arguments in R[1] (rcx), R[2] (rdx); the Win32
 * return value in R[0]; the guest return address stays on the stack for the caller's ret. Single guest thread only (the same
 * rule as ss_gdc.h).
 *
 * A handle is a slot of one table of objects: {never issued, live, deleted} and a kind and contents. Nothing is read from the
 * host. The handle values are values of this lift environment (no page gives one), fixed, so that a run does not depend on the
 * machine it runs on.
 *
 * Only what the guest's initialization unit calls is answered: a palette of 16 entries, the stock objects 5, 7 and 13, the icon
 * IDI_APPLICATION. Every other argument, object kind or calling form stops the run through ss_stop (ss_env.h):
 * "fle: <api>: <why>" and abort(). A value is never made up for them. */
#ifndef SS_GDI_H
#define SS_GDI_H

#include <stdint.h>

#include "ss_raster.h"
#include "ss_cursor.h"
#include "ss_visrgn.h"

/* Handles of the virtual GDI objects (decision 0054): SS_GDI_HANDLE_BASE + 4 * (slot + 1). The pages give no value for a GDI
 * handle. The Learn page "Interprocess communication" (64-bit Windows programming) says that only the lower 32 bits of a handle
 * to a GDI object are significant, so the values stay below 0x80000000 (truncation and sign extension give the same 64-bit
 * value). The region lies after the one of the virtual screen DCs (ss_gdc.h: 0x7FA90000 + 1 MiB) and does not overlap it. */
#define SS_GDI_HANDLE_BASE UINT64_C(0x7FBA0000)
#define SS_GDI_REGION_SIZE UINT64_C(0x00100000)

/* Slots 0..SS_GDI_STOCK_SLOTS-1: the stock objects, slot = the GetStockObject index, so a stock object has the same handle on
 * every call (choice: the page says "retrieves a handle to one of the stock ..." and does not say that two calls return the same
 * value). Slot SS_GDI_ICON_SLOT: the icon of LoadIconW(NULL, IDI_APPLICATION), one value for every call (the LoadIconW page:
 * "LoadIcon loads the icon resource only if it has not been loaded; otherwise, it retrieves a handle to the existing resource").
 * Created palettes take the slots from SS_GDI_FIRST_CREATED_SLOT up and are never reused. */
#define SS_GDI_STOCK_SLOTS         32
#define SS_GDI_ICON_SLOT           32
#define SS_GDI_FIRST_CREATED_SLOT  33

/* GetStockObject indexes that the guest uses (call sites 0x5d26ba, 0x5d26cb, 0x5d26dc). The Learn page lists names only; the
 * numbers are from the Windows SDK header copy of mingw-w64 (wingdi.h): UNOFFICIAL (decision 0054). Every other index stops. */
#define SS_GDI_STOCK_NULL_BRUSH   5
#define SS_GDI_STOCK_BLACK_PEN    7
#define SS_GDI_STOCK_SYSTEM_FONT  13

/* The icon: LoadIconW(NULL, IDI_APPLICATION). Learn "About Icons": IDI_APPLICATION is MAKEINTRESOURCE(32512). */
#define SS_GDI_IDI_APPLICATION 32512

/* Decision 0069 (provisional): LoadIconW(NULL, L"MAINICON") returns NULL. The name is read as UTF-16 through ss_ld, at most this
 * many units (the string has to end with a NUL inside them, otherwise the run stops). */
#define SS_GDI_ICON_NAME_MAX_UNITS 16

/* The only LOGPALETTE that is accepted: the guest's (16 entries, palVersion 0x300). The Learn page gives the structure and no
 * value for palVersion ("The version number of the system"); 0x300 is what the guest passes. */
#define SS_GDI_PALETTE_VERSION 0x300
#define SS_GDI_PALETTE_ENTRIES 16

/* Object kinds (for tests and tools). */
#define SS_GDI_KIND_NONE        0   /* not a live object of this table */
#define SS_GDI_KIND_PALETTE     1
#define SS_GDI_KIND_STOCK_BRUSH 2
#define SS_GDI_KIND_STOCK_PEN   3
#define SS_GDI_KIND_STOCK_FONT  4
#define SS_GDI_KIND_ICON        5
#define SS_GDI_KIND_FONT        6   /* decision 0066: a logical font made by CreateFontIndirectW */
#define SS_GDI_KIND_BITMAP      7   /* decision 0106: a device-dependent bitmap made by CreateBitmap (size and format only, no pixels) */
#define SS_GDI_KIND_DC          8   /* decision 0108: a memory DC made by CreateCompatibleDC */
#define SS_GDI_KIND_BRUSH       9   /* decision 0108: a logical brush made by CreateBrushIndirect (solid or hollow) */
#define SS_GDI_KIND_DEFAULT    10   /* decision 0108: one of the four default objects (brush, pen, font, palette) every memory DC starts with */
#define SS_GDI_KIND_ICONCUR    11   /* decision 0108: an icon or a cursor made by CreateIconIndirect */

/* Decision 0066: gdi32!CreateFontIndirectW adds the kind "font" to this table. A created font takes the next free created slot
 * like a palette (the same handle region, the same formula, no new region). sizeof(LOGFONTW) = 5 x 4 + 8 x 1 + 32 x 2 = 92 (the
 * Learn LOGFONTW page: LONG x 5, BYTE x 8, WCHAR lfFaceName[LF_FACESIZE = 32]); the table keeps a copy of the 92 bytes. */
#define SS_GDI_LOGFONTW_SIZE 92

/* gdi32!CreatePalette: HPALETTE f(const LOGPALETTE *plpal). rcx.
 * gdi32!DeleteObject: BOOL f(HGDIOBJ ho). rcx.
 * gdi32!GetStockObject: HGDIOBJ f(int i). ecx.
 * user32!LoadIconW: HICON f(HINSTANCE hInstance, LPCWSTR lpIconName). rcx, rdx.
 * gdi32!CreateFontIndirectW: HFONT f(const LOGFONTW *lplf). rcx.
 * gdi32!GetObjectW: int f(HANDLE h, int c, LPVOID pv). rcx, edx, r8 (decision 0068): answers a live created font, and the stock SYSTEM_FONT
 * (decision 0236: its system LOGFONTW, at 96 DPI), with c == sizeof(LOGFONTW) = 0x5c and a non-NULL pv (the copy of the 92 bytes is stored, 92 is
 * returned); every other form stops. */
void ss_imp_CreatePalette(void);
void ss_imp_DeleteObject(void);
void ss_imp_GetStockObject(void);
void ss_imp_LoadIconW(void);
void ss_imp_CreateFontIndirectW(void);
void ss_imp_GetObjectW(void);

/* gdi32!CreateBitmap (decision 0106, PROVISIONAL): HBITMAP f(int nWidth ecx, int nHeight edx, UINT nPlanes r8d, UINT nBitCount r9d, const VOID *lpBits
 * [stack 5th]). The guest's form only (ILTools' bitmap-to-cursor function f_625ee30 makes the 1-bit mask of a cursor): nWidth and nHeight not negative
 * (zero gives the 1-by-1 monochrome bitmap the page names), nPlanes 1, nBitCount 1, lpBits NULL ("If this parameter is NULL, then the contents of the new bitmap are undefined": the table keeps the size and
 * the format and no pixels, so nothing can read them). The handle is a new slot of this table like a palette's. Every other form stops by name. A
 * bitmap is deleted by DeleteObject (no DC exists, so it is never "currently selected into a DC"). */
void ss_imp_CreateBitmap(void);

/* Inspection: the number of live bitmaps, and the width, height, planes and bit count of a live bitmap (1 and four values written to out; 0 otherwise). */
uint64_t ss_gdi_bitmap_live_count(void);
int ss_gdi_bitmap_info(uint64_t h, uint32_t out[4]);

/* gdi32!EnumFontFamiliesExW (decision 0098, PROVISIONAL): int f(HDC hdc rcx, LPLOGFONTW lpLogfont rdx, FONTENUMPROCW lpProc r8, LPARAM lParam r9, DWORD
 * dwFlags [stack]). The virtual fonts of this environment are one family, the system font of decision 0066 (face SS_SPI_FONT_FACE), so a
 * call that asks for all families (lfCharSet DEFAULT_CHARSET, empty lfFaceName) or for that family by name calls lpProc once, through
 * ss_call_guest (decision 0064), as int f(const ENUMLOGFONTEXW *rcx, const NEWTEXTMETRICEXW *rdx, DWORD FontType r8, LPARAM r9), and returns the
 * value the callback returned. Both structures are written on the guest stack for the duration of the call; the members that are not decided are 0.
 * Every other form stops by name. The numbers SS_GDI_ENUMLOGFONTEXW_SIZE and the member offsets are computed from the member types of the Learn
 * pages (LOGFONTW 92, WCHAR[64] + WCHAR[32] + WCHAR[32] = 128 + 64 + 64: 348; NEWTEXTMETRICW 76 + FONTSIGNATURE 24 = 100); TRUETYPE_FONTTYPE 4 is the
 * value of the Windows SDK header (mingw-w64 wingdi.h; the Learn page names it). */
#define SS_GDI_ENUMLOGFONTEXW_SIZE  348
#define SS_GDI_NEWTEXTMETRICEXW_SIZE 100
#define SS_GDI_ELF_FULLNAME         92      /* after the LOGFONTW (92 bytes) */
#define SS_GDI_ELF_STYLE            220
#define SS_GDI_ELF_SCRIPT           284
#define SS_GDI_LF_WEIGHT            16
#define SS_GDI_LF_CHARSET           23
#define SS_GDI_LF_PITCHANDFAMILY    27
#define SS_GDI_LF_FACENAME          28
#define SS_GDI_LF_FACESIZE          32
#define SS_GDI_DEFAULT_CHARSET      1
#define SS_GDI_TRUETYPE_FONTTYPE    4
void ss_imp_EnumFontFamiliesExW(void);
/* gdi32!AddFontResourceExW: int f(LPCWSTR name rcx, DWORD fl edx, PVOID pdv r8). gdi32!RemoveFontResourceExW: BOOL f(LPCWSTR name rcx, DWORD fl edx, PVOID pdv r8). See ss_gdi.c. */
void ss_imp_AddFontResourceExW(void);
void ss_imp_RemoveFontResourceExW(void);

/* Inspection of fonts (for tests and tools; no state moves): the number of live created fonts, and the copy of the LOGFONTW of a
 * live created font (1 and 92 bytes written to out; 0 and nothing written for any other handle, a stock font included). */
uint64_t ss_gdi_font_live_count(void);
int ss_gdi_font_logfont(uint64_t h, uint8_t out[SS_GDI_LOGFONTW_SIZE]);
/* Decision 0129: the handle of the font that is selected into the DC `hdc` (a window or screen DC, or a memory DC); 0 for any other value. For the record of the first text-drawing call (stop condition (d\')). */
uint64_t ss_gdi_dc_font(uint64_t hdc);
/* Issue #2914: gdi32!GetGlyphIndicesW of the font of hdc (ss_gdi.c): writes c 16-bit glyph indexes at pgi and returns c; a unit the font does not map stops the run unless fl has GGI_MARK_NONEXISTING_GLYPHS (1). */
uint64_t ss_gdi_glyph_indices(uint64_t hdc, uint64_t s, uint64_t c, uint64_t pgi, uint64_t fl);

/* Inspection (for tests and tools; none of them moves any state). The kind of a live object (SS_GDI_KIND_NONE otherwise), the
 * number of live objects, the number of live created palettes, the number of entries of a live palette (0 otherwise) and its
 * entry i as the 32-bit little-endian value peRed | peGreen << 8 | peBlue << 16 | peFlags << 24 (0 when out of range). */
int ss_gdi_kind(uint64_t h);

/* Decision 0260 (PROVISIONAL), #1392: the picture of a cursor made by CreateIconIndirect (fIcon FALSE), read from the bitmaps it copied when it was made (ss_gdi.c, CreateIconIndirect). 1 with *out (out->raw
 * holds the pixels, out->rgba is valid until the next call) for a live made cursor whose bitmaps have a form that is read; 0 with *why for any other handle (a resource cursor, an icon, a deleted handle) or a form that is not read. */
int ss_gdi_cursor_picture(uint64_t h, ss_cursor_pic *out, const char **why);
uint64_t ss_gdi_live_count(void);
uint64_t ss_gdi_palette_live_count(void);
uint32_t ss_gdi_palette_count(uint64_t h);
uint32_t ss_gdi_palette_entry(uint64_t h, uint32_t i);

/* ---- Decision 0108 (PROVISIONAL): memory DCs, DIB sections, brushes, selection (docs/decisions/0108-gdi-memory-dc.md) ----
 * ILTools' DllMain reaches gdi32!CreateCompatibleDC through the VCL bitmap canvas (TBitmapCanvas.CreateHandle). The model: a memory DC is a
 * slot of this table with the handles of what is selected into it, a text and a background colour, and a 1-by-1 monochrome placeholder
 * bitmap; a bitmap is a device-dependent bitmap (size and format, no pixels: decision 0106) or a DIB section (a zero-filled block of
 * pixels that the guest gets a pointer to); a brush is solid or hollow. Nothing here reads or writes a pixel: BitBlt, PatBlt, FillRect,
 * GetDIBits and RealizePalette stop by name. Same convention as above: arguments in R[1] (rcx), R[2] (rdx), R[8] (r8), R[9] (r9), the fifth
 * and later through ss_arg (ss_env.h); the Win32 return value in R[0]; the last error is left alone. Single guest thread only. */

/* Bitmap formats (gdi_obj.fmt of a SS_GDI_KIND_BITMAP): the CreateBitmap form is monochrome; a bitmap compatible with the virtual display
 * (ss_gdc.h: BITSPIXEL 32, PLANES 1) is colour; a DIB section is made by CreateDIBSection. */
#define SS_GDI_BMP_MONO  0
#define SS_GDI_BMP_COLOR 1
#define SS_GDI_BMP_DIB   2

/* The four default objects of a memory DC (ss_gdi_default_object). The pages do not say which objects a new DC starts with (choice). */
#define SS_GDI_DEFAULT_BRUSH   0
#define SS_GDI_DEFAULT_PEN     1
#define SS_GDI_DEFAULT_FONT    2
#define SS_GDI_DEFAULT_PALETTE 3

/* Colours a memory DC starts with (choice: no Learn page gives the initial text or background colour; these are white background and black
 * text, the values of every Windows DC as far as is known, UNVERIFIED), and the one system colour that is answered. COLOR_WINDOWTEXT is 8
 * (Learn GetSysColor lists the name and the number; no value). The value 0 (black) is a choice without a source (decision 0108). */
#define SS_GDI_DC_TEXT_COLOR           0x00000000u
#define SS_GDI_DC_BK_COLOR             0x00FFFFFFu
#define SS_GDI_COLOR_WINDOWTEXT        8
#define SS_GDI_COLOR_WINDOWTEXT_RGB    0x00000000u
/* Decision 0123: GetSysColor answers the indices 0..30 (SS_GDI_SYS_COLOR_COUNT entries); every value is a choice without a source (ss_gdi.c). */
#define SS_GDI_SYS_COLOR_COUNT         31

/* Structures (sizes from the member types on the Learn pages, x64): BITMAP = LONG x 4 + WORD x 2 + (4 padding) + LPVOID = 32; DIBSECTION =
 * BITMAP 32 + BITMAPINFOHEADER 40 + DWORD x 3 + (4) + HANDLE + DWORD + (4) = 104; BITMAPINFOHEADER = 40; LOGBRUSH = UINT + COLORREF +
 * ULONG_PTR = 16; ICONINFO = BOOL + DWORD x 2 + (4) + HBITMAP x 2 = 32. */
#define SS_GDI_BITMAP_SIZE      32
#define SS_GDI_DIBSECTION_SIZE  104
#define SS_GDI_BMIH_SIZE        40
#define SS_GDI_LOGBRUSH_SIZE    16
#define SS_GDI_ICONINFO_SIZE    32
#define SS_GDI_BI_RGB           0
#define SS_GDI_BI_BITFIELDS     3
#define SS_GDI_DIB_RGB_COLORS   0
#define SS_GDI_DIB_PAL_COLORS   1
#define SS_GDI_BS_SOLID         0
#define SS_GDI_BS_HOLLOW        1
#define SS_GDI_BS_NULL          1
#define SS_GDI_BS_PATTERN       3   /* wingdi.h (UNOFFICIAL here: LOGBRUSH page names BS_PATTERN without the number): decision 0132 */

/* gdi32!CreateCompatibleDC: HDC f(HDC hdc). rcx. hdc NULL or a DC of GetDC(NULL): a new memory DC (all the DCs of this environment are compatible with the
 * one virtual display). The new DC has the placeholder bitmap selected, the four default objects, text colour SS_GDI_DC_TEXT_COLOR and background colour
 * SS_GDI_DC_BK_COLOR. A memory DC as hdc stops.
 * gdi32!DeleteDC: BOOL f(HDC hdc). rcx. A live memory DC: deleted, 1. NULL and a memory DC already deleted: 0. A DC of GetDC(NULL) stops (the page).
 * gdi32!SelectObject: HGDIOBJ f(HDC hdc, HGDIOBJ h). rcx, rdx. A bitmap, a brush, a pen or a font into a memory DC; the previous object of that type is returned.
 * gdi32!SelectPalette: HPALETTE f(HDC hdc, HPALETTE hPal, BOOL bForceBkgd). rcx, rdx, r8. A palette into a memory DC; the previous palette is returned.
 * gdi32!CreateCompatibleBitmap: HBITMAP f(HDC hdc, int cx, int cy). rcx, edx, r8d.
 * gdi32!CreateDIBSection: HBITMAP f(HDC hdc, const BITMAPINFO *pbmi, UINT usage, VOID **ppvBits, HANDLE hSection, DWORD offset). rcx, rdx, r8d, r9, then ss_arg(5), (6).
 * gdi32!GetDIBColorTable: UINT f(HDC hdc, UINT iStart, UINT cEntries, RGBQUAD *prgbq). gdi32!SetDIBColorTable: the same with a const array.
 * gdi32!SetTextColor, gdi32!SetBkColor: COLORREF f(HDC hdc, COLORREF color). rcx, edx.
 * gdi32!CreateBrushIndirect: HBRUSH f(const LOGBRUSH *plbrush). rcx. BS_SOLID and BS_HOLLOW only.
 * gdi32!CreateHalftonePalette: HPALETTE f(HDC hdc). rcx. An opaque palette: the page says the entries are an implementation detail.
 * user32!GetSysColor: DWORD f(int nIndex). ecx. The indices 0..30 (decision 0123: the default light-theme colours, a choice without a source); any other index 0.
 * user32!CreateIconIndirect: HICON f(PICONINFO piconinfo). rcx.
 * The five that stop by name: gdi32!BitBlt, gdi32!PatBlt, user32!FillRect, gdi32!GetDIBits, gdi32!RealizePalette. */
void ss_imp_CreateCompatibleDC(void);
void ss_imp_DeleteDC(void);
void ss_imp_SelectObject(void);
void ss_imp_SelectPalette(void);
void ss_imp_CreateCompatibleBitmap(void);
void ss_imp_CreateDIBSection(void);
void ss_imp_GetDIBColorTable(void);
void ss_imp_SetDIBColorTable(void);
void ss_imp_SetTextColor(void);
void ss_imp_SetBkColor(void);
void ss_imp_CreateBrushIndirect(void);
void ss_imp_CreateHalftonePalette(void);
void ss_imp_GetSysColor(void);
void ss_imp_CreateIconIndirect(void);
void ss_imp_BitBlt(void);
void ss_imp_AlphaBlend(void);   /* msimg32!AlphaBlend, Issue #1820 (see ss_gdi.c) */
void ss_imp_PatBlt(void);
void ss_imp_FillRect(void);
void ss_imp_ScrollDC(void);   /* decision 0319 */
/* decision 0319 section 14: the pixels of a bitmap handle, and the 32-bit pixels of a rectangle of a DC for the drag image of ss_imagelist.c (see ss_gdi.c) */
int ss_gdi_bitmap_view(uint64_t hbm, ss_rsurf *out);
int ss_gdi_dc_blend32(const char *api, uint64_t hdc, int32_t x, int32_t y, int32_t w, int32_t h, const uint32_t *argb, uint32_t alpha_const, uint32_t *saved, uint8_t *valid);
int ss_gdi_dc_put32(const char *api, uint64_t hdc, int32_t x, int32_t y, int32_t w, int32_t h, const uint32_t *px, const uint8_t *valid);
int ss_gdi_blit_bgra(uint64_t hdc, int32_t dx, int32_t dy, int32_t dw, int32_t dh,
                     const uint8_t *bgra, uint32_t img_w, uint32_t img_h,
                     int32_t sx, int32_t sy, int32_t sw, int32_t sh);
void ss_imp_GetDIBits(void);
void ss_imp_RealizePalette(void);

/* Decision 0126 (PROVISIONAL): the pixel model (docs/decisions/0126-pixel-model-and-walls.md; ss_raster.h). Every drawing call below writes pixels: a memory DC writes the bitmap selected into it (a DIB section or a
 * device-dependent bitmap, which now keeps pixels), a DC of a window or of the screen writes the drawing surface of the top-level window (R10). gdi32!CreatePen: HPEN f(int iStyle ecx, int cWidth edx, COLORREF color r8d). */
void ss_imp_CreatePen(void);
void ss_imp_SetBitmapBits(void);

/* Inspection (for tests and tools; none of them moves any state). The number of live memory DCs and of live created brushes. The state of a live memory DC: 1 and
 * the handles selected into it (bitmap, brush, pen, font, palette) and its colours (text, background); 0 for any other handle. The placeholder bitmap of a live
 * memory DC (0 otherwise). The default object SS_GDI_DEFAULT_* (0 before the first memory DC). The number of DCs an object is selected into. The format
 * SS_GDI_BMP_* of a live bitmap (-1 for any other handle). A live DIB section: 1 and the pointer to its bits in *bits and width, |height|, bit count,
 * compression, stride and the number of colour table entries in out. Entry i of the colour table of a live DIB section as blue | green << 8 | red << 16 |
 * reserved << 24 (0 when out of range). A live created brush: 1 and its style and COLORREF. A live icon or cursor: 1 and fIcon, xHotspot, yHotspot, width and
 * height of the mask, and whether a colour bitmap was given. */
uint64_t ss_gdi_dc_live_count(void);
/* Issue #2914: 1 for a live DC of this runtime (a DC of GetDC or GetWindowDC that is not released, or a memory DC not deleted), 0 for any other value (ss_gdi.c). */
int ss_gdi_dc_is_live(uint64_t h);
uint64_t ss_gdi_brush_live_count(void);
int ss_gdi_dc_state(uint64_t h, uint64_t sel[5], uint32_t col[2]);
uint64_t ss_gdi_dc_placeholder(uint64_t h);
uint64_t ss_gdi_default_object(uint32_t which);
uint32_t ss_gdi_selected_count(uint64_t h);
int ss_gdi_bitmap_format(uint64_t h);
int ss_gdi_dib_info(uint64_t h, uint64_t *bits, uint32_t out[6]);
/* Decision 0140: the pixel view of the bitmap selected into the memory DC `h` (1 and *out), or 0 (not a live memory DC with a bitmap). */
int ss_gdi_memdc_surface(uint64_t h, ss_rsurf *out);

/* Device-pixel drawing targets for the modern graphics APIs. Coordinates of
 * clip and pieces are in the backing surface; x/y are its client/DC origin. The clip is the set of the pieces when
 * has_pieces (the visible region of a window, decision 0142, and an application-defined region, decision 0126), else the
 * rectangle clip. Every write must stay inside it (ss_gdi_gfx_clip / ss_gdi_gfx_inside). */
typedef struct {
    ss_rsurf surf;
    ss_rrect clip;
    int64_t x, y;
    uint32_t width, height;
    uint32_t lid;
    int window;
    int has_pieces;
    uint32_t npieces;
    ss_rrect pieces[SS_VISRGN_MAX];
} ss_gfx_target;
int ss_gdi_gfx_target(uint64_t h, int hwnd, ss_gfx_target *out);
void ss_gdi_gfx_wrote(const ss_gfx_target *t, ss_rrect r, const char *api);
uint32_t ss_gdi_gfx_clip(const ss_gfx_target *t, const ss_rrect **list);
int ss_gdi_gfx_inside(const ss_gfx_target *t, int64_t x, int64_t y);

/* Shared substitute-font lookup, measurement and glyph coverage. The text
 * is UTF-16 in guest memory; the coverage callback receives surface pixels. */
typedef void (*ss_gfx_glyph)(void *, int64_t, int64_t, uint32_t, uint32_t, const uint8_t *);
typedef struct {
    float max_width;
    unsigned wrap, align; /* word wrapping; 0 = leading, 1 = trailing, 2 = center */
} ss_gfx_text_flow;
typedef struct {
    float width, width_trailing, height, left;
    uint32_t lines;
} ss_gfx_text_metrics;
const char *ss_gdi_gfx_font_name(unsigned index);
int ss_gdi_gfx_find_font(const uint16_t *name);
int ss_gdi_gfx_text(unsigned face, unsigned weight, float size, uint64_t text, uint32_t len,
                    ss_gfx_text_flow flow, ss_gfx_text_metrics *metrics,
                    int64_t x, int64_t y, ss_gfx_glyph glyph, void *ctx);
uint32_t ss_gdi_dib_color(uint64_t h, uint32_t i);
int ss_gdi_brush_info(uint64_t h, uint32_t out[2]);
int ss_gdi_iconcur_info(uint64_t h, uint32_t out[6]);

/* ---- Decision 0111 (PROVISIONAL): DC attributes, pens, solid brushes, the DC stack, the pixel operations on DIB sections, cursors, named stops ----
 * (docs/decisions/0111-gdi-bulk.md). Same conventions as above: arguments in R[1] (rcx), R[2] (rdx), R[8] (r8), R[9] (r9), the fifth and later through
 * ss_arg; the Win32 return value in R[0]; the last error is left alone; single guest thread. A new memory DC starts with the values of the Learn page
 * "Display Device Context Defaults" (read as the "normal default values" of the CreateCompatibleDC page): background mode OPAQUE, drawing mode R2_COPYPEN,
 * mapping mode MM_TEXT, stretching mode BLACKONWHITE, current position, brush origin, window origin and viewport origin (0, 0). The numbers of the
 * constants are from the Windows SDK header copy of mingw-w64 (wingdi.h, winuser.h): UNOFFICIAL, the Learn pages give names only (as decisions 0053, 0054). */
#define SS_GDI_KIND_PEN         12  /* decision 0111: a logical pen made by CreatePenIndirect (style, width, colour; nothing is drawn with it) */
#define SS_GDI_KIND_REGION      13  /* decision 0123: a rectangular region made by CreateRectRgn / CreateRectRgnIndirect (one rectangle; combining regions and the clip regions of a DC are still named stops) */

#define SS_GDI_TRANSPARENT      1
#define SS_GDI_OPAQUE           2
#define SS_GDI_R2_BLACK         1
#define SS_GDI_R2_COPYPEN       13
#define SS_GDI_R2_WHITE         16
#define SS_GDI_MM_TEXT          1
#define SS_GDI_MM_LOMETRIC      2       /* decision 0121: the numbers 1 to 8 are from the SDK header (mingw-w64 wingdi.h, windows-sys docs.rs): UNOFFICIAL; the API pages list names only.
                                          * Learn's [MS-WMF] and [MS-EMF] "MapMode Enumeration" (metafile formats) give MM_TEXT 1, MM_LOMETRIC 2, MM_HIMETRIC 3 ... MM_ANISOTROPIC 8: the same numbers */
#define SS_GDI_MM_HIMETRIC      3
#define SS_GDI_MM_ANISOTROPIC   8
#define SS_GDI_BLACKONWHITE     1
#define SS_GDI_WHITEONBLACK     2
#define SS_GDI_COLORONCOLOR     3
#define SS_GDI_HALFTONE         4
#define SS_GDI_PS_SOLID         0
#define SS_GDI_PS_NULL          5
#define SS_GDI_PS_INSIDEFRAME   6
#define SS_GDI_NULLREGION       1
#define SS_GDI_SIMPLEREGION     2
#define SS_GDI_COMPLEXREGION    3   /* decision 0247 (alpha3): GetUpdateRgn of a region of several rectangles */
#define SS_GDI_LOGPEN_SIZE      16
#define SS_GDI_PALETTEENTRY_SIZE 4
#define SS_GDI_SRCCOPY          0x00CC0020u
#define SS_GDI_PATCOPY          0x00F00021u
#define SS_GDI_BLACKNESS        0x00000042u
#define SS_GDI_WHITENESS        0x00FF0062u
/* The brush origin the page gives: "a set of coordinates with values between 0 and 7" (GetBrushOrgEx); SetBrushOrgEx reduces a larger value by the brush size,
 * which the pages do not give, so only these values are accepted. */
#define SS_GDI_BRUSHORG_MAX     7

/* State of a memory DC (the part that is not in ss_imp_*): gdi32!MoveToEx BOOL f(HDC, int x, int y, LPPOINT lppt), GetCurrentPositionEx BOOL f(HDC, LPPOINT),
 * SetBkMode int f(HDC, int mode), SetROP2 int f(HDC, int rop2), SetMapMode int f(HDC, int mode), SetStretchBltMode int f(HDC, int mode), GetStretchBltMode int f(HDC),
 * SetWindowOrgEx and SetViewportOrgEx BOOL f(HDC, int x, int y, LPPOINT lppt), GetWindowOrgEx BOOL f(HDC, LPPOINT), LPtoDP BOOL f(HDC, LPPOINT, int c),
 * SetBrushOrgEx BOOL f(HDC, int x, int y, LPPOINT lppt), GetBrushOrgEx BOOL f(HDC, LPPOINT), SaveDC int f(HDC), RestoreDC BOOL f(HDC, int nSavedDC),
 * GdiFlush BOOL f(void), GetClipBox int f(HDC, LPRECT). Memory DCs only; every other handle stops by name. Decision 0121 (PROVISIONAL): a screen DC (GetDC(NULL)) also has the attribute
 * state (the same defaults) for the attribute calls (not GetClipBox): ss_gdi_screen_released(h) (called by ReleaseDC of ss_gdc.c) discards it. */
void ss_imp_MoveToEx(void);
void ss_imp_GetCurrentPositionEx(void);
void ss_imp_SetBkMode(void);
void ss_imp_SetROP2(void);
void ss_imp_SetMapMode(void);
void ss_imp_SetStretchBltMode(void);
void ss_imp_GetStretchBltMode(void);
void ss_imp_SetWindowOrgEx(void);
void ss_imp_GetWindowOrgEx(void);
void ss_imp_SetViewportOrgEx(void);
void ss_imp_LPtoDP(void);
void ss_imp_SetBrushOrgEx(void);
void ss_imp_GetBrushOrgEx(void);
void ss_imp_SaveDC(void);
void ss_imp_RestoreDC(void);
void ss_imp_GdiFlush(void);
void ss_imp_GetClipBox(void);

/* Objects: gdi32!UnrealizeObject BOOL f(HGDIOBJ), CreateSolidBrush HBRUSH f(COLORREF), CreatePenIndirect HPEN f(const LOGPEN *), GetPaletteEntries UINT f(HPALETTE,
 * UINT iStart, UINT cEntries, LPPALETTEENTRY). user32!DestroyIcon, DestroyCursor BOOL f(HICON), GetIconInfo BOOL f(HICON, PICONINFO), SetCursor HCURSOR f(HCURSOR),
 * GetCursor HCURSOR f(void), ShowCursor int f(BOOL). */
void ss_imp_UnrealizeObject(void);
void ss_imp_CreateSolidBrush(void);
/* Decision 0132 (PROVISIONAL), wall 19: gdi32!CreatePatternBrush: HBRUSH f(HBITMAP hbm rcx); see ss_gdi.c. */
void ss_imp_CreatePatternBrush(void);
void ss_imp_CreatePenIndirect(void);
void ss_imp_GetPaletteEntries(void);
void ss_imp_DestroyIcon(void);
void ss_imp_DestroyCursor(void);
void ss_imp_GetIconInfo(void);
void ss_imp_SetCursor(void);
void ss_imp_GetCursor(void);
void ss_imp_ShowCursor(void);

/* The pixel operations (ss_imp_PatBlt, ss_imp_FillRect, ss_imp_BitBlt, declared above) now write into DIB sections in the cases that have one result: a memory DC
 * with a 24- or 32-bit DIB section selected (PatBlt with PATCOPY and a solid brush, BLACKNESS, WHITENESS; FillRect with a solid brush) and BitBlt(SRCCOPY) between
 * two memory DCs with DIB sections of the same format (8, 16, 24 or 32 bits), mapping mode MM_TEXT, no clip region (none can be set: the region calls stop by name).
 * The unused byte of a 32-bit pixel is written as 0 by the fills (a CHOICE WITHOUT A SOURCE, decision 0111) and copied by BitBlt. Everything else stops by name. */

/* The 59 gdi32 and 10 user32 calls that need rasterization, glyphs, regions, metafiles or system data, answered by a named stop (ss_stop: "fle: <API>: <why>").
 * TextOutW, ExtTextOutW (lpDx NULL) and DrawTextW (one line) draw the glyphs of the substitute font (#1728, ss_gdi.c); the forms outside that stop by name. */
void ss_imp_LineTo(void);
void ss_imp_Rectangle(void);
void ss_imp_RoundRect(void);
void ss_imp_Ellipse(void);
void ss_imp_Pie(void);
void ss_imp_Chord(void);
void ss_imp_Arc(void);
void ss_imp_ArcTo(void);
void ss_imp_AngleArc(void);
void ss_imp_Polyline(void);
void ss_imp_Polygon(void);
void ss_imp_PolyBezier(void);
void ss_imp_PolyBezierTo(void);
void ss_imp_ExtFloodFill(void);
void ss_imp_FrameRgn(void);
void ss_imp_GetPixel(void);
void ss_imp_SetPixel(void);
void ss_imp_SetPixelV(void);
void ss_imp_GetBitmapBits(void);
void ss_imp_SetDIBits(void);
void ss_imp_SetDIBitsToDevice(void);
void ss_imp_StretchDIBits(void);
void ss_imp_StretchBlt(void);
void ss_imp_MaskBlt(void);
void ss_imp_CreateDIBitmap(void);
void ss_imp_ExtTextOutW(void);
void ss_imp_TextOutW(void);
void ss_imp_GetTextMetricsW(void);
void ss_imp_GetTextExtentPoint32W(void);
void ss_imp_GetTextExtentPointW(void);
void ss_imp_SelectClipRgn(void);
void ss_imp_ExtSelectClipRgn(void);
void ss_imp_IntersectClipRect(void);
void ss_imp_ExcludeClipRect(void);
void ss_imp_GetClipRgn(void);
void ss_imp_RectVisible(void);
void ss_imp_GetRandomRgn(void);
void ss_imp_CreateRectRgn(void);
void ss_imp_CreateRectRgnIndirect(void);
void ss_imp_SetRectRgn(void);
void ss_imp_CombineRgn(void);
void ss_imp_GetRgnBox(void);
/* Decision 0126 (wall 91): 1 and the bounding box of a live region of this file (0, 0, 0, 0 when it is empty), 0 for any other handle. */
int ss_gdi_region_bounds(uint64_t h, int32_t *l, int32_t *t, int32_t *r, int32_t *b);
/* Decision 0126 (wall 93): replaces a live region of this file by one rectangle (the empty region for an empty rectangle); 0 for any other handle or a coordinate out of range. */
int ss_gdi_region_set_rect(uint64_t h, int32_t l, int32_t t, int32_t r, int32_t b);
/* Decision 0247 (alpha3), for the window table: the disjoint rectangles of region `h` into out[max] (l, t, r, b), *n = their number; 1, 0 when `h` is not a live region, -1 when it has more than `max` rectangles. */
int ss_gdi_region_pieces(uint64_t h, int32_t (*out)[4], uint32_t max, uint32_t *n);
/* Decision 0247 (alpha3), for GetUpdateRgn: replaces region `h` by the union of the n disjoint rectangles p (empty ones are ignored), kept as bands; 1, or 0 when `h` is not a live region or a coordinate is out of range. */
int ss_gdi_region_set_pieces(uint64_t h, const int32_t (*p)[4], uint32_t n);
/* Decision 0126 (wall 96): 1 when the rectangle lies entirely inside the region, 0 when it does not, -1 when the handle is not a live region of this file. */
int ss_gdi_region_covers(uint64_t h, int32_t l, int32_t t, int32_t r, int32_t b);
/* Exact point-in-region test over the Y-X band rectangles (PtInRegion): 1 inside, 0 outside, -1 if handle is not a live region. */
int ss_gdi_region_contains(uint64_t h, int32_t x, int32_t y);
/* Decision 0123 (wall 49): PtInRegion, a new answer (the region table of ss_gdi.c: regions are sets of rectangles in Y-X bands; the clip regions of a DC stay named stops). */
void ss_imp_PtInRegion(void);
void ss_imp_OffsetRgn(void);
void ss_imp_EqualRgn(void);
void ss_imp_RectInRegion(void);
void ss_imp_GetRegionData(void);
void ss_imp_GetNearestPaletteIndex(void);
void ss_imp_ResizePalette(void);
void ss_imp_GetSystemPaletteEntries(void);
void ss_imp_GetDCOrgEx(void);
void ss_imp_GetEnhMetaFileHeader(void);
void ss_imp_PlayEnhMetaFile(void);
void ss_imp_GetEnhMetaFileBits(void);
void ss_imp_GetEnhMetaFilePaletteEntries(void);
void ss_imp_GetWinMetaFileBits(void);
void ss_imp_GetEnhMetaFileDescriptionW(void);
void ss_imp_DeleteEnhMetaFile(void);
void ss_imp_SetEnhMetaFileBits(void);
void ss_imp_CopyEnhMetaFileW(void);
void ss_imp_SetWinMetaFileBits(void);
void ss_imp_FrameRect(void);
void ss_imp_DrawEdge(void);
void ss_imp_DrawFocusRect(void);
void ss_imp_DrawFrameControl(void);
void ss_imp_DrawTextW(void);
void ss_imp_DrawTextExW(void);
void ss_imp_DrawIcon(void);
void ss_imp_DrawIconEx(void);
void ss_imp_CreateIcon(void);
void ss_imp_LoadBitmapW(void);

/* Inspection (for tests and tools; none of them moves any state). A live memory DC: 1 and out = background mode, drawing mode, mapping mode, stretching mode,
 * current position x y, window origin x y, viewport origin x y, brush origin x y, the depth of the DC stack (13 values); 0 for any other handle. A live created pen:
 * 1 and style, width, COLORREF; the number of live created pens. The current cursor of SetCursor (0 = none) and the display count of ShowCursor. The answer of
 * GetDeviceCaps for a live memory DC (the optional hook of decision 0111, not wired to the row by default): 1 and *out for BITSPIXEL (12) and PLANES (14) of the
 * bitmap selected into the DC or LOGPIXELSX (88) and LOGPIXELSY (90) of the virtual screen, a stop by name for any other index, 0 when h is not a live memory DC. */
int ss_gdi_dc_attr(uint64_t h, int32_t out[13]);
int ss_gdi_pen_info(uint64_t h, uint32_t out[3]);
uint64_t ss_gdi_pen_live_count(void);
uint64_t ss_gdi_cursor_current(void);
int32_t ss_gdi_cursor_display_count(void);
int ss_gdi_memdc_caps(uint64_t h, uint32_t idx, int32_t *out);

/* Decision 0121: ReleaseDC of a screen DC calls this (a weak reference in ss_gdc.c): the attribute state of that GetDC handle is lost (Display Device Context Defaults page). */
void ss_gdi_screen_released(uint64_t h);
/* The attribute state of a live screen DC as ss_gdi_dc_attr gives it for a memory DC (13 values); 0 when h is not a live screen DC. A screen DC that no attribute call has touched has the defaults. */
int ss_gdi_screen_attr(uint64_t h, int32_t out[13]);
/* The number of screen DCs that hold an attribute state at this moment (a state is made by the first attribute call on a live screen DC and dropped by ReleaseDC). For tests and tools. */
uint32_t ss_gdi_screen_states(void);

#endif
