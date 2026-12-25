/* Windows Imaging Component (windowscodecs.dll) COM implementation for the lifted engine.
 * Provides IWICImagingFactory (CLSID_WICImagingFactory1/2), IWICBitmapDecoder, IWICBitmapFrameDecode,
 * IWICBitmapSource, IWICBitmap, IWICBitmapLock, IWICFormatConverter, IWICBitmapScaler, IWICBitmapClipper,
 * IWICStream, and the windowscodecs!WICConvertBitmapSource export, backed by ss-rt-rust's offline PNG/JPEG/BMP decoder. */
#pragma once

#include <stdint.h>

/* Decode a guest IStream with the shared PNG/JPEG/BMP decoder. On success
 * the caller owns a top-down, straight BGRA32 malloc buffer. */
uint8_t *ss_wic_decode_stream(uint64_t stream, uint32_t *w, uint32_t *h);

/* Pseudo-VA slot range for WIC COM vtable methods (above ASIO 0x7FF970000000). */
#define SS_WIC_SLOT_BASE UINT64_C(0x7FF980000000)
#define SS_WIC_SLOT_STEP UINT64_C(0x10)

/* 1 if rclsid is CLSID_WICImagingFactory1 or 2, the classes that ss_wic_cocreate serves (ss_ole.c's CoGetClassObject stops for them: no class factory is modelled). */
int ss_wic_serves_clsid(uint64_t rclsid);

/* CoCreateInstance hook (called from ss_ole.c). Returns 1 if rclsid matched CLSID_WICImagingFactory1/2. */
int ss_wic_cocreate(uint64_t rclsid, uint64_t outer, uint32_t clsctx, uint64_t riid, uint64_t ppv, uint32_t *hr);

/* Indirect call slot hook (called from ss_win.c ss_win_try_thunk). Returns 1 if va is a WIC COM slot. */
int ss_wic_try_slot(uint64_t va);

/* windowscodecs!WICConvertBitmapSource(REFWICPixelFormatGUID dstFormat, IWICBitmapSource *pISrc, IWICBitmapSource **ppIDst). */
void ss_imp_WICConvertBitmapSource(void);

/* ilvideo_x64!ILVideo_LoadBitmap(const char *utf8_path, void *user_data, callback) -> 0 on success. */
void ss_imp_ILVideo_LoadBitmap(void);

/* oleaut32!OleLoadPicture(LPSTREAM lpstream, LONG lSize, BOOL fRunmode, REFIID riid, LPVOID *lplpvObj). */
void ss_imp_OleLoadPicture(void);
