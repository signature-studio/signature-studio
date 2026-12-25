/* Direct2D and DirectWrite (d2d1.dll, dwrite.dll; Issue #3047; ss_d2d.c). The entry points are the guest ABI of ss_gdi.c: the arguments are in R[1]..R[4] (ss_arg 1..4) and
 * the stack (ss_arg 5 on), the HRESULT is returned in R[0]. The objects are stand-in COM objects: the first 8 bytes are the vtable pointer, and the slots are
 * pseudo-VAs of SS_D2D_SLOT_BASE + SS_D2D_SLOT_STEP * slot id, answered by ss_d2d_try_slot (the hook of ss_win_try_thunk, ss_win.c).
 * The slot indices below follow the order of the SDK headers d2d1.h and dwrite.h (the inherited methods first). */
#pragma once

#include <stdint.h>

/* The pseudo-VAs of the method slots of the stand-in objects. The range lies above the D3D slots (0x7FF9A0000000, ss_d3d.h) and below the VFS file handles. */
#define SS_D2D_SLOT_BASE UINT64_C(0x7FF9C0000000)
#define SS_D2D_SLOT_STEP UINT64_C(0x10)

/* ID2D1Factory (slot indices) */
#define SS_D2D_FACTORY_CREATE_PATH_GEOMETRY    10u   /* CreatePathGeometry(this, ID2D1PathGeometry **) */
#define SS_D2D_FACTORY_CREATE_HWND_RT          14u   /* CreateHwndRenderTarget(this, props, hwndProps, ID2D1HwndRenderTarget **) */
#define SS_D2D_FACTORY_CREATE_DC_RT            16u   /* CreateDCRenderTarget(this, const D2D1_RENDER_TARGET_PROPERTIES *, ID2D1DCRenderTarget **) */
/* ID2D1DCRenderTarget (slot indices; the ID2D1RenderTarget order from ID2D1Resource::GetFactory on) */
#define SS_D2D_RT_GET_FACTORY                   3u
#define SS_D2D_RT_CREATE_BITMAP                 4u   /* CreateBitmap(this, D2D1_SIZE_U, const void *, UINT32 pitch, const D2D1_BITMAP_PROPERTIES *, ID2D1Bitmap **) */
#define SS_D2D_RT_CREATE_SOLID_BRUSH            8u   /* CreateSolidColorBrush(this, const D2D1_COLOR_F *, const D2D1_BRUSH_PROPERTIES *, ID2D1SolidColorBrush **) */
#define SS_D2D_RT_FILL_RECTANGLE               17u   /* FillRectangle(this, const D2D1_RECT_F *, ID2D1Brush *) */
#define SS_D2D_RT_CLEAR                        47u   /* Clear(this, const D2D1_COLOR_F *) */
#define SS_D2D_RT_BEGIN_DRAW                   48u   /* BeginDraw(this) */
#define SS_D2D_RT_END_DRAW                     49u   /* EndDraw(this, D2D1_TAG *, D2D1_TAG *) */
#define SS_D2D_RT_BIND_DC                      57u   /* BindDC(this, HDC, const RECT *) */
/* ID2D1SolidColorBrush */
#define SS_D2D_BRUSH_SET_COLOR                  8u   /* SetColor(this, const D2D1_COLOR_F *) */
#define SS_D2D_BRUSH_GET_COLOR                  9u   /* GetColor(this) returns a D2D1_COLOR_F through a hidden pointer: rcx = the result, rdx = this */
/* IDWriteFactory */
#define SS_D2D_DWFACTORY_GET_SYSTEM_FONT_COLLECTION 3u   /* GetSystemFontCollection(this, IDWriteFontCollection **, BOOL checkForUpdates) */
#define SS_D2D_DWFACTORY_CREATE_TEXT_FORMAT    15u   /* CreateTextFormat(this, name, collection, weight, style, stretch, size, locale, IDWriteTextFormat **) */
#define SS_D2D_DWFACTORY_CREATE_TEXT_LAYOUT    18u   /* CreateTextLayout(this, string, length, IDWriteTextFormat *, maxWidth, maxHeight, IDWriteTextLayout **) */
#define SS_DWRITE_LAYOUT_GET_METRICS          60u

/* d2d1.dll!D2D1CreateFactory(rcx factoryType, rdx riid, r8 pFactoryOptions, r9 ppIFactory) */
void ss_imp_D2D1CreateFactory(void);
/* dwrite.dll!DWriteCreateFactory(rcx factoryType, rdx riid, r8 ppIFactory) */
void ss_imp_DWriteCreateFactory(void);

/* The method slot hook of ss_win_try_thunk (ss_win.c): 1 and the method has run when `va` is a slot of a stand-in object, else 0. */
int ss_d2d_try_slot(uint64_t va);

/* Inspection (for tests): the number of stand-in objects alive. */
uint64_t ss_d2d_live_count(void);
