//! Issue #2914 (Vital): the 38 Win32 walls of runtime/ss_wall_vital.c, each with its row in the response table (ss-wasmgen imports_table.rs TABLE).
//! The harness links the wall file alone: the walls that a model answers (SendMessageW, the window and message calls, the registry,
//! the glyph table of the substitute font and the virtual folders) are stubs here, so each test fixes the arguments that a wall
//! passes to its model and the answer that it gives back.

use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

const C_VITAL_HARNESS: &str = r#"
#include <setjmp.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_imports.h"
#include "ss_env.h"
#include "ss_modules.h"
#include "ss_proc.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

void ss_imp_RegOpenKeyW(void);
void ss_imp_RegEnumKeyW(void);
void ss_imp_midiOutMessage(void);
void ss_imp_midiInMessage(void);
void ss_imp_CancelIo(void);
void ss_imp_DescribePixelFormat(void);
void ss_imp_GetGlyphIndicesW(void);
void ss_imp_GetGlyphOutlineW(void);
void ss_imp_SHGetSpecialFolderPathW(void);
void ss_imp_GetPriorityClass(void);
void ss_imp_GetOverlappedResult(void);
void ss_imp_CoCreateGuid(void);
void ss_imp_PropVariantClear(void);
void ss_imp_CommandLineToArgvW(void);
void ss_imp_PathStripToRootW(void);
void ss_imp_SHParseDisplayName(void);
void ss_imp_SHCreateShellItem(void);
void ss_imp_SendMessageTimeoutW(void);
void ss_imp_GetWindowInfo(void);
void ss_imp_CreateWindowExA(void);
void ss_imp_InternetCrackUrlW(void);
void ss_imp_CreatePipe(void);
void ss_imp_ImmGetCompositionStringW(void);
void ss_imp_GetKerningPairsW(void);
void ss_imp_RemoveFontMemResourceEx(void);
void ss_imp_SetMapperFlags(void);
void ss_imp_K32GetModuleBaseNameA(void);
void ss_imp_K32EnumProcessModules(void);
void ss_imp_GetOutlineTextMetricsW(void);
void ss_imp_SetHandleInformation(void);
void ss_imp_ExtractAssociatedIconW(void);
void ss_imp_ConnectNamedPipe(void);
void ss_imp_DisconnectNamedPipe(void);
void ss_imp_PeekNamedPipe(void);
void ss_imp_DeviceIoControl(void);
void ss_imp_ImmNotifyIME(void);
void ss_imp_ImmSetCandidateWindow(void);

uint64_t R[16];
static uint32_t g_last_error;
static uint64_t g_model_hwnd, g_model_msg;
static uint64_t g_model_arg5, g_model_arg12, g_model_sp;
static uint64_t g_model_result = 0x55;
static int g_model_live = 1;
static uint64_t g_model_live_hwnd;
static uint32_t g_model_style;
static uint16_t g_model_cls_text[16], g_model_title_text[16];
static uint64_t g_freed;

void ss_set_last_error(uint32_t code) { g_last_error = code; }
uint64_t ss_time_now_filetime(void) { return UINT64_C(0x01D9A0B1C2D3E4F5); }
static const char *const g_module_names[] = { "user32.dll", "kernel32.dll" };
uint64_t ss_module_count(void) { return 2; }
const char *ss_module_name(uint64_t index) { return index < 2 ? g_module_names[index] : NULL; }
void ss_glob_fixed_add(void *p) { (void)p; }
static uint32_t g_prio_class = 0x20;
uint32_t ss_proc_priority_class(void) { return g_prio_class; }
static uint64_t g_acp_calls;
int64_t ss_acp_to_wide(const uint8_t *src, size_t n, uint16_t *dst)
{
    size_t i;

    g_acp_calls++;
    for (i = 0; dst && i < n; i++) dst[i] = src[i] < 0x80 ? src[i] : (uint16_t)(0xFF00u | src[i]);
    return (int64_t)n;
}
size_t ss_w_len(const uint16_t *s)
{
    size_t n = 0;
    while (s[n]) n++;
    return n;
}

void ss_imp_SendMessageW(void)
{
    g_model_hwnd = R[1];
    g_model_msg = R[2];
    R[0] = g_model_result;
}
int ss_win_hwnd_is_live(uint64_t hwnd)
{
    g_model_live_hwnd = hwnd;
    return g_model_live;
}
static int g_model_other;
static uint64_t g_model_other_hwnd;
int ss_win_hwnd_is_on_other_thread(uint64_t hwnd)
{
    g_model_other_hwnd = hwnd;
    return g_model_other;
}
static const uint64_t g_live_dc = UINT64_C(0x7FA90000);
int ss_gdi_dc_is_live(uint64_t h) { return h == g_live_dc; }
void ss_imp_GetWindowLongPtrW(void) { R[0] = g_model_style; }

static jmp_buf g_stop_jmp;
static const char *g_stop_api;
void ss_stop(const char *api, const char *why)
{
    (void)why;
    g_stop_api = api;
    longjmp(g_stop_jmp, 1);
}
static int stops_in(void (*fn)(void))
{
    if (setjmp(g_stop_jmp) == 0) {
        fn();
        return 0;
    }
    return 1;
}

static uint64_t g_reg_root, g_reg_sub, g_reg_opts, g_reg_sam, g_reg_pout;
static int g_reg_found;
void ss_imp_RegOpenKeyExW(void)
{
    g_reg_root = R[1];
    g_reg_sub = R[2];
    g_reg_opts = R[8];
    g_reg_sam = R[9];
    g_reg_pout = ss_arg(5);
    if (g_reg_found) {
        ss_st(g_reg_pout, 8, 0x4242);
        R[0] = 0;
    } else {
        R[0] = 2;
    }
}

static uint64_t g_enum_root, g_enum_index, g_enum_name, g_enum_cch_at, g_enum_cch_in, g_enum_extra;
static int g_enum_found;
void ss_imp_RegEnumKeyExW(void)
{
    g_enum_root = R[1];
    g_enum_index = R[2];
    g_enum_name = R[8];
    g_enum_cch_at = R[9];
    g_enum_cch_in = *(uint32_t *)(uintptr_t)R[9];
    g_enum_extra = ss_arg(5) | ss_arg(6) | ss_arg(7) | ss_arg(8);
    if (g_enum_found) {
        uint16_t *name = (uint16_t *)(uintptr_t)R[8];

        name[0] = 'S';
        name[1] = 'u';
        name[2] = 'b';
        name[3] = 0;
        *(uint32_t *)(uintptr_t)R[9] = 3;
        R[0] = 0;
    } else {
        R[0] = 259;
    }
}

static uint64_t g_fold_hwnd, g_fold_csidl, g_fold_token, g_fold_flags, g_fold_path, g_fold_hr;
static const char *g_fold_api;
void ss_env_folder_path(const char *api)
{
    g_fold_api = api;
    g_fold_hwnd = R[1];
    g_fold_csidl = R[2];
    g_fold_token = R[8];
    g_fold_flags = R[9];
    g_fold_path = ss_arg(5);
    if (g_fold_hr == 0) ((uint16_t *)(uintptr_t)g_fold_path)[0] = 'C';
    R[0] = g_fold_hr;
}

static uint64_t g_glyph_hdc, g_glyph_s, g_glyph_c, g_glyph_pgi, g_glyph_fl;
static int g_glyph_calls;
uint64_t ss_gdi_glyph_indices(uint64_t hdc, uint64_t s, uint64_t c, uint64_t pgi, uint64_t fl)
{
    g_glyph_calls++;
    g_glyph_hdc = hdc;
    g_glyph_s = s;
    g_glyph_c = c;
    g_glyph_pgi = pgi;
    g_glyph_fl = fl;
    ((uint16_t *)(uintptr_t)pgi)[0] = 0x2A;
    return c;
}

static void copy_units(uint16_t *dst, const uint16_t *src)
{
    size_t i;

    for (i = 0; i < 15 && src[i]; i++) dst[i] = src[i];
    dst[i] = 0;
}

void ss_imp_CreateWindowExW(void)
{
    if (R[2] > 0xFFFFu) copy_units(g_model_cls_text, (const uint16_t *)(uintptr_t)R[2]);
    if (R[8]) copy_units(g_model_title_text, (const uint16_t *)(uintptr_t)R[8]);
    g_model_arg5 = ss_arg(5);
    g_model_arg12 = ss_arg(12);
    g_model_sp = R[4];
    R[0] = 0x1234;
}
void ss_imp_GetWindowRect(void) { R[0] = 1; }
void ss_imp_GetClientRect(void) { R[0] = 1; }
void ss_imp_SysFreeString(void) { g_freed = R[1]; }

static void set_frame_args(uint64_t *frame, uint64_t a5, uint64_t a6, uint64_t a7)
{
    memset(frame, 0, 16 * sizeof(uint64_t));
    frame[5] = a5;
    frame[6] = a6;
    frame[7] = a7;
}

static void suite_registry(void)
{
    static const uint16_t sub[] = { 'S', 'o', 'f', 't', 0 };
    uint16_t name[8];
    uint64_t frame[9], saved = R[4], out = 0;

    memset(frame, 0, sizeof frame);
    frame[5] = (uint64_t)(uintptr_t)&out;
    R[1] = 0x80000001u;
    R[2] = (uint64_t)(uintptr_t)sub;
    R[8] = (uint64_t)(uintptr_t)&out;
    R[4] = (uint64_t)(uintptr_t)frame;
    g_reg_found = 1;
    ss_imp_RegOpenKeyW();
    CHECK(R[4] == (uint64_t)(uintptr_t)frame);
    R[4] = saved;
    CHECK(R[0] == 0 && out == 0x4242);
    CHECK(g_reg_root == 0x80000001u && g_reg_sub == (uint64_t)(uintptr_t)sub);
    CHECK(g_reg_opts == 0 && g_reg_sam == 0xF003Fu && g_reg_pout == (uint64_t)(uintptr_t)&out);

    out = 0xAA;
    g_reg_found = 0;
    R[4] = (uint64_t)(uintptr_t)frame;
    ss_imp_RegOpenKeyW();
    R[4] = saved;
    CHECK(R[0] == 2 && out == 0xAA);

    memset(frame, 0, sizeof frame);
    memset(name, 0, sizeof name);
    R[1] = 0x80000001u;
    R[2] = 3;
    R[8] = (uint64_t)(uintptr_t)name;
    R[9] = 8;
    R[4] = (uint64_t)(uintptr_t)frame;
    g_enum_found = 1;
    ss_imp_RegEnumKeyW();
    CHECK(R[4] == (uint64_t)(uintptr_t)frame);
    R[4] = saved;
    CHECK(R[0] == 0 && name[0] == 'S' && name[2] == 'b' && name[3] == 0);
    CHECK(g_enum_root == 0x80000001u && g_enum_index == 3 && g_enum_name == (uint64_t)(uintptr_t)name);
    CHECK(g_enum_cch_in == 8 && g_enum_cch_at != 0 && g_enum_extra == 0);

    g_enum_found = 0;
    R[4] = (uint64_t)(uintptr_t)frame;
    ss_imp_RegEnumKeyW();
    R[4] = saved;
    CHECK(R[0] == 259);
}

static void suite_pixel_format_and_glyphs(void)
{
    static const uint16_t text[] = { 'A', 'B', 0x3042 };
    uint16_t gi[3] = { 0, 0, 0 };
    uint8_t pfd[40];
    uint64_t frame[9], saved = R[4];
    uint32_t word;

    R[1] = g_live_dc;
    R[2] = 1;
    R[8] = 40;
    R[9] = 0;
    ss_imp_DescribePixelFormat();
    CHECK(R[0] == 1);
    R[1] = 0;
    ss_imp_DescribePixelFormat();
    CHECK(R[0] == 0);
    R[1] = 0x1234;
    R[9] = 0;
    ss_imp_DescribePixelFormat();
    CHECK(R[0] == 0);
    R[1] = g_live_dc;
    R[2] = 2;
    R[9] = (uint64_t)(uintptr_t)pfd;
    ss_imp_DescribePixelFormat();
    CHECK(R[0] == 0);
    R[2] = 1;
    R[8] = 39;
    ss_imp_DescribePixelFormat();
    CHECK(R[0] == 0);
    memset(pfd, 0xAB, sizeof pfd);
    R[8] = 40;
    ss_imp_DescribePixelFormat();
    CHECK(R[0] == 1);
    memcpy(&word, pfd + 4, 4);
    CHECK(pfd[0] == 40 && pfd[1] == 0 && pfd[2] == 1 && pfd[3] == 0);
    CHECK(word == 0x25u && pfd[8] == 0 && pfd[9] == 32 && pfd[23] == 24);
    CHECK(pfd[10] == 0 && pfd[39] == 0);

    memset(frame, 0, sizeof frame);
    frame[5] = 1;
    R[1] = 0x1234;
    R[2] = (uint64_t)(uintptr_t)text;
    R[8] = 3;
    R[9] = (uint64_t)(uintptr_t)gi;
    R[4] = (uint64_t)(uintptr_t)frame;
    g_glyph_calls = 0;
    ss_imp_GetGlyphIndicesW();
    CHECK(R[4] == (uint64_t)(uintptr_t)frame);
    R[4] = saved;
    CHECK(R[0] == 3 && g_glyph_calls == 1 && g_glyph_hdc == 0x1234);
    CHECK(g_glyph_s == (uint64_t)(uintptr_t)text && g_glyph_c == 3);
    CHECK(g_glyph_pgi == (uint64_t)(uintptr_t)gi && g_glyph_fl == 1 && gi[0] == 0x2A);

    R[8] = 0xFFFFFFFFu;
    ss_imp_GetGlyphIndicesW();
    CHECK(R[0] == 0xFFFFFFFFu && g_glyph_calls == 1);
    R[8] = 3;
    R[2] = 0;
    ss_imp_GetGlyphIndicesW();
    CHECK(R[0] == 0xFFFFFFFFu && g_glyph_calls == 1);

    if (setjmp(g_stop_jmp) == 0) {
        ss_imp_GetGlyphOutlineW();
        CHECK(0);
    }
    CHECK(strcmp(g_stop_api, "GetGlyphOutlineW") == 0);
}

static void suite_special_folder(void)
{
    uint16_t path[8];
    uint64_t frame[8], saved = R[4];

    memset(path, 0, sizeof path);
    memset(frame, 0, sizeof frame);
    R[1] = 0x77;
    R[2] = (uint64_t)(uintptr_t)path;
    R[8] = 0x1A;
    R[9] = 1;
    R[4] = (uint64_t)(uintptr_t)frame;
    g_fold_hr = 0;
    ss_imp_SHGetSpecialFolderPathW();
    CHECK(R[4] == (uint64_t)(uintptr_t)frame);
    R[4] = saved;
    CHECK(R[0] == 1 && path[0] == 'C' && path[1] == 0);
    CHECK(g_fold_hwnd == 0x77 && g_fold_csidl == (0x1A | 0x8000u) && g_fold_token == 0 && g_fold_flags == 0);
    CHECK(g_fold_path == (uint64_t)(uintptr_t)path);
    CHECK(strcmp(g_fold_api, "SHGetSpecialFolderPathW") == 0);

    g_fold_hr = 0x0u;
    R[1] = 0x77;
    R[2] = (uint64_t)(uintptr_t)path;
    R[8] = 0x1A;
    R[9] = 0;
    R[4] = (uint64_t)(uintptr_t)frame;
    ss_imp_SHGetSpecialFolderPathW();
    R[4] = saved;
    CHECK(g_fold_csidl == 0x1A && g_fold_flags == 0);
    CHECK(R[0] == 1);

    g_fold_hr = 0x80070002u;
    R[1] = 0x77;
    R[2] = (uint64_t)(uintptr_t)path;
    R[8] = 0x1A;
    R[9] = 0;
    R[4] = (uint64_t)(uintptr_t)frame;
    ss_imp_SHGetSpecialFolderPathW();
    R[4] = saved;
    CHECK(R[0] == 0);
}

static void suite_registry_and_devices(void)
{
    ss_imp_midiOutMessage();
    CHECK(R[0] == 8);
    ss_imp_midiInMessage();
    CHECK(R[0] == 8);
    ss_imp_CancelIo();
    CHECK(R[0] == 1);
    R[1] = UINT64_MAX;
    ss_imp_GetPriorityClass();
    CHECK(R[0] == 0x20);
    g_prio_class = 0x80;
    ss_imp_GetPriorityClass();
    CHECK(R[0] == 0x80);
    g_prio_class = 0x20;
    R[1] = 0x1234;
    g_last_error = 0;
    ss_imp_GetPriorityClass();
    CHECK(R[0] == 0 && g_last_error == 6);
}

static void suite_overlapped(void)
{
    uint64_t bytes = 0xFFFFFFFFu;

    R[1] = 0;
    R[1] = 0;
    R[2] = 0x1000;
    R[8] = (uint64_t)(uintptr_t)&bytes;
    R[9] = 0;
    g_last_error = 0;
    ss_imp_GetOverlappedResult();
    CHECK(R[0] == 0 && g_last_error == 996 && bytes == 0);
    R[2] = 0;
    ss_imp_GetOverlappedResult();
    CHECK(R[0] == 0 && g_last_error == 87);
}

static void suite_guid_and_variant(void)
{
    uint8_t g[16], h[16];
    uint8_t pv[24];

    R[1] = (uint64_t)(uintptr_t)g;
    ss_imp_CoCreateGuid();
    CHECK(R[0] == 0 && (g[7] >> 4) == 4 && (g[8] & 0xC0) == 0x80);
    R[1] = (uint64_t)(uintptr_t)h;
    ss_imp_CoCreateGuid();
    CHECK(memcmp(g, h, 16) != 0);
    R[1] = 0;
    ss_imp_CoCreateGuid();
    CHECK(R[0] == 0x80070057u);

    memset(pv, 0xAB, sizeof pv);
    R[1] = (uint64_t)(uintptr_t)pv;
    ss_imp_PropVariantClear();
    CHECK(R[0] == 0);
    for (size_t i = 0; i < sizeof pv; i++) CHECK(pv[i] == 0);
    R[1] = 0;
    ss_imp_PropVariantClear();
    CHECK(R[0] == 0x80070057u);

    {
        uint64_t bstr = 0x1234;
        uint8_t bv[24];

        memset(bv, 0, sizeof bv);
        *(uint16_t *)bv = 8;
        memcpy(bv + 8, &bstr, 8);
        g_freed = 0;
        R[1] = (uint64_t)(uintptr_t)bv;
        ss_imp_PropVariantClear();
        CHECK(R[0] == 0 && g_freed == bstr);
        for (size_t i = 0; i < sizeof bv; i++) CHECK(bv[i] == 0);

        memset(bv, 0, sizeof bv);
        *(uint16_t *)bv = 3;
        memcpy(bv + 8, &bstr, 8);
        g_freed = 0;
        ss_imp_PropVariantClear();
        CHECK(R[0] == 0 && g_freed == 0);

        memset(bv, 0, sizeof bv);
        *(uint16_t *)bv = 8;
        g_freed = 0;
        ss_imp_PropVariantClear();
        CHECK(R[0] == 0 && g_freed == 0);
    }
}

static void suite_command_line(void)
{
    static const uint16_t cmd[] = {
        'a','p','p',' ','"','a',' ','b','"',' ','c','\\','"','d',' ','e', 0
    };
    uint16_t *entry[4];
    int count = 0, i;
    uint64_t counter = (uint64_t)(uintptr_t)&count;

    R[1] = (uint64_t)(uintptr_t)cmd;
    R[2] = counter;
    ss_imp_CommandLineToArgvW();
    CHECK(R[0] != 0 && count == 4);
    /* The guest reads each LPWSTR as an 8-byte slot (ss_ld, not a host pointer), so the array is 8 bytes per entry and the strings follow it. */
    for (i = 0; i < 4; i++) entry[i] = (uint16_t *)(uintptr_t)ss_ld(R[0] + 8u * (uint64_t)i, 8);
    CHECK((uint64_t)(uintptr_t)entry[0] == R[0] + 8u * 4u);
    CHECK(entry[0][0] == 'a' && entry[0][3] == 0);
    CHECK(entry[1][2] == 'b');
    CHECK(entry[2][1] == '"');
    CHECK(entry[2][2] == 'd');
    CHECK(entry[3][0] == 'e');
}

static void suite_path_and_shell(void)
{
    uint16_t drive[] = { 'C', ':', '\\', 'd', 'i', 'r', 0 };
    uint16_t unc[] = { '\\', '\\', 's', 'v', '\\', 'a', '\\', 'b', 0 };
    uint16_t rel[] = { 'r', 'e', 'l', 0 };

    R[1] = (uint64_t)(uintptr_t)drive;
    ss_imp_PathStripToRootW();
    CHECK(R[0] == 1 && drive[3] == 0 && drive[2] == '\\');
    R[1] = (uint64_t)(uintptr_t)unc;
    ss_imp_PathStripToRootW();
    CHECK(R[0] == 1 && unc[7] == 0 && unc[6] == '\\' && unc[5] == 'a' && unc[4] == '\\' && unc[3] == 'v');
    R[1] = (uint64_t)(uintptr_t)rel;
    ss_imp_PathStripToRootW();
    CHECK(R[0] == 0 && rel[3] == 0 && rel[0] == 'r');

    R[1] = 0;
    R[8] = 0;
    ss_imp_SHParseDisplayName();
    CHECK(R[0] == 0x80004005u);
    ss_imp_SHCreateShellItem();
    CHECK(R[0] == 0x80004001u);
}

static void suite_user32_delegates(void)
{
    uint64_t frame[16], saved, result = 0;
    uint8_t wi[60];
    static const char cls[] = "Cls";
    static const char title[] = "Title";

    saved = R[4];
    set_frame_args(frame, 0, 0, (uint64_t)(uintptr_t)&result);
    R[1] = 0x99;
    R[2] = 0x0012;
    R[8] = 0x3;
    R[9] = 0x4;
    R[4] = (uint64_t)(uintptr_t)frame;
    g_model_result = 0x55;
    ss_imp_SendMessageTimeoutW();
    R[4] = saved;
    CHECK(R[0] == 1 && result == 0x55 && g_model_hwnd == 0x99 && g_model_msg == 0x12);
    CHECK(g_model_live_hwnd == 0x99);

    g_model_live = 0;
    result = 0xAA;
    g_model_msg = 0;
    g_model_hwnd = 0;
    g_last_error = 0;
    R[1] = 0x98;
    R[4] = (uint64_t)(uintptr_t)frame;
    ss_imp_SendMessageTimeoutW();
    R[4] = saved;
    CHECK(R[0] == 0 && g_last_error == 1400);
    CHECK(result == 0xAA && g_model_msg == 0 && g_model_hwnd == 0);
    CHECK(g_model_live_hwnd == 0x98);

    result = 0xBB;
    g_model_hwnd = 0;
    g_model_msg = 0;
    R[1] = 0xFFFF;
    R[4] = (uint64_t)(uintptr_t)frame;
    CHECK(stops_in(ss_imp_SendMessageTimeoutW) && strcmp(g_stop_api, "SendMessageTimeoutW") == 0);
    R[4] = saved;
    CHECK(result == 0xBB && g_model_hwnd == 0 && g_model_msg == 0);
    g_model_live = 1;

    g_model_other = 1;
    result = 0xCC;
    g_model_hwnd = 0;
    g_model_msg = 0;
    R[1] = 0x97;
    R[4] = (uint64_t)(uintptr_t)frame;
    CHECK(stops_in(ss_imp_SendMessageTimeoutW) && strcmp(g_stop_api, "SendMessageTimeoutW") == 0);
    R[4] = saved;
    CHECK(result == 0xCC && g_model_hwnd == 0 && g_model_msg == 0);
    CHECK(g_model_other_hwnd == 0x97);
    g_model_other = 0;

    memset(wi, 0, sizeof wi);
    ((uint32_t *)(uintptr_t)wi)[0] = 60;
    g_model_style = 0x10CF0000u;
    R[1] = 0x77;
    R[2] = (uint64_t)(uintptr_t)wi;
    ss_imp_GetWindowInfo();
    CHECK(R[0] == 1 && *(uint32_t *)(wi + 36) == 0x10CF0000u);
    ((uint32_t *)(uintptr_t)wi)[0] = 59;
    R[2] = (uint64_t)(uintptr_t)wi;
    ss_imp_GetWindowInfo();
    CHECK(R[0] == 0);

    memset(frame, 0, sizeof frame);
    frame[5] = 0xAA;
    frame[12] = 0xBB;
    for (unsigned n = 5; n <= 12; n++) frame[n] = n * 0x11u;
    R[4] = (uint64_t)(uintptr_t)frame;
    saved = R[4];
    R[1] = 0x20;
    R[2] = (uint64_t)(uintptr_t)cls;
    R[8] = (uint64_t)(uintptr_t)title;
    R[9] = 0x80000000u;
    ss_imp_CreateWindowExA();
    R[4] = saved;
    CHECK(R[0] == 0x1234);
    CHECK(g_model_sp == saved);
    CHECK(g_model_arg5 == 5 * 0x11u && g_model_arg12 == 12 * 0x11u);
    CHECK(g_model_cls_text[0] == 'C' && g_model_cls_text[2] == 's' && g_model_cls_text[3] == 0);
    CHECK(g_model_title_text[4] == 'e' && g_model_title_text[5] == 0);

    {
        static const char title_ansi[] = "T\xE9";

        R[1] = 0x20;
        R[2] = (uint64_t)(uintptr_t)cls;
        R[8] = (uint64_t)(uintptr_t)title_ansi;
        R[4] = (uint64_t)(uintptr_t)frame;
        ss_imp_CreateWindowExA();
        R[4] = saved;
        CHECK(R[0] == 0x1234);
        CHECK(g_model_title_text[0] == 'T' && g_model_title_text[1] == 0xFFE9 && g_model_title_text[2] == 0);
    }
}

static void suite_modules_and_outline(void)
{
    uint8_t buf[24];
    uint64_t kernel32 = SS_MODULE_HANDLE_BASE + SS_MODULE_HANDLE_STEP * 2;

    memset(buf, 0, sizeof buf);
    R[1] = SS_PSEUDO_PROCESS_HANDLE;
    R[2] = kernel32;
    R[8] = (uint64_t)(uintptr_t)buf;
    R[9] = sizeof buf;
    ss_imp_K32GetModuleBaseNameA();
    CHECK(R[0] == 12 && strcmp((const char *)buf, "kernel32.dll") == 0);

    R[9] = 12;
    CHECK(stops_in(ss_imp_K32GetModuleBaseNameA) && strcmp(g_stop_api, "K32GetModuleBaseNameA") == 0);
    R[9] = sizeof buf;
    R[2] = 0;
    CHECK(stops_in(ss_imp_K32GetModuleBaseNameA) && strcmp(g_stop_api, "K32GetModuleBaseNameA") == 0);
    R[2] = kernel32 + SS_MODULE_HANDLE_STEP * 5;
    CHECK(stops_in(ss_imp_K32GetModuleBaseNameA) && strcmp(g_stop_api, "K32GetModuleBaseNameA") == 0);
    R[2] = kernel32;
    R[1] = 0x1234;
    CHECK(stops_in(ss_imp_K32GetModuleBaseNameA) && strcmp(g_stop_api, "K32GetModuleBaseNameA") == 0);

    CHECK(stops_in(ss_imp_K32EnumProcessModules) && strcmp(g_stop_api, "K32EnumProcessModules") == 0);
    CHECK(stops_in(ss_imp_GetOutlineTextMetricsW) && strcmp(g_stop_api, "GetOutlineTextMetricsW") == 0);
}

static void suite_mapper_flags(void)
{
    R[1] = 0;
    R[2] = 1;
    ss_imp_SetMapperFlags();
    CHECK(R[0] == 0xFFFFFFFFu);
    R[1] = g_live_dc;
    R[2] = 1;
    ss_imp_SetMapperFlags();
    CHECK(R[0] == 0);
    R[2] = 0;
    ss_imp_SetMapperFlags();
    CHECK(R[0] == 1);
    R[1] = 0x1234;
    R[2] = 1;
    ss_imp_SetMapperFlags();
    CHECK(R[0] == 0xFFFFFFFFu);
    R[1] = g_live_dc;
    R[2] = 0x2;
    CHECK(stops_in(ss_imp_SetMapperFlags) && strcmp(g_stop_api, "SetMapperFlags") == 0);
    R[2] = 1;
    ss_imp_SetMapperFlags();
    CHECK(R[0] == 0);
}

static void suite_answers(void)
{
    uint8_t buf[8];

    R[1] = 0;
    R[2] = 0;
    ss_imp_InternetCrackUrlW();
    CHECK(R[0] == 0 && g_last_error == 87);
    ss_imp_CreatePipe();
    CHECK(R[0] == 0 && g_last_error == 50);
    ss_imp_ImmGetCompositionStringW();
    CHECK(R[0] == 0xFFFFFFFFu);
    CHECK(stops_in(ss_imp_GetKerningPairsW) && strcmp(g_stop_api, "GetKerningPairsW") == 0);
    ss_imp_RemoveFontMemResourceEx();
    CHECK(R[0] == 0);
    ss_imp_SetHandleInformation();
    CHECK(R[0] == 1);
    ss_imp_ExtractAssociatedIconW();
    CHECK(R[0] == 0);
    g_last_error = 0;
    ss_imp_ConnectNamedPipe();
    CHECK(R[0] == 0 && g_last_error == 6);
    g_last_error = 0;
    ss_imp_DisconnectNamedPipe();
    CHECK(R[0] == 0 && g_last_error == 6);
    g_last_error = 0;
    ss_imp_PeekNamedPipe();
    CHECK(R[0] == 0 && g_last_error == 6);
    g_last_error = 0;
    ss_imp_DeviceIoControl();
    CHECK(R[0] == 0 && g_last_error == 50);
    R[0] = 0xAA;
    ss_imp_ImmNotifyIME();
    CHECK(R[0] == 0);
    R[0] = 0xAA;
    ss_imp_ImmSetCandidateWindow();
    CHECK(R[0] == 0);
    (void)buf;
}

int main(void)
{
    suite_registry();
    suite_registry_and_devices();
    suite_pixel_format_and_glyphs();
    suite_special_folder();
    suite_overlapped();
    suite_guid_and_variant();
    suite_command_line();
    suite_path_and_shell();
    suite_user32_delegates();
    suite_modules_and_outline();
    suite_mapper_flags();
    suite_answers();
    printf("ok\n");
    return 0;
}
"#;

struct TempFiles(Vec<PathBuf>);

impl Drop for TempFiles {
    fn drop(&mut self) {
        for path in &self.0 {
            let _ = fs::remove_file(path);
        }
    }
}

fn runtime_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime")
}

/// The class that SetPriorityClass keeps in the real ss_proc.c: the harness sets it and reads it back through GetPriorityClass of ss_wall_vital.c.
const C_VITAL_PRIORITY_HARNESS: &str = r#"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

#include "ss_runtime.h"
#include "ss_proc.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

void ss_imp_SetPriorityClass(void);
void ss_imp_GetPriorityClass(void);

uint64_t R[16];
static uint32_t g_last_error;
void ss_set_last_error(uint32_t code) { g_last_error = code; }
void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "FAIL stop in %s: %s\n", api, why);
    exit(1);
}

int main(void)
{
    R[1] = SS_PSEUDO_PROCESS_HANDLE;
    ss_imp_GetPriorityClass();
    CHECK(R[0] == SS_NORMAL_PRIORITY_CLASS);

    R[1] = SS_PSEUDO_PROCESS_HANDLE;
    R[2] = SS_HIGH_PRIORITY_CLASS;
    ss_imp_SetPriorityClass();
    CHECK(R[0] == 1);
    R[1] = SS_PSEUDO_PROCESS_HANDLE;
    ss_imp_GetPriorityClass();
    CHECK(R[0] == SS_HIGH_PRIORITY_CLASS);

    R[1] = SS_PSEUDO_PROCESS_HANDLE;
    R[2] = SS_REALTIME_PRIORITY_CLASS;
    ss_imp_SetPriorityClass();
    CHECK(R[0] == 1);
    R[1] = SS_PSEUDO_PROCESS_HANDLE;
    ss_imp_GetPriorityClass();
    CHECK(R[0] == SS_REALTIME_PRIORITY_CLASS);

    R[1] = 0x1234;
    g_last_error = 0;
    ss_imp_GetPriorityClass();
    CHECK(R[0] == 0 && g_last_error == 6);
    printf("ok\n");
    return 0;
}
"#;

fn build_and_run_vital_harness(tag: &str, harness: &str, units: &[&str], ld_flags: &[&str]) {
    let base = std::env::temp_dir().join(format!("ss_{tag}_{}", std::process::id()));
    let c_path = base.with_extension("c");
    let bin_path = base.with_extension("bin");
    let _cleanup = TempFiles(vec![c_path.clone(), bin_path.clone()]);
    fs::write(&c_path, harness).expect("write C harness");
    let dir = runtime_dir();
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
        .arg(format!("-I{}", dir.display()))
        .arg(&c_path)
        .args(units.iter().map(|unit| dir.join(unit)))
        .args(ld_flags)
        .arg("-o")
        .arg(&bin_path)
        .output()
        .expect("invoke cc");
    assert!(
        compile.status.success(),
        "cc failed:\n{}",
        String::from_utf8_lossy(&compile.stderr)
    );
    let run = Command::new(&bin_path).output().expect("run C harness");
    assert!(
        run.status.success(),
        "the Vital walls failed:\nstdout:\n{}\nstderr:\n{}",
        String::from_utf8_lossy(&run.stdout),
        String::from_utf8_lossy(&run.stderr)
    );
}

#[test]
fn vital_walls_answer_as_their_pages_and_models_say() {
    build_and_run_vital_harness("vital_walls", C_VITAL_HARNESS, &["ss_wall_vital.c"], &[]);
}

/// Set-then-Get through the real scheduler state: SetPriorityClass (ss_proc.c) keeps the class, and GetPriorityClass (ss_wall_vital.c) answers it.
/// ss_proc.c is linked with its unreached references left unresolved (as the c_runtime_fixes harnesses do).
#[test]
fn set_then_get_priority_class_answers_the_class_that_was_set() {
    build_and_run_vital_harness(
        "vital_priority",
        C_VITAL_PRIORITY_HARNESS,
        &["ss_wall_vital.c", "ss_proc.c"],
        &["-Wl,--unresolved-symbols=ignore-all"],
    );
}

/// The 38 (DLL, API) pairs of Issue #2914 (the other 10 are seed rows of Issue #2889), one row each in TABLE.
const VITAL_WALLS: [(&str, &str); 38] = [
    ("advapi32.dll", "RegEnumKeyW"),
    ("advapi32.dll", "RegOpenKeyW"),
    ("gdi32.dll", "DescribePixelFormat"),
    ("gdi32.dll", "GetGlyphIndicesW"),
    ("gdi32.dll", "GetGlyphOutlineW"),
    ("gdi32.dll", "GetKerningPairsW"),
    ("gdi32.dll", "GetOutlineTextMetricsW"),
    ("gdi32.dll", "RemoveFontMemResourceEx"),
    ("gdi32.dll", "SetMapperFlags"),
    ("imm32.dll", "ImmGetCompositionStringW"),
    ("imm32.dll", "ImmNotifyIME"),
    ("imm32.dll", "ImmSetCandidateWindow"),
    ("kernel32.dll", "CancelIo"),
    ("kernel32.dll", "ConnectNamedPipe"),
    ("kernel32.dll", "CreatePipe"),
    ("kernel32.dll", "DeviceIoControl"),
    ("kernel32.dll", "DisconnectNamedPipe"),
    ("kernel32.dll", "GetOverlappedResult"),
    ("kernel32.dll", "GetPriorityClass"),
    ("kernel32.dll", "K32EnumProcessModules"),
    ("kernel32.dll", "K32GetModuleBaseNameA"),
    ("kernel32.dll", "PeekNamedPipe"),
    ("kernel32.dll", "ReplaceFileW"),
    ("kernel32.dll", "SetHandleInformation"),
    ("ole32.dll", "CoCreateGuid"),
    ("ole32.dll", "PropVariantClear"),
    ("shell32.dll", "CommandLineToArgvW"),
    ("shell32.dll", "ExtractAssociatedIconW"),
    ("shell32.dll", "SHCreateShellItem"),
    ("shell32.dll", "SHGetSpecialFolderPathW"),
    ("shell32.dll", "SHParseDisplayName"),
    ("shlwapi.dll", "PathStripToRootW"),
    ("user32.dll", "CreateWindowExA"),
    ("user32.dll", "GetWindowInfo"),
    ("user32.dll", "SendMessageTimeoutW"),
    ("wininet.dll", "InternetCrackUrlW"),
    ("winmm.dll", "midiInMessage"),
    ("winmm.dll", "midiOutMessage"),
];

/// The rows of TABLE (imports_table.rs) as (DLL, API, runtime function, handler). A comment line is not a row.
fn table_rows() -> Vec<[String; 4]> {
    let text =
        fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("../ss-wasmgen/src/imports_table.rs")).unwrap();
    let start = text
        .find("const TABLE: &[(&str, &str, &str, &str)] = &[")
        .expect("imports_table.rs: no TABLE");
    let block = &text[start..];
    let block = &block[..block.find("\n];").expect("imports_table.rs: TABLE is not closed")];
    let code: String = block
        .lines()
        .filter(|line| !line.trim_start().starts_with("//"))
        .collect::<Vec<_>>()
        .join("\n");
    let quoted: Vec<&str> = code.split('"').skip(1).step_by(2).collect();
    assert_eq!(quoted.len() % 4, 0, "every TABLE row is four quoted strings");
    quoted
        .chunks(4)
        .map(|c| [c[0].to_string(), c[1].to_string(), c[2].to_string(), c[3].to_string()])
        .collect()
}

/// Each response has one TABLE row and a definition in the wall or the VFS.
#[test]
fn every_vital_wall_is_defined_and_in_the_response_table() {
    let source = fs::read_to_string(runtime_dir().join("ss_wall_vital.c")).unwrap();
    let defined: BTreeSet<&str> = source
        .lines()
        .filter_map(|l| l.strip_prefix("void ss_imp_").and_then(|r| r.strip_suffix("(void)")))
        .filter(|name| name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_'))
        .collect();
    let expected: BTreeSet<&str> = VITAL_WALLS
        .iter()
        .map(|&(_, api)| api)
        .filter(|&api| api != "ReplaceFileW")
        .collect();
    assert_eq!(defined, expected, "the walls that ss_wall_vital.c defines");
    let vfs = fs::read_to_string(runtime_dir().join("ss_vfs.c")).unwrap();
    assert!(vfs.lines().any(|line| line == "void ss_imp_ReplaceFileW(void)"));
    let table = table_rows();
    for &(dll, api) in VITAL_WALLS.iter() {
        let rows: Vec<&[String; 4]> = table.iter().filter(|r| r[0] == dll && r[1] == api).collect();
        assert_eq!(rows.len(), 1, "{dll} {api}: rows in TABLE (imports_table.rs)");
        assert_eq!(rows[0][2], format!("ss_imp_{api}"), "{dll} {api}: runtime function");
        assert_eq!(rows[0][3], format!("jmp_imp:{api}"), "{dll} {api}: handler");
    }
}
