/* The virtual standard cursor (docs/decisions/0059-virtual-cursors.md; the pages read are listed there and in
 * docs/investigations/loadcursor-caller.md). Stateless. One identifier is answered; every other argument stops the run
 * through ss_stop (ss_env.h). Nothing here reads the host: no cursor, no theme, no mouse setting, no display, no resource
 * file, no clock, no thread. */
#include <stdint.h>
#include <stdio.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_imports.h"
#include "ss_res.h"
#include "ss_cursor.h"
#include "ss_monitor.h"

/* The sixteen standard cursors (Learn "About Cursors"; decisions 0059 and 0061). */
static const uint32_t std_ids[] = {
    SS_CURSOR_IDC_ARROW, SS_CURSOR_IDC_IBEAM, SS_CURSOR_IDC_WAIT, SS_CURSOR_IDC_CROSS, SS_CURSOR_IDC_UPARROW,
    SS_CURSOR_IDC_SIZENWSE, SS_CURSOR_IDC_SIZENESW, SS_CURSOR_IDC_SIZEWE, SS_CURSOR_IDC_SIZENS, SS_CURSOR_IDC_SIZEALL,
    SS_CURSOR_IDC_NO, SS_CURSOR_IDC_HAND, SS_CURSOR_IDC_APPSTARTING, SS_CURSOR_IDC_HELP, SS_CURSOR_IDC_PIN,
    SS_CURSOR_IDC_PERSON,
};

static int is_std_idc(uint32_t idc)
{
    size_t i;
    for (i = 0; i < sizeof std_ids / sizeof std_ids[0]; i++) {
        if (std_ids[i] == idc) return 1;
    }
    return 0;
}

static uint64_t std_handle(uint32_t idc)
{
    return SS_CURSOR_HANDLE_BASE + 4u * (uint64_t)(idc - SS_CURSOR_IDC_ARROW + 1u);
}

uint64_t ss_cursor_handle_of(uint32_t idc)
{
    if (!is_std_idc(idc)) return 0;
    return std_handle(idc);
}

/* The form of the handles that LoadImageW answers for a module's cursor (decisions 0061 and 0104). This file does not use the module that makes them (the source test of tests/cursor.rs
 * forbids it), so the numbers are written here and tests/wall_c1.rs pins them to the constants of the other module's header: base 0x7FDA0000, stride 0x1000 per real module
 * (index 0 = the lifted DLL, 1..SHARED_MODULE_REALMODS = a real module), 4 * (id - 32762 + 1) with id 32762 ..= 32767. SHARED_MODULE_REALMODS is the RM_MAX of ss_realmod.c (512 since Issue #1573; 192 since Issue #1379; 16 since the G9-c step; it was 8, and the
 * ninth real module, Fruity Filter, passed a cursor of its own to DestroyCursor that this function did not know as shared, so the run stopped: decision 0313). */
#define SHARED_MODULE_BASE   UINT64_C(0x7FDA0000)
#define SHARED_MODULE_STRIDE UINT64_C(0x1000)
#define SHARED_MODULE_IDS    6u
#define SHARED_MODULE_REALMODS 512u

#define SHARED_NAMED_FIRST   0x100u
#define SHARED_NAMED_COUNT   0x100u

int ss_cursor_is_shared_handle(uint64_t h)
{
    uint64_t off, q;

    if (ss_cursor_idc_of(h) != 0) return 1;
    if (h <= SHARED_MODULE_BASE) return 0;
    off = h - SHARED_MODULE_BASE;
    if (off / SHARED_MODULE_STRIDE > SHARED_MODULE_REALMODS || off % 4u != 0) return 0;
    q = (off % SHARED_MODULE_STRIDE) / 4u;
    if (q >= SHARED_NAMED_FIRST && q < SHARED_NAMED_FIRST + SHARED_NAMED_COUNT) return 1;   /* decision 0125: a cursor of LoadCursorW(hInstance, L"name") */
    return q >= 1u && q <= SHARED_MODULE_IDS;
}

uint32_t ss_cursor_idc_of(uint64_t h)
{
    size_t i;
    for (i = 0; i < sizeof std_ids / sizeof std_ids[0]; i++) {
        if (h == std_handle(std_ids[i])) return std_ids[i];
    }
    return 0;
}

/* user32!LoadCursorW: HCURSOR f(HINSTANCE hInstance rcx, LPCWSTR lpCursorName rdx). Learn (LoadCursorW): with hInstance NULL,
 * lpCursorName is the IDC_ identifier of a predefined system cursor; the return value is the handle to the cursor, NULL on
 * failure; "The LoadCursor function loads the cursor resource only if it has not been loaded; otherwise, it retrieves the
 * handle to the existing resource" (one handle for every call). Learn (About Cursors): IDC_ARROW is MAKEINTRESOURCE(32512);
 * LoadCursor "always uses LR_SHARED internally regardless of the instance parameter", so the handle is shared and is not
 * passed to DestroyCursor by its owner. The sixteen identifiers of std_ids are answered. Another identifier (Learn: "the
 * handle to the cursor" is not given for it) fails with NULL and ERROR_RESOURCE_TYPE_NOT_FOUND (1813, the code Learn gives for a
 * resource type that the image does not have; a choice here, the page names no code for a missing standard cursor).
 * A non-NULL hInstance needs the resources of a module (the guest's other call sites do that, with a string name); a string
 * name is not answered: it stops. The whole 64 bits of rcx and rdx are compared (a value of rdx that has bits above the low 16
 * is a pointer to a name, not an identifier: Learn IS_INTRESOURCE). The last error is left alone for a found identifier. */
/* Decision 0125 (PROVISIONAL), wall 54: a non-NULL hInstance loads the cursor of the guest's own resources by name or ordinal (ss_res.c; a weak reference: a build without it keeps the stop below). */
extern int ss_cursor_load_named(const char *api, uint64_t inst, uint64_t name, uint64_t *handle) __attribute__((weak));

void ss_imp_LoadCursorW(void)
{
    static const char api[] = "LoadCursorW";
    uint64_t inst = R[1], name = R[2], h;

    if (inst != 0) {
        if (ss_cursor_load_named == NULL) ss_stop(api, "hInstance is not NULL: cursor resources of a module are not implemented (decision 0059)");
        (void)ss_cursor_load_named(api, inst, name, &h);
        R[0] = h;
        return;
    }
    if ((name >> 16) != 0) ss_stop(api, "lpCursorName is a pointer to a name, not an integer identifier: not answered (decision 0059)");
    h = ss_cursor_handle_of((uint32_t)name);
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
