/* Windows Imaging Component (windowscodecs.dll) COM model for the lifted engine.
 * Backed by ss-rt-rust's pure-Rust offline PNG/JPEG/BMP decoder (ss_rt_img_decode).
 * Plain standard C, zero platform #ifdefs, zero env vars. */
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_imports.h"
#include "ss_callback.h"
#include "ss_gdc.h"
#include "ss_vfs.h"
#include "ss_wic.h"

/* Weak hooks so standalone unit tests linking a subset of runtime files keep building cleanly. */
extern int ss_rt_img_decode(const uint8_t *data, uint32_t len, uint32_t *w_out, uint32_t *h_out, uint32_t *fmt_out, uint8_t **px_out) __attribute__((weak));
extern int ss_vfs_peek_file(const uint16_t *wpath, const uint8_t **data, uint64_t *size) __attribute__((weak));
extern int ss_vfs_path_read(const uint16_t *wpath, uint64_t off, void *dst, size_t len, uint64_t *size) __attribute__((weak));
extern int ss_vfs_file_read_at(const char *api, uint64_t h, uint64_t off, void *dst, size_t len) __attribute__((weak));
extern uint64_t ss_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9) __attribute__((weak));
extern uint64_t ss_call_guest_args(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9,
                                    const uint64_t *extra, unsigned n_extra) __attribute__((weak));
extern int ss_gdi_blit_bgra(uint64_t hdc, int32_t dx, int32_t dy, int32_t dw, int32_t dh,
                            const uint8_t *bgra, uint32_t img_w, uint32_t img_h,
                            int32_t sx, int32_t sy, int32_t sw, int32_t sh) __attribute__((weak));

/* ---- HRESULT codes ---- */
#define HR_S_OK                          0x00000000u
#define HR_S_FALSE                       0x00000001u
#define HR_E_NOTIMPL                     0x80004001u
#define HR_E_NOINTERFACE                 0x80004002u
#define HR_E_POINTER                     0x80004003u
#define HR_E_FAIL                        0x80004005u
#define HR_E_INVALIDARG                  0x80070057u
#define HR_E_OUTOFMEMORY                 0x8007000Eu
#define HR_CLASS_E_NOAGG                 0x80040110u
#define HR_STG_E_FILENOTFOUND            0x80030002u
#define HR_WINCODEC_ERR_PALETTEUNAVAIL   0x88982F45u
#define HR_WINCODEC_ERR_NOTHUMBNAIL      0x88982F44u
#define HR_WINCODEC_ERR_UNSUPPORTED      0x88982F81u
#define HR_WINCODEC_ERR_COMPONENTNOTFND  0x88982F50u
#define HR_WINCODEC_ERR_WRONGSTATE       0x88982F04u
#define HR_WINCODEC_ERR_INSUFFICIENTBUF  0x88982F8Cu

/* ---- GUIDs (binary little-endian layout of Windows GUID) ---- */
static const uint8_t GUID_IUNKNOWN[16] = {
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xC0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46
};
/* CLSID_WICImagingFactory1: {cacaf262-9370-4615-a13b-9f5539da4c0a} */
static const uint8_t CLSID_WIC_FACTORY1[16] = {
    0x62, 0xF2, 0xCA, 0xCA, 0x70, 0x93, 0x15, 0x46, 0xA1, 0x3B, 0x9F, 0x55, 0x39, 0xDA, 0x4C, 0x0A
};
/* CLSID_WICImagingFactory2: {317d06e8-5f24-433d-bdf7-79ce68d8abc2} */
static const uint8_t CLSID_WIC_FACTORY2[16] = {
    0xE8, 0x06, 0x7D, 0x31, 0x24, 0x5F, 0x3D, 0x43, 0xBD, 0xF7, 0x79, 0xCE, 0x68, 0xD8, 0xAB, 0xC2
};
/* IID_IWICImagingFactory: {ec5ec8a9-c395-4314-9c77-54d7a935ff70} */
static const uint8_t IID_WIC_FACTORY[16] = {
    0xA9, 0xC8, 0x5E, 0xEC, 0x95, 0xC3, 0x14, 0x43, 0x9C, 0x77, 0x54, 0xD7, 0xA9, 0x35, 0xFF, 0x70
};
/* IID_IWICImagingFactory2: {7B816B45-1996-4476-B132-DE9E247C8AF0} */
static const uint8_t IID_WIC_FACTORY2[16] = {
    0x45, 0x6B, 0x81, 0x7B, 0x96, 0x19, 0x76, 0x44, 0xB1, 0x32, 0xDE, 0x9E, 0x24, 0x7C, 0x8A, 0xF0
};
/* IID_IWICBitmapDecoder: {9EDDE9E7-8DEE-47ea-99DF-E6FAF2ED44BF} */
static const uint8_t IID_WIC_DECODER[16] = {
    0xE7, 0xE9, 0xDD, 0x9E, 0xEE, 0x8D, 0xEA, 0x47, 0x99, 0xDF, 0xE6, 0xFA, 0xF2, 0xED, 0x44, 0xBF
};
/* IID_IWICBitmapSource: {00000120-a8f2-4877-ba0a-fd2b6645fb94} */
static const uint8_t IID_WIC_SOURCE[16] = {
    0x20, 0x01, 0x00, 0x00, 0xF2, 0xA8, 0x77, 0x48, 0xBA, 0x0A, 0xFD, 0x2B, 0x66, 0x45, 0xFB, 0x94
};
/* IID_IWICBitmapFrameDecode: {3B16811B-6A43-4ec9-A813-3D930C13B940} */
static const uint8_t IID_WIC_FRAME[16] = {
    0x1B, 0x81, 0x16, 0x3B, 0x43, 0x6A, 0xC9, 0x4E, 0xA8, 0x13, 0x3D, 0x93, 0x0C, 0x13, 0xB9, 0x40
};
/* IID_IWICBitmap: {00000121-a8f2-4877-ba0a-fd2b6645fb94} */
static const uint8_t IID_WIC_BITMAP[16] = {
    0x21, 0x01, 0x00, 0x00, 0xF2, 0xA8, 0x77, 0x48, 0xBA, 0x0A, 0xFD, 0x2B, 0x66, 0x45, 0xFB, 0x94
};
/* IID_IWICBitmapLock: {00000123-a8f2-4877-ba0a-fd2b6645fb94} */
static const uint8_t IID_WIC_LOCK[16] = {
    0x23, 0x01, 0x00, 0x00, 0xF2, 0xA8, 0x77, 0x48, 0xBA, 0x0A, 0xFD, 0x2B, 0x66, 0x45, 0xFB, 0x94
};
/* IID_IWICFormatConverter: {00000301-a8f2-4877-ba0a-fd2b6645fb94} */
static const uint8_t IID_WIC_CONVERTER[16] = {
    0x01, 0x03, 0x00, 0x00, 0xF2, 0xA8, 0x77, 0x48, 0xBA, 0x0A, 0xFD, 0x2B, 0x66, 0x45, 0xFB, 0x94
};
/* IID_IWICBitmapScaler: {00000302-a8f2-4877-ba0a-fd2b6645fb94} */
static const uint8_t IID_WIC_SCALER[16] = {
    0x02, 0x03, 0x00, 0x00, 0xF2, 0xA8, 0x77, 0x48, 0xBA, 0x0A, 0xFD, 0x2B, 0x66, 0x45, 0xFB, 0x94
};
/* IID_IWICBitmapClipper: {E4FBCF03-223D-4e81-9333-D635556DD1B5} */
static const uint8_t IID_WIC_CLIPPER[16] = {
    0x03, 0xCF, 0xFB, 0xE4, 0x3D, 0x22, 0x81, 0x4E, 0x93, 0x33, 0xD6, 0x35, 0x55, 0x6D, 0xD1, 0xB5
};
/* IID_IWICStream: {135FF860-22B7-4ddf-B0F6-218F4F299A43} */
static const uint8_t IID_WIC_STREAM[16] = {
    0x60, 0xF8, 0x5F, 0x13, 0xB7, 0x22, 0xDF, 0x4D, 0xB0, 0xF6, 0x21, 0x8F, 0x4F, 0x29, 0x9A, 0x43
};
/* IID_IStream / IID_ISequentialStream */
static const uint8_t IID_ISTREAM[16] = {
    0x0C, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xC0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46
};
static const uint8_t IID_ISEQSTREAM[16] = {
    0x30, 0x3A, 0x73, 0x0C, 0x1C, 0x2A, 0xCE, 0x11, 0xAD, 0xE5, 0x00, 0xAA, 0x00, 0x44, 0x77, 0x3D
};
/* IID_IPicture: {7BF80980-BF32-101A-8BBB-00AA00300CAB} */
static const uint8_t IID_IPICTURE[16] = {
    0x80, 0x09, 0xF8, 0x7B, 0x32, 0xBF, 0x1A, 0x10, 0x8B, 0xBB, 0x00, 0xAA, 0x00, 0x30, 0x0C, 0xAB
};

/* Container format GUIDs */
/* GUID_ContainerFormatBmp: {0af1d87e-fcfe-4188-bdeb-a7906471cbe3} */
static const uint8_t GUID_CONTAINER_BMP[16] = {
    0x7E, 0xD8, 0xF1, 0x0A, 0xFE, 0xFC, 0x88, 0x41, 0xBD, 0xEB, 0xA7, 0x90, 0x64, 0x71, 0xCB, 0xE3
};
/* GUID_ContainerFormatPng: {1b7cfaf4-713f-473c-bbcd-6137425faeaf} */
static const uint8_t GUID_CONTAINER_PNG[16] = {
    0xF4, 0xFA, 0x7C, 0x1B, 0x3F, 0x71, 0x3C, 0x47, 0xBB, 0xCD, 0x61, 0x37, 0x42, 0x5F, 0xAE, 0xAF
};
/* GUID_ContainerFormatJpeg: {19e4a5aa-5662-4fc5-a0c0-1758028e1057} */
static const uint8_t GUID_CONTAINER_JPEG[16] = {
    0xAA, 0xA5, 0xE4, 0x19, 0x62, 0x56, 0xC5, 0x4F, 0xA0, 0xC0, 0x17, 0x58, 0x02, 0x8E, 0x10, 0x57
};

/* Pixel format GUIDs */
enum {
    PF_BGRA32 = 0,
    PF_PBGRA32,
    PF_BGR32,
    PF_BGR24,
    PF_RGB24,
    PF_RGBA32,
    PF_PRGBA32,
    PF_RGB32,
    PF_GRAY8,
    PF_COUNT
};

static const uint8_t PF_GUIDS[PF_COUNT][16] = {
    /* 32bppBGRA  {6fddc324-4e03-4bfe-b185-3d77768dc90f} */
    { 0x24, 0xC3, 0xDD, 0x6F, 0x03, 0x4E, 0xFE, 0x4B, 0xB1, 0x85, 0x3D, 0x77, 0x76, 0x8D, 0xC9, 0x0F },
    /* 32bppPBGRA {6fddc324-4e03-4bfe-b185-3d77768dc910} */
    { 0x24, 0xC3, 0xDD, 0x6F, 0x03, 0x4E, 0xFE, 0x4B, 0xB1, 0x85, 0x3D, 0x77, 0x76, 0x8D, 0xC9, 0x10 },
    /* 32bppBGR   {6fddc324-4e03-4bfe-b185-3d77768dc90e} */
    { 0x24, 0xC3, 0xDD, 0x6F, 0x03, 0x4E, 0xFE, 0x4B, 0xB1, 0x85, 0x3D, 0x77, 0x76, 0x8D, 0xC9, 0x0E },
    /* 24bppBGR   {6fddc324-4e03-4bfe-b185-3d77768dc90c} */
    { 0x24, 0xC3, 0xDD, 0x6F, 0x03, 0x4E, 0xFE, 0x4B, 0xB1, 0x85, 0x3D, 0x77, 0x76, 0x8D, 0xC9, 0x0C },
    /* 24bppRGB   {6fddc324-4e03-4bfe-b185-3d77768dc90d} */
    { 0x24, 0xC3, 0xDD, 0x6F, 0x03, 0x4E, 0xFE, 0x4B, 0xB1, 0x85, 0x3D, 0x77, 0x76, 0x8D, 0xC9, 0x0D },
    /* 32bppRGBA  {f5c7ad2d-6a8d-43dd-a7a8-a29935261ae9} */
    { 0x2D, 0xAD, 0xC7, 0xF5, 0x8D, 0x6A, 0xDD, 0x43, 0xA7, 0xA8, 0xA2, 0x99, 0x35, 0x26, 0x1A, 0xE9 },
    /* 32bppPRGBA {3cc4a650-a527-4d37-a916-3142c7ebedba} */
    { 0x50, 0xA6, 0xC4, 0x3C, 0x27, 0xA5, 0x37, 0x4D, 0xA9, 0x16, 0x31, 0x42, 0xC7, 0xEB, 0xED, 0xBA },
    /* 32bppRGB   {d98c6b95-3efe-47d6-bb25-eb1748ab0cf1} */
    { 0x95, 0x6B, 0x8C, 0xD9, 0xFE, 0x3E, 0xD6, 0x47, 0xBB, 0x25, 0xEB, 0x17, 0x48, 0xAB, 0x0C, 0xF1 },
    /* 8bppGray   {6fddc324-4e03-4bfe-b185-3d77768dc908} */
    { 0x24, 0xC3, 0xDD, 0x6F, 0x03, 0x4E, 0xFE, 0x4B, 0xB1, 0x85, 0x3D, 0x77, 0x76, 0x8D, 0xC9, 0x08 },
};

static uint32_t pf_bpp(int pf)
{
    switch (pf) {
    case PF_BGR24:
    case PF_RGB24:
        return 3u;
    case PF_GRAY8:
        return 1u;
    default:
        return 4u;
    }
}

static int guid_eq(uint64_t addr, const uint8_t want[16])
{
    uint8_t b[16];
    unsigned i;
    if (addr == 0) return 0;
    for (i = 0; i < 16; i++) b[i] = (uint8_t)ss_ld(addr + i, 1);
    return memcmp(b, want, 16) == 0;
}

static void guid_write(uint64_t addr, const uint8_t src[16])
{
    unsigned i;
    for (i = 0; i < 16; i++) ss_st(addr + i, 1, src[i]);
}

static int parse_pf(uint64_t addr)
{
    int i;
    if (addr == 0) return -1;
    for (i = 0; i < PF_COUNT; i++)
        if (guid_eq(addr, PF_GUIDS[i])) return i;
    return -1;
}

/* ---- Refcounted BGRA32 pixel buffer ---- */
typedef struct {
    uint32_t refs;
    uint32_t w;
    uint32_t h;
    uint32_t container_fmt; /* 1=PNG, 2=JPEG, 3=BMP */
    uint8_t *bgra;          /* top-down straight BGRA32 (w * h * 4 bytes) */
} wic_buf;

static wic_buf *wic_buf_new(uint32_t w, uint32_t h, uint32_t fmt, uint8_t *bgra)
{
    wic_buf *b = calloc(1, sizeof *b);
    if (!b) return NULL;
    b->refs = 1;
    b->w = w;
    b->h = h;
    b->container_fmt = fmt;
    b->bgra = bgra;
    return b;
}

static wic_buf *wic_buf_addref(wic_buf *b)
{
    if (b) b->refs++;
    return b;
}

static void wic_buf_release(wic_buf *b)
{
    if (!b) return;
    if (--b->refs == 0) {
        free(b->bgra);
        free(b);
    }
}

/* ---- COM Object Kinds ---- */
enum {
    WIC_KIND_FACTORY = 1,
    WIC_KIND_DECODER,
    WIC_KIND_FRAME,
    WIC_KIND_BITMAP,
    WIC_KIND_LOCK,
    WIC_KIND_CONVERTER,
    WIC_KIND_SCALER,
    WIC_KIND_CLIPPER,
    WIC_KIND_STREAM,
    WIC_KIND_PICTURE
};

typedef struct wic_obj {
    uint64_t vtbl;
    uint32_t magic;
    uint32_t kind;
    uint32_t refs;
    /* Shared image data (decoder / frame / bitmap / converter / scaler / clipper) */
    wic_buf *buf;
    int pf; /* PF_* output format */
    double dpi_x, dpi_y;
    /* For WIC_KIND_BITMAP: optional native-format pixel buffer when Lock() is used */
    uint8_t *native_px;
    uint32_t native_stride;
    /* For WIC_KIND_LOCK */
    struct wic_obj *lock_bmp;
    uint32_t lock_x, lock_y, lock_w, lock_h, lock_stride, lock_flags;
    uint8_t *lock_ptr;
    int lock_owns_ptr;
    /* For WIC_KIND_STREAM */
    uint8_t *stream_data;
    size_t stream_len;
    size_t stream_pos;
    int stream_owns;
} wic_obj;

#define WIC_MAGIC 0x57494331u

/* ---- Unified slot IDs (dispatched from SS_WIC_SLOT_BASE + slot * SS_WIC_SLOT_STEP) ---- */
enum {
    /* IUnknown shared */
    S_QI = 0,
    S_ADDREF,
    S_RELEASE,
    S_NOTIMPL,
    /* IWICImagingFactory (28 slots) */
    S_FAC_DEC_FILE,
    S_FAC_DEC_STREAM,
    S_FAC_DEC_HANDLE,
    S_FAC_DEC_NEW,
    S_FAC_CONVERTER,
    S_FAC_SCALER,
    S_FAC_CLIPPER,
    S_FAC_STREAM,
    S_FAC_BITMAP,
    S_FAC_BITMAP_SRC,
    S_FAC_BITMAP_RECT,
    S_FAC_BITMAP_MEM,
    /* IWICBitmapDecoder (14 slots) */
    S_DEC_CAP,
    S_DEC_INIT,
    S_DEC_FMT,
    S_DEC_PALETTE,
    S_DEC_META,
    S_DEC_COLORCTX,
    S_DEC_THUMB,
    S_DEC_FRAME_CNT,
    S_DEC_GET_FRAME,
    /* IWICBitmapSource (shared by Frame, Bitmap, Converter, Scaler, Clipper) */
    S_SRC_SIZE,
    S_SRC_PF,
    S_SRC_RES,
    S_SRC_PALETTE,
    S_SRC_COPY,
    /* IWICBitmap */
    S_BMP_LOCK,
    S_BMP_SET_PAL,
    S_BMP_SET_RES,
    /* IWICBitmapLock */
    S_LCK_SIZE,
    S_LCK_STRIDE,
    S_LCK_PTR,
    S_LCK_PF,
    /* IWICFormatConverter */
    S_CVT_INIT,
    S_CVT_CAN,
    /* IWICBitmapScaler */
    S_SCL_INIT,
    /* IWICBitmapClipper */
    S_CLP_INIT,
    /* IWICStream (IStream + IWICStream) */
    S_STM_READ,
    S_STM_WRITE,
    S_STM_SEEK,
    S_STM_STAT,
    S_STM_INIT_STREAM,
    S_STM_INIT_FILE,
    S_STM_INIT_MEM,
    S_STM_INIT_REGION,
    /* IPicture (oleaut32!OleLoadPicture) */
    S_PIC_ZERO_U32,
    S_PIC_ZERO_PTR,
    S_PIC_TYPE,
    S_PIC_WIDTH,
    S_PIC_HEIGHT,
    S_PIC_RENDER,
    S_PIC_OK,
    S_SLOT_COUNT
};

static uint64_t vt_factory[28];
static uint64_t vt_decoder[14];
static uint64_t vt_frame[11];
static uint64_t vt_bitmap[11];
static uint64_t vt_lock[7];
static uint64_t vt_converter[10];
static uint64_t vt_scaler[9];
static uint64_t vt_clipper[9];
static uint64_t vt_stream[18];
static uint64_t vt_picture[18];
static int wic_vt_ready;

static uint64_t slot_va(unsigned s)
{
    return SS_WIC_SLOT_BASE + SS_WIC_SLOT_STEP * (uint64_t)s;
}

static void wic_vt_init(void)
{
    unsigned i;
    if (wic_vt_ready) return;

    for (i = 0; i < 28; i++) vt_factory[i] = slot_va(S_NOTIMPL);
    vt_factory[0] = slot_va(S_QI);
    vt_factory[1] = slot_va(S_ADDREF);
    vt_factory[2] = slot_va(S_RELEASE);
    vt_factory[3] = slot_va(S_FAC_DEC_FILE);
    vt_factory[4] = slot_va(S_FAC_DEC_STREAM);
    vt_factory[5] = slot_va(S_FAC_DEC_HANDLE);
    vt_factory[7] = slot_va(S_FAC_DEC_NEW);
    vt_factory[10] = slot_va(S_FAC_CONVERTER);
    vt_factory[11] = slot_va(S_FAC_SCALER);
    vt_factory[12] = slot_va(S_FAC_CLIPPER);
    vt_factory[14] = slot_va(S_FAC_STREAM);
    vt_factory[17] = slot_va(S_FAC_BITMAP);
    vt_factory[18] = slot_va(S_FAC_BITMAP_SRC);
    vt_factory[19] = slot_va(S_FAC_BITMAP_RECT);
    vt_factory[20] = slot_va(S_FAC_BITMAP_MEM);

    for (i = 0; i < 14; i++) vt_decoder[i] = slot_va(S_NOTIMPL);
    vt_decoder[0] = slot_va(S_QI);
    vt_decoder[1] = slot_va(S_ADDREF);
    vt_decoder[2] = slot_va(S_RELEASE);
    vt_decoder[3] = slot_va(S_DEC_CAP);
    vt_decoder[4] = slot_va(S_DEC_INIT);
    vt_decoder[5] = slot_va(S_DEC_FMT);
    vt_decoder[7] = slot_va(S_DEC_PALETTE);
    vt_decoder[8] = slot_va(S_DEC_META);
    vt_decoder[9] = slot_va(S_DEC_META);
    vt_decoder[10] = slot_va(S_DEC_COLORCTX);
    vt_decoder[11] = slot_va(S_DEC_THUMB);
    vt_decoder[12] = slot_va(S_DEC_FRAME_CNT);
    vt_decoder[13] = slot_va(S_DEC_GET_FRAME);

    vt_frame[0] = slot_va(S_QI);
    vt_frame[1] = slot_va(S_ADDREF);
    vt_frame[2] = slot_va(S_RELEASE);
    vt_frame[3] = slot_va(S_SRC_SIZE);
    vt_frame[4] = slot_va(S_SRC_PF);
    vt_frame[5] = slot_va(S_SRC_RES);
    vt_frame[6] = slot_va(S_SRC_PALETTE);
    vt_frame[7] = slot_va(S_SRC_COPY);
    vt_frame[8] = slot_va(S_DEC_META);
    vt_frame[9] = slot_va(S_DEC_COLORCTX);
    vt_frame[10] = slot_va(S_DEC_THUMB);

    vt_bitmap[0] = slot_va(S_QI);
    vt_bitmap[1] = slot_va(S_ADDREF);
    vt_bitmap[2] = slot_va(S_RELEASE);
    vt_bitmap[3] = slot_va(S_SRC_SIZE);
    vt_bitmap[4] = slot_va(S_SRC_PF);
    vt_bitmap[5] = slot_va(S_SRC_RES);
    vt_bitmap[6] = slot_va(S_SRC_PALETTE);
    vt_bitmap[7] = slot_va(S_SRC_COPY);
    vt_bitmap[8] = slot_va(S_BMP_LOCK);
    vt_bitmap[9] = slot_va(S_BMP_SET_PAL);
    vt_bitmap[10] = slot_va(S_BMP_SET_RES);

    vt_lock[0] = slot_va(S_QI);
    vt_lock[1] = slot_va(S_ADDREF);
    vt_lock[2] = slot_va(S_RELEASE);
    vt_lock[3] = slot_va(S_LCK_SIZE);
    vt_lock[4] = slot_va(S_LCK_STRIDE);
    vt_lock[5] = slot_va(S_LCK_PTR);
    vt_lock[6] = slot_va(S_LCK_PF);

    vt_converter[0] = slot_va(S_QI);
    vt_converter[1] = slot_va(S_ADDREF);
    vt_converter[2] = slot_va(S_RELEASE);
    vt_converter[3] = slot_va(S_SRC_SIZE);
    vt_converter[4] = slot_va(S_SRC_PF);
    vt_converter[5] = slot_va(S_SRC_RES);
    vt_converter[6] = slot_va(S_SRC_PALETTE);
    vt_converter[7] = slot_va(S_SRC_COPY);
    vt_converter[8] = slot_va(S_CVT_INIT);
    vt_converter[9] = slot_va(S_CVT_CAN);

    vt_scaler[0] = slot_va(S_QI);
    vt_scaler[1] = slot_va(S_ADDREF);
    vt_scaler[2] = slot_va(S_RELEASE);
    vt_scaler[3] = slot_va(S_SRC_SIZE);
    vt_scaler[4] = slot_va(S_SRC_PF);
    vt_scaler[5] = slot_va(S_SRC_RES);
    vt_scaler[6] = slot_va(S_SRC_PALETTE);
    vt_scaler[7] = slot_va(S_SRC_COPY);
    vt_scaler[8] = slot_va(S_SCL_INIT);

    vt_clipper[0] = slot_va(S_QI);
    vt_clipper[1] = slot_va(S_ADDREF);
    vt_clipper[2] = slot_va(S_RELEASE);
    vt_clipper[3] = slot_va(S_SRC_SIZE);
    vt_clipper[4] = slot_va(S_SRC_PF);
    vt_clipper[5] = slot_va(S_SRC_RES);
    vt_clipper[6] = slot_va(S_SRC_PALETTE);
    vt_clipper[7] = slot_va(S_SRC_COPY);
    vt_clipper[8] = slot_va(S_CLP_INIT);

    for (i = 0; i < 18; i++) vt_stream[i] = slot_va(S_NOTIMPL);
    vt_stream[0] = slot_va(S_QI);
    vt_stream[1] = slot_va(S_ADDREF);
    vt_stream[2] = slot_va(S_RELEASE);
    vt_stream[3] = slot_va(S_STM_READ);
    vt_stream[4] = slot_va(S_STM_WRITE);
    vt_stream[5] = slot_va(S_STM_SEEK);
    vt_stream[12] = slot_va(S_STM_STAT);
    vt_stream[14] = slot_va(S_STM_INIT_STREAM);
    vt_stream[15] = slot_va(S_STM_INIT_FILE);
    vt_stream[16] = slot_va(S_STM_INIT_MEM);
    vt_stream[17] = slot_va(S_STM_INIT_REGION);

    for (i = 0; i < 18; i++) vt_picture[i] = slot_va(S_NOTIMPL);
    vt_picture[0] = slot_va(S_QI);
    vt_picture[1] = slot_va(S_ADDREF);
    vt_picture[2] = slot_va(S_RELEASE);
    vt_picture[3] = slot_va(S_PIC_ZERO_U32);  /* get_Handle */
    vt_picture[4] = slot_va(S_PIC_ZERO_U32);  /* get_hPal */
    vt_picture[5] = slot_va(S_PIC_TYPE);      /* get_Type */
    vt_picture[6] = slot_va(S_PIC_WIDTH);     /* get_Width */
    vt_picture[7] = slot_va(S_PIC_HEIGHT);    /* get_Height */
    vt_picture[8] = slot_va(S_PIC_RENDER);    /* Render */
    vt_picture[9] = slot_va(S_PIC_OK);        /* set_hPal */
    vt_picture[10] = slot_va(S_PIC_ZERO_PTR); /* get_CurDC */
    vt_picture[12] = slot_va(S_PIC_ZERO_U32); /* get_KeepOriginalFormat */
    vt_picture[13] = slot_va(S_PIC_OK);       /* put_KeepOriginalFormat */
    vt_picture[14] = slot_va(S_PIC_OK);       /* PictureChanged */
    vt_picture[16] = slot_va(S_PIC_ZERO_U32); /* get_Attributes */
    vt_picture[17] = slot_va(S_PIC_OK);       /* SetHdc */

    wic_vt_ready = 1;
}

static wic_obj *wic_new(uint32_t kind, uint64_t *vt)
{
    wic_obj *o = calloc(1, sizeof *o);
    if (!o) return NULL;
    wic_vt_init();
    o->vtbl = (uint64_t)(uintptr_t)vt;
    o->magic = WIC_MAGIC;
    o->kind = kind;
    o->refs = 1;
    o->pf = PF_BGRA32;
    o->dpi_x = 96.0;
    o->dpi_y = 96.0;
    return o;
}

static wic_obj *wic_from_guest(uint64_t p)
{
    wic_obj *o;
    if (p == 0) return NULL;
    o = (wic_obj *)(uintptr_t)p;
    if (o->magic != WIC_MAGIC) return NULL;
    return o;
}

static int wic_is_our_stream(uint64_t p)
{
    uint64_t vt;
    if (p == 0) return 0;
    vt = ss_ld(p, 8);
    return vt == (uint64_t)(uintptr_t)vt_stream && ((wic_obj *)(uintptr_t)p)->magic == WIC_MAGIC;
}

static int wic_is_our_source(uint64_t p)
{
    uint64_t vt;
    if (p == 0) return 0;
    vt = ss_ld(p, 8);
    if (vt != (uint64_t)(uintptr_t)vt_frame &&
        vt != (uint64_t)(uintptr_t)vt_bitmap &&
        vt != (uint64_t)(uintptr_t)vt_converter &&
        vt != (uint64_t)(uintptr_t)vt_scaler &&
        vt != (uint64_t)(uintptr_t)vt_clipper) return 0;
    return ((wic_obj *)(uintptr_t)p)->magic == WIC_MAGIC;
}

/* ---- Pixel format conversion helpers ---- */
static void bgra_to_pf_row(const uint8_t *src_bgra, uint8_t *dst, uint32_t w, int dst_pf)
{
    uint32_t x;
    switch (dst_pf) {
    case PF_BGRA32:
        memcpy(dst, src_bgra, (size_t)w * 4u);
        break;
    case PF_PBGRA32:
        for (x = 0; x < w; x++) {
            uint32_t b = src_bgra[x * 4u], g = src_bgra[x * 4u + 1u], r = src_bgra[x * 4u + 2u], a = src_bgra[x * 4u + 3u];
            dst[x * 4u] = (uint8_t)((b * a + 127u) / 255u);
            dst[x * 4u + 1u] = (uint8_t)((g * a + 127u) / 255u);
            dst[x * 4u + 2u] = (uint8_t)((r * a + 127u) / 255u);
            dst[x * 4u + 3u] = (uint8_t)a;
        }
        break;
    case PF_BGR32:
        for (x = 0; x < w; x++) {
            dst[x * 4u] = src_bgra[x * 4u];
            dst[x * 4u + 1u] = src_bgra[x * 4u + 1u];
            dst[x * 4u + 2u] = src_bgra[x * 4u + 2u];
            dst[x * 4u + 3u] = 255u;
        }
        break;
    case PF_BGR24:
        for (x = 0; x < w; x++) {
            dst[x * 3u] = src_bgra[x * 4u];
            dst[x * 3u + 1u] = src_bgra[x * 4u + 1u];
            dst[x * 3u + 2u] = src_bgra[x * 4u + 2u];
        }
        break;
    case PF_RGB24:
        for (x = 0; x < w; x++) {
            dst[x * 3u] = src_bgra[x * 4u + 2u];
            dst[x * 3u + 1u] = src_bgra[x * 4u + 1u];
            dst[x * 3u + 2u] = src_bgra[x * 4u];
        }
        break;
    case PF_RGBA32:
        for (x = 0; x < w; x++) {
            dst[x * 4u] = src_bgra[x * 4u + 2u];
            dst[x * 4u + 1u] = src_bgra[x * 4u + 1u];
            dst[x * 4u + 2u] = src_bgra[x * 4u];
            dst[x * 4u + 3u] = src_bgra[x * 4u + 3u];
        }
        break;
    case PF_PRGBA32:
        for (x = 0; x < w; x++) {
            uint32_t b = src_bgra[x * 4u], g = src_bgra[x * 4u + 1u], r = src_bgra[x * 4u + 2u], a = src_bgra[x * 4u + 3u];
            dst[x * 4u] = (uint8_t)((r * a + 127u) / 255u);
            dst[x * 4u + 1u] = (uint8_t)((g * a + 127u) / 255u);
            dst[x * 4u + 2u] = (uint8_t)((b * a + 127u) / 255u);
            dst[x * 4u + 3u] = (uint8_t)a;
        }
        break;
    case PF_RGB32:
        for (x = 0; x < w; x++) {
            dst[x * 4u] = src_bgra[x * 4u + 2u];
            dst[x * 4u + 1u] = src_bgra[x * 4u + 1u];
            dst[x * 4u + 2u] = src_bgra[x * 4u];
            dst[x * 4u + 3u] = 255u;
        }
        break;
    case PF_GRAY8:
        for (x = 0; x < w; x++) {
            uint32_t b = src_bgra[x * 4u], g = src_bgra[x * 4u + 1u], r = src_bgra[x * 4u + 2u];
            dst[x] = (uint8_t)((r * 77u + g * 150u + b * 29u) >> 8);
        }
        break;
    default:
        memcpy(dst, src_bgra, (size_t)w * 4u);
        break;
    }
}

static void pf_to_bgra_row(const uint8_t *src, uint8_t *dst_bgra, uint32_t w, int src_pf)
{
    uint32_t x;
    switch (src_pf) {
    case PF_BGRA32:
        memcpy(dst_bgra, src, (size_t)w * 4u);
        break;
    case PF_PBGRA32:
        for (x = 0; x < w; x++) {
            uint32_t b = src[x * 4u], g = src[x * 4u + 1u], r = src[x * 4u + 2u], a = src[x * 4u + 3u];
            if (a == 0) {
                dst_bgra[x * 4u] = dst_bgra[x * 4u + 1u] = dst_bgra[x * 4u + 2u] = dst_bgra[x * 4u + 3u] = 0;
            } else {
                uint32_t ub = (b * 255u + a / 2u) / a;
                uint32_t ug = (g * 255u + a / 2u) / a;
                uint32_t ur = (r * 255u + a / 2u) / a;
                dst_bgra[x * 4u] = (uint8_t)(ub > 255u ? 255u : ub);
                dst_bgra[x * 4u + 1u] = (uint8_t)(ug > 255u ? 255u : ug);
                dst_bgra[x * 4u + 2u] = (uint8_t)(ur > 255u ? 255u : ur);
                dst_bgra[x * 4u + 3u] = (uint8_t)a;
            }
        }
        break;
    case PF_BGR32:
        for (x = 0; x < w; x++) {
            dst_bgra[x * 4u] = src[x * 4u];
            dst_bgra[x * 4u + 1u] = src[x * 4u + 1u];
            dst_bgra[x * 4u + 2u] = src[x * 4u + 2u];
            dst_bgra[x * 4u + 3u] = 255u;
        }
        break;
    case PF_BGR24:
        for (x = 0; x < w; x++) {
            dst_bgra[x * 4u] = src[x * 3u];
            dst_bgra[x * 4u + 1u] = src[x * 3u + 1u];
            dst_bgra[x * 4u + 2u] = src[x * 3u + 2u];
            dst_bgra[x * 4u + 3u] = 255u;
        }
        break;
    case PF_RGB24:
        for (x = 0; x < w; x++) {
            dst_bgra[x * 4u] = src[x * 3u + 2u];
            dst_bgra[x * 4u + 1u] = src[x * 3u + 1u];
            dst_bgra[x * 4u + 2u] = src[x * 3u];
            dst_bgra[x * 4u + 3u] = 255u;
        }
        break;
    case PF_RGBA32:
        for (x = 0; x < w; x++) {
            dst_bgra[x * 4u] = src[x * 4u + 2u];
            dst_bgra[x * 4u + 1u] = src[x * 4u + 1u];
            dst_bgra[x * 4u + 2u] = src[x * 4u];
            dst_bgra[x * 4u + 3u] = src[x * 4u + 3u];
        }
        break;
    case PF_PRGBA32:
        for (x = 0; x < w; x++) {
            uint32_t r = src[x * 4u], g = src[x * 4u + 1u], b = src[x * 4u + 2u], a = src[x * 4u + 3u];
            if (a == 0) {
                dst_bgra[x * 4u] = dst_bgra[x * 4u + 1u] = dst_bgra[x * 4u + 2u] = dst_bgra[x * 4u + 3u] = 0;
            } else {
                uint32_t ub = (b * 255u + a / 2u) / a;
                uint32_t ug = (g * 255u + a / 2u) / a;
                uint32_t ur = (r * 255u + a / 2u) / a;
                dst_bgra[x * 4u] = (uint8_t)(ub > 255u ? 255u : ub);
                dst_bgra[x * 4u + 1u] = (uint8_t)(ug > 255u ? 255u : ug);
                dst_bgra[x * 4u + 2u] = (uint8_t)(ur > 255u ? 255u : ur);
                dst_bgra[x * 4u + 3u] = (uint8_t)a;
            }
        }
        break;
    case PF_RGB32:
        for (x = 0; x < w; x++) {
            dst_bgra[x * 4u] = src[x * 4u + 2u];
            dst_bgra[x * 4u + 1u] = src[x * 4u + 1u];
            dst_bgra[x * 4u + 2u] = src[x * 4u];
            dst_bgra[x * 4u + 3u] = 255u;
        }
        break;
    case PF_GRAY8:
        for (x = 0; x < w; x++) {
            uint8_t v = src[x];
            dst_bgra[x * 4u] = v;
            dst_bgra[x * 4u + 1u] = v;
            dst_bgra[x * 4u + 2u] = v;
            dst_bgra[x * 4u + 3u] = 255u;
        }
        break;
    default:
        memcpy(dst_bgra, src, (size_t)w * 4u);
        break;
    }
}

/* ---- Read up to max_bytes (0 = all) from a guest COM IStream* (or our own IWICStream) ---- */
static uint8_t *read_com_stream_n(uint64_t pstream, size_t max_bytes, size_t *out_len)
{
    *out_len = 0;
    if (pstream == 0) return NULL;
    if (wic_is_our_stream(pstream)) {
        wic_obj *s = (wic_obj *)(uintptr_t)pstream;
        size_t avail = s->stream_pos < s->stream_len ? s->stream_len - s->stream_pos : 0;
        uint8_t *cp;
        if (max_bytes > 0 && avail > max_bytes) avail = max_bytes;
        if (avail == 0 || !s->stream_data) return NULL;
        cp = malloc(avail);
        if (!cp) return NULL;
        memcpy(cp, s->stream_data + s->stream_pos, avail);
        s->stream_pos += avail;
        *out_len = avail;
        return cp;
    }
    if (!ss_call_guest) return NULL;
    {
        uint64_t vtbl = ss_ld(pstream, 8);
        uint64_t fn_read = vtbl ? ss_ld(vtbl + 0x18u, 8) : 0;
        uint8_t *chunk, *acc = NULL;
        uint32_t *got_ptr;
        size_t len = 0, cap = 0;
        const size_t CHUNK = 65536u;
        const size_t MAX_STREAM = 64u * 1024u * 1024u;
        const size_t limit = (max_bytes > 0 && max_bytes < MAX_STREAM) ? max_bytes : MAX_STREAM;

        if (!fn_read) return NULL;
        chunk = malloc(CHUNK);
        got_ptr = malloc(sizeof(uint32_t));
        if (!chunk || !got_ptr) {
            free(chunk);
            free(got_ptr);
            return NULL;
        }
        for (;;) {
            int32_t hr;
            uint32_t got = 0;
            size_t want = CHUNK;
            if (max_bytes > 0) {
                if (len >= limit) break;
                if (limit - len < want) want = limit - len;
            }
            *got_ptr = 0;
            hr = (int32_t)(uint32_t)ss_call_guest(
                fn_read,
                pstream,
                (uint64_t)(uintptr_t)chunk,
                (uint64_t)want,
                (uint64_t)(uintptr_t)got_ptr
            );
            got = *got_ptr;
            if (hr < 0) {
                free(acc);
                free(chunk);
                free(got_ptr);
                return NULL;
            }
            if (got == 0) break;
            if (got > want) got = (uint32_t)want;
            if (len + got > MAX_STREAM) {
                free(acc);
                free(chunk);
                free(got_ptr);
                return NULL;
            }
            if (len + got > cap) {
                size_t ncap = cap ? cap * 2u : 65536u;
                uint8_t *nacc;
                while (ncap < len + got) ncap *= 2u;
                nacc = realloc(acc, ncap);
                if (!nacc) {
                    free(acc);
                    free(chunk);
                    free(got_ptr);
                    return NULL;
                }
                acc = nacc;
                cap = ncap;
            }
            memcpy(acc + len, chunk, got);
            len += got;
            if ((uint32_t)hr == HR_S_FALSE && got < want) break;
        }
        free(chunk);
        free(got_ptr);
        *out_len = len;
        return acc;
    }
}

static uint8_t *read_com_stream(uint64_t pstream, size_t *out_len)
{
    return read_com_stream_n(pstream, 0, out_len);
}

uint8_t *ss_wic_decode_stream(uint64_t stream, uint32_t *w, uint32_t *h)
{
    uint32_t fmt;
    uint8_t *px = NULL, *data;
    size_t len;

    if (!ss_rt_img_decode) return NULL;
    data = read_com_stream(stream, &len);
    if (!data || !len || len > 0x7FFFFFFFu || !ss_rt_img_decode(data, (uint32_t)len, w, h, &fmt, &px)) {
        free(px);
        px = NULL;
    }
    free(data);
    return px;
}

static wic_buf *decode_bytes_to_buf(const uint8_t *data, size_t len)
{
    uint32_t w = 0, h = 0, fmt = 0;
    uint8_t *px = NULL;
    if (!ss_rt_img_decode || !data || len == 0 || len > 0x7FFFFFFFu) return NULL;
    if (!ss_rt_img_decode(data, (uint32_t)len, &w, &h, &fmt, &px) || !px) return NULL;
    {
        wic_buf *b = wic_buf_new(w, h, fmt, px);
        if (!b) free(px);
        return b;
    }
}

/* Clone or extract a wic_buf from any IWICBitmapSource* (ours or guest-implemented). */
static wic_buf *extract_source_buf(uint64_t psrc, int *out_pf)
{
    if (out_pf) *out_pf = PF_BGRA32;
    if (psrc == 0) return NULL;
    if (wic_is_our_source(psrc)) {
        wic_obj *o = (wic_obj *)(uintptr_t)psrc;
        if (!o->buf) return NULL;
        if (out_pf) *out_pf = o->pf;
        return wic_buf_addref(o->buf);
    }
    if (!ss_call_guest) return NULL;
    return NULL;
}

static wic_buf *clone_buf(const wic_buf *src)
{
    size_t sz;
    uint8_t *cp;
    wic_buf *b;
    if (!src || !src->bgra) return NULL;
    sz = (size_t)src->w * (size_t)src->h * 4u;
    cp = malloc(sz ? sz : 1u);
    if (!cp) return NULL;
    memcpy(cp, src->bgra, sz);
    b = wic_buf_new(src->w, src->h, src->container_fmt, cp);
    if (!b) free(cp);
    return b;
}

static void wic_release_obj(wic_obj *o)
{
    if (!o || o->magic != WIC_MAGIC) return;
    if (--o->refs > 0) return;
    if (o->kind == WIC_KIND_LOCK) {
        if (o->lock_bmp && o->lock_bmp->buf && o->lock_bmp->buf->bgra && o->lock_ptr && (o->lock_flags & 2u)) {
            /* Sync written lock pixels back to bitmap's canonical BGRA buffer. */
            uint32_t y;
            for (y = 0; y < o->lock_h; y++) {
                const uint8_t *srow = o->lock_ptr + (size_t)y * (size_t)o->lock_stride;
                uint8_t *drow = o->lock_bmp->buf->bgra + ((size_t)(o->lock_y + y) * (size_t)o->lock_bmp->buf->w + (size_t)o->lock_x) * 4u;
                pf_to_bgra_row(srow, drow, o->lock_w, o->lock_bmp->pf);
            }
        }
        if (o->lock_owns_ptr) free(o->lock_ptr);
        if (o->lock_bmp) wic_release_obj(o->lock_bmp);
    }
    wic_buf_release(o->buf);
    free(o->native_px);
    if (o->stream_owns) free(o->stream_data);
    o->magic = 0;
    free(o);
}

/* ---- COM Method Implementations ---- */
static void m_qi(void)
{
    wic_obj *o = wic_from_guest(R[1]);
    uint64_t riid = R[2], ppv = R[8];
    int ok = 0;

    if (!o || !ppv) {
        R[0] = HR_E_POINTER;
        return;
    }
    ss_st(ppv, 8, 0);
    if (guid_eq(riid, GUID_IUNKNOWN)) ok = 1;
    switch (o->kind) {
    case WIC_KIND_FACTORY:
        if (guid_eq(riid, IID_WIC_FACTORY) || guid_eq(riid, IID_WIC_FACTORY2)) ok = 1;
        break;
    case WIC_KIND_DECODER:
        if (guid_eq(riid, IID_WIC_DECODER)) ok = 1;
        break;
    case WIC_KIND_FRAME:
        if (guid_eq(riid, IID_WIC_FRAME) || guid_eq(riid, IID_WIC_SOURCE)) ok = 1;
        break;
    case WIC_KIND_BITMAP:
        if (guid_eq(riid, IID_WIC_BITMAP) || guid_eq(riid, IID_WIC_SOURCE)) ok = 1;
        break;
    case WIC_KIND_LOCK:
        if (guid_eq(riid, IID_WIC_LOCK)) ok = 1;
        break;
    case WIC_KIND_CONVERTER:
        if (guid_eq(riid, IID_WIC_CONVERTER) || guid_eq(riid, IID_WIC_SOURCE)) ok = 1;
        break;
    case WIC_KIND_SCALER:
        if (guid_eq(riid, IID_WIC_SCALER) || guid_eq(riid, IID_WIC_SOURCE)) ok = 1;
        break;
    case WIC_KIND_CLIPPER:
        if (guid_eq(riid, IID_WIC_CLIPPER) || guid_eq(riid, IID_WIC_SOURCE)) ok = 1;
        break;
    case WIC_KIND_STREAM:
        if (guid_eq(riid, IID_WIC_STREAM) || guid_eq(riid, IID_ISTREAM) || guid_eq(riid, IID_ISEQSTREAM)) ok = 1;
        break;
    case WIC_KIND_PICTURE:
        if (guid_eq(riid, IID_IPICTURE)) ok = 1;
        break;
    default:
        break;
    }
    if (!ok) {
        R[0] = HR_E_NOINTERFACE;
        return;
    }
    o->refs++;
    ss_st(ppv, 8, R[1]);
    R[0] = HR_S_OK;
}

static void m_addref(void)
{
    wic_obj *o = wic_from_guest(R[1]);
    R[0] = o ? ++o->refs : 0;
}

static void m_release(void)
{
    wic_obj *o = wic_from_guest(R[1]);
    if (!o) {
        R[0] = 0;
        return;
    }
    uint32_t left = o->refs > 0 ? o->refs - 1u : 0;
    wic_release_obj(o);
    R[0] = left;
}

/* The decoder requires contiguous compressed input. For a streamed file only this
 * explicit decode/stream request reads a temporary buffer; the VFS node stays metadata-only. */
static int wic_path_bytes(const uint16_t *path, const uint8_t **data, uint64_t *size, uint8_t **owned)
{
    if (ss_vfs_peek_file && ss_vfs_peek_file(path, data, size)) return 1;
    if (!ss_vfs_path_read || !ss_vfs_path_read(path, 0, NULL, 0, size) || *size > 0x7FFFFFFFu) return 0;
    if (*size) {
        size_t n = (size_t)*size;
        uint8_t *p = malloc(n);
        if (!p || !ss_vfs_path_read(path, 0, p, n, size) || n != *size) { free(p); return 0; }
        *owned = p;
        *data = p;
    }
    return 1;
}

static void m_fac_dec_file(void)
{
    uint64_t wname = R[2], ppdec = ss_arg(6);
    const uint8_t *data = NULL;
    uint8_t *owned = NULL;
    uint64_t sz = 0;
    wic_buf *b;
    wic_obj *dec;

    if (!ppdec) { R[0] = HR_E_POINTER; return; }
    ss_st(ppdec, 8, 0);
    if (!wname || !wic_path_bytes((const uint16_t *)(uintptr_t)wname, &data, &sz, &owned)) {
        R[0] = HR_STG_E_FILENOTFOUND;
        return;
    }
    b = decode_bytes_to_buf(data, (size_t)sz);
    free(owned);
    if (!b) { R[0] = HR_WINCODEC_ERR_COMPONENTNOTFND; return; }
    dec = wic_new(WIC_KIND_DECODER, vt_decoder);
    if (!dec) { wic_buf_release(b); R[0] = HR_E_OUTOFMEMORY; return; }
    dec->buf = b;
    ss_st(ppdec, 8, (uint64_t)(uintptr_t)dec);
    R[0] = HR_S_OK;
}

static void m_fac_dec_stream(void)
{
    uint64_t pstream = R[2], ppdec = ss_arg(5);
    size_t len = 0;
    uint8_t *bytes;
    wic_buf *b;
    wic_obj *dec;

    if (!ppdec) { R[0] = HR_E_POINTER; return; }
    ss_st(ppdec, 8, 0);
    bytes = read_com_stream(pstream, &len);
    if (!bytes || len == 0) {
        free(bytes);
        R[0] = HR_WINCODEC_ERR_COMPONENTNOTFND;
        return;
    }
    b = decode_bytes_to_buf(bytes, len);
    free(bytes);
    if (!b) { R[0] = HR_WINCODEC_ERR_COMPONENTNOTFND; return; }
    dec = wic_new(WIC_KIND_DECODER, vt_decoder);
    if (!dec) { wic_buf_release(b); R[0] = HR_E_OUTOFMEMORY; return; }
    dec->buf = b;
    ss_st(ppdec, 8, (uint64_t)(uintptr_t)dec);
    R[0] = HR_S_OK;
}

static void m_fac_dec_handle(void)
{
    uint64_t hfile = R[2], ppdec = ss_arg(5);
    const uint8_t *data = NULL;
    uint64_t sz = 0;
    unsigned rd = 0, wr = 0;
    uint8_t *owned = NULL;
    wic_buf *b;
    wic_obj *dec;

    if (!ppdec) { R[0] = HR_E_POINTER; return; }
    ss_st(ppdec, 8, 0);
    if (!ss_vfs_file_info("CreateDecoderFromFileHandle", hfile, &data, &sz, &rd, &wr) || !sz || sz > 0x7FFFFFFFu) {
        R[0] = HR_E_INVALIDARG;
        return;
    }
    if (!data) {
        owned = malloc((size_t)sz);
        if (!owned || !ss_vfs_file_read_at || !ss_vfs_file_read_at("CreateDecoderFromFileHandle", hfile, 0, owned, (size_t)sz)) {
            free(owned);
            R[0] = HR_E_FAIL;
            return;
        }
        data = owned;
    }
    b = decode_bytes_to_buf(data, (size_t)sz);
    free(owned);
    if (!b) { R[0] = HR_WINCODEC_ERR_COMPONENTNOTFND; return; }
    dec = wic_new(WIC_KIND_DECODER, vt_decoder);
    if (!dec) { wic_buf_release(b); R[0] = HR_E_OUTOFMEMORY; return; }
    dec->buf = b;
    ss_st(ppdec, 8, (uint64_t)(uintptr_t)dec);
    R[0] = HR_S_OK;
}

static void m_fac_dec_new(void)
{
    uint64_t ppdec = R[9];
    wic_obj *dec;
    if (!ppdec) { R[0] = HR_E_POINTER; return; }
    dec = wic_new(WIC_KIND_DECODER, vt_decoder);
    if (!dec) { ss_st(ppdec, 8, 0); R[0] = HR_E_OUTOFMEMORY; return; }
    ss_st(ppdec, 8, (uint64_t)(uintptr_t)dec);
    R[0] = HR_S_OK;
}

static void m_fac_simple(uint32_t kind, uint64_t *vt, uint64_t ppout)
{
    wic_obj *o;
    if (!ppout) { R[0] = HR_E_POINTER; return; }
    o = wic_new(kind, vt);
    if (!o) { ss_st(ppout, 8, 0); R[0] = HR_E_OUTOFMEMORY; return; }
    ss_st(ppout, 8, (uint64_t)(uintptr_t)o);
    R[0] = HR_S_OK;
}

static void m_fac_bitmap(void)
{
    uint32_t w = (uint32_t)R[2], h = (uint32_t)R[8];
    uint64_t pguid = R[9], ppbmp = ss_arg(6);
    int pf;
    uint8_t *px;
    wic_buf *b;
    wic_obj *bmp;

    if (!ppbmp) { R[0] = HR_E_POINTER; return; }
    ss_st(ppbmp, 8, 0);
    if (w == 0 || h == 0 || w > 32768u || h > 32768u || (uint64_t)w * (uint64_t)h > 64u * 1024u * 1024u) {
        R[0] = HR_E_INVALIDARG;
        return;
    }
    pf = parse_pf(pguid);
    if (pf < 0) pf = PF_BGRA32;
    px = calloc((size_t)w * (size_t)h, 4u);
    if (!px) { R[0] = HR_E_OUTOFMEMORY; return; }
    b = wic_buf_new(w, h, 0, px);
    bmp = b ? wic_new(WIC_KIND_BITMAP, vt_bitmap) : NULL;
    if (!bmp) {
        if (b) wic_buf_release(b); else free(px);
        R[0] = HR_E_OUTOFMEMORY;
        return;
    }
    bmp->buf = b;
    bmp->pf = pf;
    ss_st(ppbmp, 8, (uint64_t)(uintptr_t)bmp);
    R[0] = HR_S_OK;
}

static void m_fac_bitmap_src(void)
{
    uint64_t psrc = R[2], ppbmp = R[9];
    int pf = PF_BGRA32;
    wic_buf *sb, *cb;
    wic_obj *bmp;

    if (!ppbmp) { R[0] = HR_E_POINTER; return; }
    ss_st(ppbmp, 8, 0);
    sb = extract_source_buf(psrc, &pf);
    if (!sb) { R[0] = HR_E_INVALIDARG; return; }
    cb = clone_buf(sb);
    wic_buf_release(sb);
    if (!cb) { R[0] = HR_E_OUTOFMEMORY; return; }
    bmp = wic_new(WIC_KIND_BITMAP, vt_bitmap);
    if (!bmp) { wic_buf_release(cb); R[0] = HR_E_OUTOFMEMORY; return; }
    bmp->buf = cb;
    bmp->pf = pf;
    ss_st(ppbmp, 8, (uint64_t)(uintptr_t)bmp);
    R[0] = HR_S_OK;
}

static void m_fac_bitmap_rect(void)
{
    uint64_t psrc = R[2], ppbmp = ss_arg(7);
    uint32_t rx = (uint32_t)R[8], ry = (uint32_t)R[9], rw = (uint32_t)ss_arg(5), rh = (uint32_t)ss_arg(6);
    int pf = PF_BGRA32;
    wic_buf *sb, *nb;
    uint8_t *px;
    wic_obj *bmp;
    uint32_t y;

    if (!ppbmp) { R[0] = HR_E_POINTER; return; }
    ss_st(ppbmp, 8, 0);
    sb = extract_source_buf(psrc, &pf);
    if (!sb || rw == 0 || rh == 0 || rx >= sb->w || ry >= sb->h || rx + rw > sb->w || ry + rh > sb->h) {
        wic_buf_release(sb);
        R[0] = HR_E_INVALIDARG;
        return;
    }
    px = malloc((size_t)rw * (size_t)rh * 4u);
    if (!px) { wic_buf_release(sb); R[0] = HR_E_OUTOFMEMORY; return; }
    for (y = 0; y < rh; y++) {
        memcpy(px + (size_t)y * (size_t)rw * 4u, sb->bgra + ((size_t)(ry + y) * (size_t)sb->w + (size_t)rx) * 4u, (size_t)rw * 4u);
    }
    nb = wic_buf_new(rw, rh, sb->container_fmt, px);
    wic_buf_release(sb);
    bmp = nb ? wic_new(WIC_KIND_BITMAP, vt_bitmap) : NULL;
    if (!bmp) {
        if (nb) wic_buf_release(nb); else free(px);
        R[0] = HR_E_OUTOFMEMORY;
        return;
    }
    bmp->buf = nb;
    bmp->pf = pf;
    ss_st(ppbmp, 8, (uint64_t)(uintptr_t)bmp);
    R[0] = HR_S_OK;
}

static void m_fac_bitmap_mem(void)
{
    /* CreateBitmapFromMemory(this rcx, uiWidth edx, uiHeight r8d, pixelFormat r9, cbStride [5], cbBufferSize [6], pbBuffer [7], ppIBitmap [8]) */
    uint32_t w = (uint32_t)R[2], h = (uint32_t)R[8];
    uint64_t pguid = R[9], pbuf = ss_arg(7), ppbmp = ss_arg(8);
    uint32_t stride = (uint32_t)ss_arg(5), cbsz = (uint32_t)ss_arg(6);
    int pf;
    uint32_t bpp, y;
    uint8_t *px, *tmp;
    wic_buf *b;
    wic_obj *bmp;

    if (!ppbmp) { R[0] = HR_E_POINTER; return; }
    ss_st(ppbmp, 8, 0);
    pf = parse_pf(pguid);
    if (pf < 0) pf = PF_BGRA32;
    bpp = pf_bpp(pf);
    if (w == 0 || h == 0 || w > 32768u || h > 32768u || (uint64_t)w * (uint64_t)h > 64u * 1024u * 1024u ||
        !pbuf || stride < w * bpp || (uint64_t)stride * (uint64_t)(h - 1u) + (uint64_t)w * bpp > (uint64_t)cbsz) {
        R[0] = HR_E_INVALIDARG;
        return;
    }
    px = malloc((size_t)w * (size_t)h * 4u);
    tmp = malloc((size_t)w * (size_t)bpp);
    if (!px || !tmp) { free(px); free(tmp); R[0] = HR_E_OUTOFMEMORY; return; }
    for (y = 0; y < h; y++) {
        uint32_t k, rbytes = w * bpp;
        uint64_t row_va = pbuf + (uint64_t)y * (uint64_t)stride;
        for (k = 0; k < rbytes; k++) tmp[k] = (uint8_t)ss_ld(row_va + k, 1);
        pf_to_bgra_row(tmp, px + (size_t)y * (size_t)w * 4u, w, pf);
    }
    free(tmp);
    b = wic_buf_new(w, h, 0, px);
    bmp = b ? wic_new(WIC_KIND_BITMAP, vt_bitmap) : NULL;
    if (!bmp) {
        if (b) wic_buf_release(b); else free(px);
        R[0] = HR_E_OUTOFMEMORY;
        return;
    }
    bmp->buf = b;
    bmp->pf = pf;
    ss_st(ppbmp, 8, (uint64_t)(uintptr_t)bmp);
    R[0] = HR_S_OK;
}

static void m_dec_cap(void)
{
    uint64_t pcap = R[8];
    if (pcap) ss_st(pcap, 4, 0x1Fu);
    R[0] = HR_S_OK;
}

static void m_dec_init(void)
{
    wic_obj *o = wic_from_guest(R[1]);
    uint64_t pstream = R[2];
    size_t len = 0;
    uint8_t *bytes;
    wic_buf *b;

    if (!o) { R[0] = HR_E_INVALIDARG; return; }
    bytes = read_com_stream(pstream, &len);
    if (!bytes || len == 0) { free(bytes); R[0] = HR_WINCODEC_ERR_COMPONENTNOTFND; return; }
    b = decode_bytes_to_buf(bytes, len);
    free(bytes);
    if (!b) { R[0] = HR_WINCODEC_ERR_COMPONENTNOTFND; return; }
    wic_buf_release(o->buf);
    o->buf = b;
    R[0] = HR_S_OK;
}

static void m_dec_fmt(void)
{
    wic_obj *o = wic_from_guest(R[1]);
    uint64_t pguid = R[2];
    if (!o || !pguid) { R[0] = HR_E_POINTER; return; }
    if (!o->buf) { R[0] = HR_WINCODEC_ERR_WRONGSTATE; return; }
    switch (o->buf->container_fmt) {
    case 1: guid_write(pguid, GUID_CONTAINER_PNG); break;
    case 2: guid_write(pguid, GUID_CONTAINER_JPEG); break;
    default: guid_write(pguid, GUID_CONTAINER_BMP); break;
    }
    R[0] = HR_S_OK;
}

static void m_dec_frame_cnt(void)
{
    wic_obj *o = wic_from_guest(R[1]);
    uint64_t pcnt = R[2];
    if (!pcnt) { R[0] = HR_E_POINTER; return; }
    ss_st(pcnt, 4, (o && o->buf) ? 1u : 0u);
    R[0] = HR_S_OK;
}

static void m_dec_get_frame(void)
{
    wic_obj *o = wic_from_guest(R[1]);
    uint32_t idx = (uint32_t)R[2];
    uint64_t ppframe = R[8];
    wic_obj *fr;

    if (!ppframe) { R[0] = HR_E_POINTER; return; }
    ss_st(ppframe, 8, 0);
    if (!o || !o->buf || idx != 0) { R[0] = HR_E_INVALIDARG; return; }
    fr = wic_new(WIC_KIND_FRAME, vt_frame);
    if (!fr) { R[0] = HR_E_OUTOFMEMORY; return; }
    fr->buf = wic_buf_addref(o->buf);
    fr->pf = PF_BGRA32;
    ss_st(ppframe, 8, (uint64_t)(uintptr_t)fr);
    R[0] = HR_S_OK;
}

static void m_src_size(void)
{
    wic_obj *o = wic_from_guest(R[1]);
    uint64_t pw = R[2], ph = R[8];
    if (!o || !o->buf) { R[0] = HR_WINCODEC_ERR_WRONGSTATE; return; }
    if (pw) ss_st(pw, 4, o->buf->w);
    if (ph) ss_st(ph, 4, o->buf->h);
    R[0] = HR_S_OK;
}

static void m_src_pf(void)
{
    wic_obj *o = wic_from_guest(R[1]);
    uint64_t pguid = R[2];
    if (!o || !pguid) { R[0] = HR_E_POINTER; return; }
    guid_write(pguid, PF_GUIDS[o->pf >= 0 && o->pf < PF_COUNT ? o->pf : PF_BGRA32]);
    R[0] = HR_S_OK;
}

static void m_src_res(void)
{
    wic_obj *o = wic_from_guest(R[1]);
    uint64_t px = R[2], py = R[8];
    uint64_t bx, by;
    if (!o) { R[0] = HR_E_INVALIDARG; return; }
    memcpy(&bx, &o->dpi_x, 8);
    memcpy(&by, &o->dpi_y, 8);
    if (px) ss_st(px, 8, bx);
    if (py) ss_st(py, 8, by);
    R[0] = HR_S_OK;
}

static void m_src_copy(void)
{
    /* CopyPixels(this rcx, const WICRect *prc rdx, UINT cbStride r8d, UINT cbBufferSize r9d, BYTE *pbBuffer [5]) */
    wic_obj *o = wic_from_guest(R[1]);
    uint64_t prc = R[2], pbuf = ss_arg(5);
    uint32_t stride = (uint32_t)R[8], cbsz = (uint32_t)R[9];
    uint32_t rx = 0, ry = 0, rw, rh, bpp, y;
    uint8_t *tmp;

    if (!o || !o->buf || !o->buf->bgra) { R[0] = HR_WINCODEC_ERR_WRONGSTATE; return; }
    if (!pbuf) { R[0] = HR_E_POINTER; return; }
    rw = o->buf->w;
    rh = o->buf->h;
    if (prc != 0) {
        int32_t ix = (int32_t)(uint32_t)ss_ld(prc, 4);
        int32_t iy = (int32_t)(uint32_t)ss_ld(prc + 4u, 4);
        int32_t iw = (int32_t)(uint32_t)ss_ld(prc + 8u, 4);
        int32_t ih = (int32_t)(uint32_t)ss_ld(prc + 12u, 4);
        if (ix < 0 || iy < 0 || iw <= 0 || ih <= 0 ||
            (uint32_t)ix + (uint32_t)iw > o->buf->w || (uint32_t)iy + (uint32_t)ih > o->buf->h) {
            R[0] = HR_E_INVALIDARG;
            return;
        }
        rx = (uint32_t)ix;
        ry = (uint32_t)iy;
        rw = (uint32_t)iw;
        rh = (uint32_t)ih;
    }
    bpp = pf_bpp(o->pf);
    if (stride < rw * bpp || (uint64_t)stride * (uint64_t)(rh - 1u) + (uint64_t)rw * bpp > (uint64_t)cbsz) {
        R[0] = HR_WINCODEC_ERR_INSUFFICIENTBUF;
        return;
    }
    tmp = malloc((size_t)rw * (size_t)bpp);
    if (!tmp) { R[0] = HR_E_OUTOFMEMORY; return; }
    for (y = 0; y < rh; y++) {
        const uint8_t *srow = o->buf->bgra + ((size_t)(ry + y) * (size_t)o->buf->w + (size_t)rx) * 4u;
        uint32_t k, rbytes = rw * bpp;
        uint64_t dst_va = pbuf + (uint64_t)y * (uint64_t)stride;
        bgra_to_pf_row(srow, tmp, rw, o->pf);
        for (k = 0; k < rbytes; k++) ss_st(dst_va + k, 1, tmp[k]);
    }
    free(tmp);
    R[0] = HR_S_OK;
}

static void m_bmp_lock(void)
{
    /* Lock(this rcx, const WICRect *prcLock rdx, DWORD flags r8d, IWICBitmapLock **ppILock r9) */
    wic_obj *bmp = wic_from_guest(R[1]);
    uint64_t prc = R[2], pplock = R[9];
    uint32_t flags = (uint32_t)R[8];
    uint32_t rx = 0, ry = 0, rw, rh, bpp, stride, y;
    uint8_t *ptr;
    wic_obj *lk;

    if (!pplock) { R[0] = HR_E_POINTER; return; }
    ss_st(pplock, 8, 0);
    if (!bmp || !bmp->buf || !bmp->buf->bgra) { R[0] = HR_WINCODEC_ERR_WRONGSTATE; return; }
    rw = bmp->buf->w;
    rh = bmp->buf->h;
    if (prc != 0) {
        int32_t ix = (int32_t)(uint32_t)ss_ld(prc, 4);
        int32_t iy = (int32_t)(uint32_t)ss_ld(prc + 4u, 4);
        int32_t iw = (int32_t)(uint32_t)ss_ld(prc + 8u, 4);
        int32_t ih = (int32_t)(uint32_t)ss_ld(prc + 12u, 4);
        if (ix < 0 || iy < 0 || iw <= 0 || ih <= 0 ||
            (uint32_t)ix + (uint32_t)iw > bmp->buf->w || (uint32_t)iy + (uint32_t)ih > bmp->buf->h) {
            R[0] = HR_E_INVALIDARG;
            return;
        }
        rx = (uint32_t)ix; ry = (uint32_t)iy; rw = (uint32_t)iw; rh = (uint32_t)ih;
    }
    bpp = pf_bpp(bmp->pf);
    stride = rw * bpp;
    lk = wic_new(WIC_KIND_LOCK, vt_lock);
    if (!lk) { R[0] = HR_E_OUTOFMEMORY; return; }
    if (bmp->pf == PF_BGRA32 && rx == 0 && ry == 0 && rw == bmp->buf->w && rh == bmp->buf->h) {
        ptr = bmp->buf->bgra;
        lk->lock_owns_ptr = 0;
    } else {
        ptr = malloc((size_t)stride * (size_t)rh);
        if (!ptr) { free(lk); R[0] = HR_E_OUTOFMEMORY; return; }
        for (y = 0; y < rh; y++) {
            const uint8_t *srow = bmp->buf->bgra + ((size_t)(ry + y) * (size_t)bmp->buf->w + (size_t)rx) * 4u;
            bgra_to_pf_row(srow, ptr + (size_t)y * (size_t)stride, rw, bmp->pf);
        }
        lk->lock_owns_ptr = 1;
    }
    bmp->refs++;
    lk->lock_bmp = bmp;
    lk->lock_x = rx;
    lk->lock_y = ry;
    lk->lock_w = rw;
    lk->lock_h = rh;
    lk->lock_stride = stride;
    lk->lock_flags = flags;
    lk->lock_ptr = ptr;
    lk->pf = bmp->pf;
    ss_st(pplock, 8, (uint64_t)(uintptr_t)lk);
    R[0] = HR_S_OK;
}

static void m_bmp_set_res(void)
{
    wic_obj *bmp = wic_from_guest(R[1]);
    if (bmp) {
        const uint8_t *x = (const uint8_t *)ss_xmm_state_ptr();
        double dx = 96.0, dy = 96.0;
        if (x) {
            memcpy(&dx, x + 16u, 8);
            memcpy(&dy, x + 32u, 8);
        }
        if (dx > 0.0) bmp->dpi_x = dx;
        if (dy > 0.0) bmp->dpi_y = dy;
    }
    R[0] = HR_S_OK;
}

static void m_lck_size(void)
{
    wic_obj *lk = wic_from_guest(R[1]);
    if (!lk) { R[0] = HR_E_INVALIDARG; return; }
    if (R[2]) ss_st(R[2], 4, lk->lock_w);
    if (R[8]) ss_st(R[8], 4, lk->lock_h);
    R[0] = HR_S_OK;
}

static void m_lck_stride(void)
{
    wic_obj *lk = wic_from_guest(R[1]);
    if (!lk || !R[2]) { R[0] = HR_E_POINTER; return; }
    ss_st(R[2], 4, lk->lock_stride);
    R[0] = HR_S_OK;
}

static void m_lck_ptr(void)
{
    wic_obj *lk = wic_from_guest(R[1]);
    if (!lk || !R[2] || !R[8]) { R[0] = HR_E_POINTER; return; }
    ss_st(R[2], 4, (uint64_t)lk->lock_stride * (uint64_t)lk->lock_h);
    ss_st(R[8], 8, (uint64_t)(uintptr_t)lk->lock_ptr);
    R[0] = HR_S_OK;
}

static void m_cvt_init(void)
{
    /* Initialize(this rcx, pISource rdx, dstFormat r8, dither r9d, pIPalette [5], alphaThresh [6], palTranslate [7]) */
    wic_obj *o = wic_from_guest(R[1]);
    uint64_t psrc = R[2], pguid = R[8];
    int dst_pf, src_pf = PF_BGRA32;
    wic_buf *sb;

    if (!o) { R[0] = HR_E_INVALIDARG; return; }
    dst_pf = parse_pf(pguid);
    if (dst_pf < 0) dst_pf = PF_BGRA32;
    sb = extract_source_buf(psrc, &src_pf);
    if (!sb) { R[0] = HR_E_INVALIDARG; return; }
    wic_buf_release(o->buf);
    o->buf = sb;
    o->pf = dst_pf;
    R[0] = HR_S_OK;
}

static void m_cvt_can(void)
{
    uint64_t pcan = R[9];
    if (!pcan) { R[0] = HR_E_POINTER; return; }
    ss_st(pcan, 4, 1u);
    R[0] = HR_S_OK;
}

static void m_scl_init(void)
{
    /* Initialize(this rcx, pISource rdx, uiWidth r8d, uiHeight r9d, mode [5]) */
    wic_obj *o = wic_from_guest(R[1]);
    uint64_t psrc = R[2];
    uint32_t dw = (uint32_t)R[8], dh = (uint32_t)R[9];
    int pf = PF_BGRA32;
    wic_buf *sb, *nb;
    uint8_t *px;
    uint32_t y, x;

    if (!o || dw == 0 || dh == 0 || dw > 32768u || dh > 32768u || (uint64_t)dw * (uint64_t)dh > 64u * 1024u * 1024u) {
        R[0] = HR_E_INVALIDARG;
        return;
    }
    sb = extract_source_buf(psrc, &pf);
    if (!sb || !sb->bgra) { R[0] = HR_E_INVALIDARG; return; }
    px = malloc((size_t)dw * (size_t)dh * 4u);
    if (!px) { wic_buf_release(sb); R[0] = HR_E_OUTOFMEMORY; return; }
    /* Bilinear resample in straight BGRA32 */
    for (y = 0; y < dh; y++) {
        double fy = ((double)y + 0.5) * (double)sb->h / (double)dh - 0.5;
        int y0, y1;
        double wy;
        if (fy < 0.0) fy = 0.0;
        y0 = (int)fy;
        y1 = y0 + 1;
        if (y0 >= (int)sb->h) y0 = (int)sb->h - 1;
        if (y1 >= (int)sb->h) y1 = (int)sb->h - 1;
        wy = fy - (double)y0;
        if (wy < 0.0) wy = 0.0;
        if (wy > 1.0) wy = 1.0;
        for (x = 0; x < dw; x++) {
            double fx = ((double)x + 0.5) * (double)sb->w / (double)dw - 0.5;
            int x0, x1;
            double wx;
            unsigned c;
            if (fx < 0.0) fx = 0.0;
            x0 = (int)fx;
            x1 = x0 + 1;
            if (x0 >= (int)sb->w) x0 = (int)sb->w - 1;
            if (x1 >= (int)sb->w) x1 = (int)sb->w - 1;
            wx = fx - (double)x0;
            if (wx < 0.0) wx = 0.0;
            if (wx > 1.0) wx = 1.0;
            {
                const uint8_t *p00 = sb->bgra + ((size_t)y0 * (size_t)sb->w + (size_t)x0) * 4u;
                const uint8_t *p10 = sb->bgra + ((size_t)y0 * (size_t)sb->w + (size_t)x1) * 4u;
                const uint8_t *p01 = sb->bgra + ((size_t)y1 * (size_t)sb->w + (size_t)x0) * 4u;
                const uint8_t *p11 = sb->bgra + ((size_t)y1 * (size_t)sb->w + (size_t)x1) * 4u;
                uint8_t *dst = px + ((size_t)y * (size_t)dw + (size_t)x) * 4u;
                for (c = 0; c < 4u; c++) {
                    double top = (double)p00[c] * (1.0 - wx) + (double)p10[c] * wx;
                    double bot = (double)p01[c] * (1.0 - wx) + (double)p11[c] * wx;
                    int val = (int)(top * (1.0 - wy) + bot * wy + 0.5);
                    if (val < 0) val = 0;
                    if (val > 255) val = 255;
                    dst[c] = (uint8_t)val;
                }
            }
        }
    }
    nb = wic_buf_new(dw, dh, sb->container_fmt, px);
    wic_buf_release(sb);
    if (!nb) { free(px); R[0] = HR_E_OUTOFMEMORY; return; }
    wic_buf_release(o->buf);
    o->buf = nb;
    o->pf = pf;
    R[0] = HR_S_OK;
}

static void m_clp_init(void)
{
    /* Initialize(this rcx, pISource rdx, const WICRect *prc r8) */
    wic_obj *o = wic_from_guest(R[1]);
    uint64_t psrc = R[2], prc = R[8];
    int pf = PF_BGRA32;
    wic_buf *sb, *nb;
    uint32_t rx, ry, rw, rh, y;
    uint8_t *px;

    if (!o || !prc) { R[0] = HR_E_INVALIDARG; return; }
    sb = extract_source_buf(psrc, &pf);
    if (!sb || !sb->bgra) { R[0] = HR_E_INVALIDARG; return; }
    {
        int32_t ix = (int32_t)(uint32_t)ss_ld(prc, 4);
        int32_t iy = (int32_t)(uint32_t)ss_ld(prc + 4u, 4);
        int32_t iw = (int32_t)(uint32_t)ss_ld(prc + 8u, 4);
        int32_t ih = (int32_t)(uint32_t)ss_ld(prc + 12u, 4);
        if (ix < 0 || iy < 0 || iw <= 0 || ih <= 0 ||
            (uint32_t)ix + (uint32_t)iw > sb->w || (uint32_t)iy + (uint32_t)ih > sb->h) {
            wic_buf_release(sb);
            R[0] = HR_E_INVALIDARG;
            return;
        }
        rx = (uint32_t)ix; ry = (uint32_t)iy; rw = (uint32_t)iw; rh = (uint32_t)ih;
    }
    px = malloc((size_t)rw * (size_t)rh * 4u);
    if (!px) { wic_buf_release(sb); R[0] = HR_E_OUTOFMEMORY; return; }
    for (y = 0; y < rh; y++) {
        memcpy(px + (size_t)y * (size_t)rw * 4u, sb->bgra + ((size_t)(ry + y) * (size_t)sb->w + (size_t)rx) * 4u, (size_t)rw * 4u);
    }
    nb = wic_buf_new(rw, rh, sb->container_fmt, px);
    wic_buf_release(sb);
    if (!nb) { free(px); R[0] = HR_E_OUTOFMEMORY; return; }
    wic_buf_release(o->buf);
    o->buf = nb;
    o->pf = pf;
    R[0] = HR_S_OK;
}

/* ---- IWICStream methods ---- */
static void m_stm_read(void)
{
    wic_obj *s = wic_from_guest(R[1]);
    uint64_t pv = R[2], pcb = R[9];
    uint32_t cb = (uint32_t)R[8], got = 0, k;

    if (!s || !pv) { R[0] = HR_E_POINTER; return; }
    if (s->stream_data && s->stream_pos < s->stream_len) {
        size_t avail = s->stream_len - s->stream_pos;
        got = (uint32_t)(avail < cb ? avail : cb);
        for (k = 0; k < got; k++) ss_st(pv + k, 1, s->stream_data[s->stream_pos + k]);
        s->stream_pos += got;
    }
    if (pcb) ss_st(pcb, 4, got);
    R[0] = got == cb ? HR_S_OK : HR_S_FALSE;
}

static void m_stm_seek(void)
{
    wic_obj *s = wic_from_guest(R[1]);
    int64_t mv = (int64_t)R[2];
    uint32_t orig = (uint32_t)R[8];
    uint64_t pnew = R[9];
    int64_t base = 0, next;

    if (!s) { R[0] = HR_E_INVALIDARG; return; }
    if (orig == 1u) base = (int64_t)s->stream_pos;
    else if (orig == 2u) base = (int64_t)s->stream_len;
    next = base + mv;
    if (next < 0) next = 0;
    if ((uint64_t)next > s->stream_len) next = (int64_t)s->stream_len;
    s->stream_pos = (size_t)next;
    if (pnew) ss_st(pnew, 8, (uint64_t)s->stream_pos);
    R[0] = HR_S_OK;
}

static void m_stm_stat(void)
{
    wic_obj *s = wic_from_guest(R[1]);
    uint64_t pstat = R[2];
    unsigned i;
    if (!s || !pstat) { R[0] = HR_E_POINTER; return; }
    for (i = 0; i < 80u; i++) ss_st(pstat + i, 1, 0);
    ss_st(pstat + 8u, 4, 2u); /* STGTY_STREAM */
    ss_st(pstat + 16u, 8, (uint64_t)s->stream_len);
    R[0] = HR_S_OK;
}

static void m_stm_init_stream(void)
{
    wic_obj *s = wic_from_guest(R[1]);
    size_t len = 0;
    uint8_t *bytes;
    if (!s) { R[0] = HR_E_INVALIDARG; return; }
    bytes = read_com_stream(R[2], &len);
    if (!bytes) { R[0] = HR_E_FAIL; return; }
    if (s->stream_owns) free(s->stream_data);
    s->stream_data = bytes;
    s->stream_len = len;
    s->stream_pos = 0;
    s->stream_owns = 1;
    R[0] = HR_S_OK;
}

static void m_stm_init_file(void)
{
    wic_obj *s = wic_from_guest(R[1]);
    uint64_t wname = R[2];
    const uint8_t *data = NULL;
    uint64_t sz = 0;
    uint8_t *cp = NULL;

    if (!s || !wname || !wic_path_bytes((const uint16_t *)(uintptr_t)wname, &data, &sz, &cp)) {
        R[0] = HR_STG_E_FILENOTFOUND;
        return;
    }
    if (!cp) {
        cp = malloc((size_t)(sz ? sz : 1u));
        if (!cp) { R[0] = HR_E_OUTOFMEMORY; return; }
        if (sz) memcpy(cp, data, (size_t)sz);
    }
    if (s->stream_owns) free(s->stream_data);
    s->stream_data = cp;
    s->stream_len = (size_t)sz;
    s->stream_pos = 0;
    s->stream_owns = 1;
    R[0] = HR_S_OK;
}

static void m_stm_init_mem(void)
{
    wic_obj *s = wic_from_guest(R[1]);
    uint64_t pbuf = R[2];
    uint32_t cb = (uint32_t)R[8], k;
    uint8_t *cp;

    if (!s || !pbuf) { R[0] = HR_E_INVALIDARG; return; }
    cp = malloc(cb ? (size_t)cb : 1u);
    if (!cp) { R[0] = HR_E_OUTOFMEMORY; return; }
    for (k = 0; k < cb; k++) cp[k] = (uint8_t)ss_ld(pbuf + k, 1);
    if (s->stream_owns) free(s->stream_data);
    s->stream_data = cp;
    s->stream_len = cb;
    s->stream_pos = 0;
    s->stream_owns = 1;
    R[0] = HR_S_OK;
}

/* ---- IPicture (oleaut32!OleLoadPicture) methods ----
 * HIMETRIC extents are the exact inverse of ss_gdi.c LPtoDP(MM_HIMETRIC) so TOleGraphic::HimetricToPixels
 * round-trips every pixel dimension without off-by-one drift. */
static int32_t pic_hm_w(uint32_t px)
{
    int64_t hr = (int64_t)SS_GDC_HORZRES;
    int64_t hs = (int64_t)SS_GDC_HORZSIZE * 100;
    if (hr <= 0) return (int32_t)px;
    return (int32_t)(((int64_t)px * hs + hr / 2) / hr);
}

static int32_t pic_hm_h(uint32_t px)
{
    int64_t vr = (int64_t)SS_GDC_VERTRES;
    int64_t vs = (int64_t)SS_GDC_VERTSIZE * 100;
    if (vr <= 0) return (int32_t)px;
    return (int32_t)(((int64_t)px * vs + vr / 2) / vr);
}

static int32_t clamp_i32(int64_t v, int32_t lo, int32_t hi)
{
    if (v < lo) return lo;
    if (v > hi) return hi;
    return (int32_t)v;
}

static void m_pic_zero_u32(void)
{
    wic_obj *o = wic_from_guest(R[1]);
    if (!o || !R[2]) { R[0] = HR_E_POINTER; return; }
    ss_st(R[2], 4, 0u);
    R[0] = HR_S_OK;
}

static void m_pic_zero_ptr(void)
{
    wic_obj *o = wic_from_guest(R[1]);
    if (!o || !R[2]) { R[0] = HR_E_POINTER; return; }
    ss_st(R[2], 8, 0u);
    R[0] = HR_S_OK;
}

static void m_pic_type(void)
{
    wic_obj *o = wic_from_guest(R[1]);
    if (!o || !R[2]) { R[0] = HR_E_POINTER; return; }
    ss_st(R[2], 2, (o->buf && o->buf->bgra) ? 1u : 0u); /* PICTYPE_BITMAP = 1 */
    R[0] = HR_S_OK;
}

static void m_pic_width(void)
{
    wic_obj *o = wic_from_guest(R[1]);
    if (!o || !R[2]) { R[0] = HR_E_POINTER; return; }
    ss_st(R[2], 4, (uint32_t)(o->buf ? pic_hm_w(o->buf->w) : 0));
    R[0] = HR_S_OK;
}

static void m_pic_height(void)
{
    wic_obj *o = wic_from_guest(R[1]);
    if (!o || !R[2]) { R[0] = HR_E_POINTER; return; }
    ss_st(R[2], 4, (uint32_t)(o->buf ? pic_hm_h(o->buf->h) : 0));
    R[0] = HR_S_OK;
}

static void m_pic_render(void)
{
    /* IPicture::Render(this rcx, HDC hdc rdx, LONG x r8d, LONG y r9d, LONG cx [5], LONG cy [6],
     *                  OLE_XPOS_HIMETRIC xSrc [7], OLE_YPOS_HIMETRIC ySrc [8],
     *                  OLE_XSIZE_HIMETRIC cxSrc [9], OLE_YSIZE_HIMETRIC cySrc [10], LPCRECT prcWBounds [11]) */
    wic_obj *o = wic_from_guest(R[1]);
    uint64_t hdc = R[2];
    int32_t dx = (int32_t)(uint32_t)R[8];
    int32_t dy = (int32_t)(uint32_t)R[9];
    int32_t dw = (int32_t)(uint32_t)ss_arg(5);
    int32_t dh = (int32_t)(uint32_t)ss_arg(6);
    int32_t x_src = (int32_t)(uint32_t)ss_arg(7);
    int32_t y_src = (int32_t)(uint32_t)ss_arg(8);
    int32_t cx_src = (int32_t)(uint32_t)ss_arg(9);
    int32_t cy_src = (int32_t)(uint32_t)ss_arg(10);
    int32_t mm_w, mm_h, sx, sy, sw, sh;

    if (!o || !o->buf || !o->buf->bgra || !hdc || !ss_gdi_blit_bgra) {
        R[0] = HR_E_FAIL;
        return;
    }
    if (dw == 0 || dh == 0 || cx_src == 0 || cy_src == 0) {
        R[0] = HR_S_OK;
        return;
    }
    mm_w = pic_hm_w(o->buf->w);
    mm_h = pic_hm_h(o->buf->h);
    if (mm_w <= 0 || mm_h <= 0) {
        R[0] = HR_E_FAIL;
        return;
    }
    if (x_src == 0 && cx_src == mm_w && (y_src == mm_h || y_src == mm_h - 1) && cy_src == -mm_h) {
        sx = 0;
        sy = 0;
        sw = (int32_t)o->buf->w;
        sh = (int32_t)o->buf->h;
    } else {
        int32_t px0 = clamp_i32(((int64_t)x_src * (int64_t)o->buf->w + mm_w / 2) / mm_w, 0, (int32_t)o->buf->w);
        int32_t px1 = clamp_i32((((int64_t)x_src + (int64_t)cx_src) * (int64_t)o->buf->w + mm_w / 2) / mm_w, 0, (int32_t)o->buf->w);
        int32_t py0 = clamp_i32((((int64_t)mm_h - (int64_t)y_src) * (int64_t)o->buf->h) / mm_h, 0, (int32_t)o->buf->h);
        int32_t py1 = clamp_i32((((int64_t)mm_h - ((int64_t)y_src + (int64_t)cy_src)) * (int64_t)o->buf->h) / mm_h, 0, (int32_t)o->buf->h);
        sx = px0;
        sy = py0;
        sw = px1 - px0;
        sh = py1 - py0;
        if (sw <= 0 || sh <= 0) {
            R[0] = HR_E_INVALIDARG;
            return;
        }
    }
    R[0] = ss_gdi_blit_bgra(hdc, dx, dy, dw, dh, o->buf->bgra, o->buf->w, o->buf->h, sx, sy, sw, sh) ? HR_S_OK : HR_E_FAIL;
}

static void dispatch_slot(unsigned s)
{
    switch (s) {
    case S_QI: m_qi(); break;
    case S_ADDREF: m_addref(); break;
    case S_RELEASE: m_release(); break;
    case S_NOTIMPL: R[0] = HR_E_NOTIMPL; break;
    case S_FAC_DEC_FILE: m_fac_dec_file(); break;
    case S_FAC_DEC_STREAM: m_fac_dec_stream(); break;
    case S_FAC_DEC_HANDLE: m_fac_dec_handle(); break;
    case S_FAC_DEC_NEW: m_fac_dec_new(); break;
    case S_FAC_CONVERTER: m_fac_simple(WIC_KIND_CONVERTER, vt_converter, R[2]); break;
    case S_FAC_SCALER: m_fac_simple(WIC_KIND_SCALER, vt_scaler, R[2]); break;
    case S_FAC_CLIPPER: m_fac_simple(WIC_KIND_CLIPPER, vt_clipper, R[2]); break;
    case S_FAC_STREAM: m_fac_simple(WIC_KIND_STREAM, vt_stream, R[2]); break;
    case S_FAC_BITMAP: m_fac_bitmap(); break;
    case S_FAC_BITMAP_SRC: m_fac_bitmap_src(); break;
    case S_FAC_BITMAP_RECT: m_fac_bitmap_rect(); break;
    case S_FAC_BITMAP_MEM: m_fac_bitmap_mem(); break;
    case S_DEC_CAP: m_dec_cap(); break;
    case S_DEC_INIT: m_dec_init(); break;
    case S_DEC_FMT: m_dec_fmt(); break;
    case S_DEC_PALETTE:
    case S_SRC_PALETTE: R[0] = HR_WINCODEC_ERR_PALETTEUNAVAIL; break;
    case S_DEC_META: R[0] = HR_WINCODEC_ERR_UNSUPPORTED; break;
    case S_DEC_COLORCTX:
        if (R[9]) ss_st(R[9], 4, 0);
        R[0] = HR_S_OK;
        break;
    case S_DEC_THUMB: R[0] = HR_WINCODEC_ERR_NOTHUMBNAIL; break;
    case S_DEC_FRAME_CNT: m_dec_frame_cnt(); break;
    case S_DEC_GET_FRAME: m_dec_get_frame(); break;
    case S_SRC_SIZE: m_src_size(); break;
    case S_SRC_PF: m_src_pf(); break;
    case S_SRC_RES: m_src_res(); break;
    case S_SRC_COPY: m_src_copy(); break;
    case S_BMP_LOCK: m_bmp_lock(); break;
    case S_BMP_SET_PAL: R[0] = HR_S_OK; break;
    case S_BMP_SET_RES: m_bmp_set_res(); break;
    case S_LCK_SIZE: m_lck_size(); break;
    case S_LCK_STRIDE: m_lck_stride(); break;
    case S_LCK_PTR: m_lck_ptr(); break;
    case S_LCK_PF: m_src_pf(); break;
    case S_CVT_INIT: m_cvt_init(); break;
    case S_CVT_CAN: m_cvt_can(); break;
    case S_SCL_INIT: m_scl_init(); break;
    case S_CLP_INIT: m_clp_init(); break;
    case S_STM_READ: m_stm_read(); break;
    case S_STM_WRITE: R[0] = HR_E_NOTIMPL; break;
    case S_STM_SEEK: m_stm_seek(); break;
    case S_STM_STAT: m_stm_stat(); break;
    case S_STM_INIT_STREAM: m_stm_init_stream(); break;
    case S_STM_INIT_FILE: m_stm_init_file(); break;
    case S_STM_INIT_MEM: m_stm_init_mem(); break;
    case S_STM_INIT_REGION: m_stm_init_stream(); break;
    case S_PIC_ZERO_U32: m_pic_zero_u32(); break;
    case S_PIC_ZERO_PTR: m_pic_zero_ptr(); break;
    case S_PIC_TYPE: m_pic_type(); break;
    case S_PIC_WIDTH: m_pic_width(); break;
    case S_PIC_HEIGHT: m_pic_height(); break;
    case S_PIC_RENDER: m_pic_render(); break;
    case S_PIC_OK: R[0] = HR_S_OK; break;
    default: R[0] = HR_E_NOTIMPL; break;
    }
}

/* ---- Public hooks ---- */
int ss_wic_serves_clsid(uint64_t rclsid)
{
    return guid_eq(rclsid, CLSID_WIC_FACTORY1) || guid_eq(rclsid, CLSID_WIC_FACTORY2);
}

int ss_wic_cocreate(uint64_t rclsid, uint64_t outer, uint32_t clsctx, uint64_t riid, uint64_t ppv, uint32_t *hr)
{
    wic_obj *fac;
    (void)clsctx;
    if (!ss_wic_serves_clsid(rclsid)) return 0;
    if (outer != 0) {
        *hr = HR_CLASS_E_NOAGG;
        return 1;
    }
    if (!guid_eq(riid, IID_WIC_FACTORY) && !guid_eq(riid, IID_WIC_FACTORY2) && !guid_eq(riid, GUID_IUNKNOWN)) {
        *hr = HR_E_NOINTERFACE;
        return 1;
    }
    fac = wic_new(WIC_KIND_FACTORY, vt_factory);
    if (!fac) {
        *hr = HR_E_OUTOFMEMORY;
        return 1;
    }
    ss_st(ppv, 8, (uint64_t)(uintptr_t)fac);
    *hr = HR_S_OK;
    return 1;
}

int ss_wic_try_slot(uint64_t va)
{
    if (va < SS_WIC_SLOT_BASE ||
        va >= SS_WIC_SLOT_BASE + SS_WIC_SLOT_STEP * (uint64_t)S_SLOT_COUNT ||
        ((va - SS_WIC_SLOT_BASE) % SS_WIC_SLOT_STEP) != 0) {
        return 0;
    }
    dispatch_slot((unsigned)((va - SS_WIC_SLOT_BASE) / SS_WIC_SLOT_STEP));
    return 1;
}

/* windowscodecs!WICConvertBitmapSource(REFWICPixelFormatGUID dstFormat rcx, IWICBitmapSource *pISrc rdx, IWICBitmapSource **ppIDst r8) */
void ss_imp_WICConvertBitmapSource(void)
{
    uint64_t pguid = R[1], psrc = R[2], ppdst = R[8];
    int dst_pf, src_pf = PF_BGRA32;
    wic_buf *sb;
    wic_obj *cvt;

    if (!ppdst) { R[0] = HR_E_POINTER; return; }
    ss_st(ppdst, 8, 0);
    dst_pf = parse_pf(pguid);
    if (dst_pf < 0) dst_pf = PF_BGRA32;
    sb = extract_source_buf(psrc, &src_pf);
    if (!sb) { R[0] = HR_E_INVALIDARG; return; }
    cvt = wic_new(WIC_KIND_CONVERTER, vt_converter);
    if (!cvt) { wic_buf_release(sb); R[0] = HR_E_OUTOFMEMORY; return; }
    cvt->buf = sb;
    cvt->pf = dst_pf;
    ss_st(ppdst, 8, (uint64_t)(uintptr_t)cvt);
    R[0] = HR_S_OK;
}

/* Decode NUL-terminated UTF-8 string from guest memory to UTF-16LE for VFS lookup. */
static size_t read_guest_utf8_as_wide(uint64_t addr, uint16_t *out, size_t cap)
{
    uint8_t utf8[4096];
    size_t ulen = 0, i = 0, wn = 0;

    if (!addr || cap == 0) return 0;
    while (ulen + 1u < sizeof utf8) {
        uint8_t b = (uint8_t)ss_ld(addr + (uint64_t)ulen, 1);
        if (b == 0) break;
        utf8[ulen++] = b;
    }
    while (i < ulen && wn + 1u < cap) {
        uint32_t cp;
        uint8_t b0 = utf8[i++];
        if (b0 < 0x80u) {
            cp = b0;
        } else if ((b0 & 0xE0u) == 0xC0u && i < ulen) {
            cp = ((uint32_t)(b0 & 0x1Fu) << 6) | (uint32_t)(utf8[i++] & 0x3Fu);
        } else if ((b0 & 0xF0u) == 0xE0u && i + 1u < ulen) {
            cp = ((uint32_t)(b0 & 0x0Fu) << 12) | ((uint32_t)(utf8[i] & 0x3Fu) << 6) | (uint32_t)(utf8[i + 1u] & 0x3Fu);
            i += 2u;
        } else if ((b0 & 0xF8u) == 0xF0u && i + 2u < ulen) {
            cp = ((uint32_t)(b0 & 0x07u) << 18) | ((uint32_t)(utf8[i] & 0x3Fu) << 12) |
                 ((uint32_t)(utf8[i + 1u] & 0x3Fu) << 6) | (uint32_t)(utf8[i + 2u] & 0x3Fu);
            i += 3u;
        } else {
            cp = 0xFFFDu;
        }
        if (cp <= 0xFFFFu) {
            out[wn++] = (uint16_t)cp;
        } else if (cp <= 0x10FFFFu && wn + 2u < cap) {
            cp -= 0x10000u;
            out[wn++] = (uint16_t)(0xD800u + (cp >> 10));
            out[wn++] = (uint16_t)(0xDC00u + (cp & 0x3FFu));
        }
    }
    out[wn] = 0;
    return wn;
}

/* ilvideo_x64!ILVideo_LoadBitmap(const char *utf8_path rcx, void *user_data rdx, callback r8) -> 0 on success.
 * Used by FLEngine TDIB / TLoadThumbJob::Execute (Theme Settings thumbnails and bitmap fallback).
 * Callback signature (Win64): void cb(void *user_data rcx, int w edx, int h r8d, int stride r9d, int bpp [rsp+28], const void *bgra [rsp+30]). */
void ss_imp_ILVideo_LoadBitmap(void)
{
    uint64_t path_va = R[1], user_data = R[2], cb_va = R[8];
    uint16_t wpath[2048];
    const uint8_t *file_bytes = NULL;
    uint8_t *owned = NULL;
    uint64_t file_len = 0;
    uint32_t w = 0, h = 0, fmt = 0;
    uint8_t *px = NULL;
    uint64_t extra[2];

    if (!path_va || !cb_va || !ss_rt_img_decode || !ss_call_guest_args) {
        R[0] = 1;
        return;
    }
    if (read_guest_utf8_as_wide(path_va, wpath, sizeof wpath / sizeof wpath[0]) == 0) {
        R[0] = 1;
        return;
    }
    if (!wic_path_bytes(wpath, &file_bytes, &file_len, &owned) || !file_bytes || file_len == 0 || file_len > 0x7FFFFFFFu) {
        free(owned);
        R[0] = 1;
        return;
    }
    if (!ss_rt_img_decode(file_bytes, (uint32_t)file_len, &w, &h, &fmt, &px) || !px || w == 0 || h == 0 ||
        (uint64_t)w * (uint64_t)h > UINT64_C(64) * 1024u * 1024u) {
        free(owned);
        free(px);
        R[0] = 1;
        return;
    }
    free(owned);
    extra[0] = 32u;
    extra[1] = (uint64_t)(uintptr_t)px;
    (void)ss_call_guest_args(cb_va, user_data, (uint64_t)w, (uint64_t)h, (uint64_t)w * 4u, extra, 2u);
    free(px);
    R[0] = 0;
}

/* oleaut32!OleLoadPicture(LPSTREAM lpstream rcx, LONG lSize edx, BOOL fRunmode r8d, REFIID riid r9, LPVOID *lplpvObj [5]).
 * Used by Delphi TOleGraphic::LoadFromStream (Browser Presets JPEG thumbnails). */
void ss_imp_OleLoadPicture(void)
{
    uint64_t pstream = R[1], riid = R[9], ppv = ss_arg(5);
    int32_t lsize = (int32_t)(uint32_t)R[2];
    size_t len = 0;
    uint8_t *bytes;
    wic_buf *buf;
    wic_obj *pic;

    if (!ppv) {
        R[0] = HR_E_POINTER;
        return;
    }
    ss_st(ppv, 8, 0);
    if (!pstream || lsize < 0) {
        R[0] = HR_E_INVALIDARG;
        return;
    }
    if (!guid_eq(riid, IID_IPICTURE) && !guid_eq(riid, GUID_IUNKNOWN)) {
        R[0] = HR_E_NOINTERFACE;
        return;
    }
    bytes = read_com_stream_n(pstream, lsize > 0 ? (size_t)lsize : 0u, &len);
    if (!bytes || len == 0) {
        free(bytes);
        R[0] = HR_E_FAIL;
        return;
    }
    buf = decode_bytes_to_buf(bytes, len);
    free(bytes);
    if (!buf) {
        R[0] = HR_E_FAIL;
        return;
    }
    pic = wic_new(WIC_KIND_PICTURE, vt_picture);
    if (!pic) {
        wic_buf_release(buf);
        R[0] = HR_E_OUTOFMEMORY;
        return;
    }
    pic->buf = buf;
    ss_st(ppv, 8, (uint64_t)(uintptr_t)pic);
    R[0] = HR_S_OK;
}
