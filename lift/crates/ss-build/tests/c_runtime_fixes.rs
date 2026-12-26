use std::collections::HashMap;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

struct TempFiles(Vec<PathBuf>);

impl Drop for TempFiles {
    fn drop(&mut self) {
        for path in &self.0 {
            let _ = fs::remove_file(path);
        }
    }
}

const C_TEST_HARNESS: &str = r#"
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_callback.h"
#include "ss_com.h"
#include "ss_gdc.h"
#include "ss_ole.h"
#include "ss_oleaut.h"
#include "ss_vfs.h"
#include "ss_wic.h"
#include "ss_webview2.h"
#include "ss_modules.h"
#include "ss_win.h"
#include "ss_class.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

#define VT_EMPTY    0u
#define VT_NULL     1u
#define VT_I2       2u
#define VT_I4       3u
#define VT_R4       4u
#define VT_R8       5u
#define VT_BSTR     8u
#define VT_DISPATCH 9u
#define VT_BOOL     11u
#define VT_UI1      17u
#define VT_UI4      19u
#define VT_BYREF    0x4000u

#define VARIANT_ALPHABOOL 0x0002u

#define WV_REPLY_HOST_SET 4u
#define DISPATCH_PROPERTYPUT 4u
#define DISPID_PROPERTYPUT (-3)

/* ICoreWebView2Environment / Controller / View vtable slots matching ss_webview2.c. */
#define ENV_SLOT_CREATE_CTRL 3u
#define CTRL_SLOT_CLOSE      24u
#define CTRL_SLOT_GET_VIEW   25u
#define VIEW_SLOT_ADD_HOST   49u
#define VIEW_SLOT_REM_HOST   50u

/* IPicture vtable slots matching ss_wic.c. */
#define PIC_SLOT_RELEASE     2u
#define PIC_SLOT_GET_TYPE    5u
#define PIC_SLOT_GET_WIDTH   6u
#define PIC_SLOT_GET_HEIGHT  7u
#define PIC_SLOT_RENDER      8u

/* Guest pseudo-VAs for callbacks invoked via ss_call_guest / ss_call_guest_args. */
enum {
    GUEST_VA_STREAM_READ  = 0x100100,
    GUEST_VA_ENV_ADDREF   = 0x100200,
    GUEST_VA_ENV_RELEASE  = 0x100210,
    GUEST_VA_ENV_INVOKE   = 0x100220,
    GUEST_VA_CTRL_ADDREF  = 0x100300,
    GUEST_VA_CTRL_RELEASE = 0x100310,
    GUEST_VA_CTRL_INVOKE  = 0x100320,
    GUEST_VA_DISP_ADDREF  = 0x100400,
    GUEST_VA_DISP_RELEASE = 0x100410,
    GUEST_VA_DISP_GETIDS  = 0x100420,
    GUEST_VA_DISP_INVOKE  = 0x100430,
};

uint64_t R[16];
static uint64_t g_stack[64];

void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "UNEXPECTED ss_stop(%s): %s\n", api ? api : "", why ? why : "");
    abort();
}
void ss_warn_once(const char *api, const char *why) { (void)api; (void)why; }

int ss_vfs_file_info(const char *api, uint64_t h, const uint8_t **data, uint64_t *size,
                     unsigned *can_read, unsigned *can_write)
{
    (void)api;
    (void)h;
    (void)data;
    (void)size;
    (void)can_read;
    (void)can_write;
    return 0;
}

/* ss_class.c (the class table, in the suite "class") needs the ASCII case folding of ss_env.c and the last error of ss_imports.c. */
uint16_t ss_w_fold(uint16_t c)
{
    return (c >= 'A' && c <= 'Z') ? (uint16_t)(c + ('a' - 'A')) : c;
}

int ss_w_icmp(const uint16_t *a, size_t an, const uint16_t *b, size_t bn)
{
    size_t i, n = an < bn ? an : bn;

    for (i = 0; i < n; i++) {
        uint16_t x = ss_w_fold(a[i]), y = ss_w_fold(b[i]);

        if (x != y) return x < y ? -1 : 1;
    }
    return an < bn ? -1 : (an > bn ? 1 : 0);
}

void ss_set_last_error(uint32_t code)
{
    (void)code;
}

void ss_imp_CoTaskMemAlloc(void)
{
    size_t n = (size_t)R[1];
    R[0] = (uint64_t)(uintptr_t)calloc(1, n ? n : 1u);
}

/* ---- Guest COM stream & BMP decode / GDI blit hooks for ss_wic.c ---- */
typedef struct {
    uint64_t vtbl;
    const uint8_t *data;
    size_t len;
    size_t pos;
    int read_calls;
} test_stream;

static uint64_t test_stream_vtbl[4] = { 0, 0, 0, GUEST_VA_STREAM_READ };

typedef struct {
    int calls;
    uint64_t hdc;
    int32_t dx, dy, dw, dh;
    uint32_t img_w, img_h;
    int32_t sx, sy, sw, sh;
    uint8_t px0[4];
    uint8_t px_last[4];
} blit_record;

static blit_record g_blit;

int ss_gdi_blit_bgra(uint64_t hdc, int32_t dx, int32_t dy, int32_t dw, int32_t dh,
                     const uint8_t *bgra, uint32_t img_w, uint32_t img_h,
                     int32_t sx, int32_t sy, int32_t sw, int32_t sh)
{
    g_blit.calls++;
    g_blit.hdc = hdc;
    g_blit.dx = dx;
    g_blit.dy = dy;
    g_blit.dw = dw;
    g_blit.dh = dh;
    g_blit.img_w = img_w;
    g_blit.img_h = img_h;
    g_blit.sx = sx;
    g_blit.sy = sy;
    g_blit.sw = sw;
    g_blit.sh = sh;
    if (bgra && img_w > 0u && img_h > 0u) {
        memcpy(g_blit.px0, bgra, 4u);
        memcpy(g_blit.px_last, bgra + ((size_t)img_w * (size_t)img_h - 1u) * 4u, 4u);
    }
    return 1;
}

static uint16_t rd_u16le(const uint8_t *p)
{
    return (uint16_t)p[0] | ((uint16_t)p[1] << 8);
}

static uint32_t rd_u32le(const uint8_t *p)
{
    return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}

static void wr_u16le(uint8_t *p, uint16_t v)
{
    p[0] = (uint8_t)(v & 0xFFu);
    p[1] = (uint8_t)((v >> 8) & 0xFFu);
}

static void wr_u32le(uint8_t *p, uint32_t v)
{
    p[0] = (uint8_t)(v & 0xFFu);
    p[1] = (uint8_t)((v >> 8) & 0xFFu);
    p[2] = (uint8_t)((v >> 16) & 0xFFu);
    p[3] = (uint8_t)((v >> 24) & 0xFFu);
}

/* Minimal real 24-bit uncompressed BMP decoder for ss_wic.c's OleLoadPicture decode hook. */
int ss_rt_img_decode(const uint8_t *data, uint32_t len, uint32_t *w_out, uint32_t *h_out,
                     uint32_t *fmt_out, uint8_t **px_out)
{
    if (!data || len < 54u || data[0] != 'B' || data[1] != 'M') return 0;
    uint32_t off = rd_u32le(data + 10);
    uint32_t hdr = rd_u32le(data + 14);
    int32_t w = (int32_t)rd_u32le(data + 18);
    int32_t h_raw = (int32_t)rd_u32le(data + 22);
    uint16_t bpp = rd_u16le(data + 28);
    uint32_t comp = rd_u32le(data + 30);
    if (hdr < 40u || w <= 0 || h_raw == 0 || bpp != 24u || comp != 0u) return 0;
    int top_down = h_raw < 0;
    uint32_t h = (uint32_t)(top_down ? -h_raw : h_raw);
    uint32_t row_stride = ((uint32_t)w * 3u + 3u) & ~3u;
    if (off > len || (uint64_t)off + (uint64_t)row_stride * (uint64_t)h > (uint64_t)len) return 0;
    uint8_t *bgra = malloc((size_t)w * (size_t)h * 4u);
    if (!bgra) return 0;
    for (uint32_t y = 0; y < h; y++) {
        uint32_t src_y = top_down ? y : (h - 1u - y);
        const uint8_t *sr = data + off + (size_t)src_y * (size_t)row_stride;
        uint8_t *dr = bgra + (size_t)y * (size_t)w * 4u;
        for (uint32_t x = 0; x < (uint32_t)w; x++) {
            dr[x * 4u + 0u] = sr[x * 3u + 0u];
            dr[x * 4u + 1u] = sr[x * 3u + 1u];
            dr[x * 4u + 2u] = sr[x * 3u + 2u];
            dr[x * 4u + 3u] = 0xFFu;
        }
    }
    *w_out = (uint32_t)w;
    *h_out = h;
    *fmt_out = 3u; /* BMP */
    *px_out = bgra;
    return 1;
}

/* ---- WebView2 completion handlers, mock IDispatch, and JS poll queue ---- */
typedef struct {
    uint64_t vtbl;
    uint64_t captured_obj;
    int addref_calls;
    int release_calls;
    int invoke_calls;
} wv_handler;

static uint64_t env_handler_vtbl[4] = { 0, GUEST_VA_ENV_ADDREF, GUEST_VA_ENV_RELEASE, GUEST_VA_ENV_INVOKE };
static uint64_t ctrl_handler_vtbl[4] = { 0, GUEST_VA_CTRL_ADDREF, GUEST_VA_CTRL_RELEASE, GUEST_VA_CTRL_INVOKE };

typedef struct {
    uint64_t vtbl;
    int addref_calls;
    int release_calls;
    int getids_calls;
    int invoke_calls;
    char last_prop[64];
    int32_t last_dispid;
    uint32_t last_wflags;
    uint32_t last_cargs;
    uint32_t last_cnamed;
    int32_t last_named_arg;
    uint16_t last_vt;
    int32_t last_i4;
    double last_r8;
    int16_t last_bool;
    char last_str[64];
    uint64_t bstr_live_during_invoke;
} mock_dispatch;

static uint64_t mock_disp_vtbl[7] = {
    0,
    GUEST_VA_DISP_ADDREF,
    GUEST_VA_DISP_RELEASE,
    0,
    0,
    GUEST_VA_DISP_GETIDS,
    GUEST_VA_DISP_INVOKE,
};

typedef struct {
    uint32_t cid;
    uint32_t kind;
    uint32_t seq;
    char payload[256];
} wv_reply_item;

static wv_reply_item g_replies[16];
static unsigned g_reply_head;
static unsigned g_reply_tail;

static void queue_reply(uint32_t cid, uint32_t kind, uint32_t seq, const char *payload)
{
    wv_reply_item *it = &g_replies[g_reply_tail % 16u];
    it->cid = cid;
    it->kind = kind;
    it->seq = seq;
    snprintf(it->payload, sizeof it->payload, "%s", payload);
    g_reply_tail++;
}

void ss_js_wv2_op(uint32_t id, uint32_t op, uint32_t seq, const char *utf8, uint32_t len)
{
    (void)id;
    (void)op;
    (void)seq;
    (void)utf8;
    (void)len;
}

int ss_js_wv2_poll(uint32_t *meta_out, char *buf, uint32_t cap)
{
    if (g_reply_head >= g_reply_tail) return -1;
    wv_reply_item *it = &g_replies[g_reply_head % 16u];
    g_reply_head++;
    size_t n = strlen(it->payload);
    if (n >= cap) n = cap - 1u;
    memcpy(buf, it->payload, n);
    buf[n] = 0;
    meta_out[0] = it->cid;
    meta_out[1] = it->kind;
    meta_out[2] = it->seq;
    return (int)n;
}

static void read_utf16_ascii(uint64_t waddr, char *out, size_t cap)
{
    size_t i = 0;
    while (i + 1u < cap) {
        uint16_t c = (uint16_t)ss_ld(waddr + 2u * i, 2);
        if (c == 0) break;
        out[i++] = (char)(c & 0x7Fu);
    }
    out[i] = 0;
}

uint64_t ss_call_guest_args(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9,
                            const uint64_t *extra, unsigned n_extra)
{
    switch (va) {
    case GUEST_VA_STREAM_READ: {
        test_stream *s = (test_stream *)(uintptr_t)rcx;
        size_t avail = s->pos < s->len ? s->len - s->pos : 0u;
        size_t req = (size_t)(uint32_t)r8;
        size_t chunk = avail < req ? avail : req;
        s->read_calls++;
        if (chunk > 256u) chunk = 256u;
        if (chunk > 0u) {
            memcpy((void *)(uintptr_t)rdx, s->data + s->pos, chunk);
            s->pos += chunk;
        }
        if (r9 != 0u) *(uint32_t *)(uintptr_t)r9 = (uint32_t)chunk;
        return (s->pos >= s->len && chunk < req) ? 1u : 0u;
    }
    case GUEST_VA_ENV_ADDREF:
    case GUEST_VA_CTRL_ADDREF: {
        wv_handler *h = (wv_handler *)(uintptr_t)rcx;
        return (uint64_t)(++h->addref_calls);
    }
    case GUEST_VA_ENV_RELEASE:
    case GUEST_VA_CTRL_RELEASE: {
        wv_handler *h = (wv_handler *)(uintptr_t)rcx;
        h->release_calls++;
        return 0;
    }
    case GUEST_VA_ENV_INVOKE:
    case GUEST_VA_CTRL_INVOKE: {
        wv_handler *h = (wv_handler *)(uintptr_t)rcx;
        CHECK(rdx == 0u);
        h->invoke_calls++;
        h->captured_obj = r8;
        return 0;
    }
    case GUEST_VA_DISP_ADDREF: {
        mock_dispatch *d = (mock_dispatch *)(uintptr_t)rcx;
        return (uint64_t)(++d->addref_calls);
    }
    case GUEST_VA_DISP_RELEASE: {
        mock_dispatch *d = (mock_dispatch *)(uintptr_t)rcx;
        d->release_calls++;
        return 0;
    }
    case GUEST_VA_DISP_GETIDS: {
        mock_dispatch *d = (mock_dispatch *)(uintptr_t)rcx;
        uint64_t name_ptr;
        int32_t dispid = -1;
        CHECK(n_extra == 2u);
        CHECK(r9 == 1u);
        CHECK(extra[0] == 0x0400u);
        name_ptr = ss_ld(r8, 8);
        read_utf16_ascii(name_ptr, d->last_prop, sizeof d->last_prop);
        d->getids_calls++;
        if (strcmp(d->last_prop, "title") == 0) dispid = 101;
        else if (strcmp(d->last_prop, "count") == 0) dispid = 102;
        else if (strcmp(d->last_prop, "gain") == 0) dispid = 103;
        else if (strcmp(d->last_prop, "active") == 0) dispid = 104;
        else if (strcmp(d->last_prop, "muted") == 0) dispid = 105;
        ss_st(extra[1], 4, (uint32_t)dispid);
        return dispid >= 0 ? 0u : 0x80020006u;
    }
    case GUEST_VA_DISP_INVOKE: {
        mock_dispatch *d = (mock_dispatch *)(uintptr_t)rcx;
        uint64_t dp, rgvarg, rgnamed;
        CHECK(n_extra == 5u);
        CHECK(r9 == 0x0400u);
        d->invoke_calls++;
        d->last_dispid = (int32_t)(uint32_t)rdx;
        d->last_wflags = (uint32_t)extra[0];
        dp = extra[1];
        rgvarg = ss_ld(dp + 0u, 8);
        rgnamed = ss_ld(dp + 8u, 8);
        d->last_cargs = (uint32_t)ss_ld(dp + 16u, 4);
        d->last_cnamed = (uint32_t)ss_ld(dp + 20u, 4);
        d->last_named_arg = (int32_t)(uint32_t)ss_ld(rgnamed, 4);
        d->last_vt = (uint16_t)ss_ld(rgvarg + 0u, 2);
        d->bstr_live_during_invoke = ss_oleaut_bstr_live();
        d->last_i4 = 0;
        d->last_r8 = 0.0;
        d->last_bool = 0;
        d->last_str[0] = 0;
        if (d->last_vt == VT_BSTR) {
            uint64_t bstr = ss_ld(rgvarg + 8u, 8);
            CHECK(bstr != 0u);
            read_utf16_ascii(bstr, d->last_str, sizeof d->last_str);
        } else if (d->last_vt == VT_I4) {
            d->last_i4 = (int32_t)(uint32_t)ss_ld(rgvarg + 8u, 4);
        } else if (d->last_vt == VT_R8) {
            uint64_t bits = ss_ld(rgvarg + 8u, 8);
            memcpy(&d->last_r8, &bits, 8u);
        } else if (d->last_vt == VT_BOOL) {
            d->last_bool = (int16_t)(uint16_t)ss_ld(rgvarg + 8u, 2);
        }
        return 0;
    }
    default:
        fprintf(stderr, "UNEXPECTED guest callback va=%#llx\n", (unsigned long long)va);
        abort();
    }
}

uint64_t ss_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9)
{
    return ss_call_guest_args(va, rcx, rdx, r8, r9, NULL, 0u);
}

/* ---- Helpers for VariantChangeType tests ---- */
typedef struct {
    uint8_t bytes[24];
} var_t;

static void var_init(var_t *v)
{
    memset(v, 0, sizeof *v);
    R[1] = (uint64_t)(uintptr_t)v;
    ss_imp_VariantInit();
}

static void var_clear_ok(var_t *v)
{
    R[1] = (uint64_t)(uintptr_t)v;
    ss_imp_VariantClear();
    CHECK(R[0] == SS_HR_S_OK);
}

static void var_set_bool(var_t *v, int16_t b)
{
    var_init(v);
    ss_st((uint64_t)(uintptr_t)v + 0u, 2, VT_BOOL);
    ss_st((uint64_t)(uintptr_t)v + 8u, 2, (uint16_t)b);
}

static void var_set_r8(var_t *v, double d)
{
    uint64_t bits = 0;
    memcpy(&bits, &d, 8u);
    var_init(v);
    ss_st((uint64_t)(uintptr_t)v + 0u, 2, VT_R8);
    ss_st((uint64_t)(uintptr_t)v + 8u, 8, bits);
}

static void var_set_r4(var_t *v, float f)
{
    uint32_t bits = 0;
    memcpy(&bits, &f, 4u);
    var_init(v);
    ss_st((uint64_t)(uintptr_t)v + 0u, 2, VT_R4);
    ss_st((uint64_t)(uintptr_t)v + 8u, 4, bits);
}

static void var_set_bstr_utf16(var_t *v, const uint16_t *w, uint32_t n)
{
    uint64_t bstr;
    var_init(v);
    R[1] = (uint64_t)(uintptr_t)w;
    R[2] = n;
    ss_imp_SysAllocStringLen();
    bstr = R[0];
    CHECK(bstr != 0u);
    ss_st((uint64_t)(uintptr_t)v + 0u, 2, VT_BSTR);
    ss_st((uint64_t)(uintptr_t)v + 8u, 8, bstr);
}

static void var_set_bstr_ascii(var_t *v, const char *s)
{
    uint16_t buf[256];
    size_t n = strlen(s);
    CHECK(n < 256u);
    for (size_t i = 0; i < n; i++) buf[i] = (uint16_t)(unsigned char)s[i];
    var_set_bstr_utf16(v, buf, (uint32_t)n);
}

static uint32_t var_change_type(var_t *dst, const var_t *src, uint16_t flags, uint16_t vt)
{
    R[1] = (uint64_t)(uintptr_t)dst;
    R[2] = (uint64_t)(uintptr_t)src;
    R[8] = flags;
    R[9] = vt;
    ss_imp_VariantChangeType();
    return (uint32_t)R[0];
}

static void check_bstr_eq(const var_t *v, const char *want)
{
    uint16_t vt = (uint16_t)ss_ld((uint64_t)(uintptr_t)v + 0u, 2);
    uint64_t bstr = ss_ld((uint64_t)(uintptr_t)v + 8u, 8);
    uint32_t bytes;
    size_t want_n = strlen(want);
    CHECK(vt == VT_BSTR);
    CHECK(bstr != 0u);
    bytes = (uint32_t)ss_ld(bstr - 4u, 4);
    CHECK(bytes == (uint32_t)(want_n * 2u));
    for (size_t i = 0; i < want_n; i++) {
        CHECK((uint16_t)ss_ld(bstr + 2u * i, 2) == (uint16_t)(unsigned char)want[i]);
    }
    CHECK((uint16_t)ss_ld(bstr + 2u * want_n, 2) == 0u);
}

static void test_variant_change_type(void)
{
    var_t src, dst;

    /* VT_BOOL(-1 / 0) -> VT_BSTR with wFlags=0 and VARIANT_ALPHABOOL (0x2). */
    var_set_bool(&src, -1);
    var_init(&dst);
    CHECK(var_change_type(&dst, &src, 0u, VT_BSTR) == SS_HR_S_OK);
    check_bstr_eq(&dst, "-1");
    var_clear_ok(&dst);

    var_init(&dst);
    CHECK(var_change_type(&dst, &src, VARIANT_ALPHABOOL, VT_BSTR) == SS_HR_S_OK);
    check_bstr_eq(&dst, "True");
    var_clear_ok(&dst);
    var_clear_ok(&src);

    var_set_bool(&src, 0);
    var_init(&dst);
    CHECK(var_change_type(&dst, &src, 0u, VT_BSTR) == SS_HR_S_OK);
    check_bstr_eq(&dst, "0");
    var_clear_ok(&dst);

    var_init(&dst);
    CHECK(var_change_type(&dst, &src, VARIANT_ALPHABOOL, VT_BSTR) == SS_HR_S_OK);
    check_bstr_eq(&dst, "False");
    var_clear_ok(&dst);
    var_clear_ok(&src);

    /* Unsupported flags (0x0010 VARIANT_LOCALBOOL and 0x0100) return E_INVALIDARG. */
    var_set_bool(&src, -1);
    var_init(&dst);
    CHECK(var_change_type(&dst, &src, 0x0010u, VT_BSTR) == SS_HR_E_INVALIDARG);
    CHECK(var_change_type(&dst, &src, 0x0100u, VT_BSTR) == SS_HR_E_INVALIDARG);
    var_clear_ok(&src);

    /* NaN, +Inf, -Inf -> integer, float, bool, and BSTR return DISP_E_OVERFLOW. */
    const double non_finite[3] = { (double)NAN, (double)INFINITY, -(double)INFINITY };
    const uint16_t nf_targets[4] = { VT_I4, VT_R4, VT_BOOL, VT_BSTR };
    for (size_t i = 0; i < 3; i++) {
        var_set_r8(&src, non_finite[i]);
        for (size_t j = 0; j < 4; j++) {
            var_init(&dst);
            CHECK(var_change_type(&dst, &src, 0u, nf_targets[j]) == SS_HR_DISP_E_OVERFLOW);
        }
        var_clear_ok(&src);
    }
    var_set_r4(&src, (float)NAN);
    var_init(&dst);
    CHECK(var_change_type(&dst, &src, 0u, VT_BSTR) == SS_HR_DISP_E_OVERFLOW);
    CHECK(var_change_type(&dst, &src, 0u, VT_R8) == SS_HR_DISP_E_OVERFLOW);
    var_clear_ok(&src);

    var_set_r4(&src, (float)INFINITY);
    var_init(&dst);
    CHECK(var_change_type(&dst, &src, 0u, VT_BSTR) == SS_HR_DISP_E_OVERFLOW);
    var_clear_ok(&src);

    /* Out-of-range doubles return DISP_E_OVERFLOW. */
    var_set_r8(&src, 1e20);
    var_init(&dst);
    CHECK(var_change_type(&dst, &src, 0u, VT_I4) == SS_HR_DISP_E_OVERFLOW);
    var_clear_ok(&src);

    var_set_r8(&src, -1.0);
    var_init(&dst);
    CHECK(var_change_type(&dst, &src, 0u, VT_UI4) == SS_HR_DISP_E_OVERFLOW);
    var_clear_ok(&src);

    var_set_r8(&src, 300.0);
    var_init(&dst);
    CHECK(var_change_type(&dst, &src, 0u, VT_UI1) == SS_HR_DISP_E_OVERFLOW);
    var_clear_ok(&src);

    var_set_r8(&src, 1e40);
    var_init(&dst);
    CHECK(var_change_type(&dst, &src, 0u, VT_R4) == SS_HR_DISP_E_OVERFLOW);
    var_clear_ok(&src);

    /* Banker's rounding to nearest even. */
    const struct { double in; int32_t want; } round_cases[4] = {
        { 1.6, 2 },
        { -1.6, -2 },
        { 2.5, 2 },
        { 3.5, 4 },
    };
    for (size_t i = 0; i < 4; i++) {
        var_set_r8(&src, round_cases[i].in);
        var_init(&dst);
        CHECK(var_change_type(&dst, &src, 0u, VT_I4) == SS_HR_S_OK);
        CHECK((uint16_t)ss_ld((uint64_t)(uintptr_t)&dst + 0u, 2) == VT_I4);
        CHECK((int32_t)(uint32_t)ss_ld((uint64_t)(uintptr_t)&dst + 8u, 4) == round_cases[i].want);
        var_clear_ok(&dst);
        var_clear_ok(&src);
    }

    /* Non-ASCII BSTR ("12\u00e9"), over-length BSTR (130 '1's), empty BSTR (""), and garbage BSTR ("abc"). */
    {
        const uint16_t non_ascii[3] = { '1', '2', 0x00E9u };
        var_set_bstr_utf16(&src, non_ascii, 3u);
        var_init(&dst);
        CHECK(var_change_type(&dst, &src, 0u, VT_I4) == SS_HR_DISP_E_TYPEMISMATCH);
        var_clear_ok(&src);
    }
    {
        uint16_t long_ones[130];
        for (size_t i = 0; i < 130; i++) long_ones[i] = '1';
        var_set_bstr_utf16(&src, long_ones, 130u);
        var_init(&dst);
        CHECK(var_change_type(&dst, &src, 0u, VT_I4) == SS_HR_DISP_E_TYPEMISMATCH);
        var_clear_ok(&src);
    }
    var_set_bstr_ascii(&src, "");
    var_init(&dst);
    CHECK(var_change_type(&dst, &src, 0u, VT_I4) == SS_HR_DISP_E_TYPEMISMATCH);
    CHECK(var_change_type(&dst, &src, 0u, VT_R8) == SS_HR_DISP_E_TYPEMISMATCH);
    CHECK(var_change_type(&dst, &src, 0u, VT_BOOL) == SS_HR_DISP_E_TYPEMISMATCH);
    /* Same-type empty BSTR -> VT_BSTR still succeeds. */
    CHECK(var_change_type(&dst, &src, 0u, VT_BSTR) == SS_HR_S_OK);
    check_bstr_eq(&dst, "");
    var_clear_ok(&dst);
    var_clear_ok(&src);

    var_set_bstr_ascii(&src, "abc");
    var_init(&dst);
    CHECK(var_change_type(&dst, &src, 0u, VT_I4) == SS_HR_DISP_E_TYPEMISMATCH);
    var_clear_ok(&src);

    /* Valid BSTR coercions ("42" -> VT_I4, " true " -> VT_BOOL, " false\t" -> VT_BOOL, "-3.5" -> VT_R4). */
    var_set_bstr_ascii(&src, "42");
    var_init(&dst);
    CHECK(var_change_type(&dst, &src, 0u, VT_I4) == SS_HR_S_OK);
    CHECK((uint16_t)ss_ld((uint64_t)(uintptr_t)&dst + 0u, 2) == VT_I4);
    CHECK((int32_t)(uint32_t)ss_ld((uint64_t)(uintptr_t)&dst + 8u, 4) == 42);
    var_clear_ok(&dst);
    var_clear_ok(&src);

    var_set_bstr_ascii(&src, " true ");
    var_init(&dst);
    CHECK(var_change_type(&dst, &src, 0u, VT_BOOL) == SS_HR_S_OK);
    CHECK((uint16_t)ss_ld((uint64_t)(uintptr_t)&dst + 0u, 2) == VT_BOOL);
    CHECK((int16_t)(uint16_t)ss_ld((uint64_t)(uintptr_t)&dst + 8u, 2) == -1);
    var_clear_ok(&dst);
    var_clear_ok(&src);

    var_set_bstr_ascii(&src, " FALSE\t");
    var_init(&dst);
    CHECK(var_change_type(&dst, &src, 0u, VT_BOOL) == SS_HR_S_OK);
    CHECK((uint16_t)ss_ld((uint64_t)(uintptr_t)&dst + 0u, 2) == VT_BOOL);
    CHECK((int16_t)(uint16_t)ss_ld((uint64_t)(uintptr_t)&dst + 8u, 2) == 0);
    var_clear_ok(&dst);
    var_clear_ok(&src);

    var_set_bstr_ascii(&src, "-3.5");
    var_init(&dst);
    CHECK(var_change_type(&dst, &src, 0u, VT_R4) == SS_HR_S_OK);
    CHECK((uint16_t)ss_ld((uint64_t)(uintptr_t)&dst + 0u, 2) == VT_R4);
    {
        uint32_t bits = (uint32_t)ss_ld((uint64_t)(uintptr_t)&dst + 8u, 4);
        float f = 0.0f;
        memcpy(&f, &bits, 4u);
        CHECK(f == -3.5f);
    }
    var_clear_ok(&dst);
    var_clear_ok(&src);

    /* VT_BYREF | VT_I4 dereferences and coerces to VT_BSTR ("123"). */
    {
        int32_t byref_val = 123;
        var_init(&src);
        ss_st((uint64_t)(uintptr_t)&src + 0u, 2, VT_BYREF | VT_I4);
        ss_st((uint64_t)(uintptr_t)&src + 8u, 8, (uint64_t)(uintptr_t)&byref_val);
        var_init(&dst);
        CHECK(var_change_type(&dst, &src, 0u, VT_BSTR) == SS_HR_S_OK);
        check_bstr_eq(&dst, "123");
        var_clear_ok(&dst);
        var_clear_ok(&src);
    }

    CHECK(ss_oleaut_bstr_live() == 0u);
}

/* ---- OleLoadPicture + IPicture tests ---- */
static uint32_t wic_vcall(uint64_t obj, unsigned slot)
{
    uint64_t vtbl = ss_ld(obj, 8);
    uint64_t fn = ss_ld(vtbl + (uint64_t)slot * 8u, 8);
    CHECK(ss_wic_try_slot(fn) == 1);
    return (uint32_t)R[0];
}

static int32_t muldiv_i32(int32_t n, int32_t num, int32_t den)
{
    int64_t p = (int64_t)n * (int64_t)num;
    int64_t q = p / den;
    int64_t r = p % den;
    if (2 * (r < 0 ? -r : r) >= den) q += (p < 0) ? -1 : 1;
    return (int32_t)q;
}

static uint8_t *make_test_bmp24(uint32_t w, uint32_t h, size_t *out_len)
{
    uint32_t row_stride = (w * 3u + 3u) & ~3u;
    uint32_t px_bytes = row_stride * h;
    uint32_t total = 54u + px_bytes;
    uint8_t *buf = calloc(1, total);
    CHECK(buf != NULL);
    buf[0] = 'B';
    buf[1] = 'M';
    wr_u32le(buf + 2, total);
    wr_u32le(buf + 10, 54u);
    wr_u32le(buf + 14, 40u);
    wr_u32le(buf + 18, w);
    wr_u32le(buf + 22, h); /* bottom-up BMP */
    wr_u16le(buf + 26, 1u);
    wr_u16le(buf + 28, 24u);
    wr_u32le(buf + 30, 0u);
    wr_u32le(buf + 34, px_bytes);
    /* Top-left pixel (x=0, y=0) sits in the last BMP row (src_y = h - 1). */
    buf[54u + (size_t)(h - 1u) * row_stride + 0u] = 0x11u;
    buf[54u + (size_t)(h - 1u) * row_stride + 1u] = 0x22u;
    buf[54u + (size_t)(h - 1u) * row_stride + 2u] = 0x33u;
    /* Bottom-right pixel (x=w-1, y=h-1) sits in BMP row 0. */
    buf[54u + (size_t)(w - 1u) * 3u + 0u] = 0xAAu;
    buf[54u + (size_t)(w - 1u) * 3u + 1u] = 0xBBu;
    buf[54u + (size_t)(w - 1u) * 3u + 2u] = 0xCCu;
    *out_len = total;
    return buf;
}

static void test_ole_load_picture(void)
{
    static const uint8_t iid_ipicture[16] = {
        0x80, 0x09, 0xF8, 0x7B, 0x32, 0xBF, 0x1A, 0x10,
        0x8B, 0xBB, 0x00, 0xAA, 0x00, 0x30, 0x0C, 0xAB,
    };
    const uint32_t w = 64u, h = 48u;
    size_t bmp_len = 0;
    uint8_t *bmp = make_test_bmp24(w, h, &bmp_len);
    test_stream stm;
    uint64_t pic = 0;
    uint16_t pic_type = 0;
    int32_t hm_w = 0, hm_h = 0;

    memset(&stm, 0, sizeof stm);
    stm.vtbl = (uint64_t)(uintptr_t)test_stream_vtbl;
    stm.data = bmp;
    stm.len = bmp_len;

    memset(g_stack, 0, sizeof g_stack);
    g_stack[5] = (uint64_t)(uintptr_t)&pic;
    R[1] = (uint64_t)(uintptr_t)&stm;
    R[2] = (uint64_t)bmp_len;
    R[4] = (uint64_t)(uintptr_t)g_stack;
    R[8] = 0u;
    R[9] = (uint64_t)(uintptr_t)iid_ipicture;
    ss_imp_OleLoadPicture();
    CHECK(R[0] == SS_HR_S_OK);
    CHECK(pic != 0u);
    CHECK(stm.read_calls > 1);

    /* get_Type == 1 (PICTYPE_BITMAP). */
    R[1] = pic;
    R[2] = (uint64_t)(uintptr_t)&pic_type;
    CHECK(wic_vcall(pic, PIC_SLOT_GET_TYPE) == SS_HR_S_OK);
    CHECK(pic_type == 1u);

    /* get_Width / get_Height positive HIMETRIC values whose MulDiv & MM_HIMETRIC inverse match exact dimensions. */
    R[1] = pic;
    R[2] = (uint64_t)(uintptr_t)&hm_w;
    CHECK(wic_vcall(pic, PIC_SLOT_GET_WIDTH) == SS_HR_S_OK);
    R[1] = pic;
    R[2] = (uint64_t)(uintptr_t)&hm_h;
    CHECK(wic_vcall(pic, PIC_SLOT_GET_HEIGHT) == SS_HR_S_OK);
    CHECK(hm_w > 0 && hm_h > 0);
    CHECK(muldiv_i32(hm_w, SS_GDC_LOGPIXELSX, 2540) == (int32_t)w);
    CHECK(muldiv_i32(hm_h, SS_GDC_LOGPIXELSY, 2540) == (int32_t)h);
    CHECK(muldiv_i32(hm_w, SS_GDC_HORZRES, SS_GDC_HORZSIZE * 100) == (int32_t)w);
    CHECK(muldiv_i32(hm_h, SS_GDC_VERTRES, SS_GDC_VERTSIZE * 100) == (int32_t)h);

    /* IPicture::Render with standard inverted cySrc = -hm_h calls ss_gdi_blit_bgra with sx=0, sy=0, sw=w, sh=h. */
    memset(&g_blit, 0, sizeof g_blit);
    memset(g_stack, 0, sizeof g_stack);
    g_stack[5] = w;
    g_stack[6] = h;
    g_stack[7] = 0u;
    g_stack[8] = (uint64_t)(uint32_t)hm_h;
    g_stack[9] = (uint64_t)(uint32_t)hm_w;
    g_stack[10] = (uint64_t)(uint32_t)(-hm_h);
    g_stack[11] = 0u;
    R[1] = pic;
    R[2] = 0x1234u;
    R[4] = (uint64_t)(uintptr_t)g_stack;
    R[8] = 10u;
    R[9] = 20u;
    CHECK(wic_vcall(pic, PIC_SLOT_RENDER) == SS_HR_S_OK);
    CHECK(g_blit.calls == 1);
    CHECK(g_blit.hdc == 0x1234u);
    CHECK(g_blit.dx == 10 && g_blit.dy == 20 && g_blit.dw == (int32_t)w && g_blit.dh == (int32_t)h);
    CHECK(g_blit.img_w == w && g_blit.img_h == h);
    CHECK(g_blit.sx == 0 && g_blit.sy == 0 && g_blit.sw == (int32_t)w && g_blit.sh == (int32_t)h);
    CHECK(g_blit.px0[0] == 0x11u && g_blit.px0[1] == 0x22u && g_blit.px0[2] == 0x33u && g_blit.px0[3] == 0xFFu);
    CHECK(g_blit.px_last[0] == 0xAAu && g_blit.px_last[1] == 0xBBu && g_blit.px_last[2] == 0xCCu && g_blit.px_last[3] == 0xFFu);

    /* IPicture::Render with positive cySrc yielding sh == 0 returns E_INVALIDARG and does NOT blit. */
    memset(&g_blit, 0, sizeof g_blit);
    g_stack[7] = 0u;
    g_stack[8] = (uint64_t)(uint32_t)hm_h;
    g_stack[9] = (uint64_t)(uint32_t)hm_w;
    g_stack[10] = (uint64_t)(uint32_t)hm_h;
    R[1] = pic;
    R[2] = 0x1234u;
    R[4] = (uint64_t)(uintptr_t)g_stack;
    R[8] = 0u;
    R[9] = 0u;
    CHECK(wic_vcall(pic, PIC_SLOT_RENDER) == SS_HR_E_INVALIDARG);
    CHECK(g_blit.calls == 0);

    /* IPicture::Render with positive cySrc yielding sh < 0 also returns E_INVALIDARG and does NOT blit. */
    g_stack[8] = 0u;
    g_stack[10] = (uint64_t)(uint32_t)hm_h;
    R[1] = pic;
    R[2] = 0x1234u;
    R[4] = (uint64_t)(uintptr_t)g_stack;
    CHECK(wic_vcall(pic, PIC_SLOT_RENDER) == SS_HR_E_INVALIDARG);
    CHECK(g_blit.calls == 0);

    /* Release() frees the picture cleanly (refcount drops to 0). */
    R[1] = pic;
    CHECK(wic_vcall(pic, PIC_SLOT_RELEASE) == 0u);
    free(bmp);
}

/* ---- WebView2 AddHostObjectToScript + wv_dispatch_host_set tests ---- */
static uint32_t wv2_vcall(uint64_t obj, unsigned slot)
{
    uint64_t vtbl = ss_ld(obj, 8);
    uint64_t fn = ss_ld(vtbl + (uint64_t)slot * 8u, 8);
    CHECK(ss_wv2_try_slot(fn) == 1);
    return (uint32_t)R[0];
}

static void test_webview2_host_object(void)
{
    wv_handler env_h, ctrl_a_h, ctrl_b_h;
    uint64_t env_obj = 0, ctrl_a = 0, ctrl_b = 0, view_a = 0, view_b = 0;
    mock_dispatch disp;
    var_t host_var;
    const uint16_t host_name[] = { 'b', 'r', 'i', 'd', 'g', 'e', 0 };

    memset(&env_h, 0, sizeof env_h);
    memset(&ctrl_a_h, 0, sizeof ctrl_a_h);
    memset(&ctrl_b_h, 0, sizeof ctrl_b_h);
    memset(&disp, 0, sizeof disp);
    env_h.vtbl = (uint64_t)(uintptr_t)env_handler_vtbl;
    ctrl_a_h.vtbl = (uint64_t)(uintptr_t)ctrl_handler_vtbl;
    ctrl_b_h.vtbl = (uint64_t)(uintptr_t)ctrl_handler_vtbl;
    disp.vtbl = (uint64_t)(uintptr_t)mock_disp_vtbl;

    /* Create ICoreWebView2Environment. */
    R[1] = (uint64_t)(uintptr_t)&env_h;
    ss_imp_CreateCoreWebView2Environment();
    CHECK(R[0] == SS_HR_S_OK);
    ss_wv2_pump();
    CHECK(env_h.invoke_calls == 1 && env_h.captured_obj != 0u);
    env_obj = env_h.captured_obj;

    /* Create Controller A (id = 1) and Controller B (id = 2). */
    R[1] = env_obj;
    R[2] = 0x1000u;
    R[8] = (uint64_t)(uintptr_t)&ctrl_a_h;
    CHECK(wv2_vcall(env_obj, ENV_SLOT_CREATE_CTRL) == SS_HR_S_OK);

    R[1] = env_obj;
    R[2] = 0x2000u;
    R[8] = (uint64_t)(uintptr_t)&ctrl_b_h;
    CHECK(wv2_vcall(env_obj, ENV_SLOT_CREATE_CTRL) == SS_HR_S_OK);

    ss_wv2_pump();
    CHECK(ctrl_a_h.invoke_calls == 1 && ctrl_a_h.captured_obj != 0u);
    CHECK(ctrl_b_h.invoke_calls == 1 && ctrl_b_h.captured_obj != 0u);
    ctrl_a = ctrl_a_h.captured_obj;
    ctrl_b = ctrl_b_h.captured_obj;

    /* Obtain ICoreWebView2 for both controllers. */
    R[1] = ctrl_a;
    R[2] = (uint64_t)(uintptr_t)&view_a;
    CHECK(wv2_vcall(ctrl_a, CTRL_SLOT_GET_VIEW) == SS_HR_S_OK);
    CHECK(view_a != 0u);

    R[1] = ctrl_b;
    R[2] = (uint64_t)(uintptr_t)&view_b;
    CHECK(wv2_vcall(ctrl_b, CTRL_SLOT_GET_VIEW) == SS_HR_S_OK);
    CHECK(view_b != 0u);

    /* Register mock IDispatch on controller A -> calls AddRef. */
    var_init(&host_var);
    ss_st((uint64_t)(uintptr_t)&host_var + 0u, 2, VT_DISPATCH);
    ss_st((uint64_t)(uintptr_t)&host_var + 8u, 8, (uint64_t)(uintptr_t)&disp);
    R[1] = view_a;
    R[2] = (uint64_t)(uintptr_t)host_name;
    R[8] = (uint64_t)(uintptr_t)&host_var;
    CHECK(wv2_vcall(view_a, VIEW_SLOT_ADD_HOST) == SS_HR_S_OK);
    CHECK(disp.addref_calls == 1);
    CHECK(disp.release_calls == 0);

    /* String property set on controller A (cid = 1). */
    queue_reply(1u, WV_REPLY_HOST_SET, 0u, "{\"h\":\"bridge\",\"p\":\"title\",\"v\":\"hello\"}");
    ss_wv2_pump();
    CHECK(disp.getids_calls == 1);
    CHECK(disp.invoke_calls == 1);
    CHECK(strcmp(disp.last_prop, "title") == 0);
    CHECK(disp.last_dispid == 101);
    CHECK(disp.last_wflags == DISPATCH_PROPERTYPUT);
    CHECK(disp.last_cargs == 1u && disp.last_cnamed == 1u);
    CHECK(disp.last_named_arg == DISPID_PROPERTYPUT);
    CHECK(disp.last_vt == VT_BSTR);
    CHECK(strcmp(disp.last_str, "hello") == 0);
    CHECK(disp.bstr_live_during_invoke == 1u);
    CHECK(ss_oleaut_bstr_live() == 0u);

    /* Integer number property set on controller A. */
    queue_reply(1u, WV_REPLY_HOST_SET, 0u, "{\"h\":\"bridge\",\"p\":\"count\",\"v\":42}");
    ss_wv2_pump();
    CHECK(disp.getids_calls == 2 && disp.invoke_calls == 2);
    CHECK(disp.last_dispid == 102);
    CHECK(disp.last_wflags == DISPATCH_PROPERTYPUT);
    CHECK(disp.last_cargs == 1u && disp.last_cnamed == 1u && disp.last_named_arg == DISPID_PROPERTYPUT);
    CHECK(disp.last_vt == VT_I4 && disp.last_i4 == 42);

    /* Floating-point number property set on controller A. */
    queue_reply(1u, WV_REPLY_HOST_SET, 0u, "{\"h\":\"bridge\",\"p\":\"gain\",\"v\":0.75}");
    ss_wv2_pump();
    CHECK(disp.getids_calls == 3 && disp.invoke_calls == 3);
    CHECK(disp.last_dispid == 103);
    CHECK(disp.last_wflags == DISPATCH_PROPERTYPUT);
    CHECK(disp.last_cargs == 1u && disp.last_cnamed == 1u && disp.last_named_arg == DISPID_PROPERTYPUT);
    CHECK(disp.last_vt == VT_R8 && disp.last_r8 == 0.75);

    /* Bool true / false property sets on controller A. */
    queue_reply(1u, WV_REPLY_HOST_SET, 0u, "{\"h\":\"bridge\",\"p\":\"active\",\"v\":true}");
    ss_wv2_pump();
    CHECK(disp.getids_calls == 4 && disp.invoke_calls == 4);
    CHECK(disp.last_dispid == 104);
    CHECK(disp.last_wflags == DISPATCH_PROPERTYPUT);
    CHECK(disp.last_cargs == 1u && disp.last_cnamed == 1u && disp.last_named_arg == DISPID_PROPERTYPUT);
    CHECK(disp.last_vt == VT_BOOL && disp.last_bool == -1);

    queue_reply(1u, WV_REPLY_HOST_SET, 0u, "{\"h\":\"bridge\",\"p\":\"muted\",\"v\":false}");
    ss_wv2_pump();
    CHECK(disp.getids_calls == 5 && disp.invoke_calls == 5);
    CHECK(disp.last_dispid == 105);
    CHECK(disp.last_wflags == DISPATCH_PROPERTYPUT);
    CHECK(disp.last_cargs == 1u && disp.last_cnamed == 1u && disp.last_named_arg == DISPID_PROPERTYPUT);
    CHECK(disp.last_vt == VT_BOOL && disp.last_bool == 0);

    /* Strict per-controller isolation: controller B (cid = 2) has NO host object registered. */
    queue_reply(2u, WV_REPLY_HOST_SET, 0u, "{\"h\":\"bridge\",\"p\":\"title\",\"v\":\"cross\"}");
    queue_reply(99u, WV_REPLY_HOST_SET, 0u, "{\"h\":\"bridge\",\"p\":\"title\",\"v\":\"unknown\"}");
    ss_wv2_pump();
    CHECK(disp.getids_calls == 5);
    CHECK(disp.invoke_calls == 5);

    /* RemoveHostObjectFromScript releases IDispatch and stops further dispatch. */
    R[1] = view_a;
    R[2] = (uint64_t)(uintptr_t)host_name;
    CHECK(wv2_vcall(view_a, VIEW_SLOT_REM_HOST) == SS_HR_S_OK);
    CHECK(disp.release_calls == 1);

    queue_reply(1u, WV_REPLY_HOST_SET, 0u, "{\"h\":\"bridge\",\"p\":\"title\",\"v\":\"after_remove\"}");
    ss_wv2_pump();
    CHECK(disp.getids_calls == 5 && disp.invoke_calls == 5);

    /* Re-register on controller A, then controller Close() must Release IDispatch cleanly. */
    R[1] = view_a;
    R[2] = (uint64_t)(uintptr_t)host_name;
    R[8] = (uint64_t)(uintptr_t)&host_var;
    CHECK(wv2_vcall(view_a, VIEW_SLOT_ADD_HOST) == SS_HR_S_OK);
    CHECK(disp.addref_calls == 2);

    R[1] = ctrl_a;
    CHECK(wv2_vcall(ctrl_a, CTRL_SLOT_CLOSE) == SS_HR_S_OK);
    CHECK(disp.release_calls == 2);

    R[1] = ctrl_b;
    CHECK(wv2_vcall(ctrl_b, CTRL_SLOT_CLOSE) == SS_HR_S_OK);

    CHECK(ss_oleaut_bstr_live() == 0u);
}

/* ---- GetClassLongPtrW reads the WNDCLASSW that RegisterClassW kept (Issue #1791) ---- */
static uint16_t class_name_a[] = { 'S', 'S', 'A', 0 };
static uint16_t class_name_b[] = { 'S', 'S', 'B', 0 };

static uint16_t register_class(const uint16_t *name, uint32_t style, uint64_t proc, int32_t cb_cls, int32_t cb_wnd,
                               uint64_t hicon, uint64_t hcursor, uint64_t hbr, uint64_t menu)
{
    uint8_t wc[SS_CLASS_WNDCLASSW_SIZE];
    uint64_t hinst = SS_EXE_HANDLE, nameptr = (uint64_t)(uintptr_t)name;

    memset(wc, 0, sizeof wc);
    memcpy(wc + 0, &style, 4);
    memcpy(wc + 8, &proc, 8);
    memcpy(wc + 16, &cb_cls, 4);
    memcpy(wc + 20, &cb_wnd, 4);
    memcpy(wc + 24, &hinst, 8);
    memcpy(wc + 32, &hicon, 8);
    memcpy(wc + 40, &hcursor, 8);
    memcpy(wc + 48, &hbr, 8);
    memcpy(wc + 56, &menu, 8);
    memcpy(wc + 64, &nameptr, 8);
    R[1] = (uint64_t)(uintptr_t)wc;
    ss_imp_RegisterClassW();
    CHECK(R[0] != 0u);
    return (uint16_t)R[0];
}

static void check_getlong(uint16_t atom, int32_t index, uint64_t want)
{
    uint64_t v = 0;

    CHECK(ss_class_getlong_of("GetClassLongPtrW", atom, index, &v) == 1);
    CHECK(v == want);
}

static void test_getclasslongptrw(void)
{
    uint16_t a = register_class(class_name_a, 0x0003u, 0x401000u, 8, 12, 0x7FDA0010u, 0x7FCA0020u, 0x6u, 0x402000u);
    uint16_t b = register_class(class_name_b, 0x0008u, 0x403000u, 0, 40, 0x7FDA0099u, 0x7FCA0098u, 0x5u, 0x404000u);
    uint64_t v = 0;

    CHECK(a != b);
    check_getlong(a, SS_GCL_STYLE, 0x0003u);
    check_getlong(a, SS_GCLP_WNDPROC, 0x401000u);
    check_getlong(a, SS_GCL_CBCLSEXTRA, 8u);
    check_getlong(a, SS_GCL_CBWNDEXTRA, 12u);
    check_getlong(a, SS_GCLP_HMODULE, SS_EXE_HANDLE);
    check_getlong(a, SS_GCLP_HICON, 0x7FDA0010u);
    check_getlong(a, SS_GCLP_HCURSOR, 0x7FCA0020u);
    check_getlong(a, SS_GCLP_HBRBACKGROUND, 0x6u);
    check_getlong(a, SS_GCLP_MENUNAME, 0x402000u);

    check_getlong(b, SS_GCL_STYLE, 0x0008u);
    check_getlong(b, SS_GCLP_WNDPROC, 0x403000u);
    check_getlong(b, SS_GCL_CBCLSEXTRA, 0u);
    check_getlong(b, SS_GCL_CBWNDEXTRA, 40u);
    check_getlong(b, SS_GCLP_HMODULE, SS_EXE_HANDLE);
    check_getlong(b, SS_GCLP_HICON, 0x7FDA0099u);
    check_getlong(b, SS_GCLP_HCURSOR, 0x7FCA0098u);
    check_getlong(b, SS_GCLP_HBRBACKGROUND, 0x5u);
    check_getlong(b, SS_GCLP_MENUNAME, 0x404000u);

    CHECK(ss_class_getlong_of("GetClassLongPtrW", a, -4, &v) == 0);
    CHECK(ss_class_getlong_of("GetClassLongPtrW", a, -32, &v) == 0);
    CHECK(ss_class_getlong_of("GetClassLongPtrW", a, 0, &v) == 0);
    CHECK(v == 0);
}

/* ---- SetClassLongPtrW with GCL_STYLE replaces the style of the WNDCLASSW that RegisterClassW kept (Issue #2069) ---- */
static uint16_t class_name_c[] = { 'S', 'S', 'C', 0 };
static uint16_t class_name_d[] = { 'S', 'S', 'D', 0 };

static void test_setclasslongptrw_style(void)
{
    uint16_t c = register_class(class_name_c, 0x0003u, 0x405000u, 4, 8, 0x7FDA0030u, 0x7FCA0040u, 0x6u, 0x406000u);
    uint16_t d = register_class(class_name_d, 0x0005u, 0x407000u, 0, 0, 0x7FDA0050u, 0x7FCA0060u, 0x7u, 0x408000u);
    uint32_t style = 0;

    CHECK(c != d);
    ss_class_set_style("SetClassLongPtrW", c, 0x0020u, &style);
    CHECK(style == 0x0003u);
    check_getlong(c, SS_GCL_STYLE, 0x0020u);
    CHECK(ss_class_style_of(c, &style) == 1);
    CHECK(style == 0x0020u);

    ss_class_set_style("SetClassLongPtrW", c, 0x0000u, &style);
    CHECK(style == 0x0020u);
    check_getlong(c, SS_GCL_STYLE, 0x0000u);

    check_getlong(c, SS_GCLP_WNDPROC, 0x405000u);
    check_getlong(c, SS_GCL_CBCLSEXTRA, 4u);
    check_getlong(c, SS_GCL_CBWNDEXTRA, 8u);
    check_getlong(c, SS_GCLP_HMODULE, SS_EXE_HANDLE);
    check_getlong(c, SS_GCLP_HICON, 0x7FDA0030u);
    check_getlong(c, SS_GCLP_HCURSOR, 0x7FCA0040u);
    check_getlong(c, SS_GCLP_HBRBACKGROUND, 0x6u);
    check_getlong(c, SS_GCLP_MENUNAME, 0x406000u);

    check_getlong(d, SS_GCL_STYLE, 0x0005u);
    CHECK(ss_class_style_of(d, &style) == 1);
    CHECK(style == 0x0005u);
}

/* ---- GetClassInfoExW returns the class that RegisterClassExW kept (Issue #2889): the WNDCLASSEXW of 80 bytes, cbSize and hIconSm ---- */
static uint16_t class_name_e[] = { 'S', 'S', 'E', 0 };
static uint16_t class_name_f[] = { 'S', 'S', 'F', 0 };
static uint16_t class_name_g[] = { 'S', 'S', 'G', 0 };

static uint16_t register_class_ex(const uint16_t *name, uint64_t proc, uint64_t hicon_sm)
{
    uint8_t ex[SS_CLASS_WNDCLASSEXW_SIZE];
    uint32_t cb = SS_CLASS_WNDCLASSEXW_SIZE, style = 0x0003u;
    int32_t cb_cls = 4, cb_wnd = 8;
    uint64_t hinst = SS_EXE_HANDLE, hicon = 0x7FDA0070u, hcursor = 0x7FCA0080u, hbr = 0x6u, menu = 0x409000u;
    uint64_t nameptr = (uint64_t)(uintptr_t)name;

    memset(ex, 0, sizeof ex);
    memcpy(ex + 0, &cb, 4);
    memcpy(ex + 4, &style, 4);
    memcpy(ex + 8, &proc, 8);
    memcpy(ex + 16, &cb_cls, 4);
    memcpy(ex + 20, &cb_wnd, 4);
    memcpy(ex + 24, &hinst, 8);
    memcpy(ex + 32, &hicon, 8);
    memcpy(ex + 40, &hcursor, 8);
    memcpy(ex + 48, &hbr, 8);
    memcpy(ex + 56, &menu, 8);
    memcpy(ex + 64, &nameptr, 8);
    memcpy(ex + 72, &hicon_sm, 8);
    R[1] = (uint64_t)(uintptr_t)ex;
    ss_imp_RegisterClassExW();
    CHECK(R[0] != 0u);
    return (uint16_t)R[0];
}

static uint64_t field_of(const uint8_t *s, unsigned off, unsigned n)
{
    uint64_t v = 0;

    memcpy(&v, s + off, n);
    return v;
}

static void test_getclassinfoexw(void)
{
    uint8_t ex[SS_CLASS_WNDCLASSEXW_SIZE], w[SS_CLASS_WNDCLASSW_SIZE];
    uint16_t e = register_class_ex(class_name_e, 0x40A000u, 0x7FDA0090u);
    uint16_t f = register_class(class_name_f, 0x0005u, 0x40B000u, 0, 0, 0x7FDA00A0u, 0x7FCA00B0u, 0x7u, 0x40C000u);

    CHECK(e != f);
    memset(ex, 0xEE, sizeof ex);
    R[1] = SS_EXE_HANDLE;
    R[2] = (uint64_t)(uintptr_t)class_name_e;
    R[8] = (uint64_t)(uintptr_t)ex;
    ss_imp_GetClassInfoExW();
    CHECK(R[0] == 1);
    CHECK(field_of(ex, 0, 4) == 80u);
    CHECK(field_of(ex, 4, 4) == 0x0003u);
    CHECK(field_of(ex, 8, 8) == 0x40A000u);
    CHECK(field_of(ex, 16, 4) == 4u);
    CHECK(field_of(ex, 20, 4) == 8u);
    CHECK(field_of(ex, 24, 8) == SS_EXE_HANDLE);
    CHECK(field_of(ex, 32, 8) == 0x7FDA0070u);
    CHECK(field_of(ex, 40, 8) == 0x7FCA0080u);
    CHECK(field_of(ex, 48, 8) == 0x6u);
    CHECK(field_of(ex, 56, 8) == 0x409000u);
    CHECK(field_of(ex, 64, 8) == (uint64_t)(uintptr_t)class_name_e);
    CHECK(field_of(ex, 72, 8) == 0x7FDA0090u);

    memset(w, 0xEE, sizeof w);
    R[1] = SS_EXE_HANDLE;
    R[2] = (uint64_t)(uintptr_t)class_name_e;
    R[8] = (uint64_t)(uintptr_t)w;
    ss_imp_GetClassInfoW();
    CHECK(R[0] == 1 && field_of(w, 0, 4) == 0x0003u && field_of(w, 8, 8) == 0x40A000u);

    memset(ex, 0xEE, sizeof ex);
    R[1] = SS_EXE_HANDLE;
    R[2] = (uint64_t)(uintptr_t)class_name_f;
    R[8] = (uint64_t)(uintptr_t)ex;
    ss_imp_GetClassInfoExW();
    CHECK(R[0] == 1 && field_of(ex, 0, 4) == 80u && field_of(ex, 4, 4) == 0x0005u && field_of(ex, 72, 8) == 0u);

    memset(ex, 0xEE, sizeof ex);
    R[1] = SS_EXE_HANDLE;
    R[2] = (uint64_t)(uintptr_t)class_name_g;
    R[8] = (uint64_t)(uintptr_t)ex;
    ss_imp_GetClassInfoExW();
    CHECK(R[0] == 0 && field_of(ex, 0, 8) == UINT64_C(0xEEEEEEEEEEEEEEEE));
}

int main(int argc, char **argv)
{
    const char *suite = argc > 1 ? argv[1] : "all";
    if (strcmp(suite, "variant") == 0 || strcmp(suite, "all") == 0) {
        test_variant_change_type();
    }
    if (strcmp(suite, "picture") == 0 || strcmp(suite, "all") == 0) {
        test_ole_load_picture();
    }
    if (strcmp(suite, "webview2") == 0 || strcmp(suite, "all") == 0) {
        test_webview2_host_object();
    }
    if (strcmp(suite, "class") == 0 || strcmp(suite, "all") == 0) {
        test_getclasslongptrw();
        test_setclasslongptrw_style();
        test_getclassinfoexw();
    }
    return 0;
}
"#;

const C_MEMDC_CAPS_HARNESS: &str = r#"
#include <setjmp.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_imports.h"
#include "ss_gdc.h"
#include "ss_gdi.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

uint64_t R[16];

static int g_expect_stop;
static jmp_buf g_stop_jmp;
static char g_stop_api[64];
static char g_stop_why[512];

void ss_stop(const char *api, const char *why)
{
    if (g_expect_stop) {
        snprintf(g_stop_api, sizeof g_stop_api, "%s", api ? api : "");
        snprintf(g_stop_why, sizeof g_stop_why, "%s", why ? why : "");
        longjmp(g_stop_jmp, 1);
    }
    fprintf(stderr, "UNEXPECTED ss_stop(%s): %s\n", api ? api : "", why ? why : "");
    abort();
}

void ss_warn_once(const char *api, const char *why) { (void)api; (void)why; }
void ss_warn(const char *api, uint64_t value)
{
    (void)api;
    (void)value;
}

uint16_t ss_w_fold(uint16_t c)
{
    return (c >= 'A' && c <= 'Z') ? (uint16_t)(c + ('a' - 'A')) : c;
}

void ss_set_last_error(uint32_t code)
{
    (void)code;
}

int ss_win_api_trace_on(void)
{
    return 0;
}

static int32_t call_get_device_caps(uint64_t hdc, uint32_t idx)
{
    R[1] = hdc;
    R[2] = idx;
    ss_imp_GetDeviceCaps();
    return (int32_t)(uint32_t)R[0];
}

int main(int argc, char **argv)
{
    int32_t want_dpi = argc > 1 ? (int32_t)strtol(argv[1], NULL, 10) : 96;
    uint64_t screen_dc, mem_dc, bmp, old_bmp;

    R[1] = 0;
    ss_imp_GetDC();
    screen_dc = R[0];
    CHECK(screen_dc != 0u);

    R[1] = 0;
    ss_imp_CreateCompatibleDC();
    mem_dc = R[0];
    CHECK(mem_dc != 0u);

    /* Default 1x1 monochrome placeholder bitmap selected into a fresh memory DC. */
    CHECK(call_get_device_caps(mem_dc, SS_GDC_IDX_BITSPIXEL) == 1);
    CHECK(call_get_device_caps(mem_dc, SS_GDC_IDX_PLANES) == 1);

    /* Selecting a screen-compatible bitmap switches BITSPIXEL to 32 while keeping PLANES = 1. */
    R[1] = screen_dc;
    R[2] = 4u;
    R[8] = 4u;
    ss_imp_CreateCompatibleBitmap();
    bmp = R[0];
    CHECK(bmp != 0u);

    R[1] = mem_dc;
    R[2] = bmp;
    ss_imp_SelectObject();
    old_bmp = R[0];
    CHECK(old_bmp != 0u);

    CHECK(call_get_device_caps(mem_dc, SS_GDC_IDX_BITSPIXEL) == SS_GDC_BITSPIXEL);
    CHECK(call_get_device_caps(mem_dc, SS_GDC_IDX_PLANES) == SS_GDC_PLANES);

    /* LOGPIXELSX (88) and LOGPIXELSY (90) on a memory DC report the virtual screen DPI. */
    CHECK(call_get_device_caps(mem_dc, SS_GDC_IDX_LOGPIXELSX) == want_dpi);
    CHECK(call_get_device_caps(mem_dc, SS_GDC_IDX_LOGPIXELSY) == want_dpi);
    CHECK(call_get_device_caps(screen_dc, SS_GDC_IDX_LOGPIXELSX) == want_dpi);
    CHECK(call_get_device_caps(screen_dc, SS_GDC_IDX_LOGPIXELSY) == want_dpi);

    /* Unsupported index (8 = HORZRES) on a memory DC still stops by name. */
    g_expect_stop = 1;
    if (setjmp(g_stop_jmp) == 0) {
        (void)call_get_device_caps(mem_dc, SS_GDC_IDX_HORZRES);
        CHECK(0 && "expected ss_stop for index 8 of a memory DC");
    }
    g_expect_stop = 0;
    CHECK(strcmp(g_stop_api, "GetDeviceCaps") == 0);
    CHECK(strstr(g_stop_why, "index 8 of a memory DC") != NULL);

    R[1] = mem_dc;
    R[2] = old_bmp;
    ss_imp_SelectObject();
    R[1] = mem_dc;
    ss_imp_DeleteDC();
    CHECK(R[0] == 1u);
    R[1] = bmp;
    ss_imp_DeleteObject();
    CHECK(R[0] == 1u);
    R[1] = 0;
    R[2] = screen_dc;
    ss_imp_ReleaseDC();
    CHECK(R[0] == 1u);
    return 0;
}
"#;

const C_ILVIDEO_WEAK_HARNESS: &str = r#"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_imports.h"
#include "ss_modules.h"
#include "ss_load.h"
#include "ss_thread.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

uint64_t R[16];
static uint32_t g_last_err;
static int g_load_bitmap_called;

int ss_modules_try_proc(uint64_t va);

void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "UNEXPECTED ss_stop(%s): %s\n", api ? api : "", why ? why : "");
    abort();
}

void ss_warn(const char *api, uint64_t value)
{
    (void)api;
    (void)value;
}

void ss_set_last_error(uint32_t code)
{
    g_last_err = code;
}

size_t ss_w_len(const uint16_t *s)
{
    size_t n = 0;
    while (s[n]) n++;
    return n;
}

uint16_t *ss_w_read_alloc(const char *api, uint64_t guest, size_t maxlen, size_t *len)
{
    const uint16_t *s = (const uint16_t *)(uintptr_t)guest;
    size_t n = ss_w_len(s);
    uint16_t *out;
    if (n > maxlen) ss_stop(api, "too long");
    out = (uint16_t *)malloc((n + 1u) * sizeof(uint16_t));
    CHECK(out != NULL);
    memcpy(out, s, (n + 1u) * sizeof(uint16_t));
    if (len) *len = n;
    return out;
}

void ss_imp_ILVideo_LoadBitmap(void)
{
    g_load_bitmap_called++;
    R[0] = 1u;
}

static uint16_t *to_utf16(const char *s, uint16_t *buf, size_t cap)
{
    size_t n = strlen(s);
    CHECK(n + 1u <= cap);
    for (size_t i = 0; i <= n; i++) buf[i] = (uint16_t)(unsigned char)s[i];
    return buf;
}

int main(void)
{
    uint16_t wpath[256];
    uint64_t mod, proc_bmp, proc_open;

    /* ss_thread.c is NOT linked here: ss_thread_defer_slice must resolve to NULL via weak linkage. */
    CHECK(ss_thread_defer_slice == NULL);

    to_utf16("C:\\Program Files\\Image-Line\\FL Studio 21\\Shared\\ffmpeg\\x64\\ilvideo_x64.dll", wpath, 256u);
    R[1] = (uint64_t)(uintptr_t)wpath;
    ss_imp_LoadLibraryW();
    mod = R[0];
    CHECK(mod != 0u);

    R[1] = mod;
    R[2] = (uint64_t)(uintptr_t)"ILVideo_LoadBitmap";
    ss_imp_GetProcAddress();
    proc_bmp = R[0];
    CHECK(proc_bmp != 0u);
    CHECK(ss_modules_try_proc(proc_bmp) == 1);
    CHECK(g_load_bitmap_called == 1);

    R[1] = mod;
    R[2] = (uint64_t)(uintptr_t)"ILVideo_openFile";
    ss_imp_GetProcAddress();
    proc_open = R[0];
    CHECK(proc_open != 0u);
    CHECK(ss_modules_try_proc(proc_open) == 1);
    CHECK(R[0] == 1u);

    return 0;
}
"#;

const C_ILVIDEO_THREAD_HARNESS: &str = r#"
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_dispatch.h"
#include "ss_env.h"
#include "ss_imports.h"
#include "ss_sse.h"
#include "ss_x87.h"
#include "ss_x87ctl.h"
#include "ss_callback.h"
#include "ss_sys.h"
#include "ss_event.h"
#include "ss_vfs.h"
#include "ss_modules.h"
#include "ss_load.h"
#include "ss_thread.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

uint64_t R[16];
ss_eflags FL;
ss_xmm X[16];
_Thread_local ss_f80 ss_x87_r[8];
_Thread_local ss_x87_state ss_x87;

static uint64_t g_stack[32];
static uint32_t g_last_err;
static uint64_t g_vclock_ticks = SS_CLOCK_START_MS * SS_TICKS_PER_MS;
static unsigned g_cb_depth = 1u;
static double g_now_ms = 50.0;

extern int __real_pthread_mutex_unlock(pthread_mutex_t *m);

void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "UNEXPECTED ss_stop(%s): %s\n", api ? api : "", why ? why : "");
    abort();
}

void ss_stop_process_end(const char *api, const char *why)
{
    fprintf(stderr, "UNEXPECTED ss_stop_process_end(%s): %s\n", api ? api : "", why ? why : "");
    abort();
}

void ss_warn(const char *api, uint64_t value)
{
    (void)api;
    (void)value;
}

void ss_set_last_error(uint32_t code)
{
    g_last_err = code;
}

size_t ss_w_len(const uint16_t *s)
{
    size_t n = 0;
    while (s[n]) n++;
    return n;
}

uint16_t *ss_w_read_alloc(const char *api, uint64_t guest, size_t maxlen, size_t *len)
{
    const uint16_t *s = (const uint16_t *)(uintptr_t)guest;
    size_t n = ss_w_len(s);
    uint16_t *out;
    if (n > maxlen) ss_stop(api, "too long");
    out = (uint16_t *)malloc((n + 1u) * sizeof(uint16_t));
    CHECK(out != NULL);
    memcpy(out, s, (n + 1u) * sizeof(uint16_t));
    if (len) *len = n;
    return out;
}

uint64_t ss_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9)
{
    (void)va;
    (void)rcx;
    (void)rdx;
    (void)r8;
    (void)r9;
    return 0;
}

unsigned ss_callback_depth(void) { return g_cb_depth; }
void ss_callback_depth_set(unsigned d) { g_cb_depth = d; }

uint64_t ss_sys_clock_ticks(void) { return g_vclock_ticks; }
void ss_sys_clock_advance_to(uint64_t ticks)
{
    if (ticks > g_vclock_ticks) g_vclock_ticks = ticks;
}
int ss_sys_cs_try_take(uint64_t addr, unsigned thread)
{
    (void)addr;
    (void)thread;
    return 1;
}
int ss_sys_cs_owner(uint64_t addr)
{
    (void)addr;
    return -1;
}
int ss_sys_cs_holder(uint64_t addr, int *os_held, uint64_t *acq_pc)
{
    (void)addr;
    *os_held = 0;
    *acq_pc = 0;
    return -1;
}

int ss_event_wait_state(uint64_t h, int consume)
{
    (void)h;
    (void)consume;
    return -1;
}
int ss_event_wait_os(uint64_t h, uint32_t ms)
{
    (void)h;
    (void)ms;
    return -1;
}
uint32_t *ss_event_multi_futex(uint32_t **waiters_out)
{
    if (waiters_out) *waiters_out = NULL;
    return NULL;
}

void ss_vfs_add_close_hook(int (*hook)(uint64_t h)) { (void)hook; }

void ss_imp_VirtualAlloc(void)
{
    size_t sz = (size_t)R[2];
    R[0] = (uint64_t)(uintptr_t)calloc(1, sz ? sz : 4096u);
}

void ss_imp_VirtualFree(void)
{
    R[0] = 1u;
}

void ss_imp_ILVideo_LoadBitmap(void)
{
    R[0] = 1u;
}

double ss_audio_now_ms(void)
{
    return g_now_ms;
}

int ss_audio_paced(void)
{
    return 1;
}

static uint16_t *to_utf16(const char *s, uint16_t *buf, size_t cap)
{
    size_t n = strlen(s);
    CHECK(n + 1u <= cap);
    for (size_t i = 0; i <= n; i++) buf[i] = (uint16_t)(unsigned char)s[i];
    return buf;
}

int main(void)
{
    static const char *const ilvideo_exports[21] = {
        "ILVideo_LoadBitmap",
        "ILVideo_openFile",
        "ILVideo_encoderOpenFile",
        "ILVideo_createDecoder",
        "ILVideo_destroyDecoder",
        "ILVideo_closeFile",
        "ILVideo_startDecoder",
        "ILVideo_stopDecoder",
        "ILVideo_setPlaybackPosition",
        "ILVideo_getPlaybackPosition",
        "ILVideo_isDecoderRunning",
        "ILVideo_getDLLVersion",
        "ILVideo_getSMPTETimecode",
        "ILVideo_isSeeking",
        "ILVideo_SetOptimalResolution",
        "ILVideo_hasReachedEnd",
        "ILVideo_createEncoder",
        "ILVideo_destroyEncoder",
        "ILVideo_encoderCloseFile",
        "ILVideo_SaveBitmap",
        "ILVideo_GetAudioDuration",
    };
    uint16_t wpath[256];
    uint64_t th, k32, ilv;
    ss_preempt_stats st;

    CHECK(ss_thread_defer_slice != NULL);

    /* Before CreateThread (preempt_armed == 0), ss_thread_defer_slice() is a no-op. */
    CHECK(ss_progress_limit == UINT64_MAX);
    CHECK(ss_loop_limit == UINT64_MAX);
    ss_thread_defer_slice();
    CHECK(ss_progress_limit == UINT64_MAX);
    CHECK(ss_loop_limit == UINT64_MAX);

    /* Arm cooperative preemption by creating a suspended worker thread (nthr == 2). */
    memset(g_stack, 0, sizeof g_stack);
    g_stack[5] = SS_CREATE_SUSPENDED;
    g_stack[6] = 0u;
    R[1] = 0u;
    R[2] = 0u;
    R[4] = (uint64_t)(uintptr_t)g_stack;
    R[8] = 0x401000u;
    R[9] = 0u;
    ss_imp_CreateThread();
    th = R[0];
    CHECK(th != 0u);
    CHECK(ss_thread_count() == 2u);
    CHECK(ss_progress_limit == ss_progress_count + SS_PREEMPT_SLICE_DISPATCHES);
    CHECK(ss_loop_limit == ss_loop_count + SS_LOOP_SLICE_BACKEDGES);

    /* Loading an unrelated module (kernel32.dll) must NOT defer the slice. */
    ss_progress_count = ss_progress_limit - 1u;
    ss_loop_count = ss_loop_limit - 1u;
    to_utf16("kernel32.dll", wpath, 256u);
    R[1] = (uint64_t)(uintptr_t)wpath;
    ss_imp_LoadLibraryW();
    k32 = R[0];
    CHECK(k32 != 0u);
    CHECK(ss_progress_limit == ss_progress_count + 1u);
    CHECK(ss_loop_limit == ss_loop_count + 1u);

    /* Loading ilvideo_x64.dll by full path defers both dispatch and backedge limits. */
    g_now_ms = 123.0;
    to_utf16("C:\\Program Files\\Image-Line\\FL Studio 21\\Shared\\ffmpeg\\x64\\ilvideo_x64.dll", wpath, 256u);
    R[1] = (uint64_t)(uintptr_t)wpath;
    ss_imp_LoadLibraryW();
    ilv = R[0];
    CHECK(ilv != 0u);
    CHECK(ss_progress_limit == ss_progress_count + SS_PREEMPT_SLICE_DISPATCHES);
    CHECK(ss_loop_limit == ss_loop_count + SS_LOOP_SLICE_BACKEDGES);

    /* Also test bare name "ilvideo_x64.dll" via load_by_name. */
    ss_progress_count = ss_progress_limit - 1u;
    ss_loop_count = ss_loop_limit - 1u;
    to_utf16("ilvideo_x64.dll", wpath, 256u);
    R[1] = (uint64_t)(uintptr_t)wpath;
    ss_imp_LoadLibraryW();
    CHECK(R[0] == ilv);
    CHECK(ss_progress_limit == ss_progress_count + SS_PREEMPT_SLICE_DISPATCHES);
    CHECK(ss_loop_limit == ss_loop_count + SS_LOOP_SLICE_BACKEDGES);

    /* Across 21 GetProcAddress lookups on ilvideo_x64.dll, ss_progress_count stays below ss_progress_limit
     * and ss_progress_slice never fires; even starting at ss_progress_limit - 1, GetProcAddress re-defers. */
    ss_progress_count = ss_progress_limit - 1u;
    ss_loop_count = ss_loop_limit - 1u;
    for (size_t i = 0; i < 21u; i++) {
        R[1] = ilv;
        R[2] = (uint64_t)(uintptr_t)ilvideo_exports[i];
        ss_imp_GetProcAddress();
        CHECK(R[0] != 0u);
        ss_progress_count++;
        CHECK(ss_progress_count < ss_progress_limit);
    }
    ss_thread_preempt_stats(&st);
    CHECK(st.armed == 1);
    CHECK(st.slices == 0u);
    CHECK(st.switches == 0u);

    /* Verify ss_loop_slice does not switch right after defer updated last_sched_ms (dt < min_dt). */
    g_now_ms = 123.1;
    ss_loop_count = ss_loop_limit;
    ss_loop_slice();
    ss_thread_preempt_stats(&st);
    CHECK(st.switches == 0u);

    return 0;
}
"#;

fn run_c_runtime_suite(suite: &str) {
    static SEQ: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    let runtime_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
    let pid = std::process::id();
    let seq = SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let base = env::temp_dir().join(format!("ss_c_runtime_fixes_{pid}_{suite}_{seq}"));
    let c_path = base.with_extension("c");
    let bin_path = base.with_extension("bin");
    let _cleanup = TempFiles(vec![c_path.clone(), bin_path.clone()]);

    fs::write(&c_path, C_TEST_HARNESS).expect("write C test harness");

    let compile = Command::new("cc")
        .args(["-std=gnu11", "-O2", "-Wall", "-Wextra", "-Werror"])
        .arg(format!("-I{}", runtime_dir.display()))
        .arg(&c_path)
        .arg(runtime_dir.join("ss_oleaut.c"))
        .arg(runtime_dir.join("ss_wic.c"))
        .arg(runtime_dir.join("ss_webview2.c"))
        .arg(runtime_dir.join("ss_class.c"))
        .arg("-lm")
        .arg("-o")
        .arg(&bin_path)
        .output()
        .expect("invoke cc to compile C runtime test");

    assert!(
        compile.status.success(),
        "cc failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        compile.status,
        String::from_utf8_lossy(&compile.stdout),
        String::from_utf8_lossy(&compile.stderr),
    );

    let run = Command::new(&bin_path)
        .arg(suite)
        .env_remove("SS_MONITOR_W")
        .env_remove("SS_MONITOR_H")
        .env_remove("SS_MONITOR_DPR")
        .output()
        .expect("run compiled C runtime test");

    assert!(
        run.status.success(),
        "C runtime test `{suite}` failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        run.status,
        String::from_utf8_lossy(&run.stdout),
        String::from_utf8_lossy(&run.stderr),
    );
}

#[test]
fn variant_change_type_coercions_and_guards() {
    run_c_runtime_suite("variant");
}

#[test]
fn ole_load_picture_and_ipicture_render() {
    run_c_runtime_suite("picture");
}

#[test]
fn webview2_host_object_dispatch_and_isolation() {
    run_c_runtime_suite("webview2");
}

#[test]
fn getclasslongptrw_reads_the_registered_wndclassw() {
    run_c_runtime_suite("class");
}

#[test]
fn setclasslongptrw_gcl_style_replaces_the_class_style() {
    run_c_runtime_suite("class");
}

#[test]
fn getclassinfoexw_answers_the_class_registered_by_registerclassexw() {
    run_c_runtime_suite("class");
}

const C_WINMM_MIDI_HARNESS: &str = r#"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "ss_winmm.c"

#define CHECK(cond) do { if (!(cond)) { fprintf(stderr, "CHECK(%s) failed at line %d\n", #cond, __LINE__); exit(1); } } while (0)

uint64_t R[16];
static uint32_t in_ports, out_ports;
static uint32_t sent_dev, sent_msg, sent_n, sent_calls;

static uint8_t long_buf[256], long_sent[256];
static uint32_t long_n, long_dev, long_len, long_calls;
static uint32_t sent_devs[64], sent_msgs[64], sent_ns[64];
static uint64_t vclock_ticks;
static uint32_t js_in[32], js_in_n;

uint32_t ss_midi_host_count(uint32_t dir) { return dir == 0 ? in_ports : out_ports; }
uint32_t ss_midi_host_port(uint32_t dir, uint32_t index) { return (dir == 0 ? 100u : 200u) + index; }
/* The page's port names (UTF-16 units per port, set by the tests; a port with length 0 has no name). */
static uint16_t name_w[2][4][64];
static uint32_t name_n[2][4];
uint32_t ss_midi_host_name(uint32_t dir, uint32_t index, uint16_t *dst, uint32_t cap)
{
    uint32_t i, n;

    if (dir > 1u || index >= 4u) return 0;
    n = name_n[dir][index];
    for (i = 0; i < n && i < cap; i++) dst[i] = name_w[dir][index][i];
    return n;
}
void ss_midi_host_send(uint32_t dev, uint32_t msg, uint32_t n)
{
    if (sent_calls < 64u) { sent_devs[sent_calls] = dev; sent_msgs[sent_calls] = msg; sent_ns[sent_calls] = n; }
    sent_dev = dev; sent_msg = msg; sent_n = n; sent_calls++;
}
uint64_t ss_sys_clock_ticks(void) { return vclock_ticks; }
/* The page's queued input messages (2 words each: the token, the packed message): the runtime takes them all at its scheduler point. */
uint32_t ss_js_midi_poll(uint32_t *buf, uint32_t max)
{
    uint32_t n = js_in_n < max ? js_in_n : max, i;
    for (i = 0; i < 2u * n; i++) buf[i] = js_in[i];
    js_in_n = 0;
    return n;
}
void ss_midi_host_long_byte(uint32_t b) { if (long_n < sizeof long_buf) long_buf[long_n] = (uint8_t)b; long_n++; }
void ss_midi_host_long_send(uint32_t dev)
{
    long_dev = dev;
    long_len = long_n;
    memcpy(long_sent, long_buf, long_n < sizeof long_sent ? long_n : sizeof long_sent);
    long_n = 0;
    long_calls++;
}
void ss_warn_once(const char *api, const char *why) { (void)api; (void)why; }
void ss_w_write(uint64_t dst, const uint16_t *src, size_t units) { memcpy((void *)(uintptr_t)dst, src, units * sizeof *src); }
void ss_stop(const char *api, const char *why) { fprintf(stderr, "fle: %s: %s\n", api, why); abort(); }

/* The guest callbacks the runtime makes (ss_call_guest_args): what each one was called with, in order. */
typedef struct { uint64_t va, rcx, rdx, r8, r9, p2; } call_rec;
static call_rec calls[64];
static uint32_t ncalls;
uint64_t ss_call_guest_args(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9, const uint64_t *extra, unsigned n_extra)
{
    if (ncalls < 64u) {
        calls[ncalls].va = va;
        calls[ncalls].rcx = rcx;
        calls[ncalls].rdx = rdx;
        calls[ncalls].r8 = r8;
        calls[ncalls].r9 = r9;
        calls[ncalls].p2 = n_extra > 0 ? extra[0] : 0;
    }
    ncalls++;
    return 0;
}

/* midiXxxOpen(LPHMIDIxx, UINT id, DWORD_PTR cb, DWORD_PTR inst, DWORD fdwOpen): the fifth argument is at [rsp + 0x28] (stack[5] here). */
static uint32_t open_cb_call(void (*f)(void), uint64_t *handle, uint64_t id, uint64_t cb, uint64_t inst, uint64_t flags)
{
    uint64_t stack[8] = { 0 };
    stack[5] = flags;
    R[4] = (uint64_t)(uintptr_t)stack;
    R[1] = (uint64_t)(uintptr_t)handle;
    R[2] = id;
    R[8] = cb;
    R[9] = inst;
    f();
    return (uint32_t)R[0];
}

static uint32_t open_call(void (*f)(void), uint64_t *handle, uint64_t id, uint64_t flags)
{
    return open_cb_call(f, handle, id, 0, 0, flags);
}

static uint32_t caps_call(void (*f)(void), uint8_t *buf, uint64_t id, uint32_t cb)
{
    R[1] = id;
    R[2] = (uint64_t)(uintptr_t)buf;
    R[8] = cb;
    f();
    return (uint32_t)R[0];
}

static uint16_t unit_at(const uint8_t *b, size_t off) { uint16_t v; memcpy(&v, b + off, 2); return v; }

static void run_devices_without_ports(void)
{
    uint8_t caps[96] = { 0 };
    uint64_t h = 0;

    in_ports = 0;
    out_ports = 0;
    ss_imp_midiInGetNumDevs();
    CHECK(R[0] == 0);
    ss_imp_midiOutGetNumDevs();
    CHECK(R[0] == 0);
    CHECK(open_call(ss_imp_midiOutOpen, &h, 0xFFFFFFFFu, 0) == SS_MIDIERR_NODEVICE);
    CHECK(open_call(ss_imp_midiOutOpen, &h, 0, 0) == SS_MMSYSERR_BADDEVICEID);
    CHECK(open_call(ss_imp_midiInOpen, &h, 0, 0) == SS_MMSYSERR_BADDEVICEID);
    CHECK(h == 0);
    /* the window and thread callbacks answer the device errors too, with no device: nothing stops (the page's answer is kept) */
    CHECK(open_cb_call(ss_imp_midiOutOpen, &h, 0, 0, 0, SS_CALLBACK_WINDOW) == SS_MMSYSERR_BADDEVICEID);
    CHECK(open_cb_call(ss_imp_midiInOpen, &h, 0xFFFFFFFFu, 0, 0, SS_CALLBACK_THREAD) == SS_MIDIERR_NODEVICE);
    CHECK(h == 0);
    CHECK(caps_call(ss_imp_midiOutGetDevCapsW, caps, 0, 84) == SS_MMSYSERR_BADDEVICEID);
    CHECK(caps_call(ss_imp_midiOutGetDevCapsW, caps, 0xFFFFFFFFu, 84) == SS_MMSYSERR_NODRIVER);
    CHECK(caps_call(ss_imp_midiInGetDevCapsW, caps, 0, 76) == SS_MMSYSERR_BADDEVICEID);
    ss_imp_midiOutShortMsg();
    CHECK(R[0] == SS_MMSYSERR_INVALHANDLE);
    CHECK(sent_calls == 0);
}

static void run_open_send_close(void)
{
    uint8_t caps[96] = { 0 };
    uint64_t h_out = 0, h_in = 0, h_bad = 0, h_out2 = 0;
    uint32_t ch;

    in_ports = 2;
    out_ports = 1;
    ss_imp_midiInGetNumDevs();
    CHECK(R[0] == 2);
    ss_imp_midiOutGetNumDevs();
    CHECK(R[0] == 1);

    /* device identifier 1 is the second input; the output has one device only */
    CHECK(caps_call(ss_imp_midiInGetDevCapsW, caps, 1, 76) == SS_MMSYSERR_NOERROR);
    CHECK(unit_at(caps, 8) == 'W' && unit_at(caps, 8 + 2 * 9) == '2' && unit_at(caps, 8 + 2 * 10) == 0);
    CHECK(caps_call(ss_imp_midiInGetDevCapsW, caps, 2, 76) == SS_MMSYSERR_BADDEVICEID);
    CHECK(caps_call(ss_imp_midiOutGetDevCapsW, caps, 1, 84) == SS_MMSYSERR_BADDEVICEID);

    /* MIDI_MAPPER is the first output port, its capabilities: MOD_MIDIPORT, all 16 channels */
    memset(caps, 0, sizeof caps);
    CHECK(caps_call(ss_imp_midiOutGetDevCapsW, caps, 0xFFFFFFFFu, 84) == SS_MMSYSERR_NOERROR);
    CHECK(unit_at(caps, 8) == 'W' && unit_at(caps, 8 + 2 * 9) == '1');
    CHECK(unit_at(caps, 72) == 1 && unit_at(caps, 78) == 0xFFFFu);

    /* a short size writes only what it covers */
    memset(caps, 0, sizeof caps);
    CHECK(caps_call(ss_imp_midiInGetDevCapsW, caps, 0, 10) == SS_MMSYSERR_NOERROR);
    CHECK(unit_at(caps, 8) == 'W' && caps[10] == 0 && caps[11] == 0);

    /* a window or thread callback is refused with INVALFLAG once a device exists; no handle is taken, so the next open is handle 1 */
    CHECK(open_cb_call(ss_imp_midiOutOpen, &h_bad, 0, 0, 0, SS_CALLBACK_WINDOW) == SS_MMSYSERR_INVALFLAG && h_bad == 0);
    CHECK(open_cb_call(ss_imp_midiInOpen, &h_bad, 0, 0, 0, SS_CALLBACK_THREAD) == SS_MMSYSERR_INVALFLAG && h_bad == 0);

    /* open: the handle is written (8 bytes), and an open handle of one direction is not valid for the other */
    CHECK(open_call(ss_imp_midiOutOpen, &h_out, 0, 0) == SS_MMSYSERR_NOERROR);
    CHECK(h_out == 1);
    CHECK(open_call(ss_imp_midiOutOpen, &h_bad, 5, 0) == SS_MMSYSERR_BADDEVICEID);
    CHECK(open_call(ss_imp_midiInOpen, &h_in, 1, 0) == SS_MMSYSERR_NOERROR);
    CHECK(h_in == 2);

    /* a Note On (status 0x90, note 60, velocity 100) and a Program Change (0xC0, one data byte) reach the page with their bytes */
    sent_calls = 0;
    R[1] = h_out;
    R[2] = 0x00643C90u;
    ss_imp_midiOutShortMsg();
    CHECK(R[0] == SS_MMSYSERR_NOERROR);
    CHECK(sent_calls == 1 && sent_dev == 200 && sent_n == 3 && sent_msg == 0x643C90u);
    R[1] = h_out;
    R[2] = 0x0005C0u;
    ss_imp_midiOutShortMsg();
    CHECK(R[0] == SS_MMSYSERR_NOERROR);
    CHECK(sent_calls == 2 && sent_n == 2 && sent_msg == 0x0005C0u);

    /* an input handle is invalid for a send, an unknown handle too */
    R[1] = h_in;
    R[2] = 0x00643C90u;
    ss_imp_midiOutShortMsg();
    CHECK(R[0] == SS_MMSYSERR_INVALHANDLE);
    R[1] = 99;
    ss_imp_midiOutShortMsg();
    CHECK(R[0] == SS_MMSYSERR_INVALHANDLE);
    CHECK(sent_calls == 2);

    /* start, stop and reset need an input handle (start/stop/reset) and an output handle (reset) */
    R[1] = h_in;
    ss_imp_midiInStart();
    CHECK(R[0] == SS_MMSYSERR_NOERROR);
    R[1] = h_out;
    ss_imp_midiInStop();
    CHECK(R[0] == SS_MMSYSERR_INVALHANDLE);
    R[1] = h_in;
    ss_imp_midiInStop();
    CHECK(R[0] == SS_MMSYSERR_NOERROR);
    ss_imp_midiInReset();
    CHECK(R[0] == SS_MMSYSERR_NOERROR);
    /* midiOutReset: All Notes Off (control change 123, value 0) on each of the 16 channels, to the output's port (200) */
    sent_calls = 0;
    R[1] = h_out;
    ss_imp_midiOutReset();
    CHECK(R[0] == SS_MMSYSERR_NOERROR);
    CHECK(sent_calls == 16);
    for (ch = 0; ch < 16u; ch++)
        CHECK(sent_devs[ch] == 200 && sent_ns[ch] == 3 && sent_msgs[ch] == ((0xB0u + ch) | (123u << 8)));
    R[1] = h_in;
    ss_imp_midiOutReset();
    CHECK(R[0] == SS_MMSYSERR_INVALHANDLE);
    sent_calls = 0;

    /* close releases the handle: the second close is invalid, a send after it too; the slot is reused */
    R[1] = h_out;
    ss_imp_midiOutClose();
    CHECK(R[0] == SS_MMSYSERR_NOERROR);
    ss_imp_midiOutClose();
    CHECK(R[0] == SS_MMSYSERR_INVALHANDLE);
    R[1] = h_out;
    R[2] = 0x00643C90u;
    ss_imp_midiOutShortMsg();
    CHECK(R[0] == SS_MMSYSERR_INVALHANDLE);
    CHECK(sent_calls == 0);
    R[1] = h_in;
    ss_imp_midiInClose();
    CHECK(R[0] == SS_MMSYSERR_NOERROR);
    CHECK(open_call(ss_imp_midiOutOpen, &h_out2, 0, 0) == SS_MMSYSERR_NOERROR && h_out2 == 1);
}

static void put_u32(uint8_t *b, size_t off, uint32_t v) { memcpy(b + off, &v, 4); }
static void put_u64(uint8_t *b, size_t off, uint64_t v) { memcpy(b + off, &v, 8); }
static uint32_t get_u32(const uint8_t *b, size_t off) { uint32_t v; memcpy(&v, b + off, 4); return v; }

static uint32_t hdr_call(void (*f)(void), uint64_t h, const uint8_t *hdr, uint32_t cb)
{
    R[1] = h;
    R[2] = (uint64_t)(uintptr_t)hdr;
    R[8] = cb;
    f();
    return (uint32_t)R[0];
}

/* The long messages and the headers: a long message is sent only from a prepared header, its bytes reach the port (token 201, the second output),
 * a refused short message does not stop the run, and the handle table has a limit answered by MMSYSERR_NOMEM. */
static void run_long_and_headers(void)
{
    uint8_t hdr[SS_MIDIHDR_SIZE];
    uint8_t data[6] = { 0xF0, 0x7E, 0x7F, 0x09, 0x01, 0xF7 };
    uint8_t note[3] = { 0x90u, 0x3Cu, 0x64u };
    uint64_t hs[SS_WINMM_MIDI_HANDLES], h_out = 0, h_in = 0, h_extra = 0;
    uint32_t i, flags;

    /* the handle of the run before is closed; 16 handles open at once, the 17th is MMSYSERR_NOMEM (not a stop) */
    R[1] = 1;
    ss_imp_midiOutClose();
    CHECK(R[0] == SS_MMSYSERR_NOERROR);
    for (i = 0; i < SS_WINMM_MIDI_HANDLES; i++) CHECK(open_call(ss_imp_midiOutOpen, &hs[i], 0, 0) == SS_MMSYSERR_NOERROR && hs[i] == i + 1u);
    CHECK(open_call(ss_imp_midiOutOpen, &h_extra, 0, 0) == SS_MMSYSERR_NOMEM && h_extra == 0);
    for (i = 0; i < SS_WINMM_MIDI_HANDLES; i++) {
        R[1] = hs[i];
        ss_imp_midiOutClose();
        CHECK(R[0] == SS_MMSYSERR_NOERROR);
    }

    in_ports = 1;
    out_ports = 2;
    CHECK(open_call(ss_imp_midiOutOpen, &h_out, 1, 0) == SS_MMSYSERR_NOERROR);
    CHECK(open_call(ss_imp_midiInOpen, &h_in, 0, 0) == SS_MMSYSERR_NOERROR);

    memset(hdr, 0, sizeof hdr);
    put_u64(hdr, SS_MIDIHDR_LPDATA, (uint64_t)(uintptr_t)data);
    put_u32(hdr, SS_MIDIHDR_BUFLEN, sizeof data);
    put_u32(hdr, SS_MIDIHDR_RECORDED, sizeof data);

    /* a long message needs a prepared header (MIDIERR_UNPREPARED), and nothing is sent */
    CHECK(hdr_call(ss_imp_midiOutLongMsg, h_out, hdr, SS_MIDIHDR_SIZE) == SS_MIDIERR_UNPREPARED);
    CHECK(long_calls == 0);

    /* prepared, a SysEx: refused with INVALPARAM (the page has no SysEx access); nothing is sent and MHDR_DONE is not set, MHDR_PREPARED stays */
    CHECK(hdr_call(ss_imp_midiOutPrepareHeader, h_out, hdr, SS_MIDIHDR_SIZE) == SS_MMSYSERR_NOERROR);
    CHECK(hdr_call(ss_imp_midiOutLongMsg, h_out, hdr, SS_MIDIHDR_SIZE) == SS_MMSYSERR_INVALPARAM);
    CHECK(long_calls == 0);
    flags = get_u32(hdr, SS_MIDIHDR_FLAGS);
    CHECK((flags & (SS_MHDR_PREPARED | SS_MHDR_DONE)) == SS_MHDR_PREPARED);

    /* a long message that is not a SysEx: its bytes reach the port with the token of the second output; MHDR_DONE is set, MHDR_PREPARED stays */
    put_u64(hdr, SS_MIDIHDR_LPDATA, (uint64_t)(uintptr_t)note);
    put_u32(hdr, SS_MIDIHDR_RECORDED, sizeof note);
    CHECK(hdr_call(ss_imp_midiOutLongMsg, h_out, hdr, SS_MIDIHDR_SIZE) == SS_MMSYSERR_NOERROR);
    CHECK(long_calls == 1 && long_dev == 201 && long_len == sizeof note && memcmp(long_sent, note, sizeof note) == 0);
    flags = get_u32(hdr, SS_MIDIHDR_FLAGS);
    CHECK((flags & (SS_MHDR_PREPARED | SS_MHDR_DONE)) == (SS_MHDR_PREPARED | SS_MHDR_DONE));
    put_u64(hdr, SS_MIDIHDR_LPDATA, (uint64_t)(uintptr_t)data);
    put_u32(hdr, SS_MIDIHDR_RECORDED, sizeof data);

    /* a count above dwBufferLength, a NULL data pointer with a count, a header below sizeof(MIDIHDR), a NULL header: INVALPARAM; nothing sent */
    put_u32(hdr, SS_MIDIHDR_RECORDED, sizeof data + 1);
    CHECK(hdr_call(ss_imp_midiOutLongMsg, h_out, hdr, SS_MIDIHDR_SIZE) == SS_MMSYSERR_INVALPARAM);
    put_u32(hdr, SS_MIDIHDR_RECORDED, sizeof data);
    put_u64(hdr, SS_MIDIHDR_LPDATA, 0);
    CHECK(hdr_call(ss_imp_midiOutLongMsg, h_out, hdr, SS_MIDIHDR_SIZE) == SS_MMSYSERR_INVALPARAM);
    put_u64(hdr, SS_MIDIHDR_LPDATA, (uint64_t)(uintptr_t)data);
    CHECK(hdr_call(ss_imp_midiOutLongMsg, h_out, hdr, SS_MIDIHDR_SIZE - 1) == SS_MMSYSERR_INVALPARAM);
    CHECK(hdr_call(ss_imp_midiOutLongMsg, h_out, NULL, SS_MIDIHDR_SIZE) == SS_MMSYSERR_INVALPARAM);
    CHECK(long_calls == 1);

    /* an input handle is not valid for a long message or for an output header; the header calls take the same handle rules */
    CHECK(hdr_call(ss_imp_midiOutLongMsg, h_in, hdr, SS_MIDIHDR_SIZE) == SS_MMSYSERR_INVALHANDLE);
    CHECK(hdr_call(ss_imp_midiOutPrepareHeader, h_in, hdr, SS_MIDIHDR_SIZE) == SS_MMSYSERR_INVALHANDLE);
    CHECK(hdr_call(ss_imp_midiInPrepareHeader, h_out, hdr, SS_MIDIHDR_SIZE) == SS_MMSYSERR_INVALHANDLE);

    /* a short message that is not a channel message or a real-time byte is refused with MMSYSERR_INVALPARAM (not a stop): a data byte as the status,
     * a SysEx start and an EOX; a real-time byte (0xF8) is one byte */
    sent_calls = 0;
    R[1] = h_out;
    R[2] = 0x40u;
    ss_imp_midiOutShortMsg();
    CHECK(R[0] == SS_MMSYSERR_INVALPARAM);
    R[2] = 0xF0u;
    ss_imp_midiOutShortMsg();
    CHECK(R[0] == SS_MMSYSERR_INVALPARAM);
    R[2] = 0xF7u;
    ss_imp_midiOutShortMsg();
    CHECK(R[0] == SS_MMSYSERR_INVALPARAM);
    CHECK(sent_calls == 0);
    R[2] = 0xF8u;
    ss_imp_midiOutShortMsg();
    CHECK(R[0] == SS_MMSYSERR_NOERROR && sent_calls == 1 && sent_dev == 201 && sent_n == 1 && sent_msg == 0xF8u);

    /* an input header is prepared, then queued by midiInAddBuffer; a queued one cannot be unprepared (MIDIERR_STILLPLAYING); a header that is
     * not prepared cannot be queued (MIDIERR_UNPREPARED) */
    memset(hdr, 0, sizeof hdr);
    CHECK(hdr_call(ss_imp_midiInAddBuffer, h_in, hdr, SS_MIDIHDR_SIZE) == SS_MIDIERR_UNPREPARED);
    CHECK(hdr_call(ss_imp_midiInPrepareHeader, h_in, hdr, SS_MIDIHDR_SIZE) == SS_MMSYSERR_NOERROR);
    CHECK(hdr_call(ss_imp_midiInAddBuffer, h_in, hdr, SS_MIDIHDR_SIZE) == SS_MMSYSERR_NOERROR);
    CHECK((get_u32(hdr, SS_MIDIHDR_FLAGS) & SS_MHDR_INQUEUE) != 0);
    CHECK(hdr_call(ss_imp_midiInUnprepareHeader, h_in, hdr, SS_MIDIHDR_SIZE) == SS_MIDIERR_STILLPLAYING);
    /* midiInReset returns the queued buffer (MHDR_DONE, MHDR_INQUEUE cleared), so it can be unprepared (no flag is written by hand) */
    R[1] = h_in;
    ss_imp_midiInReset();
    CHECK(R[0] == SS_MMSYSERR_NOERROR);
    flags = get_u32(hdr, SS_MIDIHDR_FLAGS);
    CHECK((flags & SS_MHDR_INQUEUE) == 0 && (flags & SS_MHDR_DONE) != 0 && (flags & SS_MHDR_PREPARED) != 0);
    CHECK(hdr_call(ss_imp_midiInUnprepareHeader, h_in, hdr, SS_MIDIHDR_SIZE) == SS_MMSYSERR_NOERROR);
    CHECK((get_u32(hdr, SS_MIDIHDR_FLAGS) & SS_MHDR_PREPARED) == 0);

    /* unprepare of an output header clears MHDR_PREPARED: a long message after it is unprepared again */
    CHECK(hdr_call(ss_imp_midiOutPrepareHeader, h_out, hdr, SS_MIDIHDR_SIZE) == SS_MMSYSERR_NOERROR);
    CHECK(hdr_call(ss_imp_midiOutUnprepareHeader, h_out, hdr, SS_MIDIHDR_SIZE) == SS_MMSYSERR_NOERROR);
    CHECK(hdr_call(ss_imp_midiOutLongMsg, h_out, hdr, SS_MIDIHDR_SIZE) == SS_MIDIERR_UNPREPARED);
    CHECK(long_calls == 1);

    R[1] = h_out;
    ss_imp_midiOutClose();
    CHECK(R[0] == SS_MMSYSERR_NOERROR);
    R[1] = h_in;
    ss_imp_midiInClose();
    CHECK(R[0] == SS_MMSYSERR_NOERROR);
}

/* The callbacks and the input of the page: a CALLBACK_FUNCTION input gets MIM_OPEN when it opens; the page's messages of its port reach it as MIM_DATA (the packed message
 * in dwParam1) only while it is started, in the order they came, and not those of another port; a buffer queued with midiInAddBuffer is returned as MIM_LONGDATA by
 * midiInClose, and MIM_CLOSE follows. An output gets MOM_OPEN, MOM_DONE after a long message (with its header) and MOM_CLOSE. */
static void run_midi_input_and_callbacks(void)
{
    uint64_t h_in = 0, h_out = 0, inst = 0x55u, cb_in = 0x1000u, cb_out = 0x2000u;
    uint8_t hdr[SS_MIDIHDR_SIZE], data[3] = { 0xF0u, 0x7Eu, 0xF7u }, note[3] = { 0x90u, 0x3Cu, 0x64u };
    uint64_t hdr_addr = (uint64_t)(uintptr_t)hdr;
    uint32_t flags;

    in_ports = 1;
    out_ports = 1;
    ncalls = 0;
    CHECK(open_cb_call(ss_imp_midiInOpen, &h_in, 0, cb_in, inst, SS_CALLBACK_FUNCTION) == SS_MMSYSERR_NOERROR);
    CHECK(ncalls == 1 && calls[0].va == cb_in && calls[0].rcx == h_in && calls[0].rdx == SS_MIM_OPEN && calls[0].r8 == inst);

    /* a message before midiInStart is not queued */
    ncalls = 0;
    ss_winmm_midi_host_input(100, 0x00643C90u);
    ss_winmm_midi_in_deliver();
    CHECK(ncalls == 0);

    /* midiInStart at 1000 ms of the virtual clock: dwParam2 of MIM_DATA is the time since then, in ms (whole milliseconds) */
    vclock_ticks = 1000u * SS_TICKS_PER_MS;
    R[1] = h_in;
    ss_imp_midiInStart();
    CHECK(R[0] == SS_MMSYSERR_NOERROR);
    vclock_ticks = (1005u * SS_TICKS_PER_MS) + SS_TICKS_PER_MS - 1u;
    ss_winmm_midi_host_input(100, 0x00643C90u);   /* Note On 60, velocity 100: at 5 ms */
    ss_winmm_midi_host_input(101, 0x00643C90u);   /* the other input port: not for this handle */
    vclock_ticks = 1007u * SS_TICKS_PER_MS;
    ss_winmm_midi_host_input(100, 0x00003C80u);   /* Note Off 60: at 7 ms */
    CHECK(ncalls == 0);
    ss_winmm_midi_in_deliver();
    CHECK(ncalls == 2);
    CHECK(calls[0].va == cb_in && calls[0].rcx == h_in && calls[0].rdx == SS_MIM_DATA && calls[0].r8 == inst && calls[0].r9 == 0x00643C90u);
    CHECK(calls[0].p2 == 5);
    CHECK(calls[1].va == cb_in && calls[1].rdx == SS_MIM_DATA && calls[1].r9 == 0x00003C80u && calls[1].p2 == 7);

    /* stopped: the messages are not queued; a queued buffer is returned by midiInStop as MIM_LONGDATA */
    memset(hdr, 0, sizeof hdr);
    CHECK(hdr_call(ss_imp_midiInPrepareHeader, h_in, hdr, SS_MIDIHDR_SIZE) == SS_MMSYSERR_NOERROR);
    CHECK(hdr_call(ss_imp_midiInAddBuffer, h_in, hdr, SS_MIDIHDR_SIZE) == SS_MMSYSERR_NOERROR);
    ncalls = 0;
    R[1] = h_in;
    ss_imp_midiInStop();
    CHECK(R[0] == SS_MMSYSERR_NOERROR);
    CHECK(ncalls == 1 && calls[0].rdx == SS_MIM_LONGDATA && calls[0].r9 == hdr_addr);
    flags = get_u32(hdr, SS_MIDIHDR_FLAGS);
    CHECK((flags & SS_MHDR_DONE) != 0 && (flags & SS_MHDR_INQUEUE) == 0);
    ncalls = 0;
    ss_winmm_midi_host_input(100, 0x00643C90u);
    ss_winmm_midi_in_deliver();
    CHECK(ncalls == 0);

    /* MIM_CLOSE at the close */
    ncalls = 0;
    R[1] = h_in;
    ss_imp_midiInClose();
    CHECK(R[0] == SS_MMSYSERR_NOERROR);
    CHECK(ncalls == 1 && calls[0].rdx == SS_MIM_CLOSE && calls[0].va == cb_in);

    /* an output: MOM_OPEN; a SysEx is refused with INVALPARAM and no MOM_DONE; a long message that is not a SysEx is done with MOM_DONE (with its header); MOM_CLOSE */
    ncalls = 0;
    CHECK(open_cb_call(ss_imp_midiOutOpen, &h_out, 0, cb_out, inst, SS_CALLBACK_FUNCTION) == SS_MMSYSERR_NOERROR);
    CHECK(ncalls == 1 && calls[0].rdx == SS_MOM_OPEN && calls[0].va == cb_out);
    memset(hdr, 0, sizeof hdr);
    put_u64(hdr, SS_MIDIHDR_LPDATA, (uint64_t)(uintptr_t)data);
    put_u32(hdr, SS_MIDIHDR_BUFLEN, sizeof data);
    put_u32(hdr, SS_MIDIHDR_RECORDED, sizeof data);
    CHECK(hdr_call(ss_imp_midiOutPrepareHeader, h_out, hdr, SS_MIDIHDR_SIZE) == SS_MMSYSERR_NOERROR);
    ncalls = 0;
    CHECK(hdr_call(ss_imp_midiOutLongMsg, h_out, hdr, SS_MIDIHDR_SIZE) == SS_MMSYSERR_INVALPARAM);
    CHECK(ncalls == 0);
    put_u64(hdr, SS_MIDIHDR_LPDATA, (uint64_t)(uintptr_t)note);
    CHECK(hdr_call(ss_imp_midiOutLongMsg, h_out, hdr, SS_MIDIHDR_SIZE) == SS_MMSYSERR_NOERROR);
    CHECK(ncalls == 1 && calls[0].rdx == SS_MOM_DONE && calls[0].r9 == hdr_addr);
    ncalls = 0;
    R[1] = h_out;
    ss_imp_midiOutClose();
    CHECK(R[0] == SS_MMSYSERR_NOERROR);
    CHECK(ncalls == 1 && calls[0].rdx == SS_MOM_CLOSE);
}

/* The page's messages come in through ss_js_midi_poll at a scheduler point (ss_winmm_midi_in_poll): the message of the handle's port reaches the
 * started input as MIM_DATA, the other port's does not. */
static void run_js_poll_input(void)
{
    uint64_t h_in = 0, inst = 0x77u;

    in_ports = 1;
    out_ports = 0;
    ncalls = 0;
    CHECK(open_cb_call(ss_imp_midiInOpen, &h_in, 0, 0x3000u, inst, SS_CALLBACK_FUNCTION) == SS_MMSYSERR_NOERROR);
    R[1] = h_in;
    ss_imp_midiInStart();
    CHECK(R[0] == SS_MMSYSERR_NOERROR);
    js_in[0] = 100; js_in[1] = 0x00643C90u;
    js_in[2] = 101; js_in[3] = 0x00643C90u;
    js_in[4] = 100; js_in[5] = 0x00003C80u;
    js_in_n = 3;
    ncalls = 0;
    ss_winmm_midi_in_poll();
    CHECK(js_in_n == 0);
    ss_winmm_midi_in_deliver();
    CHECK(ncalls == 2);
    CHECK(calls[0].va == 0x3000u && calls[0].rcx == h_in && calls[0].rdx == SS_MIM_DATA && calls[0].r8 == inst && calls[0].r9 == 0x00643C90u);
    CHECK(calls[1].rdx == SS_MIM_DATA && calls[1].r9 == 0x00003C80u);
    R[1] = h_in;
    ss_imp_midiInClose();
    CHECK(R[0] == SS_MMSYSERR_NOERROR);
}

static void set_name(uint32_t dir, uint32_t index, const char *ascii)
{
    uint32_t i, n = (uint32_t)strlen(ascii);

    for (i = 0; i < n; i++) name_w[dir][index][i] = (uint16_t)(uint8_t)ascii[i];
    name_n[dir][index] = n;
}

/* The names of the page's ports reach szPname: a name is written as UTF-16, a name longer than the 31 units before the NUL is cut (the NUL is
 * kept, and wTechnology after szPname is not touched), a high surrogate that ends the cut is dropped, and a port with no name keeps "Web MIDI n". */
static void run_port_names(void)
{
    uint8_t caps[96] = { 0 };
    uint32_t i;

    in_ports = 2;
    out_ports = 2;
    set_name(0, 1, "Keyboard");
    CHECK(caps_call(ss_imp_midiInGetDevCapsW, caps, 1, 76) == SS_MMSYSERR_NOERROR);
    CHECK(unit_at(caps, 8) == 'K' && unit_at(caps, 8 + 2 * 7) == 'd' && unit_at(caps, 8 + 2 * 8) == 0);

    memset(caps, 0, sizeof caps);
    CHECK(caps_call(ss_imp_midiInGetDevCapsW, caps, 0, 76) == SS_MMSYSERR_NOERROR);
    CHECK(unit_at(caps, 8) == 'W' && unit_at(caps, 8 + 2 * 9) == '1' && unit_at(caps, 8 + 2 * 10) == 0);

    set_name(1, 0, "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnop");
    memset(caps, 0, sizeof caps);
    CHECK(caps_call(ss_imp_midiOutGetDevCapsW, caps, 0, 84) == SS_MMSYSERR_NOERROR);
    for (i = 0; i < 31; i++) CHECK(unit_at(caps, 8 + 2 * i) == name_w[1][0][i]);
    CHECK(unit_at(caps, 8 + 2 * 31) == 0);
    CHECK(unit_at(caps, 72) == 1);

    /* a surrogate pair (2 units) that fits in the 31 units is kept whole */
    for (i = 0; i < 29; i++) name_w[1][1][i] = 'x';
    name_w[1][1][29] = 0xD83Cu;
    name_w[1][1][30] = 0xDFB9u;
    name_n[1][1] = 31;
    memset(caps, 0, sizeof caps);
    CHECK(caps_call(ss_imp_midiOutGetDevCapsW, caps, 1, 84) == SS_MMSYSERR_NOERROR);
    CHECK(unit_at(caps, 8 + 2 * 29) == 0xD83Cu && unit_at(caps, 8 + 2 * 30) == 0xDFB9u && unit_at(caps, 8 + 2 * 31) == 0);

    /* the same pair cut after unit 30 would leave its high surrogate alone: that unit is dropped and the NUL takes its place */
    for (i = 0; i < 30; i++) name_w[1][1][i] = 'x';
    name_w[1][1][30] = 0xD83Cu;
    name_w[1][1][31] = 0xDFB9u;
    name_n[1][1] = 32;
    memset(caps, 0, sizeof caps);
    CHECK(caps_call(ss_imp_midiOutGetDevCapsW, caps, 1, 84) == SS_MMSYSERR_NOERROR);
    CHECK(unit_at(caps, 8 + 2 * 29) == 'x' && unit_at(caps, 8 + 2 * 30) == 0);

    /* the name is written from the page's own length, so a short cb covers only the units it reaches */
    memset(caps, 0, sizeof caps);
    CHECK(caps_call(ss_imp_midiInGetDevCapsW, caps, 1, 10) == SS_MMSYSERR_NOERROR);
    CHECK(unit_at(caps, 8) == 'K' && caps[10] == 0 && caps[11] == 0);
}

int main(void)
{
    run_devices_without_ports();
    run_open_send_close();
    run_long_and_headers();
    run_midi_input_and_callbacks();
    run_js_poll_input();
    run_port_names();
    return 0;
}
"#;

#[test]
fn winmm_midi_devices_open_send_and_close_with_handle_checks() {
    let runtime_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
    let base = env::temp_dir().join(format!("ss_c_winmm_midi_{}", std::process::id()));
    let c_path = base.with_extension("c");
    let bin_path = base.with_extension("bin");
    let _cleanup = TempFiles(vec![c_path.clone(), bin_path.clone()]);

    fs::write(&c_path, C_WINMM_MIDI_HARNESS).expect("write C winmm MIDI harness");

    let compile = Command::new("cc")
        .args(["-std=gnu11", "-O2", "-Wall", "-Wextra", "-Werror"])
        .arg(format!("-I{}", runtime_dir.display()))
        .arg(&c_path)
        .arg("-o")
        .arg(&bin_path)
        .output()
        .expect("invoke cc to compile the winmm MIDI harness");
    assert!(
        compile.status.success(),
        "cc failed (status {:?}):\nstderr:\n{}",
        compile.status,
        String::from_utf8_lossy(&compile.stderr),
    );

    let run = Command::new(&bin_path).output().expect("run the winmm MIDI harness");
    assert!(
        run.status.success(),
        "winmm MIDI harness failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        run.status,
        String::from_utf8_lossy(&run.stdout),
        String::from_utf8_lossy(&run.stderr),
    );
}

/// The ASIO harnesses link no volume: ss_vfs_put_file records what the seed puts on it (the stub's path, size and first bytes).
const C_ASIO_VOLUME_STUB: &str = r#"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static uint16_t seeded_path[128];
static size_t seeded_len;
static uint64_t seeded_size;
static uint8_t seeded_head[2];
static int seeded_calls;

int ss_vfs_put_file(const uint16_t *wpath, uint8_t *data, uint64_t size)
{
    size_t i = 0;
    while (wpath[i] != 0 && i < 127) {
        seeded_path[i] = wpath[i];
        i++;
    }
    seeded_path[i] = 0;
    seeded_len = i;
    seeded_size = size;
    seeded_head[0] = data[0];
    seeded_head[1] = data[1];
    seeded_calls++;
    free(data);
    return 0;
}
"#;

const C_ASIO_CLOCK_HARNESS: &str = r#"
#include "ss_input.c"
#include "ss_asio.c"

#define CHECK(cond) do { if (!(cond)) { fprintf(stderr, "CHECK(%s) failed\n", #cond); exit(1); } } while (0)

uint64_t R[16];
static asio_drv driver;
static ss_audio_ring_t ring;
static double wall_ms = 123.25;
static unsigned callbacks;
static uint64_t block_ns[3];

/* The automation lane: a value is recorded from the input path (ss_input_host_mouse stamps the event with clk()) and the
 * guest applies it in the first block whose systemTime, in milliseconds, has reached the time it was recorded. */
typedef struct { uint32_t ms; int32_t value; int applied_block; int32_t applied_value; } auto_point;
static auto_point lane[2];
static unsigned lane_n;

static uint64_t read_asio64(uint64_t p) { return (ss_ld(p, 4) << 32) | ss_ld(p + 4, 4); }
void ss_sys_clock_advance_to(uint64_t ticks);

static void record_parameter(int32_t value)
{
    hwev *e;

    CHECK(lane_n < 2u);
    CHECK(ss_input_host_mouse(SS_IN_WHEEL, 10, 20, value) == 1);
    e = &evq[(ev_head + ev_n - 1u) % EV_MAX];
    CHECK(e->kind == SS_IN_WHEEL && e->data == value);
    lane[lane_n].ms = (uint32_t)(e->ticks / SS_TICKS_PER_MS);
    lane[lane_n].value = e->data;
    lane[lane_n].applied_block = -1;
    lane_n++;
}

static void play_automation(unsigned block, uint64_t time)
{
    uint64_t sys_ms = read_asio64(time + 0x18) / UINT64_C(1000000);
    unsigned i;

    for (i = 0; i < lane_n; i++) {
        if (lane[i].applied_block < 0 && lane[i].ms <= sys_ms) {
            lane[i].applied_block = (int)block;
            lane[i].applied_value = lane[i].value;
        }
    }
}

uint64_t ss_call_guest(uint64_t va, uint64_t time, uint64_t index, uint64_t direct, uint64_t unused)
{
    unsigned block = callbacks;
    (void)unused;

    CHECK(block < 3 && va == 1 && index == (block & 1u) && direct == 1);
    CHECK((ss_ld(time + 0x30, 4) & (ASIO_TIME_SYS_VALID | ASIO_TIME_POS_VALID)) == 3);
    CHECK(read_asio64(time + 0x20) == (uint64_t)block * driver.buf_size);
    block_ns[block] = read_asio64(time + 0x18);
    play_automation(block, time);

    /* The user records a value 5 ms into block 0 and 7.5 ms into block 1 (the clock moves on while the guest runs). */
    if (block == 0) {
        ss_sys_clock_advance_to(ss_sys_clock_ticks() + 5u * SS_TICKS_PER_MS);
        record_parameter(7001);
    } else if (block == 1) {
        ss_sys_clock_advance_to(ss_sys_clock_ticks() + SS_TICKS_PER_MS * 15u / 2u);
        record_parameter(9002);
    }

    if (++callbacks == 3) driver.running = 0;
    return 0;
}

void ss_stop(const char *api, const char *why) { fprintf(stderr, "%s: %s\n", api, why); abort(); }
void ss_warn(const char *api, uint64_t value) { (void)api; (void)value; }
int ss_audio_external(void) { return 1; }
double ss_tp_now(void) { return wall_ms; }
double ss_audio_now_ms(void) { return ss_tp_now(); }
int ss_thread_wall_paced(void) { return 1; }
ss_audio_ring_t *ss_audio_ring_get(void) { return &ring; }
float *ss_audio_ring_data(void) { static float unused[1]; return unused; }
void ss_audio_ring_sync_consumer(void) { }
void ss_audio_ring_set_state(uint32_t state) { ring.state = state; }
uint64_t ss_audio_consumed(void) { return ring.read_frames; }
void ss_audio_unlock_note(double first, uint32_t n) { (void)first; (void)n; }
void ss_tp_publish_planar(const float *l, const float *r, uint32_t n, double first, uint32_t rate)
{
    (void)l; (void)r; (void)n; (void)first; (void)rate;
    wall_ms += 12.5;
}
void ss_tp_capture_planar(float *l, float *r, uint32_t n) { (void)l; (void)r; (void)n; abort(); }
void ss_tp_asio_wait(uint32_t lead, uint32_t ms) { (void)lead; (void)ms; abort(); }
void ss_tp_asio_wake(uint32_t lead) { (void)lead; }
void ss_tp_asio_input(uint32_t on) { (void)on; }
uint32_t ss_tp_sample_rate(void) { return 44100u; }

/* The input path (ss_input.c) without a window: the stubs answer "no window, no pointer change, no queue". */
void ss_imp_SetCursor(void) { }
unsigned ss_thread_current(void) { return 0u; }
void ss_thread_wake_check(void) { }
ss_tqueue *ss_thread_queue(unsigned idx, int create) { (void)idx; (void)create; return NULL; }
int ss_thread_post(unsigned idx, uint64_t hwnd, uint32_t msg, uint64_t wp, uint64_t lp) { (void)idx; (void)hwnd; (void)msg; (void)wp; (void)lp; return 0; }
int ss_thread_in_message_wait(unsigned idx) { (void)idx; return 0; }
void ss_thread_log_locks(const char *what) { (void)what; }
int ss_win_api_trace_on(void) { return 0; }
void ss_win_trace_wndproc(const char *phase, const char *api, uint64_t h, uint32_t msg, uint64_t wp, uint64_t lp, uint64_t result, int has_result) { (void)phase; (void)api; (void)h; (void)msg; (void)wp; (void)lp; (void)result; (void)has_result; }
void ss_win_input_note(const char *what, uint32_t target_lid) { (void)what; (void)target_lid; }
uint32_t ss_win_detached_group(uint64_t hwnd, int *hosted) { (void)hwnd; *hosted = 0; return 0u; }
int ss_win_detached_view(uint64_t hwnd, int32_t *x, int32_t *y, unsigned *thread) { (void)hwnd; (void)x; (void)y; (void)thread; return 0; }
int ss_win_detached_host(uint64_t hwnd, int hosted) { (void)hwnd; (void)hosted; return 0; }
void ss_win_detached_resize(uint64_t hwnd, int32_t w, int32_t h) { (void)hwnd; (void)w; (void)h; }
int ss_win_input_view(uint64_t hwnd, ss_win_iview *v) { (void)hwnd; (void)v; return 0; }
void ss_win_pointer_set(int32_t x, int32_t y) { (void)x; (void)y; }
void ss_win_pointer_get(int32_t *x, int32_t *y) { (void)x; (void)y; }
void ss_win_host_pointer_set(int32_t x, int32_t y) { (void)x; (void)y; }
void ss_win_pointer_reclamp(void) { }
uint64_t ss_win_input_hit(int32_t x, int32_t y) { (void)x; (void)y; return 0; }
unsigned ss_win_input_hit_list(int32_t x, int32_t y, uint64_t *out, unsigned max) { (void)x; (void)y; (void)out; (void)max; return 0; }
unsigned ss_win_input_hit_group(uint64_t root, int32_t x, int32_t y, uint64_t *out, unsigned max) { (void)root; (void)x; (void)y; (void)out; (void)max; return 0; }
uint64_t ss_win_input_send(const char *api, uint64_t hwnd, uint32_t msg, uint64_t wp, uint64_t lp) { (void)api; (void)hwnd; (void)msg; (void)wp; (void)lp; return 0; }
void ss_win_input_showwindow(const char *api, uint64_t hwnd, int cmd) { (void)api; (void)hwnd; (void)cmd; }
unsigned ss_win_input_remaximize(int32_t dw, int32_t dh) { (void)dw; (void)dh; return 0; }
uint64_t ss_win_input_capture_any(unsigned *thread) { (void)thread; return 0; }
uint64_t ss_win_input_active(void) { return 0; }
uint64_t ss_win_input_key_target(unsigned *thread) { (void)thread; return 0; }
enum ss_f12_scope ss_win_input_f12_scope(uint64_t target, uint64_t *main, unsigned *shown) { (void)target; (void)main; (void)shown; return SS_F12_OTHER; }
void ss_win_input_activate(const char *api, uint64_t hwnd, uint64_t how) { (void)api; (void)hwnd; (void)how; }
unsigned ss_win_input_toplevels(uint64_t *handles, unsigned max) { (void)handles; (void)max; return 0; }
int ss_win_input_call_hooks(int id, unsigned thread, int ncode, uint64_t wp, uint64_t lp, const void *blob, unsigned len, uint64_t *result) { (void)id; (void)thread; (void)ncode; (void)wp; (void)lp; (void)blob; (void)len; (void)result; return 0; }

int main(void)
{
    uint64_t ns = 0;
    uint8_t time[128];
    float silence[128] = {0};

    driver = (asio_drv){ .running = 1, .buf_size = 128, .sample_rate = 44100, .use_time_info = 1,
                         .cb_buffer_switch_time_info = 1, .time_buf = time, .silence_buf = silence };
    ss_is_os_worker = 1;
    asio_thread_body((uintptr_t)&driver);
    CHECK(callbacks == 3 && driver.sample_pos == 256);
    CHECK(block_ns[1] - block_ns[0] == UINT64_C(12500000));
    CHECK(block_ns[2] - block_ns[1] == UINT64_C(12500000));

    /* Each recorded value is applied once, in the first block that starts at or after the time it was recorded. */
    CHECK(lane_n == 2u);
    CHECK(lane[0].applied_block == 1 && lane[0].applied_value == 7001);
    CHECK(lane[1].applied_block == 2 && lane[1].applied_value == 9002);

    /* GetSamplePosition on the UI thread reads the same clock that stamps the input records. */
    ss_is_os_worker = 0;
    R[1] = (uintptr_t)&driver;
    R[2] = 0;
    R[8] = (uintptr_t)&ns;
    m_get_sample_position();
    CHECK(R[0] == ASE_OK);
    CHECK(read_asio64((uintptr_t)&ns) / UINT64_C(1000000) == ss_sys_clock_ticks() / SS_TICKS_PER_MS);
    return 0;
}
"#;

fn run_asio_c_harness(tag: &str, source: &str) {
    let crate_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
    let runtime_dir = crate_dir.join("../../runtime");
    let base = crate_dir.join(format!("../../../.tmp-asio-{tag}-{}", std::process::id()));
    let c_path = base.with_extension("c");
    let bin_path = base.with_extension("bin");
    let _cleanup = TempFiles(vec![c_path.clone(), bin_path.clone()]);
    fs::write(&c_path, source).expect("write ASIO C harness");
    let compile = Command::new("cc")
        .args([
            "-std=gnu11",
            "-O2",
            "-ffunction-sections",
            "-fdata-sections",
            "-Wl,--gc-sections",
        ])
        .arg("-I")
        .arg(&runtime_dir)
        .arg(&c_path)
        .arg(runtime_dir.join("ss_sys.c"))
        .arg("-o")
        .arg(&bin_path)
        .output()
        .expect("compile ASIO C harness");
    assert!(compile.status.success(), "{}", String::from_utf8_lossy(&compile.stderr));
    let run = Command::new(&bin_path).output().expect("run ASIO C harness");
    assert!(
        run.status.success(),
        "ASIO C harness {}: {}",
        run.status,
        String::from_utf8_lossy(&run.stderr)
    );
}

const C_VMEM_ARENA_HARNESS: &str = r#"
#include <malloc.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_sys.h"

uint64_t R[16];

static uint32_t g_last_err;
void ss_set_last_error(uint32_t code) { g_last_err = code; }

#define CHECK(c) do { if (!(c)) { fprintf(stderr, "%s:%d: CHECK(%s) failed\n", __FILE__, __LINE__, #c); abort(); } } while (0)

#define MEM_COMMIT     0x1000u
#define MEM_RESERVE    0x2000u
#define MEM_DECOMMIT   0x4000u
#define MEM_RELEASE    0x8000u
#define MEM_TOP_DOWN   0x100000u
#define PAGE_NOACCESS  0x01u
#define PAGE_READWRITE 0x04u
#define MB (UINT64_C(1) << 20)
#define KB (UINT64_C(1) << 10)

static uint64_t vm_alloc(uint64_t addr, uint64_t size, uint32_t type, uint32_t prot)
{
    R[1] = addr;
    R[2] = size;
    R[8] = type;
    R[9] = prot;
    ss_imp_VirtualAlloc();
    return R[0];
}

static uint64_t vm_free(uint64_t addr, uint64_t size, uint32_t type)
{
    R[1] = addr;
    R[2] = size;
    R[8] = type;
    ss_imp_VirtualFree();
    return R[0];
}

static uint64_t heap_in_use(void)
{
    struct mallinfo2 m = mallinfo2();

    return (uint64_t)m.uordblks + (uint64_t)m.hblkhd;
}

int main(void)
{
    uint64_t before, mid, after, base, regions, i;
    uint64_t sizes[3] = { 4 * KB, 3 * MB + 4 * KB, 64 * KB };
    unsigned char *p;

    before = heap_in_use();
    base = vm_alloc(0, 4 * KB, MEM_RESERVE, PAGE_NOACCESS);
    CHECK(base != 0);
    CHECK(heap_in_use() - before < MB);
    CHECK(vm_free(base, 0, MEM_RELEASE) == 1);

    for (i = 0; i < 3; i++) {
        base = vm_alloc(0, sizes[i], MEM_RESERVE, PAGE_NOACCESS);
        CHECK(base != 0 && base % SS_ALLOC_GRANULARITY == 0);
        CHECK(vm_free(base, 0, MEM_RELEASE) == 1);
    }

    base = vm_alloc(0, 128 * KB, MEM_RESERVE, PAGE_NOACCESS);
    CHECK(base != 0);
    p = (unsigned char *)(uintptr_t)base;
    memset(p, 0xCD, 128 * KB);
    CHECK(vm_alloc(base, 128 * KB, MEM_COMMIT, PAGE_READWRITE) == base);
    for (i = 0; i < 128 * KB; i++) CHECK(p[i] == 0);

    memset(p, 0xAB, 128 * KB);
    CHECK(vm_free(base, 4 * KB, MEM_DECOMMIT) == 1);
    CHECK(vm_alloc(base, 4 * KB, MEM_COMMIT, PAGE_READWRITE) == base);
    for (i = 0; i < 4 * KB; i++) CHECK(p[i] == 0);
    for (i = 4 * KB; i < 128 * KB; i++) CHECK(p[i] == 0xAB);
    CHECK(vm_free(base, 0, MEM_RELEASE) == 1);

    regions = ss_sys_region_count();
    before = heap_in_use();
    base = vm_alloc(0, 8 * MB, MEM_RESERVE | MEM_COMMIT, PAGE_READWRITE);
    CHECK(base != 0 && base % SS_ALLOC_GRANULARITY == 0);
    CHECK(ss_sys_region_count() == regions + 1);
    mid = heap_in_use();
    CHECK(mid >= before + 8 * MB);
    CHECK(vm_free(base, 0, MEM_RELEASE) == 1);
    CHECK(ss_sys_region_count() == regions);
    after = heap_in_use();
    CHECK(mid >= after + 8 * MB);

    base = vm_alloc(0, 4 * KB, MEM_RESERVE, PAGE_NOACCESS);
    CHECK(base != 0);
    g_last_err = 0;
    CHECK(vm_alloc(base, 4 * KB, MEM_RESERVE, PAGE_NOACCESS) == 0);
    CHECK(g_last_err == 487u);
    CHECK(vm_alloc(UINT64_C(0x40000000), 4 * KB, MEM_RESERVE, PAGE_NOACCESS) == 0);
    CHECK(g_last_err == 487u);
    CHECK(vm_free(base, 0, MEM_RELEASE) == 1);

    base = vm_alloc(0, 64 * KB, MEM_RESERVE | MEM_TOP_DOWN, PAGE_NOACCESS);
    CHECK(base != 0 && base % SS_ALLOC_GRANULARITY == 0);
    CHECK(vm_free(base, 0, MEM_RELEASE) == 1);

    base = ss_sys_host_reserve(0, 64 * KB);
    CHECK(base != 0 && base % SS_ALLOC_GRANULARITY == 0);
    CHECK(ss_sys_host_reserve(base, 4 * KB) == 0);
    ss_sys_host_release(base + 4 * KB);
    ss_sys_host_release(base);
    ss_sys_host_release(base);

    printf("vmem arena: ok\n");
    return 0;
}
"#;

#[test]
fn vmem_arena_reserves_host_blocks_on_demand_and_releases_them() {
    let crate_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
    let runtime_dir = crate_dir.join("../../runtime");
    let base = crate_dir.join(format!("../../../.tmp-vmem-arena-{}", std::process::id()));
    let c_path = base.with_extension("c");
    let bin_path = base.with_extension("bin");
    let _cleanup = TempFiles(vec![c_path.clone(), bin_path.clone()]);
    fs::write(&c_path, C_VMEM_ARENA_HARNESS).expect("write arena C harness");
    let compile = Command::new("cc")
        .args([
            "-std=gnu11",
            "-O1",
            "-DSS_VMEM_ARENA",
            "-no-pie",
            "-Wl,--unresolved-symbols=ignore-all",
        ])
        .arg("-I")
        .arg(&runtime_dir)
        .arg(&c_path)
        .arg(runtime_dir.join("ss_sys.c"))
        .arg("-o")
        .arg(&bin_path)
        .output()
        .expect("compile arena harness");
    assert!(
        compile.status.success(),
        "cc failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        compile.status,
        String::from_utf8_lossy(&compile.stdout),
        String::from_utf8_lossy(&compile.stderr),
    );
    let run = Command::new(&bin_path).output().expect("run arena harness");
    assert!(
        run.status.success(),
        "arena harness {:?}:\nstdout:\n{}\nstderr:\n{}",
        run.status,
        String::from_utf8_lossy(&run.stdout),
        String::from_utf8_lossy(&run.stderr),
    );
}

#[test]
fn asio_block_timestamps_match_parameter_input_clock() {
    run_asio_c_harness("clock", &format!("{C_ASIO_VOLUME_STUB}{C_ASIO_CLOCK_HARNESS}"));
}

const C_ASIO_INPUT_HARNESS: &str = r#"
#include "ss_asio.c"

#define CHECK(cond) do { if (!(cond)) { fprintf(stderr, "CHECK(%s) failed\n", #cond); exit(1); } } while (0)

uint64_t R[16];
static asio_drv driver;
static ss_audio_ring_t ring;
static float silence[128];
static float inbuf[2][2][128];
static unsigned mic_calls;
static unsigned guest_calls;
static unsigned input_calls;
static uint32_t input_last[4];

void ss_stop(const char *api, const char *why) { fprintf(stderr, "%s: %s\n", api, why); abort(); }
void ss_warn(const char *api, uint64_t value) { (void)api; (void)value; }
int ss_audio_external(void) { return 1; }
double ss_tp_now(void) { return 0.0; }
double ss_audio_now_ms(void) { return 0.0; }
ss_audio_ring_t *ss_audio_ring_get(void) { return &ring; }
float *ss_audio_ring_data(void) { static float unused[1]; return unused; }
void ss_audio_ring_sync_consumer(void) { }
void ss_audio_ring_open(uint32_t rate) { (void)rate; }
void ss_audio_clock_start(void) { }
void ss_audio_ring_set_state(uint32_t state) { ring.state = state; }
uint64_t ss_audio_consumed(void) { return ring.read_frames; }
void ss_audio_unlock_note(double first, uint32_t n) { (void)first; (void)n; }
void ss_tp_publish_planar(const float *l, const float *r, uint32_t n, double first, uint32_t rate) { (void)l; (void)r; (void)n; (void)first; (void)rate; }
/* the host hands over a non-silent stereo block per quantum: block k carries (k + 1) / 8 on the left and its negative on the right */
void ss_tp_capture_planar(float *l, float *r, uint32_t n)
{
    float v = (float)(mic_calls + 1u) * 0.125f;
    unsigned i;

    mic_calls++;
    for (i = 0; i < n; i++) { l[i] = v; r[i] = -v; }
}
void ss_tp_asio_wait(uint32_t lead, uint32_t ms) { (void)lead; (void)ms; }
void ss_tp_asio_wake(uint32_t lead) { (void)lead; }
void ss_tp_asio_input(uint32_t on) { CHECK(input_calls < 4u); input_last[input_calls++] = on; }
uint32_t ss_tp_sample_rate(void) { return 44100u; }
uint64_t ss_thread_spawn(void (*body)(uint64_t), uint64_t arg) { (void)body; (void)arg; return 0; }
uint64_t ss_thread_spawn_os(void (*body)(uint64_t), uint64_t arg, int *is_os_out) { (void)body; (void)arg; *is_os_out = 0; return 0x77u; }
unsigned ss_thread_current(void) { return 0u; }
ss_thread_pstate *ss_thread_pstate_of(uint64_t handle, int *ok) { (void)handle; *ok = 0; return NULL; }
void ss_thread_note_priority(uint64_t handle, int32_t level) { (void)handle; (void)level; }

/* the guest's callback reads the input buffers of the block it is given: both channels hold the block's capture */
uint64_t ss_call_guest(uint64_t va, uint64_t index, uint64_t direct, uint64_t r8, uint64_t r9)
{
    unsigned k = guest_calls;
    unsigned ch, i;
    uint32_t idx = (uint32_t)index;

    (void)r8; (void)r9;
    CHECK(va == 1 && direct == 1 && idx == (k & 1u));
    for (ch = 0; ch < 2; ch++) {
        const float *b = driver.in_buf[ch][idx];
        float want = (float)(k + 1u) * 0.125f * (ch ? -1.0f : 1.0f);

        CHECK(b != NULL);
        for (i = 0; i < 128; i++) CHECK(b[i] == want);
    }
    guest_calls++;
    if (guest_calls == 2) {
        R[1] = (uintptr_t)&driver;
        m_stop();
    }
    return 0;
}

int main(void)
{
    driver.bufs_created = 1;
    driver.buf_size = 128;
    driver.sample_rate = 44100;
    driver.silence_buf = silence;
    driver.cb_buffer_switch = 1;
    ss_is_os_worker = 1;

    R[1] = (uintptr_t)&driver;
    m_start();
    CHECK(R[0] == ASE_OK && driver.running == 1);
    CHECK(input_calls == 0);
    m_stop();
    CHECK(driver.running == 0 && input_calls == 0);

    driver.in_active[0] = 1;
    driver.in_active[1] = 1;
    driver.in_buf[0][0] = inbuf[0][0];
    driver.in_buf[0][1] = inbuf[0][1];
    driver.in_buf[1][0] = inbuf[1][0];
    driver.in_buf[1][1] = inbuf[1][1];
    R[1] = (uintptr_t)&driver;
    m_start();
    CHECK(R[0] == ASE_OK && input_calls == 1 && input_last[0] == 1);

    asio_thread_body((uintptr_t)&driver);
    CHECK(mic_calls == 2 && guest_calls == 2);
    CHECK(driver.sample_pos == 128);
    CHECK(driver.running == 0 && input_calls == 2 && input_last[1] == 0);
    return 0;
}
"#;

#[test]
fn asio_input_stream_requests_the_microphone_and_delivers_captured_pcm() {
    run_asio_c_harness("input", &format!("{C_ASIO_VOLUME_STUB}{C_ASIO_INPUT_HARNESS}"));
}

/// Issue #2250 (review): the seed puts the driver's stub (a 64-byte file that starts with MZ) on the volume at SS_ASIO_DLL_PATH, the path the registry names.
#[test]
fn asio_seed_puts_the_driver_stub_on_the_volume_at_its_registered_path() {
    run_asio_c_harness("seed", &format!("{C_ASIO_VOLUME_STUB}{C_ASIO_SEED_HARNESS}"));
}

/// Issue #2794: the device rate is the page's (ss_tp_sample_rate). With the page at 48000 the virtual ASIO driver starts at 48000, reports and accepts 48000 and refuses 44100.
#[test]
fn asio_device_rate_follows_the_page_rate() {
    run_asio_c_harness("rate", &format!("{C_ASIO_VOLUME_STUB}{C_ASIO_RATE_HARNESS}"));
}

const C_ASIO_RATE_HARNESS: &str = r#"
#include "ss_asio.c"

#define CHECK(cond) do { if (!(cond)) { fprintf(stderr, "CHECK(%s) failed\n", #cond); exit(1); } } while (0)

uint64_t R[16];
static uint8_t xmm[32];
static uint32_t opened_rate;

void *ss_xmm_native_ptr(void) { return xmm; }
static void set_xmm1(double v) { memset(xmm, 0, sizeof xmm); memcpy(xmm + 16, &v, 8); }

uint32_t ss_tp_sample_rate(void) { return 48000u; }
void ss_audio_ring_open(uint32_t rate) { opened_rate = rate; }
void ss_stop(const char *api, const char *why) { fprintf(stderr, "%s: %s\n", api, why); abort(); }
void ss_warn(const char *api, uint64_t value) { (void)api; (void)value; }

int main(void)
{
    uint64_t obj = 0;
    uint32_t hr = 1;
    double rate = 0.0;
    asio_drv *d;

    CHECK(ss_asio_cocreate((uint64_t)(uintptr_t)CLSID_SIGNATURE_STUDIO_ASIO, 0, 0, (uint64_t)(uintptr_t)CLSID_SIGNATURE_STUDIO_ASIO, (uint64_t)(uintptr_t)&obj, &hr) == 1);
    CHECK(hr == HR_S_OK && obj != 0);
    d = (asio_drv *)(uintptr_t)obj;
    CHECK(d->sample_rate == 48000.0);

    R[1] = obj;
    R[2] = (uint64_t)(uintptr_t)&rate;
    m_get_sample_rate();
    CHECK(R[0] == ASE_OK && rate == 48000.0);

    set_xmm1(48000.0);
    m_can_sample_rate();
    CHECK(R[0] == ASE_OK);
    set_xmm1(44100.0);
    m_can_sample_rate();
    CHECK(R[0] == (uint32_t)ASE_NotPresent);

    set_xmm1(44100.0);
    m_set_sample_rate();
    CHECK(R[0] == (uint32_t)ASE_NotPresent && d->sample_rate == 48000.0 && opened_rate == 0);
    set_xmm1(48000.0);
    m_set_sample_rate();
    CHECK(R[0] == ASE_OK && d->sample_rate == 48000.0 && opened_rate == 48000u);
    opened_rate = 0;
    set_xmm1(0.0);
    m_set_sample_rate();
    CHECK(R[0] == ASE_OK && opened_rate == 48000u);
    return 0;
}
"#;

const C_ASIO_SEED_HARNESS: &str = r#"
#include "ss_asio.c"

#define CHECK(cond) do { if (!(cond)) { fprintf(stderr, "CHECK(%s) failed\n", #cond); exit(1); } } while (0)

uint64_t R[16];

void ss_set_last_error(uint32_t code)
{
    (void)code;
}

int main(void)
{
    static const char path[] = SS_ASIO_DLL_PATH;
    size_t i;

    ss_asio_seed_environment();
    CHECK(seeded_calls == 1);
    CHECK(seeded_len == strlen(path));
    for (i = 0; i < seeded_len; i++) CHECK(seeded_path[i] == (uint16_t)(unsigned char)path[i]);
    CHECK(seeded_size == 64u);
    CHECK(seeded_head[0] == 'M' && seeded_head[1] == 'Z');
    ss_asio_seed_environment();
    CHECK(seeded_calls == 1);
    return 0;
}
"#;

fn run_memdc_caps_suite(dpr: Option<&str>, want_dpi: &str) {
    let runtime_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
    let pid = std::process::id();
    let tag = dpr.unwrap_or("default");
    let base = env::temp_dir().join(format!("ss_memdc_caps_{pid}_{tag}"));
    let c_path = base.with_extension("c");
    let bin_path = base.with_extension("bin");
    let _cleanup = TempFiles(vec![c_path.clone(), bin_path.clone()]);

    fs::write(&c_path, C_MEMDC_CAPS_HARNESS).expect("write C memdc caps harness");

    let compile = Command::new("cc")
        .args(["-std=gnu11", "-O2", "-Wall", "-Wextra", "-Werror"])
        .arg(format!("-I{}", runtime_dir.display()))
        .arg(&c_path)
        .arg(runtime_dir.join("ss_gdc.c"))
        .arg(runtime_dir.join("ss_gdi.c"))
        .arg(runtime_dir.join("ss_raster.c"))
        .arg("-o")
        .arg(&bin_path)
        .output()
        .expect("invoke cc to compile memdc caps test");

    assert!(
        compile.status.success(),
        "cc failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        compile.status,
        String::from_utf8_lossy(&compile.stdout),
        String::from_utf8_lossy(&compile.stderr),
    );

    let mut cmd = Command::new(&bin_path);
    cmd.arg(want_dpi)
        .env_remove("SS_MONITOR_W")
        .env_remove("SS_MONITOR_H")
        .env_remove("SS_MONITOR_DPR");
    if let Some(val) = dpr {
        cmd.env("SS_MONITOR_DPR", val);
    }
    let run = cmd.output().expect("run compiled memdc caps test");

    assert!(
        run.status.success(),
        "memdc caps test ({tag}) failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        run.status,
        String::from_utf8_lossy(&run.stdout),
        String::from_utf8_lossy(&run.stderr),
    );
}

#[test]
fn memdc_get_device_caps_answers_dpi_and_bitmap_caps() {
    run_memdc_caps_suite(None, "96");
    run_memdc_caps_suite(Some("20000"), "192");
}

/// The save of the user's files (ss_vfs.c kept_file). The path normalizer of ss-rt-rust
/// (ss_rt_path_parse) and the wildcard matcher are reduced to what the absolute paths of this test need.
const C_VFS_PERSIST_HARNESS: &str = r#"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_imports.h"
#include "ss_vfs.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

#define ATTR_DIR_BIT   0x10u
#define ATTR_NORMAL_   0x80u
#define GENERIC_READ_  0x80000000u
#define GENERIC_WRITE_ 0x40000000u
#define CREATE_NEW_    1u
#define CREATE_ALWAYS_ 2u
#define OPEN_EXISTING_ 3u
#define FILE_SHARE_READ_ 1u
#define PCM_BYTES 4096u

/* the journal's file and directory ops (ss_reg.h / reg.rs REG_OP_FILE_PUT, REG_OP_FILE_DEL, REG_OP_DIR_MAKE) */
enum { OP_FILE_PUT = 5, OP_FILE_DEL = 6, OP_DIR_MAKE = 7 };

uint64_t R[16];
static uint64_t g_stack[16];
static uint32_t g_last_err;

void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "UNEXPECTED ss_stop(%s): %s\n", api ? api : "", why ? why : "");
    abort();
}

void ss_set_last_error(uint32_t code)
{
    g_last_err = code;
}

uint16_t ss_w_fold(uint16_t c)
{
    return (c >= 'A' && c <= 'Z') ? (uint16_t)(c + ('a' - 'A')) : c;
}

int ss_w_icmp(const uint16_t *a, size_t an, const uint16_t *b, size_t bn)
{
    size_t i, n = an < bn ? an : bn;
    for (i = 0; i < n; i++) {
        uint16_t x = ss_w_fold(a[i]), y = ss_w_fold(b[i]);
        if (x != y) return x < y ? -1 : 1;
    }
    return an < bn ? -1 : (an > bn ? 1 : 0);
}

size_t ss_w_len(const uint16_t *s)
{
    size_t n = 0;
    while (s[n]) n++;
    return n;
}

uint16_t *ss_w_read_alloc(const char *api, uint64_t guest, size_t maxlen, size_t *len)
{
    const uint16_t *s = (const uint16_t *)(uintptr_t)guest;
    size_t n = ss_w_len(s);
    uint16_t *out;
    if (n > maxlen) ss_stop(api, "too long");
    out = malloc((n + 1u) * sizeof *out);
    CHECK(out != NULL);
    memcpy(out, s, (n + 1u) * sizeof *out);
    if (len) *len = n;
    return out;
}

void ss_w_write(uint64_t dst, const uint16_t *src, size_t units)
{
    (void)dst;
    (void)src;
    (void)units;
    ss_stop("ss_w_write", "not used by this test");
}

uint16_t *ss_w_from_ascii(const char *s)
{
    (void)s;
    ss_stop("ss_w_from_ascii", "not used by this test");
    return NULL;
}

const uint16_t *ss_env_get(const uint16_t *name)
{
    (void)name;
    ss_stop("ss_env_get", "not used by this test");
    return NULL;
}

typedef struct {
    const uint16_t *ptr;
    size_t len;
} ss_rt_wslice;

static int is_sep16(uint16_t c)
{
    return c == '\\' || c == '/';
}

int32_t ss_rt_is_windows_device(const uint16_t *c, size_t cl)
{
    static const char *const names[] = { "CON", "PRN", "AUX", "NUL" };
    size_t k, i;
    for (k = 0; k < sizeof names / sizeof names[0]; k++) {
        size_t nl = strlen(names[k]);
        if (cl != nl) continue;
        for (i = 0; i < nl && ss_w_fold(c[i]) == ss_w_fold((uint16_t)(unsigned char)names[k][i]); i++) {
        }
        if (i == nl) return 1;
    }
    return 0;
}

int32_t ss_rt_path_parse(const uint16_t *s, size_t len, int32_t wild, const ss_rt_wslice *cwd, size_t cwd_n,
                         ss_rt_wslice *out, size_t out_cap, size_t *out_n, int32_t *out_trail, int32_t *out_wild)
{
    size_t n = 0, i = 0, k;
    *out_n = 0;
    *out_trail = 0;
    *out_wild = 0;
    if (len == 0) return 1;
    if (len >= 2 && s[1] == ':') {
        if (len < 3 || ss_w_fold(s[0]) != 'c' || !is_sep16(s[2])) return 1;
        i = 2;
    } else if (is_sep16(s[0])) {
        if (len >= 2 && is_sep16(s[1])) return 1;
    } else {
        for (k = 0; k < cwd_n; k++) {
            if (n >= out_cap) return -1;
            out[n++] = cwd[k];
        }
    }
    while (i < len) {
        size_t j = i, cl;
        while (j < len && !is_sep16(s[j])) j++;
        cl = j - i;
        if (cl == 1 && s[i] == '.') {
        } else if (cl == 2 && s[i] == '.' && s[i + 1] == '.') {
            if (n > 0) n--;
        } else if (cl > 0) {
            size_t c;
            if (cl > 255u) return 1;
            for (c = 0; c < cl; c++) {
                uint16_t ch = s[i + c];
                if (ch < 32 || ch == '<' || ch == '>' || ch == '"' || ch == '|' || ch == ':') return 1;
                if (ch == '*' || ch == '?') {
                    if (!wild || j != len) return 1;
                    *out_wild = 1;
                }
            }
            if (ss_rt_is_windows_device(s + i, cl)) return 1;
            if (n >= out_cap) return -1;
            out[n].ptr = s + i;
            out[n].len = cl;
            n++;
        }
        i = j + 1;
    }
    *out_n = n;
    *out_trail = is_sep16(s[len - 1]) ? 1 : 0;
    return 0;
}

static int wild_match16(const uint16_t *p, size_t pl, const uint16_t *s, size_t sl)
{
    while (pl > 0) {
        if (p[0] == '*') {
            size_t k;
            for (k = 0; k <= sl; k++)
                if (wild_match16(p + 1, pl - 1, s + k, sl - k)) return 1;
            return 0;
        }
        if (sl == 0) return 0;
        if (p[0] != '?' && ss_w_fold(p[0]) != ss_w_fold(s[0])) return 0;
        p++;
        pl--;
        s++;
        sl--;
    }
    return sl == 0;
}

int32_t ss_rt_wild_match(const uint16_t *pat, size_t plen, const uint16_t *name, size_t nlen)
{
    return wild_match16(pat, plen, name, nlen);
}

/* The records the page would journal, in order (the save). */
typedef struct {
    int op;
    uint16_t path[260];
    size_t plen;
    uint8_t *data;
    uint64_t size;
} saved_rec;

#define MAX_RECS 16
static saved_rec g_recs[MAX_RECS];
static size_t g_nrecs;

static void save_rec(int op, const uint16_t *w, size_t n, const uint8_t *data, uint64_t size)
{
    saved_rec *r;
    CHECK(g_nrecs < MAX_RECS);
    CHECK(n < 260u);
    r = &g_recs[g_nrecs++];
    r->op = op;
    memcpy(r->path, w, n * sizeof *w);
    r->path[n] = 0;
    r->plen = n;
    r->size = size;
    r->data = NULL;
    if (size) {
        r->data = malloc((size_t)size);
        CHECK(r->data != NULL);
        memcpy(r->data, data, (size_t)size);
    }
}

void ss_kept_file_put(const uint16_t *w, size_t n, const uint8_t *data, uint64_t size)
{
    save_rec(OP_FILE_PUT, w, n, data, size);
}

void ss_kept_file_del(const uint16_t *w, size_t n)
{
    save_rec(OP_FILE_DEL, w, n, NULL, 0);
}

void ss_kept_dir_make(const uint16_t *w, size_t n)
{
    save_rec(OP_DIR_MAKE, w, n, NULL, 0);
}

/* the watch list of the file dialogs (ss_filedlg.c, Issue #2367): the calls that ss_imp_CreateFileW makes for a file opened for writing, and the length of the path it passes */
static unsigned g_watch_calls;
static size_t g_watch_units;
void ss_filedlg_saved_write_open(const uint16_t *w)
{
    g_watch_calls++;
    g_watch_units = ss_w_len(w);
}

static void to_utf16(const char *s, uint16_t *buf, size_t cap)
{
    size_t i, n = strlen(s);
    CHECK(n + 1u <= cap);
    for (i = 0; i <= n; i++) buf[i] = (uint16_t)(unsigned char)s[i];
}

/* the last record of `op` for `path` (the latest change wins) */
static const saved_rec *find_rec(int op, const char *path)
{
    size_t i, n = strlen(path);
    for (i = g_nrecs; i-- > 0;) {
        const saved_rec *r = &g_recs[i];
        size_t k;
        if (r->op != op || r->plen != n) continue;
        for (k = 0; k < n && r->path[k] == (uint16_t)(unsigned char)path[k]; k++) {
        }
        if (k == n) return r;
    }
    return NULL;
}

static uint64_t call_create_file(const char *path, uint32_t access, uint32_t share, uint32_t disp)
{
    uint16_t w[260];
    to_utf16(path, w, 260u);
    memset(g_stack, 0, sizeof g_stack);
    g_stack[5] = disp;
    g_stack[6] = ATTR_NORMAL_;
    R[1] = (uint64_t)(uintptr_t)w;
    R[2] = access;
    R[4] = (uint64_t)(uintptr_t)g_stack;
    R[8] = share;
    R[9] = 0;
    ss_imp_CreateFileW();
    return R[0];
}

static void call_write(uint64_t h, const uint8_t *buf, uint32_t n)
{
    uint32_t written = 0;
    memset(g_stack, 0, sizeof g_stack);
    R[1] = h;
    R[2] = (uint64_t)(uintptr_t)buf;
    R[4] = (uint64_t)(uintptr_t)g_stack;
    R[8] = n;
    R[9] = (uint64_t)(uintptr_t)&written;
    ss_imp_WriteFile();
    CHECK(R[0] == 1u);
    CHECK(written == n);
}

static void call_close(uint64_t h)
{
    R[1] = h;
    ss_imp_CloseHandle();
    CHECK(R[0] == 1u);
}

static void call_mkdir(const char *path)
{
    uint16_t w[260];
    to_utf16(path, w, 260u);
    R[1] = (uint64_t)(uintptr_t)w;
    R[2] = 0;
    ss_imp_CreateDirectoryW();
    CHECK(R[0] == 1u);
}

static int state_of(const char *path, uint64_t *size, unsigned *opens, const uint8_t **data)
{
    uint16_t w[260];
    uint64_t wt = 0;
    to_utf16(path, w, 260u);
    return ss_vfs_file_state(w, size, opens, &wt, data);
}

static void fill_pcm(uint8_t *pcm, size_t n)
{
    size_t i;
    for (i = 0; i + 1u < n; i += 2u) {
        uint16_t s = (uint16_t)(((i * 37u) ^ 0x5A5Au) & 0xFFFFu);
        pcm[i] = (uint8_t)(s & 0xFFu);
        pcm[i + 1u] = (uint8_t)(s >> 8);
    }
}

static void test_vfs_save(void)
{
    static const char dir_proj[] = "C:\\Users\\user\\Projects";
    static const char dir_samples[] = "C:\\Users\\user\\Projects\\Samples";
    static const char f_empty[] = "C:\\Users\\user\\Projects\\empty.flp";
    static const char f_take[] = "C:\\Users\\user\\Projects\\take.wav";
    static const char f_trunc[] = "C:\\Users\\user\\Projects\\trunc.wav";
    uint8_t pcm[PCM_BYTES];
    uint16_t w[260];
    const saved_rec *r;
    uint64_t h;

    fill_pcm(pcm, sizeof pcm);
    to_utf16("C:\\Users\\user", w, 260u);
    CHECK(ss_vfs_make_dirs(w) == 0);

    /* Session 1: the guest makes two folders, an empty project file, a PCM file, and a second file that it writes and then truncates to 0 bytes. */
    call_mkdir(dir_proj);
    call_mkdir(dir_samples);

    h = call_create_file(f_empty, GENERIC_WRITE_, 0, CREATE_NEW_);
    CHECK(h != 0xFFFFFFFFFFFFFFFFu);
    call_close(h);

    h = call_create_file(f_take, GENERIC_WRITE_, 0, CREATE_NEW_);
    CHECK(h != 0xFFFFFFFFFFFFFFFFu);
    call_write(h, pcm, PCM_BYTES);
    call_close(h);

    h = call_create_file(f_trunc, GENERIC_WRITE_, 0, CREATE_NEW_);
    CHECK(h != 0xFFFFFFFFFFFFFFFFu);
    call_write(h, pcm, 1024u);
    call_close(h);
    h = call_create_file(f_trunc, GENERIC_WRITE_, 0, CREATE_ALWAYS_);
    CHECK(h != 0xFFFFFFFFFFFFFFFFu);
    call_close(h);

    /* The save: one record per changed path under the profile. An empty file is a record of size 0, not a removal. */
    r = find_rec(OP_DIR_MAKE, dir_proj);
    CHECK(r != NULL);
    r = find_rec(OP_DIR_MAKE, dir_samples);
    CHECK(r != NULL);
    r = find_rec(OP_FILE_PUT, f_empty);
    CHECK(r != NULL);
    CHECK(r->size == 0);
    r = find_rec(OP_FILE_PUT, f_take);
    CHECK(r != NULL);
    CHECK(r->size == PCM_BYTES);
    CHECK(memcmp(r->data, pcm, PCM_BYTES) == 0);
    r = find_rec(OP_FILE_PUT, f_trunc);
    CHECK(r != NULL);
    CHECK(r->size == 0);
    CHECK(find_rec(OP_FILE_DEL, f_empty) == NULL);
}

static void make_dirs(const char *path)
{
    uint16_t w[260];
    to_utf16(path, w, 260u);
    CHECK(ss_vfs_make_dirs(w) == 0);
}

static void make_file_in(const char *dir, const char *name)
{
    char path[512];
    uint64_t h;
    snprintf(path, sizeof path, "%s\\%s", dir, name);
    h = call_create_file(path, GENERIC_WRITE_, 0, CREATE_NEW_);
    CHECK(h != 0xFFFFFFFFFFFFFFFFu);
    call_close(h);
}

static void list_folder(const char *dir)
{
    uint8_t data[SS_FIND_DATA_SIZE];
    uint16_t w[260];
    char pattern[512];
    snprintf(pattern, sizeof pattern, "%s\\*.*", dir);
    to_utf16(pattern, w, 260u);
    R[1] = (uint64_t)(uintptr_t)w;
    R[2] = (uint64_t)(uintptr_t)data;
    ss_imp_FindFirstFileW();
    CHECK(R[0] != 0xFFFFFFFFFFFFFFFFu);
}

/* Issue #2250: a streamed user file keeps its bytes in the host store. The host store is a sparse temporary file, so the offsets past 256 MiB cost no memory. */
#define MIB_ (UINT64_C(1) << 20)
static int host_fd = -1;
static int host_refuse_writes;
static int host_partial_write;
static int host_writes_ok = -1;   /* -1: no limit; else the writes that still succeed before the next one fails */
static int host_refuse_close;
static int host_refuse_open;
static int host_reads_left = -1;   /* -1: no limit; else the reads that still succeed before the next one fails */

static int host_close_commit;
static unsigned host_commits;   /* the closes that publish (commit) a staged file: the host keeps the old bytes of every other save */
static int host_close_fn(void *ctx, unsigned file, int commit)
{
    (void)ctx;
    (void)file;
    host_close_commit = commit;
    if (commit) host_commits++;
    return !host_refuse_close;
}

static int host_read_fn(void *ctx, unsigned file, uint64_t off, void *dst, size_t n)
{
    size_t got = 0;
    (void)ctx;
    (void)file;
    if (host_reads_left == 0) return 0;
    if (host_reads_left > 0) host_reads_left--;
    while (got < n) {
        ssize_t r = pread(host_fd, (uint8_t *)dst + got, n - got, (off_t)(off + got));
        if (r <= 0) return 0;
        got += (size_t)r;
    }
    return 1;
}

static int host_write_fn(void *ctx, unsigned file, uint64_t off, const void *src, size_t n, int replace)
{
    size_t done = 0;
    (void)ctx;
    (void)file;
    (void)replace;
    if (host_refuse_writes) return 0;
    if (host_writes_ok == 0) return 0;
    if (host_writes_ok > 0) host_writes_ok--;
    if (host_partial_write) {
        CHECK(n > 1 && pwrite(host_fd, src, 1, (off_t)off) == 1);
        return 0;
    }
    while (done < n) {
        ssize_t w = pwrite(host_fd, (const uint8_t *)src + done, n - done, (off_t)(off + done));
        if (w <= 0) return 0;
        done += (size_t)w;
    }
    return 1;
}

static int host_truncate_fn(void *ctx, unsigned file, uint64_t size)
{
    (void)ctx;
    (void)file;
    return ftruncate(host_fd, (off_t)size) == 0;
}

static int host_open_fn(void *ctx, unsigned file, uint64_t *size)
{
    struct stat st;
    (void)ctx;
    (void)file;
    if (host_refuse_open) return 0;
    if (fstat(host_fd, &st) != 0) return 0;
    *size = (uint64_t)st.st_size;
    return 1;
}

static uint64_t call_seek(uint64_t h, uint64_t dist, uint32_t method)
{
    uint64_t np = 0;
    R[1] = h;
    R[2] = dist;
    R[8] = (uint64_t)(uintptr_t)&np;
    R[9] = method;
    ss_imp_SetFilePointerEx();
    CHECK(R[0] == 1u);
    return np;
}

static uint32_t call_read(uint64_t h, uint8_t *buf, uint32_t n)
{
    uint32_t got = 0;
    memset(g_stack, 0, sizeof g_stack);
    R[1] = h;
    R[2] = (uint64_t)(uintptr_t)buf;
    R[4] = (uint64_t)(uintptr_t)g_stack;
    R[8] = n;
    R[9] = (uint64_t)(uintptr_t)&got;
    ss_imp_ReadFile();
    CHECK(R[0] == 1u);
    return got;
}

static void test_host_stream(void)
{
    static const char path[] = "C:\\Users\\user\\big.flp";
    const uint64_t big = UINT64_C(300) * MIB_;
    const uint64_t at = UINT64_C(260) * MIB_;
    /* no .open here: this suite keeps every file id in the one host file (host_fd), so its size is not the size of each file */
    ss_vfs_host_io io = { .read = host_read_fn, .write = host_write_fn, .truncate = host_truncate_fn, .close = host_close_fn };
    uint16_t w[260];
    uint8_t seed[16], got[16], back[8];
    static const uint8_t out[8] = { 'S', 'S', 'W', 'R', 'I', 'T', 'E', '!' };
    uint32_t written = 0xFFu;
    struct stat st;
    FILE *tmp = tmpfile();
    uint64_t h;
    unsigned i;

    CHECK(tmp != NULL);
    host_fd = fileno(tmp);
    CHECK(ftruncate(host_fd, (off_t)big) == 0);
    for (i = 0; i < sizeof seed; i++) seed[i] = (uint8_t)(0xA0u + i);
    CHECK(pwrite(host_fd, seed, sizeof seed, (off_t)at) == (ssize_t)sizeof seed);

    ss_vfs_host_set_io(&io, NULL);
    to_utf16(path, w, 260u);
    CHECK(ss_vfs_put_host_file(w, 0, big, 0x20u, SS_VFS_CLOCK_START) == 0);
    CHECK(ss_vfs_put_host_file(w, 0, big, 0x20u, SS_VFS_CLOCK_START) == 0);
    CHECK(ss_vfs_put_host_file(w, 1, big, 0x20u, SS_VFS_CLOCK_START) == 7);

    h = call_create_file(path, GENERIC_READ_ | GENERIC_WRITE_, FILE_SHARE_READ_, OPEN_EXISTING_);
    CHECK(h != SS_INVALID_HANDLE_VALUE);
    CHECK(call_seek(h, 0u, 2u) == big);
    CHECK(call_seek(h, at, 0u) == at);

    CHECK(call_read(h, got, sizeof got) == sizeof got);
    CHECK(memcmp(got, seed, sizeof got) == 0);

    CHECK(call_seek(h, at + 20u * MIB_, 0u) == at + 20u * MIB_);
    call_write(h, out, sizeof out);
    CHECK(pread(host_fd, back, sizeof back, (off_t)(at + 20u * MIB_)) == (ssize_t)sizeof back);
    CHECK(memcmp(back, out, sizeof back) == 0);

    host_refuse_writes = 1;
    CHECK(call_seek(h, 0u, 0u) == 0u);
    memset(g_stack, 0, sizeof g_stack);
    R[1] = h;
    R[2] = (uint64_t)(uintptr_t)out;
    R[4] = (uint64_t)(uintptr_t)g_stack;
    R[8] = sizeof out;
    R[9] = (uint64_t)(uintptr_t)&written;
    ss_imp_WriteFile();
    CHECK(R[0] == 0u);
    CHECK(written == 0u);
    CHECK(g_last_err == 29u);
    R[1] = h;
    ss_imp_FlushFileBuffers();   /* a flush after a refused write does not report the transfer as complete */
    CHECK(R[0] == 0u);
    CHECK(g_last_err == 29u);
    {
        uint64_t size;
        unsigned opens;
        const uint8_t *data = seed;
        CHECK(state_of(path, &size, &opens, &data) == 3);
        CHECK(opens == 1 && data == NULL);
    }
    host_refuse_writes = 0;

    CHECK(call_seek(h, UINT64_C(290) * MIB_, 0u) == UINT64_C(290) * MIB_);
    CHECK(ss_vfs_file_set_end("SetEndOfFile", h) == 1);
    CHECK(fstat(host_fd, &st) == 0 && st.st_size == (off_t)(UINT64_C(290) * MIB_));
    CHECK(call_seek(h, 0u, 2u) == UINT64_C(290) * MIB_);

    {
        const void *node;
        uint32_t attrs;
        uint64_t ct, mt, wt, sz;
        CHECK(ss_vfs_file_stat("GetFileType", h, &node, &attrs, &ct, &mt, &wt, &sz) == 1);
        CHECK(sz == UINT64_C(290) * MIB_);
    }

    R[1] = h;
    ss_imp_CloseHandle();   /* a handle that reported a write error is not committed as complete */
    CHECK(R[0] == 0u);
    CHECK(g_last_err == 29u);
    {
        uint64_t size;
        unsigned opens;
        const uint8_t *data = seed;
        CHECK(state_of(path, &size, &opens, &data) == 3);
        CHECK(size == UINT64_C(290) * MIB_ && opens == 0 && data == NULL);
        CHECK(ss_vfs_peek_file(w, &data, &size) == 0);
        CHECK(ss_vfs_path_read(w, at, got, sizeof got, &size) == 1);
        CHECK(memcmp(got, seed, sizeof got) == 0);
    }
    h = call_create_file(path, GENERIC_WRITE_, 0, OPEN_EXISTING_);
    R[1] = h;
    ss_imp_CloseHandle();   /* a write-open that writes nothing does not make the refused write whole */
    CHECK(R[0] == 0u);
    CHECK(g_last_err == 29u);
    h = call_create_file(path, GENERIC_WRITE_, 0, OPEN_EXISTING_);
    CHECK(call_seek(h, UINT64_C(20) * MIB_, 0u) == UINT64_C(20) * MIB_);
    call_write(h, out, sizeof out);   /* a write elsewhere does not cover the refused bytes at 0 */
    R[1] = h;
    ss_imp_CloseHandle();
    CHECK(R[0] == 0u);
    CHECK(g_last_err == 29u);
    h = call_create_file(path, GENERIC_WRITE_, 0, OPEN_EXISTING_);
    call_write(h, out, sizeof out);   /* the refused bytes written again: the file is whole */
    call_close(h);
    {
        uint64_t size, wt;
        unsigned opens;
        CHECK(ss_vfs_file_state(w, &size, &opens, &wt, NULL) == 2);
        CHECK(opens == 0);
    }
    /* a failed close leaves the whole file unknown: a reopen that writes the whole content and sets its end is acknowledged, and so is its close */
    {
        static const char small[] = "C:\\Users\\user\\close.flp";
        static uint8_t body[64];
        uint64_t size = 0, wt = 0;
        unsigned opens = 0;
        for (i = 0; i < sizeof body; i++) body[i] = (uint8_t)(0x40u + i);
        to_utf16(small, w, 260u);
        CHECK(ss_vfs_put_host_file(w, 1000u, sizeof body, 0x20u, SS_VFS_CLOCK_START) == 0);
        host_refuse_close = 1;
        h = call_create_file(small, GENERIC_WRITE_, 0, OPEN_EXISTING_);
        R[1] = h;
        ss_imp_CloseHandle();
        CHECK(R[0] == 0u);
        CHECK(g_last_err == 29u);
        CHECK(ss_vfs_file_state(w, &size, &opens, &wt, NULL) == 3 && size == sizeof body);
        host_refuse_close = 0;
        h = call_create_file(small, GENERIC_WRITE_, 0, OPEN_EXISTING_);
        call_write(h, body, sizeof body);
        CHECK(call_seek(h, sizeof body, 0u) == sizeof body);
        CHECK(ss_vfs_file_set_end("SetEndOfFile", h) == 1);
        call_close(h);
        CHECK(ss_vfs_file_state(w, &size, &opens, &wt, NULL) == 2 && size == sizeof body && opens == 0);
        CHECK(pread(host_fd, back, sizeof back, 0) == (ssize_t)sizeof back && memcmp(back, body, sizeof back) == 0);
    }
    for (i = 1; i <= 600; i++) {
        char name[120];
        uint64_t size, wt;
        unsigned opens;
        snprintf(name, sizeof name, "C:\\Users\\user\\samples\\%u.wav", i);
        to_utf16(name, w, 260u);
        CHECK(ss_vfs_put_host_file(w, i, big, 0x20u, SS_VFS_CLOCK_START) == 0);
        CHECK(ss_vfs_file_state(w, &size, &opens, &wt, NULL) == 2);
        CHECK(size == big && opens == 0);
    }
    fclose(tmp);
}

/* Issue #2250 (review): a CREATE_ALWAYS open of a streamed file keeps its old host bytes until the last close. A written save replaces them (the close cuts the old tail);
 * a refused write leaves the error at the close, and the old bytes stay on the host. */
static void test_host_truncate(void)
{
    static const char path[] = "C:\\Users\\user\\win.ini";
    static const char path2[] = "C:\\Users\\user\\prefs.ini";
    static const uint8_t out[8] = { 'S', 'S', 'W', 'R', 'I', 'T', 'E', '!' };
    uint8_t old[64], back[64];
    ss_vfs_host_io io = { .read = host_read_fn, .write = host_write_fn, .truncate = host_truncate_fn, .close = host_close_fn, .open = host_open_fn };
    uint16_t w[260];
    struct stat st;
    FILE *tmp = tmpfile();
    uint64_t h, size, wt;
    unsigned opens, i;
    uint32_t written = 0xFFu;

    CHECK(tmp != NULL);
    host_fd = fileno(tmp);
    for (i = 0; i < sizeof old; i++) old[i] = (uint8_t)(0x41u + (i % 26u));
    CHECK(pwrite(host_fd, old, sizeof old, 0) == (ssize_t)sizeof old);

    ss_vfs_host_set_io(&io, NULL);
    to_utf16(path, w, 260u);
    CHECK(ss_vfs_put_host_file(w, 0, sizeof old, 0x20u, SS_VFS_CLOCK_START) == 0);
    h = call_create_file(path, GENERIC_WRITE_, 0, CREATE_ALWAYS_);
    CHECK(h != SS_INVALID_HANDLE_VALUE);
    CHECK(fstat(host_fd, &st) == 0 && st.st_size == (off_t)sizeof old);
    CHECK(ss_vfs_file_state(w, &size, &opens, &wt, NULL) == 2 && size == 0 && opens == 1);
    {
        unsigned commits = host_commits;
        call_write(h, out, sizeof out);
        R[1] = h;
        ss_imp_FlushFileBuffers();
        CHECK(R[0] == 1u && host_commits == commits);   /* a flush keeps the save staged: only the last close publishes it */
        call_close(h);
        CHECK(host_commits == commits + 1);
    }
    CHECK(fstat(host_fd, &st) == 0 && st.st_size == (off_t)sizeof out);
    CHECK(pread(host_fd, back, sizeof out, 0) == (ssize_t)sizeof out && memcmp(back, out, sizeof out) == 0);
    CHECK(ss_vfs_file_state(w, &size, &opens, &wt, NULL) == 2 && size == sizeof out && opens == 0);

    CHECK(ftruncate(host_fd, (off_t)sizeof old) == 0);
    CHECK(pwrite(host_fd, old, sizeof old, 0) == (ssize_t)sizeof old);
    to_utf16(path2, w, 260u);
    CHECK(ss_vfs_put_host_file(w, 1, sizeof old, 0x20u, SS_VFS_CLOCK_START) == 0);
    host_refuse_writes = 1;
    h = call_create_file(path2, GENERIC_WRITE_, 0, CREATE_ALWAYS_);
    CHECK(h != SS_INVALID_HANDLE_VALUE);
    memset(g_stack, 0, sizeof g_stack);
    R[1] = h;
    R[2] = (uint64_t)(uintptr_t)out;
    R[4] = (uint64_t)(uintptr_t)g_stack;
    R[8] = sizeof out;
    R[9] = (uint64_t)(uintptr_t)&written;
    ss_imp_WriteFile();
    CHECK(R[0] == 0u);
    CHECK(g_last_err == 29u);
    R[1] = h;
    ss_imp_CloseHandle();
    host_refuse_writes = 0;
    CHECK(R[0] == 0u);
    CHECK(g_last_err == 29u);
    CHECK(fstat(host_fd, &st) == 0 && st.st_size == (off_t)sizeof old);
    CHECK(pread(host_fd, back, sizeof back, 0) == (ssize_t)sizeof back && memcmp(back, old, sizeof back) == 0);
    CHECK(ss_vfs_file_state(w, &size, &opens, &wt, NULL) == 3 && opens == 0);
    h = call_create_file(path2, GENERIC_WRITE_, 0, OPEN_EXISTING_);
    CHECK(h != SS_INVALID_HANDLE_VALUE);
    call_write(h, out, sizeof out);
    call_close(h);
    CHECK(fstat(host_fd, &st) == 0 && st.st_size == (off_t)sizeof out);
    CHECK(pread(host_fd, back, sizeof out, 0) == (ssize_t)sizeof out && memcmp(back, out, sizeof out) == 0);
    CHECK(ss_vfs_file_state(w, &size, &opens, &wt, NULL) == 2 && size == sizeof out && opens == 0);
    fclose(tmp);
}

/* Issue #2250 (review): a host that stages a save (write and truncate) changes the committed bytes (host_fd) only at a close with commit. */
static FILE *staged_stage_file;
static int staged_stage_live;
static int staged_refuse_flush;
static unsigned staged_publishes;

static int staged_start(int empty)
{
    struct stat st;
    uint8_t buf[4096];
    off_t at = 0;
    int fd = fileno(staged_stage_file);
    if (staged_stage_live && !empty) return 1;
    if (ftruncate(fd, 0) != 0) return 0;
    if (!empty) {
        CHECK(fstat(host_fd, &st) == 0);
        while (at < st.st_size) {
            ssize_t r = pread(host_fd, buf, sizeof buf, at);
            if (r <= 0 || pwrite(fd, buf, (size_t)r, at) != r) return 0;
            at += r;
        }
    }
    staged_stage_live = 1;
    return 1;
}

static int staged_read_fn(void *ctx, unsigned file, uint64_t off, void *dst, size_t n)
{
    int fd = staged_stage_live ? fileno(staged_stage_file) : host_fd;
    size_t got = 0;
    (void)ctx;
    (void)file;
    while (got < n) {
        ssize_t r = pread(fd, (uint8_t *)dst + got, n - got, (off_t)(off + got));
        if (r <= 0) return 0;
        got += (size_t)r;
    }
    return 1;
}

static int staged_write_fn(void *ctx, unsigned file, uint64_t off, const void *src, size_t n, int replace)
{
    size_t done = 0;
    (void)ctx;
    (void)file;
    if (host_refuse_writes) return 0;
    if (!staged_start(replace)) return 0;
    while (done < n) {
        ssize_t w = pwrite(fileno(staged_stage_file), (const uint8_t *)src + done, n - done, (off_t)(off + done));
        if (w <= 0) return 0;
        done += (size_t)w;
    }
    return 1;
}

static int staged_truncate_fn(void *ctx, unsigned file, uint64_t size)
{
    (void)ctx;
    (void)file;
    if (!staged_start(size == 0)) return 0;
    return ftruncate(fileno(staged_stage_file), (off_t)size) == 0;
}

static int staged_flush_fn(void *ctx, unsigned file)
{
    (void)ctx;
    (void)file;
    return !staged_refuse_flush;
}

static int staged_close_fn(void *ctx, unsigned file, int commit)
{
    struct stat st;
    uint8_t buf[4096];
    off_t at = 0;
    (void)ctx;
    (void)file;
    if (!staged_stage_live) return 1;
    if (commit) {
        CHECK(fstat(fileno(staged_stage_file), &st) == 0);
        CHECK(ftruncate(host_fd, st.st_size) == 0);
        while (at < st.st_size) {
            ssize_t r = pread(fileno(staged_stage_file), buf, sizeof buf, at);
            if (r <= 0 || pwrite(host_fd, buf, (size_t)r, at) != r) return 0;
            at += r;
        }
        staged_publishes++;
    }
    staged_stage_live = 0;
    return 1;
}

static void test_host_staged_save(void)
{
    static const char path[] = "C:\\Users\\user\\staged.ini";
    static const uint8_t out[8] = { 'S', 'S', 'W', 'R', 'I', 'T', 'E', '!' };
    uint8_t old[64], back[64];
    ss_vfs_host_io io = { .read = staged_read_fn, .write = staged_write_fn, .truncate = staged_truncate_fn, .flush = staged_flush_fn, .close = staged_close_fn };
    uint16_t w[260];
    struct stat st;
    FILE *tmp = tmpfile();
    uint64_t h, size, wt;
    unsigned opens, i, publishes;
    uint32_t written = 0xFFu;

    CHECK(tmp != NULL);
    host_fd = fileno(tmp);
    staged_stage_file = tmpfile();
    CHECK(staged_stage_file != NULL);
    for (i = 0; i < sizeof old; i++) old[i] = (uint8_t)(0x41u + (i % 26u));
    CHECK(pwrite(host_fd, old, sizeof old, 0) == (ssize_t)sizeof old);

    ss_vfs_host_set_io(&io, NULL);
    to_utf16(path, w, 260u);
    CHECK(ss_vfs_put_host_file(w, 0, sizeof old, 0x20u, SS_VFS_CLOCK_START) == 0);

    /* the truncating open and the flush leave the committed bytes alone */
    h = call_create_file(path, GENERIC_WRITE_, 0, CREATE_ALWAYS_);
    CHECK(h != SS_INVALID_HANDLE_VALUE);
    R[1] = h;
    ss_imp_FlushFileBuffers();
    CHECK(R[0] == 1u);
    CHECK(fstat(host_fd, &st) == 0 && st.st_size == (off_t)sizeof old);
    CHECK(pread(host_fd, back, sizeof back, 0) == (ssize_t)sizeof back && memcmp(back, old, sizeof back) == 0);

    /* the first write after the flush starts the stage empty (replace), and a refused write after it keeps the save unpublished */
    call_write(h, out, 4);
    CHECK(staged_stage_live && fstat(fileno(staged_stage_file), &st) == 0 && st.st_size == 4);
    host_refuse_writes = 1;
    memset(g_stack, 0, sizeof g_stack);
    R[1] = h;
    R[2] = (uint64_t)(uintptr_t)out;
    R[4] = (uint64_t)(uintptr_t)g_stack;
    R[8] = sizeof out;
    R[9] = (uint64_t)(uintptr_t)&written;
    ss_imp_WriteFile();
    host_refuse_writes = 0;
    CHECK(R[0] == 0u && g_last_err == 29u);
    publishes = staged_publishes;
    R[1] = h;
    ss_imp_CloseHandle();
    CHECK(R[0] == 0u && g_last_err == 29u);
    CHECK(staged_publishes == publishes);
    CHECK(fstat(host_fd, &st) == 0 && st.st_size == (off_t)sizeof old);
    CHECK(pread(host_fd, back, sizeof back, 0) == (ssize_t)sizeof back && memcmp(back, old, sizeof back) == 0);
    CHECK(ss_vfs_file_state(w, &size, &opens, &wt, NULL) == 3 && opens == 0);

    /* a save that is written and flushed is published by its last close */
    h = call_create_file(path, GENERIC_WRITE_, 0, CREATE_ALWAYS_);
    CHECK(h != SS_INVALID_HANDLE_VALUE);
    call_write(h, out, sizeof out);
    R[1] = h;
    ss_imp_FlushFileBuffers();
    CHECK(R[0] == 1u);
    publishes = staged_publishes;
    call_close(h);
    CHECK(staged_publishes == publishes + 1);
    CHECK(fstat(host_fd, &st) == 0 && st.st_size == (off_t)sizeof out);
    CHECK(pread(host_fd, back, sizeof out, 0) == (ssize_t)sizeof out && memcmp(back, out, sizeof out) == 0);
    CHECK(ss_vfs_file_state(w, &size, &opens, &wt, NULL) == 2 && size == sizeof out && opens == 0);

    /* a truncating open that writes nothing publishes the empty file */
    h = call_create_file(path, GENERIC_WRITE_, 0, CREATE_ALWAYS_);
    CHECK(h != SS_INVALID_HANDLE_VALUE);
    call_close(h);
    CHECK(fstat(host_fd, &st) == 0 && st.st_size == 0);
    CHECK(ss_vfs_file_state(w, &size, &opens, &wt, NULL) == 2 && size == 0 && opens == 0);
    fclose(staged_stage_file);
    fclose(tmp);
}

/* Issue #2250 (review): a CREATE_ALWAYS save whose commit fails keeps its pending truncation. The save's close cut its stage to the 8 written bytes and was refused, so the
 * host keeps the 64 old bytes; a rewrite of the 8 bytes then starts from the old bytes and must cut them at its close, not publish the old tail past 8. */
static void test_host_staged_failed_cut(void)
{
    static const char path[] = "C:\\Users\\user\\cut.ini";
    static const uint8_t out[8] = { 'S', 'S', 'W', 'R', 'I', 'T', 'E', '!' };
    uint8_t old[64], back[64];
    ss_vfs_host_io io = { .read = staged_read_fn, .write = staged_write_fn, .truncate = staged_truncate_fn, .flush = staged_flush_fn, .close = staged_close_fn };
    uint16_t w[260];
    struct stat st;
    FILE *tmp = tmpfile();
    uint64_t h, size, wt;
    unsigned opens, i;

    CHECK(tmp != NULL);
    host_fd = fileno(tmp);
    staged_stage_file = tmpfile();
    CHECK(staged_stage_file != NULL);
    for (i = 0; i < sizeof old; i++) old[i] = (uint8_t)(0x41u + (i % 26u));
    CHECK(pwrite(host_fd, old, sizeof old, 0) == (ssize_t)sizeof old);

    ss_vfs_host_set_io(&io, NULL);
    to_utf16(path, w, 260u);
    CHECK(ss_vfs_put_host_file(w, 0, sizeof old, 0x20u, SS_VFS_CLOCK_START) == 0);

    h = call_create_file(path, GENERIC_WRITE_, 0, CREATE_ALWAYS_);
    CHECK(h != SS_INVALID_HANDLE_VALUE);
    call_write(h, out, sizeof out);
    staged_refuse_flush = 1;
    R[1] = h;
    ss_imp_CloseHandle();
    staged_refuse_flush = 0;
    CHECK(R[0] == 0u && g_last_err == 29u);
    CHECK(staged_stage_live == 0);
    CHECK(fstat(host_fd, &st) == 0 && st.st_size == (off_t)sizeof old);
    CHECK(pread(host_fd, back, sizeof back, 0) == (ssize_t)sizeof back && memcmp(back, old, sizeof back) == 0);
    CHECK(ss_vfs_file_state(w, &size, &opens, &wt, NULL) == 3 && opens == 0);

    h = call_create_file(path, GENERIC_WRITE_, 0, OPEN_EXISTING_);
    CHECK(h != SS_INVALID_HANDLE_VALUE);
    call_write(h, out, sizeof out);
    call_close(h);
    CHECK(fstat(host_fd, &st) == 0 && st.st_size == (off_t)sizeof out);
    CHECK(pread(host_fd, back, sizeof out, 0) == (ssize_t)sizeof out && memcmp(back, out, sizeof out) == 0);
    CHECK(ss_vfs_file_state(w, &size, &opens, &wt, NULL) == 2 && size == sizeof out && opens == 0);
    fclose(staged_stage_file);
    fclose(tmp);
}

/* Issue #2250 (review): a CopyFileW onto a streamed file keeps its old host bytes until the copy is written: a refused write leaves the error (ERROR_WRITE_FAULT, 29)
 * and the old bytes on the host; a copy that is written replaces them, and the host file ends at the copied size. */
static uint64_t call_copy_file(const char *from, const char *to)
{
    uint16_t a[260], b[260];
    to_utf16(from, a, 260u);
    to_utf16(to, b, 260u);
    R[1] = (uint64_t)(uintptr_t)a;
    R[2] = (uint64_t)(uintptr_t)b;
    R[8] = 0;
    ss_imp_CopyFileW();
    return R[0];
}

static void test_host_copy(void)
{
    static const char src[] = "C:\\Users\\user\\copy-src.bin";
    static const char path[] = "C:\\Users\\user\\copy-dst.bin";
    static const uint8_t out[8] = { 'S', 'S', 'C', 'O', 'P', 'I', 'E', 'D' };
    uint8_t old[64], back[64];
    ss_vfs_host_io io = { .read = host_read_fn, .write = host_write_fn, .truncate = host_truncate_fn, .close = host_close_fn, .open = host_open_fn };
    uint16_t w[260];
    struct stat st;
    FILE *tmp = tmpfile();
    uint64_t h, size, wt;
    unsigned opens, i;

    CHECK(tmp != NULL);
    host_fd = fileno(tmp);
    for (i = 0; i < sizeof old; i++) old[i] = (uint8_t)(0x41u + (i % 26u));
    CHECK(pwrite(host_fd, old, sizeof old, 0) == (ssize_t)sizeof old);

    ss_vfs_host_set_io(&io, NULL);
    to_utf16(path, w, 260u);
    CHECK(ss_vfs_put_host_file(w, 0, sizeof old, 0x20u, SS_VFS_CLOCK_START) == 0);
    h = call_create_file(src, GENERIC_WRITE_, 0, CREATE_ALWAYS_);
    CHECK(h != SS_INVALID_HANDLE_VALUE);
    call_write(h, out, sizeof out);
    call_close(h);

    host_refuse_writes = 1;
    CHECK(call_copy_file(src, path) == 0u);
    CHECK(g_last_err == 29u);
    host_refuse_writes = 0;
    CHECK(fstat(host_fd, &st) == 0 && st.st_size == (off_t)sizeof old);
    CHECK(pread(host_fd, back, sizeof back, 0) == (ssize_t)sizeof back && memcmp(back, old, sizeof back) == 0);
    CHECK(ss_vfs_file_state(w, &size, &opens, &wt, NULL) == 3 && size == sizeof old && opens == 0);

    {
        unsigned commits = host_commits;
        host_partial_write = 1;
        CHECK(call_copy_file(src, path) == 0u && g_last_err == 29u);
        host_partial_write = 0;
        CHECK(host_commits == commits);   /* a failed copy is closed without commit: the host keeps the file's previous bytes (the fake writes in place, so its bytes are not checked here) */
    }
    CHECK(ss_vfs_file_state(w, &size, &opens, &wt, NULL) == 3 && size == sizeof old && opens == 0);

    CHECK(call_copy_file(src, path) == 1u);
    CHECK(fstat(host_fd, &st) == 0 && st.st_size == (off_t)sizeof out);
    CHECK(pread(host_fd, back, sizeof out, 0) == (ssize_t)sizeof out && memcmp(back, out, sizeof out) == 0);
    CHECK(ss_vfs_file_state(w, &size, &opens, &wt, NULL) == 2 && size == sizeof out && opens == 0);
    fclose(tmp);
}

/* Issue #2250 (review): a CopyFileW from a streamed file onto a resident file keeps the destination's bytes when the source read fails in the middle (ERROR_WRITE_FAULT, 29);
 * a copy that is whole replaces them. */
static void test_host_copy_resident(void)
{
    static const char src[] = "C:\\Users\\user\\rcopy-src.bin";
    static const char path[] = "C:\\Users\\user\\rcopy-dst.bin";
    static uint8_t big[96 * 1024];
    uint8_t old[64], back[64];
    ss_vfs_host_io io = { .read = host_read_fn, .write = host_write_fn, .truncate = host_truncate_fn, .close = host_close_fn, .open = host_open_fn };
    uint16_t w[260];
    FILE *tmp = tmpfile();
    uint64_t h, size, wt;
    unsigned opens, i;

    CHECK(tmp != NULL);
    host_fd = fileno(tmp);
    for (i = 0; i < sizeof big; i++) big[i] = (uint8_t)(0x61u + (i % 26u));
    for (i = 0; i < sizeof old; i++) old[i] = (uint8_t)(0x41u + (i % 26u));
    CHECK(pwrite(host_fd, big, sizeof big, 0) == (ssize_t)sizeof big);

    ss_vfs_host_set_io(&io, NULL);
    to_utf16(src, w, 260u);
    CHECK(ss_vfs_put_host_file(w, 0, sizeof big, 0x20u, SS_VFS_CLOCK_START) == 0);
    to_utf16(path, w, 260u);
    h = call_create_file(path, GENERIC_WRITE_, 0, CREATE_ALWAYS_);
    CHECK(h != SS_INVALID_HANDLE_VALUE);
    call_write(h, old, sizeof old);
    call_close(h);

    host_reads_left = 1;
    CHECK(call_copy_file(src, path) == 0u && g_last_err == 29u);
    host_reads_left = -1;
    CHECK(ss_vfs_file_state(w, &size, &opens, &wt, NULL) == 1 && size == sizeof old && opens == 0);
    h = call_create_file(path, GENERIC_READ_, 0, OPEN_EXISTING_);
    CHECK(h != SS_INVALID_HANDLE_VALUE);
    CHECK(call_read(h, back, sizeof back) == sizeof back && memcmp(back, old, sizeof back) == 0);
    call_close(h);

    CHECK(call_copy_file(src, path) == 1u);
    CHECK(ss_vfs_file_state(w, &size, &opens, &wt, NULL) == 1 && size == sizeof big && opens == 0);
    h = call_create_file(path, GENERIC_READ_, 0, OPEN_EXISTING_);
    CHECK(h != SS_INVALID_HANDLE_VALUE);
    CHECK(call_read(h, back, sizeof back) == sizeof back && memcmp(back, big, sizeof back) == 0);
    call_close(h);
    fclose(tmp);
}

/* Issue #2250 (review): the replace flag of a host write starts the stage empty. The first write of a truncating save and the first chunk of a CopyFileW onto a streamed file
 * set it; the writes that continue the save, and the writes of an OPEN_EXISTING file, leave it clear, so the host keeps the bytes that the save does not write. */
static int host_replace_log[16];
static unsigned host_replace_n;
static int host_replace_write_fn(void *ctx, unsigned file, uint64_t off, const void *src, size_t n, int replace)
{
    if (host_replace_n < 16) host_replace_log[host_replace_n] = replace;
    host_replace_n++;
    return host_write_fn(ctx, file, off, src, n, replace);
}

static void test_host_replace_flags(void)
{
    static const char src[] = "C:\\Users\\user\\rep-src.bin";
    static const char path[] = "C:\\Users\\user\\rep-dst.bin";
    static const uint8_t out[8] = { 'S', 'S', 'R', 'E', 'P', 'L', 'A', 'C' };
    enum { old_len = 200 * 1024, src_len = 150 * 1024 };
    uint8_t *old = malloc(old_len), *body = malloc(src_len);
    ss_vfs_host_io io = { .read = host_read_fn, .write = host_replace_write_fn, .truncate = host_truncate_fn, .close = host_close_fn, .open = host_open_fn };
    uint16_t w[260];
    struct stat st;
    FILE *tmp = tmpfile();
    uint64_t h, size, wt;
    unsigned opens, i;

    CHECK(tmp != NULL && old != NULL && body != NULL);
    host_fd = fileno(tmp);
    for (i = 0; i < old_len; i++) old[i] = (uint8_t)(0x41u + (i % 26u));
    for (i = 0; i < src_len; i++) body[i] = (uint8_t)(0x61u + (i % 26u));
    CHECK(pwrite(host_fd, old, old_len, 0) == (ssize_t)old_len);

    ss_vfs_host_set_io(&io, NULL);
    to_utf16(path, w, 260u);
    CHECK(ss_vfs_put_host_file(w, 0, old_len, 0x20u, SS_VFS_CLOCK_START) == 0);
    h = call_create_file(src, GENERIC_WRITE_, 0, CREATE_ALWAYS_);
    CHECK(h != SS_INVALID_HANDLE_VALUE);
    call_write(h, body, src_len);
    call_close(h);

    host_replace_n = 0;
    CHECK(call_copy_file(src, path) == 1u);
    CHECK(host_replace_n == 3 && host_replace_log[0] == 1 && host_replace_log[1] == 0 && host_replace_log[2] == 0);
    CHECK(fstat(host_fd, &st) == 0 && st.st_size == (off_t)src_len);
    CHECK(ss_vfs_file_state(w, &size, &opens, &wt, NULL) == 2 && size == src_len && opens == 0);

    host_replace_n = 0;
    h = call_create_file(path, GENERIC_WRITE_, 0, CREATE_ALWAYS_);
    CHECK(h != SS_INVALID_HANDLE_VALUE);
    call_write(h, out, sizeof out);
    call_write(h, out, sizeof out);
    call_close(h);
    CHECK(host_replace_n == 2 && host_replace_log[0] == 1 && host_replace_log[1] == 0);
    CHECK(fstat(host_fd, &st) == 0 && st.st_size == (off_t)(2 * sizeof out));

    host_replace_n = 0;
    h = call_create_file(path, GENERIC_WRITE_, 0, OPEN_EXISTING_);
    CHECK(h != SS_INVALID_HANDLE_VALUE);
    call_write(h, out, 4);
    call_close(h);
    CHECK(host_replace_n == 1 && host_replace_log[0] == 0);
    CHECK(fstat(host_fd, &st) == 0 && st.st_size == (off_t)(2 * sizeof out));
    CHECK(ss_vfs_file_state(w, &size, &opens, &wt, NULL) == 2 && size == 2 * sizeof out && opens == 0);
    fclose(tmp);
    free(old);
    free(body);
}

static unsigned host_flushes;
static int host_flush_count_fn(void *ctx, unsigned file)
{
    (void)ctx;
    (void)file;
    host_flushes++;
    return 1;
}

static int host_move_stub_fn(void *ctx, unsigned file, const uint16_t *path, size_t len)
{
    (void)ctx;
    (void)file;
    (void)path;
    (void)len;
    return 1;
}

/* Issue #2250 (review): a streamed file that a CopyFileW or a MoveFileW has placed keeps no pending commit: a read-only open and close of it flush and commit nothing */
static void test_host_dirty_after_copy_move(void)
{
    static const char src[] = "C:\\Users\\user\\dirty-src.bin";
    static const char dst[] = "C:\\Users\\user\\dirty-dst.bin";
    static const char mv_from[] = "C:\\Users\\user\\dirty-mv-from.bin";
    static const char mv_to[] = "C:\\Users\\user\\dirty-mv-to.bin";
    static const uint8_t out[8] = { 'S', 'S', 'D', 'I', 'R', 'T', 'Y', '!' };
    ss_vfs_host_io io = { .read = host_read_fn, .write = host_write_fn, .truncate = host_truncate_fn, .flush = host_flush_count_fn, .close = host_close_fn, .open = host_open_fn, .move = host_move_stub_fn };
    uint16_t w[260], wm[260];
    uint16_t a[260], b[260];
    struct stat st;
    FILE *tmp = tmpfile();
    uint64_t h;
    unsigned commits, flushes;

    CHECK(tmp != NULL);
    host_fd = fileno(tmp);
    CHECK(pwrite(host_fd, "OLDOLDOLD", 9, 0) == 9);

    ss_vfs_host_set_io(&io, NULL);
    to_utf16(dst, w, 260u);
    CHECK(ss_vfs_put_host_file(w, 0, 9, 0x20u, SS_VFS_CLOCK_START) == 0);
    h = call_create_file(src, GENERIC_WRITE_, 0, CREATE_ALWAYS_);
    CHECK(h != SS_INVALID_HANDLE_VALUE);
    call_write(h, out, sizeof out);
    call_close(h);
    CHECK(call_copy_file(src, dst) == 1u);
    CHECK(fstat(host_fd, &st) == 0 && st.st_size == (off_t)sizeof out);

    commits = host_commits;
    flushes = host_flushes;
    h = call_create_file(dst, GENERIC_READ_, 0, OPEN_EXISTING_);
    CHECK(h != SS_INVALID_HANDLE_VALUE);
    call_close(h);
    CHECK(host_commits == commits && host_flushes == flushes);

    to_utf16(mv_from, wm, 260u);
    CHECK(ss_vfs_put_host_file(wm, 1, sizeof out, 0x20u, SS_VFS_CLOCK_START) == 0);
    to_utf16(mv_from, a, 260u);
    to_utf16(mv_to, b, 260u);
    R[1] = (uint64_t)(uintptr_t)a;
    R[2] = (uint64_t)(uintptr_t)b;
    ss_imp_MoveFileW();
    CHECK(R[0] == 1u);

    commits = host_commits;
    flushes = host_flushes;
    h = call_create_file(mv_to, GENERIC_READ_, 0, OPEN_EXISTING_);
    CHECK(h != SS_INVALID_HANDLE_VALUE);
    call_close(h);
    CHECK(host_commits == commits && host_flushes == flushes);
    fclose(tmp);
}

/* Issue #2250 (review): a CopyFileW that fails in the middle, after a pending truncation (a refused CREATE_ALWAYS save), keeps the truncation: the logical size is the part
 * written, a reopen does not expose the old host bytes past it, and a copy that is written cuts them. */
static void test_host_copy_pending_cut(void)
{
    static const char src[] = "C:\\Users\\user\\cut-src.bin";
    static const char path[] = "C:\\Users\\user\\cut-dst.bin";
    static const uint8_t out[8] = { 'S', 'S', 'C', 'U', 'T', 'O', 'U', 'T' };
    enum { old_len = 300 * 1024, body_len = 200 * 1024, chunk_len = 64 * 1024 };
    uint8_t *old = malloc(old_len), *body = malloc(body_len), *back = malloc(body_len);
    ss_vfs_host_io io = { .read = host_read_fn, .write = host_write_fn, .truncate = host_truncate_fn, .close = host_close_fn, .open = host_open_fn };
    uint16_t w[260];
    struct stat st;
    FILE *tmp = tmpfile();
    uint64_t h, size, wt;
    unsigned opens, i;
    uint32_t written = 0;

    CHECK(tmp != NULL && old != NULL && body != NULL && back != NULL);
    host_fd = fileno(tmp);
    for (i = 0; i < old_len; i++) old[i] = (uint8_t)(0x41u + (i % 26u));
    for (i = 0; i < body_len; i++) body[i] = (uint8_t)(0x61u + (i % 26u));
    CHECK(pwrite(host_fd, old, old_len, 0) == (ssize_t)old_len);

    ss_vfs_host_set_io(&io, NULL);
    to_utf16(path, w, 260u);
    CHECK(ss_vfs_put_host_file(w, 0, old_len, 0x20u, SS_VFS_CLOCK_START) == 0);
    host_refuse_writes = 1;
    h = call_create_file(path, GENERIC_WRITE_, 0, CREATE_ALWAYS_);
    CHECK(h != SS_INVALID_HANDLE_VALUE);
    memset(g_stack, 0, sizeof g_stack);
    R[1] = h;
    R[2] = (uint64_t)(uintptr_t)out;
    R[4] = (uint64_t)(uintptr_t)g_stack;
    R[8] = sizeof out;
    R[9] = (uint64_t)(uintptr_t)&written;
    ss_imp_WriteFile();
    CHECK(R[0] == 0u && g_last_err == 29u);
    R[1] = h;
    ss_imp_CloseHandle();
    host_refuse_writes = 0;
    CHECK(R[0] == 0u && g_last_err == 29u);
    CHECK(ss_vfs_file_state(w, &size, &opens, &wt, NULL) == 3 && opens == 0);

    h = call_create_file(src, GENERIC_WRITE_, 0, CREATE_ALWAYS_);
    CHECK(h != SS_INVALID_HANDLE_VALUE);
    call_write(h, body, body_len);
    call_close(h);

    host_writes_ok = 1;
    CHECK(call_copy_file(src, path) == 0u && g_last_err == 29u);
    host_writes_ok = -1;
    CHECK(ss_vfs_file_state(w, &size, &opens, &wt, NULL) == 3 && size == chunk_len && opens == 0);
    CHECK(fstat(host_fd, &st) == 0 && st.st_size == (off_t)old_len);

    h = call_create_file(path, GENERIC_WRITE_, 0, OPEN_EXISTING_);
    CHECK(h != SS_INVALID_HANDLE_VALUE);
    CHECK(ss_vfs_file_state(w, &size, &opens, &wt, NULL) == 3 && size == chunk_len && opens == 1);
    R[1] = h;
    ss_imp_CloseHandle();
    CHECK(R[0] == 0u && g_last_err == 29u);

    CHECK(call_copy_file(src, path) == 1u);
    CHECK(fstat(host_fd, &st) == 0 && st.st_size == (off_t)body_len);
    CHECK(pread(host_fd, back, body_len, 0) == (ssize_t)body_len && memcmp(back, body, body_len) == 0);
    CHECK(ss_vfs_file_state(w, &size, &opens, &wt, NULL) == 2 && size == body_len && opens == 0);
    fclose(tmp);
    free(old);
    free(body);
    free(back);
}

/* Issue #2253: a listing under Plugin database\Installed writes its names sorted (enum-dir-entries), though they are created in another order. */
static void test_listing_entries(void)
{
    static const char proj[] = "C:\\Users\\user\\Projects";
    static const char fx[] = "C:\\Users\\user\\Documents\\Image-Line\\FL Studio\\Presets\\Plugin database\\Installed\\Effects\\Fruity";
    static const char gen[] = "C:\\Users\\user\\Documents\\Image-Line\\FL Studio\\Presets\\Plugin database\\Installed\\Generators\\Fruity";

    make_dirs(fx);
    make_dirs(gen);
    make_dirs(proj);
    make_file_in(fx, "Sytrus.nfo");
    make_file_in(fx, "Fruity Filter.nfo");
    make_file_in(fx, "fruity Balance.nfo");
    make_file_in(gen, "Sampler.nfo");
    make_file_in(gen, "Audio Clip.nfo");
    make_file_in(gen, "Layer.nfo");
    make_file_in(proj, "take.wav");
    list_folder(fx);
    list_folder(gen);
    list_folder(proj);
}

/* #2407: opening again logs the current tree even without a guest search. */
static void test_plugin_database_reopen(void)
{
    static const char installed[] = "C:\\Presets\\Plugin database\\Installed";
    static const char effects[] = "C:\\Presets\\Plugin database\\Installed\\Effects";
    uint16_t database[260];

    make_dirs(effects);
    make_file_in(effects, "Zulu.nfo");
    to_utf16("C:\\Presets\\Plugin database", database, 260u);
    ss_vfs_note_plugin_database((uint64_t)(uintptr_t)database);
    make_file_in(effects, "Alpha.nfo");
    make_file_in(installed, "Effects.nfo");
    ss_vfs_note_plugin_database((uint64_t)(uintptr_t)database);
}

/* Issue #2285: the state of a lazy file (ss_vfs_file_state) copies no bytes of a file over the 256 MiB limit, and a lazy file under it is copied once. The host read function counts the bytes it is asked for. */
#define ATTR_ARCHIVE_ 0x20u
#define LAZY_SMALL (UINT64_C(1) << 20)
#define LAZY_BIG (UINT64_C(300) << 20)
#define LAZY_FILETIME UINT64_C(0x01DA000000000000)

static uint64_t g_host_bytes;

static uint8_t lazy_byte(unsigned stream, uint64_t pos)
{
    return (uint8_t)((pos * 7u + stream * 13u + (pos >> 8)) & 0xFFu);
}

static int host_read(void *ctx, unsigned stream, uint64_t off, void *dst, size_t n)
{
    uint8_t *d = dst;
    size_t i;
    (void)ctx;
    g_host_bytes += n;
    for (i = 0; i < n; i++) d[i] = lazy_byte(stream, off + i);
    return 1;
}

static int lazy_state(const char *path, uint64_t *size, unsigned *opens, uint64_t *wt, const uint8_t **data)
{
    uint16_t w[260];
    to_utf16(path, w, 260u);
    return ss_vfs_file_state(w, size, opens, wt, data);
}

static void test_lazy_state(void)
{
    static const char small[] = "C:\\Users\\user\\Projects\\small.wav";
    static const char big[] = "C:\\Users\\user\\Projects\\big.wav";
    uint16_t w[260];
    const uint8_t *data = NULL;
    uint64_t size = 0, wt = 0, bytes = 0, i;
    unsigned opens = 0;
    int stream;

    ss_vfs_lazy_set_reader(host_read, NULL);
    to_utf16("C:\\Users\\user\\Projects", w, 260u);
    CHECK(ss_vfs_make_dirs(w) == 0);
    CHECK(ss_vfs_lazy_files(NULL) == 0);

    /* a lazy file under the limit: its bytes are read from the host once, and it is an ordinary file afterwards */
    stream = ss_vfs_lazy_add_stream(LAZY_SMALL);
    CHECK(stream == 0);
    to_utf16(small, w, 260u);
    CHECK(ss_vfs_put_lazy_file(w, (unsigned)stream, 0, LAZY_SMALL, ATTR_ARCHIVE_, LAZY_FILETIME) == 0);
    CHECK(ss_vfs_lazy_files(&bytes) == 1 && bytes == LAZY_SMALL);
    CHECK(lazy_state(small, &size, &opens, &wt, &data) == 1);
    CHECK(size == LAZY_SMALL && opens == 0 && wt == LAZY_FILETIME);
    CHECK(data != NULL);
    CHECK(g_host_bytes == LAZY_SMALL);
    for (i = 0; i < LAZY_SMALL; i++) CHECK(data[i] == lazy_byte(0, i));
    CHECK(ss_vfs_lazy_files(NULL) == 0);

    /* a lazy file over the limit: its state comes with no bytes and no host read, and the file stays lazy */
    g_host_bytes = 0;
    stream = ss_vfs_lazy_add_stream(LAZY_BIG);
    CHECK(stream == 1);
    to_utf16(big, w, 260u);
    CHECK(ss_vfs_put_lazy_file(w, (unsigned)stream, 0, LAZY_BIG, ATTR_ARCHIVE_, LAZY_FILETIME) == 0);
    CHECK(ss_vfs_lazy_files(&bytes) == 1 && bytes == LAZY_BIG);
    CHECK(lazy_state(big, &size, &opens, &wt, &data) == 1);
    CHECK(size == LAZY_BIG && opens == 0 && wt == LAZY_FILETIME);
    CHECK(data == NULL);
    CHECK(g_host_bytes == 0);
    CHECK(lazy_state(big, &size, &opens, &wt, &data) == 1 && data == NULL && g_host_bytes == 0);
    CHECK(ss_vfs_lazy_files(NULL) == 1);
}

/* Issue #2367: the current directory goes down by relative names, so the names of this test are short and the paths they make are long (204 units for the second folder, 305 for the third) */
static void cd_rel(const char *path)
{
    uint16_t w[260];
    to_utf16(path, w, 260u);
    R[1] = (uint64_t)(uintptr_t)w;
    ss_imp_SetCurrentDirectoryW();
    CHECK(R[0] == 1u);
}

static void flp_name(char *buf, char c, size_t stem)
{
    memset(buf, c, stem);
    memcpy(buf + stem, ".flp", 5u);
}

/* Issue #2367: a file opened for writing is offered to the watch list, a read open is not, and a path longer than MAX_PATH_UNITS (259) is not offered (ss_vfs.c saved_write_open) */
static void test_write_open_is_offered_within_the_path_limit(void)
{
    char name[128], path[128];
    unsigned calls;
    uint64_t h;

    memset(name, 'a', 100);
    name[100] = 0;
    snprintf(path, sizeof path, "C:\\%s", name);
    call_mkdir(path);
    cd_rel(path);
    memset(name, 'b', 100);
    name[100] = 0;
    call_mkdir(name);
    cd_rel(name);

    calls = g_watch_calls;
    h = call_create_file("New.flp", GENERIC_WRITE_, 0, CREATE_NEW_);
    CHECK(h != 0xFFFFFFFFFFFFFFFFu);
    call_write(h, (const uint8_t *)"new", 3u);
    call_close(h);
    CHECK(g_watch_calls == calls + 1u && g_watch_units == 212u);
    h = call_create_file("New.flp", GENERIC_READ_, FILE_SHARE_READ_, OPEN_EXISTING_);
    CHECK(h != 0xFFFFFFFFFFFFFFFFu);
    call_close(h);
    CHECK(g_watch_calls == calls + 1u);

    flp_name(name, 'c', 50);
    calls = g_watch_calls;
    h = call_create_file(name, GENERIC_WRITE_, 0, CREATE_NEW_);
    CHECK(h != 0xFFFFFFFFFFFFFFFFu);
    call_close(h);
    CHECK(g_watch_calls == calls + 1u && g_watch_units == 259u);

    flp_name(name, 'd', 51);
    calls = g_watch_calls;
    h = call_create_file(name, GENERIC_WRITE_, 0, CREATE_NEW_);
    CHECK(h != 0xFFFFFFFFFFFFFFFFu);
    call_write(h, (const uint8_t *)"too long", 8u);
    call_close(h);
    CHECK(g_watch_calls == calls);

    memset(name, 'e', 100);
    name[100] = 0;
    call_mkdir(name);
    cd_rel(name);
    flp_name(name, 'f', 4);
    calls = g_watch_calls;
    h = call_create_file(name, GENERIC_WRITE_, 0, CREATE_NEW_);
    CHECK(h != 0xFFFFFFFFFFFFFFFFu);
    call_write(h, (const uint8_t *)"deep", 4u);
    call_close(h);
    CHECK(g_watch_calls == calls);
    h = call_create_file(name, GENERIC_READ_, FILE_SHARE_READ_, OPEN_EXISTING_);
    CHECK(h != 0xFFFFFFFFFFFFFFFFu);
    call_close(h);
}

/* Issue #2241: the path of a version call is owned by parse_units (vp_free and invalid_name free it), so a path that is missing or invalid is freed once.
 * A second free corrupts the guest heap (dlmalloc), which the plug-in then traps on (Fruity Wrapper). */
static void test_version_info_frees_the_path_once(void)
{
    static const uint16_t missing[] = u"C:\\Plugins\\Fruity Wrapper_x64.dll";
    static const uint16_t bad[] = u"Z:\\Plugins\\Fruity Wrapper_x64.dll";
    uint32_t handle = 0xFFFFFFFFu, buf[4] = { 0, 0, 0, 0 };

    R[1] = (uint64_t)(uintptr_t)missing;
    R[2] = (uint64_t)(uintptr_t)&handle;
    ss_imp_GetFileVersionInfoSizeW();
    CHECK(R[0] == 0 && g_last_err == 3u && handle == 0u);

    R[1] = (uint64_t)(uintptr_t)missing;
    R[8] = sizeof buf;
    R[9] = (uint64_t)(uintptr_t)buf;
    ss_imp_GetFileVersionInfoW();
    CHECK(R[0] == 0 && g_last_err == 3u);

    R[1] = (uint64_t)(uintptr_t)bad;
    R[2] = (uint64_t)(uintptr_t)&handle;
    ss_imp_GetFileVersionInfoSizeW();
    CHECK(R[0] == 0 && g_last_err == 123u);

    R[1] = (uint64_t)(uintptr_t)bad;
    R[8] = sizeof buf;
    R[9] = (uint64_t)(uintptr_t)buf;
    ss_imp_GetFileVersionInfoW();
    CHECK(R[0] == 0 && g_last_err == 123u);
}

static int g_host_moves;
static int g_host_trees;
static size_t g_records_at_create;
static size_t g_records_at_move;

/* the host store of this suite: a file whose name ends in host.flp is streamed (its id + 1 is 1), any other file stays resident */
static int host_name(const uint16_t *p, size_t n)
{
    static const char name[] = "host.flp";
    size_t i, k = sizeof name - 1;
    for (i = 0; i + k <= n; i++) {
        size_t j = 0;
        while (j < k && p[i + j] == (uint16_t)(unsigned char)name[j]) j++;
        if (j == k) return 1;
    }
    return 0;
}

static int host_create_named(void *ctx, const uint16_t *path, size_t len)
{
    (void)ctx;
    g_records_at_create = g_nrecs;
    return host_name(path, len);
}

static int host_move_one(void *ctx, unsigned file, const uint16_t *path, size_t len)
{
    (void)ctx;
    (void)file;
    (void)path;
    (void)len;
    g_host_moves++;
    return 1;
}

static int host_move_many(void *ctx, const uint16_t *old, size_t old_len, const uint16_t *path, size_t len)
{
    (void)ctx;
    (void)old;
    (void)old_len;
    (void)path;
    (void)len;
    g_host_trees++;
    g_records_at_move = g_nrecs;
    return 1;
}

static uint64_t call_move(const char *from, const char *to)
{
    uint16_t a[260], b[260];
    to_utf16(from, a, 260u);
    to_utf16(to, b, 260u);
    R[1] = (uint64_t)(uintptr_t)a;
    R[2] = (uint64_t)(uintptr_t)b;
    ss_imp_MoveFileW();
    return R[0];
}

/* Issue #2250 (review): a moved tree with a streamed file leaves its old path with no record that removes the streamed file (its bytes are not in the journal),
 * and a file created at the old path afterwards keeps its record list clean */
static void test_host_move(void)
{
    static const char proj_host[] = "C:\\Users\\user\\Proj\\host.flp";
    static const char new_host[] = "C:\\Users\\user\\New\\host.flp";
    static const char tree[] = "C:\\Users\\user\\Tree";
    static const char nested[] = "C:\\Users\\user\\Tree\\Nested";
    static const char tree_host[] = "C:\\Users\\user\\Tree\\Nested\\host.flp";
    static const char tree_res[] = "C:\\Users\\user\\Tree\\res.wav";
    static const char moved[] = "C:\\Users\\user\\Moved";
    static const char moved_host[] = "C:\\Users\\user\\Moved\\Nested\\host.flp";
    static const uint8_t four[4] = { 1, 2, 3, 4 };
    ss_vfs_host_io io = { .create = host_create_named, .move = host_move_one, .move_tree = host_move_many, .close = host_close_fn };
    uint64_t h;

    ss_vfs_host_set_io(&io, NULL);
    make_dirs("C:\\Users\\user");
    call_mkdir("C:\\Users\\user\\Proj");
    call_mkdir("C:\\Users\\user\\New");
    call_mkdir(tree);
    call_mkdir(nested);
    h = call_create_file(proj_host, GENERIC_WRITE_, 0, CREATE_NEW_);
    CHECK(h != 0xFFFFFFFFFFFFFFFFu);
    call_close(h);
    h = call_create_file(tree_res, GENERIC_WRITE_, 0, CREATE_NEW_);
    CHECK(h != 0xFFFFFFFFFFFFFFFFu);
    call_write(h, four, sizeof four);
    call_close(h);
    h = call_create_file(tree_host, GENERIC_WRITE_, 0, CREATE_NEW_);
    CHECK(h != 0xFFFFFFFFFFFFFFFFu);
    call_close(h);

    CHECK(call_move(proj_host, new_host) == 1u);
    CHECK(g_host_moves == 1);
    CHECK(find_rec(OP_FILE_DEL, proj_host) == NULL);
    h = call_create_file(proj_host, GENERIC_WRITE_, 0, CREATE_NEW_);
    CHECK(h != 0xFFFFFFFFFFFFFFFFu);
    call_close(h);
    CHECK(find_rec(OP_FILE_DEL, proj_host) == NULL);

    CHECK(call_move(tree, moved) == 1u);
    CHECK(g_host_trees == 1);
    CHECK(find_rec(OP_FILE_DEL, tree) == NULL);
    CHECK(find_rec(OP_DIR_MAKE, tree) != NULL && find_rec(OP_DIR_MAKE, tree) < g_recs + g_records_at_move);
    CHECK(find_rec(OP_DIR_MAKE, nested) != NULL && find_rec(OP_DIR_MAKE, nested) < g_recs + g_records_at_move);
    CHECK(find_rec(OP_DIR_MAKE, moved) != NULL);
    CHECK(find_rec(OP_DIR_MAKE, "C:\\Users\\user\\Moved\\Nested") != NULL);
    CHECK(find_rec(OP_FILE_DEL, tree_host) == NULL);
    CHECK(find_rec(OP_FILE_DEL, tree_res) == NULL);
    CHECK(find_rec(OP_FILE_DEL, moved_host) == NULL);
    call_mkdir(tree);
    call_mkdir(nested);
    h = call_create_file(tree_host, GENERIC_WRITE_, 0, CREATE_NEW_);
    CHECK(h != 0xFFFFFFFFFFFFFFFFu);
    call_close(h);
    CHECK(find_rec(OP_FILE_DEL, tree_host) == NULL);
    {
        uint64_t size;
        unsigned opens;
        const uint8_t *data;
        CHECK(state_of(new_host, &size, &opens, &data) == 2);
        CHECK(state_of(moved_host, &size, &opens, &data) == 2);
        CHECK(state_of(tree_host, &size, &opens, &data) == 2);
        CHECK(state_of(proj_host, &size, &opens, &data) == 2);
    }
}

/* These VFS records must be issued before the subsequent host create, so the
 * Worker can drain both the delete and mkdir before it opens the new file. */
static void test_host_folder_reuse(void)
{
    static const char folder[] = "C:\\Users\\user\\Old";
    static const char moved[] = "C:\\Users\\user\\Moved";
    static const char path[] = "C:\\Users\\user\\Old\\host.flp";
    ss_vfs_host_io io = { .create = host_create_named, .close = host_close_fn };
    uint16_t w[260];
    uint64_t h;

    ss_vfs_host_set_io(&io, NULL);
    make_dirs("C:\\Users\\user");
    call_mkdir(folder);
    to_utf16(folder, w, 260u);
    R[1] = (uint64_t)(uintptr_t)w;
    ss_imp_RemoveDirectoryW();
    CHECK(R[0] == 1u);
    call_mkdir(folder);
    h = call_create_file(path, GENERIC_WRITE_, 0, CREATE_NEW_);
    CHECK(h != SS_INVALID_HANDLE_VALUE);
    call_close(h);
    CHECK(g_records_at_create == 3);
    CHECK(&g_recs[1] == find_rec(OP_FILE_DEL, folder));
    CHECK(&g_recs[2] == find_rec(OP_DIR_MAKE, folder));

    /* A non-host move can also leave the old name free for a streamed file. */
    call_mkdir("C:\\Users\\user\\Plain");
    call_mkdir("C:\\Users\\user\\Plain\\Nested");
    CHECK(call_move("C:\\Users\\user\\Plain", moved) == 1u);
    call_mkdir("C:\\Users\\user\\Plain");
    h = call_create_file("C:\\Users\\user\\Plain\\host.flp", GENERIC_WRITE_, 0, CREATE_NEW_);
    CHECK(h != SS_INVALID_HANDLE_VALUE);
    call_close(h);
    CHECK(g_records_at_create == 9);
    CHECK(&g_recs[5] == find_rec(OP_FILE_DEL, "C:\\Users\\user\\Plain"));
    CHECK(&g_recs[7] == find_rec(OP_DIR_MAKE, "C:\\Users\\user\\Moved\\Nested"));
    CHECK(&g_recs[8] == find_rec(OP_DIR_MAKE, "C:\\Users\\user\\Plain"));
}

#define FILE_SHARE_WRITE_ 2u

/* Issue #2250 (review): a refused write on a streamed user file is reported by the close of each handle, not only by the last close */
static void test_host_close_after_refused_write(void)
{
    static const char path[] = "C:\\Users\\user\\close.flp";
    static const uint8_t out[8] = { 'S', 'S', 'W', 'R', 'I', 'T', 'E', '!' };
    ss_vfs_host_io io = { .read = host_read_fn, .write = host_write_fn, .truncate = host_truncate_fn, .close = host_close_fn, .open = host_open_fn };
    uint16_t w[260];
    uint32_t written = 0xFFu;
    FILE *tmp = tmpfile();
    uint64_t hw, hr;

    CHECK(tmp != NULL);
    host_fd = fileno(tmp);
    CHECK(ftruncate(host_fd, (off_t)(UINT64_C(4) * MIB_)) == 0);
    ss_vfs_host_set_io(&io, NULL);
    to_utf16(path, w, 260u);
    CHECK(ss_vfs_put_host_file(w, 0, UINT64_C(4) * MIB_, 0x20u, SS_VFS_CLOCK_START) == 0);

    hw = call_create_file(path, GENERIC_READ_ | GENERIC_WRITE_, FILE_SHARE_READ_ | FILE_SHARE_WRITE_, OPEN_EXISTING_);
    hr = call_create_file(path, GENERIC_READ_, FILE_SHARE_READ_ | FILE_SHARE_WRITE_, OPEN_EXISTING_);
    CHECK(hw != SS_INVALID_HANDLE_VALUE);
    CHECK(hr != SS_INVALID_HANDLE_VALUE);

    host_refuse_writes = 1;
    memset(g_stack, 0, sizeof g_stack);
    R[1] = hw;
    R[2] = (uint64_t)(uintptr_t)out;
    R[4] = (uint64_t)(uintptr_t)g_stack;
    R[8] = sizeof out;
    R[9] = (uint64_t)(uintptr_t)&written;
    ss_imp_WriteFile();
    CHECK(R[0] == 0u);
    CHECK(written == 0u);
    host_refuse_writes = 0;

    R[1] = hr;
    ss_imp_CloseHandle();
    CHECK(R[0] == 0u);
    CHECK(g_last_err == 29u);
    R[1] = hw;
    ss_imp_CloseHandle();
    CHECK(R[0] == 0u);
    CHECK(g_last_err == 29u);
}

/* Issue #2250 (review): a CREATE_ALWAYS save of a streamed file whose write is refused leaves the file empty with its truncation pending (the host keeps the old bytes).
 * A reopen (the host's open is wired, as in the page) keeps the logical size at zero; the next save's close then cuts the old bytes past the new size. */
static void test_host_reopen_after_refused_truncate(void)
{
    static const char path[] = "C:\\Users\\user\\reopen.ini";
    static const uint8_t out[10] = { 'R', 'E', 'W', 'R', 'I', 'T', 'E', 'D', '!', '\n' };
    ss_vfs_host_io io = { .read = host_read_fn, .write = host_write_fn, .truncate = host_truncate_fn, .close = host_close_fn, .open = host_open_fn };
    uint8_t old[100], back[100];
    uint16_t w[260];
    struct stat st;
    FILE *tmp = tmpfile();
    uint64_t h, size, wt;
    unsigned opens, i;
    uint32_t written = 0xFFu;

    CHECK(tmp != NULL);
    host_fd = fileno(tmp);
    for (i = 0; i < sizeof old; i++) old[i] = (uint8_t)(0x41u + (i % 26u));
    CHECK(pwrite(host_fd, old, sizeof old, 0) == (ssize_t)sizeof old);
    ss_vfs_host_set_io(&io, NULL);
    to_utf16(path, w, 260u);
    CHECK(ss_vfs_put_host_file(w, 0, sizeof old, 0x20u, SS_VFS_CLOCK_START) == 0);

    h = call_create_file(path, GENERIC_WRITE_, 0, CREATE_ALWAYS_);
    CHECK(h != SS_INVALID_HANDLE_VALUE);
    host_refuse_writes = 1;
    memset(g_stack, 0, sizeof g_stack);
    R[1] = h;
    R[2] = (uint64_t)(uintptr_t)out;
    R[4] = (uint64_t)(uintptr_t)g_stack;
    R[8] = sizeof out;
    R[9] = (uint64_t)(uintptr_t)&written;
    ss_imp_WriteFile();
    CHECK(R[0] == 0u);
    host_refuse_writes = 0;
    R[1] = h;
    ss_imp_CloseHandle();
    CHECK(R[0] == 0u);
    CHECK(g_last_err == 29u);
    CHECK(host_close_commit == 0);
    CHECK(ss_vfs_file_state(w, &size, &opens, &wt, NULL) == 3 && size == 0 && opens == 0);

    h = call_create_file(path, GENERIC_WRITE_, 0, OPEN_EXISTING_);
    CHECK(h != SS_INVALID_HANDLE_VALUE);
    CHECK(ss_vfs_file_state(w, &size, &opens, &wt, NULL) == 3 && size == 0 && opens == 1);
    call_write(h, out, sizeof out);
    call_close(h);
    CHECK(host_close_commit == 1);
    CHECK(fstat(host_fd, &st) == 0 && st.st_size == (off_t)sizeof out);
    CHECK(pread(host_fd, back, sizeof out, 0) == (ssize_t)sizeof out && memcmp(back, out, sizeof out) == 0);
    CHECK(ss_vfs_file_state(w, &size, &opens, &wt, NULL) == 2 && size == sizeof out && opens == 0);
    fclose(tmp);
}

static unsigned host_removes;
static int host_remove_fn(void *ctx, unsigned file)
{
    (void)ctx;
    (void)file;
    host_removes++;
    return 1;
}

static uint64_t call_create_file_delete_on_close(const char *path, uint32_t share)
{
    uint16_t w[260];
    to_utf16(path, w, 260u);
    memset(g_stack, 0, sizeof g_stack);
    g_stack[5] = OPEN_EXISTING_;
    g_stack[6] = ATTR_NORMAL_ | 0x04000000u;   /* FILE_FLAG_DELETE_ON_CLOSE */
    R[1] = (uint64_t)(uintptr_t)w;
    R[2] = GENERIC_READ_;
    R[4] = (uint64_t)(uintptr_t)g_stack;
    R[8] = share;
    R[9] = 0;
    ss_imp_CreateFileW();
    return R[0];
}

/* Issue #2250 (review): a streamed user file opened with FILE_FLAG_DELETE_ON_CLOSE is removed from the host store at its last close: not at the close of
 * that handle while another handle is open, and at the close of the only handle. */
static void test_host_delete_on_close(void)
{
    static const char path[] = "C:\\Users\\user\\delete.flp";
    ss_vfs_host_io io = { .read = host_read_fn, .write = host_write_fn, .truncate = host_truncate_fn, .close = host_close_fn, .open = host_open_fn, .remove = host_remove_fn };
    const uint32_t share = FILE_SHARE_READ_ | FILE_SHARE_WRITE_ | 4u;
    uint16_t w[260];
    uint64_t ha, hd, size, wt;
    unsigned opens;
    FILE *tmp = tmpfile();

    CHECK(tmp != NULL);
    host_fd = fileno(tmp);
    CHECK(ftruncate(host_fd, (off_t)4096) == 0);
    ss_vfs_host_set_io(&io, NULL);
    to_utf16(path, w, 260u);
    CHECK(ss_vfs_put_host_file(w, 0, 4096, 0x20u, SS_VFS_CLOCK_START) == 0);

    ha = call_create_file(path, GENERIC_READ_, share, OPEN_EXISTING_);
    hd = call_create_file_delete_on_close(path, share);
    CHECK(ha != SS_INVALID_HANDLE_VALUE && hd != SS_INVALID_HANDLE_VALUE);
    CHECK(ss_vfs_file_state(w, &size, &opens, &wt, NULL) == 2 && opens == 2);
    call_close(hd);
    CHECK(host_removes == 0);
    CHECK(ss_vfs_file_state(w, &size, &opens, &wt, NULL) == 2 && opens == 1);
    call_close(ha);
    CHECK(host_removes == 1);
    CHECK(ss_vfs_file_state(w, &size, &opens, &wt, NULL) == 0);

    CHECK(ss_vfs_put_host_file(w, 0, 4096, 0x20u, SS_VFS_CLOCK_START) == 0);
    hd = call_create_file_delete_on_close(path, share);
    CHECK(hd != SS_INVALID_HANDLE_VALUE);
    call_close(hd);
    CHECK(host_removes == 2);
    CHECK(ss_vfs_file_state(w, &size, &opens, &wt, NULL) == 0);
    fclose(tmp);
}

/* Issue #2786 (WEB-07): a streamed user file the host refuses to open reaches the guest as ERROR_WRITE_FAULT (29) for a write open and as ERROR_READ_FAULT (30) for a read open;
 * the file is not opened by the failed call, and a later open that the host accepts works. */
static void test_host_open_refused(void)
{
    static const char path[] = "C:\\Users\\user\\refused.flp";
    ss_vfs_host_io io = { .read = host_read_fn, .write = host_write_fn, .truncate = host_truncate_fn, .close = host_close_fn, .open = host_open_fn };
    const uint32_t share = FILE_SHARE_READ_ | FILE_SHARE_WRITE_;
    uint16_t w[260];
    uint64_t h, size, wt;
    unsigned opens;
    FILE *tmp = tmpfile();

    CHECK(tmp != NULL);
    host_fd = fileno(tmp);
    CHECK(ftruncate(host_fd, (off_t)4096) == 0);
    ss_vfs_host_set_io(&io, NULL);
    to_utf16(path, w, 260u);
    CHECK(ss_vfs_put_host_file(w, 0, 4096, 0x20u, SS_VFS_CLOCK_START) == 0);

    host_refuse_open = 1;
    h = call_create_file(path, GENERIC_WRITE_, share, OPEN_EXISTING_);
    CHECK(h == SS_INVALID_HANDLE_VALUE && g_last_err == 29u);
    h = call_create_file(path, GENERIC_READ_, share, OPEN_EXISTING_);
    CHECK(h == SS_INVALID_HANDLE_VALUE && g_last_err == 30u);
    host_refuse_open = 0;
    CHECK(ss_vfs_file_state(w, &size, &opens, &wt, NULL) == 2 && size == 4096 && opens == 0);

    h = call_create_file(path, GENERIC_WRITE_, share, OPEN_EXISTING_);
    CHECK(h != SS_INVALID_HANDLE_VALUE);
    call_close(h);
    fclose(tmp);
}

int main(int argc, char **argv)
{
    if (argc > 1 && strcmp(argv[1], "watch") == 0) {
        test_write_open_is_offered_within_the_path_limit();
        return 0;
    }
    if (argc > 1 && strcmp(argv[1], "version") == 0) {
        test_version_info_frees_the_path_once();
        return 0;
    }
    if (argc > 1 && strcmp(argv[1], "host-reopen") == 0) {
        test_host_reopen_after_refused_truncate();
        return 0;
    }
    if (argc > 1 && strcmp(argv[1], "host-close") == 0) {
        test_host_close_after_refused_write();
        return 0;
    }
    if (argc > 1 && strcmp(argv[1], "listing") == 0) {
        test_listing_entries();
        return 0;
    }
    if (argc > 1 && strcmp(argv[1], "database-reopen") == 0) {
        test_plugin_database_reopen();
        return 0;
    }
    if (argc > 1 && strcmp(argv[1], "host-move") == 0) {
        test_host_move();
        return 0;
    }
    if (argc > 1 && strcmp(argv[1], "host-folder-reuse") == 0) {
        test_host_folder_reuse();
        return 0;
    }
    if (argc > 1 && strcmp(argv[1], "lazy-state") == 0) {
        test_lazy_state();
        return 0;
    }
    if (argc > 1 && strcmp(argv[1], "host") == 0) {
        test_host_stream();
        return 0;
    }
    if (argc > 1 && strcmp(argv[1], "host-trunc") == 0) {
        test_host_truncate();
        return 0;
    }
    if (argc > 1 && strcmp(argv[1], "host-staged") == 0) {
        test_host_staged_save();
        return 0;
    }
    if (argc > 1 && strcmp(argv[1], "host-staged-cut") == 0) {
        test_host_staged_failed_cut();
        return 0;
    }
    if (argc > 1 && strcmp(argv[1], "host-copy") == 0) {
        test_host_copy();
        return 0;
    }
    if (argc > 1 && strcmp(argv[1], "host-copy-cut") == 0) {
        test_host_copy_pending_cut();
        return 0;
    }
    if (argc > 1 && strcmp(argv[1], "host-copy-resident") == 0) {
        test_host_copy_resident();
        return 0;
    }
    if (argc > 1 && strcmp(argv[1], "host-replace") == 0) {
        test_host_replace_flags();
        return 0;
    }
    if (argc > 1 && strcmp(argv[1], "host-dirty") == 0) {
        test_host_dirty_after_copy_move();
        return 0;
    }
    if (argc > 1 && strcmp(argv[1], "host-delete") == 0) {
        test_host_delete_on_close();
        return 0;
    }
    if (argc > 1 && strcmp(argv[1], "host-open-refused") == 0) {
        test_host_open_refused();
        return 0;
    }
    test_vfs_save();
    return 0;
}
"#;

/// Compiles ss_vfs.c with C_VFS_PERSIST_HARNESS and runs its suite (`persist`, `listing`, `lazy-state` or `host`); returns the suite's stderr.
fn run_vfs_suite(suite: &str) -> String {
    let runtime_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
    let pid = std::process::id();
    let base = env::temp_dir().join(format!("ss_vfs_{suite}_{pid}"));
    let c_path = base.with_extension("c");
    let bin_path = base.with_extension("bin");
    let _cleanup = TempFiles(vec![c_path.clone(), bin_path.clone()]);

    fs::write(&c_path, C_VFS_PERSIST_HARNESS).expect("write C vfs persist harness");

    let compile = Command::new("cc")
        .args(["-std=gnu11", "-O2", "-Wall", "-Wextra", "-Werror"])
        .arg(format!("-I{}", runtime_dir.display()))
        .arg(&c_path)
        .arg(runtime_dir.join("ss_vfs.c"))
        .arg("-o")
        .arg(&bin_path)
        .output()
        .expect("invoke cc to compile vfs persist test");

    assert!(
        compile.status.success(),
        "cc failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        compile.status,
        String::from_utf8_lossy(&compile.stdout),
        String::from_utf8_lossy(&compile.stderr),
    );

    let run = Command::new(&bin_path)
        .arg(suite)
        .env_remove("SS_MONITOR_W")
        .env_remove("SS_MONITOR_H")
        .env_remove("SS_MONITOR_DPR")
        .output()
        .expect("run compiled vfs test");

    assert!(
        run.status.success(),
        "vfs `{suite}` test failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        run.status,
        String::from_utf8_lossy(&run.stdout),
        String::from_utf8_lossy(&run.stderr),
    );
    String::from_utf8_lossy(&run.stderr).into_owned()
}

#[test]
fn vfs_empty_files_directories_and_pcm_are_saved() {
    run_vfs_suite("persist");
}

#[test]
fn vfs_write_open_is_offered_to_the_watch_list_within_the_path_limit() {
    run_vfs_suite("watch");
}

/// Issue #2285: the state of a lazy file over the 256 MiB limit comes with no bytes and no host read (the save dialog only asks for the state),
/// and a lazy file under the limit is read from the host once and then holds its bytes.
#[test]
fn vfs_lazy_state_reports_a_large_lazy_file_without_reading_its_bytes() {
    run_vfs_suite("lazy-state");
}

/// Issue #2241: GetFileVersionInfoSizeW and GetFileVersionInfoW free a missing or invalid path once (the path is freed by parse_units' owner, not twice) and answer 0 with the file-system or name error.
#[test]
fn vfs_version_info_frees_the_path_once_for_a_missing_or_invalid_name() {
    run_vfs_suite("version");
}

/// Issue #2250: a streamed user file (ss_vfs_put_host_file) has no bytes in the volume. A file of 300 MiB is put; a read and a write at offsets past 256 MiB, a refused write
/// (ERROR_WRITE_FAULT, no byte counted) and a SetEndOfFile reach the host store, and the size seen by the guest follows them.
#[test]
fn vfs_streamed_user_file_reads_and_writes_past_256_mib() {
    run_vfs_suite("host");
}

/// Issue #2250 (review): a streamed user file that is moved, alone or in a folder that holds it, leaves no journal record that removes it at the old path,
/// and a file created at that path afterwards is not removed by the replay.
#[test]
fn vfs_moved_streamed_user_files_leave_no_removal_at_the_old_path() {
    run_vfs_suite("host-move");
}

#[test]
fn vfs_folder_removal_and_resident_move_record_changes_before_streamed_create() {
    run_vfs_suite("host-folder-reuse");
}

/// Issue #2250 (review): a CREATE_ALWAYS open of a streamed file keeps its old bytes until the last close: a written save replaces them at the close, and a refused
/// write leaves the error at the close and the old bytes on the host (the in-place decision of ss_vfs.c host_cut_old).
#[test]
fn vfs_streamed_user_file_create_always_keeps_old_bytes_until_close() {
    run_vfs_suite("host-trunc");
}

/// Issue #2250 (review): a host that stages a save changes the committed bytes only at the close with commit: a flush does not cut them, a refused write keeps them
/// through the close, and a truncating open that writes nothing publishes the empty file.
#[test]
fn vfs_streamed_save_keeps_committed_bytes_until_its_commit_close() {
    run_vfs_suite("host-staged");
}

/// Issue #2250 (review): a CREATE_ALWAYS save whose flush is refused keeps its pending truncation: the rewrite that follows cuts the old bytes past its size at
/// its close, so the committed file ends at the rewrite's size and no old tail is left on the host.
#[test]
fn vfs_failed_create_always_save_keeps_its_pending_cut_for_the_rewrite() {
    run_vfs_suite("host-staged-cut");
}

/// Issue #2250 (review): a CopyFileW onto a streamed user file keeps its old bytes until the copy is written: a refused write leaves ERROR_WRITE_FAULT and the old
/// bytes on the host (the copy does not truncate first), and a written copy replaces them and ends at the copied size (host_cut_old).
#[test]
fn vfs_copy_file_onto_a_streamed_user_file_keeps_old_bytes_until_written() {
    run_vfs_suite("host-copy");
}

/// Issue #2250 (review): a CopyFileW that fails after a pending truncation keeps the truncation (the logical size is the part written), so a reopen does not expose
/// the old host bytes past it, and a copy that is written cuts them.
#[test]
fn vfs_copy_file_failing_after_a_pending_truncation_keeps_the_cut() {
    run_vfs_suite("host-copy-cut");
}

/// Issue #2250 (review): a CopyFileW from a streamed user file onto a resident file keeps the destination's bytes when the source read fails in the middle
/// (ERROR_WRITE_FAULT), and a copy that is whole replaces them.
#[test]
fn vfs_copy_file_from_a_streamed_file_onto_a_resident_file_keeps_old_bytes_until_whole() {
    run_vfs_suite("host-copy-resident");
}

/// Issue #2250 (review): the replace flag of a host write starts the stage empty: the first write of a truncating save and the first chunk of a CopyFileW onto a
/// streamed file set it; the writes that continue a save, and the writes of an OPEN_EXISTING file, leave it clear.
#[test]
fn vfs_host_write_replace_flag_starts_the_stage_only_for_a_truncating_save() {
    run_vfs_suite("host-replace");
}

/// Issue #2250 (review): a streamed file that a CopyFileW or a MoveFileW has placed keeps no pending commit: a read-only open and close of it flush and commit nothing.
#[test]
fn vfs_copy_and_move_leave_a_streamed_file_clean_for_a_later_read_only_close() {
    run_vfs_suite("host-dirty");
}

/// Issue #2250 (review): after a refused write, the CloseHandle of each handle on a streamed user file fails (ERROR_WRITE_FAULT), not only the last one.
#[test]
fn vfs_close_of_each_handle_reports_a_refused_write_on_a_streamed_user_file() {
    run_vfs_suite("host-close");
}

/// Issue #2250 (review): with the host's open wired, a reopen of a streamed file whose CREATE_ALWAYS save was refused keeps the logical size at zero (the truncation is
/// still pending), so the old host bytes past the rewritten size are cut and the file ends at the new size.
#[test]
fn vfs_reopen_after_a_refused_truncating_save_cuts_the_old_bytes() {
    run_vfs_suite("host-reopen");
}

/// Issue #2250 (review): a streamed user file opened with FILE_FLAG_DELETE_ON_CLOSE is removed from the host store at its last close, not at the close of a handle
/// while another one is open, and the single handle that opened it removes it at its close.
#[test]
fn vfs_delete_on_close_removes_a_streamed_user_file_at_its_last_close() {
    run_vfs_suite("host-delete");
}

/// Issue #2786 (WEB-07): a streamed user file the host refuses to open reaches the guest as ERROR_WRITE_FAULT for a write open and as ERROR_READ_FAULT for a read open.
#[test]
fn vfs_refused_open_of_a_streamed_user_file_is_a_write_fault_for_a_write_open_and_a_read_fault_for_a_read_open() {
    run_vfs_suite("host-open-refused");
}

/// Issue #2253: a listing writes `enum-dir` (the count and the request), and under Plugin database\Installed also `enum-dir-entries` (the count and
/// the names, sorted); the Installed folders' names are sorted, though they were created in another order, and a folder outside it writes no names.
#[test]
fn vfs_listing_writes_the_sorted_names_of_the_installed_plugin_database() {
    let stderr = run_vfs_suite("listing");
    let lines: Vec<&str> = stderr.lines().filter(|l| l.starts_with("enum-dir")).collect();
    let fx = r"C:\Users\user\Documents\Image-Line\FL Studio\Presets\Plugin database\Installed\Effects\Fruity";
    let gen = r"C:\Users\user\Documents\Image-Line\FL Studio\Presets\Plugin database\Installed\Generators\Fruity";
    assert_eq!(
        lines,
        vec![
            format!(r#"enum-dir: 3 "{fx}\*.*""#),
            r#"enum-dir-entries: 3 "fruity Balance.nfo" "Fruity Filter.nfo" "Sytrus.nfo""#.to_string(),
            format!(r#"enum-dir: 3 "{gen}\*.*""#),
            r#"enum-dir-entries: 3 "Audio Clip.nfo" "Layer.nfo" "Sampler.nfo""#.to_string(),
            r#"enum-dir: 1 "C:\Users\user\Projects\*.*""#.to_string(),
        ]
    );
}

#[test]
fn vfs_plugin_database_reopen_logs_the_current_installed_tree() {
    let stderr = run_vfs_suite("database-reopen");
    let lines: Vec<_> = stderr.lines().filter(|l| l.starts_with("enum-dir")).collect();
    assert_eq!(
        lines,
        [
            r#"enum-dir: 1 "C:\Presets\Plugin database\Installed\*.*""#,
            r#"enum-dir-entries: 1 "Effects""#,
            r#"enum-dir: 1 "C:\Presets\Plugin database\Installed\Effects\*.*""#,
            r#"enum-dir-entries: 1 "Zulu.nfo""#,
            r#"enum-dir: 2 "C:\Presets\Plugin database\Installed\*.*""#,
            r#"enum-dir-entries: 2 "Effects" "Effects.nfo""#,
            r#"enum-dir: 2 "C:\Presets\Plugin database\Installed\Effects\*.*""#,
            r#"enum-dir-entries: 2 "Alpha.nfo" "Zulu.nfo""#,
        ]
    );
}

const C_GDI_TEXT_HARNESS: &str = r#"
#include <setjmp.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_imports.h"
#include "ss_gdc.h"
#include "ss_gdi.h"

uint64_t R[16];

static int g_expect_stop;
static int g_trace;
static jmp_buf g_stop_jmp;
static char g_stop_api[64];
static char g_stop_why[512];
static char **g_argv;

void ss_stop(const char *api, const char *why)
{
    if (g_expect_stop) {
        snprintf(g_stop_api, sizeof g_stop_api, "%s", api ? api : "");
        snprintf(g_stop_why, sizeof g_stop_why, "%s", why ? why : "");
        longjmp(g_stop_jmp, 1);
    }
    fprintf(stderr, "UNEXPECTED ss_stop(%s): %s\n", api ? api : "", why ? why : "");
    abort();
}

void ss_warn_once(const char *api, const char *why) { (void)api; (void)why; }
void ss_warn(const char *api, uint64_t value)
{
    (void)api;
    (void)value;
}

uint16_t ss_w_fold(uint16_t c)
{
    return (c >= 'A' && c <= 'Z') ? (uint16_t)(c + ('a' - 'A')) : c;
}

void ss_set_last_error(uint32_t code)
{
    (void)code;
}

int ss_win_api_trace_on(void)
{
    return g_trace;
}

static const char *seed_dir;

static const struct { const char *guest; const char *host; } seed_files[] = {
    { "arial.ttf", "LiberationSans-Regular.ttf" },
    { "arialbd.ttf", "LiberationSans-Bold.ttf" },
    { "tahoma.ttf", "DejaVuSans.ttf" },
    { "tahomabd.ttf", "DejaVuSans-Bold.ttf" },
    { "lucon.ttf", "DejaVuSansMono.ttf" },
    { "msgothic.ttc", "NotoSansCJKjp-subset-msgothic.ttc" },
    { "malgun.ttf", "NotoSansCJKkr-subset-malgun.ttf" },
    { "msyh.ttc", "NotoSansCJKsc-subset-msyh.ttc" },
};

/* The volume of this harness: the eight substitute files of the seed, by their guest names. */
static int seed_font_bytes(const uint16_t *wpath, const uint8_t **data, uint64_t *size)
{
    static const char dir[] = "C:\\Windows\\Fonts\\";
    static uint8_t *cache[8];
    static uint64_t cache_size[8];
    char name[64], path[1024];
    size_t n = strlen(dir), k, i;

    for (i = 0; i < n; i++) if (wpath[i] != (uint16_t)dir[i]) return 0;
    for (k = 0; wpath[n + k] && k + 1 < sizeof name; k++) {
        if (wpath[n + k] > 0x7f) return 0;
        name[k] = (char)wpath[n + k];
    }
    name[k] = 0;
    for (i = 0; i < sizeof seed_files / sizeof seed_files[0]; i++) {
        FILE *fp;
        long len;

        if (strcmp(seed_files[i].guest, name) != 0) continue;
        if (cache[i] == NULL) {
            snprintf(path, sizeof path, "%s/%s", seed_dir, seed_files[i].host);
            fp = fopen(path, "rb");
            if (fp == NULL) return 0;
            if (fseek(fp, 0, SEEK_END) != 0) { fclose(fp); return 0; }
            len = ftell(fp);
            rewind(fp);
            cache[i] = malloc((size_t)len);
            if (cache[i] == NULL || fread(cache[i], 1, (size_t)len, fp) != (size_t)len) { fclose(fp); return 0; }
            fclose(fp);
            cache_size[i] = (uint64_t)len;
        }
        *data = cache[i];
        *size = cache_size[i];
        return 1;
    }
    return 0;
}

static int streamed_fonts, font_reads, font_frees;
static void *font_buffer;

int ss_vfs_peek_file(const uint16_t *wpath, const uint8_t **data, uint64_t *size)
{
    return !streamed_fonts && seed_font_bytes(wpath, data, size);
}

int ss_vfs_path_read(const uint16_t *wpath, uint64_t off, void *dst, size_t len, uint64_t *size)
{
    const uint8_t *data;
    if (!streamed_fonts || !seed_font_bytes(wpath, &data, size)) return 0;
    if (dst) {
        if (off != 0 || len != *size || font_buffer) abort();
        memcpy(dst, data, len);
        font_buffer = dst;
        font_reads++;
    }
    return 1;
}

/* The harness compiler redirects free; count only the buffer handed to path_read. */
#undef free
extern void free(void *p);
void gdi_test_free(void *p)
{
    if (p && p == font_buffer) {
        font_frees++;
        font_buffer = NULL;
    }
    free(p);
}

static void put_i32(uint8_t *p, int32_t v)
{
    uint32_t u = (uint32_t)v;
    memcpy(p, &u, 4);
}

static int32_t get_i32(const uint8_t *p)
{
    int32_t v;
    memcpy(&v, p, 4);
    return v;
}

static int64_t parse_units(const char *hex, uint16_t *str, int64_t cap)
{
    const char *p;
    int64_t n = 0;

    for (p = hex; *p; ) {
        char *end;
        unsigned long v = strtoul(p, &end, 16);

        if (end == p) break;
        if (n < cap) str[n++] = (uint16_t)v;
        p = *end == ',' ? end + 1 : end;
    }
    return n;
}

/* The face argument (argv[2]) names a created font, or one of three sentinels (decision 0236, PROVISIONAL; tests only): "(default)" is the default
 * font a new memory DC starts with, "(stock 13)" the stock SYSTEM_FONT selected by SelectObject, "(screen)" a DC of GetDC(NULL) with its
 * default font. */
static int face_is(const char *s)
{
    return strcmp(g_argv[2], s) == 0;
}

static uint64_t make_dc(void)
{
    R[1] = 0;
    if (face_is("(screen)")) ss_imp_GetDC();
    else ss_imp_CreateCompatibleDC();
    return R[0];
}

static uint64_t g_font;

static void select_font(uint64_t dc, uint8_t *lf)
{
    uint64_t font;

    g_font = 0;
    if (face_is("(default)") || face_is("(screen)")) return;
    if (face_is("(stock 13)")) {
        R[1] = SS_GDI_STOCK_SYSTEM_FONT;
        ss_imp_GetStockObject();
    } else {
        R[1] = (uint64_t)(uintptr_t)lf;
        ss_imp_CreateFontIndirectW();
    }
    font = R[0];
    g_font = font;
    R[1] = dc;
    R[2] = font;
    ss_imp_SelectObject();
}

/* argv: seed directory, face, lfHeight, lfWeight, lfItalic, lfCharSet, the text as hexadecimal UTF-16 units separated by commas. */
static void run_case(void)
{
    static uint8_t lf[SS_GDI_LOGFONTW_SIZE];
    static uint8_t tm[60];
    static uint8_t sz[8];
    static uint16_t str[256];
    uint64_t dc;
    int64_t n = 0;
    const char *p;

    seed_dir = g_argv[1];
    memset(lf, 0, sizeof lf);
    put_i32(lf, (int32_t)atol(g_argv[3]));
    put_i32(lf + 16, (int32_t)atol(g_argv[4]));
    lf[20] = (uint8_t)atoi(g_argv[5]);
    lf[23] = (uint8_t)atoi(g_argv[6]);
    for (size_t k = 0; g_argv[2][k] && k < 31; k++) lf[28 + 2 * k] = (uint8_t)g_argv[2][k];
    for (p = g_argv[7]; *p; ) {
        char *end;
        unsigned long v = strtoul(p, &end, 16);

        if (end == p) break;
        str[n++] = (uint16_t)v;
        p = *end == ',' ? end + 1 : end;
    }

    dc = make_dc();
    select_font(dc, lf);

    R[1] = dc;
    R[2] = (uint64_t)(uintptr_t)tm;
    ss_imp_GetTextMetricsW();
    printf("TM height=%d ascent=%d descent=%d internal=%d external=%d ave=%d max=%d weight=%d overhang=%d first=%u last=%u default=%u break=%u italic=%u underlined=%u struckout=%u pitch=%u charset=%u\n",
           get_i32(tm), get_i32(tm + 4), get_i32(tm + 8), get_i32(tm + 12), get_i32(tm + 16), get_i32(tm + 20), get_i32(tm + 24), get_i32(tm + 28), get_i32(tm + 32),
           (unsigned)(tm[44] | (tm[45] << 8)), (unsigned)(tm[46] | (tm[47] << 8)), (unsigned)(tm[48] | (tm[49] << 8)), (unsigned)(tm[50] | (tm[51] << 8)),
           tm[52], tm[53], tm[54], tm[55], tm[56]);

    memset(sz, 0, sizeof sz);
    R[1] = dc;
    R[2] = (uint64_t)(uintptr_t)str;
    R[8] = (uint64_t)n;
    R[9] = (uint64_t)(uintptr_t)sz;
    ss_imp_GetTextExtentPoint32W();
    printf("EXT cx=%d cy=%d\n", get_i32(sz), get_i32(sz + 4));

    memset(sz, 0, sizeof sz);
    R[1] = dc;
    R[2] = (uint64_t)(uintptr_t)str;
    R[8] = (uint64_t)n;
    R[9] = (uint64_t)(uintptr_t)sz;
    ss_imp_GetTextExtentPointW();
    printf("EXTW cx=%d cy=%d\n", get_i32(sz), get_i32(sz + 4));

    if (g_font != 0) {
        static uint8_t gl[SS_GDI_LOGFONTW_SIZE];
        char name[32] = "";
        int k;

        memset(gl, 0, sizeof gl);
        R[1] = g_font;
        R[2] = SS_GDI_LOGFONTW_SIZE;
        R[8] = (uint64_t)(uintptr_t)gl;
        ss_imp_GetObjectW();
        for (k = 0; k < 31 && gl[SS_GDI_LF_FACENAME + 2 * k]; k++) name[k] = (char)gl[SS_GDI_LF_FACENAME + 2 * k];
        printf("OBJ ret=%llu height=%d weight=%d face=%s\n", (unsigned long long)R[0], get_i32(gl), get_i32(gl + 16), name);
    }
}

static uint64_t g_stk[16];

/* Drawing (argv[8] onwards, #1728): call (text, eto, dt, dtex), x, y (or cchText for dt), the rectangle l,t,r,b or -, the options or the format (hex or
 * decimal), the bitmap W,H, the background mode, the text colour and the background colour (hex). The bitmap is filled with 0x808080 first; the output is the
 * pixels of the bitmap, one ROW line per image row (COLORREF 0x00BBGGRR in hex), and the return value of the call. argv[17], when "trace", turns the window-API
 * trace on (ss_win_api_trace_on; its lines go to stderr). */
static void run_draw(void)
{
    static uint8_t lf[SS_GDI_LOGFONTW_SIZE];
    static uint16_t str[512];
    static int32_t rc[4];
    static ss_rsurf view;
    uint64_t dc, bmp, screen;
    int64_t n;
    int w = 0, h = 0, cch = 0;
    uint32_t flags, fg, bk;
    long x, y;
    const char *call = g_argv[8];

    seed_dir = g_argv[1];
    memset(lf, 0, sizeof lf);
    put_i32(lf, (int32_t)atol(g_argv[3]));
    put_i32(lf + 16, (int32_t)atol(g_argv[4]));
    lf[20] = (uint8_t)atoi(g_argv[5]);
    lf[23] = (uint8_t)atoi(g_argv[6]);
    for (size_t k = 0; g_argv[2][k] && k < 31; k++) lf[28 + 2 * k] = (uint8_t)g_argv[2][k];
    n = parse_units(g_argv[7], str, 512);
    dc = make_dc();
    select_font(dc, lf);
    sscanf(g_argv[13], "%d,%d", &w, &h);
    R[1] = 0;
    ss_imp_GetDC();
    screen = R[0];
    R[1] = screen;
    R[2] = (uint64_t)w;
    R[8] = (uint64_t)h;
    ss_imp_CreateCompatibleBitmap();
    bmp = R[0];
    R[1] = 0;
    R[2] = screen;
    ss_imp_ReleaseDC();
    R[1] = dc;
    R[2] = bmp;
    ss_imp_SelectObject();
    if (!ss_gdi_memdc_surface(dc, &view)) abort();
    for (int yy = 0; yy < h; yy++)
        for (int xx = 0; xx < w; xx++) ss_r_put(&view, (uint32_t)xx, (uint32_t)yy, 0x808080u);
    R[1] = dc;
    R[2] = (uint64_t)atoi(g_argv[14]);
    ss_imp_SetBkMode();
    fg = (uint32_t)strtoul(g_argv[15], NULL, 16);
    R[1] = dc;
    R[2] = fg;
    ss_imp_SetTextColor();
    bk = (uint32_t)strtoul(g_argv[16], NULL, 16);
    R[1] = dc;
    R[2] = bk;
    ss_imp_SetBkColor();

    x = atol(g_argv[9]);
    y = atol(g_argv[10]);
    cch = (int)atol(g_argv[9]);
    flags = (uint32_t)strtoul(g_argv[12], NULL, 0);
    if (strcmp(g_argv[11], "-") != 0) {
        sscanf(g_argv[11], "%d,%d,%d,%d", &rc[0], &rc[1], &rc[2], &rc[3]);
    }
    g_stk[0] = 0;
    R[4] = (uint64_t)(uintptr_t)g_stk;
    if (strcmp(call, "text") == 0) {
        g_stk[5] = (uint64_t)n;
        R[1] = dc;
        R[2] = (uint64_t)(int64_t)x;
        R[8] = (uint64_t)(int64_t)y;
        R[9] = (uint64_t)(uintptr_t)str;
        ss_imp_TextOutW();
    } else if (strcmp(call, "eto") == 0 || strcmp(call, "etodx") == 0) {
        g_stk[5] = (uint64_t)(uintptr_t)rc;
        g_stk[6] = (uint64_t)(uintptr_t)str;
        g_stk[7] = (uint64_t)n;
        g_stk[8] = call[3] == 'd' ? (uint64_t)(uintptr_t)str : 0;
        R[1] = dc;
        R[2] = (uint64_t)(int64_t)x;
        R[8] = (uint64_t)(int64_t)y;
        R[9] = flags;
        ss_imp_ExtTextOutW();
    } else if (strcmp(call, "dt") == 0) {
        g_stk[5] = flags;
        R[1] = dc;
        R[2] = (uint64_t)(uintptr_t)str;
        R[8] = (uint64_t)(uint32_t)(int32_t)cch;
        R[9] = (uint64_t)(uintptr_t)rc;
        ss_imp_DrawTextW();
        printf("RET %llu\n", (unsigned long long)R[0]);
    } else if (strcmp(call, "dtex") == 0) {
        ss_imp_DrawTextExW();
    }
    if (!ss_gdi_memdc_surface(dc, &view)) abort();
    for (int yy = 0; yy < h; yy++) {
        printf("ROW %d", yy);
        for (int xx = 0; xx < w; xx++) printf(" %06x", (unsigned)ss_r_get(&view, (uint32_t)xx, (uint32_t)yy));
        printf("\n");
    }
    printf("DONE\n");
}

int main(int argc, char **argv)
{
    g_argv = argv;
    g_expect_stop = 1;
    g_trace = argc > 17 && strcmp(argv[17], "trace") == 0;
    if (setjmp(g_stop_jmp) == 0) {
        if (argc == 9 && strcmp(argv[8], "stream") == 0) {
            streamed_fonts = 1;
            run_case();
            run_case();
            if (font_reads != 6 || font_frees != font_reads || font_buffer) abort();
            puts("STREAM RELEASED");
        } else if (argc > 8) run_draw();
        else run_case();
    } else {
        printf("STOP api=%s why=%s\n", g_stop_api, g_stop_why);
    }
    g_expect_stop = 0;
    return 0;
}
"#;

/* A TrueType face of the seed, read the way the runtime reads it (the test's own parser; the expected values come from these tables). */
struct SeedFont {
    data: Vec<u8>,
    head: usize,
    hhea: usize,
    hmtx: usize,
    os2: usize,
    post: usize,
    cmap4: usize,
}

struct Expect {
    height: i64,
    ascent: i64,
    descent: i64,
    internal: i64,
    external: i64,
    ave: i64,
    max: i64,
    weight: i64,
    pitch: i64,
    fixed: bool,
    cx: i64,
}

fn u16_at(d: &[u8], o: usize) -> i64 {
    i64::from(u16::from_be_bytes([d[o], d[o + 1]]))
}

fn i16_at(d: &[u8], o: usize) -> i64 {
    i64::from(i16::from_be_bytes([d[o], d[o + 1]]))
}

fn u32_at(d: &[u8], o: usize) -> usize {
    u32::from_be_bytes([d[o], d[o + 1], d[o + 2], d[o + 3]]) as usize
}

/// The offset of a table of the font (the first face of a collection).
fn table_offset(d: &[u8], tag: &[u8]) -> usize {
    let base = if d.starts_with(b"ttcf") { u32_at(d, 12) } else { 0 };
    let nt = u16_at(d, base + 4) as usize;
    (0..nt)
        .find_map(|i| {
            let r = base + 12 + 16 * i;
            (&d[r..r + 4] == tag).then(|| u32_at(d, r + 8))
        })
        .unwrap_or_else(|| panic!("no {} table", String::from_utf8_lossy(tag)))
}

/// round(v * ppem / upem), halves away from zero.
fn scale(v: i64, ppem: i64, upem: i64) -> i64 {
    let num = v * ppem;
    let half = upem / 2;
    if num >= 0 {
        (num + half) / upem
    } else {
        -((-num + half) / upem)
    }
}

impl SeedFont {
    fn load(path: &Path) -> SeedFont {
        let data = fs::read(path).expect("read the substitute font of the seed");
        let base = if data.starts_with(b"ttcf") {
            u32_at(&data, 12)
        } else {
            0
        };
        let nt = u16_at(&data, base + 4) as usize;
        let find = |tag: &[u8]| -> usize {
            (0..nt)
                .find_map(|i| {
                    let r = base + 12 + 16 * i;
                    (&data[r..r + 4] == tag).then(|| u32_at(&data, r + 8))
                })
                .unwrap_or_else(|| panic!("no {} table", String::from_utf8_lossy(tag)))
        };
        let (head, hhea, hmtx, os2, post, cmap) = (
            find(b"head"),
            find(b"hhea"),
            find(b"hmtx"),
            find(b"OS/2"),
            find(b"post"),
            find(b"cmap"),
        );
        let nsub = u16_at(&data, cmap + 2) as usize;
        let mut cmap4 = 0;
        for i in 0..nsub {
            let r = cmap + 4 + 8 * i;
            let (pid, eid, off) = (u16_at(&data, r), u16_at(&data, r + 2), cmap + u32_at(&data, r + 4));
            if pid == 3 && eid == 1 {
                cmap4 = off;
                break;
            }
            if pid == 0 && cmap4 == 0 {
                cmap4 = off;
            }
        }
        assert_eq!(u16_at(&data, cmap4), 4, "the Unicode cmap of the seed font is format 4");
        SeedFont {
            data,
            head,
            hhea,
            hmtx,
            os2,
            post,
            cmap4,
        }
    }

    fn upem(&self) -> i64 {
        u16_at(&self.data, self.head + 18)
    }

    fn nhm(&self) -> usize {
        u16_at(&self.data, self.hhea + 34) as usize
    }

    fn glyph(&self, c: u16) -> u16 {
        let d = &self.data;
        let s = self.cmap4;
        let segx2 = u16_at(d, s + 6) as usize;
        let (ends, starts) = (s + 14, s + 14 + segx2 + 2);
        let (deltas, ros) = (starts + segx2, starts + 2 * segx2);
        for i in 0..segx2 / 2 {
            if (u16_at(d, ends + 2 * i) as u16) < c {
                continue;
            }
            let start = u16_at(d, starts + 2 * i) as u16;
            if start > c {
                return 0;
            }
            let delta = u16_at(d, deltas + 2 * i) as u16;
            let ro = u16_at(d, ros + 2 * i) as usize;
            if ro == 0 {
                return c.wrapping_add(delta);
            }
            let g = u16_at(d, ros + 2 * i + ro + 2 * usize::from(c - start)) as u16;
            return if g == 0 { 0 } else { g.wrapping_add(delta) };
        }
        0
    }

    /// The glyf data of glyph g: the offset of its header (and the length of its entry), from the loca table.
    fn glyph_at(&self, g: u16) -> (usize, usize) {
        let d = &self.data;
        let loca = table_offset(d, b"loca");
        let glyf = table_offset(d, b"glyf");
        let long = i16_at(d, self.head + 50) != 0;
        let off = |i: usize| {
            if long {
                u32_at(d, loca + 4 * i)
            } else {
                2 * (u16_at(d, loca + 2 * i) as usize)
            }
        };
        let g = usize::from(g);
        (glyf + off(g), off(g + 1) - off(g))
    }

    fn is_composite(&self, c: u16) -> bool {
        let (at, len) = self.glyph_at(self.glyph(c));
        len > 0 && i16_at(&self.data, at) < 0
    }

    /// The outline box of glyph c at ppem, in pixels from the origin (y up): xMin, yMin, xMax, yMax of the glyf header.
    fn ink_box(&self, c: u16, ppem: i64) -> (f64, f64, f64, f64) {
        let (at, len) = self.glyph_at(self.glyph(c));
        assert!(len > 0, "the glyph has an outline");
        let f = |o: usize| i16_at(&self.data, at + o) as f64 * ppem as f64 / self.upem() as f64;
        (f(2), f(4), f(6), f(8))
    }

    fn advance(&self, g: u16) -> i64 {
        let i = usize::from(g).min(self.nhm() - 1);
        u16_at(&self.data, self.hmtx + 4 * i)
    }

    fn expected(&self, lf_height: i64, text: &[u16]) -> Expect {
        let d = &self.data;
        let upem = self.upem();
        let (win_a, win_d) = (u16_at(d, self.os2 + 74), u16_at(d, self.os2 + 76));
        let ppem = if lf_height < 0 {
            -lf_height
        } else {
            (lf_height * upem + (win_a + win_d) / 2) / (win_a + win_d)
        };
        let sc = |v: i64| scale(v, ppem, upem);
        let ascent = sc(win_a);
        let descent = sc(win_d);
        let height = ascent + descent;
        let lead = i16_at(d, self.hhea + 4) - i16_at(d, self.hhea + 6) + i16_at(d, self.hhea + 8) - (win_a + win_d);
        let fixed = u32_at(d, self.post + 12) != 0;
        let cls = (u16_at(d, self.os2 + 30) >> 8) & 0xFF;
        let family = if fixed {
            0x30
        } else if (1..=7).contains(&cls) {
            0x10
        } else if cls == 8 {
            0x20
        } else {
            0
        };
        Expect {
            height,
            ascent,
            descent,
            internal: (height - ppem).max(0),
            external: if lead > 0 { sc(lead) } else { 0 },
            ave: sc(i16_at(d, self.os2 + 2).max(0)),
            max: sc(u16_at(d, self.hhea + 10)),
            weight: u16_at(d, self.os2 + 4),
            pitch: (if fixed { 0 } else { 1 }) | 4 | family,
            fixed,
            cx: text.iter().map(|&c| sc(self.advance(self.glyph(c)))).sum(),
        }
    }
}

/// The arguments of C_GDI_TEXT_HARNESS's metrics case: the seed, the face, lfHeight, lfWeight, lfItalic, lfCharSet and the text.
fn gdi_text_args(seed: &Path, face: &str, height: i64, weight: i64, italic: u8, text: &[u16]) -> Vec<String> {
    let units: Vec<String> = text.iter().map(|u| format!("{u:x}")).collect();
    vec![
        seed.display().to_string(),
        face.to_string(),
        height.to_string(),
        weight.to_string(),
        italic.to_string(),
        "0".to_string(),
        units.join(","),
    ]
}

/// Runs the harness with the given arguments and SS_MONITOR_DPR (decision 0212) as given, or unset for None.
fn run_harness(bin: &Path, args: &[String], dpr: Option<&str>) -> String {
    run_harness_streams(bin, args, dpr).0
}

/// Runs the harness as run_harness, and returns its stdout and its stderr (the window-API trace goes to stderr).
fn run_harness_streams(bin: &Path, args: &[String], dpr: Option<&str>) -> (String, String) {
    let mut cmd = Command::new(bin);
    cmd.args(args).env_remove("SS_MONITOR_DPR");
    if let Some(v) = dpr {
        cmd.env("SS_MONITOR_DPR", v);
    }
    let run = cmd.output().expect("run compiled GDI text test");
    assert!(
        run.status.success(),
        "GDI text test failed:\nstdout:\n{}\nstderr:\n{}",
        String::from_utf8_lossy(&run.stdout),
        String::from_utf8_lossy(&run.stderr)
    );
    (
        String::from_utf8_lossy(&run.stdout).into_owned(),
        String::from_utf8_lossy(&run.stderr).into_owned(),
    )
}

fn run_gdi_text(bin: &Path, seed: &Path, face: &str, height: i64, weight: i64, italic: u8, text: &[u16]) -> String {
    run_harness(bin, &gdi_text_args(seed, face, height, weight, italic, text), None)
}

fn fields(out: &str, prefix: &str) -> HashMap<String, i64> {
    let line = out
        .lines()
        .find(|l| l.starts_with(prefix))
        .unwrap_or_else(|| panic!("no `{prefix}` line in:\n{out}"));
    line.split_whitespace()
        .skip(1)
        .filter_map(|kv| {
            let (k, v) = kv.split_once('=')?;
            Some((k.to_string(), v.parse().ok()?))
        })
        .collect()
}

/// Compiles C_GDI_TEXT_HARNESS with the runtime's GDI, raster and DC sources. The returned guard removes the files.
fn compile_gdi_text_harness(tag: &str) -> (TempFiles, PathBuf) {
    let runtime_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
    let base = env::temp_dir().join(format!("ss_gdi_text_{}_{tag}", std::process::id()));
    let c_path = base.with_extension("c");
    let bin_path = base.with_extension("bin");
    let cleanup = TempFiles(vec![c_path.clone(), bin_path.clone()]);

    fs::write(&c_path, C_GDI_TEXT_HARNESS).expect("write C GDI text harness");
    let compile = Command::new("cc")
        .args([
            "-std=gnu11",
            "-O2",
            "-Wall",
            "-Wextra",
            "-Werror",
            "-Dfree=gdi_test_free",
        ])
        .arg(format!("-I{}", runtime_dir.display()))
        .arg(&c_path)
        .arg(runtime_dir.join("ss_gdc.c"))
        .arg(runtime_dir.join("ss_gdi.c"))
        .arg(runtime_dir.join("ss_raster.c"))
        .arg("-o")
        .arg(&bin_path)
        .output()
        .expect("invoke cc to compile GDI text test");
    assert!(
        compile.status.success(),
        "cc failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        compile.status,
        String::from_utf8_lossy(&compile.stdout),
        String::from_utf8_lossy(&compile.stderr),
    );
    (cleanup, bin_path)
}

#[test]
fn gdi_text_releases_streamed_font_after_each_call() {
    let seed = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../harness/seeds/os-fonts");
    let (_cleanup, bin) = compile_gdi_text_harness("streamed");
    let mut args = gdi_text_args(&seed, "Arial", -12, 400, 0, &[0x41]);
    args.push("stream".into());
    let out = run_harness(&bin, &args, None);
    assert!(out.contains("STREAM RELEASED"), "{out}");
    assert_eq!(out.lines().filter(|line| line.starts_with("TM ")).count(), 2);
}

#[test]
fn gdi_text_metrics_from_font_seed() {
    let seed = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../harness/seeds/os-fonts");
    let (_cleanup, bin_path) = compile_gdi_text_harness("metrics");

    let ascii: Vec<u16> = "Hello, World! 0123".encode_utf16().collect();
    let check = |face: &str, file: &str, height: i64, weight: i64, text: &[u16]| {
        let font = SeedFont::load(&seed.join(file));
        let out = run_gdi_text(&bin_path, &seed, face, height, weight, 0, text);
        assert!(
            !out.contains("STOP "),
            "{face} {height} {weight}: the call stopped:\n{out}"
        );
        let e = font.expected(height, text);
        let tm = fields(&out, "TM ");
        assert_eq!(tm["height"], e.height, "{face} {height} {weight}: tmHeight");
        assert_eq!(tm["ascent"], e.ascent, "{face} {height} {weight}: tmAscent");
        assert_eq!(tm["descent"], e.descent, "{face} {height} {weight}: tmDescent");
        assert_eq!(
            tm["internal"], e.internal,
            "{face} {height} {weight}: tmInternalLeading"
        );
        assert_eq!(
            tm["external"], e.external,
            "{face} {height} {weight}: tmExternalLeading"
        );
        assert_eq!(tm["ave"], e.ave, "{face} {height} {weight}: tmAveCharWidth");
        assert_eq!(tm["max"], e.max, "{face} {height} {weight}: tmMaxCharWidth");
        assert_eq!(tm["weight"], e.weight, "{face} {height} {weight}: tmWeight");
        assert_eq!(tm["pitch"], e.pitch, "{face} {height} {weight}: tmPitchAndFamily");
        assert_eq!(tm["italic"], 0, "{face} {height} {weight}: tmItalic");
        let ext = fields(&out, "EXT ");
        assert_eq!(ext["cx"], e.cx, "{face} {height} {weight}: GetTextExtentPoint32W cx");
        assert_eq!(
            ext["cy"], e.height,
            "{face} {height} {weight}: GetTextExtentPoint32W cy"
        );
        assert_eq!(
            fields(&out, "EXTW "),
            ext,
            "{face} {height} {weight}: GetTextExtentPointW answers as GetTextExtentPoint32W"
        );
        e.fixed
    };

    for height in [-16, -27, 20] {
        check("Arial", "LiberationSans-Regular.ttf", height, 0, &ascii);
    }
    for height in [-16, -27, 20] {
        check("Arial", "LiberationSans-Bold.ttf", height, 700, &ascii);
    }
    assert!(
        check(
            "Lucida Console",
            "DejaVuSansMono.ttf",
            -20,
            0,
            &"Monospace iIlL".encode_utf16().collect::<Vec<u16>>()
        ),
        "DejaVu Sans Mono has equal advances"
    );
    check(
        "Tahoma",
        "DejaVuSans.ttf",
        -13,
        0,
        &"Tahoma 0123".encode_utf16().collect::<Vec<u16>>(),
    );
    check(
        "Tahoma",
        "DejaVuSans-Bold.ttf",
        -13,
        700,
        &"Tahoma 0123".encode_utf16().collect::<Vec<u16>>(),
    );
    check(
        "MS Gothic",
        "NotoSansCJKjp-subset-msgothic.ttc",
        -18,
        0,
        &"Aあ日".encode_utf16().collect::<Vec<u16>>(),
    );

    // Decision 0236 (PROVISIONAL): the default font of a DC, the stock SYSTEM_FONT and the screen DC's font measure as the created Arial -12 of
    // weight 400, the height and weight of the system LOGFONTW (lfHeight -12, lfWeight 400, Segoe UI answered by the Arial substitute).
    let arial = run_gdi_text(&bin_path, &seed, "Arial", -12, 0, 0, &ascii);
    assert!(!arial.contains("STOP "), "Arial -12 stopped:\n{arial}");
    let e = SeedFont::load(&seed.join("LiberationSans-Regular.ttf")).expected(-12, &ascii);
    assert_eq!(fields(&arial, "TM ")["height"], e.height, "Arial -12: tmHeight");
    for face in ["(default)", "(stock 13)", "(screen)"] {
        let out = run_gdi_text(&bin_path, &seed, face, -12, 0, 0, &ascii);
        assert!(!out.contains("STOP "), "{face}: the call stopped:\n{out}");
        assert_eq!(fields(&out, "TM "), fields(&arial, "TM "), "{face}: GetTextMetricsW");
        assert_eq!(
            fields(&out, "EXT "),
            fields(&arial, "EXT "),
            "{face}: GetTextExtentPoint32W"
        );
        assert_eq!(
            fields(&out, "EXTW "),
            fields(&arial, "EXTW "),
            "{face}: GetTextExtentPointW"
        );
    }

    let stops = [
        ("Segoe UI", 0, 0, "Hi", "GetTextMetricsW", "not on the table"),
        ("Lucida Console", 700, 0, "Hi", "GetTextMetricsW", "bold"),
        ("Arial", 0, 1, "Hi", "GetTextMetricsW", "lfItalic"),
        ("Arial", 0, 0, "\u{4e00}", "GetTextExtentPoint32W", "U+4E00"),
    ];
    for (face, weight, italic, text, api, why) in stops {
        let text: Vec<u16> = text.encode_utf16().collect();
        let out = run_gdi_text(&bin_path, &seed, face, -16, weight, italic, &text);
        let stop = out
            .lines()
            .find(|l| l.starts_with("STOP "))
            .unwrap_or_else(|| panic!("{face}: no stop:\n{out}"));
        assert!(stop.contains(&format!("api={api} ")), "{face}: {stop}");
        assert!(stop.contains(why), "{face}: {stop}");
    }
}

const SENT: [u8; 3] = [0x80, 0x80, 0x80];
const WHITE: [u8; 3] = [0xFF, 0xFF, 0xFF];

/// A drawing call of C_GDI_TEXT_HARNESS: call, the point x and y (x is cchText for dt), the rectangle or -, the options or the format, the bitmap "W,H", the background mode,
/// the text colour and the background colour (COLORREF, hex).
fn draw_args(
    call: &str,
    at: (i64, i64),
    rect: &str,
    flags: u32,
    bitmap: (usize, usize),
    mode: u8,
    colors: (u32, u32),
) -> Vec<String> {
    vec![
        call.to_string(),
        at.0.to_string(),
        at.1.to_string(),
        rect.to_string(),
        flags.to_string(),
        format!("{},{}", bitmap.0, bitmap.1),
        mode.to_string(),
        format!("{:x}", colors.0),
        format!("{:x}", colors.1),
    ]
}

fn run_gdi_draw(
    bin: &Path,
    seed: &Path,
    face: &str,
    height: i64,
    weight: i64,
    text: &[u16],
    draw: &[String],
) -> String {
    let mut args = gdi_text_args(seed, face, height, weight, 0, text);
    args.extend(draw.iter().cloned());
    run_harness(bin, &args, None)
}

/// A TextOutW drawing call of Arial -16 with the window-API trace on or off (argv[17]): the stdout and the stderr.
fn run_gdi_draw_streams(bin: &Path, seed: &Path, text: &[u16], draw: &[String], trace: bool) -> (String, String) {
    let mut args = gdi_text_args(seed, "Arial", -16, 0, 0, text);
    args.extend(draw.iter().cloned());
    if trace {
        args.push("trace".to_string());
    }
    run_harness_streams(bin, &args, None)
}

/// The pixels of the bitmap of a drawing call, as [R, G, B] (the ROW lines hold COLORREF values 0x00BBGGRR).
struct Bitmap {
    w: usize,
    px: Vec<[u8; 3]>,
}

impl Bitmap {
    fn parse(out: &str, w: usize, h: usize) -> Bitmap {
        assert!(out.contains("DONE"), "the drawing call did not finish:\n{out}");
        let px: Vec<[u8; 3]> = out
            .lines()
            .filter(|l| l.starts_with("ROW "))
            .flat_map(|l| {
                l.split_whitespace()
                    .skip(2)
                    .map(|t| u32::from_str_radix(t, 16).expect("hex pixel"))
                    .collect::<Vec<u32>>()
            })
            .map(|v| [(v & 0xFF) as u8, ((v >> 8) & 0xFF) as u8, ((v >> 16) & 0xFF) as u8])
            .collect();
        assert_eq!(px.len(), w * h, "the bitmap rows:\n{out}");
        Bitmap { w, px }
    }

    fn at(&self, x: usize, y: usize) -> [u8; 3] {
        self.px[y * self.w + x]
    }

    /// The bounds of the pixels that are none of `bgs` (the background colours and the sentinel): left, top, right and bottom (right and bottom exclusive).
    fn ink(&self, bgs: &[[u8; 3]]) -> Option<(usize, usize, usize, usize)> {
        let h = self.px.len() / self.w;
        let hits: Vec<(usize, usize)> = (0..h)
            .flat_map(|y| (0..self.w).map(move |x| (x, y)))
            .filter(|&(x, y)| !bgs.contains(&self.at(x, y)))
            .collect();
        let l = hits.iter().map(|p| p.0).min()?;
        let r = hits.iter().map(|p| p.0).max()? + 1;
        let t = hits.iter().map(|p| p.1).min()?;
        let b = hits.iter().map(|p| p.1).max()? + 1;
        Some((l, t, r, b))
    }
}

/// The ink bounds of the bitmap lie within one pixel of the expected box (the substitute's outline, unhinted; the pixels at the edge are partly covered).
fn assert_ink_box(bm: &Bitmap, bgs: &[[u8; 3]], expect: (f64, f64, f64, f64), what: &str) {
    let (l, t, r, b) = bm.ink(bgs).unwrap_or_else(|| panic!("{what}: nothing was drawn"));
    let got = [l as f64, t as f64, r as f64, b as f64];
    let want = [expect.0.floor(), expect.1.floor(), expect.2.ceil(), expect.3.ceil()];
    for k in 0..4 {
        assert!(
            (got[k] - want[k]).abs() <= 1.0,
            "{what}: ink bounds {got:?} against the outline box {expect:?}"
        );
    }
}

/// The harness of one test (its own file names: the tests of this file run in parallel).
fn compile_and_gdi_text_seed(tag: &str) -> (TempFiles, PathBuf, PathBuf) {
    let seed = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../harness/seeds/os-fonts");
    let (cleanup, bin) = compile_gdi_text_harness(tag);
    (cleanup, bin, seed)
}

#[test]
fn gdi_text_textout_covers_the_glyph_box_in_the_cell() {
    let (_cleanup, bin, seed) = compile_and_gdi_text_seed("textout");
    let font = SeedFont::load(&seed.join("LiberationSans-Regular.ttf"));
    let text: Vec<u16> = "I".encode_utf16().collect();
    let draw = draw_args("text", (10, 5), "-", 0, (60, 30), 2, (0x000000, 0xFFFFFF));
    let out = run_gdi_draw(&bin, &seed, "Arial", -16, 0, &text, &draw);
    assert!(!out.contains("STOP "), "TextOutW stopped:\n{out}");
    let bm = Bitmap::parse(&out, 60, 30);
    let e = font.expected(-16, &text);
    let (x0, y0, x1, y1) = font.ink_box(0x49, 16);
    let base = 5.0 + e.ascent as f64;
    assert_ink_box(
        &bm,
        &[WHITE, SENT],
        (10.0 + x0, base - y1, 10.0 + x1, base - y0),
        "I at 16 px",
    );
    let partial = bm
        .px
        .iter()
        .filter(|p| p[0] == p[1] && p[1] == p[2] && p[0] > 8 && p[0] < 247 && **p != SENT)
        .count();
    assert!(
        partial > 0,
        "the edges of the glyph are anti-aliased (partly covered pixels)"
    );
    assert_eq!(bm.at(0, 0), SENT, "OPAQUE fills the text cell only");
    assert_eq!(bm.at(10 + e.cx as usize, 5), SENT, "nothing is drawn right of the cell");
    assert_eq!(
        bm.at(10 + e.cx as usize - 1, 5 + e.height as usize - 1),
        WHITE,
        "the cell is filled with the background colour"
    );
}

#[test]
fn gdi_text_textout_bold_draws_the_bold_face() {
    let (_cleanup, bin, seed) = compile_and_gdi_text_seed("bold");
    let font = SeedFont::load(&seed.join("LiberationSans-Bold.ttf"));
    let text: Vec<u16> = "I".encode_utf16().collect();
    let draw = draw_args("text", (10, 5), "-", 0, (90, 90), 2, (0x000000, 0xFFFFFF));
    let out = run_gdi_draw(&bin, &seed, "Arial", -64, 700, &text, &draw);
    assert!(!out.contains("STOP "), "TextOutW of bold Arial stopped:\n{out}");
    let bm = Bitmap::parse(&out, 90, 90);
    let e = font.expected(-64, &text);
    assert_eq!(e.weight, 700, "the bold face has usWeightClass 700");
    let (x0, y0, x1, y1) = font.ink_box(0x49, 64);
    let base = 5.0 + e.ascent as f64;
    assert_ink_box(
        &bm,
        &[WHITE, SENT],
        (10.0 + x0, base - y1, 10.0 + x1, base - y0),
        "I in bold at 64 px",
    );
}

/// The window-API trace (#2735): a TextOutW call writes one window-api: line with the API, the hdc, the logical point, the count and the UTF-16 units. The trace
/// changes no drawing (the same stdout with it off), and with it off nothing is written.
#[test]
fn gdi_text_textout_window_api_trace_names_the_call_and_its_units() {
    let (_cleanup, bin, seed) = compile_and_gdi_text_seed("trace");
    let text: Vec<u16> = "Hi!".encode_utf16().collect();
    let draw = draw_args("text", (10, 5), "-", 0, (60, 30), 2, (0x000000, 0xFFFFFF));
    let (off_out, off_err) = run_gdi_draw_streams(&bin, &seed, &text, &draw, false);
    let (on_out, on_err) = run_gdi_draw_streams(&bin, &seed, &text, &draw, true);
    assert!(
        !on_out.contains("STOP "),
        "TextOutW stopped with the trace on:\n{on_out}"
    );
    assert_eq!(on_out, off_out, "the trace changes no drawing");
    assert!(
        !off_err.contains("window-api:"),
        "the trace is off, so nothing is written:\n{off_err}"
    );
    let lines: Vec<&str> = on_err.lines().filter(|l| l.contains("TextOutW")).collect();
    assert_eq!(lines.len(), 1, "one TextOutW call gives one line:\n{on_err}");
    assert!(lines[0].starts_with("window-api: TextOutW hdc=0x"), "{}", lines[0]);
    assert!(lines[0].ends_with(" x=10 y=5 c=3 units=0048 0069 0021"), "{}", lines[0]);
}

/// The window-API trace shows the first 256 UTF-16 units of a longer string, and marks the line as cut.
#[test]
fn gdi_text_window_api_trace_cuts_the_units_at_256() {
    let (_cleanup, bin, seed) = compile_and_gdi_text_seed("trace_cut");
    let text: Vec<u16> = vec![0x49; 300];
    let draw = draw_args("text", (0, 5), "-", 0, (2000, 20), 2, (0x000000, 0xFFFFFF));
    let (out, err) = run_gdi_draw_streams(&bin, &seed, &text, &draw, true);
    assert!(!out.contains("STOP "), "TextOutW stopped:\n{out}");
    let lines: Vec<&str> = err.lines().filter(|l| l.contains("TextOutW")).collect();
    assert_eq!(lines.len(), 1, "one TextOutW call gives one line:\n{err}");
    assert!(lines[0].contains(" c=300 units="), "{}", lines[0]);
    let units = lines[0].split_once("units=").expect("the units field").1;
    let shown: Vec<&str> = units
        .split_whitespace()
        .take_while(|t| t.len() == 4 && t.bytes().all(|b| b.is_ascii_hexdigit()))
        .collect();
    assert_eq!(shown.len(), 256, "{}", lines[0]);
    assert!(shown.iter().all(|t| *t == "0049"), "{}", lines[0]);
    assert!(lines[0].ends_with("truncated (256 of 300 units)"), "{}", lines[0]);
}

#[test]
fn gdi_text_colour_and_transparent_background() {
    let (_cleanup, bin, seed) = compile_and_gdi_text_seed("colour");
    let font = SeedFont::load(&seed.join("LiberationSans-Regular.ttf"));
    let text: Vec<u16> = "I".encode_utf16().collect();
    let green = 0x00FF00u32;
    let red = 0x0000FFu32;
    let draw = draw_args("text", (10, 5), "-", 0, (60, 60), 1, (red, green));
    let out = run_gdi_draw(&bin, &seed, "Arial", -40, 0, &text, &draw);
    assert!(!out.contains("STOP "), "TextOutW stopped:\n{out}");
    let bm = Bitmap::parse(&out, 60, 60);
    let e = font.expected(-40, &text);
    let (x0, y0, x1, y1) = font.ink_box(0x49, 40);
    let base = 5.0 + e.ascent as f64;
    assert_ink_box(&bm, &[SENT], (10.0 + x0, base - y1, 10.0 + x1, base - y0), "I at 40 px");
    assert!(
        !bm.px.contains(&[0, 255, 0]),
        "TRANSPARENT does not paint the background colour"
    );
    assert!(
        bm.px.contains(&[255, 0, 0]),
        "a fully covered pixel is the text colour exactly (red)"
    );
    for p in bm.px.iter().filter(|p| **p != SENT) {
        assert!(
            p[0] >= 128 && p[1] == p[2] && p[1] <= 128,
            "a partly covered pixel mixes red into the sentinel: {p:?}"
        );
    }
}

#[test]
fn gdi_text_eto_opaque_fills_the_rectangle_and_eto_clipped_clips() {
    let (_cleanup, bin, seed) = compile_and_gdi_text_seed("eto");
    let text: Vec<u16> = "II".encode_utf16().collect();
    let green = 0x00FF00u32;
    let draw = draw_args("eto", (10, 5), "5,2,12,20", 0x2 | 0x4, (60, 30), 1, (0x000000, green));
    let out = run_gdi_draw(&bin, &seed, "Arial", -16, 0, &text, &draw);
    assert!(!out.contains("STOP "), "ExtTextOutW stopped:\n{out}");
    let bm = Bitmap::parse(&out, 60, 30);
    for y in 0..30 {
        for x in 0..60 {
            let inside = (5..12).contains(&x) && (2..20).contains(&y);
            if inside {
                assert_ne!(bm.at(x, y), SENT, "ETO_OPAQUE fills ({x},{y}) inside lprect");
            } else {
                assert_eq!(bm.at(x, y), SENT, "ETO_CLIPPED keeps ({x},{y}) outside lprect");
            }
        }
    }
    assert_eq!(
        bm.at(5, 2),
        [0, 255, 0],
        "the rectangle is the background colour where there is no ink"
    );
}

#[test]
fn gdi_text_drawtext_single_line_alignment() {
    let (_cleanup, bin, seed) = compile_and_gdi_text_seed("dt");
    let font = SeedFont::load(&seed.join("LiberationSans-Regular.ttf"));
    let text: Vec<u16> = "I".encode_utf16().collect();
    let draw = draw_args(
        "dt",
        (-1, 0),
        "0,0,60,30",
        0x1 | 0x8 | 0x20,
        (60, 30),
        2,
        (0x000000, 0xFFFFFF),
    );
    let out = run_gdi_draw(&bin, &seed, "Arial", -16, 0, &text, &draw);
    assert!(!out.contains("STOP "), "DrawTextW stopped:\n{out}");
    let e = font.expected(-16, &text);
    let cy = e.height;
    let ret = out
        .lines()
        .find_map(|l| l.strip_prefix("RET "))
        .expect("the return value")
        .parse::<i64>()
        .unwrap();
    assert_eq!(ret, cy, "DrawTextW returns the height of the text");
    let x0 = (60 - e.cx) / 2;
    let y0 = 30 - cy;
    let bm = Bitmap::parse(&out, 60, 30);
    let (fx0, fy0, fx1, fy1) = font.ink_box(0x49, 16);
    let base = y0 as f64 + e.ascent as f64;
    assert_ink_box(
        &bm,
        &[WHITE, SENT],
        (x0 as f64 + fx0, base - fy1, x0 as f64 + fx1, base - fy0),
        "DT_CENTER | DT_BOTTOM",
    );
}

#[test]
fn gdi_text_composite_glyph_and_collection_face() {
    let (_cleanup, bin, seed) = compile_and_gdi_text_seed("composite");
    let font = SeedFont::load(&seed.join("LiberationSans-Regular.ttf"));
    assert!(
        font.is_composite(0xE9),
        "U+00E9 is a composite glyph in the substitute (the component path is drawn)"
    );
    let text: Vec<u16> = "\u{e9}".encode_utf16().collect();
    let out = run_gdi_draw(
        &bin,
        &seed,
        "Arial",
        -40,
        0,
        &text,
        &draw_args("text", (10, 5), "-", 0, (60, 60), 2, (0x000000, 0xFFFFFF)),
    );
    assert!(!out.contains("STOP "), "composite glyph stopped:\n{out}");
    assert!(
        Bitmap::parse(&out, 60, 60).ink(&[WHITE, SENT]).is_some(),
        "the composite glyph is drawn"
    );
    let kana: Vec<u16> = "\u{3042}".encode_utf16().collect();
    let out = run_gdi_draw(
        &bin,
        &seed,
        "MS Gothic",
        -18,
        0,
        &kana,
        &draw_args("text", (2, 2), "-", 0, (30, 30), 2, (0x000000, 0xFFFFFF)),
    );
    assert!(!out.contains("STOP "), "a glyph of the collection stopped:\n{out}");
    assert!(
        Bitmap::parse(&out, 30, 30).ink(&[WHITE, SENT]).is_some(),
        "the kana glyph of the collection is drawn"
    );
}

#[test]
fn gdi_text_system_font_draws_as_arial_12() {
    let (_cleanup, bin, seed) = compile_and_gdi_text_seed("system");
    let text: Vec<u16> = "AaIi".encode_utf16().collect();
    let draws = [
        draw_args("text", (2, 2), "-", 0, (60, 24), 2, (0x000000, 0xFFFFFF)),
        draw_args(
            "dt",
            (-1, 0),
            "0,0,60,24",
            0x1 | 0x20,
            (60, 24),
            2,
            (0x000000, 0xFFFFFF),
        ),
        draw_args("eto", (2, 2), "0,0,60,24", 0x2, (60, 24), 2, (0x000000, 0xFFFFFF)),
    ];
    for draw in &draws {
        let arial = run_gdi_draw(&bin, &seed, "Arial", -12, 0, &text, draw);
        assert!(!arial.contains("STOP "), "Arial -12 stopped:\n{arial}");
        assert!(
            Bitmap::parse(&arial, 60, 24).ink(&[WHITE, SENT]).is_some(),
            "Arial -12 draws the text"
        );
        for face in ["(default)", "(stock 13)"] {
            let out = run_gdi_draw(&bin, &seed, face, -12, 0, &text, draw);
            assert!(!out.contains("STOP "), "{face} {}: stopped:\n{out}", draw[0]);
            assert_eq!(
                out, arial,
                "{face} {}: the pixels and the return value are those of Arial -12",
                draw[0]
            );
        }
    }
}

#[test]
fn gdi_text_system_font_is_96_dpi_at_every_page_ratio() {
    let (_cleanup, bin, seed) = compile_and_gdi_text_seed("dpr");
    let text: Vec<u16> = "AaIi".encode_utf16().collect();
    let args = gdi_text_args(&seed, "(stock 13)", -12, 0, 0, &text);
    let arial = run_gdi_text(&bin, &seed, "Arial", -12, 0, 0, &text);
    let obj = |out: &str| {
        out.lines()
            .find(|l| l.starts_with("OBJ "))
            .unwrap_or_else(|| panic!("no OBJ line in:\n{out}"))
            .to_string()
    };
    for dpr in [None, Some("15000"), Some("20000")] {
        let tag = dpr.unwrap_or("default");
        let out = run_harness(&bin, &args, dpr);
        assert!(!out.contains("STOP "), "(stock 13) at {tag}: stopped:\n{out}");
        assert_eq!(
            fields(&out, "TM "),
            fields(&arial, "TM "),
            "(stock 13) at {tag}: GetTextMetricsW"
        );
        assert_eq!(
            fields(&out, "EXT "),
            fields(&arial, "EXT "),
            "(stock 13) at {tag}: GetTextExtentPoint32W"
        );
        assert_eq!(
            obj(&out),
            "OBJ ret=92 height=-12 weight=400 face=Segoe UI",
            "(stock 13) at {tag}: GetObjectW keeps the 96 DPI system LOGFONTW it always answered"
        );
    }
    let created = gdi_text_args(&seed, "Arial", -16, 0, 0, &text);
    let out = run_harness(&bin, &created, Some("15000"));
    assert_eq!(
        obj(&out),
        "OBJ ret=92 height=-16 weight=0 face=Arial",
        "a created font answers its own LOGFONTW at any page ratio"
    );
}

/// A case that must stop by name: the API the call is, the height and weight of the face, the text, the drawing call's arguments, the API the stop names and the reason.
type StopCase<'a> = (&'a str, i64, i64, Vec<u16>, Vec<String>, &'a str, &'a str);

/// Issue #3046: the ExtTextOutW options and lpDx, and the DrawTextW flags and '&' that are not modelled are not drawn and are not a stop: the call returns
/// its failure value and the run goes on. C_GDI_TEXT_HARNESS prints the return value of DrawTextW only (RET), and its ss_warn_once and ss_set_last_error are no-ops.
#[test]
fn gdi_text_unmodelled_flags_return_their_failure_value() {
    let (_cleanup, bin, seed) = compile_and_gdi_text_seed("unmodelled");
    let ab: Vec<u16> = "AB".encode_utf16().collect();
    let amp: Vec<u16> = "A&B".encode_utf16().collect();
    let cases: Vec<(&str, Vec<u16>, Vec<String>)> = vec![
        (
            "ExtTextOutW lpDx",
            ab.clone(),
            draw_args("etodx", (2, 2), "-", 0, (30, 30), 2, (0, 0xFFFFFF)),
        ),
        (
            "ExtTextOutW options",
            ab.clone(),
            draw_args("eto", (2, 2), "0,0,30,30", 0x10, (30, 30), 2, (0, 0xFFFFFF)),
        ),
        (
            "DrawTextW DT_SINGLELINE",
            ab.clone(),
            draw_args("dt", (-1, 0), "0,0,30,30", 0x0, (30, 30), 2, (0, 0xFFFFFF)),
        ),
        (
            "DrawTextW format",
            ab.clone(),
            draw_args("dt", (-1, 0), "0,0,30,30", 0x20 | 0x400, (30, 30), 2, (0, 0xFFFFFF)),
        ),
        (
            "DrawTextW '&'",
            amp,
            draw_args("dt", (-1, 0), "0,0,30,30", 0x20, (30, 30), 2, (0, 0xFFFFFF)),
        ),
    ];
    for (what, text, draw) in cases {
        let out = run_gdi_draw(&bin, &seed, "Arial", -16, 0, &text, &draw);
        assert!(!out.contains("STOP "), "{what}: the call stopped:\n{out}");
        assert!(out.contains("DONE"), "{what}: the call did not finish:\n{out}");
        if what.starts_with("DrawTextW") {
            assert!(
                out.lines().any(|l| l == "RET 0"),
                "{what}: the failure value is not 0:\n{out}"
            );
        }
    }
}

#[test]
fn gdi_text_draw_stops_by_name() {
    let (_cleanup, bin, seed) = compile_and_gdi_text_seed("stops");
    let ab: Vec<u16> = "AB".encode_utf16().collect();
    let cjk: Vec<u16> = "\u{4e00}".encode_utf16().collect();
    let cases: Vec<StopCase> = vec![
        (
            "TextOutW",
            -16,
            0,
            cjk,
            draw_args("text", (2, 2), "-", 0, (30, 30), 2, (0, 0xFFFFFF)),
            "TextOutW",
            "U+4E00",
        ),
        (
            "DrawTextExW",
            -16,
            0,
            ab.clone(),
            draw_args("dtex", (0, 0), "-", 0, (30, 30), 2, (0, 0xFFFFFF)),
            "DrawTextExW",
            "decision 0111",
        ),
    ];
    for (_, height, weight, text, draw, api, why) in cases {
        let out = run_gdi_draw(&bin, &seed, "Arial", height, weight, &text, &draw);
        let stop = out
            .lines()
            .find(|l| l.starts_with("STOP "))
            .unwrap_or_else(|| panic!("{api}: no stop:\n{out}"));
        assert!(stop.contains(&format!("api={api} ")), "{api}: {stop}");
        assert!(stop.contains(why), "{api}: {stop}");
    }
    let out = run_gdi_draw(
        &bin,
        &seed,
        "Lucida Console",
        -16,
        700,
        &ab,
        &draw_args("text", (2, 2), "-", 0, (30, 30), 2, (0, 0xFFFFFF)),
    );
    let stop = out
        .lines()
        .find(|l| l.starts_with("STOP "))
        .unwrap_or_else(|| panic!("TextOutW bold: no stop:\n{out}"));
    assert!(stop.contains("api=TextOutW "), "{stop}");
    assert!(stop.contains("bold"), "{stop}");
}

#[test]
fn ilvideo_weak_link_without_ss_thread() {
    let runtime_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
    let pid = std::process::id();
    let base = env::temp_dir().join(format!("ss_ilvideo_weak_{pid}"));
    let c_path = base.with_extension("c");
    let bin_path = base.with_extension("bin");
    let _cleanup = TempFiles(vec![c_path.clone(), bin_path.clone()]);

    fs::write(&c_path, C_ILVIDEO_WEAK_HARNESS).expect("write C ilvideo weak harness");

    let compile = Command::new("cc")
        .args(["-std=gnu11", "-O2", "-Wall", "-Wextra", "-Werror"])
        .arg(format!("-I{}", runtime_dir.display()))
        .arg(&c_path)
        .arg(runtime_dir.join("ss_load.c"))
        .arg(runtime_dir.join("ss_modules.c"))
        .arg("-o")
        .arg(&bin_path)
        .output()
        .expect("invoke cc to compile ilvideo weak test");

    assert!(
        compile.status.success(),
        "cc failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        compile.status,
        String::from_utf8_lossy(&compile.stdout),
        String::from_utf8_lossy(&compile.stderr),
    );

    let run = Command::new(&bin_path)
        .output()
        .expect("run compiled ilvideo weak test");

    assert!(
        run.status.success(),
        "ilvideo weak test failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        run.status,
        String::from_utf8_lossy(&run.stdout),
        String::from_utf8_lossy(&run.stderr),
    );
}

#[test]
fn ilvideo_load_defers_cooperative_slice() {
    let runtime_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
    let pid = std::process::id();
    let base = env::temp_dir().join(format!("ss_ilvideo_thread_{pid}"));
    let c_path = base.with_extension("c");
    let bin_path = base.with_extension("bin");
    let _cleanup = TempFiles(vec![c_path.clone(), bin_path.clone()]);

    fs::write(&c_path, C_ILVIDEO_THREAD_HARNESS).expect("write C ilvideo thread harness");

    let compile = Command::new("cc")
        .args(["-std=gnu11", "-O2", "-Wall", "-Wextra", "-Werror", "-Wno-clobbered"])
        .arg(format!("-I{}", runtime_dir.display()))
        .arg(&c_path)
        .arg(runtime_dir.join("ss_thread.c"))
        .arg(runtime_dir.join("ss_load.c"))
        .arg(runtime_dir.join("ss_modules.c"))
        .args([
            "-Wl,--wrap=pthread_mutex_lock",
            "-Wl,--wrap=pthread_mutex_unlock",
            "-lpthread",
            "-lm",
        ])
        .arg("-o")
        .arg(&bin_path)
        .output()
        .expect("invoke cc to compile ilvideo thread test");

    assert!(
        compile.status.success(),
        "cc failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        compile.status,
        String::from_utf8_lossy(&compile.stdout),
        String::from_utf8_lossy(&compile.stderr),
    );

    let run = Command::new(&bin_path)
        .output()
        .expect("run compiled ilvideo thread test");

    assert!(
        run.status.success(),
        "ilvideo thread test failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        run.status,
        String::from_utf8_lossy(&run.stdout),
        String::from_utf8_lossy(&run.stderr),
    );
}

const C_INPUT_UNDO_REDO_HARNESS: &str = r#"
#include <inttypes.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_imports.h"
#include "ss_sys.h"
#include "ss_gdc.h"
#include "ss_screen.h"
#include "ss_thread.h"
#include "ss_win.h"
#include "ss_cursor.h"
#include "ss_input.h"
#include "ss_sysmetrics.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

uint64_t R[16];

#define WIN_H 0x1000u

void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "UNEXPECTED ss_stop(%s): %s\n", api ? api : "", why ? why : "");
    abort();
}

void ss_set_last_error(uint32_t code) { (void)code; }

void ss_warn(const char *api, uint64_t value)
{
    (void)api;
    (void)value;
}

uint64_t ss_sys_clock_ticks(void) { return 0; }
unsigned ss_thread_current(void) { return 0; }
int ss_thread_in_message_wait(unsigned idx) { (void)idx; return 0; }
void ss_thread_log_locks(const char *what) { (void)what; }
void ss_thread_wake_check(void) { }

static ss_tqueue g_q;
ss_tqueue *ss_thread_queue(unsigned idx, int create)
{
    (void)idx;
    (void)create;
    return &g_q;
}

static struct { uint64_t hwnd; uint32_t msg; uint64_t wp, lp; } g_posted[32];
static unsigned g_nposted;

int ss_thread_post(unsigned idx, uint64_t hwnd, uint32_t msg, uint64_t wp, uint64_t lp)
{
    (void)idx;
    if (g_nposted < 32) {
        g_posted[g_nposted].hwnd = hwnd;
        g_posted[g_nposted].msg = msg;
        g_posted[g_nposted].wp = wp;
        g_posted[g_nposted].lp = lp;
    }
    g_nposted++;
    return 1;
}

void ss_win_pointer_get(int32_t *x, int32_t *y) { *x = 0; *y = 0; }
void ss_win_pointer_set(int32_t x, int32_t y) { (void)x; (void)y; }
void ss_win_pointer_reclamp(void) { }
void ss_win_host_pointer_set(int32_t x, int32_t y) { (void)x; (void)y; }
uint32_t ss_win_detached_group(uint64_t hwnd, int *hosted) { (void)hwnd; *hosted = 0; return 0; }
int ss_win_detached_view(uint64_t hwnd, int32_t *x, int32_t *y, unsigned *thread) { (void)hwnd; (void)x; (void)y; (void)thread; return 0; }
int ss_win_detached_host(uint64_t hwnd, int hosted) { (void)hwnd; (void)hosted; return 0; }
void ss_win_detached_resize(uint64_t hwnd, int32_t w, int32_t h) { (void)hwnd; (void)w; (void)h; }

int ss_win_input_view(uint64_t hwnd, ss_win_iview *v)
{
    if (hwnd != WIN_H) return 0;
    memset(v, 0, sizeof *v);
    v->live = 1;
    v->enabled = 1;
    v->visible = 1;
    v->lid = 7;
    v->root = WIN_H;
    return 1;
}

static int g_no_focus;
uint64_t ss_win_input_key_target(unsigned *thread) { *thread = 0; return g_no_focus ? 0 : WIN_H; }
enum ss_f12_scope ss_win_input_f12_scope(uint64_t target, uint64_t *main, unsigned *shown) { (void)target; (void)main; (void)shown; return SS_F12_OTHER; }
uint64_t ss_win_input_capture_any(unsigned *thread) { (void)thread; return 0; }
uint64_t ss_win_input_hit(int32_t x, int32_t y) { (void)x; (void)y; return 0; }
unsigned ss_win_input_hit_list(int32_t x, int32_t y, uint64_t *out, unsigned max) { (void)x; (void)y; (void)out; (void)max; return 0; }
unsigned ss_win_input_hit_group(uint64_t root, int32_t x, int32_t y, uint64_t *out, unsigned max) { (void)root; (void)x; (void)y; (void)out; (void)max; return 0; }
uint64_t ss_win_input_active(void) { return 0; }
unsigned ss_win_input_toplevels(uint64_t *handles, unsigned max) { (void)handles; (void)max; return 0; }
void ss_win_input_note(const char *what, uint32_t target_lid) { (void)what; (void)target_lid; }
uint64_t ss_win_input_send(const char *api, uint64_t hwnd, uint32_t msg, uint64_t wp, uint64_t lp) { (void)api; (void)hwnd; (void)msg; (void)wp; (void)lp; return 0; }
void ss_win_input_showwindow(const char *api, uint64_t hwnd, int cmd) { (void)api; (void)hwnd; (void)cmd; }
void ss_win_input_activate(const char *api, uint64_t hwnd, uint64_t how) { (void)api; (void)hwnd; (void)how; }
unsigned ss_win_input_remaximize(int32_t dw, int32_t dh) { (void)dw; (void)dh; return 0; }
int ss_win_input_call_hooks(int id, unsigned thread, int ncode, uint64_t wp, uint64_t lp, const void *blob, unsigned len, uint64_t *result)
{
    (void)id; (void)thread; (void)ncode; (void)wp; (void)lp; (void)blob; (void)len; (void)result;
    return 0;
}
void ss_win_trace_wndproc(const char *phase, const char *api, uint64_t h, uint32_t msg, uint64_t wp, uint64_t lp, uint64_t result, int has_result)
{
    (void)phase; (void)api; (void)h; (void)msg; (void)wp; (void)lp; (void)result; (void)has_result;
}
int ss_win_api_trace_on(void) { return 0; }

static struct { uint32_t msg; uint64_t wp; } g_got[64];
static unsigned g_ngot;

/* GetMessage / TranslateMessage of the thread: every message of the queue is retrieved, and each WM_KEYDOWN is translated. */
static void pump_and_translate(void)
{
    ss_tmsg m;
    uint8_t mb[48];

    g_ngot = 0;
    g_nposted = 0;
    while (ss_input_synth(0, 0, 0, 0, 1, SS_QS_KEY, &m)) {
        memset(mb, 0, sizeof mb);
        memcpy(mb + SS_MSG_OFF_HWND, &m.hwnd, 8);
        memcpy(mb + SS_MSG_OFF_MESSAGE, &m.msg, 4);
        memcpy(mb + SS_MSG_OFF_WPARAM, &m.wp, 8);
        memcpy(mb + SS_MSG_OFF_LPARAM, &m.lp, 8);
        CHECK(g_ngot < 64u);
        g_got[g_ngot].msg = m.msg;
        g_got[g_ngot].wp = m.wp;
        g_ngot++;
        if (m.msg == 0x0100u) (void)ss_input_translate("TranslateMessage", (uint64_t)(uintptr_t)mb);
    }
}

static uint64_t last_char(void)
{
    for (unsigned i = g_nposted; i > 0; i--)
        if (g_posted[i - 1].msg == 0x0102u) return g_posted[i - 1].wp;
    return 0;
}

/* One chord: the host queues every key event first (a fast tap), then the thread retrieves and translates them. */
static void chord(const uint32_t *keys, const int *downs, unsigned n)
{
    for (unsigned i = 0; i < n; i++) CHECK(ss_input_host_key(downs[i] ? SS_IN_KDOWN : SS_IN_KUP, keys[i], 0, 0) == 1);
    pump_and_translate();
}

static void key_event(uint32_t vk, int down)
{
    CHECK(ss_input_host_key(down ? SS_IN_KDOWN : SS_IN_KUP, vk, 0, 0) == 1);
    pump_and_translate();
}

int main(void)
{
    static const uint32_t ctrl_z[4] = { 0xA2, 0x5A, 0x5A, 0xA2 };
    static const uint32_t ctrl_y[4] = { 0xA2, 0x59, 0x59, 0xA2 };
    static const uint32_t ctrl_shift_z[6] = { 0xA2, 0xA0, 0x5A, 0x5A, 0xA0, 0xA2 };
    static const uint32_t z_plain[2] = { 0x5A, 0x5A };
    static const int down_up[4] = { 1, 1, 0, 0 };
    static const int down_up6[6] = { 1, 1, 1, 0, 0, 0 };
    static const int tap[2] = { 1, 0 };

    chord(ctrl_z, down_up, 4);
    CHECK(g_ngot == 4u && g_got[0].msg == 0x0100u && g_got[0].wp == 0x11u);
    CHECK(g_got[1].msg == 0x0100u && g_got[1].wp == 0x5Au);
    CHECK(g_got[2].msg == 0x0101u && g_got[3].msg == 0x0101u);
    CHECK(last_char() == 0x1Au);
    CHECK(ss_input_key_state(0x11, 0) == 0 && ss_input_key_state(0xA2, 0) == 0);

    chord(ctrl_y, down_up, 4);
    CHECK(last_char() == 0x19u);
    CHECK(ss_input_key_state(0x11, 0) == 0 && ss_input_key_state(0xA2, 0) == 0);

    chord(ctrl_shift_z, down_up6, 6);
    CHECK(g_ngot == 6u && last_char() == 0x1Au);
    CHECK(ss_input_key_state(0x10, 0) == 0 && ss_input_key_state(0x11, 0) == 0);

    /* Control is released while no window has the keyboard focus: that key-up finds no target and is dropped, but the key must
     * still end, or the next plain Z is Ctrl+Z (undo) and the Undo/Redo round trip takes a change back that was not asked for */
    key_event(0xA2, 1);
    g_no_focus = 1;
    key_event(0xA2, 0);
    g_no_focus = 0;
    CHECK(ss_input_key_state(0xA2, 0) == 0 && ss_input_key_state(0x11, 0) == 0);
    chord(z_plain, tap, 2);
    CHECK(last_char() == 0x7Au);
    return 0;
}
"#;

#[test]
fn undo_redo_key_chords_round_trip_through_input() {
    let runtime_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
    let pid = std::process::id();
    let base = env::temp_dir().join(format!("ss_undo_redo_input_{pid}"));
    let c_path = base.with_extension("c");
    let bin_path = base.with_extension("bin");
    let _cleanup = TempFiles(vec![c_path.clone(), bin_path.clone()]);

    fs::write(&c_path, C_INPUT_UNDO_REDO_HARNESS).expect("write C undo/redo input harness");

    let compile = Command::new("cc")
        .args(["-std=gnu11", "-O2", "-Wall", "-Wextra", "-Werror"])
        .arg(format!("-I{}", runtime_dir.display()))
        .arg(&c_path)
        .arg(runtime_dir.join("ss_input.c"))
        .arg(runtime_dir.join("ss_cursor.c"))
        .arg("-lm")
        .arg("-o")
        .arg(&bin_path)
        .output()
        .expect("invoke cc to compile undo/redo input test");

    assert!(
        compile.status.success(),
        "cc failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        compile.status,
        String::from_utf8_lossy(&compile.stdout),
        String::from_utf8_lossy(&compile.stderr),
    );

    let run = Command::new(&bin_path)
        .output()
        .expect("run compiled undo/redo input test");

    assert!(
        run.status.success(),
        "undo/redo input test failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        run.status,
        String::from_utf8_lossy(&run.stdout),
        String::from_utf8_lossy(&run.stderr),
    );
}

const C_OS_WORKER_CAP_HARNESS: &str = r#"
#include "ss_thread.c"
#include "ss_thread_wasm.h"
#include <stdio.h>

static int fake_cores = 16;
int emscripten_num_logical_cores(void) { return fake_cores; }

/* The guest memory of the classification checks: a ThreadWrapper param, its TThread object, the VMT, the class name and a TSTBThread bank, at guest addresses inside this array
 * (the test is linked with -no-pie, so the array lies below the 4 GiB limit of guest_read_ok, and the native ss_addr maps a guest address to itself). */
static uint8_t fake_guest[0x2000] __attribute__((aligned(16)));
#define FAKE_BASE ((uint64_t)(uintptr_t)fake_guest)
int ss_guest_readable(uint64_t a) { return a >= FAKE_BASE && a < FAKE_BASE + sizeof fake_guest; }
int ss_asio_has_driver(void) { return 1; }

#define CHECK(c) do { if (!(c)) { fprintf(stderr, "%s:%d: CHECK(%s) failed\n", __FILE__, __LINE__, #c); return 1; } } while (0)

static unsigned resident_os(void)
{
    unsigned i, n = 0;

    for (i = 1; i < nthr; i++)
        if (T[i].is_os && T[i].os_done_futex < 3u) n++;
    return n;
}

/* A ThreadWrapper param ({ thread_proc, tthread_obj }) at guest offset `base` whose object's class has the name `name`; for a TSTBThread the bank has the Pro Audio flag when `pro`. */
static uint64_t build_param(uint64_t base, const char *name, int pro)
{
    uint64_t param = FAKE_BASE + base, obj = param + 0x100, vmt = param + 0x300, nm = param + 0x400, bank = param + 0x500;
    uint8_t len = (uint8_t)strlen(name), flags = pro ? 1u : 0u;

    memcpy((void *)(uintptr_t)(param + 8), &obj, 8);
    memcpy((void *)(uintptr_t)obj, &vmt, 8);
    memcpy((void *)(uintptr_t)(obj + 0x50), &bank, 8);
    memcpy((void *)(uintptr_t)(vmt - 0xC8), &vmt, 8);
    memcpy((void *)(uintptr_t)(vmt - 0x88), &nm, 8);
    memcpy((void *)(uintptr_t)nm, &len, 1);
    memcpy((void *)(uintptr_t)(nm + 1), name, len);
    memcpy((void *)(uintptr_t)(bank + 0x18), &flags, 1);
    return param;
}

/* A suspended thread at slot i that has not started: its start parameter and the priority that SetThreadPriority set before the resume. */
static void park_thread(unsigned i, uint64_t param, int32_t prio)
{
    memset(&T[i], 0, sizeof T[i]);
    T[i].idx = i;
    T[i].state = T_READY;
    T[i].suspend = 1;
    T[i].param = param;
    T[i].ps.prio = prio;
}

int main(void)
{
    uint64_t pool_param = build_param(0x0000, "TSTBThread", 1);
    uint64_t plain_param = build_param(0x0800, "TSTBThread", 0);
    uint64_t mixer_param = build_param(0x1000, "TMixerThread_ASIO", 0);
    unsigned i;
    int kind;

    CHECK(FAKE_BASE < UINT64_C(0xFFFF0000) - sizeof fake_guest);
    fake_cores = 1;
    CHECK(ss_sys_nproc() == 2u);
    fake_cores = 3;
    CHECK(ss_sys_nproc() == 3u);
    fake_cores = 8;
    CHECK(ss_sys_nproc() == 4u);
    fake_cores = 16;
    CHECK(ss_sys_nproc() == 4u);

    CHECK(SS_THREAD_WASM_OS_CSTACK_BYTES >= (2u << 20));
    CHECK(SS_THREAD_WASM_OS_CSTACK_BYTES <= (4u << 20));
    CHECK(SS_THREAD_WASM_OS_CSTACK_BYTES < SS_THREAD_WASM_CSTACK_BYTES);

    /* The class at ResumeThread: the mixer is known by its name, at any priority. */
    nthr = 2;
    park_thread(1, mixer_param, 0);
    CHECK(resume_asio_kind(&T[1]) == SS_ASIO_MIXER);
    park_thread(1, mixer_param, 15);
    CHECK(resume_asio_kind(&T[1]) == SS_ASIO_MIXER);

    /* A TSTBThread without the Pro Audio flag is not a pool thread, and at priority 0 it is not a mixer either. */
    park_thread(1, plain_param, 0);
    CHECK(resume_asio_kind(&T[1]) == SS_ASIO_NONE);

    /* A Pro Audio pool thread stays in the pool class at ResumeThread, also when SetThreadPriority(15) ran before the resume. Classed as a mixer it would be admitted past the cap. */
    park_thread(1, pool_param, 0);
    CHECK(resume_asio_kind(&T[1]) == SS_ASIO_POOL);
    park_thread(1, pool_param, 15);
    CHECK(resume_asio_kind(&T[1]) == SS_ASIO_POOL);

    /* ss_asio (slot 1) and TMixerThread_ASIO (slot 2) hold their workers; the mixer is never refused. */
    nthr = 3;
    T[1].is_os = 1;
    T[2].is_os = 1;
    CHECK(os_promote_admitted(SS_ASIO_MIXER));
    CHECK(!os_promote_admitted(SS_ASIO_NONE));

    /* An 8-processor pool has 7 Pro Audio pool threads (slots 3..9), each resumed at TIME_CRITICAL: only SS_OS_POOL_WORKERS of them get a worker, the rest stay cooperative. */
    for (i = 3; i < 10; i++) {
        park_thread(i, pool_param, 15);
        nthr = i + 1;
        kind = resume_asio_kind(&T[i]);
        CHECK(kind == SS_ASIO_POOL);
        if (os_promote_admitted(kind)) {
            T[i].is_os = 1;
            T[i].os_pool = 1;
            T[i].os_done_futex = 0;
        }
    }
    CHECK(os_pool_live() == SS_OS_POOL_WORKERS);
    CHECK(resident_os() == 2u + SS_OS_POOL_WORKERS);
    CHECK(resident_os() <= 4u);
    CHECK(!T[5].is_os);
    CHECK(!os_promote_admitted(SS_ASIO_POOL));
    CHECK(os_promote_admitted(SS_ASIO_MIXER));

    /* A reaped pool worker frees its place; a finished worker that nobody has reaped yet still holds it. */
    T[3].os_done_futex = 3u;
    CHECK(os_pool_live() == 1u);
    CHECK(os_promote_admitted(SS_ASIO_POOL));
    T[3].os_done_futex = 0u;
    T[4].os_done_futex = 2u;
    CHECK(os_pool_live() == 2u);
    CHECK(!os_promote_admitted(SS_ASIO_POOL));
    T[4].os_done_futex = 3u;
    CHECK(os_pool_live() == 1u);

    return 0;
}
"#;

#[test]
fn os_workers_cap_pro_audio_pool_threads_and_shrink_their_stack() {
    let runtime_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
    let pid = std::process::id();
    let base = env::temp_dir().join(format!("ss_os_worker_cap_{pid}"));
    let c_path = base.with_extension("c");
    let bin_path = base.with_extension("bin");
    let _cleanup = TempFiles(vec![c_path.clone(), bin_path.clone()]);

    fs::write(&c_path, C_OS_WORKER_CAP_HARNESS).expect("write C OS worker cap harness");

    let compile = Command::new("cc")
        .args(["-std=gnu11", "-O2", "-Wall", "-Wextra", "-Werror", "-Wno-clobbered"])
        .arg(format!("-I{}", runtime_dir.display()))
        .arg(&c_path)
        .arg(runtime_dir.join("ss_sys.c"))
        // The harness calls only ss_sys_nproc() and the thread table functions; the rest of the runtime that ss_thread.c references (the guest registers, ss_stop, ...)
        // is never reached, so it is left unresolved instead of being stubbed.
        .args([
            "-no-pie",
            "-Wl,--unresolved-symbols=ignore-all",
            "-Wl,--wrap=pthread_mutex_lock",
            "-Wl,--wrap=pthread_mutex_unlock",
            "-lpthread",
            "-lm",
        ])
        .arg("-o")
        .arg(&bin_path)
        .output()
        .expect("invoke cc to compile OS worker cap test");

    assert!(
        compile.status.success(),
        "cc failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        compile.status,
        String::from_utf8_lossy(&compile.stdout),
        String::from_utf8_lossy(&compile.stderr),
    );

    let run = Command::new(&bin_path)
        .output()
        .expect("run compiled OS worker cap test");

    assert!(
        run.status.success(),
        "OS worker cap test failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        run.status,
        String::from_utf8_lossy(&run.stdout),
        String::from_utf8_lossy(&run.stderr),
    );
}

/// The text of the C function whose definition starts with `signature`, up to its closing brace at column 0.
fn c_function_body<'a>(source: &'a str, signature: &str) -> &'a str {
    let start = source
        .find(signature)
        .unwrap_or_else(|| panic!("{signature} is not defined"));
    let rest = &source[start..];
    let end = rest.find("\n}\n").expect("the function has a closing brace");
    &rest[..end]
}

#[test]
fn os_worker_shadow_stack_canary_is_checked_when_the_worker_is_reaped() {
    // ss_thread_wasm.c is compiled only for emscripten, so the canary path is checked on the source text.
    let runtime_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
    let source = fs::read_to_string(runtime_dir.join("ss_thread_wasm.c")).expect("read ss_thread_wasm.c");

    let spawn = c_function_body(
        &source,
        "int ss_thread_wasm_os_spawn(unsigned idx, uint32_t *done_futex)",
    );
    assert!(
        spawn.contains("SS_THREAD_WASM_OS_CSTACK_BYTES") && spawn.contains("memcpy(stk_aligned + i, &c, 8u)"),
        "ss_thread_wasm_os_spawn must give the reduced OS region its canary:\n{spawn}",
    );

    let free = c_function_body(&source, "void ss_thread_wasm_os_free(unsigned idx)");
    assert!(
        free.contains("check_region(idx, 0,"),
        "ss_thread_wasm_os_free must check the canary of the OS worker's region before freeing it:\n{free}",
    );
}

/// Issue #2007: the scheduler and CreateThread, natively. The harness links ss_thread.c itself and stubs only what the scheduler reaches outside it (the clock, the guest stack, the
/// guest context). `main` runs the scenario that argv[1] names.
const C_THREAD_PLACE_HARNESS: &str = r#"
#include "ss_thread.c"
#include <stdio.h>
#include <string.h>

uint64_t R[16];
ss_eflags FL;
ss_xmm X[16];
_Thread_local ss_f80 ss_x87_r[8];
_Thread_local ss_x87_state ss_x87;

#define CHECK(c) do { if (!(c)) { fprintf(stderr, "%s:%d: CHECK(%s) failed\n", __FILE__, __LINE__, #c); abort(); } } while (0)

static uint32_t g_last_err;
static uint64_t g_vclock = SS_CLOCK_START_MS * SS_TICKS_PER_MS;
static unsigned g_cb_depth = 1u;

void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "UNEXPECTED ss_stop(%s): %s\n", api ? api : "", why ? why : "");
    abort();
}
/* The process-end stop (Issue #2515) exits with status 3 and names the call: the scenarios that end the process check the status and this line. */
void ss_stop_process_end(const char *api, const char *why)
{
    printf("process end %s: %s\n", api ? api : "", why ? why : "");
    exit(3);
}
void ss_warn(const char *api, uint64_t value) { (void)api; (void)value; }
void ss_set_last_error(uint32_t code) { g_last_err = code; }
uint64_t ss_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9) { (void)va; (void)rcx; (void)rdx; (void)r8; (void)r9; return 0; }
unsigned ss_callback_depth(void) { return g_cb_depth; }
void ss_callback_depth_set(unsigned d) { g_cb_depth = d; }
uint64_t ss_sys_clock_ticks(void) { return g_vclock; }
void ss_sys_clock_advance_to(uint64_t ticks) { if (ticks > g_vclock) g_vclock = ticks; }
/* Issue #2970: the one section that the holder scenario contends for. cs_owner is the index of its holder (-1 when free); a waiter takes it when it is free. */
static int cs_owner = -1;
/* Issue #3194: 1 while the holder is reported as an OS worker (the scheduler then sees no holder, as in ss_sys.c). */
static int cs_owner_os;
int ss_sys_cs_try_take(uint64_t addr, unsigned thread)
{
    (void)addr;
    if (cs_owner >= 0) return 0;
    cs_owner = (int)thread;
    return 1;
}
int ss_sys_cs_owner(uint64_t addr) { (void)addr; return cs_owner_os ? -1 : cs_owner; }
int ss_sys_cs_holder(uint64_t addr, int *os_held, uint64_t *acq_pc) { (void)addr; *os_held = cs_owner_os; *acq_pc = 0; return cs_owner; }
void ss_vfs_add_close_hook(int (*hook)(uint64_t h)) { (void)hook; }
int ss_event_wait_state(uint64_t h, int consume) { (void)h; (void)consume; return -1; }
int ss_event_wait_os(uint64_t h, uint32_t ms) { (void)h; (void)ms; return -1; }
uint32_t *ss_event_multi_futex(uint32_t **waiters_out) { if (waiters_out) *waiters_out = NULL; return NULL; }
static double g_wall_ms = -1.0;
static int g_audio_playing;
static unsigned g_audio_waits;
double ss_audio_now_ms(void) { return g_wall_ms; }
int ss_audio_paced(void) { return g_audio_playing; }
int ss_audio_wait_until(uint64_t dl)
{
    CHECK(g_audio_playing && dl > g_vclock);
    g_audio_waits++;
    g_wall_ms += (double)(dl - g_vclock) / SS_TICKS_PER_MS;
    return 2; /* Host reached the deadline. */
}
int ss_thread_idle_hook(uint64_t now, uint64_t next, uint64_t *adv)
{
    (void)now; (void)next; (void)adv;
    CHECK(0); /* No scenario should enter the host wait. */
    return 0;
}

/* The guest stack of a CreateThread is allocated here; the scenario "two-creators" makes the first creator yield in it, with its place taken and not yet filled. fail_alloc makes the
 * next allocation fail. */
static int yield_in_alloc, fail_alloc;
void *__real_calloc(size_t n, size_t sz);
void ss_imp_VirtualAlloc(void)
{
    size_t sz = (size_t)R[2];

    if (fail_alloc) {
        fail_alloc = 0;
        R[0] = 0;
        return;
    }
    if (yield_in_alloc && cur != 0) {
        yield_in_alloc = 0;
        ss_thread_sleep("VirtualAlloc", 1);
    }
    R[0] = (uint64_t)(uintptr_t)__real_calloc(1, sz ? sz : 4096u);
}
void ss_imp_VirtualFree(void) { R[0] = 1u; }

/* The libc allocations that create_thread_core makes for a place (teb, tls, fls: calloc calls 1 to 3 of the create) go through this hook. The first creator yields at the call that
 * calloc_yield_at names (1-based; 0 for none), with its place taken and not yet filled. */
static unsigned calloc_yield_at, calloc_seen;
void *__wrap_calloc(size_t n, size_t sz)
{
    if (calloc_yield_at && cur != 0 && ++calloc_seen == calloc_yield_at) {
        calloc_yield_at = 0;
        ss_thread_sleep("calloc", 1);
    }
    return __real_calloc(n, sz);
}

/* The switch hook runs in switch_to before the switch: the target is ready and holds no place under creation, a finished thread is never the target again, and the first switch away from the
 * finished thread takes a libc lock that the main thread holds, so the finished thread waits for it inside the scheduler. */
static pthread_mutex_t M = PTHREAD_MUTEX_INITIALIZER;
static int lock_in_switch;
static int fin_seen;
static unsigned fidx;
static unsigned switch_delay_us;

void ss_audio_switch_note(unsigned from, unsigned to)
{
    g_wall_ms += switch_delay_us / 1000.0;
    switch_delay_us = 0;
    if (fin_seen && to == fidx) {
        fprintf(stderr, "a finished thread (%u) was scheduled again\n", fidx);
        abort();
    }
    CHECK(T[to].state == T_READY);
    if (to) CHECK(!T[to].reserved && T[to].teb != NULL);
    if (fidx && from == fidx && T[from].state == T_DONE) {
        fin_seen = 1;
        if (lock_in_switch) {
            lock_in_switch = 0;
            (void)pthread_mutex_lock(&M);
        }
    }
}

static void finisher(uint64_t arg) { (void)arg; }

static void scenario_finish_with_lock_held(void)
{
    uint64_t h;
    int f;

    CHECK(pthread_mutex_lock(&M) == 0);
    h = ss_thread_spawn(finisher, 0);
    CHECK(h != 0);
    f = handle_index(h);
    CHECK(f >= 1);
    fidx = (unsigned)f;
    lock_in_switch = 1;
    ss_thread_sleep("hold", 2);
    CHECK(T[f].state == T_DONE);
    CHECK(pending_free == NULL);
    CHECK(T[f].teb == NULL);
    CHECK(pthread_mutex_unlock(&M) == 0);
    CHECK((int)reusable_slot() == f);
}

static int made[3];
static int alloc_yield_for_1;
static unsigned calloc_at_for_1;

static void child(uint64_t arg) { (void)arg; }

static void creator(uint64_t k)
{
    uint64_t h;

    if (k == 1) {
        yield_in_alloc = alloc_yield_for_1;
        calloc_yield_at = calloc_at_for_1;
        calloc_seen = 0;
    }
    h = ss_thread_spawn(child, k);
    CHECK(h != 0);
    made[k] = handle_index(h);
}

/* Two creators run at once; the first one yields in the allocation that the arguments name (the guest stack, or the calloc call of its place), with its place taken and not yet filled. Each creator
 * makes one child, and the creators and the children have all ended when the function returns. The table is not full here, so every place is fresh (scenario_two_creators_in_a_full_table reuses them). */
static void two_creators(int alloc_yield, unsigned calloc_at)
{
    uint64_t h1, h2;
    int c1, c2;

    alloc_yield_for_1 = alloc_yield;
    calloc_at_for_1 = calloc_at;
    h1 = ss_thread_spawn(creator, 1);
    h2 = ss_thread_spawn(creator, 2);
    CHECK(h1 != 0 && h2 != 0);
    c1 = handle_index(h1);
    c2 = handle_index(h2);
    while (!ss_thread_is_done((unsigned)c1) || !ss_thread_is_done((unsigned)c2)) ss_thread_sleep("wait", 1);
    CHECK(made[1] >= 1 && made[2] >= 1);
    CHECK(made[1] != made[2]);
    CHECK(calloc_at == 0 || calloc_seen == calloc_at);   /* the yield happened, at the calloc that was named */
    while (!ss_thread_is_done((unsigned)made[1]) || !ss_thread_is_done((unsigned)made[2])) ss_thread_sleep("wait", 1);
}

static void scenario_two_creators_yield(void)
{
    two_creators(1, 0);
}

/* The teb, tls and fls allocations of the first creator's place (calloc calls 1 to 3) each yield in turn, one round for each. The table is not full, so the rounds take fresh places. */
static void scenario_two_creators_calloc_yield(void)
{
    unsigned k;

    for (k = 1; k <= 3; k++) two_creators(0, k);
}

/* Spawns threads until the table is full (SS_THREAD_MAX), then waits until they have all ended and given their places back (free_pending). From here on CreateThread takes the place of a
 * finished thread (reusable_slot), and never a fresh one. */
static void fill_table_with_finished_threads(void)
{
    unsigned i;

    while (nthr < SS_THREAD_MAX) CHECK(ss_thread_spawn(child, 0) != 0);
    for (i = 1; i < SS_THREAD_MAX; i++) {
        while (!ss_thread_is_done(i)) ss_thread_sleep("wait", 1);
    }
    CHECK(nthr == SS_THREAD_MAX);
    CHECK(reusable_slot() != 0);
}

/* The table is full: the two creators and their children take the places of finished threads. The first creator yields in its guest stack allocation, or in one of the libc allocations of
 * its place (calloc calls 1 to 3), while its place is taken. The table stays full, so every index is a reused place. */
static void scenario_two_creators_in_a_full_table(void)
{
    unsigned k;

    fill_table_with_finished_threads();
    two_creators(1, 0);
    CHECK(nthr == SS_THREAD_MAX);
    for (k = 1; k <= 3; k++) {
        two_creators(0, k);
        CHECK(nthr == SS_THREAD_MAX);
    }
}

/* A CreateThread whose guest stack fails gives its place back: the next CreateThread takes the index that the failed one would have taken. */
static void scenario_failed_create_keeps_the_index(void)
{
    uint64_t h1, h2;

    fail_alloc = 1;
    h1 = ss_thread_spawn(child, 1);
    CHECK(h1 == 0);
    h2 = ss_thread_spawn(child, 2);
    CHECK(h2 != 0);
    CHECK(handle_index(h2) == 1);
    while (!ss_thread_is_done(1)) ss_thread_sleep("wait", 1);
}

static unsigned overlay_step;

static void boot_overlay(uint64_t arg)
{
    (void)arg;
    CHECK(ss_thread_wall_paced() == g_audio_playing);
    overlay_step = 1;
    ss_thread_mark_ui_overlay();
    ss_progress_slice(); /* Back to the ready main thread after the first update. */
    overlay_step = 2;
    if (g_wall_ms >= 0.0) g_wall_ms = 101.0;
    ss_progress_slice(); /* The overlay keeps its anti-starvation turn for 2 ms. */
    overlay_step = 3;
    if (g_wall_ms >= 0.0) g_wall_ms = 102.0;
    ss_progress_slice(); /* The turn has expired. */
    overlay_step = 4;
}

static void scenario_boot_overlay(int audio_playing)
{
    uint64_t h = ss_thread_spawn(boot_overlay, 0);
    int i = handle_index(h), ok;
    ss_thread_pstate *ps = ss_thread_pstate_of(h, &ok);

    CHECK(ok && ps && i > 0);
    ps->prio = -1;
    ss_thread_set_priorities(1);
    g_audio_playing = audio_playing;
    g_wall_ms = 100.0;

    ss_progress_slice(); /* The initial boost gives the unstarted overlay its first turn. */
    CHECK(overlay_step == 1);
    ss_progress_slice(); /* First below-normal turn. */
    CHECK(overlay_step == 3);
    CHECK(boot_sched_lowprio_turns == 1 && boot_sched_lowprio_gate_closed == 0);
    ss_progress_slice(); /* A ready overlay does not take another turn immediately. */
    CHECK(overlay_step == 3);
    CHECK(boot_sched_lowprio_turns == 1 && boot_sched_lowprio_gate_closed == 1);
    CHECK(g_audio_waits == 0); /* With runnable work, audio does not wait for a deadline. */
    ss_thread_sleep("main blocked", 1); /* With no ready main, let the overlay run. */
    CHECK(overlay_step == 4 && ss_thread_is_done((unsigned)i));
    CHECK(g_audio_waits == (unsigned)audio_playing); /* Preserve idle pacing for active audio. */
}

/* Without a wall clock (no audio consumer) the anti-starvation turn cannot run, so the boost of the overlay stays and it shares the turns with the ready main thread. */
static void scenario_boot_overlay_no_clock(void)
{
    uint64_t h = ss_thread_spawn(boot_overlay, 0);
    int i = handle_index(h), ok;
    ss_thread_pstate *ps = ss_thread_pstate_of(h, &ok);

    CHECK(ok && ps && i > 0);
    ps->prio = -1;
    ss_thread_set_priorities(1);
    g_audio_playing = 0;
    g_wall_ms = -1.0;

    ss_progress_slice(); /* The initial boost gives the unstarted overlay its first turn. */
    CHECK(overlay_step == 1);
    ss_progress_slice(); /* The boost keeps the overlay in the round robin after its first layered update. */
    CHECK(overlay_step == 2);
    ss_progress_slice();
    CHECK(overlay_step == 3);
    CHECK(g_audio_waits == 0);
    CHECK(boot_sched_lowprio_turns == 0 && boot_sched_lowprio_gate_closed == 0); /* Without a wall clock neither counter moves. */
    ss_thread_sleep("main blocked", 1); /* With no ready main, let the overlay run to its end. */
    CHECK(overlay_step == 4 && ss_thread_is_done((unsigned)i));
}

/* Issue #2880: the first thread waits (CloseSplash) for the layered splash, which is below normal (-1). Two other threads at normal priority
 * spin in ss_loop_slice while the splash has work to do. The splash draws ten units of 1 ms each and then ends the wait. */
static int splash_done;
static unsigned splash_spins;
static double splash_start_ms, splash_end_ms;

static void splash_body(uint64_t arg)
{
    unsigned k;

    (void)arg;
    ss_thread_mark_ui_overlay();
    for (k = 0; k < 10u; k++) {
        if (g_wall_ms >= 0.0) g_wall_ms += 1.0;
        ss_loop_slice();
    }
    if (g_wall_ms >= 0.0) splash_end_ms = g_wall_ms;
    splash_done = 1;
}

static void spinner_body(uint64_t arg)
{
    (void)arg;
    while (!splash_done && splash_spins < 20000u) {
        splash_spins++;
        if (g_wall_ms >= 0.0) g_wall_ms += 0.1;
        ss_loop_slice();
    }
}

static void scenario_boot_splash_behind_spinners(int audio_playing)
{
    uint64_t hs = ss_thread_spawn(splash_body, 0);
    int is, ok;
    ss_thread_pstate *ps = ss_thread_pstate_of(hs, &ok);

    CHECK(ok && ps && (is = handle_index(hs)) > 0);
    ps->prio = -1;
    (void)ss_thread_spawn(spinner_body, 0);
    (void)ss_thread_spawn(spinner_body, 0);
    ss_thread_set_priorities(1);
    g_audio_playing = audio_playing;
    g_wall_ms = audio_playing ? 100.0 : -1.0;
    splash_start_ms = g_wall_ms;
    while (!splash_done && splash_spins < 20000u) ss_thread_sleep("CloseSplash", 1000);
    CHECK(splash_done);
    CHECK(ss_thread_is_done((unsigned)is));
    if (audio_playing) {
        /* The splash needs 10 ms of its own work: 2 ms per 50 ms (below normal) takes about 250 ms, a turn among the ready threads about 40 ms. */
        CHECK(splash_end_ms - splash_start_ms <= 100.0);
    }
}

/* Issue #2880: the first thread does not wait for the splash, it spins (ready, never blocked) until the splash is done. The splash is still below normal and the other
 * spinners are ready too: the anti-starvation floor must give it turns, or the spin never ends. */
static void scenario_boot_splash_behind_spinning_first_thread(int audio_playing)
{
    uint64_t hs = ss_thread_spawn(splash_body, 0);
    int is, ok;
    ss_thread_pstate *ps = ss_thread_pstate_of(hs, &ok);
    unsigned first_spins = 0;

    CHECK(ok && ps && (is = handle_index(hs)) > 0);
    ps->prio = -1;
    (void)ss_thread_spawn(spinner_body, 0);
    (void)ss_thread_spawn(spinner_body, 0);
    ss_thread_set_priorities(1);
    g_audio_playing = audio_playing;
    g_wall_ms = audio_playing ? 100.0 : -1.0;
    splash_start_ms = g_wall_ms;
    while (!splash_done && first_spins < 20000u) {
        first_spins++;
        if (g_wall_ms >= 0.0) g_wall_ms += 0.1;
        ss_loop_slice();
    }
    CHECK(splash_done);
    CHECK(ss_thread_is_done((unsigned)is));
    if (audio_playing) CHECK(splash_end_ms - splash_start_ms <= 2000.0);
}

/* Issue #2880 (review): the anti-starvation floor is due for the below-normal overlay (L) while the normal thread hp_creator runs, but the best candidate is the
 * ready thread of priority 1 (H). H takes the turn; the floor passes over no higher-priority thread. */
static char hp_order[2];
static unsigned hp_count;

static void hp_high(uint64_t arg)
{
    (void)arg;
    hp_order[hp_count++] = 'H';
}

static void hp_low(uint64_t arg)
{
    (void)arg;
    hp_order[hp_count++] = 'L';
}

static void hp_creator(uint64_t arg)
{
    uint64_t hh, hl;
    ss_thread_pstate *ps;
    int ok;

    (void)arg;
    hh = ss_thread_spawn(hp_high, 0);
    ps = ss_thread_pstate_of(hh, &ok);
    CHECK(ok && ps && handle_index(hh) > 0);
    ps->prio = 1;
    hl = ss_thread_spawn(hp_low, 0);
    ps = ss_thread_pstate_of(hl, &ok);
    CHECK(ok && ps && handle_index(hl) > 0);
    ps->prio = -1;
    T[handle_index(hl)].is_dwm = 1;
    T[handle_index(hl)].is_dwm_timer = 0;
    g_wall_ms += 1.0; /* the scheduling point is due: ss_loop_slice skips it within 0.8 ms of the last one */
    ss_loop_slice();
}

static void scenario_boot_floor_keeps_higher_priority(void)
{
    unsigned iter = 0;
    uint64_t hc = ss_thread_spawn(hp_creator, 0);

    CHECK(hc != 0);
    ss_thread_set_priorities(1);
    g_audio_playing = 1;
    g_wall_ms = 100.0;
    while (hp_count < 2 && iter < 20000u) {
        iter++;
        g_wall_ms += 0.1;
        ss_loop_slice();
    }
    CHECK(hp_count == 2);
    CHECK(hp_order[0] == 'H' && hp_order[1] == 'L');
    CHECK(boot_sched_lowprio_turns >= 1);
}

/* Issue #2970: the first thread waits for FW_WAIT_MS of virtual time (CloseSplash) with paced audio, before the first host idle. Threads 1 to 3 and 5 are ready from that time on: they
 * sleep until it, then thread 5 runs ss_loop_slice until the virtual clock reaches FW_LOOP_END_MS (the span FW_LOOP_SPAN_MS after the wait) or until FW_LOOP_CAP slices have run, and threads 1 to 3
 * spin in ss_loop_slice until thread 5 is done. Thread 4 ends at once, so that the numbering is the spec's. Each slice moves the fake wall clock by FW_SLICE_MS and is charged to the running thread.
 * The release of the first thread must come at or after 3.0 s; the clocks and the end reason (completed or cap reached) are only measured (stderr), the ratio of the wall clock to the virtual clock is not asserted. */
#define FW_WAIT_MS      3000u
#define FW_SLICE_MS     0.1
#define FW_LOOP_SPAN_MS 5000u
#define FW_LOOP_END_MS ((double)(FW_WAIT_MS + FW_LOOP_SPAN_MS))
#define FW_LOOP_CAP     20000u
#define FW_SECONDS      64u
static uint64_t fw_t0;
static double fw_consumed_ms[6];
static double fw_release_ms = -1.0;
static uint64_t fw_slices_per_s[FW_SECONDS];
static unsigned fw_max_s, fw_t5_slices;
static int fw_t5_completed, fw_loop_done;

static double fw_elapsed_ms(void) { return (double)(ss_sys_clock_ticks() - fw_t0) / (double)SS_TICKS_PER_MS; }

/* The time left to 3.0 s of the scenario, rounded up to whole ms, so that a wait of that length ends at or after 3.0 s. */
static void fw_wait_until_3s(const char *api)
{
    uint64_t end = fw_t0 + (uint64_t)FW_WAIT_MS * SS_TICKS_PER_MS;
    uint64_t now = ss_sys_clock_ticks();

    if (now < end) ss_thread_sleep(api, (uint32_t)((end - now + SS_TICKS_PER_MS - 1u) / SS_TICKS_PER_MS));
}

static void fw_slice(void)
{
    g_wall_ms += FW_SLICE_MS;
    fw_consumed_ms[cur] += FW_SLICE_MS;
    ss_loop_slice();
}

static void fw_spinner(uint64_t arg)
{
    unsigned n;

    (void)arg;
    fw_wait_until_3s("ready at 3.0 s");
    for (n = 0; n < FW_LOOP_CAP && !fw_loop_done; n++) fw_slice();
}

static void fw_idle(uint64_t arg)
{
    (void)arg;
}

static void fw_loop(uint64_t arg)
{
    size_t sec;

    (void)arg;
    fw_wait_until_3s("ready at 3.0 s");
    while (fw_elapsed_ms() < FW_LOOP_END_MS && fw_t5_slices < FW_LOOP_CAP) {
        sec = (size_t)(fw_elapsed_ms() / 1000.0);
        if (sec < FW_SECONDS) {
            fw_slices_per_s[sec]++;
            if (sec > fw_max_s) fw_max_s = (unsigned)sec;
        }
        fw_t5_slices++;
        fw_slice();
    }
    fw_t5_completed = fw_elapsed_ms() >= FW_LOOP_END_MS;
    fw_loop_done = 1;
}

static int fw_all_done(void)
{
    unsigned i;

    for (i = 1; i <= 5; i++)
        if (!ss_thread_is_done(i)) return 0;
    return 1;
}

static void scenario_boot_first_wait_ready_workers(void)
{
    uint64_t h[6];
    unsigned i, waits;

    fw_t0 = ss_sys_clock_ticks();
    g_audio_playing = 1;
    g_wall_ms = 100.0;
    ss_thread_set_priorities(1);
    h[1] = ss_thread_spawn(fw_spinner, 0);
    h[2] = ss_thread_spawn(fw_spinner, 0);
    h[3] = ss_thread_spawn(fw_spinner, 0);
    h[4] = ss_thread_spawn(fw_idle, 0);
    h[5] = ss_thread_spawn(fw_loop, 0);
    for (i = 1; i <= 5; i++) CHECK(h[i] != 0 && handle_index(h[i]) == (int)i);
    fw_wait_until_3s("CloseSplash");
    fw_release_ms = fw_elapsed_ms();
    CHECK(fw_release_ms >= (double)FW_WAIT_MS);
    for (waits = 0; !fw_all_done() && waits < 100000u; waits++) ss_thread_sleep("wait for the loop", 1);
    CHECK(fw_all_done());

    fprintf(stderr, "first-wait: the first thread was released %.1f ms of virtual time after the start (wait %u ms)\n", fw_release_ms, FW_WAIT_MS);
    for (i = 0; i <= fw_max_s; i++)
        fprintf(stderr, "first-wait: vclock second %u: T[5] slices %llu\n", i, (unsigned long long)fw_slices_per_s[i]);
    fprintf(stderr, "first-wait: fake wall ms consumed: T[0] %.1f, T[1] %.1f, T[2] %.1f, T[3] %.1f, T[4] %.1f, T[5] %.1f\n",
            fw_consumed_ms[0], fw_consumed_ms[1], fw_consumed_ms[2], fw_consumed_ms[3], fw_consumed_ms[4], fw_consumed_ms[5]);
    fprintf(stderr, "first-wait: T[5] %s after %u slices (loop end %.0f ms of virtual time, cap %u slices)\n",
            fw_t5_completed ? "completed" : "reached the cap", fw_t5_slices, FW_LOOP_END_MS, FW_LOOP_CAP);
    fprintf(stderr, "first-wait: end at %.1f ms of virtual time, fake wall clock advanced %.1f ms (wall/virtual %.2f)\n",
            fw_elapsed_ms(), g_wall_ms - 100.0, (g_wall_ms - 100.0) / fw_elapsed_ms());
}

/* Issue #3030: the boot accounting (boot_acct_point) of a paced boot window. The first thread waits for FW_WAIT_MS of virtual time while ACCT_WORKERS ready threads of the same priority run
 * ss_loop_slice, each slice moving the fake wall clock by FW_SLICE_MS. The first scheduler point opens the window, and every whole microsecond after it is charged to one
 * thread: the sum over all threads is exactly the fake time that the window advanced. Each thread records the callback depth it runs at (the first thread 1, a new thread 0, as load_ctx gives it),
 * and each ss_loop_slice call is counted for its thread. */
#define ACCT_WORKERS 3u
#define ACCT_FIRST_SWITCH_US 250u
static unsigned acct_calls[ACCT_WORKERS + 1u];
static int acct_stop;

static void acct_worker(uint64_t arg)
{
    if (arg) CHECK(T[0].wall_us == arg); /* The first handoff still belongs to T[0], not to the worker. */
    while (!acct_stop) {
        acct_calls[cur]++;
        g_wall_ms += FW_SLICE_MS;
        ss_loop_slice();
    }
}

static int acct_all_done(void)
{
    unsigned i;

    for (i = 1; i <= ACCT_WORKERS; i++)
        if (!ss_thread_is_done(i)) return 0;
    return 1;
}

static void scenario_boot_accounting(void)
{
    uint64_t h[ACCT_WORKERS + 1u], charged = 0, base_us, end_us;
    unsigned i, waits;

    g_audio_playing = 1;
    g_wall_ms = 100.0;
    base_us = (uint64_t)(g_wall_ms * 1000.0 + 0.5);
    fw_t0 = ss_sys_clock_ticks();
    ss_thread_set_priorities(1);
    for (i = 1; i <= ACCT_WORKERS; i++) {
        h[i] = ss_thread_spawn(acct_worker, i == 1u ? ACCT_FIRST_SWITCH_US : 0);
        CHECK(h[i] != 0 && handle_index(h[i]) == (int)i);
    }
    switch_delay_us = ACCT_FIRST_SWITCH_US;
    fw_wait_until_3s("CloseSplash");
    CHECK(fw_elapsed_ms() >= (double)FW_WAIT_MS);
    acct_stop = 1;
    for (waits = 0; !acct_all_done() && waits < 100000u; waits++) ss_thread_sleep("wait for the workers", 1);
    CHECK(acct_all_done());

    end_us = (uint64_t)(g_wall_ms * 1000.0 + 0.5);
    for (i = 0; i <= ACCT_WORKERS; i++) charged += T[i].wall_us;
    fprintf(stderr, "boot-accounting: the window advanced %llu us of fake wall time, the threads were charged %llu us\n",
            (unsigned long long)(end_us - base_us), (unsigned long long)charged);
    CHECK(charged == end_us - base_us);
    CHECK(T[0].depth_max == 1u);
    for (i = 1; i <= ACCT_WORKERS; i++) CHECK(T[i].depth_max == 0u);
    for (i = 1; i <= ACCT_WORKERS; i++) CHECK(acct_calls[i] > 0 && T[i].loop_slices == acct_calls[i] && T[i].wall_us > 0);
}

/* Issue #3030: a scheduler point inside nested callbacks (depth 3: ss_loop_slice -> try_deep_callback_step, which gives no processor there) is recorded in the depth of its thread,
 * and its wall time is charged to that thread. */
#define NESTED_SLICES 4u
static void nested_callbacks_body(uint64_t arg)
{
    unsigned k;

    (void)arg;
    ss_callback_depth_set(3u);
    for (k = 0; k < NESTED_SLICES; k++) {
        g_wall_ms += FW_SLICE_MS;
        ss_loop_slice();
    }
    ss_callback_depth_set(0u);
}

static void scenario_boot_accounting_nested_callbacks(void)
{
    uint64_t h;
    unsigned waits;

    g_audio_playing = 1;
    g_wall_ms = 100.0;
    h = ss_thread_spawn(nested_callbacks_body, 0);
    CHECK(h != 0 && handle_index(h) == 1);
    for (waits = 0; !ss_thread_is_done(1) && waits < 100000u; waits++) ss_thread_sleep("wait for the nested callbacks", 1);
    CHECK(ss_thread_is_done(1));
    CHECK(T[1].depth_max == 3u);
    CHECK(T[1].loop_slices == NESTED_SLICES && T[1].wall_us > 0);
}

/* Issue #2970: the first thread waits for a critical section that the holder (thread 1) takes first. The holder needs CS_HOLDER_WORK_MS of processor time to leave it, while CS_SPINNERS
 * ready threads (threads 2..4) spin in ss_loop_slice without progress until the waiter has the section. Each slice moves the fake wall clock by FW_SLICE_MS and is charged to the running
 * thread. The holder is the only thread that can release the section. A round-robin among the four threads gives it a quarter of the processor, so the waiter waits four times the holder's
 * processor time; the holder's turn at every other scheduler point halves that to two. The spinners keep their round-robin order: each runs the same number of loop iterations while the waiter waits. */
#define CS_SPINNERS       3u
#define CS_HOLDER_WORK_MS 40.0
#define CS_MAX_RATIO      2.5
#define CS_SECTION        0x16b6aa8u
static int cs_done;
static double cs_holder_ms;
static uint64_t cs_spin_iterations[CS_SPINNERS + 2u];

static void cs_holder(uint64_t arg)
{
    (void)arg;
    CHECK(ss_sys_cs_try_take(CS_SECTION, cur) == 1);
    while (cs_holder_ms < CS_HOLDER_WORK_MS) {
        g_wall_ms += FW_SLICE_MS;
        cs_holder_ms += FW_SLICE_MS;
        ss_loop_slice();
    }
    cs_owner = -1;
    ss_thread_wake_cs(CS_SECTION);
}

static void cs_spinner(uint64_t arg)
{
    while (!cs_done) {
        g_wall_ms += FW_SLICE_MS;
        cs_spin_iterations[arg]++;
        ss_loop_slice();
    }
}

static void scenario_cs_holder_gets_its_share(void)
{
    double start_ms, waited_ms, ratio;
    unsigned i, waits;
    int all_done = 0;
    uint64_t before[CS_SPINNERS + 2u], lo = UINT64_MAX, hi = 0;

    g_audio_playing = 1;
    g_wall_ms = 100.0;
    CHECK(ss_thread_spawn(cs_holder, 0) != 0);
    for (i = 0; i < CS_SPINNERS; i++) CHECK(ss_thread_spawn(cs_spinner, i + 2u) != 0);
    for (waits = 0; cs_owner != 1 && waits < 100000u; waits++) ss_thread_sleep("the holder takes the section", 1);
    CHECK(cs_owner == 1);
    for (i = 0; i < CS_SPINNERS + 2u; i++) before[i] = cs_spin_iterations[i];
    start_ms = g_wall_ms;
    ss_thread_wait_cs("EnterCriticalSection", CS_SECTION);
    waited_ms = g_wall_ms - start_ms;
    CHECK(cs_owner == 0);
    for (i = 2; i < CS_SPINNERS + 2u; i++) {
        uint64_t iterations = cs_spin_iterations[i] - before[i];

        if (iterations < lo) lo = iterations;
        if (iterations > hi) hi = iterations;
        fprintf(stderr, "cs-holder: spinner %u ran %llu loop iterations while the waiter waited\n", i, (unsigned long long)iterations);
    }
    cs_owner = -1;
    cs_done = 1;
    ratio = waited_ms / cs_holder_ms;
    fprintf(stderr, "cs-holder: the waiter had the section after %.1f ms of fake wall time; the holder had %.1f ms of processor time (ratio %.2f, limit %.1f); the spinners ran %llu..%llu loop iterations\n",
            waited_ms, cs_holder_ms, ratio, CS_MAX_RATIO, (unsigned long long)lo, (unsigned long long)hi);
    CHECK(lo > 0);
    CHECK(hi - lo <= 1u);
    CHECK(ratio <= CS_MAX_RATIO);
    for (waits = 0; !all_done && waits < 100000u; waits++) {
        all_done = 1;
        for (i = 1; i <= CS_SPINNERS + 1u; i++)
            if (!ss_thread_is_done(i)) all_done = 0;
        if (!all_done) ss_thread_sleep("wait for the spinners", 1);
    }
    CHECK(all_done);
}

/* Issue #3194: the boot-sched line names the holder of the section that the first thread waits for. Thread 1 takes the section and holds it asleep for BS_HOLD_MS of virtual time (a
 * holder in W_SLEEP); with bs_os_holder the section is reported as held by an OS worker, which the scheduler does not see. The line is printed once a second of virtual time, while the
 * waiter is in W_CS. */
#define BS_HOLD_MS 1500u
static int bs_os_holder;

static void bs_holder_sleeps(uint64_t arg)
{
    (void)arg;
    CHECK(ss_sys_cs_try_take(CS_SECTION, cur) == 1);
    cs_owner_os = bs_os_holder;
    ss_thread_sleep("the holder works", BS_HOLD_MS);
    cs_owner_os = 0;
    cs_owner = -1;
    ss_thread_wake_cs(CS_SECTION);
}

static void scenario_boot_sched_names_the_holder(int os_holder)
{
    unsigned waits;

    bs_os_holder = os_holder;
    g_audio_playing = 1;
    g_wall_ms = 100.0;
    CHECK(ss_thread_spawn(bs_holder_sleeps, 0) != 0);
    for (waits = 0; cs_owner != 1 && waits < 100000u; waits++) ss_thread_sleep("the holder takes the section", 1);
    CHECK(cs_owner == 1);
    ss_thread_wait_cs("EnterCriticalSection", CS_SECTION);
    CHECK(cs_owner == 0);
    cs_owner = -1;
    for (waits = 0; !ss_thread_is_done(1) && waits < 100000u; waits++) ss_thread_sleep("wait for the holder", 1);
    CHECK(ss_thread_is_done(1));
}

/* Issue #3194: the same section with a holder that spins in ss_loop_slice (ready, never blocked) until the spinner has written its line, and a spinner (thread 2). Once the first thread
 * waits for the section, the spinner writes one boot-sched line: the holder is ready and the spinner runs, so ready_ret is the holder's index. The line is written by a direct call of
 * boot_sched_note (the harness includes ss_thread.c), so that it does not depend on which thread the once-a-second line falls to. */
static int bs_waiting, bs_noted;
static uint64_t bs_holder_spun;

static void bs_holder_spins(uint64_t arg)
{
    (void)arg;
    CHECK(ss_sys_cs_try_take(CS_SECTION, cur) == 1);
    while (!bs_noted) {
        g_wall_ms += FW_SLICE_MS;
        bs_holder_spun++;
        ss_loop_slice();
    }
    cs_owner = -1;
    ss_thread_wake_cs(CS_SECTION);
}

static void bs_spinner(uint64_t arg)
{
    while (!cs_done) {
        g_wall_ms += FW_SLICE_MS;
        cs_spin_iterations[arg]++;
        if (bs_waiting && !bs_noted) {
            bs_noted = 1;
            boot_sched_lines = 0;
            boot_sched_note(g_wall_ms);
        }
        ss_loop_slice();
    }
}

static void scenario_boot_sched_names_the_ready_holder(void)
{
    unsigned waits;

    g_audio_playing = 1;
    g_wall_ms = 100.0;
    CHECK(ss_thread_spawn(bs_holder_spins, 0) != 0);
    CHECK(ss_thread_spawn(bs_spinner, 2u) != 0);
    for (waits = 0; cs_owner != 1 && waits < 100000u; waits++) ss_thread_sleep("the holder takes the section", 1);
    CHECK(cs_owner == 1);
    bs_waiting = 1;
    ss_thread_wait_cs("EnterCriticalSection", CS_SECTION);
    CHECK(cs_owner == 0 && bs_noted == 1 && bs_holder_spun > 0);
    cs_owner = -1;
    cs_done = 1;
    for (waits = 0; !(ss_thread_is_done(1) && ss_thread_is_done(2)) && waits < 100000u; waits++) ss_thread_sleep("wait for the spinner", 1);
    CHECK(ss_thread_is_done(1) && ss_thread_is_done(2));
}

/* Issue #2999: the back edge of a spin-wait (ss_spin_tick) at depth 1 keeps the scheduler points of ss_loop_slice: a point that is not yet due (less than 0.8 ms after the last one) is skipped. */
static void idle_body(uint64_t arg)
{
    (void)arg;
}

static void scenario_spin_keeps_the_loop_interval(void)
{
    ss_preempt_stats st;
    uint64_t skips0;

    (void)ss_thread_spawn(idle_body, 0);
    g_audio_playing = 1;
    g_wall_ms = 100.0;
    ss_loop_count = ss_loop_limit;
    ss_spin_tick();
    ss_thread_preempt_stats(&st);
    CHECK(st.spins == 1);
    skips0 = boot_sched_mindt_skips;
    g_wall_ms = 100.1;
    ss_loop_count = ss_loop_limit;
    ss_spin_tick();
    ss_thread_preempt_stats(&st);
    CHECK(st.spins == 1);
    CHECK(boot_sched_mindt_skips == skips0 + 1);
    g_wall_ms = 101.0;
    ss_loop_count = ss_loop_limit;
    ss_spin_tick();
    ss_thread_preempt_stats(&st);
    CHECK(st.spins == 2);
}

/* Issue #2999: inside a callback (depth 2) the spin gives the processor to the ready thread of the same priority only after SS_SPIN_DEEP_BACKEDGES back edges (the slices in between poll
 * the host and the audio as ss_loop_slice does, and move no thread). */
static int deep_other_ran;

static void deep_other_body(uint64_t arg)
{
    (void)arg;
    deep_other_ran = 1;
}

static void scenario_spin_deep_yields_after_the_long_spin(void)
{
    ss_preempt_stats st;
    uint64_t ticks = 0;

    (void)ss_thread_spawn(deep_other_body, 0);
    ss_callback_depth_set(2u);
    while (!deep_other_ran && ticks < 2u * SS_SPIN_DEEP_BACKEDGES) {
        ticks++;
        ss_spin_tick();
    }
    ss_callback_depth_set(1u);
    CHECK(deep_other_ran == 1);
    CHECK(ticks >= SS_SPIN_DEEP_BACKEDGES && ticks <= SS_SPIN_DEEP_BACKEDGES + SS_LOOP_SLICE_BACKEDGES);
    ss_thread_preempt_stats(&st);
    CHECK(st.spins == 1 && st.spins_deep == 1);
}

/* Issue #3451: a spinner is a thread that has run SS_SPIN_RUN_THRESHOLD loop slices in a row (ss_thread_is_spinner). The main thread runs the loop slices without progress, and each step
 * is checked: the flag is on at the threshold, off after a progress slice, off right after a wait, and on again only after the threshold is reached once more. */
static void scenario_spin_run_counts_the_loop_slices(void)
{
    unsigned k;
    int at_threshold, after_progress, after_wait, below_again, at_again;

    for (k = 0; k < SS_SPIN_RUN_THRESHOLD; k++) ss_loop_slice();
    at_threshold = ss_thread_is_spinner(0);
    ss_progress_slice();
    after_progress = ss_thread_is_spinner(0);
    (void)ss_thread_spawn(idle_body, 0);
    for (k = 0; k < SS_SPIN_RUN_THRESHOLD; k++) ss_loop_slice();
    CHECK(ss_thread_is_spinner(0));
    ss_thread_sleep("the spinner waits", 1);
    after_wait = ss_thread_is_spinner(0);
    for (k = 1; k < SS_SPIN_RUN_THRESHOLD; k++) ss_loop_slice();
    below_again = ss_thread_is_spinner(0);
    ss_loop_slice();
    at_again = ss_thread_is_spinner(0);
    printf("spin-run: threshold %u; spinner at the threshold %d, after a progress slice %d, right after a wait %d, below the threshold again %d, at the threshold again %d\n",
           SS_SPIN_RUN_THRESHOLD, at_threshold, after_progress, after_wait, below_again, at_again);
    CHECK(at_threshold == 1 && after_progress == 0 && after_wait == 0 && below_again == 0 && at_again == 1);
}

/* Issue #2515: the first thread ends the process, by ExitThread or by the end of a program thread that resolves to the first thread. Both are exit requests: they reach
 * ss_stop_process_end (never ss_stop, which a plugin call catches), so the run ends with the stop line that names the call. */
static void scenario_first_thread_exit_ends_the_process(void)
{
    R[1] = 5;
    ss_imp_ExitThread();
}

static void scenario_first_thread_end_running_ends_the_process(void)
{
    ss_thread_end_running(5);
}

int main(int argc, char **argv)
{
    if (argc == 2 && strcmp(argv[1], "finish-with-lock-held") == 0) scenario_finish_with_lock_held();
    else if (argc == 2 && strcmp(argv[1], "two-creators") == 0) scenario_two_creators_yield();
    else if (argc == 2 && strcmp(argv[1], "two-creators-calloc") == 0) scenario_two_creators_calloc_yield();
    else if (argc == 2 && strcmp(argv[1], "two-creators-full-table") == 0) scenario_two_creators_in_a_full_table();
    else if (argc == 2 && strcmp(argv[1], "create-fails-keeps-index") == 0) scenario_failed_create_keeps_the_index();
    else if (argc == 2 && strcmp(argv[1], "boot-overlay") == 0) scenario_boot_overlay(0);
    else if (argc == 2 && strcmp(argv[1], "boot-overlay-playing") == 0) scenario_boot_overlay(1);
    else if (argc == 2 && strcmp(argv[1], "boot-overlay-no-clock") == 0) scenario_boot_overlay_no_clock();
    else if (argc == 2 && strcmp(argv[1], "boot-splash-behind-spinners") == 0) scenario_boot_splash_behind_spinners(1);
    else if (argc == 2 && strcmp(argv[1], "boot-splash-behind-spinners-no-clock") == 0) scenario_boot_splash_behind_spinners(0);
    else if (argc == 2 && strcmp(argv[1], "boot-splash-behind-spinning-first-thread") == 0) scenario_boot_splash_behind_spinning_first_thread(1);
    else if (argc == 2 && strcmp(argv[1], "boot-floor-keeps-higher-priority") == 0) scenario_boot_floor_keeps_higher_priority();
    else if (argc == 2 && strcmp(argv[1], "boot-first-wait-ready-workers") == 0) scenario_boot_first_wait_ready_workers();
    else if (argc == 2 && strcmp(argv[1], "cs-holder-gets-its-share") == 0) scenario_cs_holder_gets_its_share();
    else if (argc == 2 && strcmp(argv[1], "boot-accounting") == 0) scenario_boot_accounting();
    else if (argc == 2 && strcmp(argv[1], "boot-accounting-nested-callbacks") == 0) scenario_boot_accounting_nested_callbacks();
    else if (argc == 2 && strcmp(argv[1], "boot-sched-cs-holder-sleeps") == 0) scenario_boot_sched_names_the_holder(0);
    else if (argc == 2 && strcmp(argv[1], "boot-sched-cs-os-holder") == 0) scenario_boot_sched_names_the_holder(1);
    else if (argc == 2 && strcmp(argv[1], "boot-sched-cs-holder-ready") == 0) scenario_boot_sched_names_the_ready_holder();
    else if (argc == 2 && strcmp(argv[1], "spin-keeps-loop-interval") == 0) scenario_spin_keeps_the_loop_interval();
    else if (argc == 2 && strcmp(argv[1], "spin-deep-yields-after-the-long-spin") == 0) scenario_spin_deep_yields_after_the_long_spin();
    else if (argc == 2 && strcmp(argv[1], "spin-run-counts-the-loop-slices") == 0) scenario_spin_run_counts_the_loop_slices();
    else if (argc == 2 && strcmp(argv[1], "first-thread-exit") == 0) scenario_first_thread_exit_ends_the_process();
    else if (argc == 2 && strcmp(argv[1], "first-thread-end-running") == 0) scenario_first_thread_end_running_ends_the_process();
    else return 2;
    printf("ok\n");
    return 0;
}
"#;

fn run_native_thread_harness(tag: &str, scenario: &str) {
    let run = run_native_thread_harness_output(tag, scenario);

    assert!(
        run.status.success(),
        "native thread harness ({scenario}) failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        run.status,
        String::from_utf8_lossy(&run.stdout),
        String::from_utf8_lossy(&run.stderr),
    );
}

/// Compiles and runs the native thread harness and returns its output (the status is not asserted here).
fn run_native_thread_harness_output(tag: &str, scenario: &str) -> std::process::Output {
    let runtime_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
    let pid = std::process::id();
    let base = env::temp_dir().join(format!("ss_{tag}_{pid}"));
    let c_path = base.with_extension("c");
    let bin_path = base.with_extension("bin");
    let _cleanup = TempFiles(vec![c_path.clone(), bin_path.clone()]);

    fs::write(&c_path, C_THREAD_PLACE_HARNESS).expect("write native thread harness");

    let compile = Command::new("cc")
        .args(["-std=gnu11", "-O2", "-Wall", "-Wextra", "-Werror", "-Wno-clobbered"])
        .arg(format!("-I{}", runtime_dir.display()))
        .arg(&c_path)
        .args([
            "-no-pie",
            "-Wl,--wrap=pthread_mutex_lock",
            "-Wl,--wrap=pthread_mutex_unlock",
            "-Wl,--wrap=calloc",
            "-lpthread",
            "-lm",
        ])
        .arg("-o")
        .arg(&bin_path)
        .output()
        .expect("invoke cc to compile the native thread harness");

    assert!(
        compile.status.success(),
        "cc failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        compile.status,
        String::from_utf8_lossy(&compile.stdout),
        String::from_utf8_lossy(&compile.stderr),
    );

    Command::new(&bin_path)
        .arg(scenario)
        .output()
        .expect("run the native thread harness")
}

/// Issue #2007: a thread that is ending is never switched to, and its place is given back once, even while the first switch away from it waits for a libc lock that another thread holds.
#[test]
fn finishing_thread_is_never_rescheduled_and_its_place_is_given_back_while_a_libc_lock_is_held() {
    run_native_thread_harness("finishing_thread", "finish-with-lock-held");
}

/// Issue #2007: two CreateThread calls never take the same place, also when the first one yields while its guest stack is allocated.
#[test]
fn two_create_thread_calls_never_share_a_place_while_one_yields() {
    run_native_thread_harness("create_race", "two-creators");
}

/// Issue #2007: the same when the first CreateThread yields in a libc allocation of its place (teb, tls or fls), one round for each. A place that is half made is never scheduled.
#[test]
fn two_create_thread_calls_never_share_a_place_while_one_yields_in_a_libc_allocation() {
    run_native_thread_harness("create_race_calloc", "two-creators-calloc");
}

/// Issue #2007: when the table is full, two CreateThread calls never take the same finished place, also when the first one yields while its place is taken (the guest stack, or a libc
/// allocation of its place). The table stays full, so every index is a reused place.
#[test]
fn two_create_thread_calls_never_share_a_reused_place_when_the_table_is_full() {
    run_native_thread_harness("create_race_full", "two-creators-full-table");
}

/// Issue #2007: a CreateThread that fails gives its place back, and the next one takes the index (and so the id and the handle) it would have taken without the failure.
#[test]
fn failed_create_thread_gives_its_place_back_and_the_next_one_takes_the_same_index() {
    run_native_thread_harness("create_failed", "create-fails-keeps-index");
}

/// Issue #2686: a below-normal splash thread gets its initial turn, but after its first layered update
/// it does not compete at normal priority with the runnable main thread during boot.
#[test]
fn boot_overlay_uses_below_normal_turns_after_its_first_layered_update() {
    run_native_thread_harness("boot_overlay", "boot-overlay");
    run_native_thread_harness("boot_overlay_playing", "boot-overlay-playing");
}

/// Issue #2686: without a wall clock (no audio consumer) the anti-starvation turn cannot run, so the overlay keeps the boot boost.
#[test]
fn boot_overlay_keeps_its_boost_without_a_wall_clock() {
    run_native_thread_harness("boot_overlay_no_clock", "boot-overlay-no-clock");
}

/// Issue #2880: while the first thread waits for the below-normal splash (CloseSplash), the splash gets turns among the ready normal-priority
/// threads and finishes its work promptly (the 2 ms per 50 ms anti-starvation floor alone takes about 25 times longer). Without a wall clock the
/// splash keeps its boot boost and the same round robin applies.
#[test]
fn boot_splash_is_not_starved_while_the_first_thread_waits_for_it() {
    run_native_thread_harness("boot_splash_spinners", "boot-splash-behind-spinners");
    run_native_thread_harness("boot_splash_spinners_no_clock", "boot-splash-behind-spinners-no-clock");
    run_native_thread_harness(
        "boot_splash_spinning_first_thread",
        "boot-splash-behind-spinning-first-thread",
    );
}

/// Issue #2880 (review): the anti-starvation floor, due for a below-normal thread, never takes the turn from a ready thread of a higher priority.
#[test]
fn boot_floor_keeps_a_ready_higher_priority_thread_first() {
    run_native_thread_harness("boot_floor_higher_priority", "boot-floor-keeps-higher-priority");
}

/// Issue #2970: the first thread waits for 3.0 s of virtual time while threads 1 to 3 and 5 are ready from then on and run ss_loop_slice (paced audio, before the first host idle).
/// The run must end without an abort and the first thread must be released at or after 3.0 s. The measured clocks go to stderr (shown with --nocapture) and are not asserted.
#[test]
fn boot_first_thread_is_released_after_its_wait_while_ready_threads_loop() {
    let run = run_native_thread_harness_output("boot_first_wait", "boot-first-wait-ready-workers");
    eprint!("{}", String::from_utf8_lossy(&run.stderr));
    assert!(
        run.status.success(),
        "the first thread wait with ready threads failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        run.status,
        String::from_utf8_lossy(&run.stdout),
        String::from_utf8_lossy(&run.stderr),
    );
}

/// Issue #3030: in a paced boot window the wall time that the threads were charged adds up to the fake time that the window advanced (exact, the clock is in whole
/// microseconds), and the boot-sched line ends with the per-thread accounting (acct) and the wait of the first thread (T0 wait).
#[test]
fn boot_sched_line_accounts_the_wall_time_of_each_thread() {
    let run = run_native_thread_harness_output("boot_accounting", "boot-accounting");
    eprint!("{}", String::from_utf8_lossy(&run.stderr));
    assert!(
        run.status.success(),
        "the boot accounting failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        run.status,
        String::from_utf8_lossy(&run.stdout),
        String::from_utf8_lossy(&run.stderr),
    );
    let stderr = String::from_utf8_lossy(&run.stderr);
    let line = stderr
        .lines()
        .rev()
        .find(|l| l.starts_with("boot-sched:"))
        .unwrap_or_else(|| panic!("no boot-sched line:\n{stderr}"));
    assert!(
        line.contains("; acct index:wall_us:depth:loop_slices 0:") && line.contains("; T0 wait: "),
        "the boot-sched line lacks the accounting fields:\n{line}",
    );
    assert!(
        stderr.lines().any(|l| l.starts_with("boot-sched:")
            && l.contains(", paced 1,")
            && l.contains("; T0 wait: CloseSplash: sleep, deadline ")),
        "the paced boot-sched line lacks the actual T0 wait:\n{stderr}",
    );
}

/// Issue #3030: a scheduler point inside nested callbacks (depth 3) records that depth for its thread, although ss_loop_slice gives no processor there.
#[test]
fn boot_accounting_records_the_depth_of_nested_callbacks() {
    let run = run_native_thread_harness_output("boot_accounting_nested", "boot-accounting-nested-callbacks");
    eprint!("{}", String::from_utf8_lossy(&run.stderr));
    assert!(
        run.status.success(),
        "the nested callback accounting failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        run.status,
        String::from_utf8_lossy(&run.stdout),
        String::from_utf8_lossy(&run.stderr),
    );
}

/// The boot-sched lines of a native harness run, and the text after "; spin pc:" in a line (the pc of each spinning thread).
fn boot_sched_lines(stderr: &str) -> Vec<&str> {
    stderr.lines().filter(|l| l.starts_with("boot-sched:")).collect()
}

fn spin_pc_list(line: &str) -> Option<&str> {
    line.split_once("; spin pc:").map(|(_, tail)| tail)
}

/// Issue #3407: the entry of thread `index` in a spin list, " <index>:0x<pc>(<api>,arg=0x<arg>)" without its leading space.
fn spin_entry(tail: &str, index: usize) -> Option<&str> {
    let start = tail.find(&format!(" {index}:0x"))? + 1;
    let end = start + tail[start..].find(')')? + 1;
    Some(&tail[start..end])
}

/// Issue #3194: a boot-sched line names the holder of a section that the first thread waits for: its index, that it is a coop thread (owner_os=0), its wait kind and object, its pc,
/// and that the scheduler did not see it ready (ready_ret=-1, the holder sleeps).
#[test]
fn boot_sched_line_names_the_coop_holder_of_a_waited_section() {
    let run = run_native_thread_harness_output("boot_sched_holder", "boot-sched-cs-holder-sleeps");
    let stderr = String::from_utf8_lossy(&run.stderr);
    eprint!("{stderr}");
    assert!(
        run.status.success(),
        "the holder of a section (asleep) was not diagnosed (status {:?}):\nstdout:\n{}\nstderr:\n{stderr}",
        run.status,
        String::from_utf8_lossy(&run.stdout),
    );
    assert!(
        boot_sched_lines(&stderr).iter().any(|l| l.contains(
            "ready_ret=-1 waiters: 0:cs=0x16b6aa8,owner_tid=1,owner_os=0,h_state=waiting,h_wkind=W_SLEEP,h_wobj=0x0,h_pc=0x"
        )),
        "no boot-sched line names the asleep holder of the section:\n{stderr}",
    );
}

/// Issue #3194: a section held by an OS worker: the line gives the holder's index with owner_os=1, and no holder state, because the scheduler does not see that holder.
#[test]
fn boot_sched_line_marks_a_section_held_by_an_os_worker() {
    let run = run_native_thread_harness_output("boot_sched_os_holder", "boot-sched-cs-os-holder");
    let stderr = String::from_utf8_lossy(&run.stderr);
    eprint!("{stderr}");
    assert!(
        run.status.success(),
        "the OS worker holder was not diagnosed (status {:?}):\nstdout:\n{}\nstderr:\n{stderr}",
        run.status,
        String::from_utf8_lossy(&run.stdout),
    );
    assert!(
        boot_sched_lines(&stderr)
            .iter()
            .any(|l| l.contains("waiters: 0:cs=0x16b6aa8,owner_tid=1,owner_os=1; spin pc:")),
        "no boot-sched line marks the section as held by an OS worker:\n{stderr}",
    );
}

/// Issue #3194: a holder that is ready (it spins in ss_loop_slice while the waiter waits): ready_ret names it, and its state is ready.
#[test]
fn boot_sched_line_names_a_ready_holder_the_scheduler_can_pick() {
    let run = run_native_thread_harness_output("boot_sched_ready_holder", "boot-sched-cs-holder-ready");
    let stderr = String::from_utf8_lossy(&run.stderr);
    eprint!("{stderr}");
    assert!(
        run.status.success(),
        "the ready holder was not diagnosed (status {:?}):\nstdout:\n{}\nstderr:\n{stderr}",
        run.status,
        String::from_utf8_lossy(&run.stdout),
    );
    assert!(
        boot_sched_lines(&stderr).iter().any(|l| {
            l.contains(
            "ready_ret=1 waiters: 0:cs=0x16b6aa8,owner_tid=1,owner_os=0,h_state=ready,h_wkind=W_NONE,h_wobj=0x0,h_pc=0x"
        )
        }),
        "no boot-sched line names the ready holder as ready_ret:\n{stderr}",
    );
}

/// Issue #3194: a thread that spins in ss_loop_slice without progress slices (slices=0, loop_slices counted) has its pc in the spin list of the line.
/// Issue #3407: this harness runs no sys import, so each of those entries names none (api=none,arg=0x0).
#[test]
fn boot_sched_line_gives_the_pc_of_each_spinning_thread() {
    let run = run_native_thread_harness_output("boot_sched_spin_pc", "boot-accounting");
    let stderr = String::from_utf8_lossy(&run.stderr);
    eprint!("{stderr}");
    assert!(
        run.status.success(),
        "the boot accounting failed (status {:?}):\nstdout:\n{}\nstderr:\n{stderr}",
        run.status,
        String::from_utf8_lossy(&run.stdout),
    );
    assert!(
        boot_sched_lines(&stderr)
            .iter()
            .any(|l| spin_pc_list(l).is_some_and(|tail| {
                (1..=3).all(|i| {
                    spin_entry(tail, i)
                        .is_some_and(|e| e.starts_with(&format!("{i}:0x")) && e.ends_with("(none,arg=0x0)"))
                })
            })),
        "no boot-sched line gives the pc of the spinning threads 1 to 3 with no sys import:\n{stderr}",
    );
}

/// Issue #3407: a cooperative thread (thread 1, not an OS worker) that entered EnterCriticalSection (the real ss_sys.c is linked) and then spins. Its spin entry names that import
/// and its first argument (R[1], the section), next to its pc. The section is free, so the call returns at once.
const C_COOP_SYS_SPIN_HARNESS: &str = r#"
#include "ss_thread.c"
#include <stdio.h>
#include <stdlib.h>

uint64_t R[16];
ss_eflags FL;
ss_xmm X[16];
_Thread_local ss_f80 ss_x87_r[8];
_Thread_local ss_x87_state ss_x87;

void ss_imp_InitializeCriticalSection(void);
void ss_imp_EnterCriticalSection(void);

#define CHECK(c) do { if (!(c)) { fprintf(stderr, "%s:%d: CHECK(%s) failed\n", __FILE__, __LINE__, #c); abort(); } } while (0)
#define CS_SECTION 0x16b6aa8u
#define CS_SPIN_PC 0x140001234u

static unsigned g_cb_depth = 1u;
static uint64_t cs_stack[16];
static uint8_t cs_teb[SS_TEB_SIZE];

void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "UNEXPECTED ss_stop(%s): %s\n", api ? api : "", why ? why : "");
    abort();
}
void ss_warn(const char *api, uint64_t value) { (void)api; (void)value; }
void ss_set_last_error(uint32_t code) { (void)code; }
uint64_t ss_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9) { (void)va; (void)rcx; (void)rdx; (void)r8; (void)r9; return 0; }
unsigned ss_callback_depth(void) { return g_cb_depth; }
int ss_audio_paced(void) { return 0; }

int main(void)
{
    uint64_t lo = (uint64_t)(uintptr_t)cs_stack, hi = lo + sizeof cs_stack;

    memcpy(cs_teb + SS_TEB_STACKLIMIT, &lo, sizeof lo);
    memcpy(cs_teb + SS_TEB_STACKBASE, &hi, sizeof hi);
    nthr = 2;
    T[0].state = T_RUNNING;
    T[1].state = T_READY;
    T[1].loop_slices = 1;
    T[1].teb = cs_teb;
    T[1].g.r[4] = (uint64_t)(uintptr_t)&cs_stack[8];
    cs_stack[8] = CS_SPIN_PC;
    cur = 0;
    R[1] = CS_SECTION;
    ss_imp_InitializeCriticalSection();
    cur = 1;
    R[1] = CS_SECTION;
    ss_imp_EnterCriticalSection();
    CHECK(ss_sys_cs_owner(CS_SECTION) == 1);
    cur = 0;
    boot_sched_lines = 0;
    boot_sched_note(100.0);
    printf("ok\n");
    return 0;
}
"#;

/// Issue #3407: the spin entry of a cooperative thread names the sys import that it entered last and that call's first argument, next to its pc.
#[test]
fn boot_sched_line_names_the_sys_import_a_spinning_coop_thread_entered() {
    let run = compile_and_run_os_worker_harness("boot_sched_coop_import", C_COOP_SYS_SPIN_HARNESS);
    let stderr = String::from_utf8_lossy(&run.stderr);
    eprint!("{stderr}");
    assert!(
        run.status.success(),
        "the cooperative spin harness failed (status {:?}):\nstdout:\n{}\nstderr:\n{stderr}",
        run.status,
        String::from_utf8_lossy(&run.stdout),
    );
    assert!(
        boot_sched_lines(&stderr).iter().any(|l| spin_pc_list(l)
            .is_some_and(|tail| tail.starts_with(" 1:0x140001234(EnterCriticalSection,arg=0x16b6aa8);"))),
        "no boot-sched line names the import that the spinning thread entered:\n{stderr}",
    );
}

/// Issue #3219: an OS worker that waits in a futex for a critical section (the real EnterCriticalSection of ss_sys.c is linked). Thread 0 holds the section, and the OS worker
/// (thread 1) waits in the futex. The stub of the futex writes the boot-sched line during that wait, then the holder leaves the section, so the wait ends and the worker takes it.
const C_OS_WAIT_HARNESS: &str = r#"
#include "ss_thread.c"
#include <stdio.h>
#include <stdlib.h>

uint64_t R[16];
ss_eflags FL;
ss_xmm X[16];
_Thread_local ss_f80 ss_x87_r[8];
_Thread_local ss_x87_state ss_x87;

void ss_imp_InitializeCriticalSection(void);
void ss_imp_EnterCriticalSection(void);
void ss_imp_LeaveCriticalSection(void);

#define CHECK(c) do { if (!(c)) { fprintf(stderr, "%s:%d: CHECK(%s) failed\n", __FILE__, __LINE__, #c); abort(); } } while (0)
#define OW_SECTION 0x16b6aa8u

static unsigned g_cb_depth = 1u;
static unsigned futex_waits;

void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "UNEXPECTED ss_stop(%s): %s\n", api ? api : "", why ? why : "");
    abort();
}
void ss_warn(const char *api, uint64_t value) { (void)api; (void)value; }
void ss_set_last_error(uint32_t code) { (void)code; }
uint64_t ss_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9) { (void)va; (void)rcx; (void)rdx; (void)r8; (void)r9; return 0; }
unsigned ss_callback_depth(void) { return g_cb_depth; }
int ss_audio_paced(void) { return 0; }

/* The OS worker's wait: the line is written while the worker waits, then the holder (thread 0) leaves the section, and the wait returns. */
int ss_futex_wait32(uint32_t *addr, uint32_t expected, int64_t timeout_ns)
{
    (void)addr; (void)expected; (void)timeout_ns;
    if (!ss_is_os_worker) return 0;
    futex_waits++;
    boot_sched_lines = 0;
    boot_sched_note(100.0);
    ss_is_os_worker = 0;
    cur = 0;
    R[1] = OW_SECTION;
    ss_imp_LeaveCriticalSection();
    cur = 1;
    ss_is_os_worker = 1;
    return 0;
}

int main(void)
{
    nthr = 2;
    T[1].is_os = 1;
    T[1].state = T_RUNNING;
    cur = 0;
    R[1] = OW_SECTION;
    ss_imp_InitializeCriticalSection();
    ss_imp_EnterCriticalSection();
    cur = 1;
    ss_is_os_worker = 1;
    R[1] = OW_SECTION;
    ss_imp_EnterCriticalSection();
    ss_is_os_worker = 0;
    cur = 0;
    CHECK(futex_waits == 1);
    boot_sched_lines = 0;
    boot_sched_note(100.0);
    printf("ok\n");
    return 0;
}
"#;

/// Compiles a C harness that includes ss_thread.c and links the real ss_sys.c, runs it, and returns its output (the OS worker tests of Issues #3219 and #3266).
fn compile_and_run_os_worker_harness(tag: &str, source: &str) -> std::process::Output {
    let runtime_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
    let pid = std::process::id();
    let base = env::temp_dir().join(format!("ss_{tag}_{pid}"));
    let c_path = base.with_extension("c");
    let bin_path = base.with_extension("bin");
    let _cleanup = TempFiles(vec![c_path.clone(), bin_path.clone()]);

    fs::write(&c_path, source).expect("write C OS worker harness");

    let compile = Command::new("cc")
        .args(["-std=gnu11", "-O2", "-Wall", "-Wextra", "-Werror", "-Wno-clobbered"])
        .arg(format!("-I{}", runtime_dir.display()))
        .arg(&c_path)
        .arg(runtime_dir.join("ss_sys.c"))
        // The harness calls only the critical section functions of ss_sys.c and the scheduler's line; the rest of the runtime that they reference is never reached.
        .args([
            "-no-pie",
            "-Wl,--unresolved-symbols=ignore-all",
            "-Wl,--wrap=pthread_mutex_lock",
            "-Wl,--wrap=pthread_mutex_unlock",
            "-lpthread",
            "-lm",
        ])
        .arg("-o")
        .arg(&bin_path)
        .output()
        .expect("invoke cc to compile the OS worker harness");

    assert!(
        compile.status.success(),
        "cc failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        compile.status,
        String::from_utf8_lossy(&compile.stdout),
        String::from_utf8_lossy(&compile.stderr),
    );

    Command::new(&bin_path)
        .output()
        .expect("run compiled OS worker harness")
}

/// Issue #3219: a boot-sched line names the critical section that an OS worker waits for (os_wait, cs:0x), and the line names no OS wait once the worker has taken the section.
#[test]
fn boot_sched_line_names_the_critical_section_an_os_worker_waits_for() {
    let run = compile_and_run_os_worker_harness("os_wait_cs", C_OS_WAIT_HARNESS);
    let stderr = String::from_utf8_lossy(&run.stderr);
    eprint!("{stderr}");
    assert!(
        run.status.success(),
        "the OS worker wait test failed (status {:?}):\nstdout:\n{}\nstderr:\n{stderr}",
        run.status,
        String::from_utf8_lossy(&run.stdout),
    );
    let lines = boot_sched_lines(&stderr);
    assert!(
        lines.iter().any(|l| l.contains("; os_wait: 1=cs:0x16b6aa8")),
        "no boot-sched line names the section that the OS worker waits for:\n{stderr}",
    );
    assert!(
        lines.last().is_some_and(|l| l.ends_with("; os_wait: none")),
        "the boot-sched line still names an OS wait after the section was taken:\n{stderr}",
    );
}

/// Issue #3266: an OS worker (thread 1) takes a section from a call at OH_ACQ_PC and then makes a wait from a call at OH_WAIT_PC (the wait ends at once). Thread 0 waits for the
/// section, so the boot-sched line names the OS holder. The second line is printed after the holder has ended (exited=1).
/// The same holder is printed without any OS wait by C_OS_HOLDER_NO_WAIT_HARNESS.
const C_OS_HOLDER_HARNESS: &str = r#"
#include "ss_thread.c"
#include <stdio.h>
#include <stdlib.h>

uint64_t R[16];
ss_eflags FL;
ss_xmm X[16];
_Thread_local ss_f80 ss_x87_r[8];
_Thread_local ss_x87_state ss_x87;

void ss_imp_InitializeCriticalSection(void);
void ss_imp_EnterCriticalSection(void);

#define CHECK(c) do { if (!(c)) { fprintf(stderr, "%s:%d: CHECK(%s) failed\n", __FILE__, __LINE__, #c); abort(); } } while (0)
#define OH_SECTION 0x16b6aa8u
#define OH_START 0x140005000u
#define OH_ACQ_PC 0x140001234u
#define OH_WAIT_PC 0x140001456u

static unsigned g_cb_depth = 1u;
static uint64_t oh_stack[16];
static uint8_t oh_teb[SS_TEB_SIZE];

void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "UNEXPECTED ss_stop(%s): %s\n", api ? api : "", why ? why : "");
    abort();
}
void ss_warn(const char *api, uint64_t value) { (void)api; (void)value; }
void ss_set_last_error(uint32_t code) { (void)code; }
uint64_t ss_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9) { (void)va; (void)rcx; (void)rdx; (void)r8; (void)r9; return 0; }
unsigned ss_callback_depth(void) { return g_cb_depth; }
int ss_audio_paced(void) { return 0; }

int main(void)
{
    uint64_t lo = (uint64_t)(uintptr_t)oh_stack, hi = lo + sizeof oh_stack;

    memcpy(oh_teb + SS_TEB_STACKLIMIT, &lo, sizeof lo);
    memcpy(oh_teb + SS_TEB_STACKBASE, &hi, sizeof hi);
    nthr = 2;
    T[0].state = T_WAITING;
    T[0].w.kind = W_CS;
    T[0].w.api = "EnterCriticalSection";
    T[0].w.cs_addr = OH_SECTION;
    T[1].is_os = 1;
    T[1].state = T_RUNNING;
    T[1].start = OH_START;
    T[1].teb = oh_teb;
    cur = 0;
    R[1] = OH_SECTION;
    ss_imp_InitializeCriticalSection();
    cur = 1;
    ss_is_os_worker = 1;
    R[1] = OH_SECTION;
    oh_stack[8] = OH_ACQ_PC;
    R[4] = (uint64_t)(uintptr_t)&oh_stack[8];
    ss_imp_EnterCriticalSection();
    oh_stack[9] = OH_WAIT_PC;
    R[4] = (uint64_t)(uintptr_t)&oh_stack[9];
    ss_thread_os_wait_begin(SS_OS_WAIT_CS, OH_SECTION, NULL);
    ss_thread_os_wait_end();
    ss_is_os_worker = 0;
    cur = 0;
    boot_sched_lines = 0;
    boot_sched_note(100.0);
    T[1].state = T_DONE;
    boot_sched_lines = 0;
    boot_sched_note(100.0);
    printf("ok\n");
    return 0;
}
"#;

/// Issue #3266: an OS worker (thread 1) takes a section from a call at OH_ACQ_PC and never waits for an OS object. Threads 0 and 2 wait for the section, so the boot-sched line names the
/// OS holder once with no OS wait of its own (last_wait=none, last_wait_pc=0x0). The second line is printed after the holder has ended (exited=1).
const C_OS_HOLDER_NO_WAIT_HARNESS: &str = r#"
#include "ss_thread.c"
#include <stdio.h>
#include <stdlib.h>

uint64_t R[16];
ss_eflags FL;
ss_xmm X[16];
_Thread_local ss_f80 ss_x87_r[8];
_Thread_local ss_x87_state ss_x87;

void ss_imp_InitializeCriticalSection(void);
void ss_imp_EnterCriticalSection(void);

#define CHECK(c) do { if (!(c)) { fprintf(stderr, "%s:%d: CHECK(%s) failed\n", __FILE__, __LINE__, #c); abort(); } } while (0)
#define OH_SECTION 0x16b6aa8u
#define OH_START 0x140005000u
#define OH_ACQ_PC 0x140001234u

static unsigned g_cb_depth = 1u;
static uint64_t oh_stack[16];
static uint8_t oh_teb[SS_TEB_SIZE];

void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "UNEXPECTED ss_stop(%s): %s\n", api ? api : "", why ? why : "");
    abort();
}
void ss_warn(const char *api, uint64_t value) { (void)api; (void)value; }
void ss_set_last_error(uint32_t code) { (void)code; }
uint64_t ss_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9) { (void)va; (void)rcx; (void)rdx; (void)r8; (void)r9; return 0; }
unsigned ss_callback_depth(void) { return g_cb_depth; }
int ss_audio_paced(void) { return 0; }

int main(void)
{
    uint64_t lo = (uint64_t)(uintptr_t)oh_stack, hi = lo + sizeof oh_stack;

    memcpy(oh_teb + SS_TEB_STACKLIMIT, &lo, sizeof lo);
    memcpy(oh_teb + SS_TEB_STACKBASE, &hi, sizeof hi);
    nthr = 2;
    T[0].state = T_WAITING;
    T[0].w.kind = W_CS;
    T[0].w.api = "EnterCriticalSection";
    T[0].w.cs_addr = OH_SECTION;
    T[1].is_os = 1;
    T[1].state = T_RUNNING;
    T[1].start = OH_START;
    T[1].teb = oh_teb;
    cur = 0;
    R[1] = OH_SECTION;
    ss_imp_InitializeCriticalSection();
    cur = 1;
    ss_is_os_worker = 1;
    R[1] = OH_SECTION;
    oh_stack[8] = OH_ACQ_PC;
    R[4] = (uint64_t)(uintptr_t)&oh_stack[8];
    ss_imp_EnterCriticalSection();
    ss_is_os_worker = 0;
    nthr = 3;
    T[2].state = T_WAITING;
    T[2].w.kind = W_CS;
    T[2].w.api = "EnterCriticalSection";
    T[2].w.cs_addr = OH_SECTION;
    cur = 0;
    boot_sched_lines = 0;
    boot_sched_note(100.0);
    T[1].state = T_DONE;
    boot_sched_lines = 0;
    boot_sched_note(100.0);
    printf("ok\n");
    return 0;
}
"#;

/// Issue #3266: an OS holder that never made an OS wait has no last wait in the boot-sched line (last_wait_pc=0x0, last_wait=none), its last sys import is the call that took the
/// section (last_pc=acq_pc, last_import=EnterCriticalSection), and its start pc and alive, exited and state flags are given, the line after the end included. The holder is named once
/// although two threads wait for the section.
#[test]
fn boot_sched_line_gives_no_os_wait_for_an_os_holder_that_never_waits() {
    let run = compile_and_run_os_worker_harness("os_holder_no_wait", C_OS_HOLDER_NO_WAIT_HARNESS);
    let stderr = String::from_utf8_lossy(&run.stderr);
    eprint!("{stderr}");
    assert!(
        run.status.success(),
        "the OS worker holder without a wait test failed (status {:?}):\nstdout:\n{}\nstderr:\n{stderr}",
        run.status,
        String::from_utf8_lossy(&run.stdout),
    );
    let lines = boot_sched_lines(&stderr);
    assert!(
        lines.iter().any(|l| l.contains(
            "waiters: 0:cs=0x16b6aa8,owner_tid=1,owner_os=1 2:cs=0x16b6aa8,owner_tid=1,owner_os=1; spin pc: none; os_wait: none; os_holder: 1:start_pc=0x140005000,last_pc=0x140001234,last_import=EnterCriticalSection,last_wait_pc=0x0,last_wait=none,alive=1,exited=0,state=running,acq_pc=0x140001234"
        )),
        "no boot-sched line gives the live OS holder without a wait:\n{stderr}",
    );
    assert!(
        lines.last().is_some_and(|l| l.contains(
            "waiters: 0:cs=0x16b6aa8,owner_tid=1,owner_os=1 2:cs=0x16b6aa8,owner_tid=1,owner_os=1; spin pc: none; os_wait: none; os_holder: 1:start_pc=0x140005000,last_pc=0x140001234,last_import=EnterCriticalSection,last_wait_pc=0x0,last_wait=none,alive=0,exited=1,state=done,acq_pc=0x140001234"
        )),
        "the line after the holder ended does not mark it as exited without a wait:\n{stderr}",
    );
    assert!(
        lines.iter().all(|l| l.matches("1:start_pc=").count() <= 1),
        "a boot-sched line names the same OS holder more than once:\n{stderr}",
    );
}

/// Issue #3266: the boot-sched line names the OS worker that holds a section (owner_os=1) with its start pc, its last sys import (the pc and name), the pc and kind of its last OS wait,
/// its alive and exited flags and the return address of the call that took the section, and the line keeps the owner_os=1 and os_wait forms.
#[test]
fn boot_sched_line_names_the_os_worker_holder_of_a_section() {
    let run = compile_and_run_os_worker_harness("os_holder", C_OS_HOLDER_HARNESS);
    let stderr = String::from_utf8_lossy(&run.stderr);
    eprint!("{stderr}");
    assert!(
        run.status.success(),
        "the OS worker holder test failed (status {:?}):\nstdout:\n{}\nstderr:\n{stderr}",
        run.status,
        String::from_utf8_lossy(&run.stdout),
    );
    let lines = boot_sched_lines(&stderr);
    assert!(
        lines.iter().any(|l| l.contains(
            "waiters: 0:cs=0x16b6aa8,owner_tid=1,owner_os=1; spin pc: none; os_wait: none; os_holder: 1:start_pc=0x140005000,last_pc=0x140001234,last_import=EnterCriticalSection,last_wait_pc=0x140001456,last_wait=cs:0x16b6aa8,alive=1,exited=0,state=running,acq_pc=0x140001234"
        )),
        "no boot-sched line names the live OS holder with its pcs and flags:\n{stderr}",
    );
    assert!(
        lines.last().is_some_and(|l| l.contains(
            "waiters: 0:cs=0x16b6aa8,owner_tid=1,owner_os=1; spin pc: none; os_wait: none; os_holder: 1:start_pc=0x140005000,last_pc=0x140001234,last_import=EnterCriticalSection,last_wait_pc=0x140001456,last_wait=cs:0x16b6aa8,alive=0,exited=1,state=done,acq_pc=0x140001234"
        )),
        "the line after the holder ended does not mark it as exited:\n{stderr}",
    );
}

/// Issue #3393: an OS worker (thread 1) takes a section in a sys import and then is in four states: back in its guest code, in an OS wait for 3 ms of the virtual clock, back in the guest,
/// and in a sys import that another call entered (ss_thread_host_note) and left (ss_thread_host_leave). The boot-sched line names the phase of the holder with the ticks of that phase and
/// the counts of the sys imports entered, the OS waits and the returns to the guest.
const C_OS_HOLDER_PHASE_HARNESS: &str = r#"
#include "ss_thread.c"
#include <stdio.h>
#include <stdlib.h>

uint64_t R[16];
ss_eflags FL;
ss_xmm X[16];
_Thread_local ss_f80 ss_x87_r[8];
_Thread_local ss_x87_state ss_x87;

void ss_imp_InitializeCriticalSection(void);
void ss_imp_EnterCriticalSection(void);

#define CHECK(c) do { if (!(c)) { fprintf(stderr, "%s:%d: CHECK(%s) failed\n", __FILE__, __LINE__, #c); abort(); } } while (0)
#define OH_SECTION 0x16b6aa8u
#define OH_START 0x140005000u
#define OH_ACQ_PC 0x140001234u
#define OH_WAIT_PC 0x140001456u

static unsigned g_cb_depth = 1u;
static uint64_t oh_stack[16];
static uint8_t oh_teb[SS_TEB_SIZE];

void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "UNEXPECTED ss_stop(%s): %s\n", api ? api : "", why ? why : "");
    abort();
}
void ss_warn(const char *api, uint64_t value) { (void)api; (void)value; }
void ss_set_last_error(uint32_t code) { (void)code; }
uint64_t ss_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9) { (void)va; (void)rcx; (void)rdx; (void)r8; (void)r9; return 0; }
unsigned ss_callback_depth(void) { return g_cb_depth; }
int ss_audio_paced(void) { return 0; }

static void note(void)
{
    boot_sched_lines = 0;
    boot_sched_note(100.0);
}

int main(void)
{
    uint64_t lo = (uint64_t)(uintptr_t)oh_stack, hi = lo + sizeof oh_stack;

    memcpy(oh_teb + SS_TEB_STACKLIMIT, &lo, sizeof lo);
    memcpy(oh_teb + SS_TEB_STACKBASE, &hi, sizeof hi);
    nthr = 2;
    T[0].state = T_WAITING;
    T[0].w.kind = W_CS;
    T[0].w.api = "EnterCriticalSection";
    T[0].w.cs_addr = OH_SECTION;
    T[1].is_os = 1;
    T[1].state = T_RUNNING;
    T[1].start = OH_START;
    T[1].teb = oh_teb;
    cur = 0;
    R[1] = OH_SECTION;
    ss_imp_InitializeCriticalSection();
    cur = 1;
    ss_is_os_worker = 1;
    R[1] = OH_SECTION;
    oh_stack[8] = OH_ACQ_PC;
    R[4] = (uint64_t)(uintptr_t)&oh_stack[8];
    ss_imp_EnterCriticalSection();
    oh_stack[9] = OH_WAIT_PC;
    R[4] = (uint64_t)(uintptr_t)&oh_stack[9];
    note();
    ss_thread_os_wait_begin(SS_OS_WAIT_CS, OH_SECTION, NULL);
    ss_sys_clock_advance_to(ss_sys_clock_ticks() + 3u * SS_TICKS_PER_MS);
    note();
    ss_thread_os_wait_end();
    note();
    ss_thread_host_note("Sleep");
    note();
    ss_thread_host_leave();
    note();
    printf("ok\n");
    return 0;
}
"#;

/// Issue #3393: the boot-sched line gives the phase of the OS worker that holds a section while it waits in an OS wait (phase=wait), with the ticks of that phase and the counts.
#[test]
fn boot_sched_line_gives_the_wait_phase_of_an_os_holder() {
    let run = compile_and_run_os_worker_harness("os_holder_phase_wait", C_OS_HOLDER_PHASE_HARNESS);
    let stderr = String::from_utf8_lossy(&run.stderr);
    eprint!("{stderr}");
    assert!(
        run.status.success(),
        "the OS worker phase test failed (status {:?}):\nstdout:\n{}\nstderr:\n{stderr}",
        run.status,
        String::from_utf8_lossy(&run.stdout),
    );
    let lines = boot_sched_lines(&stderr);
    assert!(
        lines.iter().any(|l| l.contains(
            "os_holder: 1:start_pc=0x140005000,last_pc=0x140001234,last_import=EnterCriticalSection,last_wait_pc=0x140001456,last_wait=cs:0x16b6aa8,alive=1,exited=0,state=running,acq_pc=0x140001234,phase=wait,phase_ms=3,host_calls=1,wait_cnt=1,resumes=1"
        )),
        "no boot-sched line gives the OS holder in its wait with phase=wait, phase_ms, wait_cnt and resumes:\n{stderr}",
    );
}

/// Issue #3393: after a sys import returns, the boot-sched line gives the holder phase=guest with host_calls=1 and resumes=1; a later sys import gives phase=host and the name of the
/// call that is running (last_import), and its return gives phase=guest with the counts increased.
#[test]
fn boot_sched_line_gives_the_guest_and_host_phases_of_an_os_holder_after_a_sys_import_round_trip() {
    let run = compile_and_run_os_worker_harness("os_holder_phase_round_trip", C_OS_HOLDER_PHASE_HARNESS);
    let stderr = String::from_utf8_lossy(&run.stderr);
    eprint!("{stderr}");
    assert!(
        run.status.success(),
        "the OS worker phase round trip test failed (status {:?}):\nstdout:\n{}\nstderr:\n{stderr}",
        run.status,
        String::from_utf8_lossy(&run.stdout),
    );
    let lines = boot_sched_lines(&stderr);
    assert!(
        lines.iter().any(|l| l.contains(
            "os_holder: 1:start_pc=0x140005000,last_pc=0x140001234,last_import=EnterCriticalSection,last_wait_pc=0x0,last_wait=none,alive=1,exited=0,state=running,acq_pc=0x140001234,phase=guest,phase_ms=0,host_calls=1,wait_cnt=0,resumes=1"
        )),
        "no boot-sched line gives the OS holder back in its guest code after the sys import (phase=guest, host_calls=1, resumes=1):\n{stderr}",
    );
    assert!(
        lines.iter().any(|l| l.contains(
            "os_holder: 1:start_pc=0x140005000,last_pc=0x140001456,last_import=Sleep,last_wait_pc=0x140001456,last_wait=cs:0x16b6aa8,alive=1,exited=0,state=running,acq_pc=0x140001234,phase=host,phase_ms=0,host_calls=2,wait_cnt=1,resumes=2"
        )),
        "no boot-sched line gives the OS holder inside a sys import with phase=host and last_import of that call:\n{stderr}",
    );
    assert!(
        lines.last().is_some_and(|l| l.contains(
            "os_holder: 1:start_pc=0x140005000,last_pc=0x140001456,last_import=Sleep,last_wait_pc=0x140001456,last_wait=cs:0x16b6aa8,alive=1,exited=0,state=running,acq_pc=0x140001234,phase=guest,phase_ms=0,host_calls=2,wait_cnt=1,resumes=3"
        )),
        "the last boot-sched line does not give the OS holder back in its guest code with the counts increased:\n{stderr}",
    );
}

/// Issue #2970: a thread that waits for a critical section gets it within a bounded share of the holder's processor time, while ready threads spin without progress.
#[test]
fn critical_section_holder_keeps_its_share_while_a_thread_waits_for_it() {
    let run = run_native_thread_harness_output("cs_holder", "cs-holder-gets-its-share");
    let stderr = String::from_utf8_lossy(&run.stderr);
    eprint!("{stderr}");
    assert!(
        run.status.success(),
        "the holder of a section did not get its share (status {:?}):\nstdout:\n{}\nstderr:\n{stderr}",
        run.status,
        String::from_utf8_lossy(&run.stdout),
    );
    assert!(stderr.contains("cs-holder: the waiter had the section"), "{stderr}");
}

/// Issue #2999: the back edge of a spin-wait keeps the scheduler points of ss_loop_slice at depth 1, and inside a callback it gives the processor only after
/// SS_SPIN_DEEP_BACKEDGES back edges (the wiring of the spin-wait back edge, ss_hyb_spin_slice, depends on it).
#[test]
fn spin_tick_keeps_the_loop_interval_and_yields_after_the_deep_spin() {
    run_native_thread_harness("spin_interval", "spin-keeps-loop-interval");
    run_native_thread_harness("spin_deep", "spin-deep-yields-after-the-long-spin");
}

/// Issue #3451: a thread is a spinner after SS_SPIN_RUN_THRESHOLD loop slices in a row (ss_thread_is_spinner). A progress slice ends the run, and so does a wait: after the
/// wait the run counts from 0 again, so the flag stays off until the threshold is reached once more.
#[test]
fn spin_run_counts_the_loop_slices_until_a_progress_slice_or_a_wait() {
    let run = run_native_thread_harness_output("spin_run", "spin-run-counts-the-loop-slices");
    let stdout = String::from_utf8_lossy(&run.stdout);
    assert!(
        run.status.success(),
        "the spin run count failed (status {:?}):\nstdout:\n{stdout}\nstderr:\n{}",
        run.status,
        String::from_utf8_lossy(&run.stderr),
    );
    assert!(
        stdout.contains(
            "spin-run: threshold 4; spinner at the threshold 1, after a progress slice 0, right after a wait 0, below the threshold again 0, at the threshold again 1"
        ),
        "the spin run steps do not match:\n{stdout}",
    );
}

/// Issue #2515 (PIN-04): the ExitThread of the first thread and the end of a program thread that resolves to the first thread end the process. Both reach
/// ss_stop_process_end (exit status 3 in the harness), never ss_stop, so a plugin call cannot catch them.
#[test]
fn first_thread_exit_and_end_running_are_process_end_requests_not_plugin_stops() {
    let exit = run_native_thread_harness_output("first_thread_exit", "first-thread-exit");
    let stdout = String::from_utf8_lossy(&exit.stdout);
    assert_eq!(
        exit.status.code(),
        Some(3),
        "the ExitThread of the first thread must end the process:\nstdout:\n{stdout}\nstderr:\n{}",
        String::from_utf8_lossy(&exit.stderr),
    );
    assert!(
        stdout.contains("process end ExitThread: the first thread (the one that entered the guest) called ExitThread"),
        "the process-end stop of ExitThread is missing:\n{stdout}",
    );

    let end = run_native_thread_harness_output("first_thread_end_running", "first-thread-end-running");
    let stdout = String::from_utf8_lossy(&end.stdout);
    assert_eq!(
        end.status.code(),
        Some(3),
        "the end of a program thread on the first thread must end the process:\nstdout:\n{stdout}\nstderr:\n{}",
        String::from_utf8_lossy(&end.stderr),
    );
    assert!(
        stdout.contains("process end ExitProcess: the first thread would end the process"),
        "the process-end stop of ss_thread_end_running is missing:\n{stdout}",
    );
}

#[test]
fn shadow_stack_switch_refusal_names_both_threads_and_the_finished_state() {
    // ss_thread_wasm.c is compiled only for emscripten, so the diagnostic is checked on the source text.
    let runtime_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
    let source = fs::read_to_string(runtime_dir.join("ss_thread_wasm.c")).expect("read ss_thread_wasm.c");

    let transfer = c_function_body(
        &source,
        "void ss_thread_wasm_transfer(unsigned from, unsigned to, int from_done)",
    );
    assert!(
        transfer.contains("a switch to a thread that has no shadow stack region"),
        "the refusal keeps its message:\n{transfer}",
    );
    assert!(
        transfer.contains("(from thread %u to thread %u, from_done %d)\", from, to, from_done);"),
        "the refusal names from, to and from_done:\n{transfer}",
    );
}

#[test]
fn xmod_sync_checks_pending_before_wait() {
    // ss_thread_wasm.c is compiled only for emscripten, so the order of the xmod sync imports is checked on the source text.
    let runtime_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
    let source = fs::read_to_string(runtime_dir.join("ss_thread_wasm.c")).expect("read ss_thread_wasm.c");

    let body = c_function_body(&source, "int ss_xmod_sync(void)");
    let pending = body
        .find("ss_js_xmod_pending()")
        .expect("ss_xmod_sync must check ss_js_xmod_pending");
    let wait = body
        .find("ss_js_xmod_wait()")
        .expect("ss_xmod_sync must call ss_js_xmod_wait when a load is pending");
    assert!(
        pending < wait,
        "ss_xmod_sync must check ss_js_xmod_pending before it calls ss_js_xmod_wait:\n{body}",
    );
    assert!(
        body.trim_end().ends_with("return ss_js_xmod_sync();"),
        "ss_xmod_sync must end by returning ss_js_xmod_sync():\n{body}",
    );
}

/// Issue #1820: msimg32.dll (virtual module N = 46, ss_modules.c) and msimg32!AlphaBlend (ss_gdi.c). The harness links the loader and the module table, the GDI
/// and raster units, and answers the window table for a visible and a hidden window. ss_desk_wrote is defined here: it records what the compositor is told.
const C_ALPHABLEND_HARNESS: &str = r#"
#include <setjmp.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_imports.h"
#include "ss_desk.h"
#include "ss_gdc.h"
#include "ss_gdi.h"
#include "ss_load.h"
#include "ss_modules.h"
#include "ss_raster.h"
#include "ss_win.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

uint64_t R[16];
static uint64_t g_stack[16];
static uint32_t g_last_err;
static uint16_t g_wbuf[64];

static int g_expect_stop;
static jmp_buf g_stop_jmp;
static char g_stop_why[512];

static int g_desk_calls;
static uint32_t g_desk_lid;
static int64_t g_desk_rect[4];

#define WIN_VISIBLE UINT64_C(0x1001)
#define WIN_HIDDEN UINT64_C(0x1002)

void ss_stop(const char *api, const char *why)
{
    if (g_expect_stop) {
        snprintf(g_stop_why, sizeof g_stop_why, "%s: %s", api ? api : "", why ? why : "");
        longjmp(g_stop_jmp, 1);
    }
    fprintf(stderr, "UNEXPECTED ss_stop(%s): %s\n", api ? api : "", why ? why : "");
    abort();
}

void ss_warn_once(const char *api, const char *why) { (void)api; (void)why; }
void ss_warn(const char *api, uint64_t value)
{
    (void)api;
    (void)value;
}

void ss_set_last_error(uint32_t code)
{
    g_last_err = code;
}

int ss_win_api_trace_on(void)
{
    return 0;
}

uint16_t ss_w_fold(uint16_t c)
{
    return (c >= 'A' && c <= 'Z') ? (uint16_t)(c + ('a' - 'A')) : c;
}

size_t ss_w_len(const uint16_t *s)
{
    size_t n = 0;
    while (s[n]) n++;
    return n;
}

uint16_t *ss_w_read_alloc(const char *api, uint64_t guest, size_t maxlen, size_t *len)
{
    const uint16_t *s = (const uint16_t *)(uintptr_t)guest;
    size_t n = ss_w_len(s);
    uint16_t *out;

    if (n > maxlen) ss_stop(api, "too long");
    out = (uint16_t *)malloc((n + 1u) * sizeof(uint16_t));
    CHECK(out != NULL);
    memcpy(out, s, (n + 1u) * sizeof(uint16_t));
    if (len) *len = n;
    return out;
}

/* The response-table row of msimg32!AlphaBlend. ss_wasmgen emits the same row (the name and the function) with the pseudo-VA of its position in TABLE; the test needs a row, not that VA. */
const ss_resp_entry ss_resp_table[] = {
    { "msimg32.dll", "AlphaBlend", UINT64_C(0x7FF9000003E0), ss_imp_AlphaBlend },
};
const uint64_t ss_resp_count = 1;

/* The compositor's side: ss_raster.c reports a written rectangle of a window's surface here. */
void ss_desk_wrote(uint32_t lid, int64_t x0, int64_t y0, int64_t x1, int64_t y1)
{
    g_desk_calls++;
    g_desk_lid = lid;
    g_desk_rect[0] = x0;
    g_desk_rect[1] = y0;
    g_desk_rect[2] = x1;
    g_desk_rect[3] = y1;
}

/* The window table: WIN_VISIBLE is 2 x 1 and visible (lid 3), WIN_HIDDEN is 2 x 1 and not visible (lid 4); the desktop is 8 x 8. */
int ss_win_dc_query(uint64_t hwnd, ss_win_dcq *out)
{
    uint32_t lid;

    memset(out, 0, sizeof *out);
    if (hwnd == SS_DESKTOP_HANDLE) {
        out->root = hwnd;
        out->root_cx = out->cx = 8;
        out->root_cy = out->cy = 8;
        out->visible = 1;
        return 1;
    }
    if (hwnd != WIN_VISIBLE && hwnd != WIN_HIDDEN) return 0;
    lid = hwnd == WIN_VISIBLE ? 3u : 4u;
    out->root = hwnd;
    out->lid = out->root_lid = lid;
    out->root_cx = out->cx = 2;
    out->root_cy = out->cy = 1;
    out->clip_r = 2;
    out->clip_b = 1;
    out->visible = hwnd == WIN_VISIBLE;
    return 1;
}

int ss_win_dc_query_ex(uint64_t hwnd, uint32_t dcx, ss_win_dcq *out)
{
    (void)dcx;
    return ss_win_dc_query(hwnd, out);
}

static uint64_t wstr(const char *s)
{
    size_t n = strlen(s), i;

    for (i = 0; i <= n; i++) g_wbuf[i] = (uint16_t)s[i];
    return (uint64_t)(uintptr_t)g_wbuf;
}

static uint32_t bgrx(uint32_t b, uint32_t g, uint32_t r, uint32_t x)
{
    return b | (g << 8) | (r << 16) | (x << 24);
}

static void put_px(const ss_rsurf *v, uint32_t x, uint32_t y, uint32_t px)
{
    memcpy(ss_r_row(v, y) + 4u * (size_t)x, &px, 4);
}

static uint32_t get_px(const ss_rsurf *v, uint32_t x, uint32_t y)
{
    uint32_t px;

    memcpy(&px, ss_r_row(v, y) + 4u * (size_t)x, 4);
    return px;
}

/* A memory DC with a w x h bitmap of the screen format selected into it; its pixels in *view. */
static uint64_t mem_dc_with_bitmap(uint32_t w, uint32_t h, ss_rsurf *view)
{
    uint64_t screen, mem, bmp;

    R[1] = 0;
    ss_imp_GetDC();
    screen = R[0];
    CHECK(screen != 0u);
    R[1] = 0;
    ss_imp_CreateCompatibleDC();
    mem = R[0];
    CHECK(mem != 0u);
    R[1] = screen;
    R[2] = w;
    R[8] = h;
    ss_imp_CreateCompatibleBitmap();
    bmp = R[0];
    CHECK(bmp != 0u);
    R[1] = mem;
    R[2] = bmp;
    ss_imp_SelectObject();
    CHECK(ss_gdi_memdc_surface(mem, view) == 1);
    CHECK(view->bpp == 32u);
    return mem;
}

/* A 1 x 1 BI_RGB DIB section (BITMAPINFOHEADER followed by no colour table). */
static uint64_t mem_dc_with_dib(uint32_t bpp, ss_rsurf *view)
{
    uint32_t bmi[10] = { 40, 1, 1, 1u | (bpp << 16) };
    uint64_t mem, bmp, bits = 0;

    R[1] = 0;
    ss_imp_CreateCompatibleDC();
    mem = R[0];
    g_stack[5] = g_stack[6] = 0;
    R[4] = (uint64_t)(uintptr_t)g_stack;
    R[1] = mem;
    R[2] = (uint64_t)(uintptr_t)bmi;
    R[8] = 0;
    R[9] = (uint64_t)(uintptr_t)&bits;
    ss_imp_CreateDIBSection();
    bmp = R[0];
    CHECK(bmp != 0 && bits != 0);
    R[1] = mem;
    R[2] = bmp;
    ss_imp_SelectObject();
    CHECK(ss_gdi_memdc_surface(mem, view) == 1);
    CHECK(view->bpp == bpp);
    return mem;
}

/* ss_imp_AlphaBlend with the Microsoft x64 convention: arguments 1-4 in rcx, rdx, r8, r9; arguments 5-11 at g_stack[5..11] (ss_arg(n) reads [R[4] + 0x28 + 8 * (n - 5)]). */
static int32_t alpha_blend(uint64_t hdst, int32_t xd, int32_t yd, int32_t wd, int32_t hd, uint64_t hsrc, int32_t xs, int32_t ys, int32_t ws, int32_t hs,
                           uint32_t op, uint32_t flags, uint32_t sca, uint32_t afmt)
{
    g_stack[5] = (uint32_t)hd;
    g_stack[6] = hsrc;
    g_stack[7] = (uint32_t)xs;
    g_stack[8] = (uint32_t)ys;
    g_stack[9] = (uint32_t)ws;
    g_stack[10] = (uint32_t)hs;
    g_stack[11] = op | (flags << 8) | (sca << 16) | (afmt << 24);
    R[4] = (uint64_t)(uintptr_t)g_stack;
    R[1] = hdst;
    R[2] = (uint32_t)xd;
    R[8] = (uint32_t)yd;
    R[9] = (uint32_t)wd;
    ss_imp_AlphaBlend();
    return (int32_t)(uint32_t)R[0];
}

static void suite_module(void)
{
    uint64_t h, va;

    R[1] = wstr("msimg32.dll");
    ss_imp_LoadLibraryW();
    h = R[0];
    CHECK(h != 0u);
    R[1] = wstr("msimg32.dll");
    ss_imp_LoadLibraryW();
    CHECK(R[0] == h);

    R[1] = h;
    R[2] = (uint64_t)(uintptr_t)"AlphaBlend";
    ss_imp_GetProcAddress();
    va = R[0];
    CHECK(va != 0u);
    CHECK(va == ss_resp_table[0].va);

    R[1] = h;
    R[2] = (uint64_t)(uintptr_t)"NoSuchExport";
    ss_imp_GetProcAddress();
    CHECK(R[0] == 0u);

    /* propsys.dll stays absent (ss_load_absent[] keeps it) */
    R[1] = wstr("propsys.dll");
    ss_imp_LoadLibraryW();
    CHECK(R[0] == 0u);
}

static void suite_pixels(void)
{
    ss_rsurf dv, sv, dv2, sv2, dib32, dib24;
    uint64_t dst = mem_dc_with_bitmap(2, 1, &dv);
    uint64_t src = mem_dc_with_bitmap(2, 1, &sv);
    uint64_t dst2 = mem_dc_with_bitmap(4, 1, &dv2);
    uint64_t src2 = mem_dc_with_bitmap(2, 1, &sv2);
    uint64_t dst32 = mem_dc_with_dib(32, &dib32);
    uint64_t dst24 = mem_dc_with_dib(24, &dib24);

    /* SourceConstantAlpha 128, no per-pixel alpha: Dst = (Src * 128 + Dst * 127) / 255 per colour byte: 255 over 0 gives 128, 0 over 255 gives 127. */
    put_px(&sv, 0, 0, bgrx(255, 255, 255, 0));
    put_px(&sv, 1, 0, bgrx(0, 0, 0, 0));
    put_px(&dv, 0, 0, bgrx(0, 0, 0, 0x5A));
    put_px(&dv, 1, 0, bgrx(255, 255, 255, 0x5A));
    CHECK(alpha_blend(dst, 0, 0, 2, 1, src, 0, 0, 2, 1, 0, 0, 128, 0) == 1);
    CHECK(get_px(&dv, 0, 0) == bgrx(128, 128, 128, 0x5A));
    CHECK(get_px(&dv, 1, 0) == bgrx(127, 127, 127, 0x5A));

    /* AC_SRC_ALPHA (premultiplied), SCA 255: source B 0x40, G 0, R 0x80 with A 0x80 over D = (0x10, 0x20, 0x30): Dst = Src + (1 - A) * Dst = 72.46, 16.44, 152.4, rounded: 0x48, 0x10, 0x98. */
    put_px(&sv, 0, 0, bgrx(0x40, 0x00, 0x80, 0x80));
    put_px(&dv, 0, 0, bgrx(0x10, 0x20, 0x30, 0x5A));
    CHECK(alpha_blend(dst, 0, 0, 1, 1, src, 0, 0, 1, 1, 0, 0, 255, 1) == 1);
    CHECK(get_px(&dv, 0, 0) == bgrx(0x48, 0x10, 0x98, 0x5A));

    /* AC_SRC_ALPHA with SCA 128 over Dst 0: the source is scaled first (colour 255 * 128 / 255 = 128, A = 128), so Dst = 128 and the fourth byte of Dst is kept. */
    put_px(&sv, 0, 0, bgrx(255, 255, 255, 255));
    put_px(&dv, 0, 0, bgrx(0, 0, 0, 0x5A));
    CHECK(alpha_blend(dst, 0, 0, 1, 1, src, 0, 0, 1, 1, 0, 0, 128, 1) == 1);
    CHECK(get_px(&dv, 0, 0) == bgrx(128, 128, 128, 0x5A));

    /* Combined alpha: A = (128 * 128 / 255) + 64 * (1 - 128 * 128 / 65025), rounded to 112. */
    put_px(&sv, 0, 0, bgrx(64, 32, 16, 128));
    put_px(&dib32, 0, 0, bgrx(0, 0, 0, 64));
    CHECK(alpha_blend(dst32, 0, 0, 1, 1, src, 0, 0, 1, 1, 0, 0, 128, 1) == 1);
    CHECK(get_px(&dib32, 0, 0) == bgrx(32, 16, 8, 112));

    /* Without AC_SRC_ALPHA, a source with no alpha channel is opaque before SCA. */
    put_px(&dib32, 0, 0, bgrx(0, 0, 0, 64));
    CHECK(alpha_blend(dst32, 0, 0, 1, 1, src, 0, 0, 1, 1, 0, 0, 128, 0) == 1);
    CHECK(get_px(&dib32, 0, 0) == bgrx(32, 16, 8, 160));

    /* The same premultiplied source converts to a 24-bit destination without touching row padding. */
    dib24.bits[3] = 0x5A;
    CHECK(alpha_blend(dst24, 0, 0, 1, 1, src, 0, 0, 1, 1, 0, 0, 128, 1) == 1);
    CHECK(dib24.bits[0] == 32 && dib24.bits[1] == 16 && dib24.bits[2] == 8 && dib24.bits[3] == 0x5A);

    /* Stretch (COLORONCOLOR; CHOICE: destination column i reads source column i * wSrc / wDest): 2 source columns on 4 destination columns, so columns 0 and 1 read source 0 and columns 2 and 3 read source 1. */
    put_px(&sv2, 0, 0, bgrx(0x10, 0x10, 0x10, 0));
    put_px(&sv2, 1, 0, bgrx(0xE0, 0xE0, 0xE0, 0));
    CHECK(alpha_blend(dst2, 0, 0, 4, 1, src2, 0, 0, 2, 1, 0, 0, 255, 0) == 1);
    CHECK(get_px(&dv2, 0, 0) == bgrx(0x10, 0x10, 0x10, 0));
    CHECK(get_px(&dv2, 1, 0) == bgrx(0x10, 0x10, 0x10, 0));
    CHECK(get_px(&dv2, 2, 0) == bgrx(0xE0, 0xE0, 0xE0, 0));
    CHECK(get_px(&dv2, 3, 0) == bgrx(0xE0, 0xE0, 0xE0, 0));
}

static void suite_damage(void)
{
    ss_rsurf sv;
    uint64_t src = mem_dc_with_bitmap(2, 1, &sv);
    uint64_t vis, hidden, discarded;

    R[1] = WIN_VISIBLE;
    ss_imp_GetDC();
    vis = R[0];
    CHECK(vis != 0u);
    R[1] = WIN_HIDDEN;
    ss_imp_GetDC();
    hidden = R[0];
    CHECK(hidden != 0u);

    /* the pixels written into a visible window's surface are reported to the compositor: the written rectangle, of that window (ss_raster_wrote -> ss_desk_wrote) */
    put_px(&sv, 0, 0, bgrx(0x10, 0x20, 0x30, 0));
    put_px(&sv, 1, 0, bgrx(0x40, 0x50, 0x60, 0));
    g_desk_calls = 0;
    CHECK(alpha_blend(vis, 0, 0, 2, 1, src, 0, 0, 2, 1, 0, 0, 255, 0) == 1);
    CHECK(g_desk_calls >= 1);
    CHECK(g_desk_lid == 3u);
    CHECK(g_desk_rect[0] == 0 && g_desk_rect[1] == 0 && g_desk_rect[2] == 2 && g_desk_rect[3] == 1);

    /* a window that is not visible discards the call (counted) and reports nothing */
    discarded = ss_raster_discarded_count();
    g_desk_calls = 0;
    CHECK(alpha_blend(hidden, 0, 0, 2, 1, src, 1, 0, 2, 1, 0, 0, 255, 0) == 0);
    CHECK(ss_raster_discarded_count() == discarded);
    CHECK(alpha_blend(hidden, 0, 0, 2, 1, src, 0, 0, 2, 1, 0, 0, 255, 0) == 1);
    CHECK(ss_raster_discarded_count() == discarded + 1u);
    CHECK(g_desk_calls == 0);
}

static void suite_stops(void)
{
    ss_rsurf dv, sv;
    uint64_t dst = mem_dc_with_bitmap(2, 1, &dv);
    uint64_t src = mem_dc_with_bitmap(2, 1, &sv);
    uint64_t mono;

    /* FALSE with ERROR_INVALID_PARAMETER (CHOICE): BlendFlags not zero, BlendOp not AC_SRC_OVER, a negative width, a source rectangle outside the source, the same surface with overlapping rectangles */
    CHECK(alpha_blend(dst, 0, 0, 2, 1, src, 0, 0, 2, 1, 0, 1, 255, 0) == 0);
    CHECK(g_last_err == 87u);
    CHECK(alpha_blend(dst, 0, 0, 2, 1, src, 0, 0, 2, 1, 1, 0, 255, 0) == 0);
    CHECK(alpha_blend(dst, 0, 0, -1, 1, src, 0, 0, 2, 1, 0, 0, 255, 0) == 0);
    CHECK(alpha_blend(dst, 0, 0, 2, 1, src, 1, 0, 2, 1, 0, 0, 255, 0) == 0);
    CHECK(alpha_blend(dst, 0, 0, 1, 1, dst, 0, 0, 1, 1, 0, 0, 255, 0) == 0);

    /* AC_SRC_ALPHA needs a 32-bit source: a fresh memory DC has a 1-bit placeholder bitmap */
    R[1] = 0;
    ss_imp_CreateCompatibleDC();
    mono = R[0];
    CHECK(mono != 0u);
    CHECK(alpha_blend(dst, 0, 0, 1, 1, mono, 0, 0, 1, 1, 0, 0, 255, 1) == 0);

    /* an AlphaFormat bit that the pages do not define stops by name */
    g_expect_stop = 1;
    if (setjmp(g_stop_jmp) == 0) {
        (void)alpha_blend(dst, 0, 0, 1, 1, src, 0, 0, 1, 1, 0, 0, 255, 2);
        CHECK(0 && "expected ss_stop for AlphaFormat 2");
    }
    g_expect_stop = 0;
    CHECK(strstr(g_stop_why, "AlphaBlend") != NULL);
    CHECK(strstr(g_stop_why, "AlphaFormat") != NULL);
}

int main(int argc, char **argv)
{
    const char *suite = argc > 1 ? argv[1] : "";

    if (strcmp(suite, "module") == 0) suite_module();
    else if (strcmp(suite, "pixels") == 0) suite_pixels();
    else if (strcmp(suite, "damage") == 0) suite_damage();
    else if (strcmp(suite, "stops") == 0) suite_stops();
    else {
        fprintf(stderr, "unknown suite `%s`\n", suite);
        return 2;
    }
    return 0;
}
"#;

fn run_alphablend_suite(suite: &str) {
    let runtime_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
    let base = env::temp_dir().join(format!("ss_alphablend_{}_{suite}", std::process::id()));
    let c_path = base.with_extension("c");
    let bin_path = base.with_extension("bin");
    let _cleanup = TempFiles(vec![c_path.clone(), bin_path.clone()]);

    fs::write(&c_path, C_ALPHABLEND_HARNESS).expect("write C AlphaBlend harness");
    let compile = Command::new("cc")
        .args(["-std=gnu11", "-O2", "-Wall", "-Wextra", "-Werror"])
        .arg(format!("-I{}", runtime_dir.display()))
        .arg(&c_path)
        .arg(runtime_dir.join("ss_gdc.c"))
        .arg(runtime_dir.join("ss_gdi.c"))
        .arg(runtime_dir.join("ss_raster.c"))
        .arg(runtime_dir.join("ss_load.c"))
        .arg(runtime_dir.join("ss_modules.c"))
        .arg("-lm")
        .arg("-o")
        .arg(&bin_path)
        .output()
        .expect("invoke cc to compile AlphaBlend test");
    assert!(
        compile.status.success(),
        "cc failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        compile.status,
        String::from_utf8_lossy(&compile.stdout),
        String::from_utf8_lossy(&compile.stderr),
    );

    let run = Command::new(&bin_path)
        .arg(suite)
        .output()
        .expect("run compiled AlphaBlend test");
    assert!(
        run.status.success(),
        "AlphaBlend `{suite}` test failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        run.status,
        String::from_utf8_lossy(&run.stdout),
        String::from_utf8_lossy(&run.stderr),
    );
}

#[test]
fn gdi_alphablend_msimg32_module_answers_alphablend() {
    run_alphablend_suite("module");
}

#[test]
fn gdi_alphablend_composes_pixels_by_blendfunction() {
    run_alphablend_suite("pixels");
}

#[test]
fn gdi_alphablend_reports_the_written_rectangle_to_the_compositor() {
    run_alphablend_suite("damage");
}

#[test]
fn gdi_alphablend_failures_and_stops_by_name() {
    run_alphablend_suite("stops");
}

/// Issue #2139: the window menu of a window (user32!GetSystemMenu, user32!DeleteMenu; ss_win.c, decision 0119, PROVISIONAL). The harness
/// links ss_win.c and ss_class.c (RegisterClassW). The other symbols that ss_win.c references are weak there (a link without them still links),
/// and the window paths tested here do not reach them; the strong ones that remain are answered below.
const C_SYSMENU_HARNESS: &str = r#"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_callback.h"
#include "ss_dispatch.h"
#include "ss_modules.h"
#include "ss_class.h"
#include "ss_win.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

#define SYS_WS_CAPTION 0x00C00000u

uint64_t R[16];
static _Alignas(16) uint64_t gstack[512];
static uint16_t class_name[] = { 'S', 'Y', 'S', 0 };

void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "UNEXPECTED ss_stop(%s): %s\n", api ? api : "", why ? why : "");
    abort();
}

void ss_warn(const char *api, uint64_t value)
{
    (void)api;
    (void)value;
}

void ss_set_last_error(uint32_t code)
{
    (void)code;
}

unsigned ss_callback_depth(void)
{
    return 0;
}

const uint64_t ss_dispatch_count = 0;
const ss_fn_entry ss_dispatch_table[1] = { { 0 } };

/* The guest's window procedure: WM_NCCREATE answers TRUE; WM_NCCALCSIZE and WM_CREATE answer 0 (rdx is the message). */
uint64_t ss_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9)
{
    (void)va;
    (void)rcx;
    (void)r8;
    (void)r9;
    return rdx == 0x0081u ? 1u : 0u;
}

/* ss_class.c needs the ASCII case folding and the comparison of ss_env.c (copied, as in the class suite above). */
uint16_t ss_w_fold(uint16_t c)
{
    return (c >= 'A' && c <= 'Z') ? (uint16_t)(c + ('a' - 'A')) : c;
}

int ss_w_icmp(const uint16_t *a, size_t an, const uint16_t *b, size_t bn)
{
    size_t i, n = an < bn ? an : bn;

    for (i = 0; i < n; i++) {
        uint16_t x = ss_w_fold(a[i]), y = ss_w_fold(b[i]);

        if (x != y) return x < y ? -1 : 1;
    }
    return an < bn ? -1 : (an > bn ? 1 : 0);
}

static void register_sys_class(void)
{
    uint8_t wc[SS_CLASS_WNDCLASSW_SIZE];
    uint32_t style = 0x0003u;
    uint64_t proc = 0x405000u, hinst = SS_EXE_HANDLE, nameptr = (uint64_t)(uintptr_t)class_name;

    memset(wc, 0, sizeof wc);
    memcpy(wc + 0, &style, 4);
    memcpy(wc + 8, &proc, 8);
    memcpy(wc + 24, &hinst, 8);
    memcpy(wc + 64, &nameptr, 8);
    R[1] = (uint64_t)(uintptr_t)wc;
    ss_imp_RegisterClassW();
    CHECK(R[0] != 0u);
}

/* user32!CreateWindowExW: dwExStyle 0, the class, no name, dwStyle `style`; x, y, nWidth, nHeight 0, no parent, no menu, the lifted DLL, no creation parameter.
 * The arguments from the fifth on are on the guest stack at sp + 0x28 + 8 * (n - 5). */
static uint64_t create_window(uint32_t style)
{
    uint64_t sp = (uint64_t)(uintptr_t)&gstack[256];
    uint64_t *a = (uint64_t *)(uintptr_t)sp;

    memset(gstack, 0, sizeof gstack);
    a[11] = SS_EXE_HANDLE;
    R[1] = 0;
    R[2] = (uint64_t)(uintptr_t)class_name;
    R[4] = sp;
    R[8] = 0;
    R[9] = style;
    ss_imp_CreateWindowExW();
    CHECK(R[0] != 0u);
    return R[0];
}

/* A window without WS_SYSMENU (WS_POPUP) has a window menu: the six items, one handle, DeleteMenu of SC_CLOSE (uFlags MF_BYCOMMAND) is TRUE,
 * and bRevert TRUE puts the six items back and returns NULL. */
static void suite_nosysmenu(void)
{
    uint64_t h, m;

    register_sys_class();
    h = create_window(0x80000000u);
    CHECK((0x80000000u & SS_WS_SYSMENU) == 0u);

    R[1] = h;
    R[2] = 0;
    ss_imp_GetSystemMenu();
    m = R[0];
    CHECK(m != 0u);
    CHECK(ss_win_menu_items(h) == 0x3F);

    R[1] = m;
    R[2] = SS_SC_CLOSE;
    R[8] = SS_MF_BYCOMMAND;
    ss_imp_DeleteMenu();
    CHECK(R[0] == 1u);
    CHECK(ss_win_menu_items(h) == 0x2F);

    R[1] = h;
    R[2] = 1;
    ss_imp_GetSystemMenu();
    CHECK(R[0] == 0u);
    CHECK(ss_win_menu_items(h) == 0x3F);
}

/* A window with WS_SYSMENU keeps its answer: the handle of its menu (the same handle on the second call) and, with bRevert TRUE, NULL. */
static void suite_sysmenu(void)
{
    uint64_t h, m;

    register_sys_class();
    h = create_window(SYS_WS_CAPTION | SS_WS_SYSMENU);

    R[1] = h;
    R[2] = 0;
    ss_imp_GetSystemMenu();
    m = R[0];
    CHECK(m == SS_MENU_HANDLE_BASE + (uint64_t)SS_WIN_HANDLE_STEP * ((h - SS_WIN_HANDLE_BASE) / SS_WIN_HANDLE_STEP));

    R[1] = h;
    R[2] = 0;
    ss_imp_GetSystemMenu();
    CHECK(R[0] == m);
    CHECK(ss_win_menu_items(h) == 0x3F);

    R[1] = h;
    R[2] = 1;
    ss_imp_GetSystemMenu();
    CHECK(R[0] == 0u);
    CHECK(ss_win_menu_items(h) == 0x3F);
}

int main(int argc, char **argv)
{
    const char *suite = argc > 1 ? argv[1] : "";

    if (strcmp(suite, "nosysmenu") == 0) suite_nosysmenu();
    else if (strcmp(suite, "sysmenu") == 0) suite_sysmenu();
    else {
        fprintf(stderr, "unknown suite `%s`\n", suite);
        return 2;
    }
    return 0;
}
"#;

fn run_sysmenu_suite(suite: &str) {
    let runtime_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
    let base = env::temp_dir().join(format!("ss_sysmenu_{}_{suite}", std::process::id()));
    let c_path = base.with_extension("c");
    let bin_path = base.with_extension("bin");
    let _cleanup = TempFiles(vec![c_path.clone(), bin_path.clone()]);

    fs::write(&c_path, C_SYSMENU_HARNESS).expect("write C window menu harness");
    let compile = Command::new("cc")
        .args([
            "-std=gnu11",
            "-O2",
            "-Wall",
            "-Wextra",
            "-Werror",
            // ss_win.c compares an int with a size_t at two lines (356, 8083); the product build does not pass -Wextra.
            "-Wno-sign-compare",
        ])
        .arg(format!("-I{}", runtime_dir.display()))
        .arg(&c_path)
        .arg(runtime_dir.join("ss_win.c"))
        .arg(runtime_dir.join("ss_class.c"))
        .arg("-lm")
        .arg("-o")
        .arg(&bin_path)
        .output()
        .expect("invoke cc to compile window menu test");
    assert!(
        compile.status.success(),
        "cc failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        compile.status,
        String::from_utf8_lossy(&compile.stdout),
        String::from_utf8_lossy(&compile.stderr),
    );

    let run = Command::new(&bin_path)
        .arg(suite)
        .output()
        .expect("run compiled window menu test");
    assert!(
        run.status.success(),
        "window menu `{suite}` test failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        run.status,
        String::from_utf8_lossy(&run.stdout),
        String::from_utf8_lossy(&run.stderr),
    );
}

#[test]
fn getsystemmenu_without_ws_sysmenu_answers_a_window_menu() {
    run_sysmenu_suite("nosysmenu");
}

#[test]
fn getsystemmenu_with_ws_sysmenu_keeps_its_answer() {
    run_sysmenu_suite("sysmenu");
}

/// Issue #2303 (the menu bar's strings in the window table): the TNewMenu row of ss_win_child_lines carries the texts of the menu items that AppendMenuW,
/// InsertMenuW and InsertMenuItemW put into the menus (ss_crash1_menu.c ss_crash1_menu_each_text), after its own text, in UTF-8, with a cap. The harness links
/// ss_win.c, ss_class.c and ss_crash1_menu.c, and prints the child lines of the window table; the tests read the rows from that output.
const C_MENU_ROW_HARNESS: &str = r#"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_callback.h"
#include "ss_dispatch.h"
#include "ss_modules.h"
#include "ss_class.h"
#include "ss_win.h"
#include "ss_crash1_menu.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

#define MF_POPUP_FLAG 0x10u
#define MF_BYPOSITION_FLAG 0x400u
#define WS_CHILD_FLAG 0x40000000u

unsigned ss_win_child_lines(char *out, size_t cap);

uint64_t R[16];
static _Alignas(16) uint64_t gstack[512];

static const uint16_t cls_top[] = u"TTop";
static const uint16_t cls_bar[] = u"TNewMenu";
static const uint16_t cls_other[] = u"TOther";
static const uint16_t ja_edit[] = u"\u7DE8\u96C6";

void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "UNEXPECTED ss_stop(%s): %s\n", api ? api : "", why ? why : "");
    abort();
}

void ss_warn(const char *api, uint64_t value)
{
    (void)api;
    (void)value;
}

void ss_set_last_error(uint32_t code)
{
    (void)code;
}

unsigned ss_callback_depth(void)
{
    return 0;
}

const uint64_t ss_dispatch_count = 0;
const ss_fn_entry ss_dispatch_table[1] = { { 0 } };

uint64_t ss_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9)
{
    (void)va;
    (void)rcx;
    (void)r8;
    (void)r9;
    return rdx == 0x0081u ? 1u : 0u;
}

uint16_t ss_w_fold(uint16_t c)
{
    return (c >= 'A' && c <= 'Z') ? (uint16_t)(c + ('a' - 'A')) : c;
}

int ss_w_icmp(const uint16_t *a, size_t an, const uint16_t *b, size_t bn)
{
    size_t i, n = an < bn ? an : bn;

    for (i = 0; i < n; i++) {
        uint16_t x = ss_w_fold(a[i]), y = ss_w_fold(b[i]);

        if (x != y) return x < y ? -1 : 1;
    }
    return an < bn ? -1 : (an > bn ? 1 : 0);
}

uint16_t *ss_w_read_alloc(const char *api, uint64_t guest, size_t maxlen, size_t *len)
{
    const uint16_t *s = (const uint16_t *)(uintptr_t)guest;
    size_t n = 0;
    uint16_t *out;

    while (s[n]) n++;
    if (n > maxlen) ss_stop(api, "too long");
    out = malloc((n + 1u) * sizeof *out);
    CHECK(out != NULL);
    memcpy(out, s, (n + 1u) * sizeof *out);
    if (len) *len = n;
    return out;
}

static void register_class(const uint16_t *name)
{
    uint8_t wc[SS_CLASS_WNDCLASSW_SIZE];
    uint32_t style = 0x0003u;
    uint64_t proc = 0x405000u, hinst = SS_EXE_HANDLE, nameptr = (uint64_t)(uintptr_t)name;

    memset(wc, 0, sizeof wc);
    memcpy(wc + 0, &style, 4);
    memcpy(wc + 8, &proc, 8);
    memcpy(wc + 24, &hinst, 8);
    memcpy(wc + 64, &nameptr, 8);
    R[1] = (uint64_t)(uintptr_t)wc;
    ss_imp_RegisterClassW();
    CHECK(R[0] != 0u);
}

/* user32!CreateWindowExW: the arguments from the fifth on are on the guest stack (see the window menu harness); a window of class `cls`, name `name` (NULL for none), style `style`, parent `parent`. */
static uint64_t create_window(const uint16_t *cls, const uint16_t *name, uint32_t style, uint64_t parent)
{
    uint64_t sp = (uint64_t)(uintptr_t)&gstack[256];
    uint64_t *a = (uint64_t *)(uintptr_t)sp;

    memset(gstack, 0, sizeof gstack);
    a[9] = parent;
    a[11] = SS_EXE_HANDLE;
    R[1] = 0;
    R[2] = (uint64_t)(uintptr_t)cls;
    R[4] = sp;
    R[8] = (uint64_t)(uintptr_t)name;
    R[9] = style;
    ss_imp_CreateWindowExW();
    CHECK(R[0] != 0u);
    return R[0];
}

static uint64_t menu_new(int popup)
{
    if (popup) ss_imp_CreatePopupMenu();
    else ss_imp_CreateMenu();
    CHECK(R[0] != 0u);
    return R[0];
}

/* AppendMenuW(menu, flags, id, text) */
static void append(uint64_t menu, uint64_t flags, uint64_t id, const uint16_t *text)
{
    R[1] = menu;
    R[2] = flags;
    R[8] = id;
    R[9] = (uint64_t)(uintptr_t)text;
    ss_imp_AppendMenuW();
    CHECK(R[0] == 1u);
}

/* InsertMenuW(menu, pos, flags, id, text): the text is the fifth argument, on the guest stack */
static void insert(uint64_t menu, uint64_t pos, uint64_t flags, uint64_t id, const uint16_t *text)
{
    uint64_t sp = (uint64_t)(uintptr_t)&gstack[256];
    uint64_t *a = (uint64_t *)(uintptr_t)sp;

    a[5] = (uint64_t)(uintptr_t)text;
    R[1] = menu;
    R[2] = pos;
    R[4] = sp;
    R[8] = flags;
    R[9] = id;
    ss_imp_InsertMenuW();
    CHECK(R[0] == 1u);
}

/* InsertMenuItemW(menu, item, bypos, lpmii): a MENUITEMINFOW of 80 bytes with MIIM_ID and MIIM_STRING (the type is MFT_STRING, 0) */
static void insert_item(uint64_t menu, uint32_t item, uint32_t bypos, uint32_t id, const uint16_t *text)
{
    uint8_t mi[80];
    uint32_t cb = 80u, mask = 0x42u;
    uint64_t typedata = (uint64_t)(uintptr_t)text;

    memset(mi, 0, sizeof mi);
    memcpy(mi + 0, &cb, 4);
    memcpy(mi + 4, &mask, 4);
    memcpy(mi + 16, &id, 4);
    memcpy(mi + 56, &typedata, 8);
    R[1] = menu;
    R[2] = item;
    R[8] = bypos;
    R[9] = (uint64_t)(uintptr_t)mi;
    ss_imp_InsertMenuItemW();
    CHECK(R[0] == 1u);
}

static void print_child_lines(void)
{
    static char out[65536];
    unsigned c = ss_win_child_lines(out, sizeof out);

    CHECK(c >= 1u);
    fputs(out, stdout);
}

/* A menu bar (CreateMenu) with the popups File (New, then Open inserted at 0, then Save inserted at 1) and 編集 (Undo, then "Cut|Copy": the bar becomes '?'),
 * a TNewMenu child named Bar, and a TOther child named Other: the TNewMenu row is "Bar|File|編集|Open|Save|New|Undo|Cut?Copy" (the menus in creation order, the items in order), the TOther row is unchanged. */
static void suite_items(void)
{
    uint64_t top, bar, hfile, hedit;

    register_class(cls_top);
    register_class(cls_bar);
    register_class(cls_other);
    top = create_window(cls_top, NULL, 0u, 0u);
    bar = menu_new(0);
    hfile = menu_new(1);
    hedit = menu_new(1);
    append(bar, MF_POPUP_FLAG, hfile, u"File");
    append(bar, MF_POPUP_FLAG, hedit, ja_edit);
    append(hfile, 0u, 101u, u"New");
    insert(hfile, 0u, MF_BYPOSITION_FLAG, 102u, u"Open");
    insert_item(hfile, 1u, 1u, 103u, u"Save");
    append(hedit, 0u, 201u, u"Undo");
    append(hedit, 0u, 202u, u"Cut|Copy");
    create_window(cls_bar, u"Bar", WS_CHILD_FLAG, top);
    create_window(cls_other, u"Other", WS_CHILD_FLAG, top);
    print_child_lines();
}

/* The menu bar has the popups "Long" and "Big"; the popup "Long" has one item of 200 CJK characters (600 bytes: cut to 85 whole characters, 255 bytes), and "Big" has 60 items of 38 bytes.
 * The TNewMenu row takes the items in the order of the menus and holds the whole ones that fit in 1024 bytes, and no more; the TOther child that follows keeps its text. */
static void suite_cap(void)
{
    uint64_t top, bar, hlong, hbig;
    uint16_t long_text[201], w[64];
    char ascii[64];
    uint32_t i;
    size_t k;

    register_class(cls_top);
    register_class(cls_bar);
    register_class(cls_other);
    top = create_window(cls_top, NULL, 0u, 0u);
    bar = menu_new(0);
    hlong = menu_new(1);
    hbig = menu_new(1);
    append(bar, MF_POPUP_FLAG, hlong, u"Long");
    append(bar, MF_POPUP_FLAG, hbig, u"Big");
    for (k = 0; k < 200; k++) long_text[k] = (uint16_t)(0x4E00u + k);
    long_text[200] = 0;
    append(hlong, 0u, 1u, long_text);
    for (i = 0; i < 60; i++) {
        snprintf(ascii, sizeof ascii, "item%02u", (unsigned)i);
        memset(ascii + 6, 'x', 32u);
        ascii[38] = 0;
        for (k = 0; k < 39; k++) w[k] = (uint16_t)(unsigned char)ascii[k];
        append(hbig, 0u, 300u + i, w);
    }
    create_window(cls_bar, u"", WS_CHILD_FLAG, top);
    create_window(cls_other, u"Other", WS_CHILD_FLAG, top);
    print_child_lines();
}

/* The names of a child window and of the menu bar are 300 units long: the rows keep their own text at 256 units (SS_WIN_TEXT_MAX_UNITS), as before; the menu bar row takes its items after that text. */
static void suite_longname(void)
{
    uint64_t top, bar, hfile;
    uint16_t long_other[301], long_bar[301];
    uint32_t i;

    register_class(cls_top);
    register_class(cls_bar);
    register_class(cls_other);
    top = create_window(cls_top, NULL, 0u, 0u);
    bar = menu_new(0);
    hfile = menu_new(1);
    append(bar, MF_POPUP_FLAG, hfile, u"File");
    append(hfile, 0u, 101u, u"New");
    for (i = 0; i < 300; i++) {
        long_other[i] = 'o';
        long_bar[i] = 'b';
    }
    long_other[300] = 0;
    long_bar[300] = 0;
    create_window(cls_other, long_other, WS_CHILD_FLAG, top);
    create_window(cls_bar, long_bar, WS_CHILD_FLAG, top);
    print_child_lines();
}

int main(int argc, char **argv)
{
    const char *suite = argc > 1 ? argv[1] : "";

    if (strcmp(suite, "items") == 0) suite_items();
    else if (strcmp(suite, "cap") == 0) suite_cap();
    else if (strcmp(suite, "longname") == 0) suite_longname();
    else {
        fprintf(stderr, "unknown suite `%s`\n", suite);
        return 2;
    }
    return 0;
}
"#;

fn run_menu_row_suite(suite: &str) -> String {
    let runtime_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
    let base = env::temp_dir().join(format!("ss_menu_row_{}_{suite}", std::process::id()));
    let c_path = base.with_extension("c");
    let bin_path = base.with_extension("bin");
    let _cleanup = TempFiles(vec![c_path.clone(), bin_path.clone()]);

    fs::write(&c_path, C_MENU_ROW_HARNESS).expect("write C menu row harness");
    let compile = Command::new("cc")
        .args([
            "-std=gnu11",
            "-O2",
            "-Wall",
            "-Wextra",
            "-Werror",
            "-Wno-attributes",
            "-Wno-deprecated-declarations",
            "-Wno-maybe-uninitialized",
            // ss_win.c compares an int with a size_t at two lines (see the window menu harness above).
            "-Wno-sign-compare",
        ])
        .arg(format!("-I{}", runtime_dir.display()))
        .arg(&c_path)
        .arg(runtime_dir.join("ss_win.c"))
        .arg(runtime_dir.join("ss_class.c"))
        .arg(runtime_dir.join("ss_crash1_menu.c"))
        .arg("-lm")
        .arg("-o")
        .arg(&bin_path)
        .output()
        .expect("invoke cc to compile menu row test");
    assert!(
        compile.status.success(),
        "cc failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        compile.status,
        String::from_utf8_lossy(&compile.stdout),
        String::from_utf8_lossy(&compile.stderr),
    );

    let run = Command::new(&bin_path)
        .arg(suite)
        .output()
        .expect("run compiled menu row test");
    assert!(
        run.status.success(),
        "menu row `{suite}` test failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        run.status,
        String::from_utf8_lossy(&run.stdout),
        String::from_utf8_lossy(&run.stderr),
    );
    String::from_utf8(run.stdout).expect("the window table is UTF-8")
}

/// The window table's line of the child class `cls` (the text of the row is the one between `text "` and the closing quote of the line).
fn child_row_text<'a>(table: &'a str, cls: &str) -> &'a str {
    let marker = format!("class \"{cls}\" text \"");
    let line = table
        .lines()
        .find(|l| l.starts_with("child lid ") && l.contains(&marker))
        .unwrap_or_else(|| panic!("no child row of class {cls} in the window table:\n{table}"));
    let body = &line[line.find(&marker).unwrap() + marker.len()..];
    body.strip_suffix('"')
        .unwrap_or_else(|| panic!("the text of the {cls} row does not end the line: {line}"))
}

#[test]
fn window_table_menu_bar_row_lists_the_menu_item_texts_in_utf8() {
    let table = run_menu_row_suite("items");

    assert_eq!(
        child_row_text(&table, "TNewMenu"),
        "Bar|File|編集|Open|Save|New|Undo|Cut?Copy"
    );
    assert_eq!(child_row_text(&table, "TOther"), "Other");
}

#[test]
fn window_table_menu_bar_row_is_capped_by_whole_items() {
    let table = run_menu_row_suite("cap");
    let text = child_row_text(&table, "TNewMenu");
    let pieces: Vec<&str> = text.split('|').collect();
    let cjk: String = (0..85).map(|k| char::from_u32(0x4E00 + k).unwrap()).collect();

    assert!(
        text.len() <= 1024,
        "the row text is {} bytes, more than the 1024-byte cap",
        text.len()
    );
    assert_eq!(
        &pieces[..3],
        ["Long", "Big", cjk.as_str()],
        "the menus in creation order; the 200-character item is cut to 85 whole characters (255 bytes)"
    );
    for (i, piece) in pieces[3..].iter().enumerate() {
        assert_eq!(
            *piece,
            format!("item{i:02}{}", "x".repeat(32)),
            "the items are whole and in order"
        );
    }
    assert!(pieces.len() > 3, "no item after the cut item: {text}");
    assert!(
        text.len() + 1 + 38 > 1024,
        "the walk stopped before the item that would fit"
    );
    assert_eq!(child_row_text(&table, "TOther"), "Other");
}

#[test]
fn window_table_names_keep_the_256_unit_cut_and_the_menu_bar_row_takes_items_after_it() {
    let table = run_menu_row_suite("longname");
    let cut = "o".repeat(256);
    let bar_own = "b".repeat(256);

    assert_eq!(
        child_row_text(&table, "TOther"),
        cut,
        "a window name longer than 256 units is cut at 256"
    );
    assert_eq!(
        child_row_text(&table, "TNewMenu"),
        format!("{bar_own}|File|New"),
        "the menu bar's own text is cut at 256 units too, and the items follow it"
    );
}

/// Issue #2295: user32!DefWindowProcW answers WM_NCCREATE (1) and WM_CREATE (0) with a NULL lParam too (ss_win.c, decision 0071,
/// PROVISIONAL). Before, a NULL lParam stopped the run, and the internal effect Edison did not start (exit=134). The harness links
/// ss_win.c and ss_class.c, as the window menu harness above does.
const C_DEFWNDPROC_HARNESS: &str = r#"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_callback.h"
#include "ss_dispatch.h"
#include "ss_modules.h"
#include "ss_class.h"
#include "ss_win.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

uint64_t R[16];
static _Alignas(16) uint64_t gstack[512];
static uint16_t class_name[] = { 'S', 'Y', 'S', 0 };

void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "UNEXPECTED ss_stop(%s): %s\n", api ? api : "", why ? why : "");
    abort();
}

void ss_warn(const char *api, uint64_t value)
{
    (void)api;
    (void)value;
}

void ss_set_last_error(uint32_t code)
{
    (void)code;
}

unsigned ss_callback_depth(void)
{
    return 0;
}

const uint64_t ss_dispatch_count = 0;
const ss_fn_entry ss_dispatch_table[1] = { { 0 } };

/* The guest's window procedure: WM_NCCREATE answers TRUE, the others 0 (rdx is the message). */
uint64_t ss_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9)
{
    (void)va;
    (void)rcx;
    (void)r8;
    (void)r9;
    return rdx == 0x0081u ? 1u : 0u;
}

/* ss_class.c needs the ASCII case folding and the comparison of ss_env.c (copied, as in the window menu harness above). */
uint16_t ss_w_fold(uint16_t c)
{
    return (c >= 'A' && c <= 'Z') ? (uint16_t)(c + ('a' - 'A')) : c;
}

int ss_w_icmp(const uint16_t *a, size_t an, const uint16_t *b, size_t bn)
{
    size_t i, n = an < bn ? an : bn;

    for (i = 0; i < n; i++) {
        uint16_t x = ss_w_fold(a[i]), y = ss_w_fold(b[i]);

        if (x != y) return x < y ? -1 : 1;
    }
    return an < bn ? -1 : (an > bn ? 1 : 0);
}

static void register_sys_class(void)
{
    uint8_t wc[SS_CLASS_WNDCLASSW_SIZE];
    uint32_t style = 0x0003u;
    uint64_t proc = 0x405000u, hinst = SS_EXE_HANDLE, nameptr = (uint64_t)(uintptr_t)class_name;

    memset(wc, 0, sizeof wc);
    memcpy(wc + 0, &style, 4);
    memcpy(wc + 8, &proc, 8);
    memcpy(wc + 24, &hinst, 8);
    memcpy(wc + 64, &nameptr, 8);
    R[1] = (uint64_t)(uintptr_t)wc;
    ss_imp_RegisterClassW();
    CHECK(R[0] != 0u);
}

/* user32!CreateWindowExW: dwExStyle 0, the class, no name, dwStyle `style`; x, y, nWidth, nHeight 0, no parent, no menu, the lifted DLL, no creation parameter.
 * The arguments from the fifth on are on the guest stack at sp + 0x28 + 8 * (n - 5). */
static uint64_t create_window(uint32_t style)
{
    uint64_t sp = (uint64_t)(uintptr_t)&gstack[256];
    uint64_t *a = (uint64_t *)(uintptr_t)sp;

    memset(gstack, 0, sizeof gstack);
    a[11] = SS_EXE_HANDLE;
    R[1] = 0;
    R[2] = (uint64_t)(uintptr_t)class_name;
    R[4] = sp;
    R[8] = 0;
    R[9] = style;
    ss_imp_CreateWindowExW();
    CHECK(R[0] != 0u);
    return R[0];
}

/* WM_NCCREATE and WM_CREATE answer 1 and 0 with a NULL lParam: the answers do not read it, so the default processing does not stop. */
static void suite_nullparam(void)
{
    uint64_t h;

    register_sys_class();
    h = create_window(0x80000000u);

    R[1] = h;
    R[2] = 0x0081u;
    R[8] = 0;
    R[9] = 0;
    ss_imp_DefWindowProcW();
    CHECK(R[0] == 1u);

    R[1] = h;
    R[2] = 0x0001u;
    R[8] = 0;
    R[9] = 0;
    ss_imp_DefWindowProcW();
    CHECK(R[0] == 0u);
}

int main(int argc, char **argv)
{
    const char *suite = argc > 1 ? argv[1] : "";

    if (strcmp(suite, "nullparam") == 0) suite_nullparam();
    else {
        fprintf(stderr, "unknown suite `%s`\n", suite);
        return 2;
    }
    return 0;
}
"#;

fn run_defwndproc_suite(suite: &str) {
    let runtime_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
    let base = env::temp_dir().join(format!("ss_defwndproc_{}_{suite}", std::process::id()));
    let c_path = base.with_extension("c");
    let bin_path = base.with_extension("bin");
    let _cleanup = TempFiles(vec![c_path.clone(), bin_path.clone()]);

    fs::write(&c_path, C_DEFWNDPROC_HARNESS).expect("write C DefWindowProcW harness");
    let compile = Command::new("cc")
        .args([
            "-std=gnu11",
            "-O2",
            "-Wall",
            "-Wextra",
            "-Werror",
            // ss_win.c compares an int with a size_t at two lines (356, 8083); the product build does not pass -Wextra.
            "-Wno-sign-compare",
        ])
        .arg(format!("-I{}", runtime_dir.display()))
        .arg(&c_path)
        .arg(runtime_dir.join("ss_win.c"))
        .arg(runtime_dir.join("ss_class.c"))
        .arg("-lm")
        .arg("-o")
        .arg(&bin_path)
        .output()
        .expect("invoke cc to compile DefWindowProcW test");
    assert!(
        compile.status.success(),
        "cc failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        compile.status,
        String::from_utf8_lossy(&compile.stdout),
        String::from_utf8_lossy(&compile.stderr),
    );

    let run = Command::new(&bin_path)
        .arg(suite)
        .output()
        .expect("run compiled DefWindowProcW test");
    assert!(
        run.status.success(),
        "DefWindowProcW `{suite}` test failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        run.status,
        String::from_utf8_lossy(&run.stdout),
        String::from_utf8_lossy(&run.stderr),
    );
}

#[test]
fn defwindowproc_answers_wm_nccreate_and_wm_create_with_a_null_lparam() {
    run_defwndproc_suite("nullparam");
}

/// Issue #3434 (window title trace): ss_win.c writes a window title in three places (CreateWindowExW with a name, DefWindowProcW's WM_SETTEXT, which
/// SetWindowTextW reaches through the window procedure, and ss_win_host_set_text). With the window-API trace on, each of them and DestroyWindow writes one line
/// with the API, the window, the guest return address (trace_ra) and the title in UTF-16 units; SetWindowTextW prints the title the window keeps after the call.
/// The harness runs the same calls with the trace on (title_on) and off (title_off): the stdout is the same, and only the trace on writes lines. The guest's
/// window procedure passes WM_SETTEXT to DefWindowProcW from a frame of its own (return address RA_DEF), as a guest procedure does.
const C_WINDOW_TITLE_TRACE_HARNESS: &str = r#"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_callback.h"
#include "ss_dispatch.h"
#include "ss_modules.h"
#include "ss_class.h"
#include "ss_win.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

/* The guest return address of each call (the word at the frame, see set_frame). */
#define RA_CREATE 0x140001234ull
#define RA_SETTEXT 0x140002345ull
#define RA_DEF 0x140003456ull
#define RA_HOST 0x140004567ull
#define RA_DESTROY 0x140005678ull

uint64_t R[16];
static _Alignas(16) uint64_t gstack[512];
static uint64_t def_frame[8];
static uint16_t class_name[] = { 'S', 'Y', 'S', 0 };
static uint16_t name_fl[] = { 'F', 'L', 0 };
static uint16_t name_studio[] = { 'F', 'L', ' ', 'S', 't', 'u', 'd', 'i', 'o', ' ', '2', '0', '2', '6', 0 };
static uint16_t name_host[] = { 'V', 'i', 't', 'a', 'l', 0 };

void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "UNEXPECTED ss_stop(%s): %s\n", api ? api : "", why ? why : "");
    abort();
}

void ss_warn(const char *api, uint64_t value)
{
    (void)api;
    (void)value;
}

void ss_set_last_error(uint32_t code)
{
    (void)code;
}

unsigned ss_callback_depth(void)
{
    return 0;
}

const uint64_t ss_dispatch_count = 0;
const ss_fn_entry ss_dispatch_table[1] = { { 0 } };

/* The guest's window procedure of this harness: WM_NCCREATE answers 1, WM_SETTEXT goes to DefWindowProcW from a frame of its own, the others answer 0. */
uint64_t ss_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9)
{
    uint64_t ret, sv1 = R[1], sv2 = R[2], sv4 = R[4], sv8 = R[8], sv9 = R[9];

    (void)va;
    if (rdx == 0x0081u) return 1u;
    if (rdx != 0x000Cu) return 0u;
    def_frame[0] = RA_DEF;
    R[1] = rcx;
    R[2] = rdx;
    R[4] = (uint64_t)(uintptr_t)def_frame;
    R[8] = r8;
    R[9] = r9;
    ss_imp_DefWindowProcW();
    ret = R[0];
    R[1] = sv1;
    R[2] = sv2;
    R[4] = sv4;
    R[8] = sv8;
    R[9] = sv9;
    return ret;
}

/* ss_class.c needs the ASCII case folding and the comparison of ss_env.c (copied, as in the DefWindowProcW harness above). */
uint16_t ss_w_fold(uint16_t c)
{
    return (c >= 'A' && c <= 'Z') ? (uint16_t)(c + ('a' - 'A')) : c;
}

int ss_w_icmp(const uint16_t *a, size_t an, const uint16_t *b, size_t bn)
{
    size_t i, n = an < bn ? an : bn;

    for (i = 0; i < n; i++) {
        uint16_t x = ss_w_fold(a[i]), y = ss_w_fold(b[i]);

        if (x != y) return x < y ? -1 : 1;
    }
    return an < bn ? -1 : (an > bn ? 1 : 0);
}

/* The frame of an import call: the word at R[4] is the guest return address; the arguments from the fifth on are at R[4] + 0x28 + 8 * (n - 5). */
static void set_frame(uint64_t ra)
{
    gstack[256] = ra;
    R[4] = (uint64_t)(uintptr_t)&gstack[256];
}

static void register_sys_class(void)
{
    uint8_t wc[SS_CLASS_WNDCLASSW_SIZE];
    uint32_t style = 0x0003u;
    uint64_t proc = 0x405000u, hinst = SS_EXE_HANDLE, nameptr = (uint64_t)(uintptr_t)class_name;

    memset(wc, 0, sizeof wc);
    memcpy(wc + 0, &style, 4);
    memcpy(wc + 8, &proc, 8);
    memcpy(wc + 24, &hinst, 8);
    memcpy(wc + 64, &nameptr, 8);
    R[1] = (uint64_t)(uintptr_t)wc;
    ss_imp_RegisterClassW();
    CHECK(R[0] != 0u);
}

/* user32!CreateWindowExW with the name `name` (lpWindowName), no parent, no menu, the lifted DLL. */
static uint64_t create_window(uint32_t style, const uint16_t *name)
{
    uint64_t *a = &gstack[256];

    memset(gstack, 0, sizeof gstack);
    set_frame(RA_CREATE);
    a[11] = SS_EXE_HANDLE;
    R[1] = 0;
    R[2] = (uint64_t)(uintptr_t)class_name;
    R[8] = (uint64_t)(uintptr_t)name;
    R[9] = style;
    ss_imp_CreateWindowExW();
    CHECK(R[0] != 0u);
    return R[0];
}

static void run_title_steps(void)
{
    uint16_t out[32];
    uint64_t h, n;
    uint64_t k;

    register_sys_class();
    h = create_window(0x80000000u, name_fl);
    printf("hwnd %#llx\n", (unsigned long long)h);

    set_frame(RA_SETTEXT);
    R[1] = h;
    R[2] = (uint64_t)(uintptr_t)name_studio;
    ss_imp_SetWindowTextW();
    printf("SetWindowTextW %llu\n", (unsigned long long)R[0]);

    set_frame(RA_HOST);
    ss_win_host_set_text(h, name_host);

    set_frame(RA_HOST);
    R[1] = h;
    R[2] = (uint64_t)(uintptr_t)out;
    R[8] = 32;
    ss_imp_GetWindowTextW();
    n = R[0];
    printf("GetWindowTextW %llu", (unsigned long long)n);
    for (k = 0; k < n; k++) printf(" %04x", (unsigned)out[k]);
    printf("\n");

    set_frame(RA_DESTROY);
    R[1] = h;
    ss_imp_DestroyWindow();
    printf("DestroyWindow %llu\n", (unsigned long long)R[0]);
}

int main(int argc, char **argv)
{
    const char *suite = argc > 1 ? argv[1] : "";

    if (strcmp(suite, "title_on") == 0) {
        ss_win_api_trace_set(1);
        run_title_steps();
    } else if (strcmp(suite, "title_off") == 0) {
        ss_win_api_trace_set(0);
        run_title_steps();
    } else {
        fprintf(stderr, "unknown suite `%s`\n", suite);
        return 2;
    }
    return 0;
}
"#;

fn run_window_title_trace(suite: &str) -> (String, String) {
    let runtime_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
    let base = env::temp_dir().join(format!("ss_window_title_trace_{}_{suite}", std::process::id()));
    let c_path = base.with_extension("c");
    let bin_path = base.with_extension("bin");
    let _cleanup = TempFiles(vec![c_path.clone(), bin_path.clone()]);

    fs::write(&c_path, C_WINDOW_TITLE_TRACE_HARNESS).expect("write C window title trace harness");
    let compile = Command::new("cc")
        .args([
            "-std=gnu11",
            "-O2",
            "-Wall",
            "-Wextra",
            "-Werror",
            // ss_win.c compares an int with a size_t at two lines (356, 8083); the product build does not pass -Wextra.
            "-Wno-sign-compare",
        ])
        .arg(format!("-I{}", runtime_dir.display()))
        .arg(&c_path)
        .arg(runtime_dir.join("ss_win.c"))
        .arg(runtime_dir.join("ss_class.c"))
        .arg("-lm")
        .arg("-o")
        .arg(&bin_path)
        .output()
        .expect("invoke cc to compile window title trace test");
    assert!(
        compile.status.success(),
        "cc failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        compile.status,
        String::from_utf8_lossy(&compile.stdout),
        String::from_utf8_lossy(&compile.stderr),
    );

    let run = Command::new(&bin_path)
        .arg(suite)
        .output()
        .expect("run compiled window title trace test");
    assert!(
        run.status.success(),
        "window title trace `{suite}` failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        run.status,
        String::from_utf8_lossy(&run.stdout),
        String::from_utf8_lossy(&run.stderr),
    );
    (
        String::from_utf8_lossy(&run.stdout).into_owned(),
        String::from_utf8_lossy(&run.stderr).into_owned(),
    )
}

#[test]
fn window_title_trace_names_each_writer_its_return_address_and_title() {
    let (on_out, on_err) = run_window_title_trace("title_on");
    let (off_out, off_err) = run_window_title_trace("title_off");
    let hwnd = on_out
        .lines()
        .find_map(|l| l.strip_prefix("hwnd "))
        .expect("the harness prints the window handle");
    assert_eq!(off_out, on_out, "the trace changes no result, title or last error");
    assert!(
        !off_err.contains("window-api:"),
        "the trace is off, so nothing is written:\n{off_err}"
    );
    let studio = "0046 004c 0020 0053 0074 0075 0064 0069 006f 0020 0032 0030 0032 0036";
    let expected = [
        format!("window-api: CreateWindowExW {hwnd} ex=0 style=0x80000000 parent=0 x=0 y=0 cx=0 cy=0 ra=0x140001234 title n=2 units=0046 004c"),
        format!("window-api: DefWindowProcW {hwnd} msg=WM_SETTEXT index=0 ra=0x140003456 title n=14 units={studio}"),
        format!("window-api: SetWindowTextW {hwnd} index=0 ra=0x140002345 title n=14 units={studio}"),
        format!("window-api: ss_win_host_set_text {hwnd} index=0 ra=0x140004567 title n=5 units=0056 0069 0074 0061 006c"),
        format!("window-api: DestroyWindow {hwnd} index=0 ra=0x140005678 title n=5 units=0056 0069 0074 0061 006c"),
    ];
    let got: Vec<&str> = on_err.lines().filter(|l| l.starts_with("window-api:")).collect();
    let want: Vec<&str> = expected.iter().map(String::as_str).collect();
    assert_eq!(
        got, want,
        "the trace on writes one window-api: line per title write and one for DestroyWindow:\n{on_err}"
    );
}

/// Issue #2566 (S-msgbox-host): user32!MessageBoxW and user32!MessageBoxA show a modal box of the engine's own (ss_wall_ia2.c; the host window is
/// ss_win_host_create in ss_win.c) and answer from its clicks and keys. The harness links ss_win.c, ss_class.c, ss_input.c, ss_cursor.c, ss_locale.c and ss_wall_ia2.c
/// (the clicks of suite_inputclick go through ss_input.c; the ANSI text of MessageBoxA is converted by ss_locale.c). The GDI of the box
/// (GetDC, FillRect, TextOutW, ReleaseDC) and the message queue of the one thread are recorded or scripted here, so each suite checks the drawn text and
/// buttons, the answer ID, and the disabled state of the owner.
const C_MSGBOX_HARNESS: &str = r#"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <pthread.h>
#include <sched.h>
#include <sys/wait.h>
#include <unistd.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_callback.h"
#include "ss_dispatch.h"
#include "ss_modules.h"
#include "ss_class.h"
#include "ss_thread.h"
#include "ss_win.h"
#include "ss_wall_ia2.h"
#include "ss_input.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

uint64_t R[16];

/* a suite that expects the run to stop (suite_osstop) runs the call in a child process and ends it there with 0 */
static int g_expect_stop;

void ss_stop(const char *api, const char *why)
{
    if (g_expect_stop) {
        fprintf(stderr, "stopped as expected: ss_stop(%s): %s\n", api ? api : "", why ? why : "");
        _exit(0);
    }
    fprintf(stderr, "UNEXPECTED ss_stop(%s): %s\n", api ? api : "", why ? why : "");
    abort();
}

void ss_warn(const char *api, uint64_t value)
{
    (void)api;
    (void)value;
}

void ss_set_last_error(uint32_t code)
{
    (void)code;
}

unsigned ss_callback_depth(void)
{
    return 0;
}

/* the virtual clock of the input path (ss_input.c clk): not advanced, since no timer or hover is due here, and each box is a new window (no double click) */
uint64_t ss_sys_clock_ticks(void)
{
    return 0;
}

/* ss_input.c wakes the thread of a queued input event: the scripted wait of this harness has no thread to wake */
void ss_thread_wake_check(void)
{
}

const uint64_t ss_dispatch_count = 0;
const ss_fn_entry ss_dispatch_table[1] = { { 0 } };

/* The windows of this harness are host windows (wndproc 0), so no guest window procedure runs in them, except a window that is given one
 * (SetWindowLongPtrW, suite_outerpaint). The guest calls are: the procedure of a scripted WM_TIMER (suite_ownerdead) destroys the window in
 * g_destroy_in_guest, as a guest procedure may do; the first message to g_nest_proc shows a nested box (suite_outerpaint). */
static uint64_t g_destroy_in_guest, g_nest_proc;
static int g_nest_pending;
static void nest_from_guest(void);
uint64_t ss_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9)
{
    (void)r8;
    (void)r9;
    if (rdx == 0x000Fu) {   /* WM_PAINT: a guest procedure paints and validates its update region (BeginPaint, EndPaint); the stub only validates */
        R[1] = rcx;
        R[2] = 0;
        ss_imp_ValidateRect();
    }
    if (g_nest_pending && va == g_nest_proc) {
        g_nest_pending = 0;
        nest_from_guest();
    }
    if (g_destroy_in_guest != 0) {
        R[1] = g_destroy_in_guest;
        g_destroy_in_guest = 0;
        ss_imp_DestroyWindow();
    }
    return 0;
}

uint16_t ss_w_fold(uint16_t c)
{
    return (c >= 'A' && c <= 'Z') ? (uint16_t)(c + ('a' - 'A')) : c;
}

int ss_w_icmp(const uint16_t *a, size_t an, const uint16_t *b, size_t bn)
{
    size_t i, n = an < bn ? an : bn;

    for (i = 0; i < n; i++) {
        uint16_t x = ss_w_fold(a[i]), y = ss_w_fold(b[i]);

        if (x != y) return x < y ? -1 : 1;
    }
    return an < bn ? -1 : (an > bn ? 1 : 0);
}

/* The message queue of the one thread: a FIFO of posted messages. The wait stub below is the cooperative scheduler's job here: when the queue is empty it posts the next scripted input. */
static ss_tqueue g_q;
static ss_tmsg mq[32];
static unsigned mq_n;

unsigned ss_thread_current(void)
{
    return 0;
}

ss_tqueue *ss_thread_queue(unsigned idx, int create)
{
    (void)idx;
    (void)create;
    return &g_q;
}

int ss_thread_post(unsigned idx, uint64_t hwnd, uint32_t msg, uint64_t wp, uint64_t lp)
{
    (void)idx;
    CHECK(mq_n < 32u);
    memset(&mq[mq_n], 0, sizeof mq[0]);
    mq[mq_n].hwnd = hwnd;
    mq[mq_n].msg = msg;
    mq[mq_n].wp = wp;
    mq[mq_n].lp = lp;
    mq_n++;
    return 1;
}

void ss_thread_queue_lock(void)
{
}

void ss_thread_queue_unlock(void)
{
}

int ss_thread_queue_find(const ss_tqueue *q, uint64_t fhwnd, uint32_t fmin, uint32_t fmax)
{
    (void)q;
    (void)fhwnd;
    (void)fmin;
    (void)fmax;
    return mq_n ? 0 : -1;
}

ss_tmsg ss_thread_queue_remove(ss_tqueue *q, int pos)
{
    ss_tmsg m = mq[pos];

    (void)q;
    memmove(&mq[pos], &mq[pos + 1], (mq_n - (unsigned)pos - 1u) * sizeof mq[0]);
    mq_n--;
    return m;
}

/* the message another thread sent to a window of this thread (the sent queue of ss_thread.c): one, handed out by the next retrieval of ss_win_process_sent.
 * The box an OS worker sends to thread 0 (ss_thread_send in suite_osbox) is handed out first, once. */
static ss_sent g_sent;
static int g_sent_pending;

/* the request an OS worker sends to thread 0 (ss_thread_send, C_MSGBOX_SCHED_STUBS): handed out once */
ss_sent *g_fwd;

ss_sent *ss_thread_dequeue_sent(unsigned idx)
{
    ss_sent *f;

    (void)idx;
    f = __atomic_exchange_n(&g_fwd, (ss_sent *)0, __ATOMIC_ACQ_REL);
    if (f) return f;
    if (!g_sent_pending) return NULL;
    g_sent_pending = 0;
    return &g_sent;
}

/* ---- the GDI of the box: the rectangles and the strings it draws are recorded; a paint starts with GetDC ---- */
#define REC_MAX 32
#define REC_TEXT 64
static struct { int l, t, r, b; uint64_t hbr; } frects[REC_MAX];
static unsigned nfrects;
static char texts[REC_MAX][REC_TEXT];
static uint16_t units[REC_MAX][REC_TEXT];
static unsigned ntexts;
static unsigned npaints;

void ss_imp_GetDC(void)
{
    nfrects = 0;
    ntexts = 0;
    npaints++;
    R[0] = 0xD0000u + R[1];
}

/* ReleaseDC ends a paint (R[1] is the window painted): the texts it drew are kept per window, the last paint of a window is the one checked */
#define SNAP_MAX 256
static struct { uint64_t host; unsigned n; char texts[REC_MAX][REC_TEXT]; } snaps[SNAP_MAX];
static unsigned nsnaps;

void ss_imp_ReleaseDC(void)
{
    CHECK(nsnaps < SNAP_MAX);
    snaps[nsnaps].host = R[1];
    snaps[nsnaps].n = ntexts;
    memcpy(snaps[nsnaps].texts, texts, sizeof texts);
    nsnaps++;
    R[0] = 1;
}

/* the index in snaps of the last paint of `host`, -1 when it was never painted */
static int last_snap(uint64_t host)
{
    int k;

    for (k = (int)nsnaps - 1; k >= 0; k--) if (snaps[k].host == host) return k;
    return -1;
}

void ss_imp_GetStockObject(void)
{
    R[0] = 0x7000u + R[1];
}

void ss_imp_FillRect(void)
{
    CHECK(nfrects < REC_MAX);
    frects[nfrects].l = (int32_t)ss_ld(R[2], 4);
    frects[nfrects].t = (int32_t)ss_ld(R[2] + 4, 4);
    frects[nfrects].r = (int32_t)ss_ld(R[2] + 8, 4);
    frects[nfrects].b = (int32_t)ss_ld(R[2] + 12, 4);
    frects[nfrects].hbr = R[8];
    nfrects++;
    R[0] = 1;
}

void ss_imp_TextOutW(void)
{
    size_t n = (size_t)ss_arg(5), j;
    const uint16_t *s = (const uint16_t *)(uintptr_t)R[9];

    CHECK(ntexts < REC_MAX && n < REC_TEXT);
    for (j = 0; j < n; j++) {
        texts[ntexts][j] = (char)s[j];
        units[ntexts][j] = s[j];
    }
    texts[ntexts][n] = 0;
    ntexts++;
    R[0] = 1;
}

/* ---- the script of the waits ---- */
enum { OP_KEY, OP_CLICK, OP_HWCLICK, OP_NESTED, OP_DISABLED, OP_TIMER, OP_DRAG, OP_HWDRAG, OP_TITLE, OP_FRAME };
typedef struct {
    int op;
    int outer;      /* the target: 0 the newest window of the table (the box whose loop waits), 1 the first box of the call */
    uint32_t v;     /* OP_KEY: the virtual key; OP_CLICK / OP_HWCLICK / OP_DRAG / OP_HWDRAG: the button index of the press (0xFFFF: a client point outside the buttons); OP_DISABLED: 1 = disabled */
    uint32_t type;  /* OP_NESTED: uType; OP_FRAME: the number of buttons; OP_DRAG / OP_HWDRAG: the button index of the release (0xFFFF: a client point outside the buttons) */
} step;
static step script[16];
static unsigned nscript, cur;
static uint64_t g_outer, g_owner, g_nested;
static const char *g_title_want;
uint64_t ss_win_input_key_target(unsigned *thread);

static uint64_t newest(void)
{
    return SS_WIN_HANDLE_BASE + (uint64_t)SS_WIN_HANDLE_STEP * ss_win_count();
}

/* the painter of the windows that are not a box's (the owners of the suites): it paints nothing, and the paint is validated */
static void no_paint(const char *api, uint64_t h, void *ctx)
{
    (void)api;
    (void)h;
    (void)ctx;
}

/* the painter of suite_dispatchpaint: counts the paints it is asked for */
static unsigned g_counted_paints;
static void count_paint(const char *api, uint64_t h, void *ctx)
{
    (void)api;
    (void)h;
    (void)ctx;
    g_counted_paints++;
}

static void post(uint64_t h, uint32_t msg, uint64_t wp, uint64_t lp)
{
    (void)ss_thread_post(0, h, msg, wp, lp);
}

/* the centre of the i-th button of the last paint: the buttons are the rectangles of the box that are SS_MB_BTN_W wide, in the order of the paint */
static void button_centre(unsigned i, int *x, int *y)
{
    unsigned k, n = 0;

    for (k = 0; k < nfrects; k++) {
        if (frects[k].r - frects[k].l == 84) {
            if (n == i) {
                *x = frects[k].l + 42;
                *y = frects[k].t + 13;
                return;
            }
            n++;
        }
    }
    fprintf(stderr, "FAIL: button %u not drawn (%u buttons)\n", i, n);
    exit(1);
}

/* OP_FRAME: the top edge of the focus frame of the i-th button (3 pixels inside it) is drawn in the last paint when on is set, and no other button has one */
static void check_frame(unsigned i, int on)
{
    int x, y, found = 0;
    unsigned k;

    button_centre(i, &x, &y);
    for (k = 0; k < nfrects; k++) {
        if (frects[k].l == x - 39 && frects[k].t == y - 10 && frects[k].r == x + 39 && frects[k].b == y - 9) found = 1;
    }
    CHECK(found == on);
}

static void wait_step(void)
{
    step *s;
    uint64_t target;

    if (g_outer == 0) g_outer = newest();
    CHECK(cur < nscript);
    s = &script[cur++];
    target = s->outer ? g_outer : newest();
    switch (s->op) {
    case OP_KEY: {
        unsigned thr = 0;
        uint64_t routed = ss_win_input_key_target(&thr);

        CHECK(routed == target);    /* the key goes to the box through the key routing of ss_win.c, not straight to it */
        post(routed, 0x0100u, s->v, 0);
        break;
    }
    case OP_TIMER:
        post(g_owner, SS_WM_TIMER, 1, 0x1000u);    /* a non-zero procedure: its dispatch runs guest code (ss_call_guest) */
        break;
    case OP_TITLE: {
        ss_win_view v;
        size_t n = strlen(g_title_want), k;

        CHECK(ss_win_get(target, &v) == 1 && v.text_len == n);    /* the box's window text is its caption, as the window table lists it */
        for (k = 0; k < n; k++) CHECK(v.text[k] == (uint16_t)g_title_want[k]);
        break;
    }
    case OP_CLICK: {
        int x = 1, y = 1;
        uint64_t lp;

        if (s->v != 0xFFFFu) button_centre(s->v, &x, &y);
        lp = ((uint64_t)(uint16_t)y << 16) | (uint16_t)x;
        post(target, 0x0201u, 0, lp);    /* a click is a press and a release on the same point */
        post(target, 0x0202u, 0, lp);
        break;
    }
    case OP_DRAG: {
        /* a press on the button v and a release on the button rel: the release is not on the button of the press, so it answers nothing */
        int x = 1, y = 1, x2 = 1, y2 = 1;

        if (s->v != 0xFFFFu) button_centre(s->v, &x, &y);
        if (s->type != 0xFFFFu) button_centre(s->type, &x2, &y2);
        post(target, 0x0201u, 0, ((uint64_t)(uint16_t)y << 16) | (uint16_t)x);
        post(target, 0x0202u, 0, ((uint64_t)(uint16_t)y2 << 16) | (uint16_t)x2);
        break;
    }
    case OP_HWCLICK: {
        /* the press and the release are fed to ss_input.c as the host feeds them, at the screen point of the button (the client origin of the box + the client point) */
        int x = 1, y = 1;
        ss_win_iview v;

        if (s->v != 0xFFFFu) button_centre(s->v, &x, &y);
        CHECK(ss_win_input_view(g_outer, &v));
        CHECK(ss_input_host_mouse(SS_IN_MOVE, v.ox + x, v.oy + y, 0));
        CHECK(ss_input_host_mouse(SS_IN_BDOWN, v.ox + x, v.oy + y, SS_IN_BTN_L));
        CHECK(ss_input_host_mouse(SS_IN_BUP, v.ox + x, v.oy + y, SS_IN_BTN_L));
        break;
    }
    case OP_HWDRAG: {
        /* the same as OP_HWCLICK with the pointer moved to the button rel while the button is held */
        int x = 1, y = 1, x2 = 1, y2 = 1;
        ss_win_iview v;

        if (s->v != 0xFFFFu) button_centre(s->v, &x, &y);
        if (s->type != 0xFFFFu) button_centre(s->type, &x2, &y2);
        CHECK(ss_win_input_view(g_outer, &v));
        CHECK(ss_input_host_mouse(SS_IN_MOVE, v.ox + x, v.oy + y, 0));
        CHECK(ss_input_host_mouse(SS_IN_BDOWN, v.ox + x, v.oy + y, SS_IN_BTN_L));
        CHECK(ss_input_host_mouse(SS_IN_MOVE, v.ox + x2, v.oy + y2, 0));
        CHECK(ss_input_host_mouse(SS_IN_BUP, v.ox + x2, v.oy + y2, SS_IN_BTN_L));
        break;
    }
    case OP_FRAME: {
        unsigned k;

        for (k = 0; k < s->type; k++) check_frame(k, k == s->v);
        break;
    }
    case OP_NESTED: {
        static uint16_t nt[4] = { 'n', 0 }, nc[4] = { 'c', 0 };

        R[1] = s->outer ? g_outer : 0;
        R[2] = (uint64_t)(uintptr_t)nt;
        R[8] = (uint64_t)(uintptr_t)nc;
        R[9] = s->type;
        ss_imp_MessageBoxW();
        g_nested = R[0];
        break;
    }
    case OP_DISABLED: {
        ss_win_view v;
        uint64_t w = s->outer ? g_outer : g_owner;

        CHECK(ss_win_get(w, &v) == 1);
        CHECK(((v.style & 0x08000000u) != 0) == (s->v != 0));
        break;
    }
    }
}

void ss_thread_wait_message(const char *api, int kind, uint64_t fhwnd, uint32_t fmin, uint32_t fmax)
{
    (void)api;
    (void)kind;
    (void)fhwnd;
    (void)fmin;
    (void)fmax;
    wait_step();
}

static void set_script(const step *s, unsigned n)
{
    memcpy(script, s, n * sizeof script[0]);
    nscript = n;
    cur = 0;
}

static void wstr(uint16_t *out, const char *s)
{
    size_t i;

    for (i = 0; s[i]; i++) out[i] = (uint16_t)s[i];
    out[i] = 0;
}

/* the guest stack of the import: the box's windows are destroyed through ShowWindow, which writes below R[4] */
static _Alignas(16) uint64_t gstack[512];

static uint64_t call_box(uint64_t owner, uint32_t type, const char *text, const char *cap)
{
    static uint16_t wt[64], wc[64];

    wstr(wt, text);
    wstr(wc, cap);
    g_outer = 0;
    R[4] = (uint64_t)(uintptr_t)&gstack[256];
    R[1] = owner;
    R[2] = (uint64_t)(uintptr_t)wt;
    R[8] = (uint64_t)(uintptr_t)wc;
    R[9] = type;
    ss_imp_MessageBoxW();
    return R[0];
}

/* SetWindowLongPtrW(h, GWLP_WNDPROC, proc): the window gets a guest procedure, so its messages reach ss_call_guest */
static void set_wndproc(uint64_t h, uint64_t proc)
{
    R[1] = h;
    R[2] = 0xFFFFFFFCu;     /* GWLP_WNDPROC (-4) */
    R[8] = proc;
    ss_imp_SetWindowLongPtrW();
}

/* the nested box of suite_outerpaint, shown from the guest procedure with no owner: the outer box is the newest window of the table when the
 * procedure runs (it is created before the activation that calls the procedure) */
static void nest_from_guest(void)
{
    static uint16_t nt[4] = { 'n', 0 }, nc[4] = { 'c', 0 };
    uint64_t sv = R[4];

    g_outer = newest();
    R[4] = (uint64_t)(uintptr_t)&gstack[384];
    R[1] = 0;
    R[2] = (uint64_t)(uintptr_t)nt;
    R[8] = (uint64_t)(uintptr_t)nc;
    R[9] = 0;
    ss_imp_MessageBoxW();
    g_nested = R[0];
    R[4] = sv;
}

static const uint32_t exp_ids[7][3] = { { 1, 0, 0 }, { 1, 2, 0 }, { 3, 4, 5 }, { 6, 7, 2 }, { 6, 7, 0 }, { 4, 2, 0 }, { 2, 10, 11 } };
static const char *const exp_labels[7][3] = {
    { "OK", NULL, NULL }, { "OK", "Cancel", NULL }, { "Abort", "Retry", "Ignore" }, { "Yes", "No", "Cancel" },
    { "Yes", "No", NULL }, { "Retry", "Cancel", NULL }, { "Cancel", "Try Again", "Continue" },
};
static const uint32_t exp_n[7] = { 1, 2, 3, 3, 2, 2, 3 };
static const uint32_t exp_esc[7] = { 1, 2, 0, 2, 7, 2, 2 };

static void suite_buttons(void)
{
    uint32_t kind, def, k;

    for (kind = 0; kind < 7; kind++) {
        for (def = 0; def < 4; def++) {
            static const step enter[1] = { { OP_KEY, 0, 0x0D, 0 } };
            uint32_t d = def >= exp_n[kind] ? 0u : def;
            uint64_t ret;

            set_script(enter, 1);
            ret = call_box(0, kind | (def << 8), "t", "c");
            CHECK(ret == exp_ids[kind][d]);
            CHECK(cur == 1);
            CHECK(ntexts == 2u + exp_n[kind]);
            CHECK(strcmp(texts[0], "c") == 0 && strcmp(texts[1], "t") == 0);
            for (k = 0; k < exp_n[kind]; k++) CHECK(strcmp(texts[2 + k], exp_labels[kind][k]) == 0);
        }
    }
}

static void suite_clicks(void)
{
    uint32_t kind, i;

    for (kind = 0; kind < 7; kind++) {
        for (i = 0; i < exp_n[kind]; i++) {
            static step click[1] = { { OP_CLICK, 0, 0, 0 } };
            uint64_t ret;

            click[0].v = i;
            set_script(click, 1);
            ret = call_box(0, kind, "t", "c");
            CHECK(ret == exp_ids[kind][i]);
        }
        if (exp_esc[kind] != 0) {
            static const step esc[1] = { { OP_KEY, 0, 0x1B, 0 } };
            set_script(esc, 1);
            CHECK(call_box(0, kind, "t", "c") == exp_esc[kind]);
        }
    }
    {
        /* a click on the caption answers nothing; the Escape of a type with no Cancel, No or OK is ignored: Enter answers */
        static const step caption_then_enter[2] = { { OP_CLICK, 0, 0xFFFF, 0 }, { OP_KEY, 0, 0x0D, 0 } };
        static const step esc_then_enter[2] = { { OP_KEY, 0, 0x1B, 0 }, { OP_KEY, 0, 0x0D, 0 } };

        set_script(caption_then_enter, 2);
        CHECK(call_box(0, 1, "t", "c") == 1);
        CHECK(cur == 2);
        set_script(esc_then_enter, 2);
        CHECK(call_box(0, 2, "t", "c") == 3);
        CHECK(cur == 2);
    }
}

/* A press and a release on each button through the input path (ss_input.c: the hit test is sent to the host window, which answers HTCLIENT by its
 * default processing, so the release reaches the box as WM_LBUTTONUP). The answer is the button's ID, and a press on the caption answers nothing. */
static void suite_inputclick(void)
{
    uint32_t kind, i;

    for (kind = 0; kind < 7; kind++) {
        for (i = 0; i < exp_n[kind]; i++) {
            static step click[1] = { { OP_HWCLICK, 0, 0, 0 } };

            click[0].v = i;
            set_script(click, 1);
            CHECK(call_box(0, kind, "t", "c") == exp_ids[kind][i]);
            CHECK(cur == 1);
        }
    }
    {
        static const step caption_then_enter[2] = { { OP_HWCLICK, 0, 0xFFFF, 0 }, { OP_KEY, 0, 0x0D, 0 } };

        set_script(caption_then_enter, 2);
        CHECK(call_box(0, 1, "t", "c") == 1);
        CHECK(cur == 2);
    }
}

/* A press on one button and a release on another answers nothing: the box keeps waiting, and Enter or a click that presses and releases on one button answers then.
 * MB_YESNOCANCEL (type 3) with the default Cancel (MB_DEFBUTTON3, ID 2): a box that answered the release would return Yes (6) or No (7), not the default. */
static void suite_drag(void)
{
    static const step drag_enter[2] = { { .op = OP_DRAG, .v = 0, .type = 1 }, { .op = OP_KEY, .v = 0x0D } };
    static const step drag_click[2] = { { .op = OP_DRAG, .v = 0, .type = 1 }, { .op = OP_CLICK, .v = 1 } };
    static const step drag_back_click[2] = { { .op = OP_DRAG, .v = 1, .type = 0 }, { .op = OP_CLICK, .v = 0 } };
    static const step drag_outside_enter[2] = { { .op = OP_DRAG, .v = 0, .type = 0xFFFF }, { .op = OP_KEY, .v = 0x0D } };
    static const step hw_drag_enter[2] = { { .op = OP_HWDRAG, .v = 0, .type = 1 }, { .op = OP_KEY, .v = 0x0D } };
    static const step hw_drag_click[2] = { { .op = OP_HWDRAG, .v = 0, .type = 1 }, { .op = OP_HWCLICK, .v = 1 } };

    set_script(drag_enter, 2);
    CHECK(call_box(0, 3 | (2u << 8), "t", "c") == 2);
    CHECK(cur == 2);
    set_script(drag_click, 2);
    CHECK(call_box(0, 3 | (2u << 8), "t", "c") == 7);
    CHECK(cur == 2);
    set_script(drag_back_click, 2);
    CHECK(call_box(0, 3 | (2u << 8), "t", "c") == 6);
    CHECK(cur == 2);
    set_script(drag_outside_enter, 2);
    CHECK(call_box(0, 3 | (2u << 8), "t", "c") == 2);
    CHECK(cur == 2);
    set_script(hw_drag_enter, 2);
    CHECK(call_box(0, 3 | (2u << 8), "t", "c") == 2);
    CHECK(cur == 2);
    set_script(hw_drag_click, 2);
    CHECK(call_box(0, 3 | (2u << 8), "t", "c") == 7);
    CHECK(cur == 2);
}

/* Issue #2518: Tab moves the focus to the next button (the last one goes to the first) and Space answers the focused button. The focus starts on the default
 * button, and the paint frames the focused button (OP_FRAME, checked after each Tab). Enter answers the default button and Escape its answer, whichever button has the focus. */
static void suite_keys(void)
{
    uint32_t kind, def, t, n;

    for (kind = 0; kind < 7; kind++) {
        n = exp_n[kind];
        for (def = 0; def < n; def++) {
            for (t = 0; t <= n; t++) {
                step sc[8];
                uint32_t k, focus = (def + t) % n;

                for (k = 0; k < t; k++) sc[k] = (step){ .op = OP_KEY, .v = 0x09 };
                sc[t] = (step){ .op = OP_FRAME, .v = focus, .type = n };
                sc[t + 1] = (step){ .op = OP_KEY, .v = 0x20 };
                set_script(sc, t + 2);
                CHECK(call_box(0, kind | (def << 8), "t", "c") == exp_ids[kind][focus]);
                CHECK(cur == t + 2);
            }
        }
    }
    {
        static const step tab_tab_enter[3] = { { .op = OP_KEY, .v = 0x09 }, { .op = OP_KEY, .v = 0x09 }, { .op = OP_KEY, .v = 0x0D } };
        static const step tab_esc[2] = { { .op = OP_KEY, .v = 0x09 }, { .op = OP_KEY, .v = 0x1B } };

        set_script(tab_tab_enter, 3);
        CHECK(call_box(0, 2, "t", "c") == 3);    /* MB_ABORTRETRYIGNORE: Enter answers the default Abort (IDABORT), not the focused Ignore */
        CHECK(cur == 3);
        set_script(tab_esc, 2);
        CHECK(call_box(0, 3, "t", "c") == 2);    /* MB_YESNOCANCEL: after a Tab the focus is on No (IDNO 7); Escape still answers IDCANCEL (2) */
        CHECK(cur == 2);
    }
}

static void suite_owner(void)
{
    static const step check_then_enter[2] = { { OP_DISABLED, 0, 1, 0 }, { OP_KEY, 0, 0x0D, 0 } };
    static const step enter[1] = { { OP_KEY, 0, 0x0D, 0 } };
    ss_win_view v;

    g_owner = ss_win_host_create("test", 0, 0, 0, 100, 100, no_paint, NULL);
    CHECK(ss_win_get(g_owner, &v) == 1 && (v.style & 0x08000000u) == 0u);

    set_script(check_then_enter, 2);
    CHECK(call_box(g_owner, 0, "t", "c") == 1);
    CHECK(ss_win_get(g_owner, &v) == 1 && (v.style & 0x08000000u) == 0u);

    set_script(enter, 1);
    CHECK(call_box(0, 0, "t", "c") == 1);

    ss_win_host_enable(g_owner, 0);
    CHECK(ss_win_get(g_owner, &v) == 1 && (v.style & 0x08000000u) != 0u);
    set_script(check_then_enter, 2);
    CHECK(call_box(g_owner, 0, "t", "c") == 1);
    CHECK(ss_win_get(g_owner, &v) == 1 && (v.style & 0x08000000u) != 0u);
}

static void suite_title(void)
{
    static const step title_then_enter[2] = { { OP_TITLE, 0, 0, 0 }, { OP_KEY, 0, 0x0D, 0 } };

    g_title_want = "Language change";
    set_script(title_then_enter, 2);
    CHECK(call_box(0, 0, "t", "Language change") == 1);
}

static void suite_nested(void)
{
    static step outer[7];
    ss_win_view v;

    g_owner = ss_win_host_create("test", 0, 0, 0, 100, 100, no_paint, NULL);
    outer[0] = (step){ OP_DISABLED, 0, 1, 0 };
    outer[1] = (step){ OP_NESTED, 1, 0, 4u };
    outer[2] = (step){ OP_DISABLED, 1, 1, 0 };
    outer[3] = (step){ OP_KEY, 0, 0x1B, 0 };
    outer[4] = (step){ OP_DISABLED, 1, 0, 0 };
    outer[5] = (step){ OP_DISABLED, 0, 1, 0 };
    outer[6] = (step){ OP_KEY, 1, 0x0D, 0 };
    set_script(outer, 7);
    CHECK(call_box(g_owner, 0, "t", "c") == 1);
    CHECK(cur == 7);
    CHECK(g_nested == 7u);
    CHECK(ss_win_get(g_owner, &v) == 1 && (v.style & 0x08000000u) == 0u);
}

static void suite_ansi(void)
{
    static const step enter[1] = { { OP_KEY, 0, 0x0D, 0 } };
    uint64_t ret;

    set_script(enter, 1);
    g_outer = 0;
    R[4] = (uint64_t)(uintptr_t)&gstack[256];
    R[1] = 0;
    R[2] = (uint64_t)(uintptr_t)"A\nB";
    R[8] = (uint64_t)(uintptr_t)"Cap";
    R[9] = 0;
    ss_imp_MessageBoxA();
    ret = R[0];
    CHECK(ret == 1);
    CHECK(ntexts == 4u);
    CHECK(strcmp(texts[0], "Cap") == 0 && strcmp(texts[1], "A") == 0 && strcmp(texts[2], "B") == 0 && strcmp(texts[3], "OK") == 0);

    /* CP_ACP is CP1252 (ss_emulated_locale.acp): 0x80 is U+20AC and 0xE9 is U+00E9, the units that are drawn (not the bytes as Latin-1 units) */
    set_script(enter, 1);
    R[1] = 0;
    R[2] = (uint64_t)(uintptr_t)"\x80\xE9";
    R[8] = (uint64_t)(uintptr_t)"Cap";
    R[9] = 0;
    ss_imp_MessageBoxA();
    ret = R[0];
    CHECK(ret == 1);
    CHECK(ntexts == 3u);
    CHECK(units[1][0] == 0x20ACu && units[1][1] == 0x00E9u);
}

/* the window with the keyboard focus of the one thread (GetFocus), 0 when none */
static uint64_t focus_now(void)
{
    ss_imp_GetFocus();
    return R[0];
}

/* A window of the thread has the focus when the box is shown: the Enter key must reach the box (OP_KEY checks the routing), and the focus goes back to that
 * window when the box closes, both when it is an unowned window and when it is the owner. */
static void suite_focus(void)
{
    static const step enter[1] = { { OP_KEY, 0, 0x0D, 0 } };
    uint64_t other;

    other = ss_win_host_create("test", 0, 300, 300, 100, 100, no_paint, NULL);
    ss_win_host_focus("test", other);
    CHECK(focus_now() == other);
    set_script(enter, 1);
    CHECK(call_box(0, 0, "t", "c") == 1);
    CHECK(cur == 1);
    CHECK(focus_now() == other);

    g_owner = ss_win_host_create("test", 0, 0, 0, 100, 100, no_paint, NULL);
    ss_win_host_focus("test", g_owner);
    CHECK(focus_now() == g_owner);
    set_script(enter, 1);
    CHECK(call_box(g_owner, 0, "t", "c") == 1);
    CHECK(cur == 1);
    CHECK(focus_now() == g_owner);
}

/* The owner is destroyed by a guest procedure that runs in the box's loop (a dispatched WM_TIMER): the owned host goes with it, and the box ends with
 * the Escape answer (IDCANCEL of OK / Cancel) instead of waiting for a message of a window that is gone. */
static void suite_ownerdead(void)
{
    static const step timer[1] = { { OP_TIMER, 0, 0, 0 } };
    ss_win_view v;

    g_owner = ss_win_host_create("test", 0, 0, 0, 100, 100, no_paint, NULL);
    g_destroy_in_guest = g_owner;
    set_script(timer, 1);
    CHECK(call_box(g_owner, 1, "t", "c") == 2);
    CHECK(cur == 1);
    CHECK(g_destroy_in_guest == 0);
    CHECK(ss_win_get(g_owner, &v) == 1 && !v.live);
    CHECK(ss_win_get(g_outer, &v) == 1 && !v.live);
}

/* The owner of the box is a window with a guest procedure, and it is the active window. The activation of the box sends it a message, and the
 * procedure shows a nested box before the outer box has been painted (its first WM_PAINT is still pending). The nested loop retrieves that paint:
 * the outer box must be painted there by its own painter, not only validated, so its last paint draws the caption, the text and the button. */
static void suite_outerpaint(void)
{
    static const step answers[2] = { { OP_KEY, 0, 0x0D, 0 }, { OP_KEY, 1, 0x0D, 0 } };
    uint64_t owner;
    int k;

    owner = ss_win_host_create("test", 0, 0, 0, 100, 100, no_paint, NULL);
    set_wndproc(owner, 0x400000u);
    ss_win_host_focus("test", owner);
    g_nest_proc = 0x400000u;
    g_nest_pending = 1;
    set_script(answers, 2);
    CHECK(call_box(0, 0, "t", "c") == 1);
    CHECK(g_nest_pending == 0);
    CHECK(cur == 2);
    CHECK(g_nested == 1u);
    k = last_snap(g_outer);
    CHECK(k >= 0);
    CHECK(snaps[k].n == 3u);
    CHECK(strcmp(snaps[k].texts[0], "c") == 0 && strcmp(snaps[k].texts[1], "t") == 0 && strcmp(snaps[k].texts[2], "OK") == 0);
}

/* A WM_PAINT that a guest's own message pump retrieves (DispatchMessage) goes to the window's painter, and the window is validated: it is not
 * retrieved again (the same message would come back on every retrieval). */
static void suite_dispatchpaint(void)
{
    uint8_t msg[64];
    uint64_t h, hv;
    uint32_t mv = SS_WM_PAINT;

    h = ss_win_host_create("test", 0, 0, 0, 100, 100, count_paint, NULL);
    CHECK(ss_win_has_paint(0) == 1);
    memset(msg, 0, sizeof msg);
    hv = h;
    memcpy(msg + SS_MSG_OFF_HWND, &hv, sizeof hv);
    memcpy(msg + SS_MSG_OFF_MESSAGE, &mv, sizeof mv);
    R[1] = (uint64_t)(uintptr_t)msg;
    ss_imp_DispatchMessageW();
    CHECK(g_counted_paints == 1u);
    CHECK(ss_win_has_paint(0) == 0);
}

/* A host window has no guest procedure, and every way of sending it a message reaches call_wndproc: SendMessageW answers it as DefWindowProcW does
 * (HTCLIENT for WM_NCHITTEST inside the window, the painter for WM_PAINT). The owner's procedure can send it one (GetFocus gives the box while it is shown). */
static void suite_sendmsg(void)
{
    uint64_t h = ss_win_host_create("test", 0, 0, 0, 100, 100, count_paint, NULL);

    R[1] = h;
    R[2] = SS_WM_NCHITTEST;
    R[8] = 0;
    R[9] = (50u << 16) | 50u;
    ss_imp_SendMessageW();
    CHECK(R[0] == (uint64_t)SS_HTCLIENT);

    g_counted_paints = 0;
    R[1] = h;
    R[2] = SS_WM_PAINT;
    R[8] = 0;
    R[9] = 0;
    ss_imp_SendMessageW();
    CHECK(g_counted_paints == 1u);
    CHECK(ss_win_has_paint(0) == 0);
}

/* The message another thread sent to the box's host window is answered in the receiving thread (ss_win_process_sent, the retrieval of the drag loop):
 * the result is the default processing's answer, and the sender is woken. */
static void suite_sentmsg(void)
{
    uint64_t h = ss_win_host_create("test", 0, 0, 0, 100, 100, no_paint, NULL);

    memset(&g_sent, 0, sizeof g_sent);
    g_sent.hwnd = h;
    g_sent.msg = SS_WM_NCHITTEST;
    g_sent.lp = (50u << 16) | 50u;
    g_sent_pending = 1;
    ss_win_process_sent("test");
    CHECK(g_sent_pending == 0);
    CHECK(g_sent.done == 1);
    CHECK(g_sent.result == (uint64_t)SS_HTCLIENT);
}

/* an OS worker thread (ss_is_os_worker) gives the engine's notice: no window is made, nothing stops, and the owner thread (the first one to make a window) is still the main thread */
static void *os_thread_notice(void *arg)
{
    (void)arg;
    ss_is_os_worker = 1;
    ss_msgbox_notice("The selected audio output could not be used.");
    ss_is_os_worker = 0;
    return NULL;
}

static void suite_osnotice(void)
{
    static const step enter[1] = { { OP_KEY, 0, 0x0D, 0 } };
    pthread_t t;

    CHECK(ss_win_count() == 0);
    CHECK(pthread_create(&t, NULL, os_thread_notice, NULL) == 0);
    CHECK(pthread_join(t, NULL) == 0);
    CHECK(ss_win_count() == 0);
    set_script(enter, 1);
    CHECK(call_box(0, 0, "t", "c") == 1);
}

/* WEB-07: a storage notice the page asked for is shown by the owner thread's next message retrieval (GetMessageW): the box takes the Enter of the script, the retrieval
 * then returns the message the script posts, and a notice that was shown is not shown again */
static void suite_storagenotice(void)
{
    static const step seq[2] = { { OP_KEY, 0, 0x0D, 0 }, { OP_TIMER, 0, 0, 0 } };
    uint8_t msg[64];

    memset(msg, 0, sizeof msg);
    set_script(seq, 2);
    ss_msgbox_storage_notice_request();
    R[1] = (uint64_t)(uintptr_t)msg;
    R[2] = 0;
    R[8] = 0;
    R[9] = 0;
    R[4] = (uint64_t)(uintptr_t)&gstack[256];
    ss_imp_GetMessageW();
    CHECK(R[0] == 1);
    CHECK(cur == 2);
    CHECK(g_outer != 0 && !ss_win_hwnd_is_live(g_outer));
    CHECK(*(uint32_t *)(msg + SS_MSG_OFF_MESSAGE) == SS_WM_TIMER);
    CHECK(ss_msgbox_storage_notice_take() == 0);
}

/* Issue #3127: a guest's MessageBoxW and MessageBoxA on an OS worker thread are sent to thread 0. The worker's calls wait; the owner's retrieval (ss_win_process_sent, called
 * here as the owner's loop does) shows each box and takes the Enter of the script, and the worker's calls return IDOK with the box drawn in the owner. Nothing stops. */
static uint16_t g_wt[64], g_wc[64];
static char g_at[8] = "t", g_ac[8] = "c";
static uint64_t g_worker_w, g_worker_a, g_wtype;

static void *os_thread_box(void *arg)
{
    (void)arg;
    ss_is_os_worker = 1;
    R[1] = 0;
    R[2] = (uint64_t)(uintptr_t)g_wt;
    R[8] = (uint64_t)(uintptr_t)g_wc;
    R[9] = g_wtype;
    ss_imp_MessageBoxW();
    g_worker_w = R[0];
    R[1] = 0;
    R[2] = (uint64_t)(uintptr_t)g_at;
    R[8] = (uint64_t)(uintptr_t)g_ac;
    R[9] = g_wtype;
    ss_imp_MessageBoxA();
    g_worker_a = R[0];
    ss_is_os_worker = 0;
    return NULL;
}

static void suite_osbox(void)
{
    static const step enter[2] = { { OP_KEY, 0, 0x0D, 0 }, { OP_KEY, 0, 0x0D, 0 } };
    pthread_t t;
    unsigned round, spins;
    int k;

    wstr(g_wt, "t");
    wstr(g_wc, "c");
    set_script(enter, 2);
    R[4] = (uint64_t)(uintptr_t)&gstack[256];
    CHECK(pthread_create(&t, NULL, os_thread_box, NULL) == 0);
    for (round = 0; round < 2; round++) {
        for (spins = 0; __atomic_load_n(&g_fwd, __ATOMIC_ACQUIRE) == NULL; spins++) {
            CHECK(spins < 10000000u);
            sched_yield();
        }
        g_outer = 0;
        ss_win_process_sent("test");
        k = last_snap(g_outer);
        CHECK(k >= 0);
        CHECK(snaps[k].n == 3u);
        CHECK(strcmp(snaps[k].texts[0], "c") == 0 && strcmp(snaps[k].texts[1], "t") == 0 && strcmp(snaps[k].texts[2], "OK") == 0);
    }
    CHECK(pthread_join(t, NULL) == 0);
    CHECK(g_worker_w == 1u);
    CHECK(g_worker_a == 1u);
    CHECK(cur == 2);
}

/* Issue #3127: no thread scheduler is linked, so the box cannot be sent: the call answers 0 (the failure of the page) and writes one line to stderr. Nothing is shown. */
static void suite_osnosched(void)
{
    pthread_t t;

    wstr(g_wt, "t");
    wstr(g_wc, "c");
    R[4] = (uint64_t)(uintptr_t)&gstack[256];
    CHECK(pthread_create(&t, NULL, os_thread_box, NULL) == 0);
    CHECK(pthread_join(t, NULL) == 0);
    CHECK(g_worker_w == 0u);
    CHECK(g_worker_a == 0u);
    CHECK(ss_win_count() == 0);
}

/* Issue #3127: a button set the page does not list is refused on the worker (0 and one stderr line per call); the owner thread is not asked, so the run is not stopped. */
static void suite_osbadtype(void)
{
    pthread_t t;

    wstr(g_wt, "t");
    wstr(g_wc, "c");
    g_wtype = 7;
    R[4] = (uint64_t)(uintptr_t)&gstack[256];
    CHECK(pthread_create(&t, NULL, os_thread_box, NULL) == 0);
    CHECK(pthread_join(t, NULL) == 0);
    CHECK(g_worker_w == 0u);
    CHECK(g_worker_a == 0u);
    CHECK(ss_win_count() == 0);
}

int main(int argc, char **argv)
{
    const char *suite = argc > 1 ? argv[1] : "";

    if (strcmp(suite, "buttons") == 0) suite_buttons();
    else if (strcmp(suite, "clicks") == 0) suite_clicks();
    else if (strcmp(suite, "inputclick") == 0) suite_inputclick();
    else if (strcmp(suite, "drag") == 0) suite_drag();
    else if (strcmp(suite, "owner") == 0) suite_owner();
    else if (strcmp(suite, "nested") == 0) suite_nested();
    else if (strcmp(suite, "ansi") == 0) suite_ansi();
    else if (strcmp(suite, "focus") == 0) suite_focus();
    else if (strcmp(suite, "keys") == 0) suite_keys();
    else if (strcmp(suite, "ownerdead") == 0) suite_ownerdead();
    else if (strcmp(suite, "outerpaint") == 0) suite_outerpaint();
    else if (strcmp(suite, "dispatchpaint") == 0) suite_dispatchpaint();
    else if (strcmp(suite, "sendmsg") == 0) suite_sendmsg();
    else if (strcmp(suite, "sentmsg") == 0) suite_sentmsg();
    else if (strcmp(suite, "osnotice") == 0) suite_osnotice();
    else if (strcmp(suite, "osbox") == 0) suite_osbox();
    else if (strcmp(suite, "osnosched") == 0) suite_osnosched();
    else if (strcmp(suite, "osbadtype") == 0) suite_osbadtype();
    else if (strcmp(suite, "storagenotice") == 0) suite_storagenotice();
    else if (strcmp(suite, "title") == 0) suite_title();
    else {
        fprintf(stderr, "unknown suite `%s`\n", suite);
        return 2;
    }
    return 0;
}
"#;

/// The scheduler of ss_thread.c as the box of an OS worker needs it (ss_thread_send, ss_thread_wait_sent, ss_thread_sent_done): the request goes to thread 0,
/// the worker waits until the owner's retrieval sets its done flag. Linked only by the runs with a scheduler (run_msgbox_suite_with); without them ss_wall_ia2.c
/// finds no scheduler and answers 0 with a stderr line.
const C_MSGBOX_SCHED_STUBS: &str = r#"
#include <sched.h>
#include <stdint.h>
#include <stdlib.h>

#include "ss_thread.h"

extern ss_sent *g_fwd;

void ss_thread_send(unsigned to, ss_sent *s)
{
    if (to != 0u) abort();
    __atomic_store_n(&g_fwd, s, __ATOMIC_RELEASE);
}

void ss_thread_wait_sent(const char *api, ss_sent *s, unsigned to)
{
    (void)api;
    (void)to;
    while (!__atomic_load_n(&s->done, __ATOMIC_ACQUIRE)) sched_yield();
}

void ss_thread_sent_done(ss_sent *s)
{
    __atomic_store_n(&s->done, 1, __ATOMIC_RELEASE);
}
"#;

fn run_msgbox_suite(suite: &str) {
    run_msgbox_suite_with(suite, true);
}

/// Builds the message box harness (with C_MSGBOX_SCHED_STUBS when `scheduler`) and runs `suite`; returns the run's stderr.
fn run_msgbox_suite_with(suite: &str, scheduler: bool) -> String {
    let runtime_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
    let base = env::temp_dir().join(format!("ss_msgbox_{}_{suite}", std::process::id()));
    let c_path = base.with_extension("c");
    let sched_path = base.with_extension("sched.c");
    let bin_path = base.with_extension("bin");
    let _cleanup = TempFiles(vec![c_path.clone(), sched_path.clone(), bin_path.clone()]);

    fs::write(&c_path, C_MSGBOX_HARNESS).expect("write C message box harness");
    let mut sources = vec![c_path.clone()];
    if scheduler {
        fs::write(&sched_path, C_MSGBOX_SCHED_STUBS).expect("write C scheduler stubs");
        sources.push(sched_path.clone());
    }
    let compile = Command::new("cc")
        .args([
            "-std=gnu11",
            "-O2",
            "-Wall",
            "-Wextra",
            "-Werror",
            // ss_win.c compares an int with a size_t at two lines (356, 8083); the product build does not pass -Wextra.
            "-Wno-sign-compare",
            "-pthread",
        ])
        .arg(format!("-I{}", runtime_dir.display()))
        .args(&sources)
        .arg(runtime_dir.join("ss_win.c"))
        .arg(runtime_dir.join("ss_class.c"))
        .arg(runtime_dir.join("ss_input.c"))
        .arg(runtime_dir.join("ss_cursor.c"))
        .arg(runtime_dir.join("ss_locale.c"))
        .arg(runtime_dir.join("ss_wall_ia2.c"))
        .arg("-lm")
        .arg("-o")
        .arg(&bin_path)
        .output()
        .expect("invoke cc to compile message box test");
    assert!(
        compile.status.success(),
        "cc failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        compile.status,
        String::from_utf8_lossy(&compile.stdout),
        String::from_utf8_lossy(&compile.stderr),
    );

    let run = Command::new(&bin_path)
        .arg(suite)
        .output()
        .expect("run compiled message box test");
    assert!(
        run.status.success(),
        "message box `{suite}` test failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        run.status,
        String::from_utf8_lossy(&run.stdout),
        String::from_utf8_lossy(&run.stderr),
    );
    String::from_utf8_lossy(&run.stderr).into_owned()
}

#[test]
fn msgbox_modal_seven_button_sets_draw_their_labels_and_enter_answers_the_default() {
    run_msgbox_suite("buttons");
}

#[test]
fn msgbox_modal_click_on_a_button_and_escape_answer_the_button_id() {
    run_msgbox_suite("clicks");
}

#[test]
fn msgbox_modal_press_and_release_through_the_input_path_answer_the_button() {
    run_msgbox_suite("inputclick");
}

#[test]
fn msgbox_modal_press_and_release_on_different_buttons_answer_nothing_until_enter_or_a_matching_click() {
    run_msgbox_suite("drag");
}

#[test]
fn msgbox_modal_window_text_is_the_caption_the_window_table_lists() {
    run_msgbox_suite("title");
}

#[test]
fn msgbox_modal_owner_is_disabled_while_the_box_is_shown_and_restored_after() {
    run_msgbox_suite("owner");
}

#[test]
fn msgbox_modal_nested_box_keeps_the_outer_answer_and_the_owner_states() {
    run_msgbox_suite("nested");
}

#[test]
fn msgbox_modal_ansi_form_draws_the_split_text_and_answers_enter() {
    run_msgbox_suite("ansi");
}

#[test]
fn msgbox_modal_takes_the_keyboard_focus_and_gives_it_back_when_it_closes() {
    run_msgbox_suite("focus");
}

#[test]
fn msgbox_modal_owner_destroyed_during_the_loop_ends_the_box_with_escape() {
    run_msgbox_suite("ownerdead");
}

#[test]
fn msgbox_modal_outer_box_is_painted_by_a_nested_loop_before_its_first_paint() {
    run_msgbox_suite("outerpaint");
}

#[test]
fn msgbox_modal_paint_retrieved_by_dispatch_message_is_painted_and_validated() {
    run_msgbox_suite("dispatchpaint");
}

#[test]
fn msgbox_modal_sendmessage_to_the_host_window_gets_its_default_processing() {
    run_msgbox_suite("sendmsg");
}

#[test]
fn msgbox_modal_sent_message_to_the_host_window_is_answered_by_its_default_processing() {
    run_msgbox_suite("sentmsg");
}

#[test]
fn msgbox_modal_notice_from_an_os_worker_thread_is_not_stopped_and_leaves_the_owner_alone() {
    run_msgbox_suite("osnotice");
}

/// Issue #3127: a guest's MessageBoxW and MessageBoxA on an OS worker thread are shown by the owner thread, and the worker gets the answer (IDOK).
#[test]
fn msgbox_modal_box_from_an_os_worker_thread_is_shown_by_the_owner_thread_and_answered() {
    run_msgbox_suite("osbox");
}

/// Issue #3127: with no thread scheduler the box cannot be sent to the owner thread: the call answers 0 and writes one line per call to stderr; nothing stops.
#[test]
fn msgbox_modal_box_from_an_os_worker_thread_without_a_scheduler_answers_zero_and_logs_a_line() {
    let stderr = run_msgbox_suite_with("osnosched", false);
    assert_eq!(
        stderr.matches("fle: MessageBoxW not shown (").count(),
        1,
        "stderr:\n{stderr}"
    );
    assert_eq!(
        stderr.matches("fle: MessageBoxA not shown (").count(),
        1,
        "stderr:\n{stderr}"
    );
}

/// Issue #3127: a button set the page does not list is refused on an OS worker thread as well: the call answers 0 and writes one line per call to stderr, and nothing stops.
#[test]
fn msgbox_modal_box_from_an_os_worker_thread_with_an_unlisted_button_set_answers_zero_and_logs_a_line() {
    let stderr = run_msgbox_suite_with("osbadtype", false);
    assert_eq!(
        stderr
            .matches("fle: MessageBoxW not shown (uType holds a button set")
            .count(),
        1,
        "stderr:\n{stderr}"
    );
    assert_eq!(
        stderr
            .matches("fle: MessageBoxA not shown (uType holds a button set")
            .count(),
        1,
        "stderr:\n{stderr}"
    );
}

/// Issue #2786 (WEB-07): a storage notice the page asked for is shown at the owner thread's next GetMessageW, and only once.
#[test]
fn msgbox_storage_notice_requested_by_the_page_is_shown_at_the_next_message_retrieval() {
    run_msgbox_suite("storagenotice");
}

#[test]
fn msgbox_modal_tab_moves_the_focus_and_space_answers_the_focused_button() {
    run_msgbox_suite("keys");
}

/// Issue #2060: d3d8.dll (virtual module N = 47, ss_modules.c) for the LoadLibraryW of Fruity LSD (#2045). The harness links the
/// loader and the module table only. The module loads, and again to the same handle; it has no export row, so GetProcAddress
/// gives NULL and 127. propsys.dll stays absent.
const C_D3D8_HARNESS: &str = r#"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_imports.h"
#include "ss_modules.h"
#include "ss_load.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

uint64_t R[16];
static uint32_t g_last_err;
static uint16_t g_wbuf[64];

void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "UNEXPECTED ss_stop(%s): %s\n", api ? api : "", why ? why : "");
    abort();
}

void ss_warn(const char *api, uint64_t value)
{
    (void)api;
    (void)value;
}

void ss_set_last_error(uint32_t code)
{
    g_last_err = code;
}

size_t ss_w_len(const uint16_t *s)
{
    size_t n = 0;
    while (s[n]) n++;
    return n;
}

uint16_t *ss_w_read_alloc(const char *api, uint64_t guest, size_t maxlen, size_t *len)
{
    const uint16_t *s = (const uint16_t *)(uintptr_t)guest;
    size_t n = ss_w_len(s);
    uint16_t *out;

    if (n > maxlen) ss_stop(api, "too long");
    out = (uint16_t *)malloc((n + 1u) * sizeof(uint16_t));
    CHECK(out != NULL);
    memcpy(out, s, (n + 1u) * sizeof(uint16_t));
    if (len) *len = n;
    return out;
}

/* One row of another module; no row has d3d8.dll in its dll column. */
const ss_resp_entry ss_resp_table[] = {
    { "kernel32.dll", "GetProcAddress", UINT64_C(0x7FF9000000A0), ss_imp_GetProcAddress },
};
const uint64_t ss_resp_count = 1;

static uint64_t wstr(const char *s)
{
    size_t n = strlen(s), i;

    for (i = 0; i <= n; i++) g_wbuf[i] = (uint16_t)s[i];
    return (uint64_t)(uintptr_t)g_wbuf;
}

int main(void)
{
    uint64_t h;

    R[1] = wstr("d3d8.dll");
    ss_imp_LoadLibraryW();
    h = R[0];
    CHECK(h != 0u);
    R[1] = wstr("d3d8.dll");
    ss_imp_LoadLibraryW();
    CHECK(R[0] == h);

    R[1] = h;
    R[2] = (uint64_t)(uintptr_t)"Direct3DCreate8";
    g_last_err = 0;
    ss_imp_GetProcAddress();
    CHECK(R[0] == 0u);
    CHECK(g_last_err == 127u);

    /* propsys.dll stays absent (ss_load_absent[] keeps it) */
    R[1] = wstr("propsys.dll");
    ss_imp_LoadLibraryW();
    CHECK(R[0] == 0u);
    return 0;
}
"#;

#[test]
fn d3d8_module_loads_and_has_no_export() {
    let runtime_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
    let base = env::temp_dir().join(format!("ss_d3d8_{}", std::process::id()));
    let c_path = base.with_extension("c");
    let bin_path = base.with_extension("bin");
    let _cleanup = TempFiles(vec![c_path.clone(), bin_path.clone()]);

    fs::write(&c_path, C_D3D8_HARNESS).expect("write C d3d8 harness");
    let compile = Command::new("cc")
        .args(["-std=gnu11", "-O2", "-Wall", "-Wextra", "-Werror"])
        .arg(format!("-I{}", runtime_dir.display()))
        .arg(&c_path)
        .arg(runtime_dir.join("ss_load.c"))
        .arg(runtime_dir.join("ss_modules.c"))
        .arg("-o")
        .arg(&bin_path)
        .output()
        .expect("invoke cc to compile d3d8 test");
    assert!(
        compile.status.success(),
        "cc failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        compile.status,
        String::from_utf8_lossy(&compile.stdout),
        String::from_utf8_lossy(&compile.stderr),
    );

    let run = Command::new(&bin_path).output().expect("run compiled d3d8 test");
    assert!(
        run.status.success(),
        "d3d8 test failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        run.status,
        String::from_utf8_lossy(&run.stdout),
        String::from_utf8_lossy(&run.stderr),
    );
}

/// An anonymous PAGE_READWRITE object is mapped (ss_vmap.c, the mmap path of the native build), and ImageNtHeader answers
/// on the base of that view (ss_imagehlp.c). The view is zero-filled, so the headers are written into it by the harness.
const C_IMAGEHLP_VIEW_HARNESS: &str = r#"
#include <setjmp.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_imports.h"
#include "ss_sys.h"
#include "ss_vfs.h"
#include "ss_vmap.h"
#include "ss_imagehlp.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

#define VIEW_BYTES 8192u
#define PAGE_READWRITE_ 0x04u
#define FILE_MAP_WRITE_ 0x02u

uint64_t R[16];
static uint64_t g_stack[16];

static int g_expect_stop;
static jmp_buf g_stop_jmp;
static char g_stop_why[512];
static uint64_t g_probe;

void ss_warn_once(const char *api, const char *why) { (void)api; (void)why; }
void ss_stop(const char *api, const char *why)
{
    if (g_expect_stop) {
        snprintf(g_stop_why, sizeof g_stop_why, "%s: %s", api ? api : "", why ? why : "");
        longjmp(g_stop_jmp, 1);
    }
    fprintf(stderr, "UNEXPECTED ss_stop(%s): %s\n", api ? api : "", why ? why : "");
    abort();
}

void ss_set_last_error(uint32_t code)
{
    (void)code;
}

/* ss_vmap.c links these. The test only creates and maps an anonymous object, so none of them is reached. */
int ss_sys_region_at(uint64_t addr, ss_sys_region_view *out)
{
    (void)addr;
    (void)out;
    abort();
}

void ss_sys_set_protection(uint64_t from, uint64_t to, uint32_t win_prot)
{
    (void)from;
    (void)to;
    (void)win_prot;
    abort();
}

int ss_vfs_file_info(const char *api, uint64_t h, const uint8_t **data, uint64_t *size, unsigned *can_read,
                     unsigned *can_write)
{
    (void)api;
    (void)h;
    (void)data;
    (void)size;
    (void)can_read;
    (void)can_write;
    abort();
}

void ss_vfs_add_close_hook(int (*hook)(uint64_t h))
{
    (void)hook;
}

static void put_u32(uint8_t *b, uint64_t o, uint32_t v)
{
    memcpy(b + o, &v, 4);
}

static void write_headers(uint8_t *img, uint32_t lfanew)
{
    img[0] = 'M';
    img[1] = 'Z';
    put_u32(img, 0x3cu, lfanew);
    memcpy(img + lfanew, "PE\0\0", 4);
}

static uint64_t image_nt_header(uint64_t base)
{
    R[1] = base;
    ss_imp_ImageNtHeader();
    return R[0];
}

static int probe_stops(void)
{
    g_expect_stop = 1;
    if (setjmp(g_stop_jmp) == 0) {
        (void)image_nt_header(g_probe);
        g_expect_stop = 0;
        return 0;
    }
    g_expect_stop = 0;
    return strstr(g_stop_why, "ImageNtHeader") != NULL;
}

int main(void)
{
    uint64_t mapping, view, len = 0;
    uint8_t *img;

    /* CreateFileMappingW(INVALID_HANDLE_VALUE, NULL, PAGE_READWRITE, 0, VIEW_BYTES, NULL) */
    memset(g_stack, 0, sizeof g_stack);
    g_stack[5] = VIEW_BYTES;
    R[4] = (uint64_t)(uintptr_t)g_stack;
    R[1] = SS_INVALID_HANDLE_VALUE;
    R[2] = 0;
    R[8] = PAGE_READWRITE_;
    R[9] = 0;
    ss_imp_CreateFileMappingW();
    mapping = R[0];
    CHECK(mapping != 0);

    /* MapViewOfFile(mapping, FILE_MAP_WRITE, 0, 0, 0): the view is the whole object */
    memset(g_stack, 0, sizeof g_stack);
    R[4] = (uint64_t)(uintptr_t)g_stack;
    R[1] = mapping;
    R[2] = FILE_MAP_WRITE_;
    R[8] = 0;
    R[9] = 0;
    ss_imp_MapViewOfFile();
    view = R[0];
    CHECK(view != 0);
    img = (uint8_t *)(uintptr_t)view;

    CHECK(ss_vmap_view_at_base(view, &len) == 1 && len == VIEW_BYTES);
    CHECK(ss_vmap_view_at_base(view + 0x80u, &len) == 0);

    write_headers(img, 0x80u);
    CHECK(image_nt_header(view) == view + 0x80u);

    /* the PE signature in the last four bytes of the view lies inside it */
    write_headers(img, VIEW_BYTES - 4u);
    CHECK(image_nt_header(view) == view + VIEW_BYTES - 4u);

    /* a header that fails the check answers NULL */
    write_headers(img, 0x80u);
    img[0] = 'X';
    CHECK(image_nt_header(view) == 0);

    write_headers(img, 0x80u);
    img[0x80] = 'Q';
    CHECK(image_nt_header(view) == 0);

    write_headers(img, 0x10u);
    CHECK(image_nt_header(view) == 0);

    /* e_lfanew whose signature would start inside the view but end past it: only the field is written */
    write_headers(img, 0x80u);
    put_u32(img, 0x3cu, VIEW_BYTES - 3u);
    CHECK(image_nt_header(view) == 0);

    /* an address inside the view, and the address just past its end, are not the base of a view: ImageNtHeader stops */
    g_probe = view + 0x80u;
    CHECK(probe_stops());
    g_probe = view + VIEW_BYTES;
    CHECK(probe_stops());

    return 0;
}
"#;

#[test]
fn imagehlp_answers_the_pe_header_of_a_mapped_view() {
    let runtime_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
    let pid = std::process::id();
    let base = env::temp_dir().join(format!("ss_imagehlp_view_{pid}"));
    let c_path = base.with_extension("c");
    let bin_path = base.with_extension("bin");
    let _cleanup = TempFiles(vec![c_path.clone(), bin_path.clone()]);

    fs::write(&c_path, C_IMAGEHLP_VIEW_HARNESS).expect("write C ImageNtHeader view harness");

    let compile = Command::new("cc")
        .args(["-std=gnu11", "-O2", "-Wall", "-Wextra", "-Werror"])
        .arg(format!("-I{}", runtime_dir.display()))
        .arg(&c_path)
        .arg(runtime_dir.join("ss_imagehlp.c"))
        .arg(runtime_dir.join("ss_vmap.c"))
        .arg("-o")
        .arg(&bin_path)
        .output()
        .expect("invoke cc to compile the ImageNtHeader view test");

    assert!(
        compile.status.success(),
        "cc failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        compile.status,
        String::from_utf8_lossy(&compile.stdout),
        String::from_utf8_lossy(&compile.stderr),
    );

    let run = Command::new(&bin_path)
        .output()
        .expect("run compiled ImageNtHeader view test");

    assert!(
        run.status.success(),
        "ImageNtHeader view test failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        run.status,
        String::from_utf8_lossy(&run.stdout),
        String::from_utf8_lossy(&run.stderr),
    );
}

/// PIN-04: a module file that the volume holds and this build cannot run (native code that was not lifted) answers as a module that is
/// not there: NULL and ERROR_MOD_NOT_FOUND, logged as load-isolated, and the run goes on. A path with no file gets the same answer.
const C_LOAD_ISOLATED_HARNESS: &str = r#"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_imports.h"
#include "ss_modules.h"
#include "ss_load.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

uint64_t R[16];
static uint32_t g_last_err;
static int g_peek_calls;

static const char unlifted_path[] = "C:\\Program Files\\Image-Line\\FL Studio 21\\Plugins\\Fruity\\Effects\\Unlifted.dll";
static const char missing_path[] = "C:\\Program Files\\Image-Line\\FL Studio 21\\Plugins\\Fruity\\Effects\\Missing.dll";

void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "UNEXPECTED ss_stop(%s): %s\n", api ? api : "", why ? why : "");
    abort();
}

void ss_warn(const char *api, uint64_t value)
{
    (void)api;
    (void)value;
}

void ss_set_last_error(uint32_t code)
{
    g_last_err = code;
}

size_t ss_w_len(const uint16_t *s)
{
    size_t n = 0;
    while (s[n]) n++;
    return n;
}

uint16_t *ss_w_read_alloc(const char *api, uint64_t guest, size_t maxlen, size_t *len)
{
    const uint16_t *s = (const uint16_t *)(uintptr_t)guest;
    size_t n = ss_w_len(s);
    uint16_t *out;
    if (n > maxlen) ss_stop(api, "too long");
    out = (uint16_t *)malloc((n + 1u) * sizeof(uint16_t));
    CHECK(out != NULL);
    memcpy(out, s, (n + 1u) * sizeof(uint16_t));
    if (len) *len = n;
    return out;
}

void ss_imp_ILVideo_LoadBitmap(void)
{
    R[0] = 1u;
}

/* the volume holds one file: the unlifted DLL, which is not a module this build can run */
int ss_vfs_guest_is_file(const char *api, uint64_t guest)
{
    const uint16_t *wpath = (const uint16_t *)(uintptr_t)guest;
    size_t i;
    (void)api;
    g_peek_calls++;
    for (i = 0; unlifted_path[i]; i++)
        if (wpath[i] != (uint8_t)unlifted_path[i]) return 0;
    return wpath[i] == 0;
}

static void to_utf16(const char *s, uint16_t *buf, size_t cap)
{
    size_t n = strlen(s);
    CHECK(n + 1u <= cap);
    for (size_t i = 0; i <= n; i++) buf[i] = (uint16_t)(unsigned char)s[i];
}

int main(void)
{
    uint16_t wpath[300];

    to_utf16(unlifted_path, wpath, 300u);
    R[1] = (uint64_t)(uintptr_t)wpath;
    R[0] = 99u;
    ss_imp_LoadLibraryW();
    CHECK(g_peek_calls > 0);
    CHECK(R[0] == 0u);
    CHECK(g_last_err == 126u);

    to_utf16(missing_path, wpath, 300u);
    R[1] = (uint64_t)(uintptr_t)wpath;
    g_last_err = 0u;
    ss_imp_LoadLibraryW();
    CHECK(R[0] == 0u);
    CHECK(g_last_err == 126u);
    return 0;
}
"#;

/// PIN-04: a real module whose image the link cannot map (ss_realmod_map_image answers -1, as when its separate module fails to load) answers
/// LoadLibrary with NULL and ERROR_MOD_NOT_FOUND. The module stays not loaded, keeps no reference, and a later request tries again.
const C_REALMOD_MAP_FAIL_HARNESS: &str = r#"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

#include "ss_runtime.h"
#include "ss_sse.h"
#include "ss_env.h"
#include "ss_realmod.h"
#include "ss_dispatch.h"
#include "ss_x87.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

uint64_t R[16];
ss_xmm X[16];
ss_eflags FL;
_Thread_local ss_f80 ss_x87_r[8];
_Thread_local ss_x87_state ss_x87 = { 0x037F, 0x0000, 0xFFFF };
const ss_fn_entry ss_dispatch_table[] = { { 0, 0 } };
const uint64_t ss_dispatch_count = 0;
unsigned ss_callback_depth(void) { return 0; }
void ss_callback_depth_set(unsigned d) { (void)d; }
static uint32_t g_last_err;
static int g_map_calls;

const ss_realmod_entry ss_realmod_table[] = { { "unlifted_plugin.dll", UINT64_C(0x10000000) } };
const uint64_t ss_realmod_count = 1;

int ss_realmod_map_image(const char *api, int idx)
{
    (void)api;
    (void)idx;
    g_map_calls++;
    return -1;
}

void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "UNEXPECTED ss_stop(%s): %s\n", api ? api : "", why ? why : "");
    abort();
}

void ss_warn(const char *api, uint64_t value)
{
    (void)api;
    (void)value;
}

void ss_set_last_error(uint32_t code)
{
    g_last_err = code;
}

uint64_t ss_module_count(void) { return 0; }
const char *ss_module_name(uint64_t index) { (void)index; return NULL; }
uint64_t ss_module_handle(uint64_t index) { (void)index; return 0; }

uint64_t ss_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9)
{
    (void)va;
    (void)rcx;
    (void)rdx;
    (void)r8;
    (void)r9;
    fprintf(stderr, "UNEXPECTED ss_call_guest: DllMain ran for an image that did not map\n");
    abort();
}

int main(void)
{
    CHECK(ss_realmod_find("unlifted_plugin.dll") == 0);
    CHECK(ss_realmod_loaded(0) == 0);

    g_last_err = 0u;
    CHECK(ss_realmod_load("LoadLibraryW", 0, NULL, 0) == 0);
    CHECK(g_map_calls == 1);
    CHECK(g_last_err == 126u);
    CHECK(ss_realmod_loaded(0) == 0);
    CHECK(ss_realmod_image_mapped(0) == 0);

    g_last_err = 0u;
    CHECK(ss_realmod_load("LoadLibraryExW", 0, NULL, 0) == 0);
    CHECK(g_map_calls == 2);
    CHECK(g_last_err == 126u);
    CHECK(ss_realmod_loaded(0) == 0);
    return 0;
}
"#;

fn run_linked_c_harness(tag: &str, harness: &str, units: &[&str], opt: &str) {
    run_linked_c_harness_with(tag, harness, units, opt, &[], &[]);
}

fn run_linked_c_harness_with(tag: &str, harness: &str, units: &[&str], opt: &str, cc_flags: &[&str], args: &[&str]) {
    run_linked_c_harness_full(tag, harness, units, opt, cc_flags, &[], args);
}

/// `ld_flags` follow the units on the link line (a unit may reference runtime symbols that the harness never reaches; those are passed as unresolved).
fn run_linked_c_harness_ld(tag: &str, harness: &str, units: &[&str], opt: &str, ld_flags: &[&str]) {
    run_linked_c_harness_full(tag, harness, units, opt, &[], ld_flags, &[]);
}

fn run_linked_c_harness_full(
    tag: &str,
    harness: &str,
    units: &[&str],
    opt: &str,
    cc_flags: &[&str],
    ld_flags: &[&str],
    args: &[&str],
) {
    let run = run_linked_c_harness_output(tag, harness, units, opt, cc_flags, ld_flags, args);

    assert!(
        run.status.success(),
        "C harness `{tag}` failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        run.status,
        String::from_utf8_lossy(&run.stdout),
        String::from_utf8_lossy(&run.stderr),
    );
}

/// Compiles and runs a linked C harness and returns its output (the status is not asserted: a run may end by an abort).
fn run_linked_c_harness_output(
    tag: &str,
    harness: &str,
    units: &[&str],
    opt: &str,
    cc_flags: &[&str],
    ld_flags: &[&str],
    args: &[&str],
) -> std::process::Output {
    let runtime_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
    let pid = std::process::id();
    let base = env::temp_dir().join(format!("ss_{tag}_{pid}"));
    let c_path = base.with_extension("c");
    let bin_path = base.with_extension("bin");
    let _cleanup = TempFiles(vec![c_path.clone(), bin_path.clone()]);

    fs::write(&c_path, harness).expect("write C harness");

    let compile = Command::new("cc")
        .args(["-std=gnu11", opt, "-Wall", "-Wextra", "-Werror"])
        .args(cc_flags)
        .arg(format!("-I{}", runtime_dir.display()))
        .arg(&c_path)
        .args(units.iter().map(|unit| runtime_dir.join(unit)))
        .args(ld_flags)
        .arg("-o")
        .arg(&bin_path)
        .output()
        .expect("invoke cc to compile the C harness");

    assert!(
        compile.status.success(),
        "cc failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        compile.status,
        String::from_utf8_lossy(&compile.stdout),
        String::from_utf8_lossy(&compile.stderr),
    );

    Command::new(&bin_path)
        .args(args)
        .output()
        .expect("run compiled C harness")
}

#[test]
fn unlifted_module_on_the_volume_answers_not_found_and_the_run_goes_on() {
    run_linked_c_harness(
        "load_isolated",
        C_LOAD_ISOLATED_HARNESS,
        &["ss_load.c", "ss_modules.c"],
        "-O2",
    );
}

/// Issue #3197: LOAD_WITH_ALTERED_SEARCH_PATH (0x8) is answered like 0, and a path to a virtual module in a folder of Windows gives the
/// module's handle with one more reference, as the bare name does. argv[1] selects the call: none (imm32.dll by its Windows path with 0x8)
/// or "flag" (imm32.dll with 0x1: stops by name). A roster DLL by its path is C_LOAD_NOT_MODELLED_HARNESS (Issue #3396).
const C_LOAD_ALTERED_PATH_HARNESS: &str = r#"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_imports.h"
#include "ss_modules.h"
#include "ss_load.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

uint64_t R[16];

void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "UNEXPECTED ss_stop(%s): %s\n", api ? api : "", why ? why : "");
    abort();
}

void ss_warn(const char *api, uint64_t value)
{
    (void)api;
    (void)value;
}

void ss_set_last_error(uint32_t code)
{
    (void)code;
}

size_t ss_w_len(const uint16_t *s)
{
    size_t n = 0;
    while (s[n]) n++;
    return n;
}

uint16_t *ss_w_read_alloc(const char *api, uint64_t guest, size_t maxlen, size_t *len)
{
    const uint16_t *s = (const uint16_t *)(uintptr_t)guest;
    size_t n = ss_w_len(s);
    uint16_t *out;
    if (n > maxlen) ss_stop(api, "too long");
    out = (uint16_t *)malloc((n + 1u) * sizeof(uint16_t));
    CHECK(out != NULL);
    memcpy(out, s, (n + 1u) * sizeof(uint16_t));
    if (len) *len = n;
    return out;
}

void ss_imp_ILVideo_LoadBitmap(void)
{
    R[0] = 1u;
}

static void to_utf16(const char *s, uint16_t *buf, size_t cap)
{
    size_t n = strlen(s);
    CHECK(n + 1u <= cap);
    for (size_t i = 0; i <= n; i++) buf[i] = (uint16_t)(unsigned char)s[i];
}

static uint64_t table_index(const char *name)
{
    uint64_t i;
    for (i = 0; i < ss_module_count(); i++)
        if (strcmp(ss_module_name(i), name) == 0) return i;
    CHECK(0);
    return 0;
}

int main(int argc, char **argv)
{
    static const char imm_path[] = "C:\\Windows\\System32\\imm32.dll";
    const char *mode = argc > 1 ? argv[1] : "";
    uint16_t wpath[300];
    uint64_t idx;

    if (strcmp(mode, "flag") == 0) {
        to_utf16(imm_path, wpath, 300u);
        R[1] = (uint64_t)(uintptr_t)wpath;
        R[2] = 0u;
        R[8] = 0x1u;
        ss_imp_LoadLibraryExW();
        return 0;
    }

    idx = table_index("imm32.dll");
    CHECK(ss_load_refcount(idx) == 1u);
    to_utf16(imm_path, wpath, 300u);
    R[1] = (uint64_t)(uintptr_t)wpath;
    R[2] = 0u;
    R[8] = 0x8u;
    R[0] = 99u;
    ss_imp_LoadLibraryExW();
    CHECK(R[0] == ss_module_handle(idx));
    CHECK(ss_load_refcount(idx) == 2u);

    to_utf16("imm32.dll", wpath, 300u);
    R[1] = (uint64_t)(uintptr_t)wpath;
    ss_imp_LoadLibraryW();
    CHECK(R[0] == ss_module_handle(idx));
    CHECK(ss_load_refcount(idx) == 3u);
    return 0;
}
"#;

#[test]
fn ss_load_altered_search_path_gives_the_handle_of_a_virtual_module_by_its_windows_path() {
    run_linked_c_harness(
        "load_altered_path",
        C_LOAD_ALTERED_PATH_HARNESS,
        &["ss_load.c", "ss_modules.c"],
        "-O2",
    );
}

/// Issue #3396: a name that the page answers and that this build does not model as a virtual module is answered as a module that is not
/// there (NULL and ERROR_MOD_NOT_FOUND, one line of the log) and the run goes on. The calls: a roster DLL by its bare name (secur32.dll),
/// the same DLL by its path in a folder of Windows (LOAD_WITH_ALTERED_SEARCH_PATH), and an API set contract whose schema host (sechost.dll)
/// is not a virtual module. A virtual module (kernel32.dll) loads after them.
const C_LOAD_NOT_MODELLED_HARNESS: &str = r#"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_imports.h"
#include "ss_modules.h"
#include "ss_load.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

uint64_t R[16];
static uint32_t g_last_err;

void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "UNEXPECTED ss_stop(%s): %s\n", api ? api : "", why ? why : "");
    abort();
}

void ss_warn(const char *api, uint64_t value)
{
    (void)api;
    (void)value;
}

void ss_set_last_error(uint32_t code)
{
    g_last_err = code;
}

size_t ss_w_len(const uint16_t *s)
{
    size_t n = 0;
    while (s[n]) n++;
    return n;
}

uint16_t *ss_w_read_alloc(const char *api, uint64_t guest, size_t maxlen, size_t *len)
{
    const uint16_t *s = (const uint16_t *)(uintptr_t)guest;
    size_t n = ss_w_len(s);
    uint16_t *out;
    if (n > maxlen) ss_stop(api, "too long");
    out = (uint16_t *)malloc((n + 1u) * sizeof(uint16_t));
    CHECK(out != NULL);
    memcpy(out, s, (n + 1u) * sizeof(uint16_t));
    if (len) *len = n;
    return out;
}

void ss_imp_ILVideo_LoadBitmap(void)
{
    R[0] = 1u;
}

static void to_utf16(const char *s, uint16_t *buf, size_t cap)
{
    size_t n = strlen(s);
    CHECK(n + 1u <= cap);
    for (size_t i = 0; i <= n; i++) buf[i] = (uint16_t)(unsigned char)s[i];
}

static void expect_not_found(void)
{
    CHECK(R[0] == 0u);
    CHECK(g_last_err == 126u);
}

int main(void)
{
    static const char secur_path[] = "C:\\Windows\\System32\\secur32.dll";
    uint16_t wpath[300];

    to_utf16("secur32.dll", wpath, 300u);
    R[1] = (uint64_t)(uintptr_t)wpath;
    R[0] = 99u;
    g_last_err = 0u;
    ss_imp_LoadLibraryW();
    expect_not_found();

    to_utf16(secur_path, wpath, 300u);
    R[1] = (uint64_t)(uintptr_t)wpath;
    R[2] = 0u;
    R[8] = 0x8u;
    R[0] = 99u;
    g_last_err = 0u;
    ss_imp_LoadLibraryExW();
    expect_not_found();

    to_utf16("api-ms-win-downlevel-advapi32-l2-1-0.dll", wpath, 300u);
    R[1] = (uint64_t)(uintptr_t)wpath;
    R[0] = 99u;
    g_last_err = 0u;
    ss_imp_LoadLibraryW();
    expect_not_found();

    to_utf16("kernel32.dll", wpath, 300u);
    R[1] = (uint64_t)(uintptr_t)wpath;
    R[0] = 0u;
    ss_imp_LoadLibraryW();
    CHECK(R[0] != 0u);
    return 0;
}
"#;

#[test]
fn roster_dll_and_non_virtual_api_set_host_answer_not_found_and_the_run_goes_on() {
    let run = run_linked_c_harness_output(
        "load_not_modelled",
        C_LOAD_NOT_MODELLED_HARNESS,
        &["ss_load.c", "ss_modules.c"],
        "-O2",
        &[],
        &[],
        &[],
    );
    let stderr = String::from_utf8_lossy(&run.stderr);

    assert!(
        run.status.success(),
        "the run must go on after the three answers, but the harness ended with {:?}:\n{stderr}",
        run.status
    );
    assert_eq!(
        stderr.matches("load-isolated: ").count(),
        3,
        "each of the three answers writes one line of the log:\n{stderr}"
    );
    assert!(
        stderr.contains("\"secur32.dll\"") && stderr.contains("\"sechost.dll\""),
        "stderr does not name the roster DLL and the API set host:\n{stderr}"
    );
}

#[test]
fn ss_load_unmodelled_flag_bit_still_stops_when_the_altered_search_path_bit_is_accepted() {
    let run = run_linked_c_harness_output(
        "load_altered_flag",
        C_LOAD_ALTERED_PATH_HARNESS,
        &["ss_load.c", "ss_modules.c"],
        "-O2",
        &[],
        &[],
        &["flag"],
    );
    let stderr = String::from_utf8_lossy(&run.stderr);

    assert!(
        !run.status.success(),
        "the call must stop, but the harness ended with {:?}",
        run.status
    );
    assert!(
        stderr.contains("dwFlags has a bit that is not modelled"),
        "stderr does not name the unmodelled flag stop:\n{stderr}"
    );
}

// ss_realmod.c's weak table and count are const with a default initializer. gcc at -O2 folds its reads of them to the default, so
// the harness's table is not seen there; the harness is therefore built at -O0.
#[test]
fn real_module_whose_image_does_not_map_answers_not_found_without_stopping() {
    run_linked_c_harness("realmod_map_fail", C_REALMOD_MAP_FAIL_HARNESS, &["ss_realmod.c"], "-O0");
}

/// Issue #3472: the table holds 1023 real modules and refuses the 1024th. The harness's table has TABLE_COUNT entries (TABLE_ENTRIES, made by
/// realmod_table_run) and the first lookup of ss_realmod.c (table_check) stops a table of 1024 entries or more by name. Each run is built on its own.
const C_REALMOD_TABLE_LIMIT_HARNESS: &str = r#"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

#include "ss_runtime.h"
#include "ss_sse.h"
#include "ss_env.h"
#include "ss_realmod.h"
#include "ss_dispatch.h"
#include "ss_x87.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

uint64_t R[16];
ss_xmm X[16];
ss_eflags FL;
_Thread_local ss_f80 ss_x87_r[8];
_Thread_local ss_x87_state ss_x87 = { 0x037F, 0x0000, 0xFFFF };
const ss_fn_entry ss_dispatch_table[] = { { 0, 0 } };
const uint64_t ss_dispatch_count = 0;
unsigned ss_callback_depth(void) { return 0; }
void ss_callback_depth_set(unsigned d) { (void)d; }

const ss_realmod_entry ss_realmod_table[] = {
TABLE_ENTRIES
};
const uint64_t ss_realmod_count = TABLE_COUNT;

void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "ss_stop %s %s\n", api, why);
    exit(3);
}

void ss_warn(const char *api, uint64_t value)
{
    (void)api;
    (void)value;
}

void ss_set_last_error(uint32_t code)
{
    (void)code;
}

uint64_t ss_module_count(void) { return 0; }
const char *ss_module_name(uint64_t index) { (void)index; return NULL; }
uint64_t ss_module_handle(uint64_t index) { (void)index; return 0; }

uint64_t ss_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9)
{
    (void)va;
    (void)rcx;
    (void)rdx;
    (void)r8;
    (void)r9;
    abort();
}

int ss_realmod_map_image(const char *api, int idx)
{
    (void)api;
    (void)idx;
    return -1;
}

int main(void)
{
    CHECK(ss_realmod_total() == ss_realmod_count);
    CHECK(ss_realmod_find("m0001.dll") == 1);
    CHECK(ss_realmod_base_of((int)ss_realmod_count - 1) == ss_realmod_table[ss_realmod_count - 1].base);
    CHECK(ss_realmod_base_of((int)ss_realmod_count) == 0);
    printf("ok %llu real modules are held\n", (unsigned long long)ss_realmod_total());
    return 0;
}
"#;

/// Builds and runs C_REALMOD_TABLE_LIMIT_HARNESS with a table of `count` entries (names m0000.dll.., bases 64 KiB apart from 0x10000000).
fn realmod_table_run(count: usize) -> std::process::Output {
    let mut entries = String::new();
    for i in 0..count {
        let base = 0x1000_0000u64 + (i as u64) * 0x1_0000;
        entries.push_str(&format!("{{ \"m{i:04}.dll\", UINT64_C(0x{base:x}) }},\n"));
    }
    let harness = C_REALMOD_TABLE_LIMIT_HARNESS
        .replace("TABLE_ENTRIES", &entries)
        .replace("TABLE_COUNT", &count.to_string());
    run_linked_c_harness_output(
        &format!("realmod_table_{count}"),
        &harness,
        &["ss_realmod.c"],
        "-O0",
        &[],
        &[],
        &[],
    )
}

/// Issue #3472: a table of 1023 real modules is held (its last base is answered, its names are found), and the table of 1024 stops by name on the first
/// lookup (exit status 3 from the harness's ss_stop), so that the 1024th module is never registered and no cursor handle reaches SS_HOOK_HANDLE_BASE.
#[test]
fn the_realmod_table_holds_1023_modules_and_refuses_the_1024th() {
    let held = realmod_table_run(1023);
    let held_out = String::from_utf8_lossy(&held.stdout);
    assert!(
        held.status.success() && held_out.contains("ok 1023 real modules are held"),
        "a table of 1023 real modules must be held (status {:?}):\nstdout:\n{held_out}\nstderr:\n{}",
        held.status,
        String::from_utf8_lossy(&held.stderr),
    );

    let refused = realmod_table_run(1024);
    let stderr = String::from_utf8_lossy(&refused.stderr);
    assert_eq!(
        refused.status.code(),
        Some(3),
        "a table of 1024 real modules must stop (status {:?}):\nstdout:\n{}\nstderr:\n{stderr}",
        refused.status,
        String::from_utf8_lossy(&refused.stdout),
    );
    assert!(
        stderr.contains("ss_stop ss_realmod_total ") && stderr.contains("at most 1023 real modules"),
        "the stop must name the table and the limit:\n{stderr}",
    );
}

/// Issue #3284 (FLMManagedBridge): a real module whose PE headers or TLS directory cannot be read (a stop in the header reading of LoadLibrary, before its DllMain)
/// ends that one load only. The load answers NULL with ERROR_DLL_INIT_FAILED (1114), the reason is printed by the stop line and the guard's line, the module stays not
/// loaded and keeps no headers, a second request tries again, and a valid module after the failures loads and runs its DllMain. The images are built in the harness
/// at the table's bases (a fixed mapping, the PE headers are written in it).
const C_REALMOD_HEADER_FAULT_HARNESS: &str = r#"
#define _GNU_SOURCE
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>

#include "ss_runtime.h"
#include "ss_sse.h"
#include "ss_x87.h"
#include "ss_dispatch.h"
#include "ss_callback.h"
#include "ss_realmod.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

#define TLS_BASE UINT64_C(0x10000000)
#define PE32_BASE UINT64_C(0x20000000)
#define OK_BASE UINT64_C(0x30000000)
#define OK_DLLMAIN_VA (OK_BASE + 0x100)

uint64_t R[16];
ss_xmm X[16];
ss_eflags FL;
_Thread_local ss_f80 ss_x87_r[8];
_Thread_local ss_x87_state ss_x87 = { 0x037F, 0x0000, 0xFFFF };
const ss_fn_entry ss_dispatch_table[] = { { 0, 0 } };
const uint64_t ss_dispatch_count = 0;
unsigned ss_callback_depth(void) { return 0; }
void ss_callback_depth_set(unsigned d) { (void)d; }
void ss_warn(const char *api, uint64_t value) { (void)api; (void)value; }
static uint32_t g_last_err;
static int g_dllmain_calls;

void ss_set_last_error(uint32_t code) { g_last_err = code; }
uint64_t ss_module_count(void) { return 0; }
const char *ss_module_name(uint64_t index) { (void)index; return NULL; }
uint64_t ss_module_handle(uint64_t index) { (void)index; return 0; }

void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "fle: %s: %s\n", api, why);
    if (ss_plugin_guard_fault) ss_plugin_guard_fault(api);
    abort();
}

uint64_t ss_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9)
{
    (void)rcx; (void)rdx; (void)r8; (void)r9;
    if (va == OK_DLLMAIN_VA) {
        g_dllmain_calls++;
        return 1;
    }
    fprintf(stderr, "UNEXPECTED ss_call_guest(%#llx)\n", (unsigned long long)va);
    abort();
}

const ss_realmod_entry ss_realmod_table[] = { { "bridge_tls.dll", TLS_BASE }, { "bridge_pe32.dll", PE32_BASE }, { "bridge_ok.dll", OK_BASE } };
const uint64_t ss_realmod_count = 3;

static void put(uint8_t *b, size_t at, unsigned n, uint64_t v)
{
    memcpy(b + at, &v, n);
}

/* A DLL image of 0x10000 bytes with one executable section of 0x1000 bytes; magic is the optional header's (0x20b PE32+, 0x10b PE32). */
static uint8_t *make_image(uint64_t base, uint64_t magic)
{
    uint8_t *img = mmap((void *)(uintptr_t)base, 0x10000, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS | MAP_FIXED_NOREPLACE, -1, 0);

    CHECK(img == (void *)(uintptr_t)base);
    put(img, 0, 2, 0x5a4d);
    put(img, 0x3c, 4, 0x80);
    memcpy(img + 0x80, "PE\0\0", 4);
    put(img, 0x80 + 6, 2, 1);
    put(img, 0x80 + 20, 2, 240);
    put(img, 0x80 + 22, 2, 0x2000);
    put(img, 0x80 + 24, 2, magic);
    put(img, 0x80 + 24 + 16, 4, 0x100);
    put(img, 0x80 + 24 + 56, 4, 0x1000);
    put(img, 0x80 + 24 + 108, 4, 16);
    memcpy(img + 0x80 + 24 + 240, ".text\0\0\0", 8);
    put(img, 0x80 + 24 + 240 + 8, 4, 0x1000);
    put(img, 0x80 + 24 + 240 + 36, 4, 0x60000020);
    return img;
}

int main(void)
{
    uint8_t *tls = make_image(TLS_BASE, 0x20b);
    uint8_t *pe32 = make_image(PE32_BASE, 0x10b);
    uint8_t *ok = make_image(OK_BASE, 0x20b);

    (void)pe32;
    (void)ok;
    /* the TLS directory (data directory 9: RVA at optional header + 184, size at + 188) lies at RVA 0x2000, outside the 0x1000-byte section */
    put(tls, 0x80 + 24 + 184, 4, 0x2000);
    put(tls, 0x80 + 24 + 188, 4, 0x28);

    g_last_err = 0u;
    CHECK(ss_realmod_load("LoadLibraryW", 0, NULL, 0) == 0);
    CHECK(g_last_err == 1114u);
    CHECK(ss_realmod_loaded(0) == 0);
    CHECK(ss_plugin_top == NULL);

    g_last_err = 0u;
    CHECK(ss_realmod_load("LoadLibraryExW", 0, NULL, 0) == 0);
    CHECK(g_last_err == 1114u);
    CHECK(ss_realmod_loaded(0) == 0);
    CHECK(ss_plugin_top == NULL);
    printf("ok tls directory\n");

    g_last_err = 0u;
    CHECK(ss_realmod_load("LoadLibraryW", 1, NULL, 0) == 0);
    CHECK(g_last_err == 1114u);
    CHECK(ss_realmod_loaded(1) == 0);
    CHECK(ss_plugin_top == NULL);
    printf("ok not PE32+\n");

    CHECK(ss_realmod_load("LoadLibraryW", 2, NULL, 0) == OK_BASE);
    CHECK(ss_realmod_loaded(2) == 1);
    CHECK(g_dllmain_calls == 1);
    CHECK(ss_plugin_top == NULL);
    printf("ok after the faults\n");
    return 0;
}
"#;

#[test]
fn real_module_whose_headers_fault_fails_its_load_with_dll_init_failed_and_the_run_goes_on() {
    let run = run_linked_c_harness_output(
        "realmod_header_fault",
        C_REALMOD_HEADER_FAULT_HARNESS,
        &["ss_realmod.c"],
        "-O0",
        &[],
        &[],
        &[],
    );
    let stdout = String::from_utf8_lossy(&run.stdout);
    let stderr = String::from_utf8_lossy(&run.stderr);

    assert!(
        run.status.success(),
        "a header fault of a real module stopped the run (status {:?}):\nstdout:\n{stdout}\nstderr:\n{stderr}",
        run.status,
    );
    assert!(
        stdout.contains("ok after the faults"),
        "the run did not reach the end:\n{stdout}"
    );
    assert!(
        stderr.contains("TLS directory lies outside its image") && stderr.contains("not a PE32+ image"),
        "the reasons of the two load failures are not in the log:\n{stderr}"
    );
    assert!(
        stderr.matches("plugin fault isolated (bridge_").count() == 3,
        "the stops were not isolated by the guard of their load:\n{stderr}"
    );
}

/// Issue #3284 (FLMManagedBridge): a real module whose TLS callback array cannot be read (a callback outside its image) fails its load with ERROR_DLL_INIT_FAILED
/// (1114) and the reason in the log, as the header faults do. The check is made before TlsAlloc, so a failed load takes no TLS index, and the retries take none:
/// the valid module after them gets the first index, its AddressOfIndex holds it, its TLS callback runs before its DllMain.
const C_REALMOD_TLS_CALLBACK_FAULT_HARNESS: &str = r#"
#define _GNU_SOURCE
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>

#include "ss_runtime.h"
#include "ss_sse.h"
#include "ss_x87.h"
#include "ss_dispatch.h"
#include "ss_callback.h"
#include "ss_realmod.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

#define BAD_BASE UINT64_C(0x10000000)
#define OK_BASE UINT64_C(0x30000000)
#define OK_DLLMAIN_VA (OK_BASE + 0x100)
#define OK_TLS_CB_RVA 0xF00u
#define OK_TLS_CB_VA (OK_BASE + OK_TLS_CB_RVA)
#define TLS_DIR_RVA 0x800u
#define TLS_TEMPLATE_RVA 0x900u
#define TLS_INDEX_RVA 0x920u
#define TLS_CBS_RVA 0x930u

uint64_t R[16];
ss_xmm X[16];
ss_eflags FL;
_Thread_local ss_f80 ss_x87_r[8];
_Thread_local ss_x87_state ss_x87 = { 0x037F, 0x0000, 0xFFFF };
const ss_fn_entry ss_dispatch_table[] = { { 0, 0 } };
const uint64_t ss_dispatch_count = 0;
unsigned ss_callback_depth(void) { return 0; }
void ss_callback_depth_set(unsigned d) { (void)d; }
void ss_warn(const char *api, uint64_t value) { (void)api; (void)value; }
static uint32_t g_last_err;
static int g_dllmain_calls;
static int g_tls_cb_calls;
static int g_tls_allocs;
static uint64_t g_next_tls_index = 1;
uint64_t ss_tls_values[64];
uint64_t *ss_thread_tls_values(void) { return ss_tls_values; }
void ss_imp_TlsAlloc(void) { g_tls_allocs++; R[0] = g_next_tls_index++; }

void ss_set_last_error(uint32_t code) { g_last_err = code; }
uint64_t ss_module_count(void) { return 0; }
const char *ss_module_name(uint64_t index) { (void)index; return NULL; }
uint64_t ss_module_handle(uint64_t index) { (void)index; return 0; }

void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "fle: %s: %s\n", api, why);
    if (ss_plugin_guard_fault) ss_plugin_guard_fault(api);
    abort();
}

uint64_t ss_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9)
{
    (void)rcx; (void)rdx; (void)r8; (void)r9;
    if (va == OK_DLLMAIN_VA) {
        g_dllmain_calls++;
        return 1;
    }
    if (va == OK_TLS_CB_VA) {
        g_tls_cb_calls++;
        return 0;
    }
    fprintf(stderr, "UNEXPECTED ss_call_guest(%#llx)\n", (unsigned long long)va);
    abort();
}

const ss_realmod_entry ss_realmod_table[] = { { "bridge_cb.dll", BAD_BASE }, { "bridge_ok.dll", OK_BASE } };
const uint64_t ss_realmod_count = 2;

static void put(uint8_t *b, size_t at, unsigned n, uint64_t v)
{
    memcpy(b + at, &v, n);
}

/* A DLL image of 0x10000 bytes with one executable section of 0x1000 bytes (SizeOfImage 0x1000); magic is the optional header's (0x20b PE32+). */
static uint8_t *make_image(uint64_t base, uint64_t magic)
{
    uint8_t *img = mmap((void *)(uintptr_t)base, 0x10000, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS | MAP_FIXED_NOREPLACE, -1, 0);

    CHECK(img == (void *)(uintptr_t)base);
    put(img, 0, 2, 0x5a4d);
    put(img, 0x3c, 4, 0x80);
    memcpy(img + 0x80, "PE\0\0", 4);
    put(img, 0x80 + 6, 2, 1);
    put(img, 0x80 + 20, 2, 240);
    put(img, 0x80 + 22, 2, 0x2000);
    put(img, 0x80 + 24, 2, magic);
    put(img, 0x80 + 24 + 16, 4, 0x100);
    put(img, 0x80 + 24 + 56, 4, 0x1000);
    put(img, 0x80 + 24 + 108, 4, 16);
    memcpy(img + 0x80 + 24 + 240, ".text\0\0\0", 8);
    put(img, 0x80 + 24 + 240 + 8, 4, 0x1000);
    put(img, 0x80 + 24 + 240 + 36, 4, 0x60000020);
    return img;
}

/* The TLS directory (data directory 9) at RVA 0x800: a 16-byte template at 0x900, the index at 0x920 and the callback array at cbs. */
static void put_tls_dir(uint8_t *img, uint64_t base, uint64_t cbs)
{
    put(img, 0x80 + 24 + 184, 4, TLS_DIR_RVA);
    put(img, 0x80 + 24 + 188, 4, 0x28);
    put(img, TLS_DIR_RVA, 8, base + TLS_TEMPLATE_RVA);
    put(img, TLS_DIR_RVA + 8, 8, base + TLS_TEMPLATE_RVA + 16);
    put(img, TLS_DIR_RVA + 16, 8, base + TLS_INDEX_RVA);
    put(img, TLS_DIR_RVA + 24, 8, cbs);
    put(img, TLS_DIR_RVA + 32, 4, 0);
    memset(img + TLS_TEMPLATE_RVA, 0x5a, 16);
}

int main(void)
{
    uint8_t *bad = make_image(BAD_BASE, 0x20b);
    uint8_t *ok = make_image(OK_BASE, 0x20b);

    /* the first callback is in the image, the second lies below it: the array is read to its end before the index is taken */
    put_tls_dir(bad, BAD_BASE, BAD_BASE + TLS_CBS_RVA);
    put(bad, TLS_CBS_RVA, 8, BAD_BASE + OK_TLS_CB_RVA);
    put(bad, TLS_CBS_RVA + 8, 8, BAD_BASE - 0x10);
    put_tls_dir(ok, OK_BASE, OK_BASE + TLS_CBS_RVA);
    put(ok, TLS_CBS_RVA, 8, OK_TLS_CB_VA);

    for (int k = 0; k < 3; k++) {
        g_last_err = 0u;
        CHECK(ss_realmod_load("LoadLibraryW", 0, NULL, 0) == 0);
        CHECK(g_last_err == 1114u);
        CHECK(ss_realmod_loaded(0) == 0);
        CHECK(ss_plugin_top == NULL);
    }
    CHECK(g_tls_allocs == 0);
    CHECK(g_tls_cb_calls == 0);
    printf("ok no index taken\n");

    CHECK(ss_realmod_load("LoadLibraryW", 1, NULL, 0) == OK_BASE);
    CHECK(ss_realmod_loaded(1) == 1);
    CHECK(g_tls_allocs == 1);
    CHECK(*(uint32_t *)(ok + TLS_INDEX_RVA) == 1);
    CHECK(ss_tls_values[1] != 0);
    CHECK(g_tls_cb_calls == 1);
    CHECK(g_dllmain_calls == 1);
    CHECK(ss_plugin_top == NULL);
    printf("ok after the faults\n");
    return 0;
}
"#;

#[test]
fn real_module_whose_tls_callbacks_fault_takes_no_tls_index_on_retry() {
    let run = run_linked_c_harness_output(
        "realmod_tls_callback_fault",
        C_REALMOD_TLS_CALLBACK_FAULT_HARNESS,
        &["ss_realmod.c"],
        "-O0",
        &[],
        &[],
        &[],
    );
    let stdout = String::from_utf8_lossy(&run.stdout);
    let stderr = String::from_utf8_lossy(&run.stderr);

    assert!(
        run.status.success(),
        "a TLS callback fault of a real module stopped the run (status {:?}):\nstdout:\n{stdout}\nstderr:\n{stderr}",
        run.status,
    );
    assert!(
        stdout.contains("ok no index taken") && stdout.contains("ok after the faults"),
        "the run did not reach the end, or a retry took a TLS index:\n{stdout}"
    );
    assert!(
        stderr.contains("TLS callback lies outside its image"),
        "the reason of the load failure is not in the log:\n{stderr}"
    );
    assert!(
        stderr.matches("plugin fault isolated (bridge_cb.dll)").count() == 3,
        "the stops were not isolated by the guard of their load:\n{stderr}"
    );
}

/// Issue #3284 (FLMManagedBridge): the link's image hook (ss_realmod_map_image) runs once per module, so a retry of a load does not map an image again or repeat its
/// registrations. A module whose hook mapped the image and whose headers then fail keeps the image: the load answers 1114 at each request, the hook is not run again,
/// and ss_realmod_image_mapped stays 0 (its PE headers are not read). A module whose hook stops answers 1114 at each later request without running the hook again.
/// A valid module after them loads, and its hook ran once. Each image is mapped by the hook at the table's base (MAP_FIXED_NOREPLACE): a second run would fail there.
const C_REALMOD_HOOK_RETRY_HARNESS: &str = r#"
#define _GNU_SOURCE
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>

#include "ss_runtime.h"
#include "ss_sse.h"
#include "ss_x87.h"
#include "ss_dispatch.h"
#include "ss_callback.h"
#include "ss_realmod.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

#define FAULT_BASE UINT64_C(0x10000000)
#define STOP_BASE UINT64_C(0x20000000)
#define OK_BASE UINT64_C(0x30000000)
#define OK_DLLMAIN_VA (OK_BASE + 0x100)

uint64_t R[16];
ss_xmm X[16];
ss_eflags FL;
_Thread_local ss_f80 ss_x87_r[8];
_Thread_local ss_x87_state ss_x87 = { 0x037F, 0x0000, 0xFFFF };
const ss_fn_entry ss_dispatch_table[] = { { 0, 0 } };
const uint64_t ss_dispatch_count = 0;
unsigned ss_callback_depth(void) { return 0; }
void ss_callback_depth_set(unsigned d) { (void)d; }
void ss_warn(const char *api, uint64_t value) { (void)api; (void)value; }
static uint32_t g_last_err;
static int g_dllmain_calls;
static int g_map_calls[3];

void ss_set_last_error(uint32_t code) { g_last_err = code; }
uint64_t ss_module_count(void) { return 0; }
const char *ss_module_name(uint64_t index) { (void)index; return NULL; }
uint64_t ss_module_handle(uint64_t index) { (void)index; return 0; }

void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "fle: %s: %s\n", api, why);
    if (ss_plugin_guard_fault) ss_plugin_guard_fault(api);
    abort();
}

uint64_t ss_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9)
{
    (void)rcx; (void)rdx; (void)r8; (void)r9;
    if (va == OK_DLLMAIN_VA) {
        g_dllmain_calls++;
        return 1;
    }
    fprintf(stderr, "UNEXPECTED ss_call_guest(%#llx)\n", (unsigned long long)va);
    abort();
}

const ss_realmod_entry ss_realmod_table[] = { { "bridge_fault.dll", FAULT_BASE }, { "bridge_stop.dll", STOP_BASE }, { "bridge_ok.dll", OK_BASE } };
const uint64_t ss_realmod_count = 3;

static void put(uint8_t *b, size_t at, unsigned n, uint64_t v)
{
    memcpy(b + at, &v, n);
}

/* A DLL image of 0x10000 bytes with one executable section of 0x1000 bytes; magic is the optional header's (0x20b PE32+, 0x10b PE32). */
static void make_image(uint64_t base, uint64_t magic)
{
    uint8_t *img = mmap((void *)(uintptr_t)base, 0x10000, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS | MAP_FIXED_NOREPLACE, -1, 0);

    CHECK(img == (void *)(uintptr_t)base);
    put(img, 0, 2, 0x5a4d);
    put(img, 0x3c, 4, 0x80);
    memcpy(img + 0x80, "PE\0\0", 4);
    put(img, 0x80 + 6, 2, 1);
    put(img, 0x80 + 20, 2, 240);
    put(img, 0x80 + 22, 2, 0x2000);
    put(img, 0x80 + 24, 2, magic);
    put(img, 0x80 + 24 + 16, 4, 0x100);
    put(img, 0x80 + 24 + 56, 4, 0x1000);
    put(img, 0x80 + 24 + 108, 4, 16);
    memcpy(img + 0x80 + 24 + 240, ".text\0\0\0", 8);
    put(img, 0x80 + 24 + 240 + 8, 4, 0x1000);
    put(img, 0x80 + 24 + 240 + 36, 4, 0x60000020);
}

int ss_realmod_map_image(const char *api, int idx)
{
    (void)api;
    g_map_calls[idx]++;
    if (idx == 0) {
        make_image(FAULT_BASE, 0x10b);
    } else if (idx == 1) {
        ss_stop("ss_realmod_map_image", "the link's loader stopped in the hook");
    } else {
        make_image(OK_BASE, 0x20b);
    }
    return 0;
}

int main(void)
{
    for (int k = 0; k < 3; k++) {
        g_last_err = 0u;
        CHECK(ss_realmod_load("LoadLibraryW", 0, NULL, 0) == 0);
        CHECK(g_last_err == 1114u);
        CHECK(ss_realmod_loaded(0) == 0);
        CHECK(ss_plugin_top == NULL);
    }
    CHECK(g_map_calls[0] == 1);
    CHECK(ss_realmod_image_mapped(0) == 0);
    printf("ok hook not run again\n");

    for (int k = 0; k < 2; k++) {
        g_last_err = 0u;
        CHECK(ss_realmod_load("LoadLibraryExW", 1, NULL, 0) == 0);
        CHECK(g_last_err == 1114u);
        CHECK(ss_realmod_loaded(1) == 0);
        CHECK(ss_plugin_top == NULL);
    }
    CHECK(g_map_calls[1] == 1);
    CHECK(ss_realmod_image_mapped(1) == 0);
    printf("ok hook stop\n");

    CHECK(ss_realmod_load("LoadLibraryW", 2, NULL, 0) == OK_BASE);
    CHECK(ss_realmod_loaded(2) == 1);
    CHECK(g_map_calls[2] == 1);
    CHECK(g_dllmain_calls == 1);
    CHECK(ss_realmod_image_mapped(2) == 1);
    CHECK(ss_plugin_top == NULL);
    printf("ok after the faults\n");
    return 0;
}
"#;

#[test]
fn real_module_image_hook_is_not_run_again_by_a_retry_of_its_load() {
    let run = run_linked_c_harness_output(
        "realmod_hook_retry",
        C_REALMOD_HOOK_RETRY_HARNESS,
        &["ss_realmod.c"],
        "-O0",
        &[],
        &[],
        &[],
    );
    let stdout = String::from_utf8_lossy(&run.stdout);
    let stderr = String::from_utf8_lossy(&run.stderr);

    assert!(
        run.status.success(),
        "a retry of a real module's load stopped the run (status {:?}):\nstdout:\n{stdout}\nstderr:\n{stderr}",
        run.status,
    );
    assert!(
        stdout.contains("ok hook not run again")
            && stdout.contains("ok hook stop")
            && stdout.contains("ok after the faults"),
        "the run did not reach the end, or the hook ran again:\n{stdout}"
    );
    assert!(
        stderr.contains("not a PE32+ image") && stderr.contains("the link's loader stopped in the hook"),
        "the reasons of the two load failures are not in the log:\n{stderr}"
    );
    assert!(
        stderr.matches("plugin fault isolated (bridge_fault.dll)").count() == 3,
        "the header faults of the mapped image were not isolated at each request:\n{stderr}"
    );
    assert!(
        stderr.matches("plugin fault isolated (bridge_stop.dll)").count() == 1,
        "the stop in the hook was not isolated once, or the hook was run again:\n{stderr}"
    );
}

/// Issue #3284 (FLMManagedBridge): a table program that ShellExecute starts reads its headers under a guard, as a load does (read_headers_guarded). A stop in the
/// link's image hook, under the guest call that asks for the start, ends that start only: the call returns without a fault, the hook is not run again, and the
/// program is not started from the image that the hook part-registered (its PE headers are valid). A valid program started by the same call still starts.
const C_REALMOD_SHELL_HOOK_STOP_HARNESS: &str = r#"
#define _GNU_SOURCE
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>

#include "ss_runtime.h"
#include "ss_sse.h"
#include "ss_x87.h"
#include "ss_dispatch.h"
#include "ss_callback.h"
#include "ss_realmod.h"
#include "ss_realmod_path.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

#define STOP_PROG_BASE UINT64_C(0x10000000)
#define OK_PROG_BASE UINT64_C(0x30000000)
#define START_VA UINT64_C(0x5a5a0000)

uint64_t R[16];
ss_xmm X[16];
ss_eflags FL;
_Thread_local ss_f80 ss_x87_r[8];
_Thread_local ss_x87_state ss_x87 = { 0x037F, 0x0000, 0xFFFF };
const ss_fn_entry ss_dispatch_table[] = { { 0, 0 } };
const uint64_t ss_dispatch_count = 0;
unsigned ss_callback_depth(void) { return 0; }
void ss_callback_depth_set(unsigned d) { (void)d; }
void ss_warn(const char *api, uint64_t value) { (void)api; (void)value; }
static int g_map_calls[2];
static int g_spawn_calls;

void ss_set_last_error(uint32_t code) { (void)code; }
uint64_t ss_module_count(void) { return 0; }
const char *ss_module_name(uint64_t index) { (void)index; return NULL; }
uint64_t ss_module_handle(uint64_t index) { (void)index; return 0; }
int ss_vfs_guest_is_file(const char *api, uint64_t guest) { (void)api; (void)guest; return 1; }
uint64_t ss_thread_spawn(void (*body)(uint64_t), uint64_t arg)
{
    (void)body;
    (void)arg;
    g_spawn_calls++;
    return 0x1000u + (uint64_t)g_spawn_calls;
}

void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "fle: %s: %s\n", api, why);
    if (ss_plugin_guard_fault) ss_plugin_guard_fault(api);
    abort();
}

/* START_VA is the guest call that asks for the start of the program whose path is rcx (ShellExecuteExW, verb NULL). */
uint64_t ss_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9)
{
    uint64_t thread = 0;

    (void)rdx; (void)r8; (void)r9;
    if (va == START_VA) return (uint64_t)ss_realmod_shell_program("ShellExecuteExW", 0, rcx, 0, &thread);
    fprintf(stderr, "UNEXPECTED ss_call_guest(%#llx)\n", (unsigned long long)va);
    abort();
}

const ss_realmod_entry ss_realmod_table[] = { { "stop_fault.exe", STOP_PROG_BASE }, { "ok_prog.exe", OK_PROG_BASE } };
const uint64_t ss_realmod_count = 2;
const ss_realmod_path_entry ss_realmod_path_table[] = { { "stop_fault.exe", "stop_fault.exe" }, { "ok_prog.exe", "ok_prog.exe" } };
const uint64_t ss_realmod_path_count = 2;

/* The volume's normalizer (ss_rt_path_parse of ss-rt-rust) reduced to the components of the path: a run of separators is one separator. */
int32_t ss_rt_path_parse(const uint16_t *s, size_t len, int32_t wild, const ss_rt_wslice *cwd, size_t cwd_n,
                         ss_rt_wslice *out, size_t out_cap, size_t *out_n, int32_t *out_trail, int32_t *out_wild)
{
    size_t i = 0, n = 0;
    (void)wild; (void)cwd; (void)cwd_n;
    *out_trail = 0;
    *out_wild = 0;
    while (i < len) {
        size_t beg;
        while (i < len && (s[i] == '\\' || s[i] == '/')) i++;
        if (i == len) break;
        if (n == out_cap) return -1;
        beg = i;
        while (i < len && s[i] != '\\' && s[i] != '/') i++;
        out[n].ptr = s + beg;
        out[n].len = i - beg;
        n++;
    }
    *out_n = n;
    return n == 0 ? 1 : 0;
}

static void put(uint8_t *b, size_t at, unsigned n, uint64_t v)
{
    memcpy(b + at, &v, n);
}

/* An image of 0x10000 bytes with one executable section of 0x1000 bytes; characteristics 0x0022 (no IMAGE_FILE_DLL) is an .exe, a program of the table. */
static void make_image(uint64_t base, uint64_t magic, uint64_t characteristics)
{
    uint8_t *img = mmap((void *)(uintptr_t)base, 0x10000, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS | MAP_FIXED_NOREPLACE, -1, 0);

    CHECK(img == (void *)(uintptr_t)base);
    put(img, 0, 2, 0x5a4d);
    put(img, 0x3c, 4, 0x80);
    memcpy(img + 0x80, "PE\0\0", 4);
    put(img, 0x80 + 6, 2, 1);
    put(img, 0x80 + 20, 2, 240);
    put(img, 0x80 + 22, 2, characteristics);
    put(img, 0x80 + 24, 2, magic);
    put(img, 0x80 + 24 + 16, 4, 0x100);
    put(img, 0x80 + 24 + 56, 4, 0x1000);
    put(img, 0x80 + 24 + 108, 4, 16);
    memcpy(img + 0x80 + 24 + 240, ".text\0\0\0", 8);
    put(img, 0x80 + 24 + 240 + 8, 4, 0x1000);
    put(img, 0x80 + 24 + 240 + 36, 4, 0x60000020);
}

int ss_realmod_map_image(const char *api, int idx)
{
    (void)api;
    g_map_calls[idx]++;
    if (idx == 0) {
        make_image(STOP_PROG_BASE, 0x20b, 0x0022);
        ss_stop("ss_realmod_map_image", "the link's loader stopped in the hook");
    }
    make_image(OK_PROG_BASE, 0x20b, 0x0022);
    return 0;
}

static void to_wide(uint16_t *out, const char *s)
{
    while ((*out++ = (uint16_t)(unsigned char)*s++) != 0) {}
}

int main(void)
{
    uint16_t stop_path[32], ok_path[32];
    int faulted = 0;
    uint64_t r;

    to_wide(stop_path, "stop_fault.exe");
    to_wide(ok_path, "ok_prog.exe");

    r = ss_plugin_call("the test's guest caller", START_VA, (uint64_t)(uintptr_t)stop_path, 0, 0, 0, &faulted);
    CHECK(r == 0 && faulted == 0);
    CHECK(g_map_calls[0] == 1);
    CHECK(g_spawn_calls == 0);
    CHECK(ss_plugin_top == NULL);
    printf("ok hook stop ends the start only\n");

    for (int k = 0; k < 2; k++) {
        r = ss_plugin_call("the test's guest caller", START_VA, (uint64_t)(uintptr_t)stop_path, 0, 0, 0, &faulted);
        CHECK(r == 0 && faulted == 0);
    }
    CHECK(g_map_calls[0] == 1);
    CHECK(g_spawn_calls == 0);
    CHECK(ss_plugin_top == NULL);
    printf("ok retry does not start it\n");

    r = ss_plugin_call("the test's guest caller", START_VA, (uint64_t)(uintptr_t)ok_path, 0, 0, 0, &faulted);
    CHECK(r == 1 && faulted == 0);
    CHECK(g_map_calls[1] == 1);
    CHECK(g_spawn_calls == 1);
    CHECK(ss_plugin_top == NULL);
    printf("ok valid program starts\n");
    return 0;
}
"#;

#[test]
fn real_program_whose_image_hook_stops_is_not_started_by_shell_execute_or_its_retry() {
    let run = run_linked_c_harness_output(
        "realmod_shell_hook_stop",
        C_REALMOD_SHELL_HOOK_STOP_HARNESS,
        &["ss_realmod.c"],
        "-O0",
        &[],
        &[],
        &[],
    );
    let stdout = String::from_utf8_lossy(&run.stdout);
    let stderr = String::from_utf8_lossy(&run.stderr);

    assert!(
        run.status.success(),
        "a start of a program whose hook stopped ended the run (status {:?}):\nstdout:\n{stdout}\nstderr:\n{stderr}",
        run.status,
    );
    assert!(
        stdout.contains("ok hook stop ends the start only")
            && stdout.contains("ok retry does not start it")
            && stdout.contains("ok valid program starts"),
        "the run did not reach the end, or the stopped program was started:\n{stdout}"
    );
    assert!(
        stderr.matches("plugin fault isolated (stop_fault.exe)").count() == 1,
        "the stop in the hook was not isolated by the guard of the start, or the hook was run again:\n{stderr}"
    );
    assert!(
        !stderr.contains("plugin fault isolated (the test's guest caller)"),
        "the stop in the hook reached the guard of the guest call, not the guard of the start:\n{stderr}"
    );
    assert!(
        stderr.matches("starts the program").count() == 1 && stderr.contains("starts the program \"ok_prog.exe\""),
        "only the valid program may start:\n{stderr}"
    );
}

/// Issue #3008: a real module that LoadLibrary names by a path records that path (ss_realmod_load_path, '/' written as '\') before its DllMain runs.
/// A bare-name load records nothing, and a module whose DllMain fails is unloaded with its record dropped. The DllMain stub reads the record of
/// its module at DLL_PROCESS_ATTACH. The images are built in host memory (a PE32+ DLL header each, no sections and no data directories).
const C_REALMOD_LOAD_PATH_HARNESS: &str = r#"
#define _GNU_SOURCE
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>

#include "ss_realmod.h"
#include "ss_sse.h"
#include "ss_x87.h"
#include "ss_dispatch.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

#define PATH_BASE UINT64_C(0x8000000)
#define BARE_BASE UINT64_C(0x9000000)
#define FAIL_BASE UINT64_C(0xa000000)
#define IMAGE_SIZE 0x1000u
#define ENTRY_RVA 0x100u

uint64_t R[16];
ss_eflags FL;
ss_xmm X[16];
_Thread_local ss_f80 ss_x87_r[8];
_Thread_local ss_x87_state ss_x87 = { 0x037F, 0x0000, 0xFFFF };
const ss_fn_entry ss_dispatch_table[] = { { 0, 0 } };
const uint64_t ss_dispatch_count = 0;
unsigned ss_callback_depth(void) { return 0; }
void ss_callback_depth_set(unsigned d) { (void)d; }
void ss_warn(const char *api, uint64_t value) { (void)api; (void)value; }
void ss_set_last_error(uint32_t code) { (void)code; }
uint64_t ss_module_count(void) { return 0; }
const char *ss_module_name(uint64_t index) { (void)index; return NULL; }
uint64_t ss_module_handle(uint64_t index) { (void)index; return 0; }
void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "UNEXPECTED ss_stop(%s): %s\n", api ? api : "", why ? why : "");
    exit(1);
}

const ss_realmod_entry ss_realmod_table[] = {
    { "path_dll.dll", PATH_BASE },
    { "bare_dll.dll", BARE_BASE },
    { "fail_dll.dll", FAIL_BASE },
};
const uint64_t ss_realmod_count = 3;

/* the record of each module as its DllMain(DLL_PROCESS_ATTACH) sees it: the length (-1 when none) and the text */
static int attach_len[3] = { -2, -2, -2 };
static char attach_text[3][256];

/* the DllMain of fail_dll.dll returns FALSE at attach, so the module is unloaded again (and its detach call returns) */
uint64_t ss_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9)
{
    int idx;

    (void)r8; (void)r9;
    idx = ss_realmod_find_handle(rcx);
    CHECK(idx >= 0 && va == ss_realmod_base(idx) + ENTRY_RVA);
    if (rdx == 1) attach_len[idx] = ss_realmod_load_path(idx, attach_text[idx], sizeof attach_text[idx]);
    return rdx == 1 && idx == 2 ? 0 : 1;
}

static void put(uint8_t *b, size_t at, unsigned n, uint64_t v)
{
    memcpy(b + at, &v, n);
}

static void build_image(uint64_t base)
{
    uint8_t *m = mmap((void *)(uintptr_t)base, IMAGE_SIZE, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS | MAP_FIXED_NOREPLACE, -1, 0);
    uint32_t lfa = 0x80;

    CHECK(m == (void *)(uintptr_t)base);
    put(m, 0, 2, 0x5a4d);
    put(m, 0x3c, 4, lfa);
    memcpy(m + lfa, "PE\0\0", 4);
    put(m, lfa + 20, 2, 0xf0);
    put(m, lfa + 22, 2, 0x2000);
    put(m, lfa + 24, 2, 0x20b);
    put(m, lfa + 24 + 16, 4, ENTRY_RVA);
    put(m, lfa + 24 + 56, 4, IMAGE_SIZE);
}

static size_t wide(const char *s, uint16_t *w)
{
    size_t i;

    for (i = 0; s[i]; i++) w[i] = (uint16_t)(unsigned char)s[i];
    return i;
}

int main(void)
{
    static const char path_in[] = "C:/Program Files/Image-Line/FL Studio 21/Plugins/path_dll.dll";
    static const char path_out[] = "C:\\Program Files\\Image-Line\\FL Studio 21\\Plugins\\path_dll.dll";
    static const char fail_in[] = "C:\\Plugins\\fail_dll.dll";
    uint16_t w[256];
    char buf[256];
    size_t n;

    build_image(PATH_BASE);
    build_image(BARE_BASE);
    build_image(FAIL_BASE);
    CHECK(ss_realmod_load_path(0, buf, sizeof buf) == -1);

    n = wide(path_in, w);
    CHECK(ss_realmod_load("LoadLibraryW", 0, w, n) == PATH_BASE);
    CHECK(attach_len[0] == (int)strlen(path_out) && strcmp(attach_text[0], path_out) == 0);
    CHECK(ss_realmod_load_path(0, buf, sizeof buf) == (int)strlen(path_out));
    CHECK(strcmp(buf, path_out) == 0);
    CHECK(ss_realmod_load_path(0, buf, (unsigned)strlen(path_out)) == -1);

    CHECK(ss_realmod_load("LoadLibraryW", 1, NULL, 0) == BARE_BASE);
    CHECK(attach_len[1] == -1);
    CHECK(ss_realmod_load_path(1, buf, sizeof buf) == -1);

    CHECK(ss_realmod_load("LoadLibraryW", 0, w, n) == PATH_BASE);
    CHECK(ss_realmod_load_path(0, buf, sizeof buf) == (int)strlen(path_out) && strcmp(buf, path_out) == 0);

    n = wide(fail_in, w);
    CHECK(ss_realmod_load("LoadLibraryW", 2, w, n) == 0);
    CHECK(attach_len[2] == (int)strlen(fail_in) && strcmp(attach_text[2], fail_in) == 0);
    CHECK(ss_realmod_loaded(2) == 0);
    CHECK(ss_realmod_load_path(2, buf, sizeof buf) == -1);
    return 0;
}
"#;

#[test]
fn real_module_loaded_by_a_path_records_that_path_before_dllmain_and_a_failed_load_drops_it() {
    run_linked_c_harness(
        "realmod_load_path",
        C_REALMOD_LOAD_PATH_HARNESS,
        &["ss_realmod.c"],
        "-O0",
    );
}

/// Issue #2893 (kHs Filter): a path that repeats a separator (`ProgramData\\Kilohearts\HeartCore.core_64`, as the Fruity Wrapper's LoadLibrary
/// names it) finds the path-table entry of the single-separator form, a '/' run too; the entry still has to end the path at a separator.
const C_REALMOD_PATH_RUNS_HARNESS: &str = r#"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_realmod.h"
#include "ss_realmod_path.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

uint64_t R[16];
void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "UNEXPECTED ss_stop(%s): %s\n", api ? api : "", why ? why : "");
    exit(1);
}

uint64_t ss_module_count(void) { return 0; }
const char *ss_module_name(uint64_t index) { (void)index; return NULL; }

const ss_realmod_entry ss_realmod_table[] = { { "heartcore.core_64", UINT64_C(0x10000000) }, { "other.dll", UINT64_C(0x20000000) } };
const uint64_t ss_realmod_count = 2;
const ss_realmod_path_entry ss_realmod_path_table[] = { { "programdata\\kilohearts\\heartcore.core_64", "heartcore.core_64" } };
const uint64_t ss_realmod_path_count = 1;

/* The volume's normalizer (ss_rt_path_parse of ss-rt-rust) reduced to the components of the path: a run of separators is one separator. */
int32_t ss_rt_path_parse(const uint16_t *s, size_t len, int32_t wild, const ss_rt_wslice *cwd, size_t cwd_n,
                         ss_rt_wslice *out, size_t out_cap, size_t *out_n, int32_t *out_trail, int32_t *out_wild)
{
    size_t i = 0, n = 0;
    (void)wild; (void)cwd; (void)cwd_n;
    *out_trail = 0;
    *out_wild = 0;
    while (i < len) {
        size_t beg;
        while (i < len && (s[i] == '\\' || s[i] == '/')) i++;
        if (i == len) break;
        if (n == out_cap) return -1;
        beg = i;
        while (i < len && s[i] != '\\' && s[i] != '/') i++;
        out[n].ptr = s + beg;
        out[n].len = i - beg;
        n++;
    }
    *out_n = n;
    return n == 0 ? 1 : 0;
}

static int find_path(const char *s)
{
    uint16_t w[256];
    size_t n = strlen(s);
    for (size_t i = 0; i < n; i++) w[i] = (uint16_t)(unsigned char)s[i];
    return ss_realmod_find_path(w, n);
}

int main(void)
{
    CHECK(ss_realmod_find_path(NULL, 0) == -1);
    CHECK(find_path("C:\\ProgramData\\Kilohearts\\HeartCore.core_64") == 0);
    CHECK(find_path("C:\\ProgramData\\\\Kilohearts\\HeartCore.core_64") == 0);
    CHECK(find_path("C:\\ProgramData\\Kilohearts\\\\HeartCore.core_64") == 0);
    CHECK(find_path("C://ProgramData\\\\Kilohearts/HeartCore.core_64") == 0);
    CHECK(find_path("C:\\ProgramData\\\\Kilohearts\\HEARTCORE.CORE_64") == 0);
    CHECK(find_path("C:\\ProgramData\\\\Kilohearts\\HeartCore.core_6") == -1);
    CHECK(find_path("C:\\OtherData\\\\Kilohearts\\HeartCore.core_64") == -1);
    CHECK(find_path("xProgramData\\\\Kilohearts\\HeartCore.core_64") == -1);
    return 0;
}
"#;

#[test]
fn realmod_path_with_repeated_separators_finds_the_single_separator_entry() {
    run_linked_c_harness_ld(
        "realmod_path_runs",
        C_REALMOD_PATH_RUNS_HARNESS,
        &["ss_realmod.c"],
        "-O0",
        &["-Wl,--unresolved-symbols=ignore-all"],
    );
}

/// Issue #2893 (kHs Filter): GetFileInformationByHandle answers the BY_HANDLE_FILE_INFORMATION page of the file with the serial number of the volume and
/// the file id of ss_vfs_file_id (the order in which the files were first asked about). An invalid handle fails with ERROR_INVALID_HANDLE.
/// The GetFileInformationByHandleEx classes are checked with ss_vfs.c (vfs_family_compliance).
const C_GET_FILE_INFO_BY_HANDLE_HARNESS: &str = r#"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_wall_dlg1.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

uint64_t R[16];
static uint32_t last_error;
static int node_a, node_b, node_dir;

void ss_set_last_error(uint32_t code) { last_error = code; }
void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "fle: %s: %s\n", api, why);
    exit(3);
}

/* the files of the test: 0x10 an archive of 0x100000005 bytes, 0x20 an empty file, 0x30 a directory; any other handle is invalid */
int ss_vfs_file_stat(const char *api, uint64_t h, const void **node, uint32_t *attrs, uint64_t *ct, uint64_t *at, uint64_t *wt, uint64_t *size)
{
    (void)api;
    if (h == 0x10) { *node = &node_a; *attrs = 0x20; *ct = 0x1111; *at = 0x2222; *wt = 0x3333; *size = 0x100000005ull; return 1; }
    if (h == 0x20) { *node = &node_b; *attrs = 0x80; *ct = 0x4444; *at = 0x5555; *wt = 0x6666; *size = 0; return 1; }
    if (h == 0x30) { *node = &node_dir; *attrs = 0x10; *ct = 0x7777; *at = 0x8888; *wt = 0x9999; *size = 0; return 1; }
    return 0;
}
int ss_vfs_file_set_end(const char *api, uint64_t h) { (void)api; (void)h; return 0; }
void ss_vfs_get_file_information_by_handle_ex(void) { ss_stop("GetFileInformationByHandleEx", "the classes are ss_vfs.c's, not linked here"); }

/* the file id of ss_vfs.c: the order in which the nodes are first asked about */
uint32_t ss_vfs_file_id(const char *api, const void *node)
{
    static const void *seen[4];
    static unsigned nseen;
    unsigned i;
    (void)api;
    for (i = 0; i < nseen && seen[i] != node; i++) {}
    if (i == nseen) seen[nseen++] = node;
    return i + 1;
}

static uint64_t call_by_handle(uint64_t h, uint64_t out)
{
    R[1] = h;
    R[2] = out;
    ss_imp_GetFileInformationByHandle();
    return R[0];
}

static uint64_t rd(const unsigned char *p, unsigned n)
{
    uint64_t v = 0;
    memcpy(&v, p, n);
    return v;
}

int main(void)
{
    unsigned char b[64];

    memset(b, 0xAA, sizeof b);
    CHECK(call_by_handle(0x10, (uint64_t)(uintptr_t)b) == 1);
    CHECK(rd(b + 0, 4) == 0x20 && rd(b + 4, 8) == 0x1111 && rd(b + 12, 8) == 0x2222 && rd(b + 20, 8) == 0x3333);
    CHECK(rd(b + 28, 4) == 0x464C5601u && rd(b + 32, 4) == 1 && rd(b + 36, 4) == 5 && rd(b + 40, 4) == 1);
    CHECK(rd(b + 44, 4) == 0 && rd(b + 48, 4) == 1);
    CHECK(call_by_handle(0x30, (uint64_t)(uintptr_t)b) == 1 && rd(b + 0, 4) == 0x10 && rd(b + 48, 4) == 2);
    CHECK(call_by_handle(0x10, (uint64_t)(uintptr_t)b) == 1 && rd(b + 48, 4) == 1);

    last_error = 0;
    CHECK(call_by_handle(0x99, (uint64_t)(uintptr_t)b) == 0 && last_error == 6);
    return 0;
}
"#;

#[test]
fn get_file_information_by_handle_answers_the_file_data_with_the_handle_file_id() {
    run_linked_c_harness(
        "get_file_info",
        C_GET_FILE_INFO_BY_HANDLE_HARNESS,
        &["ss_wall_dlg1.c"],
        "-O0",
    );
}

/// PIN-04: the unwinder's image table (ss_seh.c) holds every mapped image: 1100 PE images (the exe and the 512 real modules, and the plugin images after them,
/// more than the 1024 the table starts with, so that it grows) are all found by their base, where the former fixed table of 513 stopped the run at the 514th.
/// The images are built in host memory; the runtime symbols that the path does not reach are left unresolved (the link flag).
const C_SEH_IMAGE_TABLE_HARNESS: &str = r#"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_seh.h"

#define N_IMAGES 1100u
#define IMG_STRIDE 0x200u

uint64_t R[16];
static uint8_t images[N_IMAGES * IMG_STRIDE] __attribute__((aligned(16)));

void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "UNEXPECTED ss_stop(%s): %s\n", api ? api : "", why ? why : "");
    exit(1);
}

static void put(uint8_t *b, size_t at, unsigned n, uint64_t v)
{
    memcpy(b + at, &v, n);
}

static void build_pe(uint8_t *b)
{
    memset(b, 0, IMG_STRIDE);
    put(b, 0, 2, 0x5a4d);
    put(b, 0x3c, 4, 0x80);
    memcpy(b + 0x80, "PE\0\0", 4);
    put(b, 0x80 + 24, 2, 0x20b);
    put(b, 0x80 + 24 + 56, 4, IMG_STRIDE);
}

int main(void)
{
    static uint64_t bases[N_IMAGES];
    unsigned i;

    for (i = 0; i < N_IMAGES; i++) {
        build_pe(images + (size_t)i * IMG_STRIDE);
        bases[i] = (uint64_t)(uintptr_t)(images + (size_t)i * IMG_STRIDE);
    }
    ss_seh_set_images(bases, N_IMAGES);
    for (i = 0; i < N_IMAGES; i++) {
        R[1] = bases[i] + 0x10u;
        R[2] = 0;
        ss_seh_pc_to_file_header();
        if (R[0] != bases[i]) {
            fprintf(stderr, "FAIL image %u at %#llx not found (R[0]=%#llx)\n", i, (unsigned long long)bases[i], (unsigned long long)R[0]);
            return 1;
        }
    }
    R[1] = bases[N_IMAGES - 1] + IMG_STRIDE;
    ss_seh_pc_to_file_header();
    if (R[0] != 0) {
        fprintf(stderr, "FAIL an address past the last image is found\n");
        return 1;
    }
    ss_seh_set_images(bases, 3);
    R[1] = bases[N_IMAGES - 1];
    ss_seh_pc_to_file_header();
    if (R[0] != 0) {
        fprintf(stderr, "FAIL the replaced list still holds an image that was dropped from it\n");
        return 1;
    }
    return 0;
}
"#;

#[test]
fn seh_image_table_holds_more_images_than_the_former_fixed_bound() {
    // ss_seh.c tests the address of the weak ss_teb_cur (guest_stack_bounds, as before this change); GCC reports that test as -Waddress, so it is not an error here.
    run_linked_c_harness_full(
        "seh_image_table",
        C_SEH_IMAGE_TABLE_HARNESS,
        &["ss_seh.c"],
        "-O2",
        &["-Wno-error=address"],
        &["-Wl,--unresolved-symbols=ignore-all"],
        &[],
    );
}

/// PIN-04 (Issue #2515): a stop inside a plugin call ends that call only. The plugin's code (ss_call_guest, a fake here) makes an indirect call to 0 through
/// ss_dispatch, and then a ss_stop; each returns 0 with *faulted set, the registers of the caller are restored, and a later call of the same plugin returns
/// its value. ss_stop and ss_dispatch_stop are the ones of the runtime (the harness defines ss_stop the way ss_env.c does), ss_realmod.c is the guard.
const C_PLUGIN_ISOLATION_HARNESS: &str = r#"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_sse.h"
#include "ss_x87.h"
#include "ss_dispatch.h"
#include "ss_callback.h"
#include "ss_realmod.h"

#define PLUGIN_INDIRECT_CALL_TO_ZERO 0xA0u
#define PLUGIN_STOP 0xC0u
#define PLUGIN_UNSUPPORTED 0xD0u
#define PLUGIN_DIRTY_THEN_STOP 0xE0u
#define PLUGIN_OK 0x2000u

uint64_t R[16];
ss_xmm X[16];
_Thread_local ss_f80 ss_x87_r[8];
_Thread_local ss_x87_state ss_x87 = { 0x037F, 0x0000, 0xFFFF };
const ss_fn_entry ss_dispatch_table[] = { { 0, 0 } };
const uint64_t ss_dispatch_count = 0;

unsigned ss_callback_depth(void) { return 0; }
void ss_callback_depth_set(unsigned d) { (void)d; }

void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "fle: %s: %s\n", api, why);
    if (ss_plugin_guard_fault) ss_plugin_guard_fault(api);
    abort();
}

/* The x87 stack, TOP, the tag word, MM0 and ss_x87_mmx_active all differ from the caller's state (the plugin flips the MMX flag). */
static void plugin_dirty_x87_and_mmx(void)
{
    ss_x87_r[0].m = UINT64_C(0x8000000000000000);
    ss_x87_r[0].se = 0x4000;
    ss_x87.sw = (uint16_t)((ss_x87.sw & ~0x3800u) | (5u << 11));
    ss_x87.tw = 0x0000;
    MM[0] ^= UINT64_C(0xFFFFFFFFFFFFFFFF);
    ss_x87_mmx_active = (uint8_t)!ss_x87_mmx_active;
}

uint64_t ss_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9)
{
    (void)rcx; (void)rdx; (void)r8; (void)r9;
    if (va == PLUGIN_INDIRECT_CALL_TO_ZERO) {
        R[1] = 0x55;
        R[4] = 0;
        ss_dispatch(0);
    }
    if (va == PLUGIN_STOP) {
        R[1] = 0x66;
        ss_stop("CreateFruityInstance", "the plugin stops");
    }
    if (va == PLUGIN_UNSUPPORTED) {
        R[1] = 0x77;
        ss_unsupported(0x1234);
    }
    if (va == PLUGIN_DIRTY_THEN_STOP) {
        R[1] = 0x88;
        plugin_dirty_x87_and_mmx();
        ss_stop("CreateFruityInstance", "the plugin stops with the x87 and MMX state changed");
    }
    return PLUGIN_OK;
}

static int check(const char *what, int ok)
{
    if (!ok) fprintf(stderr, "FAIL %s\n", what);
    return ok;
}

int main(void)
{
    int faulted = -1, ok = 1;
    uint64_t r;

    R[1] = 0x1234;
    R[4] = 0x8000;
    r = ss_plugin_call("FLEngine_x64.dll", PLUGIN_INDIRECT_CALL_TO_ZERO, 0x1000, 1, 0, 0, &faulted);
    ok &= check("an indirect call to 0 in the plugin returns 0 with faulted = 1", r == 0 && faulted == 1);
    ok &= check("the caller's registers are restored after the isolated call", R[1] == 0x1234 && R[4] == 0x8000);
    ok &= check("no guard is left on the thread", ss_plugin_top == NULL);
    faulted = -1;
    r = ss_plugin_call("FLEngine_x64.dll", PLUGIN_STOP, 0x1000, 1, 0, 0, &faulted);
    ok &= check("a ss_stop in the plugin returns 0 with faulted = 1", r == 0 && faulted == 1);
    ok &= check("the registers are restored after a ss_stop", R[1] == 0x1234 && R[4] == 0x8000);
    faulted = -1;
    r = ss_plugin_call("FLEngine_x64.dll", PLUGIN_UNSUPPORTED, 0x1000, 1, 0, 0, &faulted);
    ok &= check("an unsupported instruction in the plugin (the abort path of ss_runtime.h) returns 0 with faulted = 1", r == 0 && faulted == 1);
    ok &= check("the registers are restored after an unsupported instruction", R[1] == 0x1234 && R[4] == 0x8000);
    ok &= check("no guard is left after an unsupported instruction", ss_plugin_top == NULL);
    ss_x87_r[0].m = UINT64_C(0xC000000000000000);
    ss_x87_r[0].se = 0x3FFF;
    ss_x87.sw = 0x1100;
    ss_x87.tw = 0xFFFC;
    MM[0] = UINT64_C(0xAAAA5555AAAA5555);
    ss_x87_mmx_active = 0;
    faulted = -1;
    r = ss_plugin_call("FLEngine_x64.dll", PLUGIN_DIRTY_THEN_STOP, 0x1000, 1, 0, 0, &faulted);
    ok &= check("a ss_stop in a plugin that changed the x87 and MMX state returns 0 with faulted = 1", r == 0 && faulted == 1);
    ok &= check("the x87 stack, TOP and tag word of the caller are restored after the isolated call", ss_x87_r[0].m == UINT64_C(0xC000000000000000) && ss_x87_r[0].se == 0x3FFF && ss_x87.sw == 0x1100 && ss_x87.tw == 0xFFFC && ss_x87.cw == 0x037F);
    ok &= check("the MMX registers and ss_x87_mmx_active of a caller outside MMX state are restored", MM[0] == UINT64_C(0xAAAA5555AAAA5555) && ss_x87_mmx_active == 0);
    ok &= check("no guard is left after a ss_stop that changed the x87 and MMX state", ss_plugin_top == NULL);
    ss_x87_mmx_active = 1;
    faulted = -1;
    r = ss_plugin_call("FLEngine_x64.dll", PLUGIN_DIRTY_THEN_STOP, 0x1000, 1, 0, 0, &faulted);
    ok &= check("the same fault from a caller in MMX state returns 0 with faulted = 1", r == 0 && faulted == 1);
    ok &= check("the MMX registers and ss_x87_mmx_active of a caller in MMX state are restored", MM[0] == UINT64_C(0xAAAA5555AAAA5555) && ss_x87_mmx_active == 1);
    ss_x87_mmx_active = 0;
    faulted = -1;
    r = ss_plugin_call("FLEngine_x64.dll", PLUGIN_OK, 0x1000, 1, 0, 0, &faulted);
    ok &= check("a plugin call that returns normally returns its value", r == PLUGIN_OK && faulted == 0);
    ok &= check("the guard of a normal return is popped", ss_plugin_top == NULL);
    return ok ? 0 : 1;
}
"#;

#[test]
fn plugin_call_isolates_a_stop_inside_the_plugin_and_restores_the_caller() {
    run_linked_c_harness_ld(
        "plugin_isolation",
        C_PLUGIN_ISOLATION_HARNESS,
        &["ss_realmod.c"],
        "-O0",
        &["-Wl,--unresolved-symbols=ignore-all"],
    );
}

/// PIN-04 (Issue #2515): the engine enters a plugin's function through ss_dispatch (not through ss_call_guest). The DLL is loaded by ss_realmod_load, so its image is
/// in the span that the dispatch tests, and the plugin's code makes an indirect call to 0 (ss_dispatch_core, ss_dispatch_stop, ss_fatal_stop): the call of the plugin
/// returns 0 with the registers of its entry, the host goes on (a host function dispatched next runs), a plugin function that returns normally returns its value, and
/// a second isolated fault works the same. A host function that a plugin calls runs with the guard suspended (a stop there would abort the run), and the guard is
/// back when it returns. The image is mapped at the table's base (a fixed mapping, the PE headers are written in it).
const C_PLUGIN_DISPATCH_HARNESS: &str = r#"
#define _GNU_SOURCE
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>

#include "ss_runtime.h"
#include "ss_sse.h"
#include "ss_x87.h"
#include "ss_dispatch.h"
#include "ss_callback.h"
#include "ss_realmod.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

#define PLUGIN_BASE UINT64_C(0x10000000)
#define PLUGIN_DLLMAIN_VA (PLUGIN_BASE + 0x100)
#define PLUGIN_FAULT_VA (PLUGIN_BASE + 0x200)
#define PLUGIN_OK_VA (PLUGIN_BASE + 0x300)
#define PLUGIN_HOST_VA (PLUGIN_BASE + 0x400)
#define HOST_VA UINT64_C(0x1000)
#define HOST_PROBE_VA UINT64_C(0x1100)
#define PLUGIN_DIRTY_VA (PLUGIN_BASE + 0x500)

uint64_t R[16];
ss_xmm X[16];
_Thread_local ss_f80 ss_x87_r[8];
_Thread_local ss_x87_state ss_x87 = { 0x037F, 0x0000, 0xFFFF };
static uint64_t ret_slot;

unsigned ss_callback_depth(void) { return 0; }
void ss_callback_depth_set(unsigned d) { (void)d; }
void ss_warn(const char *api, uint64_t value) { (void)api; (void)value; }
void ss_set_last_error(uint32_t code) { (void)code; }
uint64_t ss_module_count(void) { return 0; }
const char *ss_module_name(uint64_t index) { (void)index; return NULL; }
uint64_t ss_module_handle(uint64_t index) { (void)index; return 0; }

void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "fle: %s: %s\n", api, why);
    if (ss_plugin_guard_fault) ss_plugin_guard_fault(api);
    abort();
}

uint64_t ss_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9)
{
    (void)rcx; (void)rdx; (void)r8; (void)r9;
    if (va == PLUGIN_DLLMAIN_VA) return 1;
    fprintf(stderr, "UNEXPECTED ss_call_guest(%#llx)\n", (unsigned long long)va);
    abort();
}

const ss_realmod_entry ss_realmod_table[] = { { "plugin_dispatch.dll", PLUGIN_BASE } };
const uint64_t ss_realmod_count = 1;

static void host_fn(void) { R[0] = 0x2000; }
static void plugin_fault_fn(void) { R[1] = 0x55; ss_dispatch(0); R[0] = 0x9999; }
static void plugin_ok_fn(void) { R[0] = 0x77; }
/* A host function called from a plugin under its guard: the guard is suspended for the call (ss_plugin_boundary) and taken back when it returns. */
static int probe_guard_in_host = 2, probe_guard_after = 2;
static void host_probe_fn(void) { probe_guard_in_host = ss_plugin_top != NULL; R[0] = 0x1100; }
static void plugin_host_fn(void) { ss_dispatch(HOST_PROBE_VA); probe_guard_after = ss_plugin_top != NULL; R[0] = 0x4000; }
/* The x87 stack, TOP, the tag word, MM0 and ss_x87_mmx_active all differ from the caller's state (the plugin flips the MMX flag). */
static void plugin_dirty_x87_and_mmx(void)
{
    ss_x87_r[0].m = UINT64_C(0x8000000000000000);
    ss_x87_r[0].se = 0x4000;
    ss_x87.sw = (uint16_t)((ss_x87.sw & ~0x3800u) | (5u << 11));
    ss_x87.tw = 0x0000;
    MM[0] ^= UINT64_C(0xFFFFFFFFFFFFFFFF);
    ss_x87_mmx_active = (uint8_t)!ss_x87_mmx_active;
}
static void plugin_dirty_fn(void) { plugin_dirty_x87_and_mmx(); ss_stop("plugin_dirty", "the plugin stops with the x87 and MMX state changed"); R[0] = 0x9999; }

const ss_fn_entry ss_dispatch_table[] = {
    { HOST_VA, host_fn },
    { HOST_PROBE_VA, host_probe_fn },
    { PLUGIN_FAULT_VA, plugin_fault_fn },
    { PLUGIN_OK_VA, plugin_ok_fn },
    { PLUGIN_HOST_VA, plugin_host_fn },
    { PLUGIN_DIRTY_VA, plugin_dirty_fn },
};
const uint64_t ss_dispatch_count = 6;

static void put(uint8_t *b, size_t at, unsigned n, uint64_t v)
{
    memcpy(b + at, &v, n);
}

int main(void)
{
    uint8_t *img;
    uint64_t r4_entry = (uint64_t)(uintptr_t)&ret_slot;

    img = mmap((void *)(uintptr_t)PLUGIN_BASE, 0x10000, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS | MAP_FIXED_NOREPLACE, -1, 0);
    CHECK(img == (void *)(uintptr_t)PLUGIN_BASE);
    put(img, 0, 2, 0x5a4d);
    put(img, 0x3c, 4, 0x80);
    memcpy(img + 0x80, "PE\0\0", 4);
    put(img, 0x80 + 22, 2, 0x2000);
    put(img, 0x80 + 24, 2, 0x20b);
    put(img, 0x80 + 24 + 16, 4, 0x100);
    put(img, 0x80 + 24 + 56, 4, 0x1000);
    /* one executable section (.text) over the whole image: the plugin's entries are code of a real module (ss_realmod_code_contains) */
    put(img, 0x80 + 6, 2, 1);
    put(img, 0x80 + 20, 2, 240);
    memcpy(img + 0x80 + 24 + 240, ".text\0\0\0", 8);
    put(img, 0x80 + 24 + 240 + 8, 4, 0x1000);
    put(img, 0x80 + 24 + 240 + 36, 4, 0x60000020);

    CHECK(ss_realmod_load("LoadLibraryW", 0, NULL, 0) == PLUGIN_BASE);
    CHECK(ss_realmod_loaded(0) == 1);
    CHECK(ss_realmod_span_lo == PLUGIN_BASE && ss_realmod_span_hi == PLUGIN_BASE + 0x1000);

    ret_slot = PLUGIN_OK_VA;
    R[1] = 0x1234;
    R[4] = r4_entry;
    ss_dispatch(PLUGIN_FAULT_VA);
    CHECK(R[1] == 0x1234);
    CHECK(R[4] == r4_entry);
    CHECK(R[0] == 0);
    CHECK(ss_plugin_top == NULL);

    ss_dispatch(HOST_VA);
    CHECK(R[0] == 0x2000);
    CHECK(ss_plugin_top == NULL);

    ss_dispatch(PLUGIN_OK_VA);
    CHECK(R[0] == 0x77);
    CHECK(ss_plugin_top == NULL);

    R[1] = 0x1234;
    R[4] = r4_entry;
    ss_dispatch(PLUGIN_FAULT_VA);
    CHECK(R[1] == 0x1234);
    CHECK(R[0] == 0);
    CHECK(ss_plugin_top == NULL);

    ss_dispatch(PLUGIN_HOST_VA);
    CHECK(probe_guard_in_host == 0);
    CHECK(probe_guard_after == 1);
    CHECK(R[0] == 0x4000);
    CHECK(ss_plugin_top == NULL);

    ss_x87_r[0].m = UINT64_C(0xC000000000000000);
    ss_x87_r[0].se = 0x3FFF;
    ss_x87.sw = 0x1100;
    ss_x87.tw = 0xFFFC;
    MM[0] = UINT64_C(0xAAAA5555AAAA5555);
    ss_x87_mmx_active = 0;
    ss_dispatch(PLUGIN_DIRTY_VA);
    CHECK(R[0] == 0);
    CHECK(ss_plugin_top == NULL);
    CHECK(ss_x87_r[0].m == UINT64_C(0xC000000000000000) && ss_x87_r[0].se == 0x3FFF);
    CHECK(ss_x87.sw == 0x1100 && ss_x87.tw == 0xFFFC && ss_x87.cw == 0x037F);
    CHECK(MM[0] == UINT64_C(0xAAAA5555AAAA5555) && ss_x87_mmx_active == 0);
    ss_x87_mmx_active = 1;
    ss_dispatch(PLUGIN_DIRTY_VA);
    CHECK(R[0] == 0);
    CHECK(ss_plugin_top == NULL);
    CHECK(MM[0] == UINT64_C(0xAAAA5555AAAA5555) && ss_x87_mmx_active == 1);
    return 0;
}
"#;

#[test]
fn plugin_dispatch_isolates_an_indirect_call_to_zero_inside_a_plugin_entered_by_the_engine() {
    run_linked_c_harness_ld(
        "plugin_dispatch",
        C_PLUGIN_DISPATCH_HARNESS,
        &["ss_realmod.c"],
        "-O0",
        &["-Wl,--unresolved-symbols=ignore-all"],
    );
}

/// Issue #2884: the stop of an indirect call to 0 names the caller's module and offset, the 8 bytes before the caller, and the slot of the `call [rip+disp32]` that ends
/// at the caller. The image is a real module mapped at the table's base (loaded by ss_realmod_load, so its headers are read); the caller is 0x10000406, the call FF 15 fa 00 00 00
/// at 0x400 reads the slot 0x10000500, and the slot's bytes are a fixed pattern (the call's target 0 is passed to ss_dispatch directly, as in the other harnesses).
const C_DISPATCH_STOP_CALLER_HARNESS: &str = r#"
#define _GNU_SOURCE
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>

#include "ss_runtime.h"
#include "ss_sse.h"
#include "ss_x87.h"
#include "ss_dispatch.h"
#include "ss_callback.h"
#include "ss_realmod.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

#define PLUGIN_BASE UINT64_C(0x10000000)
#define CALLER_VA (PLUGIN_BASE + 0x406)
#define SLOT_VA (PLUGIN_BASE + 0x500)

uint64_t R[16];
ss_xmm X[16];
_Thread_local ss_f80 ss_x87_r[8];
_Thread_local ss_x87_state ss_x87 = { 0x037F, 0x0000, 0xFFFF };
static uint64_t ret_slot;

unsigned ss_callback_depth(void) { return 0; }
void ss_callback_depth_set(unsigned d) { (void)d; }
void ss_warn(const char *api, uint64_t value) { (void)api; (void)value; }
void ss_set_last_error(uint32_t code) { (void)code; }
uint64_t ss_module_count(void) { return 0; }
const char *ss_module_name(uint64_t index) { (void)index; return NULL; }
uint64_t ss_module_handle(uint64_t index) { (void)index; return 0; }

void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "fle: %s: %s\n", api, why);
    if (ss_plugin_guard_fault) ss_plugin_guard_fault(api);
    abort();
}

/* DllMain of the image: returns TRUE. */
uint64_t ss_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9)
{
    (void)va; (void)rcx; (void)rdx; (void)r8; (void)r9;
    return 1;
}

const ss_realmod_entry ss_realmod_table[] = { { "plugin_stop.dll", PLUGIN_BASE } };
const uint64_t ss_realmod_count = 1;

const ss_fn_entry ss_dispatch_table[] = { { 0, 0 } };
const uint64_t ss_dispatch_count = 0;

static void put(uint8_t *b, size_t at, unsigned n, uint64_t v)
{
    memcpy(b + at, &v, n);
}

int main(void)
{
    uint8_t *img;

    img = mmap((void *)(uintptr_t)PLUGIN_BASE, 0x10000, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS | MAP_FIXED_NOREPLACE, -1, 0);
    CHECK(img == (void *)(uintptr_t)PLUGIN_BASE);
    put(img, 0, 2, 0x5a4d);
    put(img, 0x3c, 4, 0x80);
    memcpy(img + 0x80, "PE\0\0", 4);
    put(img, 0x80 + 22, 2, 0x2000);
    put(img, 0x80 + 24, 2, 0x20b);
    put(img, 0x80 + 24 + 16, 4, 0x100);
    put(img, 0x80 + 24 + 56, 4, 0x1000);
    put(img, 0x80 + 6, 2, 1);
    put(img, 0x80 + 20, 2, 240);
    memcpy(img + 0x80 + 24 + 240, ".text\0\0\0", 8);
    put(img, 0x80 + 24 + 240 + 8, 4, 0x1000);
    put(img, 0x80 + 24 + 240 + 36, 4, 0x60000020);

    /* the call of the caller: nop nop, then call [rip+0xfa] (FF 15 fa 00 00 00) at 0x400, which ends at the caller 0x406; the slot is 0x406 + 0xfa = 0x500 */
    put(img, 0x3fe, 2, 0x9090);
    img[0x400] = 0xff;
    img[0x401] = 0x15;
    put(img, 0x402, 4, 0xfa);
    put(img, 0x500, 8, UINT64_C(0x00007ff612345678));

    CHECK(ss_realmod_load("LoadLibraryW", 0, NULL, 0) == PLUGIN_BASE);
    ret_slot = CALLER_VA;
    R[4] = (uint64_t)(uintptr_t)&ret_slot;
    ss_dispatch(0);
    fprintf(stderr, "FAIL the indirect call to 0 returned (slot %#llx)\n", (unsigned long long)SLOT_VA);
    return 1;
}
"#;

/// Issue #2884: the three lines after the stop line of an indirect call to 0 (module and offset of the caller, its 8 bytes, the slot of the call through it). They start with
/// "stop caller: ", so the newest "fle: " line stays the stop line that the readers of a stop use as its reason.
#[test]
fn dispatch_stop_of_an_indirect_call_to_zero_names_the_caller_module_its_bytes_and_its_slot() {
    let run = run_linked_c_harness_output(
        "dispatch_stop_caller",
        C_DISPATCH_STOP_CALLER_HARNESS,
        &["ss_realmod.c"],
        "-O0",
        &[],
        &["-Wl,--unresolved-symbols=ignore-all"],
        &[],
    );
    let stderr = String::from_utf8_lossy(&run.stderr);
    let lines: Vec<&str> = stderr.lines().collect();
    let stop = "fle: indirect call to 0 is not a known function entry (caller 0x10000406, near ?)";
    let expected = [
        "stop caller: 0x10000406 is in module plugin_stop.dll at offset 0x406",
        "stop caller: bytes before 0x10000406: 90 90 ff 15 fa 00 00 00",
        "stop caller: call [rip+disp32] through the slot 0x10000500, which holds 78 56 34 12 f6 7f 00 00",
    ];

    assert!(
        !run.status.success(),
        "the indirect call to 0 must stop the run, but it ended with {:?}:\n{stderr}",
        run.status
    );
    assert!(!stderr.contains("FAIL"), "the indirect call to 0 returned:\n{stderr}");
    let at = lines
        .iter()
        .position(|l| *l == stop)
        .unwrap_or_else(|| panic!("the stop line is missing:\n{stderr}"));
    assert_eq!(
        lines.get(at + 1..at + 1 + expected.len()),
        Some(&expected[..]),
        "the lines after the stop line:\n{stderr}"
    );
    assert_eq!(
        lines.iter().rev().find(|l| l.starts_with("fle: ")),
        Some(&stop),
        "the newest fle: line must stay the stop line:\n{stderr}"
    );
}

/// Issue #2884: the caller of an indirect call to 0 in no real module (ss_realmod.c is not linked, so the caller is "host"). The window is a static buffer, and the slot of the
/// `call [rip+0x20]` that ends at the caller is reported as unreadable (ss_guest_readable answers 0 for it), so the lines for an unreadable slot are the ones printed.
const C_DISPATCH_STOP_HOST_CALLER_HARNESS: &str = r#"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_sse.h"
#include "ss_x87.h"
#include "ss_dispatch.h"
#include "ss_callback.h"

uint64_t R[16];
ss_xmm X[16];
_Thread_local ss_f80 ss_x87_r[8];
_Thread_local ss_x87_state ss_x87 = { 0x037F, 0x0000, 0xFFFF };
static uint64_t ret_slot;
static uint64_t unreadable_slot;
static uint8_t code[128] __attribute__((aligned(16)));

unsigned ss_callback_depth(void) { return 0; }
void ss_callback_depth_set(unsigned d) { (void)d; }
void ss_warn(const char *api, uint64_t value) { (void)api; (void)value; }
void ss_set_last_error(uint32_t code) { (void)code; }
int ss_guest_readable(uint64_t a) { return a != unreadable_slot; }

void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "fle: %s: %s\n", api, why);
    if (ss_plugin_guard_fault) ss_plugin_guard_fault(api);
    abort();
}

const ss_fn_entry ss_dispatch_table[] = { { 0, 0 } };
const uint64_t ss_dispatch_count = 0;

int main(void)
{
    uint8_t *base = code + 16;
    uint64_t ra = (uint64_t)(uintptr_t)(base + 8);

    base[0] = 0x90;
    base[1] = 0x90;
    base[2] = 0xff;
    base[3] = 0x15;
    base[4] = 0x20;
    base[5] = 0x00;
    base[6] = 0x00;
    base[7] = 0x00;
    unreadable_slot = ra + 0x20;
    ret_slot = ra;
    R[4] = (uint64_t)(uintptr_t)&ret_slot;
    ss_dispatch(0);
    fprintf(stderr, "FAIL the indirect call to 0 returned\n");
    return 1;
}
"#;

/// Issue #2884: a caller in no real module is "host"; its 8 bytes are printed, and a `call [rip+disp32]` whose slot cannot be read says so.
#[test]
fn dispatch_stop_of_an_indirect_call_to_zero_from_the_host_names_the_caller_host_and_an_unreadable_slot() {
    let run = run_linked_c_harness_output(
        "dispatch_stop_caller_host",
        C_DISPATCH_STOP_HOST_CALLER_HARNESS,
        &[],
        "-O0",
        &[],
        &["-Wl,--unresolved-symbols=ignore-all"],
        &[],
    );
    let stderr = String::from_utf8_lossy(&run.stderr);
    let lines: Vec<&str> = stderr.lines().collect();

    assert!(
        !run.status.success(),
        "the indirect call to 0 must stop the run, but it ended with {:?}:\n{stderr}",
        run.status
    );
    assert!(!stderr.contains("FAIL"), "the indirect call to 0 returned:\n{stderr}");
    let at = lines
        .iter()
        .position(|l| {
            l.starts_with("fle: indirect call to 0 is not a known function entry (caller 0x")
                && l.ends_with(", near ?)")
        })
        .unwrap_or_else(|| panic!("the stop line is missing:\n{stderr}"));
    let after = &lines[at + 1..];
    assert!(after.len() >= 3, "the lines after the stop line:\n{stderr}");
    assert!(
        after[0].starts_with("stop caller: 0x") && after[0].ends_with(" is in module host"),
        "the caller's module:\n{stderr}"
    );
    assert!(
        after[1].starts_with("stop caller: bytes before 0x") && after[1].ends_with(": 90 90 ff 15 20 00 00 00"),
        "the caller's 8 bytes:\n{stderr}"
    );
    assert!(
        after[2].starts_with("stop caller: call [rip+disp32] through the slot 0x")
            && after[2].ends_with(", which is unreadable"),
        "the slot of the call:\n{stderr}"
    );
    assert_eq!(
        lines.iter().rev().find(|l| l.starts_with("fle: ")),
        Some(&lines[at]),
        "the newest fle: line must stay the stop line:\n{stderr}"
    );
}

/// PIN-04 (Issue #2515): a load inside a plugin call whose TLS callback stops. The first plugin's DllMain loads a second module (a nested LoadLibraryW), and the
/// second module's TLS callback (its TLS directory, ss_realmod.c dll_tls_callbacks) stops. The stop ends that attach only: the nested load answers NULL with ERROR_DLL_INIT_FAILED, DllMain of
/// the second module is not called, the second module is not left loading, and the first plugin's DllMain returns normally. A later load attaches the module.
const C_PLUGIN_NESTED_LOAD_HARNESS: &str = r#"
#define _GNU_SOURCE
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>

#include "ss_runtime.h"
#include "ss_sse.h"
#include "ss_x87.h"
#include "ss_dispatch.h"
#include "ss_callback.h"
#include "ss_realmod.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

#define OUTER_BASE UINT64_C(0x10000000)
#define OUTER_DLLMAIN_VA (OUTER_BASE + 0x100)
#define INNER_BASE UINT64_C(0x20000000)
#define INNER_DLLMAIN_VA (INNER_BASE + 0x100)
#define INNER_TLS_VA (INNER_BASE + 0x200)

uint64_t R[16];
ss_xmm X[16];
_Thread_local ss_f80 ss_x87_r[8];
_Thread_local ss_x87_state ss_x87 = { 0x037F, 0x0000, 0xFFFF };
const ss_fn_entry ss_dispatch_table[] = { { 0, 0 } };
const uint64_t ss_dispatch_count = 0;

const ss_realmod_entry ss_realmod_table[] = { { "outer_plugin.dll", OUTER_BASE }, { "inner_plugin.dll", INNER_BASE } };
const uint64_t ss_realmod_count = 2;

uint64_t ss_tls_values[64];
static uint64_t next_tls_index;
void ss_imp_TlsAlloc(void) { R[0] = next_tls_index++; }

static uint32_t last_error;
static int inner_tls_faults = 1, outer_guard_seen, inner_tls_calls, inner_dllmain_calls;
static uint64_t nested_result = 1;

unsigned ss_callback_depth(void) { return 0; }
void ss_callback_depth_set(unsigned d) { (void)d; }
void ss_warn(const char *api, uint64_t value) { (void)api; (void)value; }
void ss_set_last_error(uint32_t code) { last_error = code; }
uint64_t ss_module_count(void) { return 0; }
const char *ss_module_name(uint64_t index) { (void)index; return NULL; }
uint64_t ss_module_handle(uint64_t index) { (void)index; return 0; }

void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "fle: %s: %s\n", api, why);
    if (ss_plugin_guard_fault) ss_plugin_guard_fault(api);
    abort();
}

uint64_t ss_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9)
{
    (void)rcx; (void)rdx; (void)r8; (void)r9;
    if (va == OUTER_DLLMAIN_VA) {
        nested_result = ss_realmod_load("LoadLibraryW", 1, NULL, 0);
        outer_guard_seen = ss_plugin_top != NULL;
        return 1;
    }
    if (va == INNER_TLS_VA) {
        inner_tls_calls++;
        if (inner_tls_faults) ss_stop("dll_tls_callbacks", "the TLS callback of the inner plugin stops");
        return 0;
    }
    if (va == INNER_DLLMAIN_VA) {
        inner_dllmain_calls++;
        return 1;
    }
    fprintf(stderr, "UNEXPECTED ss_call_guest(%#llx)\n", (unsigned long long)va);
    abort();
}

static void put(uint8_t *b, size_t at, unsigned n, uint64_t v)
{
    memcpy(b + at, &v, n);
}

static void map_dll(uint64_t base, uint64_t entry_rva)
{
    uint8_t *img = mmap((void *)(uintptr_t)base, 0x10000, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS | MAP_FIXED_NOREPLACE, -1, 0);
    CHECK(img == (void *)(uintptr_t)base);
    put(img, 0, 2, 0x5a4d);
    put(img, 0x3c, 4, 0x80);
    memcpy(img + 0x80, "PE\0\0", 4);
    put(img, 0x80 + 22, 2, 0x2000);
    put(img, 0x80 + 24, 2, 0x20b);
    put(img, 0x80 + 24 + 16, 4, entry_rva);
    put(img, 0x80 + 24 + 56, 4, 0x1000);
    put(img, 0x80 + 6, 2, 1);
    put(img, 0x80 + 20, 2, 240);
    memcpy(img + 0x80 + 24 + 240, ".text\0\0\0", 8);
    put(img, 0x80 + 24 + 240 + 8, 4, 0x1000);
    put(img, 0x80 + 24 + 240 + 36, 4, 0x60000020);
    if (base == INNER_BASE) {   /* the TLS directory (data directory 9): an empty template and one callback, AddressOfIndex at +0x830 */
        put(img, 0x80 + 24 + 108, 4, 16);
        put(img, 0x80 + 24 + 184, 4, 0x800);
        put(img, 0x80 + 24 + 188, 4, 0x28);
        put(img, 0x800, 8, base + 0x900);
        put(img, 0x808, 8, base + 0x900);
        put(img, 0x810, 8, base + 0x830);
        put(img, 0x818, 8, base + 0x840);
        put(img, 0x840, 8, INNER_TLS_VA);
    }
}

int main(void)
{
    map_dll(OUTER_BASE, 0x100);
    map_dll(INNER_BASE, 0x100);

    CHECK(ss_realmod_load("LoadLibraryW", 0, NULL, 0) == OUTER_BASE);
    CHECK(outer_guard_seen == 1);
    CHECK(nested_result == 0);
    CHECK(last_error == 1114);
    CHECK(inner_tls_calls == 1 && inner_dllmain_calls == 0);
    CHECK(ss_realmod_loaded(1) == 0);
    CHECK(ss_realmod_loaded(0) == 1);
    CHECK(ss_plugin_top == NULL);

    inner_tls_faults = 0;
    CHECK(ss_realmod_load("LoadLibraryW", 1, NULL, 0) == INNER_BASE);
    CHECK(ss_realmod_loaded(1) == 1);
    CHECK(inner_tls_calls == 2 && inner_dllmain_calls == 1);
    CHECK(ss_plugin_top == NULL);
    return 0;
}
"#;

#[test]
fn plugin_nested_load_whose_tls_callback_stops_is_a_failed_attach_and_a_later_load_attaches() {
    run_linked_c_harness_ld(
        "plugin_nested_load",
        C_PLUGIN_NESTED_LOAD_HARNESS,
        &["ss_realmod.c"],
        "-O0",
        &["-Wl,--unresolved-symbols=ignore-all"],
    );
}

/// Issue #2774: the implicit TLS of a real module that is not a VST3 row (ss_realmod.c, dll_tls_setup). Three modules of the table: two DLLs with a TLS directory (a
/// 16-byte template with a fill, a 0x20-byte zero fill, one callback) and one DLL without one. No wrp1 unit is linked, so no module is declared. The "load" suite
/// checks, at the DllMain(DLL_PROCESS_ATTACH) of each module, that the slot of ss_tls_values holds the template and the zero fill, that AddressOfIndex holds the index
/// TlsAlloc gave the module, and that the TLS callback runs before DllMain. The "thread" suite checks the blocks of a thread that starts after the loads (each module's
/// block, made at the notification), and the order of the callbacks and DllMain notifications: attach in table order, detach in reverse.
const C_REALMOD_DLL_TLS_HARNESS: &str = r#"
#define _GNU_SOURCE
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>

#include "ss_runtime.h"
#include "ss_sse.h"
#include "ss_x87.h"
#include "ss_dispatch.h"
#include "ss_callback.h"
#include "ss_realmod.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

#define A_BASE UINT64_C(0x8000000)
#define B_BASE UINT64_C(0x9000000)
#define P_BASE UINT64_C(0xa000000)
#define IMAGE_SIZE 0x2000u
#define DLLMAIN_OFF 0x100u
#define CB_OFF 0x400u
#define TPL_OFF 0x900u
#define TLS_RAW 16u
#define TLS_ZERO 0x20u
#define TLS_DIR_OFF 0x920u
#define IDX_OFF 0x960u
#define CBS_OFF 0x980u

uint64_t R[16];
ss_xmm X[16];
_Thread_local ss_f80 ss_x87_r[8];
_Thread_local ss_x87_state ss_x87 = { 0x037F, 0x0000, 0xFFFF };
const ss_fn_entry ss_dispatch_table[] = { { 0, 0 } };
const uint64_t ss_dispatch_count = 0;

const ss_realmod_entry ss_realmod_table[] = { { "tls_a.dll", A_BASE }, { "tls_b.dll", B_BASE }, { "plain.dll", P_BASE } };
const uint64_t ss_realmod_count = 3;

/* the TLS slots: the first thread's table (ss_tls_values) and the running thread's table (ss_thread_tls_values) */
uint64_t ss_tls_values[64];
static uint64_t next_tls_index, last_alloc;
static uint64_t thread_a[64], thread_b[64];
static uint64_t *cur_slots;
void ss_imp_TlsAlloc(void) { last_alloc = next_tls_index++; R[0] = last_alloc; }
uint64_t *ss_thread_tls_values(void) { return cur_slots; }

static struct { uint64_t va; uint64_t reason; } ev[64];
static int nev;

unsigned ss_callback_depth(void) { return 0; }
void ss_callback_depth_set(unsigned d) { (void)d; }
void ss_warn(const char *api, uint64_t value) { (void)api; (void)value; }
void ss_set_last_error(uint32_t code) { (void)code; }
uint64_t ss_module_count(void) { return 0; }
const char *ss_module_name(uint64_t index) { (void)index; return NULL; }
uint64_t ss_module_handle(uint64_t index) { (void)index; return 0; }

void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "UNEXPECTED ss_stop(%s): %s\n", api, why);
    exit(1);
}

static void put(uint8_t *b, size_t at, unsigned n, uint64_t v)
{
    memcpy(b + at, &v, n);
}

static uint32_t rd32(uint64_t a)
{
    uint32_t v;
    memcpy(&v, (const void *)(uintptr_t)a, 4);
    return v;
}

/* a DLL at base: its DllMain at DLLMAIN_OFF; with tls, a TLS directory whose template is fill (TLS_RAW bytes), one callback at CB_OFF, the index slot at IDX_OFF */
static void map_module(uint64_t base, uint8_t fill, int tls)
{
    uint8_t *img = mmap((void *)(uintptr_t)base, 0x10000, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS | MAP_FIXED_NOREPLACE, -1, 0);
    CHECK(img == (void *)(uintptr_t)base);
    put(img, 0, 2, 0x5a4d);
    put(img, 0x3c, 4, 0x80);
    memcpy(img + 0x80, "PE\0\0", 4);
    put(img, 0x80 + 22, 2, 0x2000);
    put(img, 0x80 + 24, 2, 0x20b);
    put(img, 0x80 + 24 + 16, 4, DLLMAIN_OFF);
    put(img, 0x80 + 24 + 56, 4, IMAGE_SIZE);
    put(img, 0x80 + 6, 2, 1);
    put(img, 0x80 + 20, 2, 240);
    memcpy(img + 0x80 + 24 + 240, ".text\0\0\0", 8);
    put(img, 0x80 + 24 + 240 + 8, 4, 0x1000);
    put(img, 0x80 + 24 + 240 + 36, 4, 0x60000020);
    if (tls) {
        put(img, 0x80 + 24 + 108, 4, 16);
        put(img, 0x80 + 24 + 184, 4, TLS_DIR_OFF);
        put(img, 0x80 + 24 + 188, 4, 0x28);
        put(img, TLS_DIR_OFF, 8, base + TPL_OFF);
        put(img, TLS_DIR_OFF + 8, 8, base + TPL_OFF + TLS_RAW);
        put(img, TLS_DIR_OFF + 16, 8, base + IDX_OFF);
        put(img, TLS_DIR_OFF + 24, 8, base + CBS_OFF);
        put(img, TLS_DIR_OFF + 32, 4, TLS_ZERO);
        memset(img + TPL_OFF, fill, TLS_RAW);
        put(img, CBS_OFF, 8, base + CB_OFF);
    }
}

/* the block of the module at base in table tbl holds the template (its first and last byte) and the zero fill, and the slot of AddressOfIndex names it */
static void check_block(uint64_t base, const uint64_t *tbl, uint8_t fill, uint32_t idx)
{
    const uint8_t *blk;

    CHECK(idx < next_tls_index && tbl[idx] != 0);
    blk = (const uint8_t *)(uintptr_t)tbl[idx];
    CHECK(blk[0] == fill && blk[TLS_RAW - 1] == fill);
    CHECK(blk[TLS_RAW] == 0 && blk[TLS_RAW + TLS_ZERO - 1] == 0);
    (void)base;
}

uint64_t ss_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9)
{
    uint64_t base = va >= A_BASE && va < A_BASE + 0x10000 ? A_BASE : va >= B_BASE && va < B_BASE + 0x10000 ? B_BASE : P_BASE;

    (void)r8; (void)r9;
    CHECK(nev < 64);
    ev[nev].va = va;
    ev[nev].reason = rdx;
    nev++;
    CHECK(rcx == base);
    if (va == base + DLLMAIN_OFF || va == base + CB_OFF) {
        uint8_t fill = base == A_BASE ? 0x11 : 0x22;
        if (base != P_BASE && rdx == 1) {   /* attach: before the callback and before DllMain, the first thread's slot holds the block */
            uint32_t idx = rd32(base + IDX_OFF);
            CHECK(idx == last_alloc);
            check_block(base, ss_tls_values, fill, idx);
        }
    }
    return 1;
}

static void expect(int i, uint64_t va, uint64_t reason)
{
    CHECK(i < nev);
    CHECK(ev[i].va == va && ev[i].reason == reason);
}

static void load_all(void)
{
    CHECK(ss_realmod_load("LoadLibraryW", 0, NULL, 0) == A_BASE);
    CHECK(ss_realmod_load("LoadLibraryW", 1, NULL, 0) == B_BASE);
    CHECK(ss_realmod_load("LoadLibraryW", 2, NULL, 0) == P_BASE);
    CHECK(ss_realmod_loaded(0) == 1 && ss_realmod_loaded(1) == 1 && ss_realmod_loaded(2) == 1);
}

static void suite_load(void)
{
    uint32_t ia, ib;

    map_module(A_BASE, 0x11, 1);
    map_module(B_BASE, 0x22, 1);
    map_module(P_BASE, 0x33, 0);
    cur_slots = thread_a;
    load_all();

    CHECK(nev == 5);
    expect(0, A_BASE + CB_OFF, 1);
    expect(1, A_BASE + DLLMAIN_OFF, 1);
    expect(2, B_BASE + CB_OFF, 1);
    expect(3, B_BASE + DLLMAIN_OFF, 1);
    expect(4, P_BASE + DLLMAIN_OFF, 1);

    ia = rd32(A_BASE + IDX_OFF);
    ib = rd32(B_BASE + IDX_OFF);
    CHECK(ia != ib);
    check_block(A_BASE, ss_tls_values, 0x11, ia);
    check_block(B_BASE, ss_tls_values, 0x22, ib);
    check_block(A_BASE, thread_a, 0x11, ia);
    check_block(B_BASE, thread_a, 0x22, ib);
    CHECK(thread_a[ia] != ss_tls_values[ia] && thread_a[ib] != ss_tls_values[ib]);
    CHECK(rd32(P_BASE + IDX_OFF) == 0);
}

static void suite_thread(void)
{
    uint32_t ia, ib;

    map_module(A_BASE, 0x11, 1);
    map_module(B_BASE, 0x22, 1);
    map_module(P_BASE, 0x33, 0);
    cur_slots = thread_a;
    load_all();
    ia = rd32(A_BASE + IDX_OFF);
    ib = rd32(B_BASE + IDX_OFF);

    nev = 0;
    cur_slots = thread_b;
    ss_realmod_thread_notify(2);
    check_block(A_BASE, thread_b, 0x11, ia);
    check_block(B_BASE, thread_b, 0x22, ib);
    CHECK(thread_b[ia] != ss_tls_values[ia] && thread_b[ib] != ss_tls_values[ib]);
    CHECK(nev == 5);
    expect(0, A_BASE + CB_OFF, 2);
    expect(1, A_BASE + DLLMAIN_OFF, 2);
    expect(2, B_BASE + CB_OFF, 2);
    expect(3, B_BASE + DLLMAIN_OFF, 2);
    expect(4, P_BASE + DLLMAIN_OFF, 2);

    nev = 0;
    ss_realmod_thread_notify(3);
    CHECK(nev == 5);
    expect(0, P_BASE + DLLMAIN_OFF, 3);
    expect(1, B_BASE + CB_OFF, 3);
    expect(2, B_BASE + DLLMAIN_OFF, 3);
    expect(3, A_BASE + CB_OFF, 3);
    expect(4, A_BASE + DLLMAIN_OFF, 3);
}

int main(int argc, char **argv)
{
    const char *suite = argc > 1 ? argv[1] : "";

    if (strcmp(suite, "load") == 0) suite_load();
    else if (strcmp(suite, "thread") == 0) suite_thread();
    else {
        fprintf(stderr, "unknown suite `%s`\n", suite);
        return 2;
    }
    return 0;
}
"#;

/// Issue #2774: the TLS of a real module that is not a VST3 row is set up when it loads and is seen by its DllMain (see C_REALMOD_DLL_TLS_HARNESS).
#[test]
fn real_module_tls_is_set_up_at_load_for_a_module_that_is_not_a_vst3_row() {
    run_linked_c_harness_full(
        "realmod_dll_tls_load",
        C_REALMOD_DLL_TLS_HARNESS,
        &["ss_realmod.c"],
        "-O0",
        &[],
        &["-Wl,--unresolved-symbols=ignore-all"],
        &["load"],
    );
}

/// Issue #2774: a thread that starts after the loads gets each TLS module's block, and the TLS callbacks run with each DllMain notification (attach in table order, detach in reverse).
#[test]
fn real_module_tls_blocks_and_callbacks_follow_thread_start_and_end() {
    run_linked_c_harness_full(
        "realmod_dll_tls_thread",
        C_REALMOD_DLL_TLS_HARNESS,
        &["ss_realmod.c"],
        "-O0",
        &[],
        &["-Wl,--unresolved-symbols=ignore-all"],
        &["thread"],
    );
}

/// Issue #2774 (review): the TLS slots of the real modules come from the runtime's own TlsAlloc (ss_imports.c), which keeps index 0 for the .exe program's
/// implicit slot (program_tls_attach writes tbl[0]). Three DLLs with a TLS directory are loaded through the link (ss_realmod.c dll_tls_setup) with the real allocator.
/// The "index" suite checks that the first TlsAlloc answers 1, that no DLL gets index 0, that tbl[0] holds no DLL block after the loads and after a thread starts,
/// and that the block of each DLL is in the slot its AddressOfIndex names at DllMain(DLL_PROCESS_ATTACH).
const C_REALMOD_TLS_INDEX_HARNESS: &str = r#"
#define _GNU_SOURCE
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>

#include "ss_runtime.h"
#include "ss_sse.h"
#include "ss_x87.h"
#include "ss_dispatch.h"
#include "ss_callback.h"
#include "ss_imports.h"
#include "ss_realmod.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

#define A_BASE UINT64_C(0x8000000)
#define B_BASE UINT64_C(0x9000000)
#define C_BASE UINT64_C(0xa000000)
#define IMAGE_SIZE 0x2000u
#define DLLMAIN_OFF 0x100u
#define CB_OFF 0x400u
#define TPL_OFF 0x900u
#define TLS_RAW 16u
#define TLS_ZERO 0x20u
#define TLS_DIR_OFF 0x920u
#define IDX_OFF 0x960u
#define CBS_OFF 0x980u
#define TLS_MAX 1088u

uint64_t R[16];
ss_xmm X[16];
_Thread_local ss_f80 ss_x87_r[8];
_Thread_local ss_x87_state ss_x87 = { 0x037F, 0x0000, 0xFFFF };
const ss_fn_entry ss_dispatch_table[] = { { 0, 0 } };
const uint64_t ss_dispatch_count = 0;

const ss_realmod_entry ss_realmod_table[] = { { "tls_a.dll", A_BASE }, { "tls_b.dll", B_BASE }, { "tls_c.dll", C_BASE } };
const uint64_t ss_realmod_count = 3;

static uint64_t thread_b[TLS_MAX];
static uint64_t *cur_slots;
uint64_t *ss_thread_tls_values(void) { return cur_slots; }

static struct { uint64_t va; uint64_t reason; } ev[64];
static int nev;

unsigned ss_callback_depth(void) { return 0; }
void ss_callback_depth_set(unsigned d) { (void)d; }
void ss_warn(const char *api, uint64_t value) { (void)api; (void)value; }
uint64_t ss_module_count(void) { return 0; }
const char *ss_module_name(uint64_t index) { (void)index; return NULL; }
uint64_t ss_module_handle(uint64_t index) { (void)index; return 0; }

void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "UNEXPECTED ss_stop(%s): %s\n", api, why);
    exit(1);
}

static uint64_t fill_of(uint64_t base)
{
    return base == A_BASE ? 0x11 : base == B_BASE ? 0x22 : 0x33;
}

static void put(uint8_t *b, size_t at, unsigned n, uint64_t v)
{
    memcpy(b + at, &v, n);
}

static uint32_t rd32(uint64_t a)
{
    uint32_t v;
    memcpy(&v, (const void *)(uintptr_t)a, 4);
    return v;
}

/* a DLL with a TLS directory at base: the template is filled with fill (TLS_RAW bytes), one callback, the index slot at IDX_OFF */
static void map_module(uint64_t base)
{
    uint8_t *img = mmap((void *)(uintptr_t)base, 0x10000, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS | MAP_FIXED_NOREPLACE, -1, 0);
    CHECK(img == (void *)(uintptr_t)base);
    put(img, 0, 2, 0x5a4d);
    put(img, 0x3c, 4, 0x80);
    memcpy(img + 0x80, "PE\0\0", 4);
    put(img, 0x80 + 22, 2, 0x2000);
    put(img, 0x80 + 24, 2, 0x20b);
    put(img, 0x80 + 24 + 16, 4, DLLMAIN_OFF);
    put(img, 0x80 + 24 + 56, 4, IMAGE_SIZE);
    put(img, 0x80 + 6, 2, 1);
    put(img, 0x80 + 20, 2, 240);
    memcpy(img + 0x80 + 24 + 240, ".text\0\0\0", 8);
    put(img, 0x80 + 24 + 240 + 8, 4, 0x1000);
    put(img, 0x80 + 24 + 240 + 36, 4, 0x60000020);
    put(img, 0x80 + 24 + 108, 4, 16);
    put(img, 0x80 + 24 + 184, 4, TLS_DIR_OFF);
    put(img, 0x80 + 24 + 188, 4, 0x28);
    put(img, TLS_DIR_OFF, 8, base + TPL_OFF);
    put(img, TLS_DIR_OFF + 8, 8, base + TPL_OFF + TLS_RAW);
    put(img, TLS_DIR_OFF + 16, 8, base + IDX_OFF);
    put(img, TLS_DIR_OFF + 24, 8, base + CBS_OFF);
    put(img, TLS_DIR_OFF + 32, 4, TLS_ZERO);
    memset(img + TPL_OFF, (int)fill_of(base), TLS_RAW);
    put(img, CBS_OFF, 8, base + CB_OFF);
}

/* the block of a module in table tbl: its index is in range and not 0, the template and the zero fill are in it */
static void check_block(const uint64_t *tbl, uint32_t idx, uint8_t fill)
{
    const uint8_t *blk;

    CHECK(idx != 0 && idx < TLS_MAX && tbl[idx] != 0);
    blk = (const uint8_t *)(uintptr_t)tbl[idx];
    CHECK(blk[0] == fill && blk[TLS_RAW - 1] == fill);
    CHECK(blk[TLS_RAW] == 0 && blk[TLS_RAW + TLS_ZERO - 1] == 0);
}

uint64_t ss_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9)
{
    uint64_t base = va >= A_BASE && va < A_BASE + 0x10000 ? A_BASE : va >= B_BASE && va < B_BASE + 0x10000 ? B_BASE : C_BASE;

    (void)r8; (void)r9;
    CHECK(nev < 64);
    ev[nev].va = va;
    ev[nev].reason = rdx;
    nev++;
    CHECK(rcx == base);
    if ((va == base + DLLMAIN_OFF || va == base + CB_OFF) && rdx == 1) {
        uint32_t idx = rd32(base + IDX_OFF);
        check_block(ss_tls_values, idx, (uint8_t)fill_of(base));
    }
    return 1;
}

static void suite_index(void)
{
    uint32_t ia, ib, ic;

    map_module(A_BASE);
    map_module(B_BASE);
    map_module(C_BASE);

    ss_imp_TlsAlloc();
    CHECK(R[0] == 1);
    CHECK(ss_realmod_load("LoadLibraryW", 0, NULL, 0) == A_BASE);
    CHECK(ss_realmod_load("LoadLibraryW", 1, NULL, 0) == B_BASE);
    CHECK(ss_realmod_load("LoadLibraryW", 2, NULL, 0) == C_BASE);
    CHECK(nev == 6);

    ia = rd32(A_BASE + IDX_OFF);
    ib = rd32(B_BASE + IDX_OFF);
    ic = rd32(C_BASE + IDX_OFF);
    CHECK(ia != 0 && ib != 0 && ic != 0);
    CHECK(ia != ib && ib != ic && ia != ic);
    CHECK(ss_tls_values[0] == 0);
    check_block(ss_tls_values, ia, 0x11);
    check_block(ss_tls_values, ib, 0x22);
    check_block(ss_tls_values, ic, 0x33);

    nev = 0;
    cur_slots = thread_b;
    ss_realmod_thread_notify(2);
    CHECK(thread_b[0] == 0);
    check_block(thread_b, ia, 0x11);
    check_block(thread_b, ib, 0x22);
    check_block(thread_b, ic, 0x33);
    CHECK(nev == 6);

    nev = 0;
    ss_realmod_thread_notify(3);
    CHECK(nev == 6);
}

int main(int argc, char **argv)
{
    const char *suite = argc > 1 ? argv[1] : "";

    if (strcmp(suite, "index") == 0) suite_index();
    else {
        fprintf(stderr, "unknown suite `%s`\n", suite);
        return 2;
    }
    return 0;
}
"#;

/// Issue #2774 (review): the allocator keeps index 0 for the .exe's implicit slot, so a DLL with a TLS directory never gets it (see C_REALMOD_TLS_INDEX_HARNESS).
#[test]
fn real_module_tls_index_zero_is_kept_for_the_exe_slot() {
    run_linked_c_harness_full(
        "realmod_tls_index_zero",
        C_REALMOD_TLS_INDEX_HARNESS,
        &["ss_realmod.c", "ss_imports.c"],
        "-O0",
        &[],
        &["-Wl,--unresolved-symbols=ignore-all"],
        &["index"],
    );
}

/// PIN-04 (Issue #2515): an exit request is not isolated. The harness links the runtime's own ss_env.c (its ss_stop and ss_stop_process_end, no copy here) and
/// ss_realmod.c. A stop of a plugin call is isolated as before (the first line); the exit request of the plugin (ExitProcess, through ss_stop_process_end) aborts the
/// run: the call does not return, and the process ends with the stop line that names the call.
const C_PLUGIN_PROCESS_END_HARNESS: &str = r#"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_sse.h"
#include "ss_x87.h"
#include "ss_dispatch.h"
#include "ss_callback.h"
#include "ss_env.h"
#include "ss_realmod.h"

#define PLUGIN_STOP 0xC0u
#define PLUGIN_EXIT_PROCESS 0xF0u
#define PLUGIN_OK 0x2000u

uint64_t R[16];
ss_xmm X[16];
_Thread_local ss_f80 ss_x87_r[8];
_Thread_local ss_x87_state ss_x87 = { 0x037F, 0x0000, 0xFFFF };
const ss_fn_entry ss_dispatch_table[] = { { 0, 0 } };
const uint64_t ss_dispatch_count = 0;

unsigned ss_callback_depth(void) { return 0; }
void ss_callback_depth_set(unsigned d) { (void)d; }

uint64_t ss_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9)
{
    (void)rcx; (void)rdx; (void)r8; (void)r9;
    if (va == PLUGIN_STOP) ss_stop("CreateFruityInstance", "the plugin stops");
    if (va == PLUGIN_EXIT_PROCESS) ss_stop_process_end("ExitProcess", "the program asked to end the process (exit code 3); stopped here, not exited");
    return PLUGIN_OK;
}

int main(void)
{
    int faulted = -1;
    uint64_t r;

    r = ss_plugin_call("FLEngine_x64.dll", PLUGIN_STOP, 0x1000, 1, 0, 0, &faulted);
    if (!(r == 0 && faulted == 1)) {
        fprintf(stderr, "FAIL a stop in the plugin is isolated: r = %llu, faulted = %d\n", (unsigned long long)r, faulted);
        return 1;
    }
    ss_plugin_call("FLEngine_x64.dll", PLUGIN_EXIT_PROCESS, 0x1000, 1, 0, 0, &faulted);
    fprintf(stderr, "FAIL the exit request returned (faulted = %d): it must end the process\n", faulted);
    return 1;
}
"#;

/// Issue #2515: a harness whose run ends by an abort (the process ends at the stop) is not a failure of the helper; the test checks the status and the stop line.
#[test]
fn plugin_exit_request_aborts_the_run_and_a_stop_of_a_plugin_is_still_isolated() {
    let run = run_linked_c_harness_output(
        "plugin_process_end",
        C_PLUGIN_PROCESS_END_HARNESS,
        &["ss_env.c", "ss_realmod.c"],
        "-O0",
        &[],
        &["-Wl,--unresolved-symbols=ignore-all"],
        &[],
    );
    let stderr = String::from_utf8_lossy(&run.stderr);

    assert!(
        !run.status.success(),
        "the exit request of a plugin must end the process, but the run ended with {:?}:\n{stderr}",
        run.status
    );
    assert!(!stderr.contains("FAIL"), "the exit request returned:\n{stderr}");
    assert!(
        stderr
            .contains("fle: ExitProcess: the program asked to end the process (exit code 3); stopped here, not exited"),
        "the stop line of the exit request is missing:\n{stderr}"
    );
    assert_eq!(
        stderr.matches("plugin fault isolated").count(),
        1,
        "only the stop of the plugin is isolated, the exit request is not:\n{stderr}"
    );
}

/// Issue #2240: the walls of ss_wall_wrp1.c that the Fruity Wrapper's direct calls reach (AddVectoredExceptionHandler, the imagehlp PE walls, EnumFontsW, the printing,
/// app bar, tray and winspool walls). The guest memory is host memory here; a PE image is built in a buffer (NT headers at 0x80, one section .rsrc at 0x2000 with its
/// bytes at file offset 0x300), and the stack arguments (fifth and later) are read from a fake stack (R[4]).
const C_WRP1_DIRECT_HARNESS: &str = r#"
#include <setjmp.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_imports.h"
#include "ss_vfs.h"
#include "ss_gdi.h"
#include "ss_wall_wrp1.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

uint64_t R[16];
static uint32_t g_last_error;
static uint64_t g_stack[16];
static uint64_t g_cb_proc, g_cb_calls, g_cb_ret, g_cb_param;
static uint8_t g_arena[0x1000];
static jmp_buf stop_jmp;
static int stop_armed, stops;

void ss_stop(const char *api, const char *why)
{
    if (stop_armed) {
        stops++;
        longjmp(stop_jmp, 1);
    }
    fprintf(stderr, "UNEXPECTED ss_stop(%s): %s\n", api ? api : "", why ? why : "");
    abort();
}

/* The callback of the EnumFontsW test: it checks the LOGFONTW and the TEXTMETRICW that the wall writes (the face Segoe UI, weight 400) and returns g_cb_ret. */
uint64_t ss_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9)
{
    static const char face[] = "Segoe UI";
    unsigned i;

    CHECK(va == g_cb_proc && r8 == SS_GDI_TRUETYPE_FONTTYPE);
    g_cb_calls++;
    g_cb_param = r9;
    CHECK(ss_ld(rcx + SS_GDI_LF_WEIGHT, 4) == 400u && ss_ld(rdx + 28u, 4) == 400u);
    for (i = 0; i < sizeof face; i++) CHECK(ss_ld(rcx + SS_GDI_LF_FACENAME + 2u * i, 2) == (uint64_t)(uint8_t)face[i]);
    return g_cb_ret;
}

void ss_set_last_error(uint32_t code)
{
    g_last_error = code;
}

void ss_vfs_add_close_hook(int (*hook)(uint64_t h))
{
    (void)hook;
}

uint16_t *ss_w_read_alloc(const char *api, uint64_t guest, size_t maxlen, size_t *len)
{
    (void)api;
    (void)guest;
    (void)maxlen;
    (void)len;
    abort();
}

static void put(uint8_t *img, size_t off, uint64_t v, unsigned n)
{
    for (unsigned i = 0; i < n; i++) img[off + i] = (uint8_t)(v >> (8 * i));
}

static void test_handlers_and_printing(void)
{
    uint64_t hp = 0xDEADu, handle1, handle2;

    R[1] = 1u;
    R[2] = 0u;
    ss_imp_AddVectoredExceptionHandler();
    CHECK(R[0] == 0u && g_last_error == 87u);
    R[1] = 1u;
    R[2] = 0x401000u;
    ss_imp_AddVectoredExceptionHandler();
    handle1 = R[0];
    R[1] = 0u;
    R[2] = 0x402000u;
    ss_imp_AddVectoredExceptionHandler();
    handle2 = R[0];
    CHECK(handle1 != 0u && handle2 != 0u && handle1 != handle2);
    for (unsigned n = 2u; n < 64u; n++) {
        R[1] = 1u;
        R[2] = 0x401000u;
        ss_imp_AddVectoredExceptionHandler();
        CHECK(R[0] != 0u);
    }
    ss_imp_AddVectoredExceptionHandler();
    CHECK(R[0] == 0u && g_last_error == 8u);

    /* RemoveVectoredExceptionHandler: an issued handle clears its slot (nonzero); the same handle again fails (87); the cleared slot is taken again by the next add */
    R[1] = handle1;
    ss_imp_RemoveVectoredExceptionHandler();
    CHECK(R[0] == 1u);
    R[1] = handle1;
    ss_imp_RemoveVectoredExceptionHandler();
    CHECK(R[0] == 0u && g_last_error == 87u);
    R[1] = 1u;
    R[2] = 0x401000u;
    ss_imp_AddVectoredExceptionHandler();
    CHECK(R[0] == handle1);
    ss_imp_AddVectoredExceptionHandler();
    CHECK(R[0] == 0u && g_last_error == 8u);

    /* a value that no call issued (not on the handle grid, 0, or past the last slot made) stops by name */
    stop_armed = 1;
    stops = 0;
    R[1] = handle1 + 8u;
    if (setjmp(stop_jmp) == 0) ss_imp_RemoveVectoredExceptionHandler();
    CHECK(stops == 1);
    R[1] = 0u;
    if (setjmp(stop_jmp) == 0) ss_imp_RemoveVectoredExceptionHandler();
    CHECK(stops == 2);
    R[1] = handle1 + 16u * 64u;
    if (setjmp(stop_jmp) == 0) ss_imp_RemoveVectoredExceptionHandler();
    CHECK(stops == 3);
    stop_armed = 0;

    ss_imp_StartDocW();
    CHECK((int32_t)(uint32_t)R[0] == -1 && g_last_error == 50u);
    ss_imp_EndDoc();
    CHECK((int32_t)(uint32_t)R[0] == -1);
    ss_imp_StartPage();
    CHECK((int32_t)(uint32_t)R[0] == -1);
    ss_imp_EndPage();
    CHECK((int32_t)(uint32_t)R[0] == -1);
    ss_imp_SetAbortProc();
    CHECK((int32_t)(uint32_t)R[0] == -1);

    ss_imp_SHAppBarMessage();
    CHECK(R[0] == 0u);
    ss_imp_Shell_NotifyIconW();
    CHECK(R[0] == 0u && g_last_error == 50u);
    ss_imp_TranslateMDISysAccel();
    CHECK(R[0] == 0u);

    R[1] = 0x1234u;
    ss_imp_ClosePrinter();
    CHECK(R[0] == 0u && g_last_error == 6u);
    R[1] = 0u;
    R[2] = (uint64_t)(uintptr_t)&hp;
    ss_imp_OpenPrinterW();
    CHECK(R[0] == 0u && g_last_error == 1801u && hp == 0u);
    ss_imp_DocumentPropertiesW();
    CHECK((int32_t)(uint32_t)R[0] == -1);
}

static void test_enum_fonts(void)
{
    static const uint16_t segoe_lower[] = { 's', 'e', 'g', 'o', 'e', ' ', 'u', 'i', 0 };
    static const uint16_t arial[] = { 'A', 'r', 'i', 'a', 'l', 0 };
    uint64_t sp = (uint64_t)(uintptr_t)(g_arena + 0x800u);

    R[4] = sp;
    g_cb_proc = 0x403000u;
    R[1] = 0x1234u;
    R[2] = 0u;
    R[8] = 0u;
    R[9] = 0x55u;
    g_last_error = 0u;
    ss_imp_EnumFontsW();
    CHECK(R[0] == 0u && g_last_error == 87u && g_cb_calls == 0u);

    R[8] = g_cb_proc;
    g_cb_ret = 1u;
    ss_imp_EnumFontsW();
    CHECK(R[0] == 1u && g_cb_calls == 1u && g_cb_param == 0x55u && R[4] == sp);

    g_cb_ret = 0u;
    ss_imp_EnumFontsW();
    CHECK(R[0] == 0u && g_cb_calls == 2u && R[4] == sp);

    g_cb_ret = 7u;
    R[2] = (uint64_t)(uintptr_t)segoe_lower;
    ss_imp_EnumFontsW();
    CHECK(R[0] == 7u && g_cb_calls == 3u && R[4] == sp);

    R[2] = (uint64_t)(uintptr_t)arial;
    ss_imp_EnumFontsW();
    CHECK(R[0] == 1u && g_cb_calls == 3u && R[4] == sp);
}

static void test_enum_and_default_printer(void)
{
    uint32_t needed = 7u, returned = 7u, cch = 5u;

    memset(g_stack, 0, sizeof g_stack);
    g_stack[6] = (uint64_t)(uintptr_t)&needed;
    g_stack[7] = (uint64_t)(uintptr_t)&returned;
    R[4] = (uint64_t)(uintptr_t)g_stack;
    R[8] = 4u;
    ss_imp_EnumPrintersW();
    CHECK(R[0] == 1u && needed == 0u && returned == 0u);
    R[8] = 3u;
    ss_imp_EnumPrintersW();
    CHECK(R[0] == 0u && g_last_error == 124u);

    R[2] = 0u;
    ss_imp_GetDefaultPrinterW();
    CHECK(R[0] == 0u && g_last_error == 87u);
    R[2] = (uint64_t)(uintptr_t)&cch;
    ss_imp_GetDefaultPrinterW();
    CHECK(R[0] == 0u && g_last_error == 2u && cch == 0u);
}

static void test_pe_directories(void)
{
    static uint8_t img[0x400];
    uint64_t base = (uint64_t)(uintptr_t)img, sz = 0, sec = 0;

    memset(img, 0, sizeof img);
    R[1] = base;
    R[2] = 1u;
    R[8] = 2u;
    R[9] = (uint64_t)(uintptr_t)&sz;
    ss_imp_ImageDirectoryEntryToData();
    CHECK(R[0] == 0u && sz == 0u);

    img[0] = 'M';
    img[1] = 'Z';
    put(img, 0x3Cu, 0x80u, 4u);
    put(img, 0x80u, 0x00004550u, 4u);
    put(img, 0x86u, 1u, 2u);
    put(img, 0x94u, 0xF0u, 2u);
    put(img, 0x98u, 0x20Bu, 2u);
    put(img, 0x98u + 60u, 0x200u, 4u);
    put(img, 0x98u + 108u, 16u, 4u);
    put(img, 0x108u + 2u * 8u, 0x2000u, 4u);
    put(img, 0x108u + 2u * 8u + 4u, 0x80u, 4u);
    put(img, 0x188u + 8u, 0x100u, 4u);
    put(img, 0x188u + 12u, 0x2000u, 4u);
    put(img, 0x188u + 16u, 0x200u, 4u);
    put(img, 0x188u + 20u, 0x300u, 4u);

    R[1] = base;
    R[2] = 1u;
    R[8] = 2u;
    R[9] = (uint64_t)(uintptr_t)&sz;
    ss_imp_ImageDirectoryEntryToData();
    CHECK(R[0] == base + 0x2000u && sz == 0x80u);

    R[2] = 0u;
    ss_imp_ImageDirectoryEntryToData();
    CHECK(R[0] == base + 0x300u && sz == 0x80u);

    R[8] = 15u;
    sz = 9u;
    ss_imp_ImageDirectoryEntryToData();
    CHECK(R[0] == 0u && sz == 0u);

    R[1] = base + 0x80u;
    R[2] = base;
    R[8] = 0x2010u;
    R[9] = (uint64_t)(uintptr_t)&sec;
    ss_imp_ImageRvaToVa();
    CHECK(R[0] == base + 0x310u && sec == base + 0x188u);

    R[8] = 0x100u;
    R[9] = (uint64_t)(uintptr_t)&sec;
    ss_imp_ImageRvaToVa();
    CHECK(R[0] == base + 0x100u && sec == 0u);

    R[8] = 0x5000u;
    ss_imp_ImageRvaToVa();
    CHECK(R[0] == 0u);

    memset(img, 0, sizeof img);
    R[1] = base;
    R[2] = 1u;
    R[8] = 2u;
    R[9] = (uint64_t)(uintptr_t)&sz;
    ss_imp_ImageDirectoryEntryToData();
    CHECK(R[0] == 0u && sz == 0u);
}

int main(void)
{
    test_handlers_and_printing();
    test_enum_fonts();
    test_enum_and_default_printer();
    test_pe_directories();
    printf("ok\n");
    return 0;
}
"#;

#[test]
fn wrp1_direct_walls_answer_as_the_pages_and_the_pe_helpers_read_the_image() {
    run_linked_c_harness("wrp1_direct", C_WRP1_DIRECT_HARNESS, &["ss_wall_wrp1.c"], "-O2");
}

/// Issue #2240: user32!FindWindowExW, user32!GetDlgItem and user32!DefFrameProcW (ss_win.c), and user32!FindWindowW, which FindWindowExW
/// shares with (the window table of ss_win.c; the classes of ss_class.c). The guest memory is host memory here; the fifth argument of
/// DefFrameProcW is read from the fake stack (R[4] + 0x28).
const C_WRP1_WINDOW_HARNESS: &str = r#"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_callback.h"
#include "ss_dispatch.h"
#include "ss_modules.h"
#include "ss_class.h"
#include "ss_thread.h"
#include "ss_win.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

uint64_t R[16];
static _Alignas(16) uint64_t gstack[512];
static uint32_t g_last_error;

void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "UNEXPECTED ss_stop(%s): %s\n", api ? api : "", why ? why : "");
    abort();
}

void ss_warn(const char *api, uint64_t value)
{
    (void)api;
    (void)value;
}

void ss_set_last_error(uint32_t code)
{
    g_last_error = code;
}

unsigned ss_callback_depth(void)
{
    return 0;
}

const uint64_t ss_dispatch_count = 0;
const ss_fn_entry ss_dispatch_table[1] = { { 0 } };

/* The guest's window procedure: WM_NCCREATE answers TRUE, the others 0 (rdx is the message). */
uint64_t ss_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9)
{
    (void)va;
    (void)rcx;
    (void)r8;
    (void)r9;
    return rdx == 0x0081u ? 1u : 0u;
}

/* ss_class.c needs the ASCII case folding and the comparison of ss_env.c (copied, as in the window menu harness above). */
uint16_t ss_w_fold(uint16_t c)
{
    return (c >= 'A' && c <= 'Z') ? (uint16_t)(c + ('a' - 'A')) : c;
}

int ss_w_icmp(const uint16_t *a, size_t an, const uint16_t *b, size_t bn)
{
    size_t i, n = an < bn ? an : bn;

    for (i = 0; i < n; i++) {
        uint16_t x = ss_w_fold(a[i]), y = ss_w_fold(b[i]);

        if (x != y) return x < y ? -1 : 1;
    }
    return an < bn ? -1 : (an > bn ? 1 : 0);
}

static uint64_t ptr(const void *p)
{
    return (uint64_t)(uintptr_t)p;
}

/* RegisterClassW of the class `name` (the module SS_EXE_HANDLE, the wndproc 0x405000): returns the atom. */
static uint64_t register_class(const uint16_t *name)
{
    uint8_t wc[SS_CLASS_WNDCLASSW_SIZE];
    uint32_t style = 0x0003u;
    uint64_t proc = 0x405000u, hinst = SS_EXE_HANDLE, nameptr = ptr(name);

    memset(wc, 0, sizeof wc);
    memcpy(wc + 0, &style, 4);
    memcpy(wc + 8, &proc, 8);
    memcpy(wc + 24, &hinst, 8);
    memcpy(wc + 64, &nameptr, 8);
    R[1] = ptr(wc);
    ss_imp_RegisterClassW();
    CHECK(R[0] != 0u);
    return R[0];
}

/* user32!CreateWindowExW: dwExStyle 0, the class `cls` (a name or an atom), the window name `name` (0: none), the parent `parent` (0: none), the
 * identifier `id` (hMenu: the GWLP_ID of a child window), dwStyle `style`. The arguments from the fifth on are on the guest stack at sp + 0x28 + 8 * (n - 5). */
static uint64_t create_window(uint64_t cls, const uint16_t *name, uint64_t parent, uint64_t id, uint32_t style)
{
    uint64_t sp = ptr(&gstack[256]);
    uint64_t *a = (uint64_t *)(uintptr_t)sp;

    memset(gstack, 0, sizeof gstack);
    a[9] = parent;
    a[10] = id;
    a[11] = SS_EXE_HANDLE;
    R[1] = 0;
    R[2] = cls;
    R[4] = sp;
    R[8] = ptr(name);
    R[9] = style;
    ss_imp_CreateWindowExW();
    CHECK(R[0] != 0u);
    return R[0];
}

static uint64_t find_window_ex(uint64_t parent, uint64_t after, uint64_t cls, uint64_t name)
{
    R[1] = parent;
    R[2] = after;
    R[8] = cls;
    R[9] = name;
    ss_imp_FindWindowExW();
    return R[0];
}

/* The matches of FindWindowExW in turn, from `parent` with the class `cls` and the name `name` (0: any): the handles in `out`, their count. */
static uint32_t collect(uint64_t parent, uint64_t cls, uint64_t name, uint64_t *out, uint32_t cap)
{
    uint32_t n = 0;
    uint64_t after = 0, h;

    for (;;) {
        h = find_window_ex(parent, after, cls, name);
        if (h == 0u) return n;
        CHECK(n < cap);
        out[n++] = h;
        after = h;
    }
}

static int has(const uint64_t *v, uint32_t n, uint64_t x)
{
    uint32_t i;

    for (i = 0; i < n; i++) {
        if (v[i] == x) return 1;
    }
    return 0;
}

/* FindWindowExW: the top-level windows (hWndParent NULL) and the children of a window, in turn; a class or a name that matches; a hWndChildAfter
 * that is not a child of hWndParent; a hWndParent that is not a window of the table (ERROR_INVALID_WINDOW_HANDLE). FindWindowW searches the
 * top-level windows only. */
static void suite_findexw(void)
{
    static const uint16_t cls_frame[] = { 'S', 'S', 'F', 'X', '1', 0 };
    static const uint16_t cls_edit[] = { 'S', 'S', 'F', 'X', '2', 0 };
    static const uint16_t name_field[] = { 'F', 'i', 'e', 'l', 'd', 0 };
    static const uint16_t name_target[] = { 'T', 'a', 'r', 'g', 'e', 't', 0 };
    static const uint16_t name_missing[] = { 'M', 'i', 's', 's', 0 };
    uint64_t atom_edit, t1, t2, t3, p, c1, c2, c3, g, out[8];
    uint32_t n;

    register_class(cls_frame);
    atom_edit = register_class(cls_edit);
    t1 = create_window(ptr(cls_frame), NULL, 0, 0, SS_WS_POPUP);
    t2 = create_window(ptr(cls_frame), name_target, 0, 0, SS_WS_POPUP);
    p = create_window(ptr(cls_frame), NULL, 0, 0, SS_WS_POPUP);
    t3 = create_window(ptr(cls_edit), NULL, 0, 0, SS_WS_POPUP);

    n = collect(0, ptr(cls_frame), 0, out, 8);
    CHECK(n == 3 && has(out, n, t1) && has(out, n, t2) && has(out, n, p));
    n = collect(0, atom_edit, 0, out, 8);
    CHECK(n == 1 && out[0] == t3);
    CHECK(find_window_ex(0, 0, ptr(cls_edit), 0) == t3);
    CHECK(find_window_ex(0, 0, atom_edit, 0) == t3);
    CHECK(find_window_ex(0, t3, atom_edit, 0) == 0u);
    CHECK(find_window_ex(0, 0, ptr(cls_frame), ptr(name_target)) == t2);
    CHECK(find_window_ex(0, 0, ptr(cls_frame), ptr(name_missing)) == 0u);
    CHECK(find_window_ex(0, 0, ptr(cls_edit), ptr(name_target)) == 0u);
    CHECK(find_window_ex(0, 0, 0, ptr(name_target)) == t2);

    c1 = create_window(ptr(cls_edit), NULL, p, 101, SS_WS_CHILD);
    c2 = create_window(ptr(cls_frame), NULL, p, 102, SS_WS_CHILD);
    c3 = create_window(ptr(cls_edit), name_field, p, 103, SS_WS_CHILD);
    g = create_window(ptr(cls_edit), NULL, c1, 555, SS_WS_CHILD);

    n = collect(p, 0, 0, out, 8);
    CHECK(n == 3 && has(out, n, c1) && has(out, n, c2) && has(out, n, c3) && !has(out, n, g));
    n = collect(p, ptr(cls_edit), 0, out, 8);
    CHECK(n == 2 && has(out, n, c1) && has(out, n, c3));
    n = collect(p, atom_edit, 0, out, 8);
    CHECK(n == 2 && has(out, n, c1) && has(out, n, c3));
    n = collect(p, ptr(cls_frame), 0, out, 8);
    CHECK(n == 1 && out[0] == c2);
    CHECK(find_window_ex(p, 0, ptr(cls_edit), ptr(name_field)) == c3);
    CHECK(find_window_ex(p, 0, 0, ptr(name_missing)) == 0u);
    CHECK(find_window_ex(p, 0, ptr(cls_frame), ptr(name_field)) == 0u);
    CHECK(find_window_ex(p, t1, 0, 0) == 0u);
    CHECK(find_window_ex(p, g, 0, 0) == 0u);
    CHECK(find_window_ex(p, 0x1234u, 0, 0) == 0u);

    g_last_error = 0u;
    CHECK(find_window_ex(0x1234u, 0, 0, 0) == 0u && g_last_error == SS_ERROR_INVALID_WINDOW_HANDLE_W);

    R[1] = ptr(cls_edit);
    R[2] = ptr(name_field);
    ss_imp_FindWindowW();
    CHECK(R[0] == 0u);
    R[1] = ptr(cls_frame);
    R[2] = ptr(name_target);
    ss_imp_FindWindowW();
    CHECK(R[0] == t2);
}

static uint64_t get_dlg_item(uint64_t dlg, uint64_t id)
{
    R[1] = dlg;
    R[2] = id;
    ss_imp_GetDlgItem();
    return R[0];
}

/* GetDlgItem: the direct child of hDlg with the identifier (GWLP_ID); NULL for no such child (a grandchild is not searched) and, for a hDlg that is not a window
 * of the table, NULL and ERROR_INVALID_WINDOW_HANDLE. */
static void suite_getdlgitem(void)
{
    static const uint16_t cls_dlg[] = { 'S', 'S', 'D', 'L', 'G', 0 };
    static const uint16_t cls_ctl[] = { 'S', 'S', 'C', 'T', 'L', 0 };
    uint64_t d, c1, c2, g, t;

    register_class(cls_dlg);
    register_class(cls_ctl);
    d = create_window(ptr(cls_dlg), NULL, 0, 0, SS_WS_POPUP);
    c1 = create_window(ptr(cls_ctl), NULL, d, 101, SS_WS_CHILD);
    c2 = create_window(ptr(cls_ctl), NULL, d, 102, SS_WS_CHILD);
    g = create_window(ptr(cls_ctl), NULL, c1, 555, SS_WS_CHILD);
    t = create_window(ptr(cls_dlg), NULL, 0, 0, SS_WS_POPUP);

    CHECK(get_dlg_item(d, 101) == c1);
    CHECK(get_dlg_item(d, 102) == c2);
    CHECK(get_dlg_item(c1, 555) == g);
    CHECK(get_dlg_item(d, 555) == 0u);
    CHECK(get_dlg_item(d, 999) == 0u);
    CHECK(get_dlg_item(t, 101) == 0u);
    g_last_error = 0u;
    CHECK(get_dlg_item(0x1234u, 101) == 0u && g_last_error == SS_ERROR_INVALID_WINDOW_HANDLE_W);
}

static uint64_t def_frame(uint64_t frame, uint32_t msg, uint64_t wp, uint64_t lp)
{
    uint64_t sp = ptr(&gstack[256]);

    ((uint64_t *)(uintptr_t)sp)[5] = lp;
    R[1] = frame;
    R[2] = 0;
    R[4] = sp;
    R[8] = msg;
    R[9] = wp;
    ss_imp_DefFrameProcW();
    return R[0];
}

/* DefFrameProcW forwards the message, wParam and the fifth argument (lParam) to DefWindowProcW: WM_SETICON keeps the big and the small icon
 * in two slots, so a second call returns the lParam of the first one. */
static void suite_defframeproc(void)
{
    static const uint16_t cls_frame[] = { 'S', 'S', 'F', 'R', 'M', 0 };
    uint64_t f;

    register_class(cls_frame);
    f = create_window(ptr(cls_frame), NULL, 0, 0, SS_WS_POPUP);

    CHECK(def_frame(f, SS_WM_SETICON, SS_ICON_BIG, 0x1111u) == 0u);
    CHECK(def_frame(f, SS_WM_SETICON, SS_ICON_BIG, 0x2222u) == 0x1111u);
    CHECK(def_frame(f, SS_WM_SETICON, SS_ICON_SMALL, 0x3333u) == 0u);
    CHECK(def_frame(f, SS_WM_SETICON, SS_ICON_BIG, 0x4444u) == 0x2222u);
    CHECK(def_frame(f, SS_WM_SETICON, SS_ICON_SMALL, 0u) == 0x3333u);
    CHECK(def_frame(f, SS_WM_NCCREATE, 0u, 0u) == 1u);
}

/* The scheduler (ss_thread.c) is not linked here: g_cur_thread is the running thread, ss_thread_post records the posted messages. */
static unsigned g_cur_thread;
static int g_post_ok = 1;
static int g_posts;
static unsigned g_post_idx;
static uint64_t g_post_hwnd;
static uint32_t g_post_msg;

unsigned ss_thread_current(void)
{
    return g_cur_thread;
}

ss_tqueue *ss_thread_queue(unsigned idx, int create)
{
    (void)idx;
    (void)create;
    return NULL;
}

int ss_thread_post(unsigned idx, uint64_t hwnd, uint32_t msg, uint64_t wp, uint64_t lp)
{
    (void)wp;
    (void)lp;
    g_posts++;
    g_post_idx = idx;
    g_post_hwnd = hwnd;
    g_post_msg = msg;
    return g_post_ok;
}

/* user32!SendNotifyMessageW (Issue #2488). A window of the running thread: the procedure runs and the answer is the BOOL 1 (WM_CLOSE makes the guest stub answer 0,
 * so an LRESULT would be 0). A window of another thread: the message is posted to its owner (ss_thread_post), the call returns 1 without the procedure, and a full queue is
 * 0 and ERROR_NOT_ENOUGH_QUOTA (1816). An invalid or NULL hWnd: 0 and ERROR_INVALID_WINDOW_HANDLE (1400). */
static void suite_sendnotifyw(void)
{
    static const uint16_t cls_send[] = { 'S', 'S', 'N', 'N', 'W', 0 };
    uint64_t w;

    register_class(cls_send);
    g_cur_thread = 1u;
    w = create_window(ptr(cls_send), NULL, 0, 0, SS_WS_POPUP);
    R[1] = w;
    R[2] = 0x0010u;
    R[8] = 0u;
    R[9] = 0u;
    ss_imp_SendNotifyMessageW();
    CHECK(R[0] == 1u && g_posts == 0);

    g_cur_thread = 2u;
    R[1] = w;
    R[2] = 0x0111u;
    R[8] = 0x22u;
    R[9] = 0x33u;
    ss_imp_SendNotifyMessageW();
    CHECK(R[0] == 1u && g_posts == 1 && g_post_idx == 1u && g_post_hwnd == w && g_post_msg == 0x0111u);

    g_post_ok = 0;
    g_last_error = 0u;
    ss_imp_SendNotifyMessageW();
    CHECK(R[0] == 0u && g_last_error == SS_ERROR_NOT_ENOUGH_QUOTA);
    g_post_ok = 1;

    g_last_error = 0u;
    R[1] = 0x1234u;
    ss_imp_SendNotifyMessageW();
    CHECK(R[0] == 0u && g_last_error == SS_ERROR_INVALID_WINDOW_HANDLE);
    g_last_error = 0u;
    R[1] = 0u;
    ss_imp_SendNotifyMessageW();
    CHECK(R[0] == 0u && g_last_error == SS_ERROR_INVALID_WINDOW_HANDLE);
    CHECK(g_posts == 2);
}

/* CreateWindowExW with the class `cls` as given (the stack and hInstance of create_window, no check of the result): the return value. */
static uint64_t create_window_any(uint64_t cls)
{
    uint64_t sp = ptr(&gstack[256]);
    uint64_t *a = (uint64_t *)(uintptr_t)sp;

    memset(gstack, 0, sizeof gstack);
    a[11] = SS_EXE_HANDLE;
    R[1] = 0;
    R[2] = cls;
    R[4] = sp;
    R[8] = 0;
    R[9] = SS_WS_POPUP;
    ss_imp_CreateWindowExW();
    return R[0];
}

/* CreateWindowExW with lpClassName an atom (Learn CreateWindowExW: a class atom of RegisterClass or RegisterClassEx; the high-order word is 0): the atom
 * of a class of this hInstance makes the window, and FindWindowExW finds the windows of that class by the same atom. An atom that no class of this
 * hInstance has (0xC0FF is above the atoms issued in this run) fails with NULL, without a stop and without the last error; so does the atom of a
 * class that UnregisterClassW removed. */
static void suite_createwindow_atom(void)
{
    static const uint16_t cls_atom[] = { 'S', 'S', 'A', 'T', 'M', 0 };
    static const uint16_t cls_gone[] = { 'S', 'S', 'G', 'O', 'N', 'E', 0 };
    uint64_t atom, gone, w1, w2, out[8];
    uint32_t n;

    atom = register_class(cls_atom);
    w1 = create_window(atom, NULL, 0, 0, SS_WS_POPUP);
    w2 = create_window(atom, NULL, 0, 0, SS_WS_POPUP);
    n = collect(0, atom, 0, out, 8);
    CHECK(n == 2 && has(out, n, w1) && has(out, n, w2));
    CHECK(find_window_ex(0, 0, atom, 0) == w2);
    CHECK(find_window_ex(0, w2, atom, 0) == w1);

    CHECK(ss_class_count() <= 0xFFu);
    g_last_error = 0u;
    CHECK(create_window_any(0xC0FFu) == 0u && g_last_error == 0u);

    gone = register_class(cls_gone);
    R[1] = gone;
    R[2] = SS_EXE_HANDLE;
    ss_imp_UnregisterClassW();
    CHECK(R[0] == 1u);
    CHECK(create_window_any(gone) == 0u);

    CHECK(collect(0, atom, 0, out, 8) == 2);
}

int main(void)
{
    suite_findexw();
    suite_createwindow_atom();
    suite_getdlgitem();
    suite_defframeproc();
    suite_sendnotifyw();
    printf("ok\n");
    return 0;
}
"#;

fn run_win_linked_c_harness(tag: &str, harness: &str) {
    let runtime_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
    let pid = std::process::id();
    let base = env::temp_dir().join(format!("ss_{tag}_{pid}"));
    let c_path = base.with_extension("c");
    let bin_path = base.with_extension("bin");
    let _cleanup = TempFiles(vec![c_path.clone(), bin_path.clone()]);

    fs::write(&c_path, harness).expect("write C harness");

    let compile = Command::new("cc")
        .args([
            "-std=gnu11",
            "-O2",
            "-Wall",
            "-Wextra",
            "-Werror",
            // ss_win.c compares an int with a size_t at two lines (356, 8083); the product build does not pass -Wextra.
            "-Wno-sign-compare",
        ])
        .arg(format!("-I{}", runtime_dir.display()))
        .arg(&c_path)
        .arg(runtime_dir.join("ss_win.c"))
        .arg(runtime_dir.join("ss_class.c"))
        .arg("-lm")
        .arg("-o")
        .arg(&bin_path)
        .output()
        .expect("invoke cc to compile the C harness");

    assert!(
        compile.status.success(),
        "cc failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        compile.status,
        String::from_utf8_lossy(&compile.stdout),
        String::from_utf8_lossy(&compile.stderr),
    );

    let run = Command::new(&bin_path).output().expect("run compiled C harness");

    assert!(
        run.status.success(),
        "C harness `{tag}` failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        run.status,
        String::from_utf8_lossy(&run.stdout),
        String::from_utf8_lossy(&run.stderr),
    );
}

#[test]
fn wrp1_window_walls_search_the_child_windows_and_forward_the_frame_lparam() {
    run_win_linked_c_harness("wrp1_window", C_WRP1_WINDOW_HARNESS);
}

/// Issue #2435: the user32 scroll bar walls of ss_win.c on a window of the table (the state of ShowScrollBar). SetScrollRange keeps nPage: with the range 0..5 the page 10
/// is larger than the span, and the page of SetScrollInfo's state stays 10 (sb_set alone would clip it to 6). The position goes to nMinPos then. SetScrollPos answers the previous
/// position, EnableScrollBar nonzero only when an arrow changed (wArrows 0 is ESB_ENABLE_BOTH, 3 is ESB_DISABLE_BOTH).
const C_WRP1_SCROLL_HARNESS: &str = r#"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_callback.h"
#include "ss_dispatch.h"
#include "ss_modules.h"
#include "ss_class.h"
#include "ss_win.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

#define SIF_RANGE_T 0x1u
#define SIF_PAGE_T 0x2u
#define SIF_POS_T 0x4u
#define SB_HORZ_T 0u
#define SB_VERT_T 1u
#define SB_BOTH_T 3u

uint64_t R[16];
static _Alignas(16) uint64_t gstack[512];
static uint32_t g_last_error;

void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "UNEXPECTED ss_stop(%s): %s\n", api ? api : "", why ? why : "");
    abort();
}

void ss_warn(const char *api, uint64_t value)
{
    (void)api;
    (void)value;
}

void ss_set_last_error(uint32_t code)
{
    g_last_error = code;
}

unsigned ss_callback_depth(void)
{
    return 0;
}

const uint64_t ss_dispatch_count = 0;
const ss_fn_entry ss_dispatch_table[1] = { { 0 } };

/* The guest's window procedure: WM_NCCREATE answers TRUE, the others 0 (rdx is the message). */
uint64_t ss_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9)
{
    (void)va;
    (void)rcx;
    (void)r8;
    (void)r9;
    return rdx == 0x0081u ? 1u : 0u;
}

uint16_t ss_w_fold(uint16_t c)
{
    return (c >= 'A' && c <= 'Z') ? (uint16_t)(c + ('a' - 'A')) : c;
}

int ss_w_icmp(const uint16_t *a, size_t an, const uint16_t *b, size_t bn)
{
    size_t i, n = an < bn ? an : bn;

    for (i = 0; i < n; i++) {
        uint16_t x = ss_w_fold(a[i]), y = ss_w_fold(b[i]);

        if (x != y) return x < y ? -1 : 1;
    }
    return an < bn ? -1 : (an > bn ? 1 : 0);
}

static uint64_t ptr(const void *p)
{
    return (uint64_t)(uintptr_t)p;
}

static void register_class(const uint16_t *name)
{
    uint8_t wc[SS_CLASS_WNDCLASSW_SIZE];
    uint32_t style = 0x0003u;
    uint64_t proc = 0x405000u, hinst = SS_EXE_HANDLE, nameptr = ptr(name);

    memset(wc, 0, sizeof wc);
    memcpy(wc + 0, &style, 4);
    memcpy(wc + 8, &proc, 8);
    memcpy(wc + 24, &hinst, 8);
    memcpy(wc + 64, &nameptr, 8);
    R[1] = ptr(wc);
    ss_imp_RegisterClassW();
    CHECK(R[0] != 0u);
}

static uint64_t create_window(uint64_t cls, uint32_t style)
{
    uint64_t sp = ptr(&gstack[256]);
    uint64_t *a = (uint64_t *)(uintptr_t)sp;

    memset(gstack, 0, sizeof gstack);
    a[11] = SS_EXE_HANDLE;
    R[1] = 0;
    R[2] = cls;
    R[4] = sp;
    R[8] = 0;
    R[9] = style;
    ss_imp_CreateWindowExW();
    CHECK(R[0] != 0u);
    return R[0];
}

static int32_t get_scroll_range(uint64_t w, uint32_t bar, int32_t *mn, int32_t *mx)
{
    R[1] = w;
    R[2] = bar;
    R[8] = ptr(mn);
    R[9] = ptr(mx);
    ss_imp_GetScrollRange();
    return (int32_t)R[0];
}

static void get_scroll_info(uint64_t w, uint32_t bar, uint32_t mask, uint32_t si[7])
{
    memset(si, 0, 7u * sizeof si[0]);
    si[0] = 28u;
    si[1] = mask;
    R[1] = w;
    R[2] = bar;
    R[8] = ptr(si);
    ss_imp_GetScrollInfo();
    CHECK(R[0] == 1u);
}

static void set_scroll_info(uint64_t w, uint32_t bar, uint32_t mask, int32_t mn, int32_t mx, uint32_t page)
{
    uint32_t si[7];

    memset(si, 0, sizeof si);
    si[0] = 28u;
    si[1] = mask;
    si[2] = (uint32_t)mn;
    si[3] = (uint32_t)mx;
    si[4] = page;
    R[1] = w;
    R[2] = bar;
    R[8] = ptr(si);
    R[9] = 1;
    ss_imp_SetScrollInfo();
}

static uint32_t get_scroll_pos(uint64_t w, uint32_t bar)
{
    R[1] = w;
    R[2] = bar;
    ss_imp_GetScrollPos();
    return (uint32_t)R[0];
}

static uint32_t set_scroll_pos(uint64_t w, uint32_t bar, uint32_t pos)
{
    R[1] = w;
    R[2] = bar;
    R[8] = pos;
    R[9] = 1;
    ss_imp_SetScrollPos();
    return (uint32_t)R[0];
}

static uint32_t set_scroll_range(uint64_t w, uint32_t bar, int32_t mn, int32_t mx)
{
    R[1] = w;
    R[2] = bar;
    R[8] = (uint32_t)mn;
    R[9] = (uint32_t)mx;
    ss_imp_SetScrollRange();
    return (uint32_t)R[0];
}

static uint32_t enable_scroll_bar(uint64_t w, uint32_t flags, uint32_t arrows)
{
    R[1] = w;
    R[2] = flags;
    R[8] = arrows;
    ss_imp_EnableScrollBar();
    return (uint32_t)R[0];
}

static void suite_scroll(void)
{
    static const uint16_t cls[] = { 'S', 'S', 'S', 'C', 'R', 0 };
    uint64_t w;
    uint32_t si[7];
    int32_t mn = 9, mx = 9;

    register_class(cls);
    w = create_window(ptr(cls), SS_WS_POPUP);

    CHECK(get_scroll_range(w, SB_HORZ_T, &mn, &mx) == 1 && mn == 0 && mx == 0);
    CHECK(get_scroll_pos(w, SB_VERT_T) == 0u);

    set_scroll_info(w, SB_HORZ_T, SIF_RANGE_T | SIF_PAGE_T, 0, 100, 10);
    CHECK(set_scroll_pos(w, SB_HORZ_T, 40u) == 0u);
    CHECK(set_scroll_pos(w, SB_HORZ_T, 50u) == 40u);
    CHECK(get_scroll_pos(w, SB_HORZ_T) == 50u);

    CHECK(set_scroll_range(w, SB_HORZ_T, 0, 5) == 1u);
    CHECK(get_scroll_range(w, SB_HORZ_T, &mn, &mx) == 1 && mn == 0 && mx == 5);
    get_scroll_info(w, SB_HORZ_T, SIF_RANGE_T | SIF_PAGE_T | SIF_POS_T, si);
    CHECK(si[2] == 0u && si[3] == 5u);
    CHECK(si[4] == 10u);
    CHECK(si[5] == 0u);
    CHECK(get_scroll_pos(w, SB_HORZ_T) == 0u);

    CHECK(enable_scroll_bar(w, SB_VERT_T, 3u) == 1u);
    CHECK(enable_scroll_bar(w, SB_VERT_T, 3u) == 0u);
    CHECK(enable_scroll_bar(w, SB_HORZ_T, 0u) == 0u);
    CHECK(enable_scroll_bar(w, SB_BOTH_T, 0u) == 1u);
}

int main(void)
{
    suite_scroll();
    printf("ok\n");
    return 0;
}
"#;

#[test]
fn wrp1_scroll_bar_walls_keep_the_page_of_set_scroll_range() {
    run_win_linked_c_harness("wrp1_scroll", C_WRP1_SCROLL_HARNESS);
}

/// Issue #2240: kernel32!GetCPInfoExW and kernel32!EnumCalendarInfoW (ss_locale.c). The CPINFOEXW of GetCPInfoExW is host memory here: the
/// names (CodePageName, UTF-16 at 24) are the Windows names of the code pages of this runtime; EnumCalendarInfoW answers FALSE with
/// ERROR_NOT_SUPPORTED for the emulated locale (no calendar value is modelled), and ERROR_INVALID_PARAMETER for a NULL callback, another locale or calendar.
const C_WRP1_LOCALE_HARNESS: &str = r#"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_imports.h"
#include "ss_locale.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

#define LCID_EN_US 0x0409u
#define LCID_DE_DE 0x0407u
#define LCID_USER_DEFAULT 0x0400u
#define LCID_SYSTEM_DEFAULT 0x0800u
#define CAL_GREGORIAN 1u
#define CAL_JAPAN 3u
#define ERR_INVALID_PARAMETER 87u
#define ERR_NOT_SUPPORTED 50u

uint64_t R[16];
static uint32_t g_last_error;

void ss_set_last_error(uint32_t code)
{
    g_last_error = code;
}

uint32_t *ss_thread_slot_lcid(void)
{
    return NULL;
}

static uint32_t get32(const uint8_t *p)
{
    return (uint32_t)p[0] | (uint32_t)p[1] << 8 | (uint32_t)p[2] << 16 | (uint32_t)p[3] << 24;
}

/* CodePageName: the UTF-16 units from offset 24 are `name` (ASCII) and a NUL. */
static int name_is(const uint8_t *info, const char *name)
{
    size_t i;

    for (i = 0; name[i] != 0; i++) {
        if (info[24u + 2u * i] != (uint8_t)name[i] || info[25u + 2u * i] != 0) return 0;
    }
    return info[24u + 2u * i] == 0 && info[25u + 2u * i] == 0;
}

static uint32_t cp_info_ex(uint32_t cp, uint8_t *out)
{
    R[1] = cp;
    R[2] = 0;
    R[8] = (uint64_t)(uintptr_t)out;
    ss_imp_GetCPInfoExW();
    return (uint32_t)R[0];
}

static uint32_t enum_calendar(uint64_t proc, uint32_t lcid, uint32_t cal)
{
    R[1] = proc;
    R[2] = lcid;
    R[8] = cal;
    R[9] = 0;
    ss_imp_EnumCalendarInfoW();
    return (uint32_t)R[0];
}

static void suite_cpinfoex(void)
{
    uint8_t out[544];

    memset(out, 0, sizeof out);
    CHECK(cp_info_ex(1252, out) == 1u);
    CHECK(out[0] == 1 && out[4] == '?' && out[18] == '?' && out[19] == 0);
    CHECK(get32(out + 20) == 1252u && name_is(out, "Western European (Windows)"));

    memset(out, 0, sizeof out);
    CHECK(cp_info_ex(437, out) == 1u);
    CHECK(get32(out + 20) == 437u && name_is(out, "OEM United States"));

    memset(out, 0, sizeof out);
    CHECK(cp_info_ex(65001, out) == 1u);
    CHECK(out[0] == 4 && out[18] == '?' && get32(out + 20) == 65001u && name_is(out, "Unicode (UTF-8)"));

    memset(out, 0, sizeof out);
    CHECK(cp_info_ex(0, out) == 1u);
    CHECK(get32(out + 20) == 1252u && name_is(out, "Western European (Windows)"));

    memset(out, 0, sizeof out);
    g_last_error = 0u;
    CHECK(cp_info_ex(12345, out) == 0u && g_last_error == ERR_INVALID_PARAMETER);
    CHECK(get32(out + 20) == 0u && out[18] == 0 && name_is(out, ""));

    g_last_error = 0u;
    CHECK(cp_info_ex(1252, NULL) == 0u && g_last_error == ERR_INVALID_PARAMETER);
}

static void suite_calendar(void)
{
    static const uint64_t proc = 0x403000u;

    g_last_error = 0u;
    CHECK(enum_calendar(0, LCID_EN_US, CAL_GREGORIAN) == 0u && g_last_error == ERR_INVALID_PARAMETER);
    g_last_error = 0u;
    CHECK(enum_calendar(proc, LCID_DE_DE, CAL_GREGORIAN) == 0u && g_last_error == ERR_INVALID_PARAMETER);
    g_last_error = 0u;
    CHECK(enum_calendar(proc, LCID_EN_US, CAL_JAPAN) == 0u && g_last_error == ERR_INVALID_PARAMETER);
    g_last_error = 0u;
    CHECK(enum_calendar(proc, LCID_EN_US, CAL_GREGORIAN) == 0u && g_last_error == ERR_NOT_SUPPORTED);
    g_last_error = 0u;
    CHECK(enum_calendar(proc, LCID_USER_DEFAULT, CAL_GREGORIAN) == 0u && g_last_error == ERR_NOT_SUPPORTED);
    g_last_error = 0u;
    CHECK(enum_calendar(proc, LCID_SYSTEM_DEFAULT, CAL_GREGORIAN) == 0u && g_last_error == ERR_NOT_SUPPORTED);
}

int main(void)
{
    suite_cpinfoex();
    suite_calendar();
    printf("ok\n");
    return 0;
}
"#;

#[test]
fn wrp1_locale_walls_answer_the_code_page_names_and_the_calendar_check() {
    run_linked_c_harness("wrp1_locale", C_WRP1_LOCALE_HARNESS, &["ss_locale.c"], "-O2");
}

/// Issue #2435: comdlg32 answers through the picker of ss_filedlg.c. The folder of a drive-root selection keeps its '\' (C:\a.txt gives C:\), the names of a
/// multiple selection follow it, lpstrFile is read no further than nMaxFile, and the Save target gets its default extension in the root.
const C_COMDLG_HARNESS: &str = r#"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_callback.h"
#include "ss_modules.h"
#include "ss_vfs.h"
#include "ss_ole.h"
#include "ss_filedlg.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

#define OFN_SIZE 160u
#define OFF_FILE 48u
#define OFF_MAX_FILE 56u
#define OFF_FLAGS 96u
#define OFF_FILE_OFFSET 100u
#define OFF_FILE_EXTENSION 102u
#define OFF_DEF_EXT 104u
#define OPT_ALLOWMULTISELECT 0x200u
#define OPT_PATHMUSTEXIST 0x800u
#define ATTR_DIRECTORY 0x10u

uint64_t R[16];

void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "UNEXPECTED ss_stop(%s): %s\n", api ? api : "", why ? why : "");
    abort();
}

void ss_warn(const char *api, uint64_t value)
{
    (void)api;
    (void)value;
}

void ss_warn_once(const char *api, const char *why)
{
    (void)api;
    (void)why;
}

uint64_t ss_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9)
{
    (void)va;
    (void)rcx;
    (void)rdx;
    (void)r8;
    (void)r9;
    ss_stop("ss_call_guest", "the comdlg test has no guest callback");
    return 0;
}

void ss_imp_CoTaskMemAlloc(void)
{
    ss_stop("CoTaskMemAlloc", "the comdlg test does not allocate guest memory");
}

/* The volume: its root is a directory, every other path is missing. */
void ss_imp_GetFileAttributesW(void)
{
    const uint16_t *w = (const uint16_t *)(uintptr_t)R[1];

    R[0] = (w[0] == 'C' && w[1] == ':' && w[2] == '\\' && w[3] == 0) ? ATTR_DIRECTORY : 0xFFFFFFFFu;
}

int ss_win_api_trace_on(void)
{
    return 0;
}

int ss_vfs_make_dirs(const uint16_t *wdir)
{
    (void)wdir;
    ss_stop("ss_vfs_make_dirs", "the comdlg test creates no folder");
    return 0;
}

int ss_vfs_put_file(const uint16_t *wpath, uint8_t *data, uint64_t size)
{
    (void)wpath;
    (void)data;
    (void)size;
    ss_stop("ss_vfs_put_file", "the comdlg test writes no file");
    return 0;
}

int ss_vfs_file_state(const uint16_t *wpath, uint64_t *size, unsigned *opens, uint64_t *wt, const uint8_t **data)
{
    (void)wpath;
    (void)size;
    (void)opens;
    (void)wt;
    (void)data;
    return 0;
}

const ss_resp_entry ss_resp_table[1] = { { 0 } };
const uint64_t ss_resp_count = 0;

size_t ss_w_len(const uint16_t *s)
{
    size_t n = 0;

    while (s[n]) n++;
    return n;
}

int ss_w_icmp(const uint16_t *a, size_t an, const uint16_t *b, size_t bn)
{
    size_t i, n = an < bn ? an : bn;

    for (i = 0; i < n; i++) {
        if (a[i] != b[i]) return a[i] < b[i] ? -1 : 1;
    }
    return an < bn ? -1 : (an > bn ? 1 : 0);
}

uint16_t *ss_w_read_alloc(const char *api, uint64_t guest, size_t maxlen, size_t *len)
{
    size_t n = 0, i;
    uint16_t *p;

    if (guest == 0) ss_stop(api, "NULL string pointer");
    while (ss_ld(guest + 2u * n, 2) != 0) {
        n++;
        if (n > maxlen) ss_stop(api, "string longer than the supported limit");
    }
    p = malloc((n + 1) * sizeof *p);
    if (p == NULL) ss_stop(api, "out of memory");
    for (i = 0; i <= n; i++) p[i] = (uint16_t)ss_ld(guest + 2u * i, 2);
    *len = n;
    return p;
}

void ss_w_write(uint64_t dst, const uint16_t *src, size_t units)
{
    size_t i;

    for (i = 0; i < units; i++) ss_st(dst + 2u * i, 2, src[i]);
}

uint16_t *ss_w_from_ascii(const char *s)
{
    size_t n = strlen(s), i;
    uint16_t *d = malloc((n + 1) * sizeof *d);

    if (d == NULL) ss_stop("ss_w_from_ascii", "out of memory");
    for (i = 0; i <= n; i++) d[i] = (uint16_t)(uint8_t)s[i];
    return d;
}

static const char *picked[2];
static unsigned picked_n;
static size_t seen_file_units;

/* The picker of the test: it records the initial lpstrFile and answers the picked paths (malloc'd, the dialog frees them). */
static int test_picker(const ss_filedlg_request *rq, uint16_t ***paths, unsigned *n)
{
    unsigned i;

    seen_file_units = rq->file_name != NULL ? ss_w_len(rq->file_name) : 0;
    *paths = malloc(picked_n * sizeof **paths);
    CHECK(*paths != NULL);
    for (i = 0; i < picked_n; i++) (*paths)[i] = ss_w_from_ascii(picked[i]);
    *n = picked_n;
    return 1;
}

static uint64_t ptr(const void *p)
{
    return (uint64_t)(uintptr_t)p;
}

static void put(uint8_t *ofn, unsigned off, uint64_t v, unsigned n)
{
    memcpy(ofn + off, &v, n);
}

static uint64_t get(const uint8_t *ofn, unsigned off, unsigned n)
{
    uint64_t v = 0;

    memcpy(&v, ofn + off, n);
    return v;
}

static void ofn_setup(uint8_t *ofn, uint16_t *file, uint32_t max_file, uint32_t flags, const uint16_t *def_ext)
{
    memset(ofn, 0, OFN_SIZE);
    put(ofn, OFF_FILE, ptr(file), 8);
    put(ofn, OFF_MAX_FILE, max_file, 4);
    put(ofn, OFF_FLAGS, flags, 4);
    put(ofn, OFF_DEF_EXT, ptr(def_ext), 8);
}

static uint64_t call_comdlg(uint8_t *ofn, int save)
{
    R[1] = ptr(ofn);
    if (save) ss_imp_GetSaveFileNameW();
    else ss_imp_GetOpenFileNameW();
    return R[0];
}

/* The units of got are the bytes of want (ASCII, NULs included). */
static int units_are(const uint16_t *got, const char *want, size_t n)
{
    size_t i;

    for (i = 0; i < n; i++) {
        if (got[i] != (uint8_t)want[i]) return 0;
    }
    return 1;
}

static void suite_comdlg(void)
{
    static const char root_multi[] = "C:\\" "\0" "a.txt" "\0" "b.txt" "\0" "\0";
    static const char dir_multi[] = "C:\\dir" "\0" "a.txt" "\0" "b.txt" "\0" "\0";
    static const uint16_t txt[] = { 't', 'x', 't', 0 };
    uint16_t file[260], buf[16];
    uint8_t ofn[OFN_SIZE];
    size_t i;

    ss_filedlg_set_picker(test_picker);

    memset(file, 0, sizeof file);
    picked[0] = "C:\\a.txt";
    picked_n = 1;
    ofn_setup(ofn, file, 260, 0, NULL);
    CHECK(call_comdlg(ofn, 0) == 1u);
    CHECK(units_are(file, "C:\\a.txt", 8) && file[8] == 0);
    CHECK(get(ofn, OFF_FILE_OFFSET, 2) == 3u);
    CHECK(get(ofn, OFF_FILE_EXTENSION, 2) == 5u);

    memset(file, 0, sizeof file);
    picked[0] = "C:\\dir\\a.txt";
    ofn_setup(ofn, file, 260, 0, NULL);
    CHECK(call_comdlg(ofn, 0) == 1u);
    CHECK(units_are(file, "C:\\dir\\a.txt", 12) && file[12] == 0);
    CHECK(get(ofn, OFF_FILE_OFFSET, 2) == 7u);
    CHECK(get(ofn, OFF_FILE_EXTENSION, 2) == 9u);

    /* A multiple selection in the root: the folder is C:\ and the names follow its NUL. */
    memset(file, 0, sizeof file);
    picked[0] = "C:\\a.txt";
    picked[1] = "C:\\b.txt";
    picked_n = 2;
    ofn_setup(ofn, file, 260, OPT_ALLOWMULTISELECT, NULL);
    CHECK(call_comdlg(ofn, 0) == 1u);
    CHECK(units_are(file, root_multi, sizeof root_multi - 1));
    CHECK(get(ofn, OFF_FILE_OFFSET, 2) == 4u);
    CHECK(get(ofn, OFF_FILE_EXTENSION, 2) == 6u);

    /* A multiple selection in a folder. */
    memset(file, 0, sizeof file);
    picked[0] = "C:\\dir\\a.txt";
    picked[1] = "C:\\dir\\b.txt";
    ofn_setup(ofn, file, 260, OPT_ALLOWMULTISELECT, NULL);
    CHECK(call_comdlg(ofn, 0) == 1u);
    CHECK(units_are(file, dir_multi, sizeof dir_multi - 1));
    CHECK(get(ofn, OFF_FILE_OFFSET, 2) == 7u);
    CHECK(get(ofn, OFF_FILE_EXTENSION, 2) == 9u);

    /* lpstrFile holds eight units and a 'y' after them with no NUL in the eight: the picker sees eight units, not the 'y'. */
    for (i = 0; i < 8; i++) buf[i] = 'x';
    buf[8] = 'y';
    buf[9] = 0;
    picked[0] = "C:\\b";
    picked_n = 1;
    ofn_setup(ofn, buf, 8, 0, NULL);
    CHECK(call_comdlg(ofn, 0) == 1u);
    CHECK(seen_file_units == 8u);
    CHECK(units_are(buf, "C:\\b", 4) && buf[4] == 0);

    /* GetSaveFileNameW: the Save target's folder is the root (FOS_PATHMUSTEXIST holds), and the default extension is added. */
    memset(file, 0, sizeof file);
    picked[0] = "C:\\report";
    picked_n = 1;
    ofn_setup(ofn, file, 260, OPT_PATHMUSTEXIST, txt);
    CHECK(call_comdlg(ofn, 1) == 1u);
    CHECK(units_are(file, "C:\\report.txt", 13) && file[13] == 0);
    CHECK(get(ofn, OFF_FILE_OFFSET, 2) == 3u);
    CHECK(get(ofn, OFF_FILE_EXTENSION, 2) == 10u);
}

int main(void)
{
    suite_comdlg();
    printf("ok\n");
    return 0;
}
"#;

#[test]
fn comdlg32_names_keep_the_root_folder_and_stop_at_nmaxfile() {
    run_linked_c_harness("comdlg", C_COMDLG_HARNESS, &["ss_filedlg.c"], "-O2");
}

/// Issue #2368: the host side of the file drop (ss_crash1_drag.c, ss_drop_files_post): a WM_DROPFILES (0x0233) posted to an accepting
/// window, the DROPFILES block read back through DragQueryFileW, DragQueryPoint and DragFinish. The harness links the real ss_win.c,
/// ss_class.c and ss_glob.c; ss_thread_post is the one queue it records (only WM_DROPFILES).
const C_DROPFILES_HARNESS: &str = r#"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_callback.h"
#include "ss_dispatch.h"
#include "ss_modules.h"
#include "ss_class.h"
#include "ss_win.h"
#include "ss_glob.h"
#include "ss_crash1_drag.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

#define WS_POPUP_VISIBLE 0x90000000u

uint64_t R[16];
static _Alignas(16) uint64_t gstack[512];
static uint16_t class_name[] = { 'D', 'R', 'P', 0 };
static const uint16_t names[] = { 'a', '.', 'w', 'a', 'v', 0, 'x', 'y', '.', 'f', 'l', 'p', 0, 0 };
#define NAMES_UNITS (sizeof names / sizeof names[0])

static int g_post_fail;
static unsigned g_posts;
static unsigned g_post_idx;
static uint64_t g_post_hwnd, g_post_wp, g_post_lp, g_last_wp;

void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "UNEXPECTED ss_stop(%s): %s\n", api ? api : "", why ? why : "");
    abort();
}

void ss_warn(const char *api, uint64_t value)
{
    (void)api;
    (void)value;
}

void ss_set_last_error(uint32_t code)
{
    (void)code;
}

unsigned ss_callback_depth(void)
{
    return 0;
}

const uint64_t ss_dispatch_count = 0;
const ss_fn_entry ss_dispatch_table[1] = { { 0 } };

/* The guest's window procedure: WM_NCCREATE answers TRUE, the other messages 0. */
uint64_t ss_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9)
{
    (void)va;
    (void)rcx;
    (void)r8;
    (void)r9;
    return rdx == 0x0081u ? 1u : 0u;
}

uint16_t ss_w_fold(uint16_t c)
{
    return (c >= 'A' && c <= 'Z') ? (uint16_t)(c + ('a' - 'A')) : c;
}

int ss_w_icmp(const uint16_t *a, size_t an, const uint16_t *b, size_t bn)
{
    size_t i, n = an < bn ? an : bn;

    for (i = 0; i < n; i++) {
        uint16_t x = ss_w_fold(a[i]), y = ss_w_fold(b[i]);

        if (x != y) return x < y ? -1 : 1;
    }
    return an < bn ? -1 : (an > bn ? 1 : 0);
}

/* ss_glob.c reads atom names through these; no case of this harness makes an atom. */
size_t ss_w_len(const uint16_t *s)
{
    size_t n = 0;

    while (s[n]) n++;
    return n;
}

uint16_t *ss_w_read_alloc(const char *api, uint64_t guest, size_t maxlen, size_t *len)
{
    const uint16_t *s = (const uint16_t *)(uintptr_t)guest;
    size_t n = ss_w_len(s);
    uint16_t *out;

    if (n > maxlen) ss_stop(api, "too long");
    out = (uint16_t *)malloc((n + 1u) * sizeof(uint16_t));
    CHECK(out != NULL);
    memcpy(out, s, (n + 1u) * sizeof(uint16_t));
    if (len) *len = n;
    return out;
}

int ss_thread_post(unsigned idx, uint64_t hwnd, uint32_t msg, uint64_t wp, uint64_t lp)
{
    if (msg != SS_WM_DROPFILES) return 1;
    g_last_wp = wp;
    if (g_post_fail) return 0;
    g_posts++;
    g_post_idx = idx;
    g_post_hwnd = hwnd;
    g_post_wp = wp;
    g_post_lp = lp;
    return 1;
}

static void register_drop_class(void)
{
    uint8_t wc[SS_CLASS_WNDCLASSW_SIZE];
    uint32_t style = 0x0003u;
    uint64_t proc = 0x405000u, hinst = SS_EXE_HANDLE, nameptr = (uint64_t)(uintptr_t)class_name;

    memset(wc, 0, sizeof wc);
    memcpy(wc + 0, &style, 4);
    memcpy(wc + 8, &proc, 8);
    memcpy(wc + 24, &hinst, 8);
    memcpy(wc + 64, &nameptr, 8);
    R[1] = (uint64_t)(uintptr_t)wc;
    ss_imp_RegisterClassW();
    CHECK(R[0] != 0u);
}

/* user32!CreateWindowExW with the visible popup `style` at (x, y) of the size cx x cy: the fifth to eighth arguments are on the guest stack at sp + 0x28 + 8 * (n - 5). */
static uint64_t create_window(uint32_t style, int32_t x, int32_t y, int32_t cx, int32_t cy)
{
    uint64_t sp = (uint64_t)(uintptr_t)&gstack[256];
    uint64_t *a = (uint64_t *)(uintptr_t)sp;

    memset(gstack, 0, sizeof gstack);
    a[5] = (uint64_t)(uint32_t)x;
    a[6] = (uint64_t)(uint32_t)y;
    a[7] = (uint64_t)(uint32_t)cx;
    a[8] = (uint64_t)(uint32_t)cy;
    a[11] = SS_EXE_HANDLE;
    R[1] = 0;
    R[2] = (uint64_t)(uintptr_t)class_name;
    R[4] = sp;
    R[8] = 0;
    R[9] = style;
    ss_imp_CreateWindowExW();
    CHECK(R[0] != 0u);
    return R[0];
}

static uint64_t create_window_accepting(int32_t x, int32_t y)
{
    uint64_t h = create_window(WS_POPUP_VISIBLE, x, y, 200, 100);

    R[1] = h;
    R[2] = 1u;
    ss_imp_DragAcceptFiles();
    return h;
}

static int eq_ascii(const uint16_t *w, const char *s)
{
    size_t i;

    for (i = 0; s[i] != 0; i++)
        if (w[i] != (uint16_t)(unsigned char)s[i]) return 0;
    return w[strlen(s)] == 0;
}

/* A drop at (150, 60) on the accepting window at (100, 50): one WM_DROPFILES, the list read back, and the point read back as the client
 * coordinates of that window, (50, 10), with fNC FALSE. */
static void suite_accept(void)
{
    uint64_t h = create_window_accepting(100, 50), hdrop, blocks;
    ss_win_view v;
    uint16_t buf[64];
    int32_t pt[2] = { 0, 0 };

    CHECK(ss_win_get(h, &v) == 1 && (v.exstyle & SS_WS_EX_ACCEPTFILES) != 0u);
    blocks = ss_glob_fixed_count();
    R[0] = 0x1111u;
    R[1] = 0x2222u;
    R[2] = 0x3333u;
    CHECK(ss_drop_files_post(150, 60, names, NAMES_UNITS) == 1);
    CHECK(R[0] == 0x1111u && R[1] == 0x2222u && R[2] == 0x3333u);
    CHECK(g_posts == 1 && g_post_hwnd == h && g_post_idx == v.owner && g_post_lp == 0u);
    hdrop = g_post_wp;
    CHECK(hdrop != 0u && ss_drop_is_live(hdrop) == 1);
    CHECK(ss_glob_fixed_count() == blocks + 1u);
    CHECK(ss_ld(hdrop + 0, 4) == 20u && ss_ld(hdrop + 12, 4) == 0u && ss_ld(hdrop + 16, 4) == 1u);

    R[1] = hdrop;
    R[2] = 0xFFFFFFFFu;
    ss_imp_DragQueryFileW();
    CHECK(R[0] == 2u);
    R[1] = hdrop;
    R[2] = 0u;
    R[8] = (uint64_t)(uintptr_t)buf;
    R[9] = 64u;
    ss_imp_DragQueryFileW();
    CHECK(R[0] == 5u && eq_ascii(buf, "a.wav"));
    R[1] = hdrop;
    R[2] = 1u;
    R[8] = (uint64_t)(uintptr_t)buf;
    R[9] = 64u;
    ss_imp_DragQueryFileW();
    CHECK(R[0] == 6u && eq_ascii(buf, "xy.flp"));

    R[1] = hdrop;
    R[2] = (uint64_t)(uintptr_t)pt;
    ss_imp_DragQueryPoint();
    CHECK(R[0] == 1u && pt[0] == 50 && pt[1] == 10);
    CHECK(g_posts == 1);
}

/* No WM_DROPFILES and no block for a window without WS_EX_ACCEPTFILES, a point with no window, a list without its empty end
 * (or with one before it), and a post that is refused: each gives 0; the block and the registration of a refused post are given back. */
static void suite_refuse(void)
{
    uint64_t acc = create_window_accepting(100, 50), blocks;
    uint64_t refuse = create_window(WS_POPUP_VISIBLE, 400, 50, 200, 100);
    static const uint16_t no_end[] = { 'a', 0, 'b' };
    static const uint16_t empty_mid[] = { 'a', 0, 0, 'b', 0, 0 };
    static const uint16_t only_unit[] = { 0 };
    static const uint16_t lead_empty[] = { 0, 'a', 0, 0 };
    ss_win_view v;

    CHECK(ss_win_get(refuse, &v) == 1 && (v.exstyle & SS_WS_EX_ACCEPTFILES) == 0u);
    blocks = ss_glob_fixed_count();
    CHECK(ss_drop_files_post(450, 60, names, NAMES_UNITS) == 0);
    CHECK(ss_drop_files_post(5, 5, names, NAMES_UNITS) == 0);
    CHECK(ss_drop_files_post(150, 60, no_end, 3) == 0);
    CHECK(ss_drop_files_post(150, 60, empty_mid, 6) == 0);
    CHECK(ss_drop_files_post(150, 60, only_unit, 1) == 0);
    CHECK(ss_drop_files_post(150, 60, lead_empty, 4) == 0);
    CHECK(g_posts == 0 && ss_glob_fixed_count() == blocks);

    g_post_fail = 1;
    R[0] = 0x1111u;
    R[1] = 0x2222u;
    R[2] = 0x3333u;
    CHECK(ss_drop_files_post(150, 60, names, NAMES_UNITS) == 0);
    CHECK(R[0] == 0x1111u && R[1] == 0x2222u && R[2] == 0x3333u);
    CHECK(g_last_wp != 0u && ss_drop_is_live(g_last_wp) == 0);
    CHECK(ss_glob_fixed_count() == blocks);
    g_post_fail = 0;

    CHECK(ss_drop_files_post(150, 60, names, NAMES_UNITS) == 1);
    CHECK(g_posts == 1 && g_post_hwnd == acc);
}

/* DragFinish ends the handle: it is no longer live, its block is freed, a second DragFinish does nothing, and DragQueryFileW answers 0. */
static void suite_finish(void)
{
    uint64_t blocks, hdrop;

    (void)create_window_accepting(100, 50);
    blocks = ss_glob_fixed_count();
    CHECK(ss_drop_files_post(150, 60, names, NAMES_UNITS) == 1);
    hdrop = g_post_wp;
    CHECK(ss_drop_is_live(hdrop) == 1 && ss_glob_fixed_count() == blocks + 1u);

    R[1] = hdrop;
    ss_imp_DragFinish();
    CHECK(ss_drop_is_live(hdrop) == 0);
    CHECK(ss_glob_fixed_count() == blocks);

    R[1] = hdrop;
    ss_imp_DragFinish();
    CHECK(ss_drop_is_live(hdrop) == 0 && ss_glob_fixed_count() == blocks);

    R[1] = hdrop;
    R[2] = 0xFFFFFFFFu;
    ss_imp_DragQueryFileW();
    CHECK(R[0] == 0u);
}

/* DragQueryFileA on the same list: the count, the length of a name (lpszFile NULL), a copy with its NUL, a copy cut at cch - 1, an index past the count, and 0 after DragFinish. */
static void suite_ansi(void)
{
    uint64_t hdrop;
    char buf[16];

    (void)create_window_accepting(100, 50);
    CHECK(ss_drop_files_post(150, 60, names, NAMES_UNITS) == 1);
    hdrop = g_post_wp;

    R[1] = hdrop;
    R[2] = 0xFFFFFFFFu;
    ss_imp_DragQueryFileA();
    CHECK(R[0] == 2u);
    R[1] = hdrop;
    R[2] = 0u;
    R[8] = 0u;
    R[9] = 0u;
    ss_imp_DragQueryFileA();
    CHECK(R[0] == 5u);
    R[1] = hdrop;
    R[2] = 0u;
    R[8] = (uint64_t)(uintptr_t)buf;
    R[9] = 16u;
    ss_imp_DragQueryFileA();
    CHECK(R[0] == 5u && strcmp(buf, "a.wav") == 0);
    R[1] = hdrop;
    R[2] = 1u;
    R[8] = (uint64_t)(uintptr_t)buf;
    R[9] = 4u;
    ss_imp_DragQueryFileA();
    CHECK(R[0] == 3u && strcmp(buf, "xy.") == 0);
    R[1] = hdrop;
    R[2] = 1u;
    R[8] = (uint64_t)(uintptr_t)buf;
    R[9] = 0u;
    ss_imp_DragQueryFileA();
    CHECK(R[0] == 0u);
    R[1] = hdrop;
    R[2] = 2u;
    R[8] = (uint64_t)(uintptr_t)buf;
    R[9] = 16u;
    ss_imp_DragQueryFileA();
    CHECK(R[0] == 0u);

    R[1] = hdrop;
    ss_imp_DragFinish();
    R[1] = hdrop;
    R[2] = 0xFFFFFFFFu;
    ss_imp_DragQueryFileA();
    CHECK(R[0] == 0u);
}

/* A name with a unit above ASCII has no code page conversion here: the count of the list and the W copy of it are answered, and the A copy stops by name. */
static void suite_ansi_stop(void)
{
    static const uint16_t latin[] = { 0x00E9, 'x', 0, 0 };
    uint16_t wbuf[8];
    char buf[8];
    uint64_t hdrop;

    (void)create_window_accepting(100, 50);
    CHECK(ss_drop_files_post(150, 60, latin, 4) == 1);
    hdrop = g_post_wp;

    R[1] = hdrop;
    R[2] = 0xFFFFFFFFu;
    ss_imp_DragQueryFileA();
    CHECK(R[0] == 1u);
    R[1] = hdrop;
    R[2] = 0u;
    R[8] = (uint64_t)(uintptr_t)wbuf;
    R[9] = 8u;
    ss_imp_DragQueryFileW();
    CHECK(R[0] == 2u && wbuf[0] == 0x00E9u && wbuf[1] == 'x' && wbuf[2] == 0u);
    R[1] = hdrop;
    R[2] = 0u;
    R[8] = (uint64_t)(uintptr_t)buf;
    R[9] = 8u;
    ss_imp_DragQueryFileA();
}

int main(int argc, char **argv)
{
    const char *suite = argc > 1 ? argv[1] : "";

    register_drop_class();
    if (strcmp(suite, "accept") == 0) suite_accept();
    else if (strcmp(suite, "refuse") == 0) suite_refuse();
    else if (strcmp(suite, "finish") == 0) suite_finish();
    else if (strcmp(suite, "ansi") == 0) suite_ansi();
    else if (strcmp(suite, "ansi_stop") == 0) suite_ansi_stop();
    else {
        fprintf(stderr, "unknown suite `%s`\n", suite);
        return 2;
    }
    return 0;
}
"#;

fn run_dropfiles_suite(suite: &str) {
    run_linked_c_harness_with(
        &format!("dropfiles_{suite}"),
        C_DROPFILES_HARNESS,
        &["ss_crash1_drag.c", "ss_win.c", "ss_class.c", "ss_glob.c"],
        "-O2",
        // ss_win.c compares an int with a size_t at two lines (-Wsign-compare). The product build (cflags-rt.args) passes -Wall -Wextra
        // without -Werror, so they only warn there; this harness adds -Werror.
        &["-Wno-sign-compare"],
        &[suite],
    );
}

#[test]
fn drop_files_post_delivers_wm_dropfiles_to_an_accepting_window() {
    run_dropfiles_suite("accept");
}

#[test]
fn drop_files_post_refuses_a_window_without_acceptfiles_and_keeps_nothing() {
    run_dropfiles_suite("refuse");
}

#[test]
fn dragfinish_after_a_dropped_file_list_ends_the_handle_and_frees_its_block() {
    run_dropfiles_suite("finish");
}

#[test]
fn drag_query_file_a_answers_the_ascii_names_of_a_dropped_list() {
    run_dropfiles_suite("ansi");
}

#[test]
fn drag_query_file_a_stops_by_name_on_a_name_above_ascii() {
    let run = run_linked_c_harness_output(
        "dropfiles_ansi_stop",
        C_DROPFILES_HARNESS,
        &["ss_crash1_drag.c", "ss_win.c", "ss_class.c", "ss_glob.c"],
        "-O2",
        &["-Wno-sign-compare"],
        &[],
        &["ansi_stop"],
    );
    let stderr = String::from_utf8_lossy(&run.stderr);
    assert!(
        !run.status.success(),
        "DragQueryFileA of a name above ASCII must stop:\n{stderr}"
    );
    assert!(
        stderr.contains("UNEXPECTED ss_stop(DragQueryFileA): a file name with a unit above ASCII"),
        "{stderr}"
    );
}

/* ss_dsound.c is included whole, so the release and the routing rule are reached as the guest reaches them; the browser side (the output list, the route, the notice) is scripted here. */
const C_DSOUND_OUTPUT_HARNESS: &str = r#"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_dsound.c"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

uint64_t R[16];

/* the browser's output devices: entry 0 is the default device, the others are listed with their GUIDs */
static uint32_t page_count = 3;
static uint8_t page_guid[3][16];
static const char *page_name[3] = { "", "Speakers", "USB headset" };
static int32_t route_answer;
/* the browser's answer to a listed switch, given while the engine waits for it (ss_js_audio_output_wait); route_fallback: whether the default device is in use after a refused switch */
static int32_t route_script = 1, route_fallback = 1;
static uint32_t route_calls, route_nulls, route_polls, route_waits, notices;
static uint8_t route_last[16];
static ss_audio_ring_t output_ring;
static int ring_playing;

static uint32_t cb_n;
static int cb_has_guid[8];
static uint8_t cb_guid[8][16];
static char cb_name[8][64];
/* the index of the enumeration callback call that returns FALSE (0: the NULL GUID, 1: DEV_GUID, 2: the first listed device), or -1 for none */
static int cb_stop_call = -1;

uint32_t ss_js_audio_output_count(void) { return page_count; }
uint32_t ss_js_audio_output_name(uint32_t k, uint16_t *dst, uint32_t cap)
{
    uint32_t n = (uint32_t)strlen(page_name[k]), i;
    for (i = 0; i < n && i < cap; i++) dst[i] = (uint16_t)(unsigned char)page_name[k][i];
    return n;
}
void ss_js_audio_output_guid(uint32_t k, uint8_t *dst) { memcpy(dst, page_guid[k], 16); }
void ss_js_audio_output_route(const uint8_t *guid)
{
    route_calls++;
    route_answer = 0;
    if (guid == NULL) {
        route_nulls++;
    } else {
        memcpy(route_last, guid, 16);
    }
}
int32_t ss_js_audio_output_result(void) { route_polls++; return route_answer; }
uint32_t ss_js_audio_output_wait(uint32_t ms) { route_waits++; route_answer = route_script; return ms; }
int32_t ss_js_audio_output_fallback(void) { return route_fallback; }
void ss_msgbox_notice(const char *text) { (void)text; notices++; }
void ss_stop(const char *api, const char *why) { fprintf(stderr, "fle: %s: %s\n", api, why); abort(); }

uint64_t ss_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9)
{
    const uint16_t *w = (const uint16_t *)(uintptr_t)rdx;
    uint32_t i;
    (void)va; (void)r8; (void)r9;
    if (cb_n >= 8) abort();
    cb_has_guid[cb_n] = rcx != 0;
    if (rcx) memcpy(cb_guid[cb_n], (const void *)(uintptr_t)rcx, 16);
    for (i = 0; i < 63 && w[i] != 0; i++) cb_name[cb_n][i] = (char)w[i];
    cb_name[cb_n][i] = 0;
    cb_n++;
    return (int)(cb_n - 1) == cb_stop_call ? 0 : 1;
}

static uint32_t opened_rate;
uint32_t ss_tp_sample_rate(void) { return 48000u; }
void ss_audio_ring_open(uint32_t rate) { opened_rate = rate; }
void ss_audio_ring_set_state(uint32_t state) { (void)state; }
uint64_t ss_audio_consumed(void) { return 0; }
void ss_audio_clock_start(void) {}
uint64_t ss_audio_tick_of_frame(uint64_t frames) { (void)frames; return 0; }
uint32_t ss_audio_lead_frames(void) { return 256; }
uint32_t ss_audio_ring_append(const float *lr, uint32_t frames) { (void)lr; output_ring.write_frames += frames; return frames; }
ss_audio_ring_t *ss_audio_ring_get(void) { return &output_ring; }
void ss_audio_ring_rewrite(const float *lr, uint32_t frames, uint64_t first) { (void)lr; (void)frames; (void)first; }
void ss_audio_ring_sync_consumer(void) {}
int ss_audio_external(void) { return ring_playing; }
void ss_audio_unlock_note(double first_frame, uint32_t frames) { (void)first_frame; (void)frames; }
uint32_t ss_audio_rewrite_guard_frames(void) { return 0; }
void ss_audio_rewrite_note(uint32_t applied, uint32_t lost) { (void)applied; (void)lost; }
int ss_event_host_set(uint64_t h) { (void)h; return 0; }
int ss_event_state(uint64_t h) { (void)h; return 0; }
void ss_sys_clock_advance_to(uint64_t ticks) { (void)ticks; }
uint64_t ss_sys_clock_ticks(void) { return 0; }

static uint64_t create_obj(const uint8_t *guid)
{
    uint64_t out = 0;
    R[1] = guid ? (uint64_t)(uintptr_t)guid : 0;
    R[2] = (uint64_t)(uintptr_t)&out;
    R[8] = 0;
    ss_imp_DirectSoundCreate();
    CHECK(R[0] == HR_OK);
    CHECK(out != 0);
    return out;
}

static uint32_t create_refused(const uint8_t *guid)
{
    uint64_t out = 0;
    R[1] = (uint64_t)(uintptr_t)guid;
    R[2] = (uint64_t)(uintptr_t)&out;
    R[8] = 0;
    ss_imp_DirectSoundCreate();
    CHECK(out == 0);
    return (uint32_t)R[0];
}

static void release_obj(uint64_t o)
{
    R[1] = o;
    m_ds_release();
}

static void enumerate_w(void)
{
    R[1] = 0x1000000u;
    R[2] = 0;
    ss_imp_DirectSoundEnumerateW();
    CHECK(R[0] == HR_OK);
}

int main(int argc, char **argv)
{
    static const uint8_t g_usb[16] = { 0x11, 0x12, 0x13, 0x14, 0x15, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x1b, 0x1c, 0x1d, 0x1e, 0x1f, 0x20 };
    static const uint8_t g_unknown[16] = { 0x77, 0x77, 0x77, 0x77, 0x77, 0x77, 0x77, 0x77, 0x77, 0x77, 0x77, 0x77, 0x77, 0x77, 0x77, 0x77 };
    uint64_t a, b, c, d, e, f;
    (void)argc; (void)argv;

    memcpy(page_guid[1], (uint8_t[16]){ 0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x29, 0x2a, 0x2b, 0x2c, 0x2d, 0x2e, 0x2f, 0x30 }, 16);
    memcpy(page_guid[2], g_usb, 16);

    /* enumeration: the primary device (NULL, then DEV_GUID), then the listed devices in the page's order, each with its name */
    enumerate_w();
    CHECK(cb_n == 4);
    CHECK(!cb_has_guid[0]);
    CHECK(memcmp(cb_guid[1], DEV_GUID, 16) == 0);
    CHECK(memcmp(cb_guid[2], page_guid[1], 16) == 0);
    CHECK(memcmp(cb_guid[3], page_guid[2], 16) == 0);
    CHECK(strcmp(cb_name[2], "Speakers") == 0);
    CHECK(strcmp(cb_name[3], "USB headset") == 0);
    /* the callback's FALSE stops the listing at once, and the call still returns DS_OK: on the NULL GUID (DEV_GUID is not called), on DEV_GUID (no listed device is called), and on a listed device */
    cb_n = 0;
    cb_stop_call = 0;
    enumerate_w();
    CHECK(cb_n == 1 && !cb_has_guid[0]);
    cb_n = 0;
    cb_stop_call = 1;
    enumerate_w();
    CHECK(cb_n == 2 && cb_has_guid[1] && memcmp(cb_guid[1], DEV_GUID, 16) == 0);
    cb_n = 0;
    cb_stop_call = 2;
    enumerate_w();
    CHECK(cb_n == 3);
    cb_stop_call = -1;

    /* a listed GUID: the call waits for the browser's switch, the object is made once it has switched, and the object owns the route */
    route_calls = 0;
    route_waits = 0;
    notices = 0;
    a = create_obj(g_usb);
    /* Issue #2794: the primary format is the page's rate (48000 here), its WAVEFORMATEX bytes agree, and the output ring opens at it */
    CHECK(opened_rate == 48000u);
    CHECK(((ds_dev *)(uintptr_t)a)->fmt.rate == 48000u && ((ds_dev *)(uintptr_t)a)->fmt.channels == 2);
    CHECK(((ds_dev *)(uintptr_t)a)->fmt.raw[4] == 0x80 && ((ds_dev *)(uintptr_t)a)->fmt.raw[5] == 0xBB);
    CHECK(((ds_dev *)(uintptr_t)a)->fmt.raw[8] == 0x00 && ((ds_dev *)(uintptr_t)a)->fmt.raw[9] == 0xEE && ((ds_dev *)(uintptr_t)a)->fmt.raw[10] == 0x02);
    CHECK(route_calls == 1 && memcmp(route_last, g_usb, 16) == 0);
    CHECK(route_waits == 1 && !route_pending);
    CHECK(owners == 1 && notices == 0);
    ss_audio_poll();
    CHECK(!route_pending && notices == 0);

    /* an unrelated default create (NULL, DEV_DEFAULT) does not displace the listed device in use, and it does not wait */
    route_calls = 0;
    route_nulls = 0;
    b = create_obj(NULL);
    c = create_obj(DEV_DEFAULT);
    CHECK(route_calls == 0 && route_waits == 1);
    CHECK(owners == 1);

    /* the release of the owner returns the output to the default device without waiting, and the poll takes the answer */
    release_obj(a);
    CHECK(owners == 0);
    CHECK(route_calls == 1 && route_nulls == 1 && route_pending && route_waits == 1);
    route_answer = 1;
    ss_audio_poll();
    CHECK(!route_pending && notices == 0);

    /* a default create with no owner routes to the default device */
    route_calls = 0;
    route_nulls = 0;
    d = create_obj(NULL);
    CHECK(route_calls == 1 && route_nulls == 1 && route_waits == 1);
    route_answer = 1;
    ss_audio_poll();
    CHECK(notices == 0);

    /* a GUID the browser's list does not name is asked of the page like a listed one: the page refuses it as not listed (reason 4) and falls back to the default device, so the call fails with NODRIVER, one diagnostic line and the notice, and no object or owner is left */
    route_calls = 0;
    route_waits = 0;
    notices = 0;
    route_script = -4;
    CHECK(create_refused(g_unknown) == HR_NODRIVER);
    CHECK(route_calls == 1 && memcmp(route_last, g_unknown, 16) == 0 && route_waits == 1);
    CHECK(owners == 0 && notices == 1 && !route_pending);
    route_script = 1;

    /* a listed GUID the browser refuses: the call fails with NODRIVER, one diagnostic line and the notice, and no object or owner is left */
    route_calls = 0;
    notices = 0;
    route_script = -1;
    CHECK(create_refused(g_usb) == HR_NODRIVER);
    CHECK(route_calls == 1 && owners == 0 && notices == 1 && !route_pending);
    route_script = 1;

    /* a listed GUID the browser does not answer within ROUTE_WAIT_MS: the same failure, the engine's reason, and the late answer is not waited for; the default route after it undoes a switch the page completes late */
    route_calls = 0;
    route_nulls = 0;
    route_waits = 0;
    route_script = 0;
    notices = 0;
    CHECK(create_refused(page_guid[1]) == HR_NODRIVER);
    CHECK(route_waits == ROUTE_WAIT_MS / ROUTE_STEP_MS && notices == 1 && owners == 0);
    CHECK(route_calls == 2 && route_nulls == 1 && route_pending);
    route_script = 1;
    route_answer = 1;
    ss_audio_poll();
    CHECK(!route_pending && notices == 1);

    /* a guest thread has no output list: the page answers reason 6 and no switch is tried, so the fallback is not attempted */
    route_calls = 0;
    notices = 0;
    route_script = -6;
    route_fallback = -1;
    CHECK(create_refused(g_unknown) == HR_NODRIVER);
    CHECK(route_calls == 1 && owners == 0 && notices == 1 && !route_pending);
    route_script = 1;
    route_fallback = 1;

    /* two owners: releasing one keeps the route, releasing the last returns the output to the default device */
    route_calls = 0;
    route_nulls = 0;
    notices = 0;
    a = create_obj(g_usb);
    f = create_obj(g_usb);
    CHECK(owners == 2 && route_calls == 2);
    release_obj(b);
    release_obj(c);
    release_obj(d);
    CHECK(owners == 2 && route_nulls == 0);
    release_obj(a);
    CHECK(owners == 1 && route_nulls == 0);
    release_obj(f);
    CHECK(owners == 0 && route_nulls == 1 && route_pending);
    route_answer = 1;
    ss_audio_poll();
    CHECK(!route_pending && notices == 0);

    /* a default route the browser refuses is logged, not noticed: the guest did not choose that device */
    notices = 0;
    e = create_obj(NULL);
    route_answer = -1;
    ss_audio_poll();
    CHECK(!route_pending && notices == 0 && owners == 0 && e != 0);
    fprintf(stderr, "ok\n");
    return 0;
}
"#;

/// Compiles `source` (a C harness that includes ss_dsound.c) with the runtime headers, runs it, and returns its stderr.
fn run_dsound_c_harness(source: &str, stem: &str) -> String {
    let crate_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
    let runtime_dir = crate_dir.join("../../runtime");
    let base = env::temp_dir().join(format!("{stem}_{}", std::process::id()));
    let c_path = base.with_extension("c");
    let bin_path = base.with_extension("bin");
    let _cleanup = TempFiles(vec![c_path.clone(), bin_path.clone()]);
    fs::write(&c_path, source).expect("write DirectSound C harness");
    let compile = Command::new("cc")
        .args(["-std=gnu11", "-O2", "-Wall", "-Wextra", "-Werror"])
        .arg(format!("-I{}", runtime_dir.display()))
        .arg(&c_path)
        .arg("-lm")
        .arg("-o")
        .arg(&bin_path)
        .output()
        .expect("invoke cc to compile the DirectSound C harness");
    assert!(
        compile.status.success(),
        "cc failed (status {:?}):\nstderr:\n{}",
        compile.status,
        String::from_utf8_lossy(&compile.stderr),
    );
    let run = Command::new(&bin_path).output().expect("run the DirectSound C harness");
    assert!(
        run.status.success(),
        "DirectSound C harness {:?}:\nstderr:\n{}",
        run.status,
        String::from_utf8_lossy(&run.stderr),
    );
    String::from_utf8_lossy(&run.stderr).into_owned()
}

fn run_dsound_output_harness() {
    let stderr = run_dsound_c_harness(C_DSOUND_OUTPUT_HARNESS, "ss_dsound_output");
    assert!(
        stderr.contains(
            "audio-output: switch failed requested=1112131415161718191a1b1c1d1e1f20 reason=1 (refused by the browser) fallback=default\n"
        ),
        "the refused switch has no diagnostic line in the engine log:\nstderr:\n{stderr}",
    );
    assert!(
        stderr.contains(
            "audio-output: switch failed requested=2122232425262728292a2b2c2d2e2f30 reason=5 (no answer in time) fallback=unknown\n"
        ),
        "the switch without an answer has no diagnostic line in the engine log:\nstderr:\n{stderr}",
    );
    assert!(
        stderr.contains(
            "audio-output: switch failed requested=77777777777777777777777777777777 reason=4 (not listed by the browser) fallback=default\n"
        ),
        "the GUID the browser does not list has no diagnostic line in the engine log:\nstderr:\n{stderr}",
    );
    assert!(
        stderr.contains(
            "audio-output: switch failed requested=77777777777777777777777777777777 reason=6 (no output list on this thread) fallback=not attempted\n"
        ),
        "a guest thread without the output list has no diagnostic line in the engine log:\nstderr:\n{stderr}",
    );
}

#[test]
fn dsound_output_follows_the_listed_device_and_a_default_create_never_displaces_it() {
    run_dsound_output_harness();
}

/// Issue #2869: the device runs at 48000 Hz (ss_tp_sample_rate); a float secondary buffer at 44100 Hz is resampled in the mixer (S-ds-resample), and the output ring is captured here.
const C_DSOUND_RATE_HARNESS: &str = r#"
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_dsound.c"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

#define CAPTURE_CAP 200000u
#define BUF_FRAMES 44100u
#define DEVICE_FRAMES 48000u

uint64_t R[16];

typedef struct { uint16_t tag, channels; uint32_t rate, avg; uint16_t align, bits, cb; } wfx_t;
typedef struct { uint32_t size, flags, bytes, reserved; uint64_t fmt; uint8_t guid[16]; } desc_t;

static ss_audio_ring_t ring;
static uint32_t opened_rate;
static float captured[2u * CAPTURE_CAP];

uint32_t ss_js_audio_output_count(void) { return 0; }
uint32_t ss_js_audio_output_name(uint32_t k, uint16_t *dst, uint32_t cap) { (void)k; (void)dst; (void)cap; return 0; }
void ss_js_audio_output_guid(uint32_t k, uint8_t *dst) { (void)k; memset(dst, 0, 16); }
void ss_js_audio_output_route(const uint8_t *guid) { (void)guid; }
int32_t ss_js_audio_output_result(void) { return 1; }
int32_t ss_js_audio_output_fallback(void) { return 1; }
uint32_t ss_js_audio_output_wait(uint32_t ms) { return ms; }
void ss_msgbox_notice(const char *text) { (void)text; }
void ss_stop(const char *api, const char *why) { fprintf(stderr, "fle: %s: %s\n", api, why); abort(); }
uint32_t ss_tp_sample_rate(void) { return DEVICE_FRAMES; }
void ss_audio_ring_open(uint32_t rate) { opened_rate = rate; }
void ss_audio_ring_set_state(uint32_t state) { (void)state; }
uint64_t ss_audio_consumed(void) { return ring.read_frames; }
void ss_audio_clock_start(void) {}
uint64_t ss_audio_tick_of_frame(uint64_t frames) { (void)frames; return 0; }
uint32_t ss_audio_lead_frames(void) { return 512; }
uint32_t ss_audio_ring_append(const float *lr, uint32_t frames)
{
    uint64_t at = ring.write_frames;

    CHECK(at + frames <= CAPTURE_CAP);
    memcpy(captured + 2u * at, lr, 2u * frames * sizeof(float));
    ring.write_frames += frames;
    return frames;
}
ss_audio_ring_t *ss_audio_ring_get(void) { return &ring; }
void ss_audio_ring_rewrite(const float *lr, uint32_t frames, uint64_t first) { (void)lr; (void)frames; (void)first; }
void ss_audio_ring_sync_consumer(void) {}
int ss_audio_external(void) { return 0; }
void ss_audio_unlock_note(double first_frame, uint32_t frames) { (void)first_frame; (void)frames; }
uint32_t ss_audio_rewrite_guard_frames(void) { return 256; }
void ss_audio_rewrite_note(uint32_t applied, uint32_t lost) { (void)applied; (void)lost; }
int ss_event_host_set(uint64_t h) { (void)h; return 0; }
int ss_event_state(uint64_t h) { (void)h; return 0; }
void ss_sys_clock_advance_to(uint64_t ticks) { (void)ticks; }
uint64_t ss_sys_clock_ticks(void) { return 0; }

static wfx_t format(uint16_t tag, uint32_t rate, uint16_t bits)
{
    wfx_t f;

    f.tag = tag;
    f.channels = 2;
    f.rate = rate;
    f.align = (uint16_t)(2 * bits / 8);
    f.avg = rate * f.align;
    f.bits = bits;
    f.cb = 0;
    return f;
}

int main(void)
{
    wfx_t wf_float = format(WAVE_FORMAT_IEEE_FLOAT_, 44100u, 32), wf_prim = format(WAVE_FORMAT_PCM_, 44100u, 16);
    desc_t dp = { DSBUFFERDESC_SIZE, DSBCAPS_PRIMARYBUFFER, 0, 0, 0, { 0 } };
    desc_t ds = { DSBUFFERDESC_SIZE, DSBCAPS_CTRLFREQUENCY, BUF_FRAMES * 8u, 0, (uint64_t)(uintptr_t)&wf_float, { 0 } };
    uint64_t out = 0, dev, prim = 0, sec = 0, c, i;
    ds_dev *d;
    ds_buf *b;
    float *s;

    ring.capacity = SS_AUDIO_RING_FRAMES;
    R[1] = 0;
    R[2] = (uint64_t)(uintptr_t)&out;
    R[8] = 0;
    ss_imp_DirectSoundCreate();
    CHECK(R[0] == HR_OK && out != 0);
    dev = out;
    CHECK(opened_rate == DEVICE_FRAMES);
    d = (ds_dev *)(uintptr_t)dev;

    R[1] = dev;
    R[2] = 0x1000u;
    R[8] = DSSCL_PRIORITY;
    m_ds_setcoop();
    CHECK(R[0] == HR_OK);

    R[1] = dev;
    R[2] = (uint64_t)(uintptr_t)&dp;
    R[8] = (uint64_t)(uintptr_t)&prim;
    R[9] = 0;
    m_ds_createsoundbuffer();
    CHECK(R[0] == HR_OK && prim != 0);

    /* (a) a secondary buffer at 44100 Hz on the 48000 Hz device is made and plays: no stop, no BADFORMAT */
    R[1] = dev;
    R[2] = (uint64_t)(uintptr_t)&ds;
    R[8] = (uint64_t)(uintptr_t)&sec;
    R[9] = 0;
    m_ds_createsoundbuffer();
    CHECK(R[0] == HR_OK && sec != 0);
    b = (ds_buf *)(uintptr_t)sec;
    CHECK(b->fmt.rate == 44100u && b->dev->fmt.rate == DEVICE_FRAMES);
    s = (float *)(void *)b->data;
    for (i = 0; i < BUF_FRAMES; i++) s[2u * i] = s[2u * i + 1u] = 0.5f + (float)i / 88200.0f;

    /* SetFrequency at the buffer's own rate, at the device's rate, and back, on the stopped buffer: accepted (no stop, no BADFORMAT) */
    R[1] = sec;
    R[2] = 44100u;
    m_b_setfreq();
    CHECK(R[0] == HR_OK);
    R[2] = DEVICE_FRAMES;
    m_b_setfreq();
    CHECK(R[0] == HR_OK);
    R[2] = 44100u;
    m_b_setfreq();
    CHECK(R[0] == HR_OK);

    R[1] = sec;
    R[2] = 0;
    R[8] = 0;
    R[9] = 0;
    m_b_play();
    CHECK(R[0] == HR_OK && b->playing);

    /* the device pulls the output to the end of the buffer; in the middle a primary SetFormat at 44100 Hz (c) is accepted while the buffer plays, and the output ring keeps the device's rate */
    for (c = 0; c < DEVICE_FRAMES + 12000u; c += 1024u) {
        if (c == 20480u) {
            R[1] = prim;
            R[2] = (uint64_t)(uintptr_t)&wf_prim;
            m_b_setformat();
            CHECK(R[0] == HR_OK && b->playing);
            CHECK(opened_rate == DEVICE_FRAMES && d->fmt.rate == DEVICE_FRAMES && ((ds_buf *)(uintptr_t)prim)->fmt.rate == 44100u);
        }
        ring.read_frames = c + 1024u;
        audio_sync();
    }

    /* (b) 1 s of 44100 Hz data is 48000 device frames of output: every one of them is non-silent and reads the buffer at the rate ratio (a ramp is interpolated exactly), then the output is silent */
    CHECK(!b->playing);
    CHECK(ring.write_frames >= DEVICE_FRAMES);
    for (i = 0; i < DEVICE_FRAMES; i++) {
        float expect = 0.5f + (float)i / 96000.0f;

        CHECK(fabsf(captured[2u * i] - expect) < 1e-5f && fabsf(captured[2u * i + 1u] - expect) < 1e-5f);
    }
    for (i = DEVICE_FRAMES; i < ring.write_frames; i++) CHECK(captured[2u * i] == 0.0f && captured[2u * i + 1u] == 0.0f);
    fprintf(stderr, "ok\n");
    return 0;
}
"#;

#[test]
fn dsound_resamples_a_secondary_buffer_at_another_rate_than_the_device() {
    let stderr = run_dsound_c_harness(C_DSOUND_RATE_HARNESS, "ss_dsound_rate");
    assert!(
        stderr.ends_with("ok\n"),
        "the rate harness did not finish:\nstderr:\n{stderr}"
    );
}

/// The OpenGL bridge (ss_opengl.c, Issue #2516): the WGL contexts, the state calls as command records, and the frame SwapBuffers publishes.
/// Each suite runs in its own process, because the bridge keeps its state in statics.
const C_OPENGL_HARNESS: &str = r#"
#include <pthread.h>
#include <sched.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#include "ss_runtime.h"
#include "ss_xmm.h"
#include "ss_opengl.h"
#include "ss_modules.h"
#include "ss_gdc.h"
#include "ss_win.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

uint64_t R[16];
ss_eflags FL;
ss_xmm X[16];

#define DC1 0x1000u
#define DC2 0x1001u
#define DC3 0x1002u
#define CTX_BASE 0x6000u
#define GL_INVALID_ENUM_ 0x0500u
#define GL_INVALID_VALUE_ 0x0501u

static uint8_t pfd[40];
static int surface_fixture;

int ss_gdc_dc_info(uint64_t dc, ss_gdc_info *out) {
    if (dc < DC1 || dc > DC3) return 0;
    memset(out, 0, sizeof *out);
    out->hwnd = dc + 0x2000u;
    return 1;
}

int ss_win_dc_query(uint64_t hwnd, ss_win_dcq *out) {
    if (hwnd < DC1 + 0x2000u || hwnd > DC3 + 0x2000u) return 0;
    memset(out, 0, sizeof *out);
    if (surface_fixture) {
        out->root_lid = 7;
        out->org_x = 10;
        out->org_y = 12;
        out->cx = 80;
        out->cy = 40;
        out->clip_l = 15;
        out->clip_t = 20;
        out->clip_r = 75;
        out->clip_b = 51;
        out->visible = 1;
    }
    return 1;
}

static void set_pfd(void) {
    memset(pfd, 0, sizeof pfd);
    pfd[0] = 40;
    pfd[4] = 0x04 | 0x20;
    pfd[9] = 32;
}

static void make_dc(uint64_t hdc) {
    R[1] = hdc;
    R[2] = 1;
    R[8] = (uint64_t)(uintptr_t)pfd;
    ss_imp_SetPixelFormat();
    CHECK(R[0] == 1u);
}

static uint64_t make_ctx(uint64_t hdc) {
    R[1] = hdc;
    ss_imp_wglCreateContext();
    return R[0];
}

static int make_current(uint64_t hdc, uint64_t ctx) {
    R[1] = hdc;
    R[2] = ctx;
    ss_imp_wglMakeCurrent();
    return (int)R[0];
}

static uint64_t swap(uint64_t hdc) {
    R[1] = hdc;
    ss_imp_SwapBuffers();
    return R[0];
}

static uint32_t get_error(void) {
    ss_imp_glGetError();
    return (uint32_t)R[0];
}

static void args(uint64_t a1, uint64_t a2, uint64_t a8, uint64_t a9) {
    R[1] = a1;
    R[2] = a2;
    R[8] = a8;
    R[9] = a9;
}

/* Inspect the native producer links; the public wire links are wasm32 addresses. A freed node is filled with a pattern, so a reader that
 * still holds a node the producer freed early fails its checks instead of reading the old bytes. */
#include <malloc.h>
static void test_free(void *p) {
    if (p) memset(p, 0xDB, malloc_usable_size(p));
    free(p);
}
#define free(p) test_free(p)
#include "ss_opengl.c"
#undef free

/* The guest thread (ss_thread.c slot) the calls are made for; the suites switch it to act as another thread. Defined after the include, so
 * ss_opengl.c sees only the weak declaration of ss_thread.h. */
static unsigned harness_slot;
unsigned ss_thread_current(void) { return harness_slot; }
static int notices;
static const char *last_notice;
/* The notice's modal loop runs guest window procedures, and ss_call_guest does not preserve R[0]: the stub writes it the same way. */
static int notice_runs_guest;
void ss_msgbox_notice(const char *text) {
    notices++;
    last_notice = text;
    if (notice_runs_guest) R[0] = 0xdeadbeefu;
}

static uint64_t current_context(void) {
    ss_imp_wglGetCurrentContext();
    return R[0];
}

static void suite_thread_exit(void) {
    uint64_t c1, c2;

    set_pfd();
    make_dc(DC1);
    c1 = make_ctx(DC1);
    c2 = make_ctx(DC1);
    CHECK(make_current(DC1, c1) == 1);
    harness_slot = 1;
    CHECK(make_current(DC1, c2) == 1 && current_context() == c2);
    ss_gl_cleanup_thread(1);
    CHECK(current_context() == 0u);
    R[1] = c2;
    ss_imp_wglDeleteContext();
    CHECK(R[0] == 1u);
    harness_slot = 0;
    CHECK(current_context() == c1);
    printf("ok thread-exit\n");
}

#define THREAD_FRAMES 3000u
#define STALL_AFTER 10u
#define PRODUCE_LIMIT 4000000u

/* Only the producer thread touches the GL state (the stream owner is its tid); the reader reads frames and queue words through atomics. */
static struct gl_batch *first_seen;
static uint32_t produced_last;

static void produce_setup(void) {
    set_pfd();
    make_dc(DC1);
    CHECK(make_current(DC1, make_ctx(DC1)) == 1);
}

static void *produce_frames(void *arg) {
    uint32_t k;
    (void)arg;
    produce_setup();
    for (k = 1; k <= THREAD_FRAMES; k++) {
        args(k, 0, 4, 4);
        ss_imp_glViewport();
        CHECK(swap(DC1) == 1u);
        if (k == 1) __atomic_store_n(&first_seen, first_batch, __ATOMIC_RELEASE);
    }
    return NULL;
}

static void *produce_until_failed(void *arg) {
    uint32_t k;
    (void)arg;
    produce_setup();
    for (k = 1; k <= PRODUCE_LIMIT; k++) {
        args(k, 0, 4, 4);
        ss_imp_glViewport();
        swap(DC1);
        if (__atomic_load_n(&queue.failed, __ATOMIC_ACQUIRE)) break;
        if (k == 1) __atomic_store_n(&first_seen, first_batch, __ATOMIC_RELEASE);
    }
    CHECK(k <= PRODUCE_LIMIT);
    __atomic_store_n(&produced_last, sequence, __ATOMIC_RELEASE);
    return NULL;
}

static void check_frame(const struct gl_batch *b, uint32_t gen) {
    CHECK(b->frame.magic == SS_GL_FRAME_MAGIC && b->frame.version == SS_GL_FRAME_VERSION);
    CHECK(b->frame.gen == gen);
    if (gen > 1) CHECK(b->frame.ring[1] == gen);
    CHECK(b->frame.ring[b->frame.words - 1u] == 0x01000008u);
}

static struct gl_batch *wait_first(void) {
    struct gl_batch *b;
    while ((b = __atomic_load_n(&first_seen, __ATOMIC_ACQUIRE)) == NULL) sched_yield();
    return b;
}

static void wait_next(struct gl_batch *b) {
    while (__atomic_load_n(&b->frame.next, __ATOMIC_ACQUIRE) == 0) sched_yield();
}

static void suite_threads(void) {
    pthread_t producer;
    struct gl_batch *b;
    uint32_t expect;

    alarm(120);
    CHECK(pthread_create(&producer, NULL, produce_frames, NULL) == 0);
    b = wait_first();
    for (expect = 1;; expect++) {
        check_frame(b, expect);
        __atomic_store_n(&queue.acknowledged, expect, __ATOMIC_RELEASE);
        if (expect == THREAD_FRAMES) break;
        wait_next(b);
        b = b->next;
    }
    CHECK(pthread_join(producer, NULL) == 0);
    CHECK(queue.failed == 0u && last_batch->frame.gen == THREAD_FRAMES);
    printf("ok threads\n");
}

static void suite_stall(void) {
    pthread_t producer;
    struct gl_batch *b;
    uint32_t expect, last;

    alarm(120);
    CHECK(pthread_create(&producer, NULL, produce_until_failed, NULL) == 0);
    b = wait_first();
    for (expect = 1; expect <= STALL_AFTER; expect++) {
        check_frame(b, expect);
        __atomic_store_n(&queue.acknowledged, expect, __ATOMIC_RELEASE);
        if (expect < STALL_AFTER) {
            wait_next(b);
            b = b->next;
        }
    }
    while ((last = __atomic_load_n(&produced_last, __ATOMIC_ACQUIRE)) == 0) sched_yield();
    CHECK(pthread_join(producer, NULL) == 0);
    CHECK(queue.failed == 1u && last > STALL_AFTER && queue.acknowledged == STALL_AFTER);
    for (expect = STALL_AFTER + 1; expect <= last; expect++) {
        b = b->next;
        CHECK(b != NULL);
        check_frame(b, expect);
    }
    CHECK(b == last_batch && b->frame.next == 0u);
    printf("ok stall %u\n", (unsigned)last);
}

static uint32_t lease_step;

static void *produce_leased_upload(void *arg) {
    uint32_t buf, source = 0x7a5b3c1du;
    (void)arg;
    produce_setup();
    args(1, (uintptr_t)&buf, 0, 0);
    ss_imp_glGenBuffers();
    args(0x8892, buf, 0, 0);
    ss_imp_glBindBuffer();
    args(0x8892, sizeof source, (uintptr_t)&source, 0x88e4);
    ss_imp_glBufferData();
    CHECK(swap(DC1) == 1u);
    __atomic_store_n(&first_seen, first_batch, __ATOMIC_RELEASE);
    CHECK(swap(DC1) == 1u);
    while (__atomic_load_n(&queue.acknowledged, __ATOMIC_ACQUIRE) < 2u) sched_yield();
    CHECK(swap(DC1) == 1u);
    CHECK(first_batch->frame.gen == 2u && retired_batches != NULL && retired_batches->frame.gen == 1u);
    __atomic_store_n(&lease_step, 1u, __ATOMIC_RELEASE);
    while (__atomic_load_n(&lease_step, __ATOMIC_ACQUIRE) < 2u) sched_yield();
    CHECK(swap(DC1) == 1u);
    CHECK(retired_batches == NULL);
    return NULL;
}

static void lease_frame(struct gl_batch *b, uint32_t gen) {
    CHECK(b->frame.gen == gen);
    __atomic_store_n(&b->frame.leased, 1u, __ATOMIC_RELEASE);
    __atomic_store_n(&queue.acknowledged, gen, __ATOMIC_RELEASE);
}

/* Each acknowledged frame is leased, so its trimmed node is retired and keeps its 16 MiB charged to the backlog. The fourth frame does not fit in
 * SS_GL_BACKLOG_BYTES and the stream stops. Releasing the leases then frees the retired nodes and returns their bytes. */
static void suite_lease_budget(void) {
    static uint8_t data[SS_GL_PAYLOAD_BYTES];
    uint32_t buffer;
    alarm(120);
    produce_setup();
    args(1, (uintptr_t)&buffer, 0, 0);
    ss_imp_glGenBuffers();
    args(0x8892, buffer, 0, 0);
    ss_imp_glBindBuffer();
    for (unsigned k = 1; k <= 4; k++) {
        args(0x8892, sizeof data, (uintptr_t)data, 0x88e4);
        ss_imp_glBufferData();
        if (k < 4) {
            CHECK(swap(DC1) == 1u);
            lease_frame(last_batch, k);
        } else CHECK(swap(DC1) == 0u);
    }
    CHECK(queue.failed == 1u && notices == 1);
    CHECK(retired_batches != NULL && retired_batches->frame.gen == 2u && retired_batches->next != NULL);
    CHECK(retired_batches->next->frame.gen == 1u && retired_batches->next->next == NULL);
    CHECK(backlog >= 3u * SS_GL_PAYLOAD_BYTES && backlog <= SS_GL_BACKLOG_BYTES);
    for (struct gl_batch *b = retired_batches; b; b = b->next)
        __atomic_store_n(&b->frame.leased, 0u, __ATOMIC_RELEASE);
    __atomic_fetch_add(&queue.release_epoch, 1u, __ATOMIC_RELEASE);
    CHECK(publish_frame(0) == 0);
    CHECK(retired_batches == NULL && backlog == last_batch->cost);
    printf("ok lease-budget\n");
}

static void suite_lease(void) {
    pthread_t producer;
    uint32_t saved;
    alarm(120);
    CHECK(pthread_create(&producer, NULL, produce_leased_upload, NULL) == 0);
    struct gl_batch *b = wait_first();
    CHECK(b->frame.leased == 0u && b->frame.cost == b->cost && b->frame.payload_bytes == sizeof saved);
    __atomic_store_n(&b->frame.leased, 1u, __ATOMIC_RELEASE);
    wait_next(b);
    __atomic_store_n(&queue.acknowledged, 2u, __ATOMIC_RELEASE);
    while (__atomic_load_n(&lease_step, __ATOMIC_ACQUIRE) < 1u) sched_yield();
    memcpy(&saved, b->payload, sizeof saved);
    CHECK(saved == 0x7a5b3c1du);
    __atomic_store_n(&b->frame.leased, 0u, __ATOMIC_RELEASE);
    __atomic_fetch_add(&queue.release_epoch, 1u, __ATOMIC_RELEASE);
    __atomic_store_n(&lease_step, 2u, __ATOMIC_RELEASE);
    CHECK(pthread_join(producer, NULL) == 0);
    printf("ok lease\n");
}

const ss_resp_entry ss_resp_table[] = {
    { "opengl32.dll", "glGenBuffers", UINT64_C(0x7ff900001234), ss_imp_glGenBuffers },
    { "opengl32.dll", "wglSwapIntervalEXT", UINT64_C(0x7ff900002000), ss_imp_wglSwapIntervalEXT },
    { "opengl32.dll", "wglChoosePixelFormatARB", UINT64_C(0x7ff900002001), ss_imp_wglChoosePixelFormatARB },
    { "opengl32.dll", "wglCreateContextAttribsARB", UINT64_C(0x7ff900002002), ss_imp_wglCreateContextAttribsARB },
};
const uint64_t ss_resp_count = sizeof ss_resp_table / sizeof ss_resp_table[0];

static const ss_gl_frame *ss_gl_frame_state(void) {
    return last_batch ? &last_batch->frame : NULL;
}

static const ss_gl_frame *ss_gl_frame_at(uint32_t gen) {
    for (const struct gl_batch *b = first_batch; b; b = b->next)
        if (b->frame.gen == gen) return &b->frame;
    return NULL;
}

static void suite_lifecycle(void) {
    uint64_t c1, c2;

    set_pfd();
    args(DC1, (uint64_t)(uintptr_t)pfd, 0, 0);
    ss_imp_ChoosePixelFormat();
    CHECK(R[0] == 1u);
    args(0, (uint64_t)(uintptr_t)pfd, 0, 0);
    ss_imp_ChoosePixelFormat();
    CHECK(R[0] == 0u);
    pfd[0] = 39;
    args(DC1, (uint64_t)(uintptr_t)pfd, 0, 0);
    ss_imp_ChoosePixelFormat();
    CHECK(R[0] == 0u);
    pfd[0] = 40;

    CHECK(make_ctx(DC1) == 0u);
    make_dc(DC1);
    args(DC1, 1, (uint64_t)(uintptr_t)pfd, 0);
    ss_imp_SetPixelFormat();
    CHECK(R[0] == 0u);

    c1 = make_ctx(DC1);
    c2 = make_ctx(DC1);
    CHECK(c1 == CTX_BASE && c2 == CTX_BASE + 1u);
    CHECK(make_current(DC1, c1) == 1);
    ss_imp_wglGetCurrentContext();
    CHECK(R[0] == c1);
    CHECK(make_current(DC2, c1) == 0);
    ss_imp_wglGetCurrentContext();
    CHECK(R[0] == c1);

    args(c1, c1, 0, 0);
    ss_imp_wglShareLists();
    CHECK(R[0] == 0u);
    args(c1, c2, 0, 0);
    ss_imp_wglShareLists();
    CHECK(R[0] == 1u);
    args(c1, c2, 0, 0);
    ss_imp_wglShareLists();
    CHECK(R[0] == 0u);
    args(c2, c1, 0, 0);
    ss_imp_wglShareLists();
    CHECK(R[0] == 0u);
    args(c1, CTX_BASE + 5u, 0, 0);
    ss_imp_wglShareLists();
    CHECK(R[0] == 0u);

    R[1] = (uintptr_t)"glGenBuffers";
    ss_imp_wglGetProcAddress();
    CHECK(R[0] == ss_resp_table[0].va);
    R[1] = (uintptr_t)"glUnknown";
    ss_imp_wglGetProcAddress();
    CHECK(R[0] == 0u);

    CHECK(swap(DC1) == 1u);
    CHECK(ss_gl_frame_state()->words == 8u && ss_gl_frame_state()->dc_lo == DC1);
    CHECK(ss_gl_frame_state()->ring[0] == 0x01000023u && ss_gl_frame_state()->ring[1] == 0x02000023u);
    CHECK(ss_gl_frame_state()->ring[2] == 0x0102000Au && ss_gl_frame_state()->ring[3] == DC1 && ss_gl_frame_state()->ring[4] == 0u);
    CHECK(ss_gl_frame_state()->ring[5] == 0x0201000Bu && ss_gl_frame_state()->ring[6] == 1u);
    CHECK(ss_gl_frame_state()->ring[7] == 0x01000008u);
    CHECK(swap(0) == 0u);
    CHECK(swap(DC2) == 0u);

    make_dc(DC3);
    CHECK(make_current(DC3, c1) == 1);
    CHECK(swap(DC1) == 1u);
    CHECK(ss_gl_frame_state()->words == 4u && ss_gl_frame_state()->ring[0] == 0x0102000Au);
    CHECK(ss_gl_frame_state()->ring[1] == DC3 && ss_gl_frame_state()->ring[2] == 0u && ss_gl_frame_state()->ring[3] == 0x00000008u);
    CHECK(swap(DC3) == 1u);
    CHECK(ss_gl_frame_state()->dc_lo == DC3 && ss_gl_frame_state()->words == 1u);
    CHECK(ss_gl_frame_state()->ring[0] == 0x01000008u);

    R[1] = c1;
    ss_imp_wglDeleteContext();
    CHECK(R[0] == 1u);
    CHECK(ss_gl_frame_state()->words == 1u && ss_gl_frame_state()->ring[0] == 0x01000009u);
    ss_imp_wglGetCurrentContext();
    CHECK(R[0] == 0u);
    R[1] = c1;
    ss_imp_wglDeleteContext();
    CHECK(R[0] == 0u);
    CHECK(make_current(0, 0) == 1);
    R[1] = (uintptr_t)"glGenBuffers";
    ss_imp_wglGetProcAddress();
    CHECK(R[0] == 0u);
    CHECK(swap(DC1) == 1u);
    CHECK(ss_gl_frame_state()->words == 1u && ss_gl_frame_state()->ring[0] == 0x00000008u);
    printf("ok lifecycle\n");
}

static void suite_record(void) {
    static const uint32_t want[] = {
        0x01000023u,
        0x0102000Au, 0x1000u, 0u,
        0x01040001u, 1u, 2u, 3u, 4u,
        0x01040002u, 5u, 6u, 7u, 8u,
        0x01040003u, 0x3F000000u, 0x3F800000u, 0u, 0x3F800000u,
        0x01010004u, 0x4100u,
        0x01010005u, 0x0BE2u,
        0x01010006u, 0x0C11u,
        0x01020007u, 0x0302u, 0x0303u,
        0x01000008u,
    };
    const ss_gl_frame *f;
    size_t i;
    uint64_t c1;

    set_pfd();
    make_dc(DC1);
    c1 = make_ctx(DC1);
    CHECK(make_current(DC1, c1) == 1);

    args(1, 2, 3, 4);
    ss_imp_glViewport();
    args(5, 6, 7, 8);
    ss_imp_glScissor();
    ss_imp_glScissor(); /* unchanged raster state does not create a new replay record */
    X[0].f32[0] = 0.5f;
    X[1].f32[0] = 2.0f;
    X[2].f32[0] = -1.0f;
    X[3].f32[0] = 1.0f;
    ss_imp_glClearColor();
    R[1] = 0x4100u;
    ss_imp_glClear();
    R[1] = 0x0BE2u;
    ss_imp_glEnable();
    R[1] = 0x0C11u;
    ss_imp_glDisable();
    R[1] = 0x0302u;
    R[2] = 0x0303u;
    ss_imp_glBlendFunc();
    CHECK(get_error() == 0u);
    CHECK(swap(DC1) == 1u);

    f = ss_gl_frame_state();
    CHECK(f->magic == SS_GL_FRAME_MAGIC && f->version == SS_GL_FRAME_VERSION);
    CHECK(f->gen == 1u);
    CHECK(f->dc_lo == DC1 && f->dc_hi == 0u);
    CHECK(f->words == sizeof want / sizeof want[0]);
    for (i = 0; i < sizeof want / sizeof want[0]; i++) CHECK(f->ring[i] == want[i]);

    R[1] = 0x0100u;
    ss_imp_glClear();
    CHECK(swap(DC1) == 1u);
    f = ss_gl_frame_state();
    CHECK(f->gen == 2u && f->words == 3u);
    CHECK(f->ring[0] == 0x01010004u && f->ring[1] == 0x0100u && f->ring[2] == 0x01000008u);

    CHECK(swap(DC1) == 1u);
    f = ss_gl_frame_state();
    CHECK(f->gen == 3u && f->words == 1u && f->ring[0] == 0x01000008u);
    printf("ok record\n");
}

static void suite_errors(void) {
    const ss_gl_frame *f;
    uint64_t c1;

    set_pfd();
    make_dc(DC1);
    c1 = make_ctx(DC1);

    args(0, 0, 4, 4);
    ss_imp_glViewport();
    R[1] = 0x4000u;
    ss_imp_glClear();
    CHECK(get_error() == 0u);

    CHECK(make_current(DC1, c1) == 1);
    args(0, 0, (uint64_t)-1, 4);
    ss_imp_glViewport();
    CHECK(get_error() == GL_INVALID_VALUE_);
    CHECK(get_error() == 0u);
    args(0, 0, 4, (uint64_t)-1);
    ss_imp_glScissor();
    CHECK(get_error() == GL_INVALID_VALUE_);
    R[1] = 0x0001u;
    ss_imp_glClear();
    CHECK(get_error() == GL_INVALID_VALUE_);
    R[1] = 0x1234u;
    ss_imp_glEnable();
    CHECK(get_error() == GL_INVALID_ENUM_);
    R[1] = 0x1234u;
    ss_imp_glDisable();
    CHECK(get_error() == GL_INVALID_ENUM_);
    R[1] = 0x0303u;
    R[2] = 0x0306u;
    ss_imp_glBlendFunc();
    CHECK(get_error() == GL_INVALID_ENUM_);
    R[1] = 0x0303u;
    R[2] = 0x9999u;
    ss_imp_glBlendFunc();
    CHECK(get_error() == GL_INVALID_ENUM_);
    R[1] = 0x0300u;
    R[2] = 0x0303u;
    ss_imp_glBlendFunc();
    CHECK(get_error() == GL_INVALID_ENUM_);
    R[1] = 0x0301u;
    R[2] = 0x0303u;
    ss_imp_glBlendFunc();
    CHECK(get_error() == GL_INVALID_ENUM_);
    R[1] = 0x0306u;
    R[2] = 0x0303u;
    ss_imp_glBlendFunc();
    CHECK(get_error() == 0u);
    R[1] = 0x0308u;
    R[2] = 0x0305u;
    ss_imp_glBlendFunc();
    CHECK(get_error() == 0u);
    R[1] = 0x0DE1u;
    ss_imp_glEnable();
    CHECK(get_error() == 0u);
    R[1] = 0x1234u;
    ss_imp_glGetString();
    CHECK(R[0] == 0u);
    CHECK(get_error() == GL_INVALID_ENUM_);
    R[1] = 0x1F00u;
    ss_imp_glGetString();
    CHECK(R[0] != 0u);

    CHECK(swap(DC1) == 1u);
    f = ss_gl_frame_state();
    CHECK(f->words == 13u && f->ring[0] == 0x01000023u);
    CHECK(f->ring[1] == 0x0102000Au && f->ring[2] == DC1 && f->ring[3] == 0u);
    CHECK(f->ring[4] == 0x01020007u && f->ring[5] == 0x0306u && f->ring[6] == 0x0303u);
    CHECK(f->ring[7] == 0x01020007u && f->ring[8] == 0x0308u && f->ring[9] == 0x0305u);
    CHECK(f->ring[10] == 0x01010005u && f->ring[11] == 0x0DE1u && f->ring[12] == 0x01000008u);
    printf("ok errors\n");
}

static void suite_queue(void) {
    const ss_gl_frame *f;
    uint64_t c1;
    uint32_t k;

    CHECK(ss_gl_frame_at(0) == NULL && ss_gl_frame_at(1) == NULL);
    set_pfd();
    make_dc(DC1);
    c1 = make_ctx(DC1);
    CHECK(make_current(DC1, c1) == 1);
    for (k = 1; k <= 8; k++) {
        args(k, 0, 4, 4);
        ss_imp_glViewport();
        CHECK(swap(DC1) == 1u);
    }
    f = ss_gl_frame_state();
    CHECK(f->gen == 8u && f->words == 6u && f->ring[1] == 8u);
    ss_gl_queue *q = (ss_gl_queue *)ss_gl_queue_state();
    CHECK(q->head == (uint32_t)(uintptr_t)ss_gl_frame_at(1));
    CHECK(ss_gl_frame_at(0) == NULL && ss_gl_frame_at(9) == NULL);
    for (k = 1; k <= 8; k++) {
        f = ss_gl_frame_at(k);
        CHECK(f != NULL && f->gen == k && f->ring[k == 1 ? 5 : 1] == k);
        CHECK(f->next == (uint32_t)(uintptr_t)ss_gl_frame_at(k + 1));
    }
    __atomic_store_n(&q->acknowledged, 6u, __ATOMIC_RELEASE);
    CHECK(swap(DC1) == 1u);
    CHECK(ss_gl_frame_at(5) == NULL && ss_gl_frame_at(6) != NULL && ss_gl_frame_at(9) != NULL);
    CHECK(q->head == (uint32_t)(uintptr_t)ss_gl_frame_at(6));
    printf("ok queue\n");
}

static void suite_delete(void) {
    uint64_t c1, c2;
    const ss_gl_frame *f;
    uint32_t i;

    set_pfd();
    make_dc(DC1);
    c1 = make_ctx(DC1);
    c2 = make_ctx(DC1);
    CHECK(make_current(DC1, c1) == 1);
    R[1] = 0x4000u;
    for (i = 0; i < 2043u; i++) ss_imp_glClear();
    args(0x0302u, 0x0303u, 0, 0);
    ss_imp_glBlendFunc();
    R[1] = c1;
    ss_imp_wglDeleteContext();
    CHECK(R[0] == 1u);
    f = ss_gl_frame_state();
    CHECK(f->words == SS_GL_BATCH_WORDS - 1u);
    CHECK(f->ring[f->words - 1u] == 0x01000009u);

    R[1] = c2;
    ss_imp_wglDeleteContext();
    CHECK(R[0] == 1u);
    f = ss_gl_frame_state();
    CHECK(f->gen == 2u && f->words == 1u && f->ring[0] == 0x02000009u);
    CHECK(make_ctx(DC1) == c1 && make_ctx(DC1) == c2);
    CHECK(swap(DC1) == 1u);
    f = ss_gl_frame_state();
    CHECK(f->gen == 3u && f->words == 3u);
    CHECK(f->ring[0] == 0x01000023u && f->ring[1] == 0x02000023u && f->ring[2] == 0x00000008u);
    printf("ok delete\n");
}

static void suite_spill(void) {
    const ss_gl_frame *f;
    uint32_t i;

    set_pfd();
    make_dc(DC1);
    CHECK(make_current(DC1, make_ctx(DC1)) == 1);
    R[1] = 0x4000u;
    for (i = 0; i < 2050u; i++) ss_imp_glClear();
    args(0, 0, 4, 4);
    ss_imp_glViewport();
    CHECK(swap(DC1) == 1u);
    f = ss_gl_frame_state();
    CHECK(f->gen == 2u && f->words == 14u && f->ring[13] == 0x01000008u);
    f = ss_gl_frame_at(1u);
    CHECK(f->words == SS_GL_BATCH_WORDS && f->dc_lo == 0u && f->ring[f->words - 1u] == 0x4000u);
    CHECK(get_error() == 0u);
}

static void suite_exhaustion(void) {
    static uint8_t data[SS_GL_PAYLOAD_BYTES];
    uint32_t buffer;
    set_pfd();
    make_dc(DC1);
    CHECK(make_current(DC1, make_ctx(DC1)) == 1);
    args(1, (uintptr_t)&buffer, 0, 0);
    ss_imp_glGenBuffers();
    args(0x8892, buffer, 0, 0);
    ss_imp_glBindBuffer();
    for (unsigned k = 1; k <= 4; k++) {
        args(0x8892, sizeof data, (uintptr_t)data, 0x88e4);
        ss_imp_glBufferData();
        CHECK(swap(DC1) == (k < 4));
    }
    const ss_gl_queue *q = ss_gl_queue_state();
    CHECK(__atomic_load_n(&q->failed, __ATOMIC_ACQUIRE) == 1u);
    CHECK(get_error() == 0x0505u);
    CHECK(notices == 1);
    CHECK(swap(DC1) == 0u && ss_gl_frame_at(4) == NULL && notices == 1);
    CHECK(ss_gl_frame_at(1)->payload_bytes == sizeof data && ss_gl_frame_at(3)->next == 0);
}

static void suite_notice(void) {
    ss_gl_queue *q = (ss_gl_queue *)ss_gl_queue_state();
    notice_runs_guest = 1;
    set_pfd();
    make_dc(DC1);
    CHECK(make_current(DC1, make_ctx(DC1)) == 1);
    args(0, 0, 4, 4);
    ss_imp_glViewport();
    CHECK(swap(DC1) == 1u && notices == 0);
    __atomic_fetch_add(&q->reader_lost, 1u, __ATOMIC_RELEASE);
    CHECK(swap(DC1) == 1u && notices == 1 && last_notice == notice_lost);
    CHECK(swap(DC1) == 1u && notices == 1);
    __atomic_fetch_add(&q->reader_lost, 1u, __ATOMIC_RELEASE);
    CHECK(swap(DC1) == 1u && notices == 2 && last_notice == notice_lost);
    __atomic_store_n(&q->failed, 1u, __ATOMIC_RELEASE);
    CHECK(swap(DC1) == 0u && notices == 3 && last_notice == notice_failed);
    CHECK(swap(DC1) == 0u && notices == 3);
    printf("ok notice\n");
}

/* The index of the first record with opcode op in the frame, or -1 when there is none. */
static int record_index(const ss_gl_frame *f, uint32_t op) {
    int n = 0;
    for (uint32_t i = 0; i < f->words;) {
        uint32_t h = f->ring[i++], count = (h >> SS_GL_RECORD_ARGC_SHIFT) & 0xffu;
        CHECK(count <= f->words - i);
        if ((h & 0xffffu) == op) return n;
        i += count;
        n++;
    }
    return -1;
}

/* A window that appears after wglMakeCurrent, with no SwapBuffers in between, gets its SURFACE record before the first clear drawn into it. */
static void suite_surface_order(void) {
    const ss_gl_frame *f;
    set_pfd();
    make_dc(DC1);
    surface_fixture = 0;
    CHECK(make_current(DC1, make_ctx(DC1)) == 1);
    surface_fixture = 1;
    R[1] = 0x4000u;
    ss_imp_glClear();
    CHECK(swap(DC1) == 1u);
    f = ss_gl_frame_state();
    CHECK(record_index(f, SS_GL_OP_SURFACE) >= 0);
    CHECK(record_index(f, SS_GL_OP_SURFACE) < record_index(f, SS_GL_OP_CLEAR));
    CHECK(record_index(f, SS_GL_OP_CLEAR) >= 0);
    printf("ok surface-order\n");
}

static void suite_upload_spill(void) {
    uint32_t buffer, input = 42u;
    set_pfd();
    make_dc(DC1);
    CHECK(make_current(DC1, make_ctx(DC1)) == 1);
    args(1, (uintptr_t)&buffer, 0, 0);
    ss_imp_glGenBuffers();
    args(0x8892, buffer, 0, 0);
    ss_imp_glBindBuffer();
    R[1] = 0x4000u;
    for (uint32_t i = 0; i < 2041u; i++) ss_imp_glClear();
    args(0x8892, sizeof input, (uintptr_t)&input, 0x88e4);
    ss_imp_glBufferData();
    input = 99u;
    CHECK(swap(DC1) == 1u);
    CHECK(first_batch != last_batch && first_batch->frame.words == 4093u && first_batch->frame.payload_bytes == 0u);
    const ss_gl_frame *f = ss_gl_frame_state();
    CHECK(f->gen == 2u && f->words == 6u && f->payload_bytes == sizeof input);
    CHECK(f->ring[0] == 0x01040010u && f->ring[4] == 0u && f->ring[5] == 0x01000008u);
    uint32_t copied;
    memcpy(&copied, last_batch->payload, sizeof copied);
    CHECK(copied == 42u && get_error() == 0u);
}

static const uint32_t *find_record(const ss_gl_frame *f, uint32_t op, uint32_t n) {
    for (uint32_t i = 0; i < f->words;) {
        uint32_t h = f->ring[i++], count = (h >> SS_GL_RECORD_ARGC_SHIFT) & 0xffu;
        CHECK(count <= f->words - i);
        if ((h & 0xffffu) == op) { CHECK(count == n); return f->ring + i; }
        i += count;
    }
    CHECK(0);
    return NULL;
}

static void suite_programmable(void) {
    uint32_t buf = 0, tex = 0, shader, program, loc, vp[4] = {0};
    uint64_t stack[10] = {0};
    const uint32_t vertices[3] = {1, 2, 3};
    const char *source[2] = {"void main()", "{}"};
    int32_t source_len[2] = {11, -1};
    const ss_gl_frame *f;
    const uint32_t *a;

    surface_fixture = 1;
    set_pfd();
    make_dc(DC1);
    CHECK(make_current(DC1, make_ctx(DC1)) == 1);
    args(0x8892, sizeof vertices, (uintptr_t)vertices, 0x88e4);
    ss_imp_glBufferData();
    CHECK(get_error() == 0x0502u);
    args(1, (uintptr_t)&buf, 0, 0);
    ss_imp_glGenBuffers();
    CHECK(buf != 0);
    args(0x8892, buf, 0, 0);
    ss_imp_glBindBuffer();
    args(0x8892, sizeof vertices, (uintptr_t)vertices, 0x88e4);
    ss_imp_glBufferData();

    R[1] = 0x8b31;
    ss_imp_glCreateShader();
    shader = (uint32_t)R[0];
    args(shader, 2, (uintptr_t)source, (uintptr_t)source_len);
    ss_imp_glShaderSource();
    ss_imp_glCompileShader();
    ss_imp_glCreateProgram();
    program = (uint32_t)R[0];
    CHECK(shader != 0 && program != 0 && shader != program);
    args(program, shader, 0, 0);
    ss_imp_glAttachShader();
    ss_imp_glLinkProgram();
    ss_imp_glUseProgram();
    R[2] = (uintptr_t)"color";
    ss_imp_glGetUniformLocation();
    loc = (uint32_t)R[0];
    CHECK(loc != UINT32_MAX);
    R[1] = loc;
    R[4] = (uintptr_t)stack;
    X[1].f32[0] = 1.0f;
    X[2].f32[0] = 0.5f;
    X[3].f32[0] = 0.25f;
    stack[5] = 0x3f800000u;
    ss_imp_glUniform4f();

    args(1, (uintptr_t)&tex, 0, 0);
    ss_imp_glGenTextures();
    CHECK(tex != 0 && tex != buf);
    args(0xde1, tex, 0, 0);
    ss_imp_glBindTexture();
    args(0xde1, 0, 0x1908, 1);
    stack[5] = 2; stack[6] = 0; stack[7] = 0x1908; stack[8] = 0x1401; stack[9] = (uintptr_t)vertices;
    ss_imp_glTexImage2D();
    args(0xde1, 0, 0, 0);
    stack[5] = 1; stack[6] = 1;
    ss_imp_glTexSubImage2D();
    /* a packed type takes its own format: 5_6_5 is RGB only, 4_4_4_4 is RGBA only; a mismatch is INVALID_OPERATION and records nothing */
    args(0xde1, 0, 0x1908, 1);
    stack[5] = 1; stack[6] = 0; stack[7] = 0x1908; stack[8] = 0x8363; stack[9] = (uintptr_t)vertices;
    ss_imp_glTexImage2D();
    CHECK(get_error() == 0x0502u);
    stack[7] = 0x1907; stack[8] = 0x8033;
    ss_imp_glTexImage2D();
    CHECK(get_error() == 0x0502u);
    /* GL_MAX_TEXTURE_SIZE is 8192 (glGetIntegerv): a larger texture is INVALID_VALUE and records nothing */
    args(0xde1, 0, 0x1908, 8193);
    stack[5] = 1; stack[6] = 0; stack[7] = 0x1908; stack[8] = 0x1401; stack[9] = (uintptr_t)vertices;
    ss_imp_glTexImage2D();
    CHECK(get_error() == 0x0501u);
    args(0xde1, 0x2801, 0x2600, 0);
    ss_imp_glTexParameteri();
    args(0, 3, 0x1406, 0);
    stack[5] = 12; stack[6] = 4;
    ss_imp_glVertexAttribPointer();
    ss_imp_glEnableVertexAttribArray();
    args(0x8893, buf, 0, 0);
    ss_imp_glBindBuffer();
    args(4, 3, 0x1403, 8);
    ss_imp_glDrawElements();
    args(4, 0, 3, 0);
    ss_imp_glDrawArrays();

    args(-3, 2, 10, 20);
    ss_imp_glViewport();
    args(0xba2, (uintptr_t)vp, 0, 0);
    ss_imp_glGetIntegerv();
    CHECK((int32_t)vp[0] == -3 && vp[1] == 2 && vp[2] == 10 && vp[3] == 20);
    CHECK(get_error() == 0 && swap(DC1) == 1);
    f = ss_gl_frame_state();
    CHECK(f->gen == 1 && f->payload_ptr != 0 && f->payload_bytes == 64);
    a = find_record(f, SS_GL_OP_SURFACE, 10);
    CHECK(a[0] == 7 && a[1] == 10 && a[2] == 12 && a[3] == 80 && a[4] == 40);
    CHECK(a[5] == 15 && a[6] == 20 && a[7] == 75 && a[8] == 51 && a[9] == 1);
    a = find_record(f, SS_GL_OP_BUFFER_DATA, 4);
    CHECK(a[0] == 0x8892 && a[1] == sizeof vertices && a[3] == 0);
    a = find_record(f, SS_GL_OP_SHADER_SOURCE, 3);
    CHECK(a[0] == shader && a[1] == 13 && a[2] == 12);
    a = find_record(f, SS_GL_OP_UNIFORM, 7);
    CHECK(a[0] == loc && a[1] == 0 && a[2] == 4 && a[6] == 36);
    a = find_record(f, SS_GL_OP_TEX_IMAGE, 9);
    CHECK(a[4] == 1 && a[5] == 2 && a[7] == 0x1401 && a[8] == 52);
    a = find_record(f, SS_GL_OP_TEX_SUB_IMAGE, 9);
    CHECK(a[4] == 1 && a[5] == 1 && a[8] == 60);
    a = find_record(f, SS_GL_OP_ATTRIB_POINTER, 6);
    CHECK(a[1] == 3 && a[4] == 12 && a[5] == 4);
    a = find_record(f, SS_GL_OP_DRAW_ELEMENTS, 4);
    CHECK(a[1] == 3 && a[2] == 0x1403 && a[3] == 8);
    a = find_record(f, SS_GL_OP_DRAW_ARRAYS, 3);
    CHECK(a[1] == 0 && a[2] == 3);
}

static void suite_vertex_array(void) {
    static const uint32_t want[] = {
        0x01000023u,
        0x0102000Au, 0x1000u, 0u,
        0x0103000Du, 5u, 1u, 0u,
        0x0103000Du, 5u, 2u, 0u,
        0x0103000Du, 5u, 3u, 0u,
        0x0103000Du, 1u, 4u, 0u,
        0x0102000Fu, 0x8892u, 4u,
        0x01010024u, 2u,
        0x0106001Cu, 0u, 3u, 0x1406u, 0u, 12u, 0u,
        0x0102001Du, 0u, 1u,
        0x01010024u, 0u,
        0x0102000Eu, 5u, 2u,
        0x01010024u, 3u,
        0x0102000Eu, 5u, 3u,
        0x0103000Du, 1u, 5u, 0u,
        0x01010024u, 1u,
        0x0102000Fu, 0x8893u, 5u,
        0x01010024u, 0u,
        0x0102000Fu, 0x8893u, 0u,
        0x01010024u, 1u,
        0x0103000Du, 4u, 6u, 0u,
        0x01010015u, 6u,
        0x0104001Fu, 4u, 3u, 0x1403u, 8u,
        0x0102000Eu, 1u, 5u,
        0x01000008u,
    };
    static uint32_t names[3], buffer, ibo, prog, values[1], junk[2] = {0u, 999u};
    uint64_t stack[10] = {0};
    const ss_gl_frame *f;
    uint64_t c1;
    size_t i;

    set_pfd();
    make_dc(DC1);
    c1 = make_ctx(DC1);
    CHECK(make_current(DC1, c1) == 1);

    args((uint64_t)-1, (uintptr_t)names, 0, 0);
    ss_imp_glGenVertexArrays();
    CHECK(get_error() == GL_INVALID_VALUE_ && names[0] == 0u);
    args(3, (uintptr_t)names, 0, 0);
    ss_imp_glGenVertexArrays();
    CHECK(get_error() == 0u && names[0] == 1u && names[1] == 2u && names[2] == 3u);

    args(names[0], 0, 0, 0);
    ss_imp_glIsVertexArray();
    CHECK(R[0] == 0u);
    args(0x12345u, 0, 0, 0);
    ss_imp_glBindVertexArray();
    CHECK(get_error() == 0x0502u);
    args(1, (uintptr_t)&buffer, 0, 0);
    ss_imp_glGenBuffers();
    args(0x8892u, buffer, 0, 0);
    ss_imp_glBindBuffer();

    args(names[1], 0, 0, 0);
    ss_imp_glBindVertexArray();
    CHECK(get_error() == 0u);
    args(names[1], 0, 0, 0);
    ss_imp_glIsVertexArray();
    CHECK(R[0] == 1u);
    args(0x85B5u, (uintptr_t)values, 0, 0);
    ss_imp_glGetIntegerv();
    CHECK(values[0] == names[1]);
    args(0, 3, 0x1406u, 0);
    R[4] = (uintptr_t)stack;
    stack[5] = 12;
    stack[6] = 0;
    ss_imp_glVertexAttribPointer();
    args(0, 0, 0, 0);
    ss_imp_glEnableVertexAttribArray();
    CHECK(get_error() == 0u);

    args(0, 0, 0, 0);
    ss_imp_glBindVertexArray();
    args(0x85B5u, (uintptr_t)values, 0, 0);
    ss_imp_glGetIntegerv();
    CHECK(values[0] == 0u);
    args(2, (uintptr_t)junk, 0, 0);
    ss_imp_glDeleteVertexArrays();
    CHECK(get_error() == 0u);
    args(1, (uintptr_t)&names[1], 0, 0);
    ss_imp_glDeleteVertexArrays();
    CHECK(get_error() == 0u);
    args(names[1], 0, 0, 0);
    ss_imp_glBindVertexArray();
    CHECK(get_error() == 0x0502u);
    args(names[1], 0, 0, 0);
    ss_imp_glIsVertexArray();
    CHECK(R[0] == 0u);

    args(names[2], 0, 0, 0);
    ss_imp_glBindVertexArray();
    CHECK(get_error() == 0u);
    args(1, (uintptr_t)&names[2], 0, 0);
    ss_imp_glDeleteVertexArrays();
    args(0x85B5u, (uintptr_t)values, 0, 0);
    ss_imp_glGetIntegerv();
    CHECK(values[0] == 0u && get_error() == 0u);

    /* The element array binding belongs to the bound array: names[0] keeps its element buffer across a switch to the default array and back,
     * a draw needs it on the bound array, and deleting the buffer clears it on every array */
    args(1, (uintptr_t)&ibo, 0, 0);
    ss_imp_glGenBuffers();
    args(names[0], 0, 0, 0);
    ss_imp_glBindVertexArray();
    args(0x8893u, ibo, 0, 0);
    ss_imp_glBindBuffer();
    args(0, 0, 0, 0);
    ss_imp_glBindVertexArray();
    args(0x8895u, (uintptr_t)values, 0, 0);
    ss_imp_glGetIntegerv();
    CHECK(values[0] == 0u);
    args(0x8893u, 0, 0, 0);
    ss_imp_glBindBuffer();
    args(names[0], 0, 0, 0);
    ss_imp_glBindVertexArray();
    args(0x8895u, (uintptr_t)values, 0, 0);
    ss_imp_glGetIntegerv();
    CHECK(values[0] == ibo && get_error() == 0u);
    ss_imp_glCreateProgram();
    prog = (uint32_t)R[0];
    args(prog, 0, 0, 0);
    ss_imp_glUseProgram();
    args(4, 3, 0x1403u, 8);
    ss_imp_glDrawElements();
    CHECK(get_error() == 0u);
    args(1, (uintptr_t)&ibo, 0, 0);
    ss_imp_glDeleteBuffers();
    args(0x8895u, (uintptr_t)values, 0, 0);
    ss_imp_glGetIntegerv();
    CHECK(values[0] == 0u);
    args(4, 3, 0x1403u, 8);
    ss_imp_glDrawElements();
    CHECK(get_error() == 0x0502u);

    CHECK(swap(DC1) == 1u);
    f = ss_gl_frame_state();
    CHECK(f->words == sizeof want / sizeof want[0]);
    for (i = 0; i < sizeof want / sizeof want[0]; i++) CHECK(f->ring[i] == want[i]);
    printf("ok vertex-array\n");
}

static uint32_t ring_index(const ss_gl_frame *f, uint32_t header) {
    uint32_t i;
    for (i = 0; i < f->words; i++)
        if (f->ring[i] == header) return i;
    return UINT32_MAX;
}

/* Model the renderer: the guest must publish the request before waiting, including
 * a continuation without SwapBuffers. The individual tests choose the GPU result. */
static uint32_t reply_value, reply_error;
static const char *reply_text;
static int reply_timeout;
static uint32_t query_kind, query_param;
int ss_futex_wait32_sync(uint32_t *word, uint32_t expected, int64_t timeout_ns) {
    CHECK(word == &queue.reply_state && expected == SS_GL_REPLY_PENDING && timeout_ns > 0);
    CHECK(queue.reply_state == expected && queue.query_epoch != 0u);
    const ss_gl_frame *f = ss_gl_frame_state();
    const uint32_t i = ring_index(f, (1u << SS_GL_RECORD_CTX_SHIFT) | (4u << SS_GL_RECORD_ARGC_SHIFT) | SS_GL_OP_QUERY);
    CHECK(i != UINT32_MAX && i + 5 == f->words && f->dc_lo == 0u && f->dc_hi == 0u);
    query_kind = f->ring[i + 1];
    query_param = f->ring[i + 3];
    if (reply_timeout) return 2;
    queue.reply_value = reply_value;
    queue.reply_error = reply_error;
    queue.reply_length = reply_text ? (uint32_t)strlen(reply_text) : 0;
    if (reply_text) memcpy(queue.reply_text, reply_text, queue.reply_length);
    __atomic_store_n(word, SS_GL_REPLY_READY, __ATOMIC_RELEASE);
    __atomic_store_n(&queue.acknowledged, f->gen, __ATOMIC_RELEASE);
    return 0;
}

static void suite_gl_core(void) {
    static const int32_t core[] = {0x2091, 3, 0x2092, 2, 0x9126, 1, 0};
    static const int32_t compat[] = {0x2091, 3, 0x2092, 2, 0x9126, 2, 0};
    static const int32_t latest[] = {0x2091, 2, 0x2092, 1, 0x9126, 2, 0};
    static const int32_t newer[] = {0x2091, 3, 0x2092, 3, 0x9126, 1, 0};
    static const int32_t major4[] = {0x2091, 4, 0x2092, 0, 0};
    static const int32_t badprofile[] = {0x2091, 3, 0x2092, 2, 0x9126, 4, 0};
    static const int32_t unknown[] = {0x1234, 1, 0};
    static const uint8_t data[8] = {1, 2, 3, 4, 5, 6, 7, 8};
    static uint32_t buffer, ibo, tex, prog, values[2], floats[1];
    static uint8_t bools[1];
    static char info[8];
    uint64_t stack[10] = {0};
    const ss_gl_frame *f;
    uint64_t c1, c2;
    uint32_t i;

    set_pfd();
    make_dc(DC1);
    c1 = make_ctx(DC1);
    CHECK(make_current(DC1, c1) == 1);

    R[1] = (uintptr_t)"wglSwapIntervalEXT";
    ss_imp_wglGetProcAddress();
    CHECK(R[0] == ss_resp_table[1].va);
    R[1] = (uintptr_t)"wglChoosePixelFormatARB";
    ss_imp_wglGetProcAddress();
    CHECK(R[0] == ss_resp_table[2].va);
    R[1] = (uintptr_t)"wglCreateContextAttribsARB";
    ss_imp_wglGetProcAddress();
    CHECK(R[0] == ss_resp_table[3].va);

    R[1] = 2;
    ss_imp_wglSwapIntervalEXT();
    CHECK(R[0] == 1u);
    ss_imp_wglGetSwapIntervalEXT();
    CHECK(R[0] == 2u);
    R[1] = (uint64_t)-1;
    ss_imp_wglSwapIntervalEXT();
    CHECK(R[0] == 0u);
    ss_imp_wglGetSwapIntervalEXT();
    CHECK(R[0] == 2u);

    ss_imp_wglGetCurrentDC();
    CHECK(R[0] == DC1);
    CHECK(make_current(DC1, 0) == 1);
    ss_imp_wglGetCurrentDC();
    CHECK(R[0] == 0u);
    CHECK(make_current(DC1, c1) == 1);
    R[1] = DC1;
    ss_imp_wglGetExtensionsStringARB();
    CHECK(R[0] != 0u && strstr((const char *)(uintptr_t)R[0], "WGL_ARB_create_context_profile") != NULL);
    CHECK(strstr((const char *)(uintptr_t)R[0], "WGL_ARB_pixel_format") != NULL);
    uint64_t arb_string = R[0];
    ss_imp_wglGetExtensionsStringEXT();
    CHECK(R[0] == arb_string);

    R[1] = DC1;
    R[2] = 0;
    R[8] = (uintptr_t)newer;
    ss_imp_wglCreateContextAttribsARB();
    CHECK(R[0] == 0u);
    R[8] = (uintptr_t)major4;
    ss_imp_wglCreateContextAttribsARB();
    CHECK(R[0] == 0u);
    R[8] = (uintptr_t)badprofile;
    ss_imp_wglCreateContextAttribsARB();
    CHECK(R[0] == 0u);
    R[8] = (uintptr_t)unknown;
    ss_imp_wglCreateContextAttribsARB();
    CHECK(R[0] == 0u);
    R[2] = CTX_BASE + 7u;
    R[8] = 0;
    ss_imp_wglCreateContextAttribsARB();
    CHECK(R[0] == 0u);
    R[2] = 0;
    R[8] = (uintptr_t)core;
    ss_imp_wglCreateContextAttribsARB();
    c2 = R[0];
    CHECK(c2 == CTX_BASE + 1u);
    R[8] = (uintptr_t)compat;
    ss_imp_wglCreateContextAttribsARB();
    CHECK(R[0] == CTX_BASE + 2u);
    R[8] = (uintptr_t)latest;
    ss_imp_wglCreateContextAttribsARB();
    CHECK(R[0] == CTX_BASE + 3u);
    R[8] = 0;
    ss_imp_wglCreateContextAttribsARB();
    CHECK(R[0] == CTX_BASE + 4u);
    R[2] = c1;
    ss_imp_wglCreateContextAttribsARB();
    CHECK(R[0] == CTX_BASE + 5u);
    R[2] = 0;
    CHECK(make_current(DC1, c1) == 1);

    static const int32_t pix_ok[] = {0x2001, 1, 0x2010, 1, 0x2011, 1, 0x2013, 0x202B, 0x2014, 32, 0x201B, 8, 0x2022, 24, 0x2023, 8, 0};
    static const int32_t pix_deep[] = {0x2013, 0x202B, 0x2014, 64, 0};
    static const int32_t pix_unknown[] = {0x1234, 1, 0};
    static uint32_t formats[2], nformats;
    R[4] = (uintptr_t)stack;
    stack[5] = (uintptr_t)formats;
    stack[6] = (uintptr_t)&nformats;
    R[1] = DC2; /* Choose the format on a fresh window before SetPixelFormat. */
    R[2] = (uintptr_t)pix_ok;
    R[8] = 0;
    R[9] = 2;
    ss_imp_wglChoosePixelFormatARB();
    CHECK(R[0] == 1u && nformats == 1u && formats[0] == 1u);
    nformats = 9;
    R[2] = (uintptr_t)pix_deep;
    ss_imp_wglChoosePixelFormatARB();
    CHECK(R[0] == 1u && nformats == 0u);
    R[2] = (uintptr_t)pix_unknown;
    ss_imp_wglChoosePixelFormatARB();
    CHECK(R[0] == 0u);
    R[2] = 0;
    ss_imp_wglChoosePixelFormatARB();
    CHECK(R[0] == 1u && nformats == 1u);
    R[1] = 0;
    ss_imp_wglChoosePixelFormatARB();
    CHECK(R[0] == 0u);
    static const int32_t format_attrs[] = {0x201b, 0x2022, 0x2023};
    uint32_t format_values[3];
    args(DC2, 1, 0, 3);
    stack[5] = (uintptr_t)format_attrs;
    stack[6] = (uintptr_t)format_values;
    ss_imp_wglGetPixelFormatAttribivARB();
    CHECK(R[0] == 1u && format_values[0] == 8u && format_values[1] == 24u && format_values[2] == 8u);

    args(0x1F03u, 0, 0, 0);
    ss_imp_glGetStringi();
    CHECK(R[0] == 0u);
    CHECK(get_error() == GL_INVALID_VALUE_);
    args(0x1F00u, 0, 0, 0);
    ss_imp_glGetStringi();
    CHECK(get_error() == GL_INVALID_ENUM_);
    args(0x821Bu, (uintptr_t)values, 0, 0);
    ss_imp_glGetIntegerv();
    CHECK(values[0] == 3u);
    args(0x821Cu, (uintptr_t)values, 0, 0);
    ss_imp_glGetIntegerv();
    CHECK(values[0] == 2u);
    args(0x821Du, (uintptr_t)values, 0, 0);
    ss_imp_glGetIntegerv();
    CHECK(values[0] == 0u);
    args(0x0D33u, (uintptr_t)values, 0, 0);
    ss_imp_glGetIntegerv();
    CHECK(values[0] == 8192u);
    args(0x0D3Au, (uintptr_t)values, 0, 0);
    ss_imp_glGetIntegerv();
    CHECK(values[0] == 8192u && values[1] == 8192u);

    ss_imp_glFlush();
    const ss_gl_frame *flush_frame = ss_gl_frame_state();
    uint32_t share = ring_index(flush_frame, 0x0601000Bu);
    CHECK(share != UINT32_MAX && flush_frame->ring[share + 1] == 1u);
    CHECK(ring_index(flush_frame, 0x01000000u | SS_GL_OP_FLUSH) != UINT32_MAX);
    ss_imp_glFinish();
    CHECK(query_kind == SS_GL_QUERY_FINISH && get_error() == 0u);
    args(0x8CA6u, (uintptr_t)values, 0, 0);
    values[0] = 7u;
    ss_imp_glGetIntegerv();
    CHECK(values[0] == 0u && get_error() == 0u);
    args(0x821Bu, (uintptr_t)bools, 0, 0);
    ss_imp_glGetBooleanv();
    CHECK(bools[0] == 1u && get_error() == 0u);
    args(0x8CAAu, (uintptr_t)bools, 0, 0);
    bools[0] = 9u;
    ss_imp_glGetBooleanv();
    CHECK(bools[0] == 0u && get_error() == 0u);
    args(0x821Cu, (uintptr_t)floats, 0, 0);
    ss_imp_glGetFloatv();
    CHECK(floats[0] == 0x40000000u && get_error() == 0u);
    args(0x1234u, (uintptr_t)floats, 0, 0);
    ss_imp_glGetFloatv();
    CHECK(get_error() == GL_INVALID_ENUM_);
    args(0x1234u, (uintptr_t)bools, 0, 0);
    ss_imp_glGetBooleanv();
    CHECK(get_error() == GL_INVALID_ENUM_);

    args(1, (uintptr_t)&buffer, 0, 0);
    ss_imp_glGenBuffers();
    args(0x8892u, buffer, 0, 0);
    ss_imp_glBindBuffer();
    args(0x8892u, 4, 8, (uintptr_t)data);
    ss_imp_glBufferSubData();
    CHECK(get_error() == 0u);
    args(0x8892u, 4, 8, 0);
    ss_imp_glBufferSubData();
    CHECK(get_error() == GL_INVALID_VALUE_);
    args(0x8892u, (uint64_t)-4, 8, (uintptr_t)data);
    ss_imp_glBufferSubData();
    CHECK(get_error() == GL_INVALID_VALUE_);
    args(0x8893u, 0, 8, (uintptr_t)data);
    ss_imp_glBufferSubData();
    CHECK(get_error() == 0x0502u);

    ss_imp_glCreateProgram();
    prog = (uint32_t)R[0];
    args(prog, 0, 0, 0);
    ss_imp_glUseProgram();
    args(4, 0, 3, 2);
    ss_imp_glDrawArraysInstanced();
    CHECK(get_error() == 0u);
    args(7, 0, 3, 2);
    ss_imp_glDrawArraysInstanced();
    CHECK(get_error() == GL_INVALID_ENUM_);
    args(4, 0, 3, (uint64_t)-1);
    ss_imp_glDrawArraysInstanced();
    CHECK(get_error() == GL_INVALID_VALUE_);

    args(1, (uintptr_t)&ibo, 0, 0);
    ss_imp_glGenBuffers();
    args(0x8893u, ibo, 0, 0);
    ss_imp_glBindBuffer();
    stack[5] = 2;
    R[4] = (uintptr_t)stack;
    args(4, 3, 0x1403u, 8);
    ss_imp_glDrawElementsInstanced();
    CHECK(get_error() == 0u);
    stack[5] = (uint64_t)-1;
    args(4, 3, 0x1403u, 8);
    ss_imp_glDrawElementsInstanced();
    CHECK(get_error() == GL_INVALID_VALUE_);
    stack[5] = 2;

    args(1, 1, 0, 0);
    ss_imp_glVertexAttribDivisor();
    args(16, 1, 0, 0);
    ss_imp_glVertexAttribDivisor();
    CHECK(get_error() == GL_INVALID_VALUE_);

    args(1, (uintptr_t)&tex, 0, 0);
    ss_imp_glGenTextures();
    args(0x0DE1u, tex, 0, 0);
    ss_imp_glBindTexture();
    args(0x0DE1u, 0, 0, 0);
    ss_imp_glGenerateMipmap();
    CHECK(get_error() == 0u);
    args(0x8513u, 0, 0, 0);
    ss_imp_glGenerateMipmap();
    CHECK(get_error() == GL_INVALID_ENUM_);
    args(0x84C1u, 0, 0, 0);
    ss_imp_glActiveTexture();
    args(0x0DE1u, 0, 0, 0);
    ss_imp_glGenerateMipmap();
    CHECK(get_error() == 0x0502u);
    args(0x84C0u, 0, 0, 0);
    ss_imp_glActiveTexture();

    args(0x0302u, 0x0305u, 1u, 0u);
    ss_imp_glBlendFuncSeparate();
    CHECK(get_error() == 0u);
    args(0x0302u, 0x0305u, 1u, 0x0308u);
    ss_imp_glBlendFuncSeparate();
    CHECK(get_error() == GL_INVALID_ENUM_);
    args(0x8006u, 0x8007u, 0, 0);
    ss_imp_glBlendEquationSeparate();
    CHECK(get_error() == 0u);
    args(0x800Au, 0, 0, 0);
    ss_imp_glBlendEquation();
    CHECK(get_error() == 0u);
    args(0x1234u, 0, 0, 0);
    ss_imp_glBlendEquation();
    CHECK(get_error() == GL_INVALID_ENUM_);
    args(0x8006u, 0x1234u, 0, 0);
    ss_imp_glBlendEquationSeparate();
    CHECK(get_error() == GL_INVALID_ENUM_);

    args(0x0DE1u, 0x2801u, 0, 0);
    X[2].f32[0] = 9729.0f;
    ss_imp_glTexParameterf();
    CHECK(get_error() == 0u);
    args(0x0DE1u, 0x813Au, 0, 0);
    X[2].f32[0] = 1.5f;
    ss_imp_glTexParameterf();
    CHECK(get_error() == 0u);
    args(0x0DE1u, 0x2801u, 0, 0);
    X[2].f32[0] = 0.5f;
    ss_imp_glTexParameterf();
    CHECK(get_error() == GL_INVALID_VALUE_);
    args(7u, 8u, 0, 0);
    ss_imp_glDetachShader();
    CHECK(swap(DC1) == 1u);
    f = ss_gl_frame_state();
    i = ring_index(f, 0x0103001Bu);
    CHECK(i != UINT32_MAX && f->ring[i + 1] == 0x0DE1u && f->ring[i + 2] == 0x2801u && f->ring[i + 3] == 9729u);
    i = ring_index(f, 0x01030000u | SS_GL_OP_TEX_PARAMETER_FLOAT);
    CHECK(i != UINT32_MAX && f->ring[i + 2] == 0x813Au && f->ring[i + 3] == float_bits(1.5f));
    i = ring_index(f, 0x0102002Cu);
    CHECK(i != UINT32_MAX && f->ring[i + 1] == 7u && f->ring[i + 2] == 8u);
    i = ring_index(f, 0x01040025u);
    CHECK(i != UINT32_MAX && f->ring[i + 1] == 0x8892u && f->ring[i + 2] == 4u && f->ring[i + 3] == 8u);
    CHECK(memcmp(last_batch->payload + f->ring[i + 4], data, sizeof data) == 0);
    i = ring_index(f, 0x01040026u);
    CHECK(i != UINT32_MAX && f->ring[i + 1] == 4u && f->ring[i + 2] == 0u && f->ring[i + 3] == 3u && f->ring[i + 4] == 2u);
    i = ring_index(f, 0x01050027u);
    CHECK(i != UINT32_MAX && f->ring[i + 1] == 4u && f->ring[i + 2] == 3u && f->ring[i + 3] == 0x1403u && f->ring[i + 4] == 8u && f->ring[i + 5] == 2u);
    i = ring_index(f, 0x01020028u);
    CHECK(i != UINT32_MAX && f->ring[i + 1] == 1u && f->ring[i + 2] == 1u);
    i = ring_index(f, 0x01010029u);
    CHECK(i != UINT32_MAX && f->ring[i + 1] == 0x0DE1u);
    i = ring_index(f, 0x0104002Au);
    CHECK(i != UINT32_MAX && f->ring[i + 1] == 0x302u && f->ring[i + 2] == 0x305u && f->ring[i + 3] == 1u && f->ring[i + 4] == 0u);
    i = ring_index(f, 0x0102002Bu);
    CHECK(i != UINT32_MAX && f->ring[i + 1] == 0x8006u && f->ring[i + 2] == 0x8007u);
    CHECK(f->ring[i + 3] == 0x0102002Bu && f->ring[i + 4] == 0x800Au && f->ring[i + 5] == 0x800Au);
    args(0x0BE2u, 0, 0, 0);
    ss_imp_glDisable();
    args(0x0BE2u, 0, 0, 0);
    ss_imp_glIsEnabled();
    CHECK(R[0] == 0u && get_error() == 0u);
    args(0x0BE2u, 0, 0, 0);
    ss_imp_glEnable();
    args(0x0BE2u, 0, 0, 0);
    ss_imp_glIsEnabled();
    CHECK(R[0] == 1u && get_error() == 0u);
    args(0x0BE2u, 0, 0, 0);
    ss_imp_glDisable();
    args(0x0BE2u, 0, 0, 0);
    ss_imp_glIsEnabled();
    CHECK(R[0] == 0u && get_error() == 0u);
    args(0x1234u, 0, 0, 0);
    ss_imp_glIsEnabled();
    CHECK(R[0] == 0u && get_error() == GL_INVALID_ENUM_);

    args(3u, 0x8B81u, (uintptr_t)values, 0);
    values[0] = 1u;
    ss_imp_glGetShaderiv();
    CHECK(query_kind == SS_GL_QUERY_SHADER && query_param == 0x8B81u && values[0] == 0u && get_error() == 0u);
    args(3u, 0x8B84u, (uintptr_t)values, 0);
    reply_value = 8u;
    ss_imp_glGetShaderiv();
    CHECK(values[0] == 8u && get_error() == 0u);
    args(3u, 0x1234u, (uintptr_t)values, 0);
    reply_error = GL_INVALID_ENUM_;
    ss_imp_glGetShaderiv();
    CHECK(values[0] == 8u && get_error() == GL_INVALID_ENUM_);
    args(4u, 0x8B82u, (uintptr_t)values, 0);
    reply_error = 0u;
    reply_value = 1u;
    values[0] = 0u;
    ss_imp_glGetProgramiv();
    CHECK(query_kind == SS_GL_QUERY_PROGRAM && query_param == 0x8B82u && values[0] == 1u && get_error() == 0u);
    args(4u, 0x8B83u, (uintptr_t)values, 0);
    values[0] = 0u;
    ss_imp_glGetProgramiv();
    CHECK(values[0] == 1u && get_error() == 0u);
    args(4u, 0x8B81u, (uintptr_t)values, 0);
    reply_error = GL_INVALID_ENUM_;
    ss_imp_glGetProgramiv();
    CHECK(get_error() == GL_INVALID_ENUM_);
    reply_error = 0u;
    args(4u, 0x8B82u, 0, 0);
    ss_imp_glGetProgramiv();
    CHECK(get_error() == GL_INVALID_VALUE_);

    args(3u, 5u, (uintptr_t)values, (uintptr_t)info);
    values[0] = 9u;
    reply_text = "compile";
    ss_imp_glGetShaderInfoLog();
    CHECK(query_kind == SS_GL_QUERY_SHADER_LOG && values[0] == 4u && strcmp(info, "comp") == 0 && get_error() == 0u);
    args(4u, 8u, (uintptr_t)values, (uintptr_t)info);
    values[0] = 9u;
    info[0] = 'x';
    reply_text = NULL;
    ss_imp_glGetProgramInfoLog();
    CHECK(values[0] == 0u && info[0] == 0 && get_error() == 0u);
    args(4u, (uint64_t)(uint32_t)-1, (uintptr_t)values, (uintptr_t)info);
    ss_imp_glGetProgramInfoLog();
    CHECK(get_error() == GL_INVALID_VALUE_);
    reply_timeout = 1;
    uint32_t gen = sequence;
    args(4u, 0x8B82u, (uintptr_t)values, 0);
    ss_imp_glGetProgramiv();
    CHECK(values[0] == 0u && sequence == gen + 1 && get_error() == 0x0502u);
    ss_imp_glGetProgramiv();
    CHECK(sequence == gen + 1 && get_error() == 0x0502u);
    printf("ok gl-core\n");
}

static void suite_framebuffer(void) {
    uint32_t fb, rb, binding = 0, colors[] = {0x8ce0u, 0x8ce1u};
    uint64_t stack[11] = {0};
    uint8_t color_mask[4];
    produce_setup();
    args(1, (uintptr_t)&fb, 0, 0);
    ss_imp_glGenFramebuffers();
    args(1, (uintptr_t)&rb, 0, 0);
    ss_imp_glGenRenderbuffers();
    CHECK(fb && rb && fb != rb);
    args(0x8ca9, fb, 0, 0);
    ss_imp_glBindFramebuffer();
    args(0x8ca6, (uintptr_t)&binding, 0, 0);
    ss_imp_glGetIntegerv();
    CHECK(binding == fb);
    args(0x8caa, (uintptr_t)&binding, 0, 0);
    ss_imp_glGetIntegerv();
    CHECK(binding == 0u);
    args(0x8d41, rb, 0, 0);
    ss_imp_glBindRenderbuffer();
    args(0x8d41, 0x8058, 192, 108);
    ss_imp_glRenderbufferStorage();
    args(0x8ca9, 0x8ce0, 0x8d41, rb);
    ss_imp_glFramebufferRenderbuffer();
    args(2, (uintptr_t)colors, 0, 0);
    ss_imp_glDrawBuffers();
    args(1, 0, 1, 0);
    ss_imp_glColorMask();
    args(0x0c23, (uintptr_t)color_mask, 0, 0);
    ss_imp_glGetBooleanv();
    CHECK(color_mask[0] && !color_mask[1] && color_mask[2] && !color_mask[3]);
    X[0].f64[0] = 0.75;
    ss_imp_glClearDepth();
    args(0x0b73, (uintptr_t)&binding, 0, 0);
    ss_imp_glGetFloatv();
    CHECK(binding == float_bits(0.75f));
    R[4] = (uintptr_t)stack;
    args(2, 0, 0, 0);
    X[1].f32[0] = 0.2f;
    X[2].f32[0] = 0.4f;
    X[3].f32[0] = 0.6f;
    stack[5] = float_bits(0.8f);
    ss_imp_glVertexAttrib4f();
    reply_value = 0x8cd6;
    args(0x8ca9, 0, 0, 0);
    ss_imp_glCheckFramebufferStatus();
    CHECK(R[0] == 0x8cd6 && query_kind == SS_GL_QUERY_FRAMEBUFFER && get_error() == 0u);
    const ss_gl_frame *f = ss_gl_frame_state();
    uint32_t i = ring_index(f, 0x01030000u | SS_GL_OP_RENDERBUFFER_STORAGE);
    CHECK(i != UINT32_MAX && f->ring[i + 1] == 0x8058 && f->ring[i + 2] == 192 && f->ring[i + 3] == 108);
    i = ring_index(f, 0x01030000u | SS_GL_OP_FRAMEBUFFER_RENDERBUFFER);
    CHECK(i != UINT32_MAX && f->ring[i + 1] == 0x8ca9 && f->ring[i + 2] == 0x8ce0 && f->ring[i + 3] == rb);
    i = ring_index(f, 0x01020000u | SS_GL_OP_DRAW_BUFFERS);
    CHECK(i != UINT32_MAX && f->ring[i + 1] == colors[0] && f->ring[i + 2] == colors[1]);
    i = ring_index(f, 0x01050000u | SS_GL_OP_ATTRIB_VALUE);
    CHECK(i != UINT32_MAX && f->ring[i + 1] == 2 && f->ring[i + 2] == float_bits(0.2f) && f->ring[i + 5] == float_bits(0.8f));
    args(1, (uintptr_t)&fb, 0, 0);
    ss_imp_glDeleteFramebuffers();
    args(0x8ca6, (uintptr_t)&binding, 0, 0);
    ss_imp_glGetIntegerv();
    CHECK(binding == 0u);
}

int main(int argc, char **argv) {
    const char *suite = argc > 1 ? argv[1] : "";
    if (strcmp(suite, "lifecycle") == 0) suite_lifecycle();
    else if (strcmp(suite, "record") == 0) suite_record();
    else if (strcmp(suite, "errors") == 0) suite_errors();
    else if (strcmp(suite, "queue") == 0) suite_queue();
    else if (strcmp(suite, "delete") == 0) suite_delete();
    else if (strcmp(suite, "spill") == 0) suite_spill();
    else if (strcmp(suite, "upload-spill") == 0) suite_upload_spill();
    else if (strcmp(suite, "exhaustion") == 0) suite_exhaustion();
    else if (strcmp(suite, "notice") == 0) suite_notice();
    else if (strcmp(suite, "surface-order") == 0) suite_surface_order();
    else if (strcmp(suite, "programmable") == 0) suite_programmable();
    else if (strcmp(suite, "threads") == 0) suite_threads();
    else if (strcmp(suite, "lease") == 0) suite_lease();
    else if (strcmp(suite, "lease-budget") == 0) suite_lease_budget();
    else if (strcmp(suite, "stall") == 0) suite_stall();
    else if (strcmp(suite, "thread-exit") == 0) suite_thread_exit();
    else if (strcmp(suite, "vertex-array") == 0) suite_vertex_array();
    else if (strcmp(suite, "gl-core") == 0) suite_gl_core();
    else if (strcmp(suite, "framebuffer") == 0) suite_framebuffer();
    else return 2;
    return 0;
}
"#;

fn run_opengl_suite(suite: &str) {
    let runtime_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
    let pid = std::process::id();
    let base = env::temp_dir().join(format!("ss_opengl_{pid}_{suite}"));
    let c_path = base.with_extension("c");
    let bin_path = base.with_extension("bin");
    let _cleanup = TempFiles(vec![c_path.clone(), bin_path.clone()]);

    fs::write(&c_path, C_OPENGL_HARNESS).expect("write C OpenGL harness");

    let compile = Command::new("cc")
        .args(["-std=gnu11", "-O2", "-Wall", "-Wextra", "-Werror", "-pthread"])
        .arg(format!("-I{}", runtime_dir.display()))
        .arg(&c_path)
        .arg(runtime_dir.join("ss_gl_state.c"))
        .arg("-o")
        .arg(&bin_path)
        .output()
        .expect("invoke cc to compile the OpenGL harness");

    assert!(
        compile.status.success(),
        "cc failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        compile.status,
        String::from_utf8_lossy(&compile.stdout),
        String::from_utf8_lossy(&compile.stderr),
    );

    let run = Command::new(&bin_path)
        .arg(suite)
        .output()
        .expect("run compiled OpenGL harness");

    assert!(
        run.status.success(),
        "OpenGL harness `{suite}` failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        run.status,
        String::from_utf8_lossy(&run.stdout),
        String::from_utf8_lossy(&run.stderr),
    );
}

#[test]
fn opengl_wgl_contexts_follow_the_dc_and_context_rules() {
    run_opengl_suite("lifecycle");
}

#[test]
fn opengl_state_calls_are_recorded_and_published_at_swap() {
    run_opengl_suite("record");
}

#[test]
fn opengl_invalid_arguments_set_gl_errors_and_record_nothing() {
    run_opengl_suite("errors");
}

#[test]
fn opengl_published_frames_wait_for_reader_acknowledgement() {
    run_opengl_suite("queue");
}

#[test]
fn opengl_context_delete_publishes_before_reusing_the_slot() {
    run_opengl_suite("delete");
}

#[test]
fn opengl_a_record_that_does_not_fit_starts_a_continuation() {
    run_opengl_suite("spill");
}

#[test]
fn opengl_storage_exhaustion_stops_without_overwriting_unacknowledged_commands() {
    run_opengl_suite("exhaustion");
}

#[test]
fn opengl_stopped_windows_and_a_failed_stream_are_each_reported_to_the_user() {
    run_opengl_suite("notice");
}

#[test]
fn opengl_a_window_that_appears_after_make_current_gets_its_surface_before_its_first_clear() {
    run_opengl_suite("surface-order");
}

#[test]
fn opengl_upload_stays_with_its_record_when_the_staging_batch_spills() {
    run_opengl_suite("upload-spill");
}

#[test]
fn opengl_programmable_pipeline_serializes_x64_register_and_stack_arguments() {
    run_opengl_suite("programmable");
}

#[test]
fn opengl_producer_and_reader_threads_keep_order_and_acknowledgement() {
    run_opengl_suite("threads");
}

#[test]
fn opengl_acknowledged_upload_stays_alive_until_the_recovery_reader_releases_it() {
    run_opengl_suite("lease");
}

#[test]
fn opengl_leased_frames_stay_charged_to_the_backlog_until_the_reader_releases_them() {
    run_opengl_suite("lease-budget");
}

#[test]
fn opengl_frames_stay_intact_while_the_reader_stalls_until_the_backlog_fails() {
    run_opengl_suite("stall");
}

#[test]
fn opengl_a_thread_that_ends_releases_its_context_and_owner_for_the_next_thread_in_its_slot() {
    run_opengl_suite("thread-exit");
}

#[test]
fn opengl_vertex_array_objects_are_generated_bound_and_deleted_per_context() {
    run_opengl_suite("vertex-array");
}

#[test]
fn opengl_wgl_extensions_resolve_by_name_and_the_gl_3_subset_records_its_calls() {
    run_opengl_suite("gl-core");
}

#[test]
fn opengl_framebuffer_objects_serialize_and_return_the_backend_status() {
    run_opengl_suite("framebuffer");
}

#[test]
fn opengl_queue_is_kept_alive_for_the_host() {
    let runtime_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
    let source = fs::read_to_string(runtime_dir.join("ss_opengl.c")).expect("read ss_opengl.c");
    assert!(source.contains("#define SS_GL_HOST_EXPORT __attribute__((used, visibility(\"default\")))"));
    assert!(source.contains("SS_GL_HOST_EXPORT const void *ss_gl_queue_state(void)"));
}

const C_GL_STATE_HARNESS: &str = r#"
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#include "ss_gl_state.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

#define STATE_BYTES(nkeys, dcap) ((uint32_t)(offsetof(ss_gl_state_t, keys) + (nkeys) * sizeof(ss_gl_state_key_t) + (dcap)))

typedef struct {
    unsigned char c;
    uint32_t n;
} want_t;

static void put_bytes(ss_gl_state_t *s, uint32_t kind, uint32_t id, unsigned char c, uint32_t n, int code)
{
    unsigned char v[128];

    memset(v, c, n);
    CHECK(ss_gl_state_put(s, kind, id, v, n) == code);
}

/* The keys are in the order they were first put, and each record is n bytes of c, and nothing follows. */
static void check_replay(ss_gl_state_t *s, const want_t *want, uint32_t count)
{
    const unsigned char *data = (const unsigned char *)(s->keys + s->max_keys);
    uint32_t i, j;

    CHECK(s->n_keys == count);
    for (i = 0; i < count; i++) {
        CHECK(s->keys[i].len == want[i].n);
        for (j = 0; j < s->keys[i].len; j++) CHECK(data[s->keys[i].off + j] == want[i].c);
    }
}

static void init_rejects_bad_arguments(void)
{
    static uint64_t mem[256u / 8u];
    const uint32_t head = STATE_BYTES(4u, 0u);

    CHECK(ss_gl_state_init(NULL, 256u, 4u) == NULL);
    CHECK(ss_gl_state_init(mem, 256u, 0u) == NULL);
    CHECK(ss_gl_state_init((unsigned char *)mem + 4, 128u, 4u) == NULL);
    CHECK(ss_gl_state_init(mem, 0u, 4u) == NULL);
    CHECK(ss_gl_state_init(mem, head - 1u, 4u) == NULL);
    CHECK(ss_gl_state_init(mem, head, 4u) == NULL);
    CHECK(ss_gl_state_init(mem, 256u, 1000u) == NULL);
    CHECK(ss_gl_state_init(mem, head + 1u, 4u) != NULL);
}

static void order_and_drop(void)
{
    static uint64_t mem[(STATE_BYTES(4u, 100u) + 7u) / 8u];
    ss_gl_state_t *s = ss_gl_state_init(mem, STATE_BYTES(4u, 100u), 4u);
    const want_t abc[] = {{'a', 2}, {'b', 2}, {'c', 2}};
    const want_t dbc[] = {{'d', 2}, {'b', 2}, {'c', 2}};
    const want_t ebc[] = {{'e', 7}, {'b', 2}, {'c', 2}};
    const want_t ebf[] = {{'e', 7}, {'b', 2}, {'f', 1}};
    const want_t ef[] = {{'e', 7}, {'f', 1}};
    const want_t efg[] = {{'e', 7}, {'f', 1}, {'g', 3}};
    const want_t fg[] = {{'f', 1}, {'g', 3}};
    const want_t fg0[] = {{'f', 1}, {'g', 3}, {0, 0}};

    CHECK(s != NULL);
    put_bytes(s, 1, 1, 'a', 2, SS_GL_STATE_OK);
    put_bytes(s, 1, 2, 'b', 2, SS_GL_STATE_OK);
    put_bytes(s, 2, 1, 'c', 2, SS_GL_STATE_OK);
    check_replay(s, abc, 3);

    put_bytes(s, 1, 1, 'd', 2, SS_GL_STATE_OK);
    check_replay(s, dbc, 3);
    put_bytes(s, 1, 1, 'e', 7, SS_GL_STATE_OK);
    check_replay(s, ebc, 3);
    put_bytes(s, 2, 1, 'f', 1, SS_GL_STATE_OK);
    check_replay(s, ebf, 3);

    ss_gl_state_drop(s, 1, 2);
    ss_gl_state_drop(s, 9, 9);
    check_replay(s, ef, 2);
    put_bytes(s, 1, 2, 'g', 3, SS_GL_STATE_OK);
    check_replay(s, efg, 3);
    ss_gl_state_drop(s, 1, 1);
    check_replay(s, fg, 2);
    put_bytes(s, 3, 0, 0, 0, SS_GL_STATE_OK);
    check_replay(s, fg0, 3);

    ss_gl_state_drop(s, 1, 2);
    ss_gl_state_drop(s, 2, 1);
    ss_gl_state_drop(s, 3, 0);
    check_replay(s, NULL, 0);
}

static void repack_and_refuse(void)
{
    static uint64_t mem[(STATE_BYTES(3u, 100u) + 7u) / 8u];
    static uint64_t small[(STATE_BYTES(2u, 100u) + 7u) / 8u];
    ss_gl_state_t *s = ss_gl_state_init(mem, STATE_BYTES(3u, 100u), 3u);
    ss_gl_state_t *t = ss_gl_state_init(small, STATE_BYTES(2u, 100u), 2u);
    const want_t xbz[] = {{'x', 20}, {'b', 40}, {'z', 40}};
    const want_t ybz[] = {{'y', 20}, {'b', 40}, {'z', 40}};
    const want_t ywz[] = {{'y', 20}, {'w', 40}, {'z', 40}};
    const want_t yvz[] = {{'y', 20}, {'v', 40}, {'z', 40}};
    const want_t ad[] = {{'a', 10}, {'d', 11}};
    uint32_t k;

    CHECK(s != NULL && t != NULL);
    put_bytes(s, 1, 1, 'a', 40, SS_GL_STATE_OK);
    put_bytes(s, 1, 2, 'b', 40, SS_GL_STATE_OK);
    for (k = 0; k < 10u; k++) put_bytes(s, 1, 1, (unsigned char)('c' + k), 40, SS_GL_STATE_OK);
    put_bytes(s, 1, 1, 'x', 20, SS_GL_STATE_OK);
    put_bytes(s, 1, 3, 'z', 40, SS_GL_STATE_OK);
    check_replay(s, xbz, 3);

    put_bytes(s, 1, 4, 'q', 1, SS_GL_STATE_FULL);
    put_bytes(s, 1, 1, 'y', 21, SS_GL_STATE_FULL);
    put_bytes(s, 1, 1, 'y', 100, SS_GL_STATE_FULL);
    put_bytes(s, 1, 2, 'w', 101, SS_GL_STATE_TOO_LARGE);
    check_replay(s, xbz, 3);

    put_bytes(s, 1, 1, 'y', 20, SS_GL_STATE_OK);
    check_replay(s, ybz, 3);
    put_bytes(s, 1, 2, 'w', 20, SS_GL_STATE_OK);
    put_bytes(s, 1, 2, 'v', 40, SS_GL_STATE_OK);
    check_replay(s, yvz, 3);
    put_bytes(s, 1, 2, 'w', 40, SS_GL_STATE_OK);
    check_replay(s, ywz, 3);

    put_bytes(t, 1, 1, 'a', 10, SS_GL_STATE_OK);
    put_bytes(t, 1, 2, 'b', 10, SS_GL_STATE_OK);
    put_bytes(t, 1, 3, 'c', 1, SS_GL_STATE_FULL);
    put_bytes(t, 1, 2, 'd', 11, SS_GL_STATE_OK);
    check_replay(t, ad, 2);
}

int main(int argc, char **argv)
{
    const char *suite = argc > 1 ? argv[1] : "";

    alarm(120);
    if (strcmp(suite, "init") == 0) init_rejects_bad_arguments();
    else if (strcmp(suite, "order") == 0) order_and_drop();
    else if (strcmp(suite, "repack") == 0) repack_and_refuse();
    else {
        fprintf(stderr, "unknown suite: %s\n", suite);
        return 2;
    }
    return 0;
}
"#;

fn run_gl_state_suite(suite: &str) {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..");
    let runtime = root.join("lift/runtime");
    let base = root.join(format!(".tmp-gl-state-{}-{suite}", std::process::id()));
    let c_path = base.with_extension("c");
    let bin_path = base.with_extension("bin");
    let _cleanup = TempFiles(vec![c_path.clone(), bin_path.clone()]);

    fs::write(&c_path, C_GL_STATE_HARNESS).expect("write GL state ledger C harness");

    let compile = Command::new("cc")
        .args(["-std=gnu11", "-O2", "-Wall", "-Wextra", "-Werror"])
        .arg(format!("-I{}", runtime.display()))
        .arg(&c_path)
        .arg(runtime.join("ss_gl_state.c"))
        .arg("-o")
        .arg(&bin_path)
        .output()
        .expect("invoke cc to compile the GL state ledger test");

    assert!(
        compile.status.success(),
        "cc failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        compile.status,
        String::from_utf8_lossy(&compile.stdout),
        String::from_utf8_lossy(&compile.stderr),
    );

    let run = Command::new(&bin_path)
        .arg(suite)
        .output()
        .expect("run compiled GL state ledger test");

    assert!(
        run.status.success(),
        "GL state ledger test `{suite}` failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        run.status,
        String::from_utf8_lossy(&run.stdout),
        String::from_utf8_lossy(&run.stderr),
    );
}

#[test]
fn gl_state_init_rejects_bad_arguments() {
    run_gl_state_suite("init");
}

#[test]
fn gl_state_replays_in_first_put_order_and_a_drop_keeps_the_rest() {
    run_gl_state_suite("order");
}

#[test]
fn gl_state_repacks_on_overwrite_and_refuses_what_does_not_fit() {
    run_gl_state_suite("repack");
}

const C_CPU_LOAD_CAPTION_HARNESS: &str = r#"
#include <assert.h>
#include <math.h>
#include <sys/mman.h>
#include "ss_runtime.h"
#include "ss_callback.h"
#include "ss_hle.h"

uint64_t R[16];
ss_eflags FL;
static uint64_t toolbar[0x810 / 8], gauge[0x3b8 / 8];
static uint8_t xmm[16 * 16];
static unsigned calls;
static const char *expected;
static uint64_t stored;

void *ss_xmm_native_ptr(void) { return xmm; }

uint64_t ss_call_guest(uint64_t va, uint64_t target, uint64_t text, uint64_t r8, uint64_t r9) {
    assert(va == 0x7f31e0 && target == (uintptr_t)gauge && !r8 && !r9);
    assert(ss_ld(text - 12, 2) == 1200 && ss_ld(text - 10, 2) == 2);
    assert(ss_ld(text - 8, 4) == UINT32_MAX);
    assert(ss_ld(text - 4, 4) == strlen(expected));
    for (size_t i = 0; i <= strlen(expected); i++) assert(ss_ld(text + i * 2, 2) == (unsigned char)expected[i]);
    stored = text;
    calls++;
    R[0] = R[1] = R[2] = 0;
    FL.zf = 0;
    xmm[32] = 0;
    return 0;
}

static void __attribute__((noinline)) scribble_stack(void) {
    volatile unsigned char junk[4096];
    memset((void *)junk, 0x5a, sizeof junk);
}

static void check(const char *caption, unsigned expected_calls) {
    expected = caption;
    unsigned before = calls;
    uint64_t regs[16];
    memcpy(regs, R, sizeof regs);
    FL.zf = 1;
    xmm[32] = 37;
    assert(ss_hle_cpu_load_caption() == 0);
    assert(calls - before == expected_calls);
    assert(memcmp(regs, R, sizeof regs) == 0 && FL.zf == 1 && xmm[32] == 37);
    if (expected_calls) {
        scribble_stack();
        for (size_t i = 0; i <= strlen(caption); i++) assert(ss_ld(stored + i * 2, 2) == (unsigned char)caption[i]);
    }
}

int main(void) {
    void *base = (void *)0x015df000;
    const size_t size = 0x01940000 - (uintptr_t)base;
    assert(mmap(base, size, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS | MAP_FIXED_NOREPLACE, -1, 0) == base);
    const uint64_t ring = 0x193fbc8;
    uint64_t ret = 0x11fb7b5;
    R[4] = (uintptr_t)&ret;
    R[1] = ring;
    R[2] = 3;
    ss_st(0x15dff90, 8, 0x193fbb0);
    ss_st(0x15e2eb8, 8, 0x16ba6d0);
    ss_st(0x15e4528, 8, 0x193fb78);
    ss_st(0x15e1ed8, 8, 0x193fbb8);
    ss_st(0x16ba6d0, 8, (uintptr_t)toolbar);
    toolbar[0] = 0xdc66a8;
    toolbar[0x808 / 8] = (uintptr_t)gauge;
    gauge[0] = 0x7c6e60;
    ss_st(ring - 8, 8, 3);

    const float height = 20.0f, samples[] = {0.006f, 7.6f, 20.0f};
    memcpy((void *)0x193fbb8, &height, sizeof height);
    memcpy((void *)(uintptr_t)ring, samples, sizeof samples);
    ss_st(0x193fbb0, 8, 0);
    check(NULL, 0); // no history written
    ss_st(0x193fbb0, 8, ring);

    ss_st(0x193fb78, 4, 1);
    check("0%", 1); // real sub-percent sample, even though Position is unchanged
    ss_st(0x193fb78, 4, 2);
    check("38%", 1);
    ss_st(0x193fb78, 4, 0);
    check("100%", 1); // wrapped cursor: use the newest entry, not the first
    assert(memcmp((void *)(uintptr_t)ring, samples, sizeof samples) == 0);
    assert(gauge[0x398 / 8] == 0);

    ss_st(0x193fb78, 4, 3);
    check(NULL, 0); // invalid cursor
    ss_st(0x193fb78, 4, 1);
    const float bad = NAN;
    memcpy((void *)(uintptr_t)ring, &bad, sizeof bad);
    check(NULL, 0); // invalid measurement
    ret = 0x6817fd;
    memcpy((void *)(uintptr_t)ring, samples, sizeof samples);
    check(NULL, 0); // another caller of the history utility must not set the caption
    assert(munmap(base, size) == 0);
}
"#;

#[test]
fn cpu_load_caption_uses_the_newest_guest_history_sample() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..");
    let runtime = root.join("lift/runtime");
    let base = root.join(format!(".tmp-cpu-load-caption-{}", std::process::id()));
    let c = base.with_extension("c");
    let bin = base.with_extension("bin");
    let _cleanup = TempFiles(vec![c.clone(), bin.clone()]);
    fs::write(&c, C_CPU_LOAD_CAPTION_HARNESS).expect("write CPU Load test harness");
    let compile = Command::new("cc")
        .args([
            "-std=gnu11",
            "-O2",
            "-ffunction-sections",
            "-fdata-sections",
            "-Wl,--gc-sections",
        ])
        .arg("-I")
        .arg(&runtime)
        .arg(&c)
        .arg(runtime.join("ss_hle.c"))
        .arg("-o")
        .arg(&bin)
        .output()
        .expect("compile CPU Load test harness");
    assert!(compile.status.success(), "{}", String::from_utf8_lossy(&compile.stderr));
    assert!(Command::new(bin).status().expect("run CPU Load test harness").success());
}

/// ss_env.c is not linked: its ss_stop and ss_stop_process_end are the stubs of this harness, with the stop line of the real ones. As the real ss_stop, the stub
/// hands a stop to ss_plugin_guard_fault (ss_realmod.c) before the abort; in `plugin` mode that guard is a longjmp back to a plugin call (the call returns 0).
const C_TRAP_STOP_HARNESS: &str = r#"
#include <setjmp.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "ss_modules.h"

uint64_t R[16];

const ss_resp_entry ss_resp_table[] = { { "kernel32.dll", "GetLastError", UINT64_C(0x7ff900000000), 0 } };
const uint64_t ss_resp_count = 1;

void ss_trap_stop(uint64_t va, uint32_t kind, uint32_t row);

static jmp_buf plugin_call;
static int plugin_call_active;
static uint32_t trap_kind;
static uint32_t trap_row;

void ss_plugin_guard_fault(const char *api)
{
    if (!plugin_call_active) return;
    fprintf(stderr, "fle: plugin fault isolated (%s)\n", api);
    longjmp(plugin_call, 1);
}

void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "fle: %s: %s\n", api, why);
    ss_plugin_guard_fault(api);
    abort();
}

void ss_stop_process_end(const char *api, const char *why)
{
    fprintf(stderr, "fle: %s: %s\n", api, why);
    abort();
}

int main(int argc, char **argv)
{
    if (argc != 4) return 2;
    trap_kind = (uint32_t)atoi(argv[1]);
    trap_row = strcmp(argv[3], "none") == 0 ? UINT32_MAX : (uint32_t)atoi(argv[3]);
    if (strcmp(argv[2], "plugin") == 0) {
        plugin_call_active = 1;
        if (setjmp(plugin_call) != 0) {
            printf("harness: the plugin call returned 0 and the run goes on\n");
            return 0;
        }
    }
    ss_trap_stop(UINT64_C(0x401234), trap_kind, trap_row);
    return 0;
}
"#;

/// Issue #2842: the stop of a guest trap names the VA and the class of the trap on stderr, then stops the run (an abort), for each class the lowering passes.
/// A trap inside a plugin call stops the run too: the guard of the call (ss_plugin_guard_fault) is not run, so the call does not return 0.
/// Issue #3029: a trap right after an import call also names that import (its row of ss_resp_table); without such a call the line names no import.
#[test]
fn guest_trap_stop_names_the_va_and_class_then_aborts() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..");
    let runtime = root.join("lift/runtime");
    let base = root.join(format!(".tmp-guest-trap-stop-{}", std::process::id()));
    let c = base.with_extension("c");
    let bin = base.with_extension("bin");
    let _cleanup = TempFiles(vec![c.clone(), bin.clone()]);
    fs::write(&c, C_TRAP_STOP_HARNESS).expect("write the guest trap harness");
    let compile = Command::new("cc")
        .args([
            "-std=gnu11",
            "-O2",
            "-Wall",
            "-Wextra",
            "-Werror",
            "-Wno-attributes",
            "-Wno-deprecated-declarations",
        ])
        .arg("-I")
        .arg(&runtime)
        .arg(&c)
        .arg(runtime.join("ss_trap.c"))
        .arg("-o")
        .arg(&bin)
        .output()
        .expect("compile the guest trap harness");
    assert!(compile.status.success(), "{}", String::from_utf8_lossy(&compile.stderr));
    for mode in ["direct", "plugin"] {
        for (kind, class) in [(0, "interrupt"), (1, "exception"), (2, "vex")] {
            for (row, after) in [("none", ""), ("0", " after call kernel32.dll!GetLastError")] {
                let run = Command::new(&bin)
                    .arg(kind.to_string())
                    .arg(mode)
                    .arg(row)
                    .output()
                    .expect("run the guest trap harness");
                let stderr = String::from_utf8_lossy(&run.stderr);
                let stdout = String::from_utf8_lossy(&run.stdout);
                assert!(
                    !run.status.success(),
                    "{mode} {class} {row}: the run did not stop: {stderr}"
                );
                assert!(
                    !stderr.contains("plugin fault isolated") && !stdout.contains("the plugin call returned"),
                    "{mode} {class} {row}: a plugin call isolated the trap: {stderr}"
                );
                assert!(
                    stderr.contains(&format!("fle: guest trap at 0x401234 ({class}){after}\n")),
                    "{mode} {class} {row}: {stderr}"
                );
                assert!(
                    stderr.contains("fle: guest trap: the run stops at the trapping instruction named above\n"),
                    "{mode} {class} {row}: {stderr}"
                );
            }
        }
    }
}

/// Issue #2914 reuses these ten shipping import rows from #2889 rather than adding Vital-specific walls.
#[test]
fn vital_reuses_the_ten_existing_win32_import_rows() {
    let seed = include_str!("../../../harness/seeds/ship6-imports.txt");
    for (dll, api) in [
        ("kernel32.dll", "SetThreadAffinityMask"),
        ("kernel32.dll", "TerminateThread"),
        ("shell32.dll", "SHBrowseForFolderW"),
        ("user32.dll", "EndDialog"),
        ("user32.dll", "EnumDisplaySettingsA"),
        ("user32.dll", "GetWindowLongW"),
        ("user32.dll", "RegisterClassExW"),
        ("user32.dll", "SetWindowLongW"),
        ("user32.dll", "TrackMouseEvent"),
        ("winmm.dll", "timeKillEvent"),
    ] {
        let mut matches = seed.lines().filter_map(|line| {
            let mut fields = line.split_whitespace();
            let (row_dll, row_api) = (fields.next()?, fields.next()?);
            (row_dll.eq_ignore_ascii_case(dll) && row_api == api).then_some(fields)
        });
        let symbol = format!("ss_imp_{api}");
        let mut fields = matches
            .next()
            .unwrap_or_else(|| panic!("missing shipping row for {dll}!{api}"));
        assert_eq!(fields.next(), Some(symbol.as_str()), "handler for {dll}!{api}");
        assert_eq!(fields.next(), None, "extra fields for {dll}!{api}");
        assert!(matches.next().is_none(), "duplicate shipping row for {dll}!{api}");
    }
}

/// Issue #2889 (IMP-01): the answers of runtime/ss_wall_flex.c, the non-OpenGL names of the FLEX DLLs. Each function is called with its registers
/// and stack set as the guest sets them; the walls that it delegates to are mocks that record the call (and the registers they were called with).
const C_FLEX_WALL_HARNESS: &str = r#"
#include <setjmp.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "ss_wall_flex.c"

#define CHECK(cond) do { if (!(cond)) { fprintf(stderr, "CHECK(%s) failed at line %d\n", #cond, __LINE__); exit(1); } } while (0)

uint64_t R[16];
static uint32_t last_error;
static int calls[10];
static uint64_t seen_r2, seen_value;
static jmp_buf stop_jmp;
static int stops;

void ss_set_last_error(uint32_t code) { last_error = code; }
void ss_stop(const char *api, const char *why) { (void)api; (void)why; stops++; longjmp(stop_jmp, 1); }
void ss_imp_GetFileAttributesW(void) { calls[0]++; R[0] = 0x20; }
void ss_imp_lstrcatW(void) { calls[1]++; R[0] = R[1]; }
void ss_imp_WaitForSingleObject(void) { calls[2]++; R[0] = 0; }
void ss_imp_GetWindowLongPtrW(void) { calls[3]++; seen_r2 = R[2]; R[0] = UINT64_C(0x100000005); }
void ss_imp_SetWindowLongPtrW(void) { calls[4]++; seen_value = R[8]; R[0] = UINT64_C(0x80000000); }
void ss_imp_PostMessageW(void) { calls[5]++; R[0] = 1; }
void ss_imp_PeekMessageW(void) { calls[6]++; R[0] = 1; }
void ss_imp_SetWindowsHookExW(void) { calls[7]++; R[0] = 0x55; }
void ss_imp_LoadCursorW(void) { calls[8]++; R[0] = 0x66; }
void ss_imp_SystemParametersInfoW(void) { calls[9]++; R[0] = 1; }
static const char *folder_a_api;
void ss_env_folder_path_a(const char *api) { folder_a_api = api; R[0] = 0x5A5Au; }

static uint64_t frame[8];

static void call_with(void (*f)(void), uint64_t a1, uint64_t a2, uint64_t a3, uint64_t a4)
{
    R[1] = a1; R[2] = a2; R[8] = a3; R[9] = a4;
    R[4] = (uint64_t)(uintptr_t)frame;
    last_error = 0;
    f();
}

int main(void)
{
    uint64_t rect_src[4] = { 0 }, rect_dst[4] = { 0 };
    uint32_t *r32 = (uint32_t *)rect_src;
    uint16_t wide[64];
    uint16_t units[8];
    static const uint16_t fmt[] = { '%','5','d','|','%','-','4','s','|','%','0','2','X','|','%','c','|','%','0','3','X','%','%',0 };
    static const uint16_t ab[] = { 'a', 'b', 0 };
    static const uint16_t want[] = { ' ',' ',' ','-','7','|','a','b',' ',' ','|','2','F','|','Z','|','0','0','A','%',0 };
    unsigned i;

    /* constant answers */
    call_with(ss_imp_Direct3DCreate9, 0, 0, 0, 0); CHECK(R[0] == 0);
    call_with(ss_imp_StackWalk64, 0, 0, 0, 0); CHECK(R[0] == 0 && last_error == 120);
    call_with(ss_imp_SymInitialize, 0, 0, 0, 0); CHECK(R[0] == 0 && last_error == 120);
    call_with(ss_imp_SymGetModuleBase64, 0, 0, 0, 0); CHECK(R[0] == 0 && last_error == 120);
    call_with(ss_imp_CloseEnhMetaFile, 0, 0, 0, 0); CHECK(R[0] == 0 && last_error == 6);
    call_with(ss_imp_CreateEnhMetaFileW, 0, 0, 0, 0); CHECK(R[0] == 0 && last_error == 120);
    call_with(ss_imp_Beep, 800, 100, 0, 0); CHECK(R[0] == 1 && last_error == 0);
    call_with(ss_imp_SetThreadAffinityMask, 0, 1, 0, 0); CHECK(R[0] == 0 && last_error == 120);
    call_with(ss_imp_IsAccelerator, 0, 0, 0, 0); CHECK(R[0] == 0);
    call_with(ss_imp_OleDraw, 0, 0, 0, 0); CHECK(R[0] == 0x80004001u);
    call_with(ss_imp_SHGetFolderPathA, 0, 0, 0, 0); CHECK(R[0] == 0x5A5Au && strcmp(folder_a_api, "SHGetFolderPathA") == 0);
    call_with(ss_imp_SHFileOperationW, 0, 0, 0, 0); CHECK(R[0] == 120);
    call_with(ss_imp_RegQueryValueExA, 0, 0, 0, 0); CHECK(R[0] == 120);
    call_with(ss_imp_DialogBoxIndirectParamA, 0, 0, 0, 0); CHECK(R[0] == UINT64_MAX && last_error == 120);
    call_with(ss_imp_EndDialog, 0, 0, 0, 0); CHECK(R[0] == 0 && last_error == 1400);
    call_with(ss_imp_IsProcessDPIAware, 0, 0, 0, 0); CHECK(R[0] == 0);
    call_with(ss_imp_CloseGestureInfoHandle, 0, 0, 0, 0); CHECK(R[0] == 0 && last_error == 6);
    call_with(ss_imp_EvaluateProximityToRect, 0, 0, 0, 0); CHECK(R[0] == 0x80004001u);
    call_with(ss_imp_BeginBufferedPaint, 0, 0, 0, 0); CHECK(R[0] == 0 && last_error == 120);
    call_with(ss_imp_BufferedPaintUnInit, 0, 0, 0, 0); CHECK(R[0] == 0);
    call_with(ss_imp_BufferedPaintSetAlpha, 0, 0, 0, 0); CHECK(R[0] == 0x80070057u);
    call_with(ss_imp_EndBufferedPaint, 0, 0, 0, 0); CHECK(R[0] == 0x80070057u);
    call_with(ss_imp_VerQueryValueA, 0, 0, 0, 0); CHECK(R[0] == 0 && last_error == 120);
    call_with(ss_imp_timeSetEvent, 1, 1, 0, 0); CHECK(R[0] == 0);
    call_with(ss_imp_timeKillEvent, 1, 0, 0, 0); CHECK(R[0] == 11);
    call_with(ss_imp_WTSUnRegisterSessionNotification, 0, 0, 0, 0); CHECK(R[0] == 0 && last_error == 120);

    /* CopyRect: four 32-bit fields; a NULL pointer fails */
    r32[0] = 1; r32[1] = 2; r32[2] = 30; r32[3] = 40;
    call_with(ss_imp_CopyRect, (uint64_t)(uintptr_t)rect_dst, (uint64_t)(uintptr_t)rect_src, 0, 0);
    CHECK(R[0] == 1 && memcmp(rect_dst, rect_src, 16) == 0);
    call_with(ss_imp_CopyRect, 0, (uint64_t)(uintptr_t)rect_src, 0, 0); CHECK(R[0] == 0);

    /* delegated: the A and the 32-bit forms call the W wall with the arguments of the 32-bit form */
    call_with(ss_imp_GetWindowLongW, 0x1234, 0xFFFFFFFCu, 0, 0);
    CHECK(calls[3] == 1 && seen_r2 == (uint64_t)(int64_t)-4 && R[0] == 5);
    call_with(ss_imp_SetWindowLongA, 0x1234, 0xFFFFFFFCu, 0xFFFFFFFFu, 0);
    CHECK(calls[4] == 1 && seen_value == (uint64_t)(int64_t)-1 && R[0] == (uint64_t)(int64_t)(int32_t)0x80000000u);
    call_with(ss_imp_GetWindowLongPtrA, 0x1234, 0xFFFFFFF0u, 0, 0); CHECK(calls[3] == 2 && R[0] == UINT64_C(0x100000005));
    call_with(ss_imp_PostMessageA, 0, 0x0100, 0, 0); CHECK(calls[5] == 1 && R[0] == 1);
    call_with(ss_imp_PostMessageA, 0, 0x000C, 0, 0); CHECK(calls[5] == 1 && R[0] == 0 && last_error == 120);
    ((uint32_t *)frame)[2] = 0x0100u;
    call_with(ss_imp_PeekMessageA, (uint64_t)(uintptr_t)frame, 0, 0, 0); CHECK(calls[6] == 1 && R[0] == 1 && stops == 0);
    ((uint32_t *)frame)[2] = 0x0180u;
    stops = 0;
    if (setjmp(stop_jmp) == 0) call_with(ss_imp_PeekMessageA, (uint64_t)(uintptr_t)frame, 0, 0, 0);
    CHECK(stops == 1 && calls[6] == 2);
    call_with(ss_imp_SystemParametersInfoA, 0x68, 0, (uint64_t)(uintptr_t)units, 0);
    CHECK(calls[9] == 1 && R[0] == 1);
    call_with(ss_imp_SystemParametersInfoA, 0x1F, 0x5C, 0, 0); CHECK(calls[9] == 1 && R[0] == 0 && last_error == 120);
    call_with(ss_imp_SystemParametersInfoA, 0x29, 0x1F8, 0, 0); CHECK(calls[9] == 1 && R[0] == 0 && last_error == 120);
    call_with(ss_imp_SetWindowsHookExA, 0, 0, 0, 0); CHECK(calls[7] == 1 && R[0] == 0x55);
    call_with(ss_imp_LoadCursorA, 0, 0x7F00, 0, 0); CHECK(calls[8] == 1 && R[0] == 0x66);
    call_with(ss_imp_LoadCursorA, 0, (uint64_t)(uintptr_t)ab, 0, 0); CHECK(calls[8] == 1 && R[0] == 0 && last_error == 120);
    call_with(ss_imp_StrCatW, (uint64_t)(uintptr_t)ab, 0, 0, 0); CHECK(calls[1] == 1);
    call_with(ss_imp_PathFileExistsW, 0, 0, 0, 0); CHECK(calls[0] == 1 && R[0] == 1);
    calls[0] = 0;
    call_with(ss_imp_PathFileExistsW, 0, 0, 0, 0); CHECK(R[0] == 1);

    /* StrCpyW copies psz2 with its terminator */
    memset(units, 0xEE, sizeof units);
    call_with(ss_imp_StrCpyW, (uint64_t)(uintptr_t)units, (uint64_t)(uintptr_t)ab, 0, 0);
    CHECK(R[0] == (uint64_t)(uintptr_t)units && units[0] == 'a' && units[1] == 'b' && units[2] == 0);

    /* wsprintfW: %5d, %-4s, %02X, %c and %03X from r8, r9 and the stack; %% */
    memset(wide, 0, sizeof wide);
    frame[5] = 0x2F;
    frame[6] = 'Z';
    frame[7] = 0xA;
    call_with(ss_imp_wsprintfW, (uint64_t)(uintptr_t)wide, (uint64_t)(uintptr_t)fmt, (uint64_t)(int64_t)-7, (uint64_t)(uintptr_t)ab);
    CHECK(R[0] == 20 && wide[20] == 0);
    for (i = 0; i < 21; i++) CHECK(wide[i] == want[i]);
    printf("ok\n");
    return 0;
}
"#;

#[test]
fn flex_non_opengl_imports_answer_their_win32_values() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..");
    let runtime = root.join("lift/runtime");
    let base = root.join(format!(".tmp-flex-wall-{}", std::process::id()));
    let c = base.with_extension("c");
    let bin = base.with_extension("bin");
    let _cleanup = TempFiles(vec![c.clone(), bin.clone()]);
    fs::write(&c, C_FLEX_WALL_HARNESS).expect("write FLEX wall test harness");
    let compile = Command::new("cc")
        .args([
            "-std=gnu11",
            "-O2",
            "-Wall",
            "-Wextra",
            "-Werror",
            "-Wno-attributes",
            "-Wno-deprecated-declarations",
            "-Wno-maybe-uninitialized",
        ])
        .arg("-I")
        .arg(&runtime)
        .arg(&c)
        .arg("-o")
        .arg(&bin)
        .output()
        .expect("compile FLEX wall test harness");
    assert!(compile.status.success(), "{}", String::from_utf8_lossy(&compile.stderr));
    let run = Command::new(&bin).output().expect("run FLEX wall test harness");
    assert!(
        run.status.success(),
        "{}{}",
        String::from_utf8_lossy(&run.stdout),
        String::from_utf8_lossy(&run.stderr)
    );
}

/// Issue #2889 (IMP-01): ole32!CoGetClassObject against ole32!CoCreateInstance on the same CLSIDs. The class factory is not modelled, so a CLSID that CoCreateInstance serves (the WIC factory)
/// or that the virtual registry holds stops by name; a NULL rclsid is E_INVALIDARG and a NULL ppv is E_POINTER (Issue #3046: no stop); any other CLSID is REGDB_E_CLASSNOTREG with *ppv = NULL. ss_ole.c and ss_wic.c are compiled for real.
const C_COGETCLASS_HARNESS: &str = r#"
#include <setjmp.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "ss_runtime.h"
#include "ss_env.h"

#define CHECK(cond) do { if (!(cond)) { fprintf(stderr, "CHECK(%s) failed at line %d\n", #cond, __LINE__); exit(1); } } while (0)

void ss_imp_CoGetClassObject(void);
void ss_imp_CoCreateInstance(void);

uint64_t R[16];
static jmp_buf stop_jmp;
static int stops;
static int reg_found;
static uint64_t frame[8];

void ss_stop(const char *api, const char *why) { (void)api; (void)why; stops++; longjmp(stop_jmp, 1); }
void ss_warn(const char *api, uint64_t value) { (void)api; (void)value; }
void ss_warn_once(const char *api, const char *why) { (void)api; (void)why; }
void ss_set_last_error(uint32_t code) { (void)code; }

/* the virtual registry: every key is absent, or every key is present (reg_has_key reads the status only) */
void ss_imp_RegOpenKeyExW(void) { R[0] = reg_found ? 0 : SS_W32_ERR_FILE_NOT_FOUND; }
void ss_imp_RegCloseKey(void) { R[0] = 0; }

uint16_t *ss_w_from_ascii(const char *s)
{
    size_t n = strlen(s), i;
    uint16_t *w = calloc(n + 1, sizeof *w);

    for (i = 0; i < n; i++) w[i] = (uint16_t)(unsigned char)s[i];
    return w;
}
size_t ss_w_len(const uint16_t *s) { size_t n = 0; while (s[n]) n++; return n; }
uint16_t *ss_w_read_alloc(const char *api, uint64_t guest, size_t maxlen, size_t *len) { (void)guest; (void)maxlen; (void)len; ss_stop(api, "not used by this harness"); return NULL; }
void ss_w_write(uint64_t dst, const uint16_t *src, size_t units) { (void)dst; (void)src; (void)units; ss_stop("ss_w_write", "not used by this harness"); }
int ss_win_get(uint64_t hwnd, void *v) { (void)hwnd; (void)v; ss_stop("ss_win_get", "not used by this harness"); return 0; }
void ss_imp_DeleteObject(void) { ss_stop("DeleteObject", "not used by this harness"); }
void ss_imp_GlobalFree(void) { ss_stop("GlobalFree", "not used by this harness"); }

uint64_t ss_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9) { (void)va; (void)rcx; (void)rdx; (void)r8; (void)r9; ss_stop("ss_call_guest", "not used by this harness"); return 0; }
uint64_t ss_call_guest_args(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9, const uint64_t *extra, unsigned n_extra)
{ (void)va; (void)rcx; (void)rdx; (void)r8; (void)r9; (void)extra; (void)n_extra; ss_stop("ss_call_guest_args", "not used by this harness"); return 0; }
int ss_gdi_blit_bgra(uint64_t hdc, int32_t dx, int32_t dy, int32_t dw, int32_t dh, const uint8_t *bgra, uint32_t img_w, uint32_t img_h, int32_t sx, int32_t sy, int32_t sw, int32_t sh)
{ (void)hdc; (void)dx; (void)dy; (void)dw; (void)dh; (void)bgra; (void)img_w; (void)img_h; (void)sx; (void)sy; (void)sw; (void)sh; ss_stop("ss_gdi_blit_bgra", "not used by this harness"); return 0; }
int ss_vfs_file_info(const char *api, uint64_t h, const uint8_t **data, uint64_t *size, unsigned *can_read, unsigned *can_write)
{ (void)h; (void)data; (void)size; (void)can_read; (void)can_write; ss_stop(api, "not used by this harness"); return 0; }
int ss_vfs_file_read_at(const char *api, uint64_t h, uint64_t off, void *dst, size_t len)
{ (void)h; (void)off; (void)dst; (void)len; ss_stop(api, "not used by this harness"); return 0; }
void *ss_xmm_native_ptr(void) { ss_stop("ss_xmm_native_ptr", "not used by this harness"); return NULL; }

/* CLSID_WICImagingFactory1 {cacaf262-9370-4615-a13b-9f5539da4c0a}, CLSID_WICImagingFactory2 {317d06e8-5f24-433d-bdf7-79ce68d8abc2}, IID_IUnknown, and a CLSID that nothing serves */
static const uint8_t wic1[16] = { 0x62, 0xF2, 0xCA, 0xCA, 0x70, 0x93, 0x15, 0x46, 0xA1, 0x3B, 0x9F, 0x55, 0x39, 0xDA, 0x4C, 0x0A };
static const uint8_t wic2[16] = { 0xE8, 0x06, 0x7D, 0x31, 0x24, 0x5F, 0x3D, 0x43, 0xBD, 0xF7, 0x79, 0xCE, 0x68, 0xD8, 0xAB, 0xC2 };
static const uint8_t iunknown[16] = { 0, 0, 0, 0, 0, 0, 0, 0, 0xC0, 0, 0, 0, 0, 0, 0, 0x46 };
static const uint8_t other[16] = { 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0A, 0x0B, 0x0C, 0x0D, 0x0E, 0x0F, 0x10 };
static uint64_t out_ptr;

/* the 5th argument of both functions is at [rsp + 0x28] (frame[5]) */
static void call_with(void (*f)(void), uint64_t rclsid, uint64_t ctx, uint64_t riid, uint64_t ppv)
{
    R[1] = rclsid; R[2] = 0; R[8] = ctx; R[9] = riid;
    R[4] = (uint64_t)(uintptr_t)frame;
    frame[5] = ppv;
    f();
}

static void get_class_object_stops(uint64_t rclsid, uint64_t ppv)
{
    stops = 0;
    if (setjmp(stop_jmp) == 0) call_with(ss_imp_CoGetClassObject, rclsid, 1, (uint64_t)(uintptr_t)iunknown, ppv);
    CHECK(stops == 1);
}

int main(void)
{
    uint64_t obj = 0;

    out_ptr = 0x1234;
    reg_found = 0;
    call_with(ss_imp_CoGetClassObject, (uint64_t)(uintptr_t)other, 1, (uint64_t)(uintptr_t)iunknown, (uint64_t)(uintptr_t)&out_ptr);
    CHECK(R[0] == 0x80040154u && out_ptr == 0 && stops == 0);

    get_class_object_stops((uint64_t)(uintptr_t)wic1, (uint64_t)(uintptr_t)&out_ptr);
    get_class_object_stops((uint64_t)(uintptr_t)wic2, (uint64_t)(uintptr_t)&out_ptr);

    call_with(ss_imp_CoCreateInstance, (uint64_t)(uintptr_t)wic1, 1, (uint64_t)(uintptr_t)iunknown, (uint64_t)(uintptr_t)&obj);
    CHECK(R[0] == 0 && obj != 0);

    reg_found = 1;
    get_class_object_stops((uint64_t)(uintptr_t)other, (uint64_t)(uintptr_t)&out_ptr);
    reg_found = 0;

    stops = 0;
    out_ptr = 0x1234;
    call_with(ss_imp_CoGetClassObject, 0, 1, (uint64_t)(uintptr_t)iunknown, (uint64_t)(uintptr_t)&out_ptr);
    CHECK(R[0] == 0x80070057u && out_ptr == 0 && stops == 0);
    out_ptr = 0x1234;
    call_with(ss_imp_CoCreateInstance, 0, 1, (uint64_t)(uintptr_t)iunknown, (uint64_t)(uintptr_t)&out_ptr);
    CHECK(R[0] == 0x80070057u && out_ptr == 0 && stops == 0);
    call_with(ss_imp_CoGetClassObject, (uint64_t)(uintptr_t)other, 1, (uint64_t)(uintptr_t)iunknown, 0);
    CHECK(R[0] == 0x80004003u && stops == 0);
    printf("ok\n");
    return 0;
}
"#;

#[test]
fn cogetclassobject_stops_for_the_classes_cocreateinstance_serves_and_answers_the_rest() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..");
    let runtime = root.join("lift/runtime");
    let base = root.join(format!(".tmp-cogetclass-{}", std::process::id()));
    let c = base.with_extension("c");
    let bin = base.with_extension("bin");
    let _cleanup = TempFiles(vec![c.clone(), bin.clone()]);
    fs::write(&c, C_COGETCLASS_HARNESS).expect("write CoGetClassObject test harness");
    let compile = Command::new("cc")
        .args([
            "-std=gnu11",
            "-O2",
            "-Wall",
            "-Wextra",
            "-Werror",
            "-Wno-attributes",
            "-Wno-deprecated-declarations",
            "-Wno-maybe-uninitialized",
        ])
        .arg("-I")
        .arg(&runtime)
        .arg(&c)
        .arg(runtime.join("ss_ole.c"))
        .arg(runtime.join("ss_wic.c"))
        .arg("-o")
        .arg(&bin)
        .output()
        .expect("compile CoGetClassObject test harness");
    assert!(compile.status.success(), "{}", String::from_utf8_lossy(&compile.stderr));
    let run = Command::new(&bin).output().expect("run CoGetClassObject test harness");
    assert!(
        run.status.success(),
        "{}{}",
        String::from_utf8_lossy(&run.stdout),
        String::from_utf8_lossy(&run.stderr)
    );
}

/// Issue #2894 (Vital.vst3, IMP-01): the memory and string answers of vcruntime140.dll and api-ms-win-crt-string (runtime/ss_env.c) are the C library's: the guest
/// arguments are host addresses here (ss_addr is the identity in a native build), so each answer is compared with the C function on the same bytes.
const C_VCRUNTIME_MEM_STR_HARNESS: &str = r#"
#include <stdint.h>
#include <stdio.h>
#include <string.h>

uint64_t R[16];

void ss_imp_memcpy(void);
void ss_imp_memmove(void);
void ss_imp_memcmp(void);
void ss_imp_memchr(void);
void ss_imp_strchr(void);
void ss_imp_strcmp(void);
void ss_imp_strncmp(void);
void ss_imp_strlen(void);

static int failed;

static void check(const char *what, int ok)
{
    if (!ok) {
        fprintf(stderr, "FAIL %s\n", what);
        failed = 1;
    }
}

static uint64_t va(const void *p)
{
    return (uint64_t)(uintptr_t)p;
}

static int32_t result(void)
{
    return (int32_t)(uint32_t)R[0];
}

int main(void)
{
    char buf[16];
    char src[16];

    memset(buf, 'x', sizeof buf);
    strcpy(src, "abcdef");
    R[1] = va(buf);
    R[2] = va(src);
    R[8] = 4;
    ss_imp_memcpy();
    check("memcpy returns dest", R[0] == va(buf));
    check("memcpy copies count bytes", memcmp(buf, "abcdx", 5) == 0);
    R[1] = va(buf + 8);
    R[8] = 0;
    ss_imp_memcpy();
    check("memcpy with count 0 changes nothing", buf[8] == 'x');

    strcpy(buf, "abcdef");
    R[1] = va(buf + 2);
    R[2] = va(buf);
    R[8] = 4;
    ss_imp_memmove();
    check("memmove returns dest", R[0] == va(buf + 2));
    check("memmove handles the overlap", memcmp(buf, "ababcd", 6) == 0);

    R[1] = va("abc");
    R[2] = va("abd");
    R[8] = 3;
    ss_imp_memcmp();
    check("memcmp less", result() < 0);
    R[1] = va("abd");
    R[2] = va("abc");
    ss_imp_memcmp();
    check("memcmp greater", result() > 0);
    R[1] = va("abc");
    R[2] = va("abX");
    R[8] = 2;
    ss_imp_memcmp();
    check("memcmp equal over count", result() == 0);

    strcpy(buf, "hello");
    R[1] = va(buf);
    R[2] = 'l';
    R[8] = 5;
    ss_imp_memchr();
    check("memchr finds the first byte", R[0] == va(buf + 2));
    R[2] = 0x100u | 'l';
    ss_imp_memchr();
    check("memchr compares the unsigned char", R[0] == va(buf + 2));
    R[2] = 'z';
    ss_imp_memchr();
    check("memchr miss is NULL", R[0] == 0);
    R[2] = 'h';
    R[8] = 0;
    ss_imp_memchr();
    check("memchr with count 0 is NULL", R[0] == 0);

    R[1] = va(buf);
    R[2] = 'l';
    ss_imp_strchr();
    check("strchr finds the first byte", R[0] == va(buf + 2));
    R[2] = 0;
    ss_imp_strchr();
    check("strchr of NUL is the terminator", R[0] == va(buf + 5));
    R[2] = 'z';
    ss_imp_strchr();
    check("strchr miss is NULL", R[0] == 0);

    R[1] = va("abc");
    R[2] = va("abd");
    ss_imp_strcmp();
    check("strcmp less", result() < 0);
    R[1] = va("x");
    R[2] = va("x");
    ss_imp_strcmp();
    check("strcmp equal", result() == 0);

    R[1] = va("abcX");
    R[2] = va("abcY");
    R[8] = 3;
    ss_imp_strncmp();
    check("strncmp ignores the bytes past count", result() == 0);
    R[8] = 4;
    ss_imp_strncmp();
    check("strncmp sees the byte at count", result() < 0);
    R[8] = 0;
    ss_imp_strncmp();
    check("strncmp with count 0 is equal", result() == 0);

    R[1] = va("hello");
    ss_imp_strlen();
    check("strlen", R[0] == 5);
    R[1] = va("");
    ss_imp_strlen();
    check("strlen of the empty string", R[0] == 0);

    return failed;
}
"#;

#[test]
fn vcruntime_memory_and_string_answers_follow_the_c_library() {
    run_linked_c_harness_ld(
        "vcruntime_mem_str",
        C_VCRUNTIME_MEM_STR_HARNESS,
        &["ss_env.c"],
        "-O1",
        &["-Wl,--unresolved-symbols=ignore-all"],
    );
}

/// Issue #2894 (Vital.vst3, IMP-01): the api-ms-win-crt-math answers and dbghelp!MiniDumpWriteDump (runtime/ss_env.c). Each math answer is the C library's
/// function on the same xmm arguments, compared bit for bit; the arguments are volatile, so the compiler does not fold the library calls into constants.
const C_CRT_MATH_HARNESS: &str = r#"
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#include "ss_env.h"
#include "ss_sse.h"

uint64_t R[16];
ss_xmm X[16];

static uint32_t last_error;

void ss_set_last_error(uint32_t code)
{
    last_error = code;
}

static int failed;

static void check(const char *what, int ok)
{
    if (!ok) {
        fprintf(stderr, "FAIL %s\n", what);
        failed = 1;
    }
}

static int same_d(double a, double b)
{
    return memcmp(&a, &b, sizeof a) == 0;
}

static int same_f(float a, float b)
{
    return memcmp(&a, &b, sizeof a) == 0;
}

static const double dv[] = { 0.0, 0.5, -2.25, 3.75, 1e10, -1e-7, 1.0 };
static const float fv[] = { 0.0f, 0.5f, -2.25f, 3.75f, 1e10f, -1e-7f, 1.0f };
#define N(a) (sizeof(a) / sizeof((a)[0]))

#define CHECK_D1(impl, fn) do { \
    for (size_t i = 0; i < N(dv); i++) { \
        volatile double x = dv[i]; \
        X[0].f64[0] = x; \
        impl(); \
        check(#impl, same_d(X[0].f64[0], fn(x))); \
    } \
} while (0)

#define CHECK_D2(impl, fn) do { \
    for (size_t i = 0; i < N(dv); i++) { \
        for (size_t j = 0; j < N(dv); j++) { \
            volatile double y = dv[i], z = dv[j]; \
            X[0].f64[0] = y; \
            X[1].f64[0] = z; \
            impl(); \
            check(#impl, same_d(X[0].f64[0], fn(y, z))); \
        } \
    } \
} while (0)

#define CHECK_F1(impl, fn) do { \
    for (size_t i = 0; i < N(fv); i++) { \
        volatile float x = fv[i]; \
        X[0].f32[0] = x; \
        impl(); \
        check(#impl, same_f(X[0].f32[0], fn(x))); \
    } \
} while (0)

#define CHECK_F2(impl, fn) do { \
    for (size_t i = 0; i < N(fv); i++) { \
        for (size_t j = 0; j < N(fv); j++) { \
            volatile float y = fv[i], z = fv[j]; \
            X[0].f32[0] = y; \
            X[1].f32[0] = z; \
            impl(); \
            check(#impl, same_f(X[0].f32[0], fn(y, z))); \
        } \
    } \
} while (0)

int main(void)
{
    CHECK_D1(ss_imp_sin, sin);
    CHECK_D1(ss_imp_cos, cos);
    CHECK_D1(ss_imp_tan, tan);
    CHECK_D1(ss_imp_acos, acos);
    CHECK_D1(ss_imp_exp, exp);
    CHECK_D1(ss_imp_log, log);
    CHECK_D1(ss_imp_round, round);
    CHECK_D2(ss_imp_atan2, atan2);
    CHECK_D2(ss_imp_pow, pow);
    CHECK_D2(ss_imp_fmod, fmod);
    CHECK_D2(ss_imp__copysign, copysign);

    CHECK_F1(ss_imp_sinf, sinf);
    CHECK_F1(ss_imp_cosf, cosf);
    CHECK_F1(ss_imp_tanf, tanf);
    CHECK_F1(ss_imp_asinf, asinf);
    CHECK_F1(ss_imp_atanf, atanf);
    CHECK_F1(ss_imp_expf, expf);
    CHECK_F1(ss_imp_logf, logf);
    CHECK_F1(ss_imp_log10f, log10f);
    CHECK_F1(ss_imp_log2f, log2f);
    CHECK_F1(ss_imp_roundf, roundf);
    CHECK_F2(ss_imp_atan2f, atan2f);
    CHECK_F2(ss_imp_powf, powf);
    CHECK_F2(ss_imp_fmaxf, fmaxf);
    CHECK_F2(ss_imp_fminf, fminf);
    CHECK_F2(ss_imp_copysignf, copysignf);

    volatile double m = 48.0;
    int e = -1;
    int want_e = 0;
    double want = frexp(m, &want_e);
    X[0].f64[0] = m;
    R[2] = (uint64_t)(uintptr_t)&e;
    ss_imp_frexp();
    check("frexp mantissa", same_d(X[0].f64[0], want));
    check("frexp exponent", e == want_e && e == 6);

    volatile double half = 0.75;
    X[0].f64[0] = half;
    R[2] = (uint32_t)(int32_t)-3;
    ss_imp_ldexp();
    check("ldexp by a negative exponent", same_d(X[0].f64[0], ldexp(half, -3)));
    X[0].f64[0] = half;
    R[2] = 6;
    ss_imp_ldexp();
    check("ldexp by 2^6", X[0].f64[0] == 48.0);

    volatile double one = 1.0, inf = INFINITY, nan_v = NAN;
    X[0].f64[0] = one;
    ss_imp__finite();
    check("_finite of 1", (uint32_t)R[0] == 1);
    X[0].f64[0] = inf;
    ss_imp__finite();
    check("_finite of infinity", (uint32_t)R[0] == 0);
    X[0].f64[0] = nan_v;
    ss_imp__finite();
    check("_finite of NaN", (uint32_t)R[0] == 0);

    /* Issue #2894: the <float.h> classes of _dclass and _fdclass, and the sign bit of _dsign and _fdsign */
    struct { double v; uint32_t cls; } dcls[] = {
        { 1.0, 0x100u }, { -1.0, 0x008u }, { 0.0, 0x040u }, { -0.0, 0x020u },
        { 1e-310, 0x080u }, { -1e-310, 0x010u }, { 1.5, 0x100u }, { -1.5, 0x008u },
    };
    for (size_t i = 0; i < N(dcls); i++) {
        X[0].f64[0] = dcls[i].v;
        ss_imp__dclass();
        check("_dclass of a finite or zero value", (uint32_t)R[0] == dcls[i].cls);
    }
    X[0].f64[0] = INFINITY;
    ss_imp__dclass();
    check("_dclass of +infinity", (uint32_t)R[0] == 0x200u);
    X[0].f64[0] = -INFINITY;
    ss_imp__dclass();
    check("_dclass of -infinity", (uint32_t)R[0] == 0x004u);
    X[0].f64[0] = nan_v;
    ss_imp__dclass();
    check("_dclass of a quiet NaN", (uint32_t)R[0] == 0x002u);
    uint64_t snan_bits = 0x7ff0000000000001ull;
    memcpy(&X[0].f64[0], &snan_bits, sizeof snan_bits);
    ss_imp__dclass();
    check("_dclass of a signaling NaN", (uint32_t)R[0] == 0x001u);
    X[0].f64[0] = -one;
    ss_imp__dsign();
    check("_dsign of -1", R[0] == 1);
    X[0].f64[0] = one;
    ss_imp__dsign();
    check("_dsign of 1", R[0] == 0);
    X[0].f64[0] = -0.0;
    ss_imp__dsign();
    check("_dsign of -0.0 is the sign bit", R[0] == 1);

    volatile float fone = 1.0f, fnan = NAN, fsub = 1e-40f;
    X[0].f32[0] = -fone;
    ss_imp__fdclass();
    check("_fdclass of -1 is a normal negative", (uint32_t)R[0] == 0x008u);
    X[0].f32[0] = fsub;
    ss_imp__fdclass();
    check("_fdclass of a positive subnormal", (uint32_t)R[0] == 0x080u);
    X[0].f32[0] = fnan;
    ss_imp__fdclass();
    check("_fdclass of a quiet NaN", (uint32_t)R[0] == 0x002u);
    X[0].f32[0] = -fone;
    ss_imp__fdsign();
    check("_fdsign of -1", R[0] == 1);

    R[0] = 7;
    ss_imp_MiniDumpWriteDump();
    check("MiniDumpWriteDump fails", R[0] == 0);
    check("MiniDumpWriteDump sets ERROR_CALL_NOT_IMPLEMENTED", last_error == 120);

    return failed;
}
"#;

#[test]
fn crt_math_and_minidump_answers_follow_the_c_library() {
    run_linked_c_harness_ld(
        "crt_math",
        C_CRT_MATH_HARNESS,
        &["ss_env.c"],
        "-O1",
        &["-Wl,--unresolved-symbols=ignore-all", "-lm"],
    );
}

/// Issue #2894 (Vital.vst3, IMP-01): the C++ runtime's throw helpers and the pure virtual call (runtime/ss_env.c) stop the run by their names through ss_stop;
/// std::terminate ends the process through ss_stop_process_end (abort). The harness takes both stops back with a longjmp: ss_stop reports its name through the
/// plugin guard hook (ss_plugin_guard_fault, weak), and the abort of ss_stop_process_end through SIGABRT.
const C_CXX_STOP_HARNESS: &str = r#"
#include <setjmp.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

uint64_t R[16];

void ss_imp__purecall(void);
void ss_imp__CxxThrowException(void);
void ss_imp___CxxFrameHandler4(void);
void ss_imp___std_terminate(void);
void ss_imp_std_Xbad_alloc(void);
void ss_imp_std_Xbad_function_call(void);
void ss_imp_std_Xlength_error(void);
void ss_imp_std_Xout_of_range(void);
void ss_imp_std_Throw_Cpp_error(void);

static jmp_buf stop_point;
static const char *stop_api;
static int failed;

void ss_plugin_guard_fault(const char *api)
{
    stop_api = api;
    longjmp(stop_point, 1);
}

static void on_abort(int sig)
{
    (void)sig;
    stop_api = "abort";
    longjmp(stop_point, 1);
}

static void expect_stop(void (*fn)(void), const char *api)
{
    if (setjmp(stop_point) == 0) {
        fn();
        fprintf(stderr, "FAIL %s returned instead of stopping\n", api);
        failed = 1;
        return;
    }
    if (strcmp(stop_api, api) != 0) {
        fprintf(stderr, "FAIL %s stopped by the name %s\n", api, stop_api);
        failed = 1;
    }
}

int main(void)
{
    signal(SIGABRT, on_abort);
    expect_stop(ss_imp__purecall, "_purecall");
    expect_stop(ss_imp__CxxThrowException, "_CxxThrowException");
    expect_stop(ss_imp___CxxFrameHandler4, "__CxxFrameHandler4");
    expect_stop(ss_imp_std_Xbad_alloc, "?_Xbad_alloc@std@@YAXXZ");
    expect_stop(ss_imp_std_Xbad_function_call, "?_Xbad_function_call@std@@YAXXZ");
    expect_stop(ss_imp_std_Xlength_error, "?_Xlength_error@std@@YAXPEBD@Z");
    expect_stop(ss_imp_std_Xout_of_range, "?_Xout_of_range@std@@YAXPEBD@Z");
    expect_stop(ss_imp_std_Throw_Cpp_error, "?_Throw_Cpp_error@std@@YAXH@Z");
    expect_stop(ss_imp___std_terminate, "abort");
    return failed;
}
"#;

#[test]
fn cxx_throw_pure_call_and_terminate_stop_by_their_names() {
    let run = run_linked_c_harness_output(
        "cxx_stop",
        C_CXX_STOP_HARNESS,
        &["ss_env.c"],
        "-O1",
        &[],
        &["-Wl,--unresolved-symbols=ignore-all"],
        &[],
    );
    assert!(
        run.status.success(),
        "C harness `cxx_stop` failed (status {:?}):\nstderr:\n{}",
        run.status,
        String::from_utf8_lossy(&run.stderr),
    );
    let stderr = String::from_utf8_lossy(&run.stderr);
    assert!(
        stderr.contains("fle: __std_terminate: "),
        "__std_terminate must stop by its own name (stop_line prints it before the abort):\nstderr:\n{stderr}",
    );
}

/// Issue #2894 (Vital.vst3, IMP-01): the STL's clock reads answer the QueryPerformanceCounter / QueryPerformanceFrequency pair (the frequency is 10 MHz,
/// the counter moves on at each read), _Thrd_yield returns and std::uncaught_exceptions is 0 (no exception is in flight: a throw stops the run).
const C_MSVCP_CLOCK_YIELD_HARNESS: &str = r#"
#include <stdint.h>
#include <stdio.h>

uint64_t R[16];

void ss_imp__Query_perf_counter(void);
void ss_imp__Query_perf_frequency(void);
void ss_imp__Thrd_yield(void);
void ss_imp_std_uncaught_exceptions(void);

static int failed;

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        failed = 1; \
    } \
} while (0)

int main(void)
{
    uint64_t first, second;

    ss_imp__Query_perf_frequency();
    CHECK(R[0] == 10000000u);
    ss_imp__Query_perf_counter();
    first = R[0];
    ss_imp__Query_perf_counter();
    second = R[0];
    CHECK(second > first);
    ss_imp__Thrd_yield();
    ss_imp_std_uncaught_exceptions();
    CHECK(R[0] == 0);
    return failed;
}
"#;

#[test]
fn msvcp_clock_reads_yield_and_uncaught_exceptions_answer_the_runtime() {
    run_linked_c_harness_ld(
        "msvcp_clock_yield",
        C_MSVCP_CLOCK_YIELD_HARNESS,
        &["ss_sys.c", "ss_proc.c", "ss_env.c"],
        "-O1",
        &["-Wl,--unresolved-symbols=ignore-all"],
    );
}

const C_MSVCP_SYNC_HARNESS: &str = r#"
#include <assert.h>
#include "ss_runtime.h"
#include "ss_imports.h"
#include "ss_sys.h"
#include "ss_thread.h"

uint64_t R[16];
static unsigned thread, sleeps;
static uint64_t mutex[10] = {0, [9] = UINT32_MAX};
static uint64_t cv[9];

unsigned ss_thread_current(void) { return thread; }
unsigned ss_thread_count(void) { return 2; }

void ss_thread_sleep(const char *api, uint32_t ms)
{
    assert(ms == 1 && sleeps++ == 0);
    assert(strcmp(api, "_Cnd_wait") == 0);
    assert(mutex[9] == UINT32_MAX);
    thread = 1;
    R[1] = (uintptr_t)mutex;
    ss_imp__Mtx_lock();
    assert(R[0] == 0 && mutex[9] == (UINT64_C(1) << 32) + SS_EMULATED_TID + 1);
    R[1] = (uintptr_t)cv;
    ss_imp__Cnd_broadcast();
    assert(R[0] == 0);
    R[1] = (uintptr_t)mutex;
    ss_imp__Mtx_unlock();
    thread = 0;
}

int main(void)
{
    mutex[0] = 0x0; /* _Mtx_plain: non-recursive. */
    R[1] = (uintptr_t)mutex;
    ss_imp__Mtx_lock();
    assert(R[0] == 0);
    ss_imp__Mtx_lock();
    assert(R[0] == 3 && mutex[9] == (UINT64_C(1) << 32) + SS_EMULATED_TID);
    ss_imp__Mtx_unlock();
    assert(R[0] == 0 && mutex[9] == UINT32_MAX);

    mutex[0] = 0x1; /* _Mtx_try: the type std::mutex stores; non-recursive too. */
    ss_imp__Mtx_lock();
    assert(R[0] == 0);
    ss_imp__Mtx_lock();
    assert(R[0] == 3 && mutex[9] == (UINT64_C(1) << 32) + SS_EMULATED_TID);
    ss_imp__Mtx_unlock();
    assert(R[0] == 0 && mutex[9] == UINT32_MAX);

    mutex[0] = 0x101; /* std::recursive_mutex: _Mtx_recursive | _Mtx_try. */
    ss_imp__Mtx_lock();
    ss_imp__Mtx_lock();
    assert(R[0] == 0 && mutex[9] == (UINT64_C(2) << 32) + SS_EMULATED_TID);
    ss_imp__Mtx_unlock();
    assert(mutex[9] == (UINT64_C(1) << 32) + SS_EMULATED_TID);

    R[1] = (uintptr_t)cv;
    ss_imp__Cnd_broadcast(); /* A broadcast before waiting must not complete a later wait. */
    R[2] = (uintptr_t)mutex;
    ss_imp__Cnd_wait();
    assert(R[0] == 0 && sleeps == 1 && mutex[9] == (UINT64_C(1) << 32) + SS_EMULATED_TID);
    R[1] = (uintptr_t)mutex;
    ss_imp__Mtx_unlock();
    assert(mutex[9] == UINT32_MAX);
}
"#;

#[test]
fn msvcp_in_place_mutex_and_condition_wait_preserve_guest_ownership() {
    run_linked_c_harness_ld(
        "msvcp_sync",
        C_MSVCP_SYNC_HARNESS,
        &["ss_sys.c"],
        "-O1",
        &["-Wl,--unresolved-symbols=ignore-all"],
    );
}

const C_WININET_SEEK_HARNESS: &str = r#"
#include <assert.h>
#include "ss_runtime.h"
#include "ss_act1_net.h"

uint64_t R[16];
static uint64_t stack[8];
static uint32_t last_error, requests;

void ss_set_last_error(uint32_t error) { last_error = error; }
int ss_inet_session_live(uint64_t h) { return h == 1; }

int ss_js_http_start(const char *method, uint32_t method_len, const char *url, uint32_t url_len,
                     const char *headers, uint32_t headers_len, const uint8_t *body, uint32_t body_len)
{
    (void)url; (void)url_len; (void)headers; (void)headers_len; (void)body; (void)body_len;
    assert(method_len == 3 && !memcmp(method, "GET", 3));
    requests++;
    return 7;
}

int ss_js_http_poll(int h, uint32_t *status, uint32_t *body, char *headers, uint32_t cap, uint32_t *len)
{
    (void)headers; (void)cap;
    assert(h == 7);
    *status = 200; *body = 5; *len = 0;
    return 1;
}

int ss_js_http_read(int h, uint32_t off, uint8_t *dst, uint32_t cap)
{
    assert(h == 7 && off <= 5 && cap <= 5 - off);
    memcpy(dst, "abcde" + off, cap);
    return cap;
}

void ss_js_http_close(int h) { assert(h == 7); }

static uint32_t seek(uint64_t h, uint32_t move, uint32_t *high, uint32_t mode)
{
    R[1] = h; R[2] = move; R[8] = (uintptr_t)high; R[9] = mode;
    ss_imp_InternetSetFilePointer();
    return R[0];
}

static uint32_t read_byte(uint64_t h, char *byte)
{
    uint32_t n = 99;
    R[1] = h; R[2] = (uintptr_t)byte; R[8] = 1; R[9] = (uintptr_t)&n;
    ss_imp_InternetReadFile();
    assert(R[0] == 1);
    return n;
}

int main(void)
{
    const uint16_t url[] = u"https://example.test/";
    uint32_t high = 1;
    char byte = 0;
    R[4] = (uintptr_t)stack;
    R[1] = 1;
    ss_imp_FtpOpenFileW();
    assert(R[0] == 0 && last_error == 12018);
    R[1] = 0;
    ss_imp_FtpOpenFileW();
    assert(R[0] == 0 && last_error == 6);
    assert(seek(0, 0, NULL, 0) == UINT32_MAX && last_error == 6);

    uint64_t h = ss_act1_open_url(1, (uintptr_t)url, 0, 0, 0);
    assert(h && requests == 1);
    assert(seek(h, 3, NULL, 0) == 3);
    assert(read_byte(h, &byte) == 1 && byte == 'd');
    assert(seek(h, (uint32_t)-3, NULL, 1) == 1);
    assert(seek(h, (uint32_t)-2, NULL, 1) == UINT32_MAX && last_error == 131);
    assert(read_byte(h, &byte) == 1 && byte == 'b');
    assert(seek(h, UINT32_MAX, &high, 0) == UINT32_MAX && high == 1 && last_error == 0);
    assert(seek(h, 0, NULL, 1) == UINT32_MAX && last_error == 87);
    assert(seek(h, (uint32_t)-1, NULL, 2) == 4);
    assert(read_byte(h, &byte) == 1 && byte == 'e');
    assert(read_byte(h, &byte) == 0);
    assert(seek(h, 0, NULL, 0) == UINT32_MAX && last_error == 12019);
    assert(requests == 1 && ss_act1_close_handle(h));
}
"#;

#[test]
fn wininet_seek_reads_the_cached_response_and_ftp_rejects_non_ftp_handles() {
    run_linked_c_harness("wininet_seek", C_WININET_SEEK_HARNESS, &["ss_act1_net.c"], "-O1");
}

/// Issue #2928 (IMP-01): the answers of runtime/ss_msvcp140.c, the msvcp140.dll stream and locale names, and the data import std::cout. Each function is called with
/// its registers set as the MSVC x64 ABI sets them (this in RCX; an indirect result in RDX for a member function and in RCX for a free function); the output is
/// discarded, so the answers are the return values of a stream with no buffer and no device. Every one of the 44 functions answers (none stops), and the IAT slot of
/// the data import holds the address of the object that the stream functions take as this.
const C_MSVCP140_STREAM_HARNESS: &str = r#"
#include <setjmp.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "ss_msvcp140.c"

#define CHECK(cond) do { if (!(cond)) { fprintf(stderr, "CHECK(%s) failed at line %d\n", #cond, __LINE__); exit(1); } } while (0)

uint64_t R[16];
static jmp_buf stop_jmp;
static int stops;

void ss_stop(const char *api, const char *why) { (void)api; (void)why; stops++; longjmp(stop_jmp, 1); }

/* image.c writes the value of a data import's IAT slot: here the slot at 0x180001000 holds the address of std::cout. */
const ss_data_slot ss_data_slots[] = { { UINT64_C(0x180001000), (const void *)ss_msvcp_cout_obj } };
const uint64_t ss_data_slot_count = 1;
/* The _Pfun row of ship6-imports.txt, as gen-tables emits it: the pseudo-VA 0x7ff900000010 names ss_imp_msvcp_smanip_pfun. */
const ss_resp_entry ss_resp_table[] = { { "msvcp140.dll", "_Smanip_Pfun", UINT64_C(0x7ff900000010), ss_imp_msvcp_smanip_pfun } };
const uint64_t ss_resp_count = 1;

static void (*pfun_of(uint64_t va))(void)
{
    for (uint64_t k = 0; k < ss_resp_count; k++)
        if (ss_resp_table[k].va == va) return ss_resp_table[k].fn;
    return NULL;
}

static int stops_of(void (*f)(void))
{
    stops = 0;
    if (setjmp(stop_jmp) == 0) {
        f();
    }
    return stops;
}

int main(void)
{
    static void (*const answers[])(void) = {
        ss_imp_msvcp_basic_ios_ctor, ss_imp_msvcp_basic_iostream_ctor, ss_imp_msvcp_basic_istream_ctor,
        ss_imp_msvcp_basic_ostream_ctor, ss_imp_msvcp_basic_streambuf_ctor, ss_imp_msvcp_basic_ios_dtor,
        ss_imp_msvcp_basic_iostream_dtor, ss_imp_msvcp_basic_istream_dtor, ss_imp_msvcp_basic_streambuf_dtor,
        ss_imp_msvcp_ostream_shl_int, ss_imp_msvcp_ostream_shl_double, ss_imp_msvcp_ostream_shl_manip,
        ss_imp_msvcp_ostream_shl_iosbase_manip, ss_imp_msvcp_ostream_vbase_dtor, ss_imp_msvcp_istream_ipfx,
        ss_imp_msvcp_streambuf_lock, ss_imp_msvcp_ostream_osfx, ss_imp_msvcp_syserror_map,
        ss_imp_msvcp_streambuf_unlock, ss_imp_msvcp_locale_classic, ss_imp_msvcp_ostream_flush,
        ss_imp_msvcp_ios_base_good, ss_imp_msvcp_streambuf_imbue, ss_imp_msvcp_streambuf_overflow,
        ss_imp_msvcp_streambuf_pbackfail, ss_imp_msvcp_ostream_put, ss_imp_msvcp_streambuf_sbumpc,
        ss_imp_msvcp_streambuf_seekoff, ss_imp_msvcp_streambuf_seekpos, ss_imp_msvcp_streambuf_setbuf,
        ss_imp_msvcp_setprecision, ss_imp_msvcp_basic_ios_setstate, ss_imp_msvcp_setw,
        ss_imp_msvcp_streambuf_sgetc, ss_imp_msvcp_streambuf_showmanyc, ss_imp_msvcp_streambuf_snextc,
        ss_imp_msvcp_streambuf_sputc, ss_imp_msvcp_streambuf_sputn, ss_imp_msvcp_streambuf_sync,
        ss_imp_msvcp_streambuf_uflow, ss_imp_msvcp_streambuf_underflow, ss_imp_msvcp_basic_ios_widen,
        ss_imp_msvcp_streambuf_xsgetn, ss_imp_msvcp_streambuf_xsputn,
    };
    uint64_t scratch[4] = { 0, 0, 0, 0 };
    uint64_t streambuf[3] = { 11, 22, 33 };
    uint64_t seek_result[4];
    void (*const seeks[])(void) = { ss_imp_msvcp_streambuf_seekoff, ss_imp_msvcp_streambuf_seekpos };
    uint64_t self = 0x2000;
    uint64_t cout_va;
    size_t i;

    CHECK(sizeof answers / sizeof answers[0] == 44);
    cout_va = ss_iat_data_value(UINT64_C(0x180001000));
    CHECK(cout_va == (uint64_t)(uintptr_t)ss_msvcp_cout_obj);
    CHECK(ss_iat_data_value(UINT64_C(0x180001008)) == 0);
    CHECK(ss_msvcp_cout_obj[0] == 0 && ss_msvcp_cout_obj[255] == 0);
    R[1] = cout_va;
    ss_imp_msvcp_ostream_flush();
    CHECK(R[0] == cout_va);
    R[1] = cout_va; R[2] = 'a';
    ss_imp_msvcp_ostream_put();
    CHECK(R[0] == cout_va);

    ss_imp_msvcp_locale_classic();
    CHECK(R[0] == (uint64_t)(uintptr_t)ss_msvcp_locale_classic_obj);
    ss_imp_msvcp_syserror_map();
    CHECK(strcmp((const char *)(uintptr_t)R[0], "unknown error") == 0);
    R[1] = (uint64_t)(uintptr_t)scratch; R[2] = 7;
    ss_imp_msvcp_setw();
    CHECK(R[0] == (uint64_t)(uintptr_t)scratch && scratch[1] == 7);
    CHECK(scratch[0] == UINT64_C(0x7ff900000010) && pfun_of(scratch[0]) == ss_imp_msvcp_smanip_pfun);
    CHECK(stops_of(pfun_of(scratch[0])) == 0);
    R[1] = (uint64_t)(uintptr_t)scratch; R[2] = 3;
    ss_imp_msvcp_setprecision();
    CHECK(R[0] == (uint64_t)(uintptr_t)scratch && scratch[1] == 3);
    CHECK(scratch[0] == UINT64_C(0x7ff900000010) && pfun_of(scratch[0]) == ss_imp_msvcp_smanip_pfun);
    CHECK(stops_of(pfun_of(scratch[0])) == 0);

    R[1] = self; R[2] = 'a';
    ss_imp_msvcp_basic_ios_widen();
    CHECK(R[0] == 'a');
    R[2] = 0xE9;
    ss_imp_msvcp_basic_ios_widen();
    CHECK(R[0] == 0xE9);

    ss_imp_msvcp_ios_base_good();
    CHECK(R[0] == 1);

    R[1] = self; R[2] = 'x';
    ss_imp_msvcp_streambuf_sputc();
    CHECK(R[0] == 'x');

    R[8] = 5;
    ss_imp_msvcp_streambuf_sputn();
    CHECK(R[0] == 5);
    ss_imp_msvcp_streambuf_xsputn();
    CHECK(R[0] == 5);
    R[8] = 9;
    ss_imp_msvcp_streambuf_xsgetn();
    CHECK(R[0] == 0);

    ss_imp_msvcp_streambuf_sgetc();
    CHECK((uint32_t)R[0] == 0xFFFFFFFFu);
    ss_imp_msvcp_streambuf_sbumpc();
    CHECK((uint32_t)R[0] == 0xFFFFFFFFu);
    ss_imp_msvcp_streambuf_snextc();
    CHECK((uint32_t)R[0] == 0xFFFFFFFFu);
    ss_imp_msvcp_streambuf_underflow();
    CHECK((uint32_t)R[0] == 0xFFFFFFFFu);
    ss_imp_msvcp_streambuf_uflow();
    CHECK((uint32_t)R[0] == 0xFFFFFFFFu);
    ss_imp_msvcp_streambuf_pbackfail();
    CHECK((uint32_t)R[0] == 0xFFFFFFFFu);

    R[2] = 0xFFFFFFFFu;
    ss_imp_msvcp_streambuf_overflow();
    CHECK(R[0] == 0);
    R[2] = 'q';
    ss_imp_msvcp_streambuf_overflow();
    CHECK(R[0] == 'q');

    ss_imp_msvcp_streambuf_showmanyc();
    CHECK((int64_t)R[0] == -1);
    ss_imp_msvcp_streambuf_sync();
    CHECK(R[0] == 0);
    ss_imp_msvcp_streambuf_setbuf();
    CHECK(R[0] == self);

    for (i = 0; i < sizeof seeks / sizeof seeks[0]; i++) {
        /* MSVC x64 fpos<_Mbstatet>: offset, file position, conversion state (8 bytes each). */
        for (size_t j = 0; j < 4; j++) seek_result[j] = 7;
        R[1] = (uint64_t)(uintptr_t)streambuf;
        R[2] = (uint64_t)(uintptr_t)seek_result;
        seeks[i]();
        CHECK(streambuf[0] == 11 && streambuf[1] == 22 && streambuf[2] == 33);
        CHECK(R[0] == (uint64_t)(uintptr_t)seek_result);
        CHECK(seek_result[0] == UINT64_MAX && seek_result[1] == 0 && seek_result[2] == 0);
        CHECK(seek_result[3] == 7);
    }

    R[1] = self; R[2] = 42;
    ss_imp_msvcp_ostream_shl_int();
    CHECK(R[0] == self);
    ss_imp_msvcp_ostream_shl_double();
    CHECK(R[0] == self);
    ss_imp_msvcp_ostream_shl_manip();
    CHECK(R[0] == self);
    ss_imp_msvcp_ostream_shl_iosbase_manip();
    CHECK(R[0] == self);

    ss_imp_msvcp_istream_ipfx();
    CHECK(R[0] == 0);

    for (i = 0; i < sizeof answers / sizeof answers[0]; i++) {
        R[1] = (uint64_t)(uintptr_t)scratch;
        R[2] = (answers[i] == seeks[0] || answers[i] == seeks[1]) ? (uint64_t)(uintptr_t)seek_result : 'x';
        R[8] = 5;
        CHECK(stops_of(answers[i]) == 0);
    }

    printf("ok\n");
    return 0;
}
"#;

#[test]
fn msvcp140_stream_and_locale_names_answer_the_discarded_stream_values() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..");
    let runtime = root.join("lift/runtime");
    let base = root.join(format!(".tmp-msvcp140-stream-{}", std::process::id()));
    let c = base.with_extension("c");
    let bin = base.with_extension("bin");
    let _cleanup = TempFiles(vec![c.clone(), bin.clone()]);
    fs::write(&c, C_MSVCP140_STREAM_HARNESS).expect("write msvcp140 stream test harness");
    let compile = Command::new("cc")
        .args([
            "-std=gnu11",
            "-O2",
            "-Wall",
            "-Wextra",
            "-Werror",
            "-Wno-attributes",
            "-Wno-deprecated-declarations",
            "-Wno-maybe-uninitialized",
        ])
        .arg("-I")
        .arg(&runtime)
        .arg(&c)
        .arg("-o")
        .arg(&bin)
        .output()
        .expect("compile msvcp140 stream test harness");
    assert!(compile.status.success(), "{}", String::from_utf8_lossy(&compile.stderr));
    let run = Command::new(&bin).output().expect("run msvcp140 stream test harness");
    assert!(
        run.status.success(),
        "{}{}",
        String::from_utf8_lossy(&run.stdout),
        String::from_utf8_lossy(&run.stderr)
    );
}

/// Issue #2928 (review): the data import is written into the IAT by image.c (image_load), not only by ss_iat_data_value. The harness writes a synthetic PE whose
/// import directory names std::cout (a data import) and one function of msvcp140.dll, loads it with image_load at its ImageBase, and checks the two IAT slots.
/// The data slot holds the object address, the function slot keeps its own VA, and a member call with the loaded slot as `this` returns that object.
const C_MSVCP140_IMAGE_HARNESS: &str = r#"
#include "image.c"
#include "ss_msvcp140.c"

#define CHECK(cond) do { if (!(cond)) { fprintf(stderr, "CHECK(%s) failed at line %d\n", #cond, __LINE__); exit(1); } } while (0)
#define IMAGE_BASE UINT64_C(0x140000000)

uint64_t R[16];
void ss_stop(const char *api, const char *why) { fprintf(stderr, "stop %s: %s\n", api, why); exit(2); }

/* The table that gen-tables emits for the data row of std::cout, at the absolute VA of its IAT slot (ImageBase + 0x1060). */
const ss_data_slot ss_data_slots[] = { { IMAGE_BASE + 0x1060, (const void *)ss_msvcp_cout_obj } };
const uint64_t ss_data_slot_count = 1;

static void put16(uint8_t *b, size_t o, uint16_t v) { memcpy(b + o, &v, 2); }
static void put32(uint8_t *b, size_t o, uint32_t v) { memcpy(b + o, &v, 4); }
static void put64(uint8_t *b, size_t o, uint64_t v) { memcpy(b + o, &v, 8); }

/* A PE32+ file: one section (.idata, RVA 0x1000, raw 0x400) with the import directory of msvcp140.dll. Its IAT is at RVA 0x1060 (slot 0: std::cout, slot 1: a function). */
static void write_pe(const char *path)
{
    static uint8_t f[0x1400];
    static const char dll[] = "msvcp140.dll";
    static const char data_name[] = "?cout@std@@3V?$basic_ostream@DU?$char_traits@D@std@@@1@A";
    static const char fn_name[] = "?flush@?$basic_ostream@DU?$char_traits@D@std@@@std@@QEAAAEAV12@XZ";
    uint8_t *s = f + 0x400;
    size_t opt = 0x98;
    FILE *fp;

    memcpy(f, "MZ", 2);
    put32(f, 0x3c, 0x80);
    memcpy(f + 0x80, "PE\0\0", 4);
    put16(f, 0x84, 0x8664);
    put16(f, 0x86, 1);
    put16(f, 0x94, 0xf0);
    put16(f, opt, 0x20b);
    put32(f, opt + 16, 0x1000);
    put64(f, opt + 24, IMAGE_BASE);
    put32(f, opt + 32, 0x1000);
    put32(f, opt + 36, 0x200);
    put32(f, opt + 56, 0x2000);
    put32(f, opt + 60, 0x400);
    put32(f, opt + 108, 16);
    put32(f, opt + 112 + 8, 0x1000);
    memcpy(f + opt + 0xf0, ".idata", 6);
    put32(f, opt + 0xf0 + 8, 0x1000);
    put32(f, opt + 0xf0 + 12, 0x1000);
    put32(f, opt + 0xf0 + 16, 0x1000);
    put32(f, opt + 0xf0 + 20, 0x400);

    put32(s, 0x00, 0x1040);
    put32(s, 0x0c, 0x1080);
    put32(s, 0x10, 0x1060);
    put64(s, 0x40, 0x10a0);
    put64(s, 0x48, 0x10e0);
    put64(s, 0x60, 0x10a0);
    put64(s, 0x68, 0x10e0);
    memcpy(s + 0x80, dll, sizeof dll);
    put16(s, 0xa0, 0);
    memcpy(s + 0xa2, data_name, sizeof data_name);
    put16(s, 0xe0, 0);
    memcpy(s + 0xe2, fn_name, sizeof fn_name);

    fp = fopen(path, "wb");
    CHECK(fp != NULL);
    CHECK(fwrite(f, 1, sizeof f, fp) == sizeof f);
    CHECK(fclose(fp) == 0);
}

int main(int argc, char **argv)
{
    harness_image img;
    char err[128];
    uint64_t data_slot = 0, fn_slot = 0;

    CHECK(argc == 2);
    write_pe(argv[1]);
    if (image_load(argv[1], &img, err, sizeof err) != 0) {
        fprintf(stderr, "image_load: %s\n", err);
        return 1;
    }
    CHECK(img.base == IMAGE_BASE && img.nimports == 2);
    memcpy(&data_slot, (const void *)(uintptr_t)(IMAGE_BASE + 0x1060), 8);
    memcpy(&fn_slot, (const void *)(uintptr_t)(IMAGE_BASE + 0x1068), 8);
    CHECK(data_slot == (uint64_t)(uintptr_t)ss_msvcp_cout_obj);
    CHECK(fn_slot == IMAGE_BASE + 0x1068);

    R[1] = data_slot;
    ss_imp_msvcp_ostream_flush();
    CHECK(R[0] == (uint64_t)(uintptr_t)ss_msvcp_cout_obj);

    printf("ok\n");
    return 0;
}
"#;

#[test]
fn a_loaded_image_writes_the_std_cout_object_into_its_data_import_slot() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..");
    let runtime = root.join("lift/runtime");
    let harness = root.join("lift/harness");
    let base = root.join(format!(".tmp-msvcp140-image-{}", std::process::id()));
    let c = base.with_extension("c");
    let bin = base.with_extension("bin");
    let pe = base.with_extension("exe");
    let _cleanup = TempFiles(vec![c.clone(), bin.clone(), pe.clone()]);
    fs::write(&c, C_MSVCP140_IMAGE_HARNESS).expect("write msvcp140 image test harness");
    let compile = Command::new("cc")
        .args([
            "-std=gnu11",
            "-O2",
            "-Wall",
            "-Wextra",
            "-Werror",
            "-Wno-attributes",
            "-Wno-deprecated-declarations",
            "-Wno-maybe-uninitialized",
        ])
        .arg("-I")
        .arg(&harness)
        .arg("-I")
        .arg(&runtime)
        .arg(&c)
        .arg("-o")
        .arg(&bin)
        .output()
        .expect("compile msvcp140 image test harness");
    assert!(compile.status.success(), "{}", String::from_utf8_lossy(&compile.stderr));
    let run = Command::new(&bin)
        .arg(&pe)
        .output()
        .expect("run msvcp140 image test harness");
    assert!(
        run.status.success(),
        "{}{}",
        String::from_utf8_lossy(&run.stdout),
        String::from_utf8_lossy(&run.stderr)
    );
}

/// Issue #2915: the api-ms-win-crt answers of Vital.vst3 that runtime/ss_env.c gives (the wide character classes and case mapping, rand, and the string-to-number
/// conversions). A character is in rcx and the answer in rax; a conversion's end pointer is written to the guest slot in rdx, and strtod's result is in xmm0.
/// rand is the Microsoft sequence from the seed 1 (41, 18467, 6334, ...).
const C_CRT_STRING_CONVERT_HARNESS: &str = r#"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_imports.h"
#include "ss_env.h"
#include "ss_xmm.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

uint64_t R[16];
ss_xmm X[16];

void ss_set_last_error(uint32_t code) { (void)code; }

int main(void)
{
    R[1] = L'a'; ss_imp_iswalpha(); CHECK(R[0] != 0);
    R[1] = L'_'; ss_imp_iswalpha(); CHECK(R[0] == 0);
    R[1] = L'9'; ss_imp_iswdigit(); CHECK(R[0] != 0);
    R[1] = L' '; ss_imp_iswspace(); CHECK(R[0] != 0);
    R[1] = L'q'; ss_imp_iswlower(); CHECK(R[0] != 0);
    R[1] = L'Q'; ss_imp_iswupper(); CHECK(R[0] != 0);
    R[1] = L'_'; ss_imp_iswalnum(); CHECK(R[0] == 0);
    R[1] = L'b'; ss_imp_towupper(); CHECK(R[0] == L'B');
    R[1] = L'Y'; ss_imp_towlower(); CHECK(R[0] == L'y');

    R[1] = 0; ss_imp_rand(); CHECK(R[0] == 41);
    ss_imp_rand(); CHECK(R[0] == 18467);
    ss_imp_rand(); CHECK(R[0] == 6334);

    {
        const char *num = "  -123abc";
        uint64_t end = 0;
        R[1] = (uint64_t)(uintptr_t)num; R[2] = (uint64_t)(uintptr_t)&end; R[8] = 10;
        ss_imp_strtoll();
        CHECK((int64_t)R[0] == -123);
        CHECK(end == (uint64_t)(uintptr_t)(num + 6));
    }
    {
        const char *num = "ff!";
        uint64_t end = 0;
        R[1] = (uint64_t)(uintptr_t)num; R[2] = (uint64_t)(uintptr_t)&end; R[8] = 16;
        ss_imp_strtoull();
        CHECK(R[0] == 255u);
        CHECK(end == (uint64_t)(uintptr_t)(num + 2));
    }
    {
        const char *num = "  42x";
        R[1] = (uint64_t)(uintptr_t)num; R[2] = 0;
        ss_imp_atoi();
        CHECK((int32_t)R[0] == 42);
    }
    {
        const char *num = "-9000000000";
        R[1] = (uint64_t)(uintptr_t)num;
        ss_imp__atoi64();
        CHECK((int64_t)R[0] == -9000000000LL);
    }
    {
        const char *num = "2.5e1 rest";
        uint64_t end = 0;
        R[1] = (uint64_t)(uintptr_t)num; R[2] = (uint64_t)(uintptr_t)&end; R[8] = 0;
        ss_imp_strtod();
        CHECK(X[0].f64[0] == 25.0);
        CHECK(end == (uint64_t)(uintptr_t)(num + 5));
        R[1] = (uint64_t)(uintptr_t)"0.5"; R[2] = 0; R[8] = 0;
        ss_imp__strtod_l();
        CHECK(X[0].f64[0] == 0.5);
    }
    return 0;
}
"#;

#[test]
fn crt_string_convert_and_rand_answer_like_the_c_library() {
    run_linked_c_harness_ld(
        "crt_string_convert",
        C_CRT_STRING_CONVERT_HARNESS,
        &["ss_env.c"],
        "-O0",
        &["-lm", "-Wl,--unresolved-symbols=ignore-all"],
    );
}

/// Issue #2915: the UCRT answers that runtime/ss_crt_vital.c and runtime/ss_env.c give for Vital.vst3 (heap, aligned heap, multibyte conversions, getenv,
/// the C locale, the onexit and init tables, qsort, the struct tm times and wcsftime). A guest function is a host function here: the ss_call_guest stub
/// calls it with four arguments, which is what the runtime passes. The expected values are the C library's for the same inputs; the times are 1970-01-01
/// and 1700000000 (2023-11-14 22:13:20 UTC, a Tuesday, the 318th day of the year).
const C_CRT_VITAL_UCRT_HARNESS: &str = r#"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <wchar.h>

#include "ss_runtime.h"
#include "ss_imports.h"
#include "ss_env.h"
#include "ss_crt_vital.h"
#include "ss_xmm.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

uint64_t R[16];
ss_xmm X[16];

static int errno_seen;
static int order[8];
static int order_n;
static int init_count;

void ss_set_last_error(uint32_t code) { (void)code; }
void ss_ucrt_set_errno(int e) { errno_seen = e; }

uint64_t ss_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9)
{
    typedef uint64_t (*fn4)(uint64_t, uint64_t, uint64_t, uint64_t);
    return ((fn4)(uintptr_t)va)(rcx, rdx, r8, r9);
}

static uint64_t mark1(uint64_t a, uint64_t b, uint64_t c, uint64_t d) { (void)a; (void)b; (void)c; (void)d; order[order_n++] = 1; return 0; }
static uint64_t mark2(uint64_t a, uint64_t b, uint64_t c, uint64_t d) { (void)a; (void)b; (void)c; (void)d; order[order_n++] = 2; return 0; }
static uint64_t mark3(uint64_t a, uint64_t b, uint64_t c, uint64_t d) { (void)a; (void)b; (void)c; (void)d; order[order_n++] = 3; return 0; }
static void init_a(void) { init_count += 1; }
static void init_b(void) { init_count += 10; }

static uint64_t cmp_u32(uint64_t a, uint64_t b, uint64_t c, uint64_t d)
{
    uint32_t x = *(uint32_t *)(uintptr_t)a, y = *(uint32_t *)(uintptr_t)b;
    (void)c; (void)d;
    return x < y ? (uint64_t)-1 : (x > y ? 1 : 0);
}

int main(void)
{
    uint8_t *p, *p2, *a, *b;
    uint16_t dst[8] = { 0 };
    uint16_t wsrc[] = { 'x', 'y', 0 };
    char cdst[8] = { 0 };
    const char *src = "AB7";
    const char *hi = "\xe9";
    uint64_t table[3];
    uint64_t onexit[3] = { 0, 0, 0 };
    uint32_t arr[5] = { 5, 1, 4, 2, 3 };
    uint8_t tm[36];
    uint8_t tm2[36];
    int32_t *f, *f2;
    int64_t t;
    uint16_t out[32];
    static const uint16_t fmt[] = { '%', 'Y', '-', '%', 'm', '-', '%', 'd', ' ', '%', 'H', ':', '%', 'M', ':', '%', 'S', 0 };
    static const char want[] = "2023-11-14 22:13:20";
    size_t i;
    uint8_t *lc;
    uint64_t dp, wdp;

    R[1] = 16; ss_imp_malloc(); p = (uint8_t *)(uintptr_t)R[0]; CHECK(p != NULL);
    memset(p, 7, 16);
    R[1] = 4; R[2] = 8; ss_imp_calloc(); p2 = (uint8_t *)(uintptr_t)R[0]; CHECK(p2 != NULL);
    for (i = 0; i < 32; i++) CHECK(p2[i] == 0);
    R[1] = (uint64_t)(uintptr_t)p; R[2] = 64; ss_imp_realloc(); p2 = (uint8_t *)(uintptr_t)R[0]; CHECK(p2 != NULL);
    CHECK(p2[0] == 7 && p2[15] == 7);
    R[1] = (uint64_t)(uintptr_t)p2; ss_imp_free();

    R[1] = 100; R[2] = 64; ss_imp__aligned_malloc(); a = (uint8_t *)(uintptr_t)R[0];
    CHECK(a != NULL && ((uintptr_t)a % 64) == 0);
    memset(a, 3, 100);
    R[1] = (uint64_t)(uintptr_t)a; R[2] = 300; R[8] = 128; ss_imp__aligned_realloc(); b = (uint8_t *)(uintptr_t)R[0];
    CHECK(b != NULL && ((uintptr_t)b % 128) == 0 && b[0] == 3 && b[99] == 3);
    R[1] = (uint64_t)(uintptr_t)b; ss_imp__aligned_free();
    R[1] = 8; R[2] = 3; errno_seen = 0; ss_imp__aligned_malloc(); CHECK(R[0] == 0 && errno_seen == 22);

    R[1] = (uint64_t)(uintptr_t)dst; R[2] = (uint64_t)(uintptr_t)src; R[8] = 8; ss_imp_mbstowcs();
    CHECK(R[0] == 3 && dst[0] == 'A' && dst[1] == 'B' && dst[2] == '7' && dst[3] == 0);
    R[1] = 0; R[2] = (uint64_t)(uintptr_t)hi; R[8] = 0; errno_seen = 0; ss_imp_mbstowcs();
    CHECK((int64_t)R[0] == -1 && errno_seen == 42);
    R[1] = (uint64_t)(uintptr_t)cdst; R[2] = (uint64_t)(uintptr_t)wsrc; R[8] = 2; ss_imp_wcstombs();
    CHECK(R[0] == 2 && memcmp(cdst, "xy", 2) == 0 && cdst[2] == 0);
    {
        /* A count that size_t cannot hold is no limit (Issue #2915 review): on a 32-bit size_t, 2^32 + 4 would cut the 20-unit string at 4. */
        uint16_t wide_big[24];
        char narrow_big[24];

        R[1] = (uint64_t)(uintptr_t)wide_big; R[2] = (uint64_t)(uintptr_t)"abcdefghijklmnopqrst"; R[8] = (UINT64_C(1) << 32) + 4; ss_imp_mbstowcs();
        CHECK(R[0] == 20 && wide_big[0] == 'a' && wide_big[19] == 't' && wide_big[20] == 0);
        R[1] = (uint64_t)(uintptr_t)narrow_big; R[2] = (uint64_t)(uintptr_t)wide_big; R[8] = (UINT64_C(1) << 32) + 4; ss_imp_wcstombs();
        CHECK(R[0] == 20 && narrow_big[0] == 'a' && narrow_big[19] == 't' && narrow_big[20] == 0);
    }

    R[1] = (uint64_t)(uintptr_t)"SystemRoot"; ss_imp_getenv();
    CHECK(R[0] != 0 && strcmp((const char *)(uintptr_t)R[0], SS_VIRTUAL_WINDOWS_DIR) == 0);
    R[1] = (uint64_t)(uintptr_t)"NO_SUCH_VARIABLE_2915"; ss_imp_getenv(); CHECK(R[0] == 0);

    R[1] = 0; R[2] = (uint64_t)(uintptr_t)"C"; ss_imp__create_locale(); CHECK(R[0] != 0);
    R[2] = (uint64_t)(uintptr_t)"de-DE"; ss_imp__create_locale(); CHECK(R[0] == 0);
    ss_imp_localeconv();
    lc = (uint8_t *)(uintptr_t)R[0];
    memcpy(&dp, lc, 8);
    memcpy(&wdp, lc + 88, 8);
    CHECK(strcmp((const char *)(uintptr_t)dp, ".") == 0);
    CHECK(((const uint16_t *)(uintptr_t)wdp)[0] == '.' && ((const uint16_t *)(uintptr_t)wdp)[1] == 0);
    CHECK(lc[80] == 127 && lc[87] == 127);

    R[1] = (uint64_t)(uintptr_t)arr; R[2] = 5; R[8] = 4; R[9] = (uint64_t)(uintptr_t)cmp_u32; ss_imp_qsort();
    CHECK(arr[0] == 1 && arr[1] == 2 && arr[2] == 3 && arr[3] == 4 && arr[4] == 5);

    table[0] = (uint64_t)(uintptr_t)init_a; table[1] = 0; table[2] = (uint64_t)(uintptr_t)init_b;
    R[1] = (uint64_t)(uintptr_t)table; R[2] = (uint64_t)(uintptr_t)(table + 3); ss_imp__initterm();
    CHECK(init_count == 11);

    R[1] = (uint64_t)(uintptr_t)onexit; ss_imp__initialize_onexit_table(); CHECK(R[0] == 0);
    R[1] = (uint64_t)(uintptr_t)onexit; R[2] = (uint64_t)(uintptr_t)mark1; ss_imp__register_onexit_function(); CHECK(R[0] == 0);
    R[1] = (uint64_t)(uintptr_t)onexit; R[2] = (uint64_t)(uintptr_t)mark2; ss_imp__register_onexit_function(); CHECK(R[0] == 0);
    R[1] = (uint64_t)(uintptr_t)onexit; R[2] = (uint64_t)(uintptr_t)mark3; ss_imp__register_onexit_function(); CHECK(R[0] == 0);
    R[1] = (uint64_t)(uintptr_t)onexit; ss_imp__execute_onexit_table(); CHECK(R[0] == 0);
    CHECK(order_n == 3 && order[0] == 3 && order[1] == 2 && order[2] == 1);

    t = 0;
    R[1] = (uint64_t)(uintptr_t)tm; R[2] = (uint64_t)(uintptr_t)&t; ss_imp__gmtime64_s(); CHECK(R[0] == 0);
    f = (int32_t *)tm;
    CHECK(f[0] == 0 && f[3] == 1 && f[4] == 0 && f[5] == 70 && f[6] == 4 && f[7] == 0);
    t = 1700000000;
    R[1] = (uint64_t)(uintptr_t)tm; R[2] = (uint64_t)(uintptr_t)&t; ss_imp__localtime64_s(); CHECK(R[0] == 0);
    CHECK(f[0] == 20 && f[1] == 13 && f[2] == 22 && f[3] == 14 && f[4] == 10 && f[5] == 123 && f[6] == 2 && f[7] == 317);
    t = -1;
    R[1] = (uint64_t)(uintptr_t)tm; R[2] = (uint64_t)(uintptr_t)&t; ss_imp__gmtime64_s(); CHECK(R[0] == 22);

    f2 = (int32_t *)tm2;
    f2[0] = 0; f2[1] = 0; f2[2] = 0; f2[3] = 1; f2[4] = 12; f2[5] = 70; f2[6] = 0; f2[7] = 0; f2[8] = 0;
    R[1] = (uint64_t)(uintptr_t)tm2; ss_imp__mktime64();
    CHECK((int64_t)R[0] == 31536000 && f2[4] == 0 && f2[5] == 71);

    R[1] = (uint64_t)(uintptr_t)tm; R[2] = (uint64_t)(uintptr_t)&t; t = 1700000000; ss_imp__gmtime64_s();
    R[1] = (uint64_t)(uintptr_t)out; R[2] = 32; R[8] = (uint64_t)(uintptr_t)fmt; R[9] = (uint64_t)(uintptr_t)tm; ss_imp_wcsftime();
    CHECK(R[0] == strlen(want));
    for (i = 0; i < strlen(want); i++) CHECK(out[i] == (uint16_t)want[i]);
    CHECK(out[strlen(want)] == 0);

    /* max is a 64-bit count (Issue #2915 review): a size_t of 32 bits must not cut 2^32 + 4 to 4 and report the text (20 units with its NUL) as too long. The
     * limit itself is checked on the small counts: 20 units fit, 19 do not. */
    R[1] = (uint64_t)(uintptr_t)out; R[2] = (UINT64_C(1) << 32) + 4; R[8] = (uint64_t)(uintptr_t)fmt; R[9] = (uint64_t)(uintptr_t)tm; ss_imp_wcsftime();
    CHECK(R[0] == strlen(want));
    for (i = 0; i < strlen(want); i++) CHECK(out[i] == (uint16_t)want[i]);
    R[1] = (uint64_t)(uintptr_t)out; R[2] = 20; R[8] = (uint64_t)(uintptr_t)fmt; R[9] = (uint64_t)(uintptr_t)tm; ss_imp_wcsftime();
    CHECK(R[0] == strlen(want));
    R[1] = (uint64_t)(uintptr_t)out; R[2] = 19; R[8] = (uint64_t)(uintptr_t)fmt; R[9] = (uint64_t)(uintptr_t)tm; ss_imp_wcsftime();
    CHECK(R[0] == 0);

    printf("ok\n");
    return 0;
}
"#;

#[test]
fn crt_heap_convert_locale_time_and_utility_answer_like_the_c_library() {
    run_linked_c_harness_ld(
        "crt_vital_ucrt",
        C_CRT_VITAL_UCRT_HARNESS,
        &["ss_env.c", "ss_crt_vital.c"],
        "-O0",
        &["-lm", "-Wl,--unresolved-symbols=ignore-all"],
    );
}

/// Issue #2915 and #3087: a longjmp whose setjmp frame is not live stops by name (the return address of the jump buffer has no landing). The run
/// ends with the name of the entry in the message, so nothing goes on past it. A live frame is tested in vcruntime_setjmp.rs.
const C_VCRUNTIME_STOP_HARNESS: &str = r#"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

#include "ss_runtime.h"
#include "ss_imports.h"
#include "ss_crt_vital.h"
#include "ss_xmm.h"

uint64_t R[16];
ss_xmm X[16];

void ss_set_last_error(uint32_t code) { (void)code; }
void ss_ucrt_set_errno(int e) { (void)e; }

uint64_t ss_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9)
{
    (void)va; (void)rcx; (void)rdx; (void)r8; (void)r9;
    return 0;
}

static uint64_t jump_buffer[32];

int main(void)
{
    R[1] = (uint64_t)(uintptr_t)jump_buffer;
    R[2] = 1;
    ss_imp_longjmp();
    return 0;
}
"#;

#[test]
fn vcruntime_entries_that_are_not_modelled_stop_by_name() {
    let run = run_linked_c_harness_output(
        "crt_vital_vcruntime_stop",
        C_VCRUNTIME_STOP_HARNESS,
        &["ss_env.c", "ss_crt_vital.c", "ss_x87ctl.c", "ss_mxcsr.c"],
        "-O0",
        &[],
        &["-lm", "-Wl,--unresolved-symbols=ignore-all"],
        &[],
    );

    assert!(!run.status.success(), "longjmp must stop the run");
    let err = String::from_utf8_lossy(&run.stderr);
    assert!(
        err.contains("fle: longjmp: a longjmp whose setjmp frame is not live"),
        "the stop names the entry: {err}"
    );
}

/// Issue #2915: the ws2_32 answers that runtime/ss_wall_net.c gives for the Vital body (getaddrinfo, freeaddrinfo, ordinals 7, 10, 12 and 151). A started
/// Winsock is never there, so the calls that need one answer WSANOTINITIALISED (10093) or SOCKET_ERROR; __WSAFDIsSet reads the fd_set (count, then SOCKET
/// entries from offset 8).
const C_WS2_32_VITAL_HARNESS: &str = r#"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

#include "ss_runtime.h"
#include "ss_imports.h"
#include "ss_wall_net.h"
#include "ss_xmm.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

uint64_t R[16];
ss_xmm X[16];

static int last_error;
void ss_set_last_error(uint32_t code) { last_error = (int)code; }
void ss_ucrt_set_errno(int e) { (void)e; }

uint64_t ss_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9)
{
    (void)va; (void)rcx; (void)rdx; (void)r8; (void)r9;
    return 0;
}

int main(void)
{
    uint64_t set[3] = { 2, 7, 9 };

    R[1] = 0; R[2] = 0; R[8] = 0; R[9] = 0; ss_imp_getaddrinfo();
    CHECK(R[0] == 10093 && last_error == 10093);
    R[1] = 0; ss_imp_freeaddrinfo();
    R[1] = 0; ss_imp_getsockopt(); CHECK((int32_t)R[0] == -1);
    R[1] = 0; ss_imp_ioctlsocket(); CHECK((int32_t)R[0] == -1);
    R[1] = 0; ss_imp_inet_ntoa(); CHECK(R[0] == 0);

    R[1] = 9; R[2] = (uint64_t)(uintptr_t)set; ss_imp___WSAFDIsSet(); CHECK(R[0] == 1);
    R[1] = 8; R[2] = (uint64_t)(uintptr_t)set; ss_imp___WSAFDIsSet(); CHECK(R[0] == 0);
    R[1] = 7; R[2] = (uint64_t)(uintptr_t)set; ss_imp___WSAFDIsSet(); CHECK(R[0] == 1);

    printf("ok\n");
    return 0;
}
"#;

#[test]
fn ws2_32_answers_for_vital_are_no_network_answers() {
    run_linked_c_harness_ld(
        "ws2_32_vital",
        C_WS2_32_VITAL_HARNESS,
        &["ss_env.c", "ss_wall_net.c"],
        "-O0",
        &["-lm", "-Wl,--unresolved-symbols=ignore-all"],
    );
}

/// Issue #2915 (review of PR #3005): the runtime answers that the first harness does not reach. The aligned heap refuses a size whose sum with the alignment and
/// the header wraps (ENOMEM, no block, and _aligned_realloc keeps the old block); _fpreset resets the x87 control, status and tag words; _callnewh answers
/// "do not retry"; _initterm_e stops at the first nonzero answer; _crt_atexit and _cexit run the process table last in first out; _beginthreadex and
/// _endthreadex forward to CreateThread and ExitThread (stubbed here: the thread runtime is not linked); _ftime64_s gives the time of the FILETIME stub.
const C_CRT_VITAL_RUNTIME_HARNESS: &str = r#"
#include <setjmp.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_imports.h"
#include "ss_env.h"
#include "ss_crt_vital.h"
#include "ss_time.h"
#include "ss_x87ctl.h"
#include "ss_xmm.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

uint64_t R[16];
ss_xmm X[16];

static int errno_seen;
static int order[8];
static int order_n;
static int init_calls;
static uint64_t thread_args[4];
static int thread_calls;
static int exit_thread_calls;

void ss_set_last_error(uint32_t code) { (void)code; }
void ss_ucrt_set_errno(int e) { errno_seen = e; }

uint64_t ss_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9)
{
    typedef uint64_t (*fn4)(uint64_t, uint64_t, uint64_t, uint64_t);
    uint64_t r = ((fn4)(uintptr_t)va)(rcx, rdx, r8, r9);

    /* ss_call_guest_args restores only the callee-saved registers: the volatile ones keep what the guest function left in them (Issue #2915 review). */
    R[1] = 0; R[2] = 0; R[8] = 0; R[9] = 0;
    return r;
}

void ss_imp_CreateThread(void)
{
    thread_calls++;
    thread_args[0] = R[1];
    thread_args[1] = R[2];
    thread_args[2] = R[8];
    thread_args[3] = R[9];
    R[0] = 0x4C0u;
}

static jmp_buf exit_jmp;

void ss_imp_ExitThread(void) __attribute__((noreturn));
void ss_imp_ExitThread(void)
{
    exit_thread_calls++;
    longjmp(exit_jmp, 1);
}

/* The system time 2023-11-14 22:13:20.234 UTC as a FILETIME (100 ns units from 1601-01-01). */
void ss_imp_GetSystemTimeAsFileTime(void)
{
    uint64_t ft = (UINT64_C(11644473600) + 1700000000u) * 10000000u + 234u * 10000u;
    memcpy((void *)(uintptr_t)R[1], &ft, 8);
}

static uint64_t mark1(uint64_t a, uint64_t b, uint64_t c, uint64_t d) { (void)a; (void)b; (void)c; (void)d; order[order_n++] = 1; return 0; }
static uint64_t mark2(uint64_t a, uint64_t b, uint64_t c, uint64_t d) { (void)a; (void)b; (void)c; (void)d; order[order_n++] = 2; return 0; }
static uint64_t init_ok(uint64_t a, uint64_t b, uint64_t c, uint64_t d) { (void)a; (void)b; (void)c; (void)d; init_calls++; return 0; }
static uint64_t init_fail(uint64_t a, uint64_t b, uint64_t c, uint64_t d) { (void)a; (void)b; (void)c; (void)d; init_calls++; return 7; }
static uint64_t init_never(uint64_t a, uint64_t b, uint64_t c, uint64_t d) { (void)a; (void)b; (void)c; (void)d; init_calls++; return 0; }

int main(void)
{
    uint8_t *a;
    uint64_t table[3];
    uint8_t tb[24];
    int64_t secs = 0;
    uint16_t millis = 0, zone = 0, dst = 0;

    R[1] = UINT64_MAX - 15; R[2] = 8; errno_seen = 0; ss_imp__aligned_malloc();
    CHECK(R[0] == 0 && errno_seen == 12);
    R[1] = UINT64_C(1) << 63; R[2] = UINT64_C(1) << 63; errno_seen = 0; ss_imp__aligned_malloc();
    CHECK(R[0] == 0 && errno_seen == 12);

    R[1] = 100; R[2] = 64; ss_imp__aligned_malloc(); a = (uint8_t *)(uintptr_t)R[0];
    CHECK(a != NULL);
    memset(a, 3, 100);
    R[1] = (uint64_t)(uintptr_t)a; R[2] = UINT64_MAX - 15; R[8] = 64; errno_seen = 0; ss_imp__aligned_realloc();
    CHECK(R[0] == 0 && errno_seen == 12 && a[0] == 3 && a[99] == 3);
    R[1] = (uint64_t)(uintptr_t)a; ss_imp__aligned_free();

    /* A size that size_t cannot hold fails (Issue #2915 review): on a 32-bit size_t, 2^32 + 16 would be a 16-byte block that the guest writes past. On a 64-bit
     * host the request reaches the host allocator, so only the block (or the NULL) it returns is freed here. */
    {
        const uint64_t big = (UINT64_C(1) << 32) + 16;
        uint8_t *q;

        R[1] = big; errno_seen = 0; ss_imp_malloc(); q = (uint8_t *)(uintptr_t)R[0];
        if (sizeof(size_t) == 4) CHECK(q == NULL && errno_seen == 12);
        free(q);
        R[1] = big; R[2] = 1; errno_seen = 0; ss_imp_calloc(); q = (uint8_t *)(uintptr_t)R[0];
        if (sizeof(size_t) == 4) CHECK(q == NULL && errno_seen == 12);
        free(q);
        R[1] = big; R[2] = 64; errno_seen = 0; ss_imp__aligned_malloc(); q = (uint8_t *)(uintptr_t)R[0];
        if (sizeof(size_t) == 4) CHECK(q == NULL && errno_seen == 12);
        if (q) { R[1] = (uint64_t)(uintptr_t)q; ss_imp__aligned_free(); }

        R[1] = 100; ss_imp_malloc(); a = (uint8_t *)(uintptr_t)R[0]; CHECK(a != NULL);
        memset(a, 5, 100);
        R[1] = (uint64_t)(uintptr_t)a; R[2] = big; errno_seen = 0; ss_imp_realloc(); q = (uint8_t *)(uintptr_t)R[0];
        if (sizeof(size_t) == 4) CHECK(q == NULL && errno_seen == 12 && a[0] == 5 && a[99] == 5);
        free(q ? q : a);
    }

    ss_x87.cw = 0x0F7Fu; ss_x87.sw = 0x0041u; ss_x87.tw = 0x0000u;
    ss_imp__fpreset();
    CHECK(ss_x87.cw == 0x037Fu && ss_x87.sw == 0u && ss_x87.tw == 0xFFFFu);

    R[0] = 99; ss_imp__callnewh();
    CHECK(R[0] == 0);

    table[0] = (uint64_t)(uintptr_t)init_ok;
    table[1] = (uint64_t)(uintptr_t)init_fail;
    table[2] = (uint64_t)(uintptr_t)init_never;
    R[1] = (uint64_t)(uintptr_t)table; R[2] = (uint64_t)(uintptr_t)(table + 3); ss_imp__initterm_e();
    CHECK(R[0] == 7 && init_calls == 2);

    /* The guest function leaves R[2] at 0 after each call: the table is still walked to its end (the end is read before the first call). */
    init_calls = 0;
    table[0] = (uint64_t)(uintptr_t)init_ok; table[1] = (uint64_t)(uintptr_t)init_ok; table[2] = (uint64_t)(uintptr_t)init_ok;
    R[1] = (uint64_t)(uintptr_t)table; R[2] = (uint64_t)(uintptr_t)(table + 3); ss_imp__initterm_e();
    CHECK(R[0] == 0 && init_calls == 3);
    init_calls = 0;
    table[1] = 0;
    R[1] = (uint64_t)(uintptr_t)table; R[2] = (uint64_t)(uintptr_t)(table + 3); ss_imp__initterm();
    CHECK(init_calls == 2);

    R[1] = (uint64_t)(uintptr_t)mark1; ss_imp__crt_atexit(); CHECK(R[0] == 0);
    R[1] = (uint64_t)(uintptr_t)mark2; ss_imp__crt_atexit(); CHECK(R[0] == 0);
    R[1] = 0; ss_imp__crt_atexit(); CHECK((int32_t)R[0] == -1);
    ss_imp__cexit();
    CHECK(order_n == 2 && order[0] == 2 && order[1] == 1);
    ss_imp__cexit();
    CHECK(order_n == 2);

    R[1] = 0; R[2] = 0x1000; R[8] = 0x2000; R[9] = 0x3000; ss_imp__beginthreadex();
    CHECK(R[0] == 0x4C0u && thread_calls == 1);
    CHECK(thread_args[1] == 0x1000u && thread_args[2] == 0x2000u && thread_args[3] == 0x3000u);
    if (setjmp(exit_jmp) == 0) ss_imp__endthreadex();
    CHECK(exit_thread_calls == 1);

    R[1] = (uint64_t)(uintptr_t)tb; ss_imp__ftime64_s();
    memcpy(&secs, tb, 8);
    memcpy(&millis, tb + 8, 2);
    memcpy(&zone, tb + 10, 2);
    memcpy(&dst, tb + 12, 2);
    CHECK(R[0] == 0 && secs == 1700000000 && millis == 234);
    CHECK((int16_t)zone == SS_TZ_BIAS_MINUTES && dst == 0);

    printf("ok\n");
    return 0;
}
"#;

#[test]
fn crt_vital_aligned_heap_fpreset_atexit_and_thread_entries_answer_like_the_c_library() {
    run_linked_c_harness_ld(
        "crt_vital_runtime",
        C_CRT_VITAL_RUNTIME_HARNESS,
        &["ss_env.c", "ss_crt_vital.c", "ss_x87ctl.c"],
        "-O0",
        &["-lm", "-Wl,--unresolved-symbols=ignore-all"],
    );
}

/// Issue #2915 (review of PR #3005): a guest pointer above 4 GiB stops the run in the wasm build (ss_addr_opt, ss_runtime.h), where it was truncated before, and a
/// NULL passes through. The harness sets SS_CHECK_HI32 (the wasm build's check) and records the stop by longjmp; it never passes a heap block to the checked
/// functions, because a native heap block can lie above 4 GiB.
const C_CRT_VITAL_POINTER_HARNESS: &str = r#"
#include <setjmp.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_imports.h"
#include "ss_env.h"
#include "ss_crt_vital.h"
#include "ss_xmm.h"

#define BAD_ADDR (((uint64_t)1 << 32) + 0x1000)

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

uint64_t R[16];
ss_xmm X[16];

static jmp_buf stop_jmp;
static int stops;
static uint64_t stop_addr;

void ss_set_last_error(uint32_t code) { (void)code; }
void ss_ucrt_set_errno(int e) { (void)e; }

void ss_addr_fault(uint64_t a, unsigned n, int store)
{
    (void)n;
    (void)store;
    stops++;
    stop_addr = a;
    longjmp(stop_jmp, 1);
}

int main(void)
{
    if (setjmp(stop_jmp) == 0) { R[1] = BAD_ADDR; ss_imp_free(); CHECK(0); }
    CHECK(stops == 1 && stop_addr == BAD_ADDR);
    if (setjmp(stop_jmp) == 0) { R[1] = BAD_ADDR; R[2] = 16; ss_imp_realloc(); CHECK(0); }
    CHECK(stops == 2 && stop_addr == BAD_ADDR);
    if (setjmp(stop_jmp) == 0) { R[1] = BAD_ADDR; ss_imp__aligned_free(); CHECK(0); }
    CHECK(stops == 3 && stop_addr == BAD_ADDR);
    if (setjmp(stop_jmp) == 0) { R[1] = BAD_ADDR; R[2] = 16; R[8] = 16; ss_imp__aligned_realloc(); CHECK(0); }
    CHECK(stops == 4 && stop_addr == BAD_ADDR);

    R[1] = 0; ss_imp_free();
    R[1] = 0; ss_imp__aligned_free();
    R[1] = 0; R[2] = 16; ss_imp_realloc();
    CHECK(stops == 4 && R[0] != 0);
    free((void *)(uintptr_t)R[0]);

    printf("ok\n");
    return 0;
}
"#;

#[test]
fn crt_vital_heap_pointers_above_4_gib_stop_and_null_passes_through() {
    run_linked_c_harness_full(
        "crt_vital_heap_pointers",
        C_CRT_VITAL_POINTER_HARNESS,
        &["ss_env.c", "ss_crt_vital.c"],
        "-O0",
        &["-DSS_CHECK_HI32"],
        &["-lm", "-Wl,--unresolved-symbols=ignore-all"],
        &[],
    );
}

/// Issue #2915 (review of PR #3005): the entries that end the run by name. Each one is called in turn with the stop functions of this harness, which record the
/// name and return by longjmp: exit, abort, terminate and _invoke_watson end the process (ss_stop_process_end); the rest stop the run (ss_stop). A non-NULL
/// freeaddrinfo list stops, and the __C_specific_handler family and the C++ exception objects are not modelled.
const C_CRT_VITAL_STOP_HARNESS: &str = r#"
#include <setjmp.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_imports.h"
#include "ss_env.h"
#include "ss_crt_vital.h"
#include "ss_ucrt_stdio.h"
#include "ss_wall_net.h"
#include "ss_xmm.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

uint64_t R[16];
ss_xmm X[16];

static jmp_buf stop_jmp;
static char stop_api[64];

void ss_set_last_error(uint32_t code) { (void)code; }

void ss_stop(const char *api, const char *why)
{
    (void)why;
    snprintf(stop_api, sizeof stop_api, "%s", api ? api : "");
    longjmp(stop_jmp, 1);
}

void ss_stop_process_end(const char *api, const char *why)
{
    ss_stop(api, why);
}

uint64_t ss_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9)
{
    (void)va; (void)rcx; (void)rdx; (void)r8; (void)r9;
    return 0;
}

static void expect_stop(const char *name, void (*fn)(void), uint64_t arg1)
{
    R[1] = arg1;
    stop_api[0] = 0;
    if (setjmp(stop_jmp) == 0) {
        fn();
        fprintf(stderr, "FAIL %s returned\n", name);
        exit(1);
    }
    CHECK(strcmp(stop_api, name) == 0);
}

int main(void)
{
    expect_stop("exit", ss_imp_exit, 0);
    expect_stop("abort", ss_imp_abort, 0);
    expect_stop("terminate", ss_imp_terminate, 0);
    expect_stop("_invoke_watson", ss_imp__invoke_watson, 0);
    expect_stop("_seh_filter_dll", ss_imp__seh_filter_dll, 0);
    expect_stop("__C_specific_handler", ss_imp___C_specific_handler, 0);
    expect_stop("__current_exception", ss_imp___current_exception, 0);
    expect_stop("__current_exception_context", ss_imp___current_exception_context, 0);
    expect_stop("freeaddrinfo", ss_imp_freeaddrinfo, 1);

    /* qsort: a count that size_t cannot hold stops by name (Issue #2915 review); on a 32-bit size_t it was cut to 2 and sorted silently. */
    R[1] = 0; R[2] = (UINT64_C(1) << 32) + 2; R[8] = 4; R[9] = 1;
    stop_api[0] = 0;
    if (setjmp(stop_jmp) == 0) {
        ss_imp_qsort();
        fprintf(stderr, "FAIL qsort returned\n");
        exit(1);
    }
    CHECK(strcmp(stop_api, "qsort") == 0);

    R[1] = 0;
    ss_imp_freeaddrinfo();
    printf("ok\n");
    return 0;
}
"#;

#[test]
fn crt_vital_entries_that_end_the_run_or_are_not_modelled_stop_by_name() {
    run_linked_c_harness_full(
        "crt_vital_stop_entries",
        C_CRT_VITAL_STOP_HARNESS,
        &["ss_crt_vital.c", "ss_wall_net.c", "ss_ucrt_stdio.c"],
        "-O0",
        &[
            "-Wno-unused-parameter",
            "-Wno-attributes",
            "-Wno-deprecated-declarations",
        ],
        &["-lm", "-Wl,--unresolved-symbols=ignore-all"],
        &[],
    );
}

/// Issue #3123: __stdio_common_vsscanf in the arguments of x64 (the format in R[9], the locale at the 5th argument, the va_list at the 6th). Each call stores
/// through the va_list of guest pointers; the results are the stores (the return value), the stored values and the EOF and matching failures.
const C_UCRT_VSSCANF_HARNESS: &str = r#"
#include <setjmp.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_imports.h"
#include "ss_ucrt_stdio.h"
#include "ss_xmm.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

#define OPT_SECURE 0x4u

uint64_t R[16];
ss_xmm X[16];

static jmp_buf stop_jmp;
static char stop_api[64];

void ss_set_last_error(uint32_t code) { (void)code; }

void ss_stop(const char *api, const char *why)
{
    (void)why;
    snprintf(stop_api, sizeof stop_api, "%s", api ? api : "");
    longjmp(stop_jmp, 1);
}

uint64_t ss_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9)
{
    (void)va; (void)rcx; (void)rdx; (void)r8; (void)r9;
    return 0;
}

/* The call: the options, the text and its count, the format, the locale (0) and the va_list of the stores (the 8-byte guest values in args). */
static int scan(unsigned opts, const void *text, uint64_t count, const char *fmt, const uint64_t *args)
{
    uint64_t frame[8] = { 0 };

    R[1] = opts;
    R[2] = (uint64_t)(uintptr_t)text;
    R[8] = count;
    R[9] = (uint64_t)(uintptr_t)fmt;
    frame[6] = (uint64_t)(uintptr_t)args;
    R[4] = (uint64_t)(uintptr_t)frame;
    ss_imp___stdio_common_vsscanf();
    return (int)(int64_t)R[0];
}

#define SCAN(text, fmt, ...) scan(0, text, (uint64_t)-1, fmt, (const uint64_t[]){ __VA_ARGS__ })

int main(void)
{
    int i = 0, j = 0, k = 0, rc;
    long long ll = 0;
    long l32 = 0;
    signed char sc = 0;
    short sh = 0;
    unsigned int u = 0;
    unsigned int o = 0, ii = 0, x = 0;
    double d = 0, d2 = 0;
    float f = 0;
    char buf[16], buf2[16], ch[4];
    uint16_t w[4];
    void *p = NULL;

    rc = SCAN("  42 abc 3.5 0x1F", "%d %s %lf %x", (uint64_t)(uintptr_t)&i, (uint64_t)(uintptr_t)buf, (uint64_t)(uintptr_t)&d, (uint64_t)(uintptr_t)&u);
    CHECK(rc == 4 && i == 42 && strcmp(buf, "abc") == 0 && d == 3.5 && u == 31);

    rc = SCAN("12345", "%3d%2d", (uint64_t)(uintptr_t)&i, (uint64_t)(uintptr_t)&j);
    CHECK(rc == 2 && i == 123 && j == 45);

    rc = SCAN("7 8", "%*d %d", (uint64_t)(uintptr_t)&j);
    CHECK(rc == 1 && j == 8);

    rc = SCAN("abcxyz,rest", "%[a-c]%[^,]", (uint64_t)(uintptr_t)buf, (uint64_t)(uintptr_t)buf2);
    CHECK(rc == 2 && strcmp(buf, "abc") == 0 && strcmp(buf2, "xyz") == 0);

    rc = SCAN("]]x", "%[]]", (uint64_t)(uintptr_t)buf);
    CHECK(rc == 1 && strcmp(buf, "]]") == 0);

    rc = SCAN("ab", "ab%n", (uint64_t)(uintptr_t)&k);
    CHECK(rc == 0 && k == 2);

    rc = SCAN("", "%d", (uint64_t)(uintptr_t)&i);
    CHECK(rc == -1);
    rc = SCAN("   ", "%d", (uint64_t)(uintptr_t)&i);
    CHECK(rc == -1);
    rc = SCAN("12", "%d %d", (uint64_t)(uintptr_t)&i, (uint64_t)(uintptr_t)&j);
    CHECK(rc == 1 && i == 12);
    rc = SCAN("x", "%d", (uint64_t)(uintptr_t)&i);
    CHECK(rc == 0);

    rc = scan(0, "123456", 3, "%d", (const uint64_t[]){ (uint64_t)(uintptr_t)&i });
    CHECK(rc == 1 && i == 123);

    rc = SCAN("-5000000000 -1 300 70000", "%I64d %hhd %hd %ld", (uint64_t)(uintptr_t)&ll, (uint64_t)(uintptr_t)&sc, (uint64_t)(uintptr_t)&sh, (uint64_t)(uintptr_t)&l32);
    CHECK(rc == 4 && ll == -5000000000LL && sc == -1 && sh == 300 && l32 == 70000);

    rc = SCAN("abc x", "%2c%c", (uint64_t)(uintptr_t)ch, (uint64_t)(uintptr_t)&ch[2]);
    CHECK(rc == 2 && ch[0] == 'a' && ch[1] == 'b' && ch[2] == 'c');

    rc = SCAN("1.5e2 -2.25 0x1p4", "%f %lf %lg", (uint64_t)(uintptr_t)&f, (uint64_t)(uintptr_t)&d, (uint64_t)(uintptr_t)&d2);
    CHECK(rc == 3 && f == 150.0f && d == -2.25 && d2 == 16.0);

    rc = SCAN("0x7ff", "%p", (uint64_t)(uintptr_t)&p);
    CHECK(rc == 1 && p == (void *)(uintptr_t)0x7ff);

    rc = SCAN("-1", "%u", (uint64_t)(uintptr_t)&u);
    CHECK(rc == 1 && u == 0xFFFFFFFFu);

    rc = SCAN("017 010 0x10", "%o %i %i", (uint64_t)(uintptr_t)&o, (uint64_t)(uintptr_t)&ii, (uint64_t)(uintptr_t)&x);
    CHECK(rc == 3 && o == 15 && ii == 8 && x == 16);

    rc = SCAN("1,2", "%d , %d", (uint64_t)(uintptr_t)&i, (uint64_t)(uintptr_t)&j);
    CHECK(rc == 2 && i == 1 && j == 2);

    rc = SCAN("ab", "%ls", (uint64_t)(uintptr_t)w);
    CHECK(rc == 1 && w[0] == 'a' && w[1] == 'b' && w[2] == 0);

    rc = scan(OPT_SECURE, "abc", (uint64_t)-1, "%s", (const uint64_t[]){ (uint64_t)(uintptr_t)buf, 4 });
    CHECK(rc == 1 && strcmp(buf, "abc") == 0);

    rc = scan(OPT_SECURE, "x y", (uint64_t)-1, "%*s %s", (const uint64_t[]){ (uint64_t)(uintptr_t)buf, 2 });
    CHECK(rc == 1 && strcmp(buf, "y") == 0);

    {
        const uint64_t too_small[2] = { (uint64_t)(uintptr_t)buf, 4 };
        rc = scan(OPT_SECURE, "abcd", (uint64_t)-1, "%s", too_small);
        CHECK(rc == -1);
    }
    rc = SCAN("1", "%q", (uint64_t)(uintptr_t)buf);
    CHECK(rc == 0);
    return 0;
}
"#;

#[test]
fn ucrt_vsscanf_converts_the_directives_and_counts_the_stores() {
    run_linked_c_harness_full(
        "ucrt_vsscanf",
        C_UCRT_VSSCANF_HARNESS,
        &["ss_ucrt_stdio.c"],
        "-O0",
        &[
            "-Wno-unused-parameter",
            "-Wno-attributes",
            "-Wno-deprecated-declarations",
        ],
        &["-lm", "-Wl,--unresolved-symbols=ignore-all"],
        &[],
    );
}

/// Issue #3123: __std_exception_copy and __std_exception_destroy own the _What string of a data whose _DoFree is set (malloc and free); a data that does not
/// own its string shares it, and destroy leaves it alone.
const C_CRT_VITAL_EXCEPTION_HARNESS: &str = r#"
#include <setjmp.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_imports.h"
#include "ss_env.h"
#include "ss_crt_vital.h"
#include "ss_xmm.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

uint64_t R[16];
ss_xmm X[16];

struct exception_data {
    char *what;
    unsigned char do_free;
};

void ss_set_last_error(uint32_t code) { (void)code; }
void ss_ucrt_set_errno(int e) { (void)e; }

void ss_stop(const char *api, const char *why)
{
    (void)api; (void)why;
    fprintf(stderr, "FAIL unexpected stop\n");
    exit(1);
}

uint64_t ss_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9)
{
    (void)va; (void)rcx; (void)rdx; (void)r8; (void)r9;
    return 0;
}

static void copy(struct exception_data *from, struct exception_data *to)
{
    R[1] = (uint64_t)(uintptr_t)from;
    R[2] = (uint64_t)(uintptr_t)to;
    ss_imp___std_exception_copy();
}

static void destroy(struct exception_data *data)
{
    R[1] = (uint64_t)(uintptr_t)data;
    ss_imp___std_exception_destroy();
}

int main(void)
{
    static char shared_text[] = "shared";
    struct exception_data owned = { NULL, 1 }, copied = { NULL, 0 };
    struct exception_data plain = { shared_text, 0 }, plain_copy = { NULL, 1 };

    owned.what = malloc(5);
    CHECK(owned.what != NULL);
    memcpy(owned.what, "boom", 5);

    copy(&owned, &copied);
    CHECK(R[0] == 1);
    CHECK(copied.what != owned.what && strcmp(copied.what, "boom") == 0 && copied.do_free == 1);

    copy(&plain, &plain_copy);
    CHECK(R[0] == 1);
    CHECK(plain_copy.what == shared_text && plain_copy.do_free == 0);

    destroy(&copied);
    CHECK(copied.what == NULL && copied.do_free == 0);
    destroy(&plain_copy);
    CHECK(plain_copy.what == shared_text && plain_copy.do_free == 0);
    CHECK(strcmp(shared_text, "shared") == 0 && plain.what == shared_text);

    destroy(&owned);
    CHECK(owned.what == NULL && owned.do_free == 0);
    printf("ok\n");
    return 0;
}
"#;

#[test]
fn crt_vital_std_exception_copy_and_destroy_own_the_what_string() {
    run_linked_c_harness_full(
        "crt_vital_std_exception",
        C_CRT_VITAL_EXCEPTION_HARNESS,
        &["ss_crt_vital.c"],
        "-O0",
        &[
            "-Wno-unused-parameter",
            "-Wno-attributes",
            "-Wno-deprecated-declarations",
        ],
        &["-lm", "-Wl,--unresolved-symbols=ignore-all"],
        &[],
    );
}

/// Issue #3093: the throw stop of _CxxThrowException names the thrown type. The objects live in one guest array whose start is the image base, so an RVA is an
/// offset into it; each object's vtable[-1] holds a synthetic COL (signature 1) with the TypeDescriptor's name 0x10 bytes past its RVA. The probe accepts the
/// array only, so a vfptr outside it and a NULL object both give "型名不明". The stop is caught by ss_plugin_guard_fault and the stop lines go to stderr.
const C_CXX_THROW_TYPE_HARNESS: &str = r#"
#include <setjmp.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

uint64_t R[16];

void ss_imp__CxxThrowException(void);

static jmp_buf stop_point;
static const char *stop_api;
static uint8_t guest[0x2000] __attribute__((aligned(16)));

#define GUEST_BASE ((uint64_t)(uintptr_t)guest)

int ss_guest_readable(uint64_t a)
{
    return a >= GUEST_BASE && a < GUEST_BASE + sizeof guest;
}

void ss_plugin_guard_fault(const char *api)
{
    stop_api = api;
    longjmp(stop_point, 1);
}

static void put(uint32_t off, uint64_t v, unsigned n)
{
    memcpy(guest + off, &v, n);
}

/* The object at obj has the vfptr of the vtable at vt; vtable[-1] is the COL at col, whose pTypeDescriptor (an RVA) is td, and the name is at td + 0x10. */
static void put_throwable(uint32_t obj, uint32_t vt, uint32_t col, uint32_t td, const char *name)
{
    put(obj, GUEST_BASE + vt, 8);
    put(vt - 8, GUEST_BASE + col, 8);
    put(col, 1, 4);
    put(col + 4, 0, 4);
    put(col + 8, 0, 4);
    put(col + 12, td, 4);
    put(col + 16, 0, 4);
    put(col + 20, col, 4);
    memcpy(guest + td + 0x10, name, strlen(name) + 1);
}

static int expect_stop(uint64_t obj)
{
    R[1] = obj;
    if (setjmp(stop_point) == 0) {
        ss_imp__CxxThrowException();
        fprintf(stderr, "FAIL _CxxThrowException returned instead of stopping\n");
        return 1;
    }
    if (strcmp(stop_api, "_CxxThrowException") != 0) {
        fprintf(stderr, "FAIL _CxxThrowException stopped by the name %s\n", stop_api);
        return 1;
    }
    return 0;
}

int main(void)
{
    int failed = 0;

    put_throwable(0x000, 0x100, 0x200, 0x300, ".?AVlength_error@std@@");
    put(0x008, GUEST_BASE + 0x400, 8);
    memcpy(guest + 0x400, "vector too long", 16);
    put_throwable(0x500, 0x600, 0x700, 0x800, ".?AVVitalError@@");
    put(0x900, 0x20000, 8);

    put_throwable(0xA00, 0xB00, 0xC00, 0xD00, ".?AVout_of_range@detail@nlohmann@@");
    put(0xA18, 403, 4);

    failed |= expect_stop(GUEST_BASE + 0x000);
    failed |= expect_stop(GUEST_BASE + 0x500);
    failed |= expect_stop(GUEST_BASE + 0x900);
    failed |= expect_stop(GUEST_BASE + 0xA00);
    failed |= expect_stop(0);
    return failed;
}
"#;

#[test]
fn cxx_throw_stop_line_names_the_thrown_type() {
    let run = run_linked_c_harness_output(
        "cxx_throw_type",
        C_CXX_THROW_TYPE_HARNESS,
        &["ss_env.c"],
        "-O1",
        &[],
        &["-no-pie", "-Wl,--unresolved-symbols=ignore-all"],
        &[],
    );
    let stderr = String::from_utf8_lossy(&run.stderr);
    assert!(
        run.status.success(),
        "C harness `cxx_throw_type` failed (status {:?}):\nstderr:\n{stderr}",
        run.status,
    );
    for line in [
        "fle: _CxxThrowException: a C++ exception is thrown (type .?AVlength_error@std@@, what \"vector too long\"): C++ exception unwinding is not modelled, the run stops here\n",
        "fle: _CxxThrowException: a C++ exception is thrown (type .?AVVitalError@@): C++ exception unwinding is not modelled, the run stops here\n",
        "fle: _CxxThrowException: a C++ exception is thrown (type .?AVout_of_range@detail@nlohmann@@): C++ exception unwinding is not modelled, the run stops here\n",
    ] {
        assert!(stderr.contains(line), "stop line missing: {line}stderr:\n{stderr}");
    }
    assert!(
        !stderr.contains("key 'x' not found"),
        "the stop line reads only the std::exception _What of the object (no nlohmann offset):\nstderr:\n{stderr}"
    );
    let unknown = "fle: _CxxThrowException: a C++ exception is thrown (型名不明): C++ exception unwinding is not modelled, the run stops here\n";
    assert_eq!(
        stderr.matches(unknown).count(),
        2,
        "an unreadable vfptr and a NULL object must both give 型名不明:\nstderr:\n{stderr}",
    );
}

/// Issue #2892 (HeartCore): the answers of the ws2_32, user32 and kernel32 walls that HeartCore.core_64 imports and that no row answered before,
/// run natively (ss_wall_net.c, ss_wall_heartcore.c). The values are the ones the pages give: ntohl and ntohs reverse the bytes, inet_pton and
/// inet_ntop convert the a.b.c.d form (a short buffer gives WSAENOBUFS, a choice of the runtime), the Winsock calls answer WSANOTINITIALISED or
/// SOCKET_ERROR, and the runtime has no named pipe (ERROR_FILE_NOT_FOUND).
const C_HEARTCORE_WALLS_HARNESS: &str = r#"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_imports.h"
#include "ss_wall_net.h"
#include "ss_wall_heartcore.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        return 1; \
    } \
} while (0)

uint64_t R[16];
static uint32_t last_error;

void ss_set_last_error(uint32_t code) { last_error = code; }
void ss_imp_GetLastError(void) { R[0] = last_error; }
void ss_stop(const char *api, const char *why) { fprintf(stderr, "fle: %s: %s\n", api, why); abort(); }

/* a1..a4 are rcx, rdx, r8 and r9 (R[1], R[2], R[8], R[9]); R[3] (rbx) is not an argument register of these functions. */
static uint64_t call(void (*f)(void), uint64_t a1, uint64_t a2, uint64_t a3, uint64_t a4)
{
    R[1] = a1;
    R[2] = a2;
    R[8] = a3;
    R[9] = a4;
    f();
    return R[0];
}

static uint64_t addr_of(const void *p)
{
    return (uint64_t)(uintptr_t)p;
}

/* The wide forms that the A and flag-free forms of ss_wall_heartcore.c delegate to. The harness links no ss_event.c, ss_vfs.c, ss_vmap.c or ss_crypt.c, so they
 * record the call: crypt_calls counts the ANSI provider form that CryptAcquireContextW delegates to. */
static int w_calls;
static int crypt_calls;
static uint64_t copy_fail_if;
static uint16_t event_name[16];
static uint16_t open_name[16];
static void copy_name(uint16_t *dst, uint64_t p)
{
    const uint16_t *s = (const uint16_t *)(uintptr_t)p;
    unsigned k = 0;

    memset(dst, 0, 16 * sizeof dst[0]);
    while (s && k < 15 && s[k]) {
        dst[k] = s[k];
        k++;
    }
}
void ss_imp_CreateEventW(void) { w_calls++; copy_name(event_name, R[9]); R[0] = 0x1000; }
void ss_imp_OpenEventW(void) { copy_name(open_name, R[8]); R[0] = 0x6000; }
void ss_imp_CreateSemaphoreW(void) { w_calls++; R[0] = 0x2000; }
void ss_imp_CreateFileMappingW(void) { w_calls++; R[0] = 0x3000; }
void ss_imp_CopyFileW(void) { w_calls++; copy_fail_if = R[8]; R[0] = 1; }
void ss_imp_MoveFileW(void) { w_calls++; R[0] = 1; }
void ss_imp_CryptAcquireContextA(void) { crypt_calls++; R[0] = 1; }

/* The wide and ANSI forms that the delegations of ss_wall_heartcore.c reach. GetEnvironmentVariableW gives "xyz" for VAR (the W form's rules: the NUL is
 * written when the buffer has room, the required size otherwise), an empty value for EMPTY, and ERROR_ENVVAR_NOT_FOUND (203) for any other name. */
static int gst_calls;
static int env_w_calls;
static uint64_t dir_arg1, dir_arg2;
static int api2_calls;
static void (*api2_f)(void);
static void (*api2_seq[4])(void);
static int api2_seq_n;
static uint64_t query_key;
static uint64_t api2_a[6];
static int guest_calls;
static char guest_text[16];

static int wide_is(const uint16_t *w, const char *s)
{
    while (*s) {
        if (*w != (uint8_t)*s) return 0;
        w++;
        s++;
    }
    return *w == 0;
}

void ss_imp_GetStringTypeA(void) { gst_calls++; R[0] = 1; }
void ss_imp_GetEnvironmentVariableW(void)
{
    const uint16_t *name = (const uint16_t *)(uintptr_t)R[1];
    uint16_t *buf = (uint16_t *)(uintptr_t)R[2];
    uint32_t nsize = (uint32_t)R[8];

    env_w_calls++;
    if (wide_is(name, "VAR")) {
        if (nsize > 3) {
            buf[0] = 'x';
            buf[1] = 'y';
            buf[2] = 'z';
            buf[3] = 0;
            R[0] = 3;
        } else {
            R[0] = 4;
        }
    } else if (wide_is(name, "EMPTY")) {
        if (nsize > 0) buf[0] = 0;
        R[0] = 0;
    } else {
        last_error = 203;
        R[0] = 0;
    }
}
void ss_imp_CreateDirectoryW(void) { w_calls++; dir_arg1 = R[1]; dir_arg2 = R[2]; R[0] = 1; }
void ss_imp_LCMapStringW(void) { }
void ss_imp_RegOpenKeyExW(void) { }
void ss_imp_RegQueryValueExW(void) { }
void ss_imp_RegCloseKey(void) { }
uint64_t ss_api2_call(void (*f)(void), uint64_t a1, uint64_t a2, uint64_t a3, uint64_t a4, uint64_t a5, uint64_t a6, uint64_t a7, uint64_t a8)
{
    (void)a7;
    (void)a8;
    api2_calls++;
    if (api2_seq_n < 4) api2_seq[api2_seq_n++] = f;
    api2_f = f;
    api2_a[0] = a1;
    api2_a[1] = a2;
    api2_a[2] = a3;
    api2_a[3] = a4;
    api2_a[4] = a5;
    api2_a[5] = a6;
    if (f == ss_imp_RegOpenKeyExW) {
        if (wide_is((const uint16_t *)(uintptr_t)a2, "BAD")) return 2;
        *(uint64_t *)(uintptr_t)a5 = 0x5000;
        return 0;
    }
    if (f == ss_imp_RegQueryValueExW) {
        query_key = a1;
        return wide_is((const uint16_t *)(uintptr_t)a2, "VAL") ? 0 : 2;
    }
    if (f == ss_imp_RegCloseKey) return 0;
    return 5;
}
uint64_t ss_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9)
{
    (void)va;
    (void)rdx;
    (void)r8;
    (void)r9;
    guest_calls++;
    strncpy(guest_text, (const char *)(uintptr_t)rcx, sizeof guest_text - 1);
    return 0;
}
uint64_t ss_time_now_filetime(void) { return UINT64_C(0x0123456789ABCDEF); }

/* One argument that the runtime does not model, each run in its own process: the run must stop by name (abort after the fle: line). */
static int stop_case(const char *mode)
{
    uint64_t frame[8] = { 0 };
    uint64_t set[3] = { 0 };
    uint64_t prov = 0;

    if (strcmp(mode, "fdset") == 0) {
        uint32_t count = 65;
        memcpy(set, &count, sizeof count);
        call(ss_imp___WSAFDIsSet, 7, addr_of(set), 0, 0);
    } else if (strcmp(mode, "fdsetnull") == 0) {
        call(ss_imp___WSAFDIsSet, 7, 0, 0, 0);
    } else if (strcmp(mode, "createeventa") == 0) {
        char name[2] = { (char)0x80, 0 };
        call(ss_imp_CreateEventA, 0, 1, 1, addr_of(name));
    } else if (strcmp(mode, "openeventa") == 0) {
        char name[2] = { (char)0x80, 0 };
        call(ss_imp_OpenEventA, 0, 0, addr_of(name), 0);
    } else if (strcmp(mode, "reggetvaluew") == 0) {
        call(ss_imp_RegGetValueW, 0x80000001u, 0, addr_of("v"), 2);
    } else if (strcmp(mode, "getcurrencyformatw") == 0) {
        call(ss_imp_GetCurrencyFormatW, 0x409, 1, addr_of("1"), 0);
    } else if (strcmp(mode, "createsemaphorea") == 0) {
        call(ss_imp_CreateSemaphoreA, 0, 1, 2, addr_of("sem"));
    } else if (strcmp(mode, "createfilemappinga") == 0) {
        R[4] = addr_of(frame);
        frame[6] = addr_of("map");
        call(ss_imp_CreateFileMappingA, UINT64_MAX, 0, 4, 0);
    } else if (strcmp(mode, "cryptacquirecontainer") == 0) {
        call(ss_imp_CryptAcquireContextW, addr_of(&prov), addr_of("c"), 0, 1);
    } else if (strcmp(mode, "cryptgenrandom") == 0) {
        call(ss_imp_CryptGenRandom, 1, 16, 0, 0);
    } else if (strcmp(mode, "bcryptgenrandom") == 0) {
        call(ss_imp_BCryptGenRandom, 1, 0, 0, 2);
    } else if (strcmp(mode, "bcryptflags") == 0) {
        call(ss_imp_BCryptGenRandom, 0, 0, 0, 1);
    } else if (strcmp(mode, "cryptentropy") == 0) {
        uint8_t out[16] = { 0 };
        call(ss_imp_CryptGenRandom, 1, 16, addr_of(out), 0);
    } else if (strcmp(mode, "bcryptentropy") == 0) {
        uint8_t out[16] = { 0 };
        call(ss_imp_BCryptGenRandom, 0, addr_of(out), 16, 2);
    } else if (strcmp(mode, "createdirectoryexw") == 0) {
        call(ss_imp_CreateDirectoryExW, addr_of("tpl"), addr_of("dir"), 0, 0);
    } else if (strcmp(mode, "foldstringw") == 0) {
        call(ss_imp_FoldStringW, 1, 0, 0, 0);
    } else if (strcmp(mode, "getenvironmentvariablea") == 0) {
        char name[2] = { (char)0x80, 0 };
        char buf[8] = { 0 };
        call(ss_imp_GetEnvironmentVariableA, addr_of(name), addr_of(buf), 8, 0);
    } else if (strcmp(mode, "enumsystemlocalesa") == 0) {
        call(ss_imp_EnumSystemLocalesA, 1, 0, 0, 0);
    } else if (strcmp(mode, "copyfileexw") == 0) {
        R[4] = addr_of(frame);
        frame[5] = 1;
        call(ss_imp_CopyFileExW, addr_of("a"), addr_of("b"), 0, 0);
    } else if (strcmp(mode, "copyflags") == 0) {
        R[4] = addr_of(frame);
        frame[6] = 2;
        call(ss_imp_CopyFileExW, addr_of("a"), addr_of("b"), 0, 0);
    } else if (strcmp(mode, "movefileexw") == 0) {
        call(ss_imp_MoveFileExW, addr_of("a"), addr_of("b"), 1, 0);
    }
    return 0;
}

int main(int argc, char **argv)
{
    if (argc > 1) return stop_case(argv[1]);
    static const char text_in[] = "192.168.0.1";
    static const uint8_t octets[4] = { 192, 168, 0, 1 };
    static const uint8_t decoy_bytes[4] = { 0xEE, 0xEE, 0xEE, 0xEE };
    uint8_t out[4] = { 0 };
    uint8_t decoy[4] = { 0xEE, 0xEE, 0xEE, 0xEE };
    char text[16] = { 0 };
    char exact[12] = { 0 };
    char small[11] = { 0 };

    CHECK(call(ss_imp_ntohl, 0x01020304u, 0, 0, 0) == 0x04030201u);
    CHECK(call(ss_imp_ntohs, 0x1234u, 0, 0, 0) == 0x3412u);
    R[3] = addr_of(decoy);
    CHECK(call(ss_imp_inet_pton, 2, addr_of(text_in), addr_of(out), 0) == 1);
    CHECK(memcmp(out, octets, 4) == 0);
    CHECK(memcmp(decoy, decoy_bytes, 4) == 0);
    CHECK(call(ss_imp_inet_pton, 2, addr_of("256.1.1.1"), addr_of(out), 0) == 0);
    CHECK(call(ss_imp_inet_pton, 2, addr_of("1.2.3"), addr_of(out), 0) == 0);
    CHECK(call(ss_imp_inet_pton, 2, addr_of("1.2.3.4.5"), addr_of(out), 0) == 0);
    CHECK(call(ss_imp_inet_pton, 2, addr_of("1..2.3"), addr_of(out), 0) == 0);
    last_error = 0;
    CHECK(call(ss_imp_inet_pton, 99, addr_of(text_in), addr_of(out), 0) == UINT64_MAX);
    CHECK(last_error == 10047u);
    CHECK(call(ss_imp_inet_ntop, 2, addr_of(octets), addr_of(text), 16) == addr_of(text));
    CHECK(strcmp(text, text_in) == 0);
    CHECK(call(ss_imp_inet_ntop, 2, addr_of(octets), addr_of(exact), 12) == addr_of(exact));
    CHECK(strcmp(exact, text_in) == 0);
    last_error = 0;
    CHECK(call(ss_imp_inet_ntop, 2, addr_of(octets), addr_of(small), 11) == 0);
    CHECK(last_error == 10055u);
    CHECK(call(ss_imp_inet_ntop, 99, addr_of(octets), addr_of(text), 16) == 0);
    CHECK(last_error == 10047u);
    last_error = 0;
    CHECK(call(ss_imp_EnumProcessModules, 0, 0, 0, 0) == 0);
    CHECK(last_error == 50u);
    last_error = 0;
    CHECK(call(ss_imp_GetModuleInformation, 0, 0, 0, 0) == 0);
    CHECK(last_error == 50u);
    last_error = 0;
    CHECK(call(ss_imp_CertEnumCertificatesInStore, 0, 0, 0, 0) == 0);
    CHECK(last_error == 50u);
    last_error = 0;
    CHECK(call(ss_imp_CertAddCertificateContextToStore, 0, 0, 0, 0) == 0);
    CHECK(last_error == 50u);
    last_error = 0;
    CHECK(call(ss_imp_CertGetCertificateChain, 0, 0, 0, 0) == 0);
    CHECK(last_error == 50u);
    last_error = 0;
    CHECK(call(ss_imp_CryptStringToBinaryW, 0, 0, 0, 0) == 0);
    CHECK(last_error == 50u);
    last_error = 0;
    CHECK(call(ss_imp_CryptDecodeObjectEx, 0, 0, 0, 0) == 0);
    CHECK(last_error == 50u);
    last_error = 0;
    CHECK(call(ss_imp_PFXImportCertStore, 0, 0, 0, 0) == 0);
    CHECK(last_error == 50u);
    (void)call(ss_imp_CertFreeCertificateChain, 0, 0, 0, 0);
    (void)call(ss_imp_CertFreeCertificateChainEngine, 0, 0, 0, 0);
    last_error = 1234;
    CHECK(call(ss_imp_WSAGetLastError, 0, 0, 0, 0) == 1234u);
    CHECK(call(ss_imp_getaddrinfo, 0, 0, 0, 0) == 10093u);
    CHECK(call(ss_imp_ioctlsocket, 1, 0, 0, 0) == UINT64_MAX);
    CHECK(call(ss_imp_getpeername, 1, 0, 0, 0) == UINT64_MAX);
    CHECK(call(ss_imp_WSACloseEvent, 0, 0, 0, 0) == 0);
    (void)call(ss_imp_freeaddrinfo, 0, 0, 0, 0);
    call(ss_imp_WSASetLastError, 1234, 0, 0, 0);
    CHECK(last_error == 1234u);
    {
        uint64_t set[3] = { 0 };
        uint32_t *count = (uint32_t *)set;
        uint64_t *fds = set + 1;
        *count = 2;
        fds[0] = 5;
        fds[1] = 7;
        CHECK(call(ss_imp___WSAFDIsSet, 7, addr_of(set), 0, 0) == 1);
        CHECK(call(ss_imp___WSAFDIsSet, 6, addr_of(set), 0, 0) == 0);
    }
    CHECK(call(ss_imp_CreateActCtxW, 0, 0, 0, 0) == UINT64_MAX);
    CHECK(call(ss_imp_ActivateActCtx, 0, 0, 0, 0) == 0);
    CHECK(call(ss_imp_CertOpenStore, 0, 0, 0, 0) == 0);
    CHECK(call(ss_imp_CertFindExtension, 0, 0, 0, 0) == 0);
    CHECK(call(ss_imp_SetupDiGetClassDevsW, 0, 0, 0, 0) == UINT64_C(0x7FFAE0000001));
    CHECK(call(ss_imp_SetupDiDestroyDeviceInfoList, UINT64_C(0x7FFAE0000001), 0, 0, 0) == 1);
    last_error = 0;
    CHECK(call(ss_imp_SetupDiEnumDeviceInfo, UINT64_C(0x7FFAE0000001), 0, 0, 0) == 0);
    CHECK(last_error == 259u);
    last_error = 0;
    CHECK(call(ss_imp_WaitNamedPipeA, addr_of("\\\\.\\pipe\\none"), 0, 0, 0) == 0);
    CHECK(last_error == 2u);
    last_error = 0;
    w_calls = 0;
    CHECK(call(ss_imp_CreateEventA, 0, 1, 1, 0) == 0x1000);
    CHECK(call(ss_imp_CreateSemaphoreA, 0, 1, 2, 0) == 0x2000);
    CHECK(w_calls == 2);
    {
        static const char open_ascii[] = "evt";
        CHECK(call(ss_imp_OpenEventA, 0x1F0003, 0, addr_of(open_ascii), 0) == 0x6000);
        CHECK(wide_is(open_name, "evt"));
    }
    last_error = 0;
    CHECK(call(ss_imp_CreateWaitableTimerA, 0, 0, addr_of("timer"), 0) == 0);
    CHECK(last_error == 50u);
    last_error = 0;
    CHECK(call(ss_imp_SetWaitableTimer, 0, 0, 0, 0) == 0);
    CHECK(last_error == 6u);
    CHECK(call(ss_imp_GetDialogBaseUnits, 0, 0, 0, 0) == 0x00100008u);
    {
        int32_t rc[4] = { 10, 20, 30, 40 };
        CHECK(call(ss_imp_MapDialogRect, 0, addr_of(rc), 0, 0) == 1);
        CHECK(rc[0] == 20 && rc[1] == 40 && rc[2] == 60 && rc[3] == 80);
    }
    {
        static const uint16_t val_w[4] = { 'V', 'A', 'L', 0 };
        static const uint16_t none_w[5] = { 'N', 'O', 'N', 'E', 0 };
        static const uint16_t sub_w[4] = { 'S', 'U', 'B', 0 };
        static const uint16_t bad_w[4] = { 'B', 'A', 'D', 0 };
        uint64_t frame[8] = { 0 };
        uint8_t data[16] = { 0 };
        uint32_t cb = 16;

        R[4] = addr_of(frame);
        frame[5] = 0;
        frame[6] = addr_of(data);
        frame[7] = addr_of(&cb);
        api2_seq_n = 0;
        CHECK(call(ss_imp_RegGetValueW, 0x80000001u, 0, addr_of(val_w), 0xFFFFu) == 0);
        CHECK(api2_seq_n == 1 && api2_seq[0] == ss_imp_RegQueryValueExW);
        api2_seq_n = 0;
        CHECK(call(ss_imp_RegGetValueW, 0x80000001u, addr_of(sub_w), addr_of(val_w), 0) == 0);
        CHECK(api2_seq_n == 3 && api2_seq[0] == ss_imp_RegOpenKeyExW);
        CHECK(api2_seq[1] == ss_imp_RegQueryValueExW && api2_seq[2] == ss_imp_RegCloseKey);
        CHECK(query_key == 0x5000);
        api2_seq_n = 0;
        CHECK(call(ss_imp_RegGetValueW, 0x80000001u, addr_of(bad_w), addr_of(val_w), 0) == 2);
        CHECK(api2_seq_n == 1 && api2_seq[0] == ss_imp_RegOpenKeyExW);
        api2_seq_n = 0;
        CHECK(call(ss_imp_RegGetValueW, 0x80000001u, 0, addr_of(none_w), 0) == 2);
        CHECK(api2_seq_n == 1 && api2_seq[0] == ss_imp_RegQueryValueExW);
        frame[7] = 0;
        CHECK(call(ss_imp_RegGetValueW, 0x80000001u, 0, addr_of(val_w), 0) == 87);
        frame[7] = addr_of(&cb);
    }
    {
        static const uint16_t amount_w[] = { '1', '2', '3', '4', '.', '5', 0 };
        static const uint16_t small_w[] = { '0', '.', '5', 0 };
        uint64_t frame[8] = { 0 };
        uint16_t out[16] = { 0 };

        R[4] = addr_of(frame);
        frame[5] = addr_of(out);
        frame[6] = 16;
        CHECK(call(ss_imp_GetCurrencyFormatW, 0x409, 0, addr_of(amount_w), 0) == 10);
        CHECK(wide_is(out, "$1,234.50"));
        memset(out, 0, sizeof out);
        frame[6] = 0;
        CHECK(call(ss_imp_GetCurrencyFormatW, 0x409, 0, addr_of(amount_w), 0) == 10);
        CHECK(out[0] == 0);
        frame[6] = 5;
        last_error = 0;
        CHECK(call(ss_imp_GetCurrencyFormatW, 0x409, 0, addr_of(amount_w), 0) == 0);
        CHECK(last_error == 122u);
        frame[6] = 16;
        CHECK(call(ss_imp_GetCurrencyFormatW, 0x409, 0, addr_of(small_w), 0) == 6);
        CHECK(wide_is(out, "$0.50"));
        {
            static const uint16_t padded_w[] = { '0', '0', '0', '0', '5', 0 };
            static const uint16_t cents_w[] = { '0', '0', '.', '5', '0', 0 };
            static const uint16_t zero_w[] = { '0', 0 };
            CHECK(call(ss_imp_GetCurrencyFormatW, 0x409, 0, addr_of(padded_w), 0) == 6);
            CHECK(wide_is(out, "$5.00"));
            CHECK(call(ss_imp_GetCurrencyFormatW, 0x409, 0, addr_of(cents_w), 0) == 6);
            CHECK(wide_is(out, "$0.50"));
            CHECK(call(ss_imp_GetCurrencyFormatW, 0x409, 0, addr_of(zero_w), 0) == 6);
            CHECK(wide_is(out, "$0.00"));
        }
    }
    {
        uint64_t frame[8] = { 0 };
        R[4] = addr_of(frame);
        CHECK(call(ss_imp_CopyFileExW, addr_of("a"), addr_of("b"), 0, 0) == 1);
        CHECK(copy_fail_if == 0);
        frame[6] = 0x1009;
        CHECK(call(ss_imp_CopyFileExW, addr_of("a"), addr_of("b"), 0, 0) == 1);
        CHECK(copy_fail_if == 1);
        frame[6] = 0;
        CHECK(call(ss_imp_MoveFileExW, addr_of("a"), addr_of("b"), 0, 0) == 1);
        CHECK(w_calls == 5);
        CHECK(call(ss_imp_MoveFileExW, addr_of("a"), addr_of("b"), 0x8, 0) == 1);
        CHECK(w_calls == 6);
    }
    {
        uint64_t frame[8] = { 0 };
        R[4] = addr_of(frame);
        frame[5] = 0x1000;
        w_calls = 0;
        CHECK(call(ss_imp_CreateFileMappingA, UINT64_MAX, 0, 4, 0) == 0x3000);
        CHECK(w_calls == 1);
    }
    {
        uint64_t frame[8] = { 0 };
        uint64_t prov = 0;
        R[4] = addr_of(frame);
        frame[5] = 0xF0000000u;
        crypt_calls = 0;
        CHECK(call(ss_imp_CryptAcquireContextW, addr_of(&prov), 0, 0, 1) == 1);
        CHECK(crypt_calls == 1);
    }
    {
        static const char dir_path[] = "dir";
        w_calls = 0;
        CHECK(call(ss_imp_CreateDirectoryExW, 0, addr_of(dir_path), 0x1234, 0) == 1);
        CHECK(w_calls == 1);
        CHECK(dir_arg1 == addr_of(dir_path));
        CHECK(dir_arg2 == 0x1234);
    }
    {
        static const char ev_name[] = "ev";
        w_calls = 0;
        CHECK(call(ss_imp_CreateEventA, 0, 1, 1, addr_of(ev_name)) == 0x1000);
        CHECK(w_calls == 1 && wide_is(event_name, "ev"));
    }
    gst_calls = 0;
    CHECK(call(ss_imp_GetStringTypeExA, 0x409, 1, 0x1000, 2) == 1);
    CHECK(gst_calls == 1);
    {
        static const char var_name[] = "VAR";
        static const char empty_name[] = "EMPTY";
        static const char none_name[] = "NONE";
        char buf[16];
        char short_buf[3] = { 0x55, 0x55, 0x55 };
        memset(buf, 0x55, sizeof buf);
        env_w_calls = 0;
        last_error = 0;
        CHECK(call(ss_imp_GetEnvironmentVariableA, addr_of(var_name), addr_of(buf), 16, 0) == 3);
        CHECK(strcmp(buf, "xyz") == 0);
        CHECK(call(ss_imp_GetEnvironmentVariableA, addr_of(var_name), addr_of(short_buf), 3, 0) == 4);
        CHECK(short_buf[0] == 0x55 && short_buf[2] == 0x55);
        CHECK(call(ss_imp_GetEnvironmentVariableA, addr_of(var_name), 0, 0, 0) == 4);
        memset(buf, 0x55, sizeof buf);
        CHECK(call(ss_imp_GetEnvironmentVariableA, addr_of(empty_name), addr_of(buf), 16, 0) == 0);
        CHECK(buf[0] == 0 && last_error == 0);
        memset(buf, 0x55, sizeof buf);
        last_error = 0;
        CHECK(call(ss_imp_GetEnvironmentVariableA, addr_of(none_name), addr_of(buf), 16, 0) == 0);
        CHECK(last_error == 203u);
        CHECK(buf[0] == 0x55);
        CHECK(env_w_calls == 5);
    }
    {
        uint64_t frame[8] = { 0 };
        uint16_t src[2] = { 'a', 'b' };
        uint16_t dst[8] = { 0 };
        R[4] = addr_of(frame);
        frame[5] = 7;
        api2_calls = 0;
        CHECK(call(ss_imp_FoldStringW, 0x400, addr_of(src), (uint64_t)(uint32_t)-1, addr_of(dst)) == 5);
        CHECK(api2_calls == 1);
        CHECK(api2_f == ss_imp_LCMapStringW);
        CHECK(api2_a[0] == 0 && api2_a[1] == 0x200);
        CHECK(api2_a[2] == addr_of(src) && api2_a[3] == (uint64_t)(int64_t)-1);
        CHECK(api2_a[4] == addr_of(dst) && api2_a[5] == 7);
        CHECK(call(ss_imp_FoldStringW, 0x100, addr_of(src), 2, addr_of(dst)) == 5);
        CHECK(api2_a[1] == 0x100);
    }
    guest_calls = 0;
    CHECK(call(ss_imp_EnumSystemLocalesA, 0x1234, 1, 0, 0) == 1);
    CHECK(guest_calls == 1);
    CHECK(strcmp(guest_text, "00000409") == 0);
    last_error = 0;
    CHECK(call(ss_imp_GetFinalPathNameByHandleW, 1, 0, 0, 0) == 0);
    CHECK(last_error == 1u);
    CHECK(call(ss_imp_CryptGenRandom, 1, 0, 0, 0) == 1);
    CHECK(call(ss_imp_BCryptGenRandom, 0, 0, 0, 2) == 0);
    puts("heartcore walls ok");
    return 0;
}
"#;

#[test]
fn heartcore_walls_answer_as_their_pages_say() {
    run_linked_c_harness(
        "heartcore_walls",
        C_HEARTCORE_WALLS_HARNESS,
        &["ss_wall_net.c", "ss_wall_heartcore.c"],
        "-O2",
    );
}

/// Issue #2892: an argument that the walls do not model stops the run by name (decision 0078), and the stop is the run's exit status, not a
/// silent answer. Each mode is one call in its own process; the stderr line names the function.
#[test]
fn heartcore_walls_stop_by_name_for_the_arguments_they_do_not_model() {
    let cases = [
        ("fdset", "__WSAFDIsSet"),
        ("fdsetnull", "__WSAFDIsSet"),
        ("createeventa", "CreateEventA"),
        ("createsemaphorea", "CreateSemaphoreA"),
        ("createfilemappinga", "CreateFileMappingA"),
        ("openeventa", "OpenEventA"),
        ("reggetvaluew", "RegGetValueW"),
        ("getcurrencyformatw", "GetCurrencyFormatW"),
        ("copyfileexw", "CopyFileExW"),
        ("copyflags", "CopyFileExW"),
        ("movefileexw", "MoveFileExW"),
        ("cryptacquirecontainer", "CryptAcquireContextW"),
        ("cryptgenrandom", "CryptGenRandom"),
        ("cryptentropy", "CryptGenRandom"),
        ("bcryptgenrandom", "BCryptGenRandom"),
        ("bcryptentropy", "BCryptGenRandom"),
        ("bcryptflags", "BCryptGenRandom"),
        ("createdirectoryexw", "CreateDirectoryExW"),
        ("foldstringw", "FoldStringW"),
        ("getenvironmentvariablea", "GetEnvironmentVariableA"),
        ("enumsystemlocalesa", "EnumSystemLocalesA"),
    ];
    for (mode, api) in cases {
        let tag = format!("heartcore_stop_{mode}");
        let run = run_linked_c_harness_output(
            &tag,
            C_HEARTCORE_WALLS_HARNESS,
            &["ss_wall_net.c", "ss_wall_heartcore.c"],
            "-O2",
            &[],
            &[],
            &[mode],
        );
        let stderr = String::from_utf8_lossy(&run.stderr);
        assert!(!run.status.success(), "{mode}: the run must stop, stderr:\n{stderr}");
        assert!(
            stderr.contains(&format!("fle: {api}")),
            "{mode}: stderr names {api}:\n{stderr}"
        );
    }
}

/// Issue #2892: the kernel32 and user32 answers of HeartCore.core_64 that live in ss_sys.c and ss_user_nowin.c (SleepEx, TryAcquireSRWLockExclusive,
/// SetRectEmpty), run natively. The units reach the runtime only through their own functions; the harness reaches nothing else.
const C_HEARTCORE_SYS_HARNESS: &str = r#"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_sys.h"
#include "ss_user_nowin.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        return 1; \
    } \
} while (0)

uint64_t R[16];

void ss_set_last_error(uint32_t code) { (void)code; }
void ss_plugin_guard_fault(const char *api) { (void)api; exit(99); }

static uint64_t call1(void (*f)(void), uint64_t a1)
{
    R[1] = a1;
    f();
    return R[0];
}

typedef struct { int32_t left, top, right, bottom; } rect_t;

int main(int argc, char **argv)
{
    uint64_t lock = 0, shared_lock = 0;
    rect_t rc = { 1, 2, 3, 4 };

    if (argc > 1) {
        uint64_t cv = 0, cs[8] = { 0 };
        if (strcmp(argv[1], "infinite") == 0) {
            call1(ss_imp_InitializeCriticalSection, (uintptr_t)cs);
            call1(ss_imp_EnterCriticalSection, (uintptr_t)cs);
            R[8] = UINT32_MAX;
        } else {
            R[8] = 5;
        }
        R[2] = (uintptr_t)cs;
        call1(ss_imp_SleepConditionVariableCS, (uintptr_t)&cv);
        return 0;
    }

    CHECK(call1(ss_imp_SleepEx, 0) == 0);
    CHECK(call1(ss_imp_TryAcquireSRWLockExclusive, (uint64_t)(uintptr_t)&lock) == 1);
    CHECK(call1(ss_imp_TryAcquireSRWLockExclusive, (uint64_t)(uintptr_t)&lock) == 0);
    call1(ss_imp_ReleaseSRWLockExclusive, (uint64_t)(uintptr_t)&lock);
    CHECK(call1(ss_imp_TryAcquireSRWLockExclusive, (uint64_t)(uintptr_t)&lock) == 1);
    call1(ss_imp_ReleaseSRWLockExclusive, (uint64_t)(uintptr_t)&lock);
    call1(ss_imp_AcquireSRWLockShared, (uint64_t)(uintptr_t)&shared_lock);
    CHECK(call1(ss_imp_TryAcquireSRWLockExclusive, (uint64_t)(uintptr_t)&shared_lock) == 0);
    call1(ss_imp_ReleaseSRWLockShared, (uint64_t)(uintptr_t)&shared_lock);
    CHECK(call1(ss_imp_SetRectEmpty, (uint64_t)(uintptr_t)&rc) == 1);
    CHECK(rc.left == 0 && rc.top == 0 && rc.right == 0 && rc.bottom == 0);
    puts("heartcore sys and user answers ok");
    return 0;
}
"#;

#[test]
fn heartcore_sys_and_user_answers_match_their_pages() {
    run_linked_c_harness_ld(
        "heartcore_sys",
        C_HEARTCORE_SYS_HARNESS,
        &["ss_sys.c", "ss_user_nowin.c"],
        "-O1",
        &["-Wl,--unresolved-symbols=ignore-all"],
    );
}

#[test]
fn sleep_condition_variable_cs_stops_for_an_unheld_section_or_unwakeupable_wait() {
    for (mode, reason) in [
        ("unheld", "not held by the caller"),
        ("infinite", "it would never return"),
    ] {
        let run = run_linked_c_harness_output(
            &format!("sleepcs_{mode}"),
            C_HEARTCORE_SYS_HARNESS,
            &["ss_sys.c", "ss_user_nowin.c"],
            "-O1",
            &[],
            &["-Wl,--unresolved-symbols=ignore-all"],
            &[mode],
        );
        let stderr = String::from_utf8_lossy(&run.stderr);
        assert_eq!(run.status.code(), Some(99), "{mode}: {stderr}");
        assert!(
            stderr.contains("fle: SleepConditionVariableCS(") && stderr.contains(reason),
            "{mode}: {stderr}"
        );
    }
}

/// The section of a seed that starts at its line `head` (`# Issue #2892 `): the text from that line up to the next line that starts with `# Issue #`,
/// or to the end. Returns the section and the text after it (empty when the section is the last one), or None when there is no such line.
fn split_seed_section<'a>(seed: &'a str, head: &str) -> Option<(&'a str, &'a str)> {
    let mut start = None;
    let mut offset = 0;
    for line in seed.split_inclusive('\n') {
        match start {
            Some(from) if line.starts_with("# Issue #") => return Some((&seed[from..offset], &seed[offset..])),
            Some(_) => {}
            None if line.starts_with(head) => start = Some(offset),
            None => {}
        }
        offset += line.len();
    }
    start.map(|from| (&seed[from..], ""))
}

/// The rows of a seed text: the lines that are neither comments nor blank, each split into its fields.
fn seed_rows(text: &str) -> Vec<Vec<&str>> {
    text.lines()
        .filter(|line| !line.starts_with('#') && !line.trim().is_empty())
        .map(|line| line.split_whitespace().collect())
        .collect()
}

/// The C sources (*.c, not the headers) of the folders `dirs`, one after another.
fn c_sources(dirs: &[PathBuf]) -> String {
    let mut text = String::new();
    for dir in dirs {
        let mut files: Vec<PathBuf> = fs::read_dir(dir)
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .filter(|path| path.extension().and_then(|ext| ext.to_str()) == Some("c"))
            .collect();
        files.sort();
        for file in files {
            text.push_str(&fs::read_to_string(file).unwrap());
            text.push('\n');
        }
    }
    text
}

/// Whether `sources` defines the handler `func` as `void <func>(void)` followed by its body's `{`. A prototype ends in `;` and is not a definition.
fn defines_handler(sources: &str, func: &str) -> bool {
    let signature = format!("void {func}(void)");
    sources
        .match_indices(&signature)
        .any(|(i, _)| sources[i + signature.len()..].trim_start().starts_with('{'))
}

/// The rows of `text` whose handler (`ss_imp_` function, the third field) is not defined in `sources`, as `<dll>!<API>: <function>`.
fn undefined_handlers(text: &str, sources: &str) -> Vec<String> {
    seed_rows(text)
        .iter()
        .map(|row| match row.as_slice() {
            [dll, api, func] => {
                assert!(func.starts_with("ss_imp_"), "{dll}!{api}: {func}");
                (*dll, *api, *func)
            }
            _ => panic!("a seed row is not `<dll> <API> <function>`: {row:?}"),
        })
        .filter(|(_, _, func)| !defines_handler(sources, func))
        .map(|(dll, api, func)| format!("{dll}!{api}: {func}"))
        .collect()
}

/// Issue #2892: each row of the HeartCore section of ship6-imports.txt (from its header up to the next `# Issue #` header) names a function that is
/// defined in one of the files below, and each ordinal row names the Wine export of its number (the fixture of its DLL: ws2_32, oleaut32 or shell32,
/// tests/fixtures/wine-*-ordinals.txt).
#[test]
fn appended_walls_match_definitions_and_ordinal_fixtures() {
    let seed = include_str!("../../../harness/seeds/ship6-imports.txt");
    let (section, _) = split_seed_section(seed, "# Issue #2892 ").expect("ship6-imports.txt: the Issue #2892 rows");
    let rows = seed_rows(section);
    assert!(!rows.is_empty(), "the Issue #2892 rows");

    let runtime = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
    let defined: String = [
        runtime.join("ss_wall_net.c"),
        runtime.join("ss_wall_heartcore.c"),
        runtime.join("ss_sys.c"),
        runtime.join("ss_user_nowin.c"),
        runtime.join("ss_crypt.c"),
        runtime.join("ss_oleaut.c"),
        runtime.join("ss_ole.c"),
        runtime.join("ss_gdiplus.c"),
        runtime.join("ss_d2d.c"),
        runtime.join("ss_vfs.c"),
        runtime.join("ss_event.c"),
        runtime.join("ss_modules.c"),
    ]
    .iter()
    .map(|f| fs::read_to_string(f).unwrap())
    .collect::<Vec<_>>()
    .join("\n");

    let fixtures = [
        ("ws2_32.dll", include_str!("fixtures/wine-ws2_32-ordinals.txt"), true),
        (
            "oleaut32.dll",
            include_str!("fixtures/wine-oleaut32-ordinals.txt"),
            true,
        ),
        ("shell32.dll", include_str!("fixtures/wine-shell32-ordinals.txt"), true),
        (
            "d2d1.dll",
            include_str!("fixtures/windows-x64-d2d1-ordinals.txt"),
            false,
        ),
    ];
    for row in &rows {
        let (dll, api, func) = match row.as_slice() {
            [dll, api, func] => (*dll, *api, *func),
            _ => panic!("a row of Issue #2892 is not `<dll> <API> <function>`: {row:?}"),
        };
        assert!(func.starts_with("ss_imp_"), "{dll}!{api}: {func}");
        let signature = format!("void {func}(void)");
        assert!(defined.contains(&signature), "{dll}!{api}: {signature} is not defined");
        if let Some(number) = api.strip_prefix('#') {
            let (_, fixture, wine_spec) = fixtures
                .iter()
                .find(|(name, _, _)| name.eq_ignore_ascii_case(dll))
                .unwrap_or_else(|| panic!("{dll}!{api}: no export fixture for this DLL"));
            let export = fixture
                .lines()
                .filter(|line| !line.starts_with('#'))
                .find_map(|line| {
                    let mut f = line.split_whitespace();
                    if f.next()? != number {
                        return None;
                    }
                    if *wine_spec {
                        let _convention = f.next()?;
                        // shell32 marks ordinal-only exports with `-ordinal` before the name.
                        f.find(|token| !token.starts_with('-'))?.split('(').next()
                    } else {
                        f.next()
                    }
                })
                .unwrap_or_else(|| panic!("{dll}!{api}: not in the export fixture"));
            assert_eq!(
                func,
                format!("ss_imp_{export}"),
                "{dll}!{api} names the recorded export"
            );
        }
    }
}

/// Issue #2892: every row after the HeartCore section (the sections appended later, decision 0015) names a handler that runtime/*.c or
/// harness/two/*.c defines. The HeartCore rows are checked by the test above; this one covers the rows that come after them.
#[test]
fn seed_rows_after_the_heartcore_section_name_defined_handlers() {
    let seed = include_str!("../../../harness/seeds/ship6-imports.txt");
    let (_, after) = split_seed_section(seed, "# Issue #2892 ").expect("ship6-imports.txt: the Issue #2892 rows");
    let base = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let sources = c_sources(&[base.join("runtime"), base.join("harness/two")]);
    let undefined = undefined_handlers(after, &sources);
    assert!(
        undefined.is_empty(),
        "the rows after the Issue #2892 section name handlers that no C source defines: {undefined:?}"
    );
}

#[test]
fn seed_section_ends_before_the_next_issue_header() {
    let seed = "\
row.dll EarlierApi ss_imp_EarlierApi
# Issue #1 (first)
a.dll ApiA ss_imp_ApiA
# a comment
b.dll ApiB ss_imp_ApiB
# Issue #2 (next)
c.dll ApiC ss_imp_ApiC
";
    let (section, after) = split_seed_section(seed, "# Issue #1 ").unwrap();
    assert_eq!(
        seed_rows(section),
        vec![
            vec!["a.dll", "ApiA", "ss_imp_ApiA"],
            vec!["b.dll", "ApiB", "ss_imp_ApiB"]
        ]
    );
    assert!(after.starts_with("# Issue #2 (next)\n"));
    assert_eq!(seed_rows(after), vec![vec!["c.dll", "ApiC", "ss_imp_ApiC"]]);
}

#[test]
fn seed_section_without_a_later_header_runs_to_the_end() {
    let seed = "# Issue #1 (last)\na.dll ApiA ss_imp_ApiA\n";
    let (section, after) = split_seed_section(seed, "# Issue #1 ").unwrap();
    assert_eq!(seed_rows(section), vec![vec!["a.dll", "ApiA", "ss_imp_ApiA"]]);
    assert_eq!(after, "");
    assert!(split_seed_section(seed, "# Issue #9 ").is_none());
}

#[test]
fn undefined_handlers_reports_only_the_rows_without_a_definition() {
    let rows = "\
a.dll ApiA ss_imp_ApiA
a.dll ApiSleep ss_imp_Sleep
a.dll ApiDecl ss_imp_ApiDecl
a.dll ApiB ss_imp_ApiB
";
    let sources = "\
void ss_imp_ApiA(void)
{
}
void ss_imp_SleepEx(void)
{
}
void ss_imp_ApiDecl(void);
void ss_imp_ApiB(void) { }
";
    assert_eq!(
        undefined_handlers(rows, sources),
        vec!["a.dll!ApiSleep: ss_imp_Sleep", "a.dll!ApiDecl: ss_imp_ApiDecl"]
    );
}

/// Issue #2892: `audit-imports` counts a row with a handler as resolved, and a named stop is a handler. So the named stops of the HeartCore walls are
/// pinned here: a stop added or removed changes this list and docs/kilohearts-import-audit-2892.md together. The walls are ss_wall_heartcore.c (the
/// name of each named_stop and ansi_to_wide), ss_wall_net.c (the handler of each ss_fatal_stop(__func__), and the name of each ss_stop) and
/// ss_user_nowin.c (SetRectEmpty).
#[test]
fn heartcore_named_stops_are_the_documented_set() {
    let runtime = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
    let heartcore = fs::read_to_string(runtime.join("ss_wall_heartcore.c")).unwrap();
    let mut names: Vec<String> = Vec::new();
    for marker in ["named_stop(\"", "ansi_to_wide(\""] {
        for (i, _) in heartcore.match_indices(marker) {
            let rest = &heartcore[i + marker.len()..];
            names.push(rest[..rest.find('"').unwrap()].to_string());
        }
    }

    let net = fs::read_to_string(runtime.join("ss_wall_net.c")).unwrap();
    let mut handler = "";
    for line in net.lines() {
        if let Some(rest) = line.strip_prefix("void ss_imp_") {
            handler = rest.split('(').next().unwrap();
        }
        if line.contains("ss_fatal_stop(__func__)") {
            names.push(handler.to_string());
        }
        if let Some(i) = line.find("ss_stop(\"") {
            let rest = &line[i + "ss_stop(\"".len()..];
            names.push(rest[..rest.find('"').unwrap()].to_string());
        }
    }
    assert_eq!(
        net.matches("ss_fatal_stop(__func__)").count(),
        6,
        "ss_wall_net.c stops: inet_pton (AF_INET6 and NULL), inet_ntop (AF_INET6 and NULL), __WSAFDIsSet (NULL set and fd_count above FD_SETSIZE)"
    );

    let user = fs::read_to_string(runtime.join("ss_user_nowin.c")).unwrap();
    assert!(
        user.contains("ss_unw_need(\"SetRectEmpty\""),
        "ss_user_nowin.c: SetRectEmpty stops for a NULL lprc"
    );
    names.push("SetRectEmpty".to_string());

    names.sort();
    names.dedup();
    let mut expected = vec![
        "CertFindExtension",
        "CertFreeCertificateChain",
        "CertFreeCertificateChainEngine",
        "CopyFileExW",
        "CreateDirectoryExW",
        "CreateEventA",
        "CreateFileMappingA",
        "CreateSemaphoreA",
        "CryptAcquireContextW",
        "BCryptGenRandom",
        "CryptGenRandom",
        "DialogBoxIndirectParamW",
        "EnumSystemLocalesA",
        "FoldStringW",
        "GetCurrencyFormatW",
        "GetEnvironmentVariableA",
        "LoadStringA",
        "MapDialogRect",
        "MoveFileExW",
        "OpenEventA",
        "RegGetValueW",
        "WaitNamedPipeA",
        "SetRectEmpty",
        "__WSAFDIsSet",
        "freeaddrinfo",
        "inet_ntop",
        "inet_pton",
    ];
    expected.sort();
    assert_eq!(
        names, expected,
        "named stops of the HeartCore walls (ss_wall_heartcore.c, ss_wall_net.c, ss_user_nowin.c)"
    );
}

/// Issue #3114: the stop line of ExitProcess keeps its text and adds the last GetFileAttributesW and GetProcAddress results, each with its
/// return value and GetLastError. ss_vfs.c, ss_modules.c and ss_proc.c are linked with ss_load.c; the rest of the runtime stays unresolved.
const C_EXIT_TRACE_HARNESS: &str = r#"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_imports.h"
#include "ss_modules.h"
#include "ss_load.h"
#include "ss_proc.h"
#include "ss_vfs.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

uint64_t R[16];
static uint32_t g_last_err;
static uint16_t g_wbuf[256];

void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "UNEXPECTED ss_stop(%s): %s\n", api ? api : "", why ? why : "");
    abort();
}

void ss_stop_process_end(const char *api, const char *why)
{
    printf("STOP %s: %s\n", api, why);
    exit(0);
}

void ss_warn(const char *api, uint64_t value)
{
    (void)api;
    (void)value;
}

void ss_set_last_error(uint32_t code)
{
    g_last_err = code;
}

uint32_t ss_get_last_error(void)
{
    return g_last_err;
}

size_t ss_w_len(const uint16_t *s)
{
    size_t n = 0;
    while (s[n]) n++;
    return n;
}

uint16_t *ss_w_read_alloc(const char *api, uint64_t guest, size_t maxlen, size_t *len)
{
    const uint16_t *s = (const uint16_t *)(uintptr_t)guest;
    size_t n = ss_w_len(s);
    uint16_t *out;

    if (n > maxlen) ss_stop(api, "too long");
    out = (uint16_t *)malloc((n + 1u) * sizeof(uint16_t));
    CHECK(out != NULL);
    memcpy(out, s, (n + 1u) * sizeof(uint16_t));
    if (len) *len = n;
    return out;
}

uint16_t ss_w_fold(uint16_t c)
{
    return (c >= 'A' && c <= 'Z') ? (uint16_t)(c + ('a' - 'A')) : c;
}

int ss_w_icmp(const uint16_t *a, size_t an, const uint16_t *b, size_t bn)
{
    size_t i, n = an < bn ? an : bn;
    for (i = 0; i < n; i++) {
        uint16_t x = ss_w_fold(a[i]), y = ss_w_fold(b[i]);
        if (x != y) return x < y ? -1 : 1;
    }
    return an < bn ? -1 : (an > bn ? 1 : 0);
}

int ss_win_api_trace_on(void)
{
    return 0;
}

typedef struct {
    const uint16_t *ptr;
    size_t len;
} ss_rt_wslice;

static int is_sep16(uint16_t c)
{
    return c == '\\' || c == '/';
}

int32_t ss_rt_is_windows_device(const uint16_t *c, size_t cl)
{
    static const char *const names[] = { "CON", "PRN", "AUX", "NUL" };
    size_t k, i;
    for (k = 0; k < sizeof names / sizeof names[0]; k++) {
        size_t nl = strlen(names[k]);
        if (cl != nl) continue;
        for (i = 0; i < nl && ss_w_fold(c[i]) == ss_w_fold((uint16_t)(unsigned char)names[k][i]); i++) {
        }
        if (i == nl) return 1;
    }
    return 0;
}

int32_t ss_rt_path_parse(const uint16_t *s, size_t len, int32_t wild, const ss_rt_wslice *cwd, size_t cwd_n,
                         ss_rt_wslice *out, size_t out_cap, size_t *out_n, int32_t *out_trail, int32_t *out_wild)
{
    size_t n = 0, i = 0, k;
    *out_n = 0;
    *out_trail = 0;
    *out_wild = 0;
    if (len == 0) return 1;
    if (len >= 2 && s[1] == ':') {
        if (len < 3 || ss_w_fold(s[0]) != 'c' || !is_sep16(s[2])) return 1;
        i = 2;
    } else if (is_sep16(s[0])) {
        if (len >= 2 && is_sep16(s[1])) return 1;
    } else {
        for (k = 0; k < cwd_n; k++) {
            if (n >= out_cap) return -1;
            out[n++] = cwd[k];
        }
    }
    while (i < len) {
        size_t j = i, cl;
        while (j < len && !is_sep16(s[j])) j++;
        cl = j - i;
        if (cl == 1 && s[i] == '.') {
        } else if (cl == 2 && s[i] == '.' && s[i + 1] == '.') {
            if (n > 0) n--;
        } else if (cl > 0) {
            size_t c;
            if (cl > 255u) return 1;
            for (c = 0; c < cl; c++) {
                uint16_t ch = s[i + c];
                if (ch < 32 || ch == '<' || ch == '>' || ch == '"' || ch == '|' || ch == ':') return 1;
                if (ch == '*' || ch == '?') {
                    if (!wild || j != len) return 1;
                    *out_wild = 1;
                }
            }
            if (ss_rt_is_windows_device(s + i, cl)) return 1;
            if (n >= out_cap) return -1;
            out[n].ptr = s + i;
            out[n].len = cl;
            n++;
        }
        i = j + 1;
    }
    *out_n = n;
    *out_trail = is_sep16(s[len - 1]) ? 1 : 0;
    return 0;
}

static int wild_match16(const uint16_t *p, size_t pl, const uint16_t *s, size_t sl)
{
    while (pl > 0) {
        if (p[0] == '*') {
            size_t k;
            for (k = 0; k <= sl; k++)
                if (wild_match16(p + 1, pl - 1, s + k, sl - k)) return 1;
            return 0;
        }
        if (sl == 0) return 0;
        if (p[0] != '?' && ss_w_fold(p[0]) != ss_w_fold(s[0])) return 0;
        p++;
        pl--;
        s++;
        sl--;
    }
    return sl == 0;
}

int32_t ss_rt_wild_match(const uint16_t *pat, size_t plen, const uint16_t *name, size_t nlen)
{
    return wild_match16(pat, plen, name, nlen);
}

static uint64_t wstr(const char *s)
{
    size_t n = strlen(s), i;

    for (i = 0; i <= n; i++) g_wbuf[i] = (uint16_t)s[i];
    return (uint64_t)(uintptr_t)g_wbuf;
}

int main(void)
{
    uint64_t h;

    R[1] = wstr("C:\\Missing\\absent.dll");
    ss_imp_GetFileAttributesW();
    CHECK((uint32_t)R[0] == 0xFFFFFFFFu);

    R[1] = wstr("user32.dll");
    ss_imp_LoadLibraryW();
    h = R[0];
    CHECK(h != 0u);

    R[1] = h;
    R[2] = (uint64_t)(uintptr_t)"IsTouchWindow";
    ss_imp_GetProcAddress();
    CHECK(R[0] == 0u);
    CHECK(g_last_err == 127u);

    R[1] = 3;
    ss_imp_ExitProcess();
    return 1;
}
"#;

#[test]
fn exit_process_stop_line_carries_the_last_file_attribute_and_proc_address_results() {
    let run = run_linked_c_harness_output(
        "exit_trace",
        C_EXIT_TRACE_HARNESS,
        &["ss_load.c", "ss_modules.c", "ss_vfs.c", "ss_proc.c"],
        "-O1",
        &[],
        &["-Wl,--unresolved-symbols=ignore-all"],
        &[],
    );

    assert!(
        run.status.success(),
        "C harness `exit_trace` failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        run.status,
        String::from_utf8_lossy(&run.stdout),
        String::from_utf8_lossy(&run.stderr),
    );
    assert_eq!(
        String::from_utf8_lossy(&run.stdout).trim_end(),
        concat!(
            r#"STOP ExitProcess: the program asked to end the process (exit code 3); stopped here, not exited; "#,
            r#"GetFileAttributesW("C:\Missing\absent.dll") returned 0xffffffff, GetLastError 3; "#,
            r#"GetProcAddress("user32.dll", "IsTouchWindow") returned 0x0, GetLastError 127"#,
        ),
    );
}

/// Issue #3192: the stop line of ExitProcess adds the last GetLastError results, each with the value it returned and the guest return address of the read
/// (ss_imports.c keeps them and writes them with ss_imports_last_error_trace_text). The harness links ss_imports.c and ss_proc.c only: the last error is the one of ss_imports.c.
const C_EXIT_LASTERR_HARNESS: &str = r#"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_imports.h"
#include "ss_proc.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

uint64_t R[16];
static uint64_t g_stack[4];

void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "UNEXPECTED ss_stop(%s): %s\n", api ? api : "", why ? why : "");
    abort();
}

void ss_stop_process_end(const char *api, const char *why)
{
    printf("STOP %s: %s\n", api, why);
    exit(0);
}

void ss_warn(const char *api, uint64_t value)
{
    (void)api;
    (void)value;
}

/* A call of GetLastError whose guest return address is ra: the return address is the one on the guest stack at R[4]. */
static uint32_t call_get_last_error(uint64_t ra)
{
    g_stack[0] = ra;
    R[4] = (uint64_t)(uintptr_t)g_stack;
    ss_imp_GetLastError();
    return (uint32_t)R[0];
}

int main(void)
{
    ss_set_last_error(127u);
    CHECK(call_get_last_error(0x140012345u) == 127u);
    ss_set_last_error(0u);
    CHECK(call_get_last_error(0x140012399u) == 0u);

    R[1] = 3;
    ss_imp_ExitProcess();
    return 1;
}
"#;

#[test]
fn exit_process_stop_line_carries_the_last_get_last_error_results_with_their_return_addresses() {
    let run = run_linked_c_harness_output(
        "exit_lasterr",
        C_EXIT_LASTERR_HARNESS,
        &["ss_imports.c", "ss_proc.c"],
        "-O1",
        &[],
        &["-Wl,--unresolved-symbols=ignore-all"],
        &[],
    );

    assert!(
        run.status.success(),
        "C harness `exit_lasterr` failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        run.status,
        String::from_utf8_lossy(&run.stdout),
        String::from_utf8_lossy(&run.stderr),
    );
    assert_eq!(
        String::from_utf8_lossy(&run.stdout).trim_end(),
        concat!(
            r#"STOP ExitProcess: the program asked to end the process (exit code 3); stopped here, not exited; "#,
            r#"GetLastError() returned 0x7f, return address 0x140012345; "#,
            r#"GetLastError() returned 0x0, return address 0x140012399"#,
        ),
    );
}

/// The "fle: warn: " lines (the generic warnings of ss_warn, ss_env.c) are not fatal in the trace harness: is_fatal_msg does not take them.
#[test]
fn trace_sigengine_keeps_fle_warn_lines_non_fatal() {
    let trace = fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../harness/wasm/trace_sigengine.c"))
        .expect("read trace_sigengine.c");
    assert!(
        trace.contains("strncmp(s, \"fle: warn:\", 10) == 0"),
        "is_fatal_msg must keep the fle: warn: lines non-fatal",
    );
}
