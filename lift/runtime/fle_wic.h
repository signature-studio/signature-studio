/* Windows Imaging Component (windowscodecs.dll) COM implementation for the lifted engine.
 * Provides IWICImagingFactory (CLSID_WICImagingFactory1/2), IWICBitmapDecoder, IWICBitmapFrameDecode,
 * IWICBitmapSource, IWICBitmap, IWICBitmapLock, IWICFormatConverter, IWICBitmapScaler, IWICBitmapClipper,
 * IWICStream, and the windowscodecs!WICConvertBitmapSource export, backed by fe-rt-rust's offline PNG/JPEG/BMP decoder. */
#pragma once

#include <stdint.h>

/* Pseudo-VA slot range for WIC COM vtable methods (above ASIO 0x7FF970000000). */
#define FLE_WIC_SLOT_BASE UINT64_C(0x7FF980000000)
#define FLE_WIC_SLOT_STEP UINT64_C(0x10)

/* CoCreateInstance hook (called from fle_ole.c). Returns 1 if rclsid matched CLSID_WICImagingFactory1/2. */
int fle_wic_cocreate(uint64_t rclsid, uint64_t outer, uint32_t clsctx, uint64_t riid, uint64_t ppv, uint32_t *hr);

/* Indirect call slot hook (called from fle_win.c fle_win_try_thunk). Returns 1 if va is a WIC COM slot. */
int fle_wic_try_slot(uint64_t va);

/* windowscodecs!WICConvertBitmapSource(REFWICPixelFormatGUID dstFormat, IWICBitmapSource *pISrc, IWICBitmapSource **ppIDst). */
void fle_imp_WICConvertBitmapSource(void);

/* ilvideo_x64!ILVideo_LoadBitmap(const char *utf8_path, void *user_data, callback) -> 0 on success. */
void fle_imp_ILVideo_LoadBitmap(void);
