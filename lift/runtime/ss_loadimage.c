/* The virtual LoadImageW (docs/decisions/0061-virtual-load-image.md; the pages read are listed there and in
 * docs/investigations/loadimage-caller.md). Stateless. Two image types are answered; every other argument stops the run through
 * ss_stop (ss_env.h). Nothing here reads the host: no cursor, no theme, no mouse setting, no display, no file, no clock. */
#include <stdint.h>
#include <stdio.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_imports.h"
#include "ss_modules.h"
#include "ss_cursor.h"
#include "ss_res.h"
#include "ss_realmod.h"
#include "ss_loadimage.h"

uint64_t ss_loadimage_module_handle_of(uint32_t id)
{
    if (id < SS_LI_MODULE_FIRST || id > SS_LI_MODULE_LAST) return 0;
    return SS_LI_MODULE_HANDLE_BASE + 4u * (uint64_t)(id - SS_LI_MODULE_FIRST + 1u);
}

uint32_t ss_loadimage_module_id_of(uint64_t h)
{
    uint32_t id;
    for (id = SS_LI_MODULE_FIRST; id <= SS_LI_MODULE_LAST; id++) {
        if (h == ss_loadimage_module_handle_of(id)) return id;
    }
    return 0;
}

/* user32!LoadImageW. Learn (LoadImageW): HANDLE LoadImageW(HINSTANCE hInst, LPCWSTR name, UINT type, int cx, int cy, UINT
 * fuLoad). type is IMAGE_BITMAP 0, IMAGE_ICON 1 or IMAGE_CURSOR 2. With hInst NULL, no LR_LOADFROMFILE and LR_SHARED, name is a
 * predefined image (IDC_ for cursors, IDI_ for icons); with hInst non-NULL and no LR_LOADFROMFILE, name is the image resource in that module.
 * LR_SHARED (0x8000): "Shares the image handle if the image is loaded multiple times"; "When loading a system icon or cursor,
 * you must use LR_SHARED or the function will fail to load the resource". Success returns the handle, failure NULL (GetLastError;
 * the page names no value). IS_INTRESOURCE(name) true: an integer identifier; otherwise a pointer to a string (Learn: Remarks).
 *
 * Answered: the guest's form only, (fuLoad exactly LR_SHARED) and
 *  (a) hInst NULL, type IMAGE_CURSOR, cx and cy 32, name one of the eighteen identifiers of ss_cursor.h (ss_cursor_image_handle_of): that
 *      cursor's handle, the same as LoadCursorW(NULL, IDC_ARROW) gives for IDC_ARROW (LoadCursorW "retrieves the handle to the existing
 *      resource", it "always uses LR_SHARED internally": one shared object per identifier; decision 0061);
 *  (b) hInst NULL, type IMAGE_ICON, cx and cy each 0 or 32, name one of the seven IDI_ identifiers (ss_cursor_icon_handle_of): that icon's
 *      handle (Issue #3388; the handle has no size, so 0 and 32 give the same one);
 *  (c) hInst the lifted DLL (SS_EXE_HANDLE), type IMAGE_CURSOR, cx and cy 32, name 32762..32767, each an RT_GROUP_CURSOR of the DLL (ss_res_cursor_group_ok
 *      checks it and its RT_CURSOR components): a handle of SS_LI_MODULE_HANDLE_BASE + 4 * (id - 32762 + 1). The cursor's image and hot spot are not read.
 * An identifier of (a) or (b) that is not one of those names returns NULL and sets ERROR_RESOURCE_TYPE_NOT_FOUND (1813, Issue #3388; the page
 * gives no failure value, so the code is a choice), and the run is not stopped.
 * Everything else stops: another type (IMAGE_BITMAP, other values), another size, another fuLoad (including LR_SHARED with another flag), a
 * string name, an icon with a hInst that is not NULL, a hInst that is neither NULL nor the DLL, an identifier of (c) outside that set, and
 * a DLL id that the DLL does not have (real Windows fails with NULL there, but the page gives no GetLastError value, so a
 * failure is not invented), except SS_LI_MODULE_MISSING: decision 0062 (PROVISIONAL) returns NULL there, the failure value
 * Learn names, and leaves the last error alone (the page gives no value for it). All 64 bits of rcx and rdx are compared; type, cx, cy and fuLoad are 32-bit values (UINT, int,
 * int, UINT), so only the low 32 bits of their registers count (x64 convention: the upper bits of a 32-bit argument are not
 * defined). The last error is left alone on success. */
void ss_imp_LoadImageW(void)
{
    static const char api[] = "LoadImageW";
    uint64_t inst = R[1], name = R[2], h;
    uint32_t type = (uint32_t)R[8], fu;
    int32_t cx = (int32_t)(uint32_t)R[9], cy;
    int rm = -1, ok;
    char why[200];

    cy = (int32_t)(uint32_t)ss_arg(5);
    fu = (uint32_t)ss_arg(6);

    if (type != SS_IMAGE_CURSOR && type != SS_IMAGE_ICON) {
        snprintf(why, sizeof why, "type %u is neither IMAGE_CURSOR (2) nor IMAGE_ICON (1): bitmaps are not answered (decision 0061)", (unsigned)type);
        ss_stop(api, why);
    }
    if (fu != SS_LR_SHARED) {
        snprintf(why, sizeof why, "fuLoad %#x is not exactly LR_SHARED: not answered (decision 0061)", (unsigned)fu);
        ss_stop(api, why);
    }
    if (type == SS_IMAGE_CURSOR && (cx != SS_LI_SIZE || cy != SS_LI_SIZE)) {
        snprintf(why, sizeof why, "size %dx%d is not 32x32: not answered (decision 0061)", (int)cx, (int)cy);
        ss_stop(api, why);
    }
    if (type == SS_IMAGE_ICON && ((cx != 0 && cx != SS_LI_SIZE) || (cy != 0 && cy != SS_LI_SIZE))) {
        snprintf(why, sizeof why, "icon size %dx%d is neither 0 (the default) nor 32: not answered (Issue #3388)", (int)cx, (int)cy);
        ss_stop(api, why);
    }
    if ((name >> 16) != 0) ss_stop(api, "name is a pointer to a string, not an integer identifier: not answered (decision 0061)");

    if (inst == 0) {
        h = type == SS_IMAGE_ICON ? ss_cursor_icon_handle_of((uint32_t)name) : ss_cursor_image_handle_of((uint32_t)name);
        if (h == 0) {
            ss_set_last_error(SS_ERROR_RESOURCE_TYPE_NOT_FOUND);
            R[0] = 0;
            return;
        }
        R[0] = h;
        return;
    }
    if (type == SS_IMAGE_ICON) ss_stop(api, "hInst is not NULL and the image is an icon: the icons of a module are not answered (Issue #3388)");
    if (inst != SS_EXE_HANDLE) {
        /* decision 0104: the base of a real module selects the resources of that module's image */
        if (SS_REALMOD_PRESENT()) rm = ss_realmod_find_handle(inst);
        if (rm < 0) ss_stop(api, "hInst is neither NULL nor the lifted DLL: not answered (decision 0061)");
    }

    ok = inst == SS_EXE_HANDLE ? ss_res_cursor_group_ok(api, (uint32_t)name) : ss_res_cursor_group_ok_at(api, inst, (uint32_t)name);
    if (!ok) {
        if (name == SS_LI_MODULE_MISSING) {
            R[0] = 0;
            return;
        }
        snprintf(why, sizeof why, "the lifted DLL has no cursor MAKEINTRESOURCE(%u) (RT_GROUP_CURSOR): real Windows fails with NULL, but Learn gives no GetLastError value for it, so it is not answered (decision 0061)", (unsigned)name);
        ss_stop(api, why);
    }
    h = ss_loadimage_module_handle_of((uint32_t)name);
    if (h == 0) {
        snprintf(why, sizeof why, "the DLL's cursor MAKEINTRESOURCE(%u) is not one the guest loads (32762..32767): not answered (decision 0061)", (unsigned)name);
        ss_stop(api, why);
    }
    if (rm >= 0) h += SS_LI_REALMOD_STRIDE * (uint64_t)(rm + 1);
    R[0] = h;
}

/* user32!LoadImageA: an integer resource (MAKEINTRESOURCE, the high word zero) is the same call as LoadImageW. A name string is not read here:
 * it fails with ERROR_CALL_NOT_IMPLEMENTED (120), as LoadCursorA does (ss_wall_flex.c). */
void ss_imp_LoadImageA(void)
{
    if ((R[2] >> 16) != 0) {
        ss_set_last_error(120u);
        R[0] = 0;
        return;
    }
    ss_imp_LoadImageW();
}
