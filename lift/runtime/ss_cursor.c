/* The virtual standard cursor and icon (docs/decisions/0059-virtual-cursors.md; the pages read are listed there and in
 * docs/investigations/loadcursor-caller.md). Stateless. The standard identifiers are answered; an identifier that is not one of them
 * returns NULL with ERROR_RESOURCE_TYPE_NOT_FOUND. Every other argument stops the run through ss_stop (ss_env.h). Nothing here reads the
 * host: no cursor, no theme, no mouse setting, no display, no resource file, no clock, no thread. */
#include <stdint.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_imports.h"
#include "ss_res.h"
#include "ss_cursor.h"
#include "ss_monitor.h"

/* The eighteen identifiers of the standard cursors (ss_cursor.h): the guest's LoadCursorW(NULL, ...) and LoadImageW(NULL, ...) calls (decision 0061). */
static const uint32_t image_ids[] = {
    SS_CURSOR_IDC_ARROW, SS_CURSOR_IDC_IBEAM, SS_CURSOR_IDC_WAIT, SS_CURSOR_IDC_CROSS, SS_CURSOR_IDC_UPARROW,
    SS_CURSOR_IDC_SIZE, SS_CURSOR_IDC_ICON, SS_CURSOR_IDC_SIZENWSE, SS_CURSOR_IDC_SIZENESW, SS_CURSOR_IDC_SIZEWE,
    SS_CURSOR_IDC_SIZENS, SS_CURSOR_IDC_SIZEALL, SS_CURSOR_IDC_NO, SS_CURSOR_IDC_HAND, SS_CURSOR_IDC_APPSTARTING,
    SS_CURSOR_IDC_HELP, SS_CURSOR_IDC_PIN, SS_CURSOR_IDC_PERSON,
};

/* The seven standard icons (ss_cursor.h). */
static const uint32_t icon_ids[] = {
    SS_ICON_IDI_APPLICATION, SS_ICON_IDI_HAND, SS_ICON_IDI_QUESTION, SS_ICON_IDI_EXCLAMATION, SS_ICON_IDI_ASTERISK,
    SS_ICON_IDI_WINLOGO, SS_ICON_IDI_SHIELD,
};

static uint64_t std_handle(uint32_t idc)
{
    return SS_CURSOR_HANDLE_BASE + 4u * (uint64_t)(idc - SS_CURSOR_IDC_ARROW + 1u);
}

static uint64_t icon_handle(uint32_t idi)
{
    return SS_ICON_HANDLE_BASE + 4u * (uint64_t)(idi - SS_ICON_IDI_APPLICATION + 1u);
}

uint64_t ss_cursor_handle_of(uint32_t idc)
{
    if (idc != SS_CURSOR_IDC_ARROW) return 0;
    return std_handle(idc);
}

uint64_t ss_cursor_image_handle_of(uint32_t idc)
{
    size_t i;
    for (i = 0; i < sizeof image_ids / sizeof image_ids[0]; i++) {
        if (image_ids[i] == idc) return std_handle(idc);
    }
    return 0;
}

uint32_t ss_cursor_image_idc_of(uint64_t h)
{
    size_t i;
    for (i = 0; i < sizeof image_ids / sizeof image_ids[0]; i++) {
        if (h == std_handle(image_ids[i])) return image_ids[i];
    }
    return 0;
}

uint64_t ss_cursor_icon_handle_of(uint32_t idi)
{
    size_t i;
    for (i = 0; i < sizeof icon_ids / sizeof icon_ids[0]; i++) {
        if (icon_ids[i] == idi) return icon_handle(idi);
    }
    return 0;
}

uint32_t ss_cursor_icon_idi_of(uint64_t h)
{
    size_t i;
    for (i = 0; i < sizeof icon_ids / sizeof icon_ids[0]; i++) {
        if (h == icon_handle(icon_ids[i])) return icon_ids[i];
    }
    return 0;
}

/* The form of the handles that LoadImageW answers for a module's cursor (decisions 0061 and 0104). This file does not use the module that makes them (the source test of tests/cursor.rs
 * forbids it), so the numbers are written here and the test the_cursor_handle_strides_are_the_same_in_c_and_rust (lift/crates/ss-build/src/plugins.rs) pins them to the constants of the other module's header and of ss-rt-rust (res.rs): base 0x7FDA0000, stride 0x800 per real module (Issue #3052: 0x1000 before, so that 1024 modules fit the 0x210000 region of ss_loadimage.h)
 * (index 0 = the lifted DLL, 1..SHARED_MODULE_REALMODS - 1 = a real module; index SHARED_MODULE_REALMODS would start at SS_HOOK_HANDLE_BASE, ss_win.c, so it is refused), 4 * (id - 32762 + 1) with id 32762 ..= 32767. SHARED_MODULE_REALMODS is the RM_MAX of ss_realmod.c (1024 since Issue #3052, of which 1023 are loaded: table_check stops at the 1024th; 512 since Issue #1573; 192 since Issue #1379; 16 since the G9-c step; it was 8, and the
 * ninth real module, Fruity Filter, passed a cursor of its own to DestroyCursor that this function did not know as shared, so the run stopped: decision 0313). */
#define SHARED_MODULE_BASE   UINT64_C(0x7FDA0000)
#define SHARED_MODULE_STRIDE UINT64_C(0x800)
#define SHARED_MODULE_IDS    6u
#define SHARED_MODULE_REALMODS 1024u

#define SHARED_NAMED_FIRST   0x100u
#define SHARED_NAMED_COUNT   0x100u

int ss_cursor_is_shared_handle(uint64_t h)
{
    uint64_t off, q;

    if (ss_cursor_image_idc_of(h) != 0 || ss_cursor_icon_idi_of(h) != 0) return 1;
    if (h <= SHARED_MODULE_BASE) return 0;
    off = h - SHARED_MODULE_BASE;
    if (off / SHARED_MODULE_STRIDE >= SHARED_MODULE_REALMODS || off % 4u != 0) return 0;
    q = (off % SHARED_MODULE_STRIDE) / 4u;
    if (q >= SHARED_NAMED_FIRST && q < SHARED_NAMED_FIRST + SHARED_NAMED_COUNT) return 1;   /* decision 0125: a cursor of LoadCursorW(hInstance, L"name") */
    return q >= 1u && q <= SHARED_MODULE_IDS;
}

uint32_t ss_cursor_idc_of(uint64_t h)
{
    return ss_cursor_image_idc_of(h);
}

/* user32!LoadCursorW: HCURSOR f(HINSTANCE hInstance rcx, LPCWSTR lpCursorName rdx). Learn (LoadCursorW): with hInstance NULL,
 * lpCursorName is the IDC_ identifier of a predefined system cursor; the return value is the handle to the cursor, NULL on
 * failure; "The LoadCursor function loads the cursor resource only if it has not been loaded; otherwise, it retrieves the
 * handle to the existing resource" (one handle for every call). Learn (About Cursors): IDC_ARROW is MAKEINTRESOURCE(32512);
 * LoadCursor "always uses LR_SHARED internally regardless of the instance parameter", so the handle is shared and is not
 * passed to DestroyCursor by its owner. The eighteen standard identifiers are answered (ss_cursor_image_handle_of; IDC_ARROW is
 * the one of the first guest call sites, IDC_HAND the one of HeartCore.core_64, Issue #3077).
 * An identifier that is not one of them returns NULL and sets ERROR_RESOURCE_TYPE_NOT_FOUND (1813, Issue #3388): the page gives no
 * failure value for it, so the code is a choice; the run is not stopped.
 * A non-NULL hInstance needs the resources of a module (the guest's other call sites do that, with a string name); a string
 * name is not answered: it stops. The whole 64 bits of rcx and rdx are compared (a value of rdx that
 * has bits above the low 16 is a pointer to a name, not an identifier: Learn IS_INTRESOURCE). The last error is left alone on success. */
/* Decision 0125 (PROVISIONAL), wall 54: a non-NULL hInstance loads the cursor of the guest's own resources by name or ordinal (ss_res.c; a weak reference: a build without it keeps the stop below). */
extern int ss_cursor_load_named(const char *api, uint64_t inst, uint64_t name, uint64_t *handle) __attribute__((weak));

void ss_imp_LoadCursorW(void)
{
    static const char api[] = "LoadCursorW";
    uint64_t inst = R[1], name = R[2], h;

    if (inst != 0) {
        if (ss_cursor_load_named == NULL) ss_stop(api, "hInstance is not NULL: cursor resources of a module are not implemented (decision 0059; only the standard identifiers are answered)");
        (void)ss_cursor_load_named(api, inst, name, &h);
        R[0] = h;
        return;
    }
    if ((name >> 16) != 0) ss_stop(api, "lpCursorName is a pointer to a name, not an integer identifier: not answered (decision 0059)");
    h = ss_cursor_image_handle_of((uint32_t)name);
    if (h == 0) {
        ss_set_last_error(SS_ERROR_RESOURCE_TYPE_NOT_FOUND);
        R[0] = 0;
        return;
    }
    R[0] = h;
}

/* user32!GetClipCursor (decision 0098, PROVISIONAL): BOOL f(LPRECT lpRect rcx). Learn (GetClipCursor): "A pointer to a RECT structure that
 * receives the screen coordinates of the confining rectangle. The structure receives the dimensions of the screen if the cursor is not
 * confined to a rectangle"; the return value is nonzero on success, zero on failure (GetLastError). Nothing in this environment confines the
 * cursor, so the RECT is the dimensions of the screen: (0, 0, 1920, 1080), by the names of the monitor rectangle of decision 0065. Exactly the 16
 * bytes of the RECT are written. The last error is left alone (the page names none for success). A NULL lpRect has no result on the page: stop. */
void ss_imp_GetClipCursor(void)
{
    static const char api[] = "GetClipCursor";
    uint64_t p = R[1];

    if (p == 0) ss_stop(api, "lpRect is NULL: the page does not define it (decision 0098)");
    ss_st(p, 4, (uint32_t)SS_MONITOR_LEFT);
    ss_st(p + 4, 4, (uint32_t)SS_MONITOR_TOP);
    ss_st(p + 8, 4, (uint32_t)SS_MONITOR_RIGHT);
    ss_st(p + 12, 4, (uint32_t)SS_MONITOR_BOTTOM);
    R[0] = 1;
}
