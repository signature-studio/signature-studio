/* GDI+ Flat API (gdiplus.dll; Issue #3047; ss_gdiplus.c). The entry points are the guest ABI of ss_gdi.c: the arguments are in R[1]..R[4] and
 * the stack (ss_arg), the REAL arguments in X (the first SSE argument register), the GpStatus is returned in R[0]. The values are the ones of the SDK
 * header gdiplusenums.h (Learn "Status Enumeration"). */
#pragma once

#include <stdint.h>

#define SS_GDIP_OK                  0u   /* Ok */
#define SS_GDIP_INVALID_PARAMETER   2u   /* InvalidParameter */
#define SS_GDIP_OUT_OF_MEMORY       3u   /* OutOfMemory */
#define SS_GDIP_NOT_IMPLEMENTED     6u   /* NotImplemented: a valid call that this runtime does not model; the run goes on */
#define SS_GDIP_FONT_FAMILY_NOT_FOUND 14u

/* PixelFormat values of Learn "PixelFormat Enumeration": 32bppRGB, 32bppARGB and 32bppPARGB are the ones that the bitmaps of this file keep. */
#define SS_GDIP_PXF_32RGB   0x00022009u
#define SS_GDIP_PXF_32ARGB  0x0026200Au
#define SS_GDIP_PXF_32PARGB 0x000E200Bu

void ss_imp_GdiplusStartup(void);
void ss_imp_GdiplusShutdown(void);
void ss_imp_GdipCreateFromHDC(void);
void ss_imp_GdipDeleteGraphics(void);
void ss_imp_GdipGraphicsClear(void);
void ss_imp_GdipFillRectangleI(void);
void ss_imp_GdipGetImageGraphics(void);
void ss_imp_GdipCreateBitmapFromScan0(void);
void ss_imp_GdipDisposeImage(void);
void ss_imp_GdipBitmapLockBits(void);
void ss_imp_GdipBitmapUnlockBits(void);
void ss_imp_GdipCreateSolidFill(void);
void ss_imp_GdipDeleteBrush(void);
void ss_imp_GdipCreatePen1(void);
void ss_imp_GdipDeletePen(void);
void ss_imp_GdipDrawLineI(void);
void ss_imp_GdipDrawRectangleI(void);
void ss_imp_GdipDrawLine(void);
void ss_imp_GdipDrawRectangle(void);
void ss_imp_GdipFillRectangle(void);

void ss_imp_GdipDrawEllipse(void);
void ss_imp_GdipFillEllipse(void);
void ss_imp_GdipDrawImage(void);
void ss_imp_GdipDrawImageI(void);
void ss_imp_GdipCreateBitmapFromHBITMAP(void);
void ss_imp_GdipSetClipRect(void);
void ss_imp_GdipCreatePath(void);
void ss_imp_GdipDeletePath(void);
void ss_imp_GdipStartPathFigure(void);
void ss_imp_GdipClosePathFigure(void);
void ss_imp_GdipAddPathLineI(void);
void ss_imp_GdipFillPath(void);
void ss_imp_GdipDrawPath(void);

void ss_imp_GdipCreateFontFamilyFromName(void);
void ss_imp_GdipDeleteFontFamily(void);
void ss_imp_GdipCreateFont(void);
void ss_imp_GdipDeleteFont(void);
void ss_imp_GdipCreateStringFormat(void);
void ss_imp_GdipDeleteStringFormat(void);
void ss_imp_GdipDrawString(void);
void ss_imp_GdipMeasureString(void);
void ss_imp_GdipCreateBitmapFromStream(void);
void ss_imp_GdipSetSmoothingMode(void);
void ss_imp_GdipCreateMatrix(void);
void ss_imp_GdipCreateMatrix2(void);
void ss_imp_GdipDeleteMatrix(void);
void ss_imp_GdipSetWorldTransform(void);

/* Inspection (for tests): the number of GdiplusStartup calls not yet undone by GdiplusShutdown, and the number of live objects (graphics, images,
 * brushes, pens and paths) that the handle table holds. */
uint32_t ss_gdiplus_token_refs(void);
uint64_t ss_gdiplus_live_count(void);
