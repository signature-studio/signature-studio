/* Issue #3045: the CreateWindowExW family (ss_win.c with ss_class.c) run natively. win_family_compliance.rs compiles this file with those two runtime files.
 * The modes: "window" runs the checks of the family and prints "ok window: ..."; "stop-hinst" makes a call with a module that is not loaded, which must
 * stop the run (exit status 2). The stack arguments of CreateWindowExW are at frame[n] for the n-th argument (n >= 5), as the guest's [rsp + 8n]. */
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

#define STYLE_WS_VISIBLE 0x10000000u
#define STYLE_WS_OVERLAPPEDWINDOW 0x00CF0000u
#define STYLE_WS_POPUP 0x80000000u
#define EX_WS_EX_TOPMOST 0x00000008u
/* a module that is loaded (ss_realmod_find_handle answers it) and one that is not */
#define FAKE_MODULE UINT64_C(0x10000000)
#define NOT_LOADED UINT64_C(0x1234000)
#define FAKE_MENU UINT64_C(0x7F980004)

uint64_t R[16];
static _Alignas(16) uint64_t gstack[512];
static uint16_t msg_class[] = { 'M', 'S', 'G', 'W', 0 };
static uint16_t dll_class[] = { 'D', 'L', 'L', 'W', 0 };

void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "ss_stop %s %s\n", api ? api : "", why ? why : "");
    exit(2);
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

/* The loaded module FAKE_MODULE is the only one besides the lifted DLL (ss_realmod_find_handle answers its index 0). */
int ss_realmod_find(const char *name)
{
    (void)name;
    return -1;
}

int ss_realmod_find_handle(uint64_t h)
{
    return h == FAKE_MODULE ? 0 : -1;
}

/* The guest's window procedure: WM_NCCREATE answers TRUE; the other messages answer 0 (rdx is the message). */
uint64_t ss_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9)
{
    (void)va;
    (void)rcx;
    (void)r8;
    (void)r9;
    return rdx == 0x0081u ? 1u : 0u;
}

/* ss_class.c needs the ASCII case folding and the comparison of ss_env.c (copied, as in the class suite of c_runtime_fixes.rs). */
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

static void register_class(uint16_t *name, uint64_t hinst)
{
    uint8_t wc[SS_CLASS_WNDCLASSW_SIZE];
    uint32_t style = 0x0003u;
    uint64_t proc = 0x405000u, nameptr = (uint64_t)(uintptr_t)name;

    memset(wc, 0, sizeof wc);
    memcpy(wc + 0, &style, 4);
    memcpy(wc + 8, &proc, 8);
    memcpy(wc + 24, &hinst, 8);
    memcpy(wc + 64, &nameptr, 8);
    R[1] = (uint64_t)(uintptr_t)wc;
    ss_imp_RegisterClassW();
    CHECK(R[0] != 0u);
}

/* user32!CreateWindowExW: dwExStyle ex, the class, no name, dwStyle style, x, y, nWidth, nHeight 0, hWndParent parent, hMenu menu, hInstance hinst, no
 * creation parameter. Returns the handle (0 when the call failed: the last error is not read here). */
static uint64_t create_window(uint32_t ex, uint16_t *cls, uint64_t parent, uint32_t style, uint64_t menu, uint64_t hinst)
{
    uint64_t sp = (uint64_t)(uintptr_t)&gstack[256];
    uint64_t *a = (uint64_t *)(uintptr_t)sp;

    memset(gstack, 0, sizeof gstack);
    a[9] = parent;
    a[10] = menu;
    a[11] = hinst;
    R[1] = ex;
    R[2] = (uint64_t)(uintptr_t)cls;
    R[4] = sp;
    R[8] = 0;
    R[9] = style;
    ss_imp_CreateWindowExW();
    return R[0];
}

static uint64_t get_menu(uint64_t h)
{
    R[1] = h;
    ss_imp_GetMenu();
    return R[0];
}

static uint64_t set_menu(uint64_t h, uint64_t menu)
{
    R[1] = h;
    R[2] = menu;
    ss_imp_SetMenu();
    return R[0];
}

static int is_visible(uint64_t h)
{
    R[1] = h;
    ss_imp_IsWindowVisible();
    return (int)R[0];
}

static void run_window(void)
{
    uint64_t h;

    register_class(msg_class, SS_EXE_HANDLE);
    register_class(dll_class, FAKE_MODULE);

    /* a message-only window (hWndParent HWND_MESSAGE) takes any dwStyle and dwExStyle; it is never shown, whatever its WS_VISIBLE bit */
    h = create_window(EX_WS_EX_TOPMOST, msg_class, SS_HWND_MESSAGE, STYLE_WS_OVERLAPPEDWINDOW | STYLE_WS_VISIBLE, 0, SS_EXE_HANDLE);
    CHECK(h != 0u);
    CHECK(is_visible(h) == 0);
    h = create_window(0x12345678u, msg_class, SS_HWND_MESSAGE, 0xFFFFFFFFu, 0, SS_EXE_HANDLE);
    CHECK(h != 0u);

    /* a class of a loaded module (not the lifted DLL) with its hInstance: the window is created */
    h = create_window(0, dll_class, 0, STYLE_WS_POPUP, 0, FAKE_MODULE);
    CHECK(h != 0u);

    /* a top-level window with a menu handle: GetMenu gives it back, and SetMenu(NULL) clears it (the menu is not drawn) */
    h = create_window(0, msg_class, 0, STYLE_WS_POPUP, FAKE_MENU, SS_EXE_HANDLE);
    CHECK(h != 0u);
    CHECK(get_menu(h) == FAKE_MENU);
    CHECK(set_menu(h, 0) == 1u);
    CHECK(get_menu(h) == 0u);

    printf("ok window: message-only windows take any styles, loaded modules and menu handles are answered\n");
}

int main(int argc, char **argv)
{
    if (argc == 2 && strcmp(argv[1], "window") == 0) {
        run_window();
        return 0;
    }
    if (argc == 2 && strcmp(argv[1], "stop-hinst") == 0) {
        (void)create_window(0, msg_class, 0, STYLE_WS_POPUP, 0, NOT_LOADED);
        printf("not stopped\n");
        return 1;
    }
    fprintf(stderr, "usage: %s window|stop-hinst\n", argv[0]);
    return 3;
}
