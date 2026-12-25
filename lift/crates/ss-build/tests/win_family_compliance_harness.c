/* Issue #3388: the Cursor / LoadImage family and the SystemParametersInfoW family (ss_cursor.c, ss_loadimage.c, ss_spi.c), run natively.
 * win_family_compliance.rs compiles this file with those three runtime files. The modes: "cursor" and "spi" run the checks of the family and
 * print "ok ..."; "stop-bitmap" and "stop-icon-module" make a call that is not answered, which must stop the run (exit status 2). */
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_cursor.h"
#include "ss_loadimage.h"
#include "ss_spi.h"
#include "ss_monitor.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

#define ERROR_INVALID_PARAMETER 87u
#define ERROR_RESOURCE_TYPE_NOT_FOUND 1813u
#define ERROR_CALL_NOT_IMPLEMENTED 120u

uint64_t R[16];
static uint64_t frame[8];        /* the guest's stack at the call: frame[5] = [rsp+0x28] (cy), frame[6] = [rsp+0x30] (fuLoad) */
static uint32_t last_error;

void ss_stop(const char *api, const char *why) { fprintf(stderr, "ss_stop %s %s\n", api, why); exit(2); }
void ss_set_last_error(uint32_t code) { last_error = code; }
int ss_res_cursor_group_ok(const char *api, uint32_t id) { (void)api; (void)id; return 0; }
int ss_res_cursor_group_ok_at(const char *api, uint64_t base, uint32_t id) { (void)api; (void)base; (void)id; return 0; }

void ss_imp_LoadCursorW(void);
void ss_imp_LoadImageW(void);
void ss_imp_LoadImageA(void);
void ss_imp_SystemParametersInfoW(void);

static const uint32_t cursors[] = {
    SS_CURSOR_IDC_ARROW, SS_CURSOR_IDC_IBEAM, SS_CURSOR_IDC_WAIT, SS_CURSOR_IDC_CROSS, SS_CURSOR_IDC_UPARROW,
    SS_CURSOR_IDC_SIZE, SS_CURSOR_IDC_ICON, SS_CURSOR_IDC_SIZENWSE, SS_CURSOR_IDC_SIZENESW, SS_CURSOR_IDC_SIZEWE,
    SS_CURSOR_IDC_SIZENS, SS_CURSOR_IDC_SIZEALL, SS_CURSOR_IDC_NO, SS_CURSOR_IDC_HAND, SS_CURSOR_IDC_APPSTARTING,
    SS_CURSOR_IDC_HELP, SS_CURSOR_IDC_PIN, SS_CURSOR_IDC_PERSON,
};

static const uint32_t icons[] = {
    SS_ICON_IDI_APPLICATION, SS_ICON_IDI_HAND, SS_ICON_IDI_QUESTION, SS_ICON_IDI_EXCLAMATION, SS_ICON_IDI_ASTERISK,
    SS_ICON_IDI_WINLOGO, SS_ICON_IDI_SHIELD,
};

static uint64_t load_cursor(uint32_t idc)
{
    last_error = 0;
    R[1] = 0;
    R[2] = idc;
    ss_imp_LoadCursorW();
    return R[0];
}

static uint64_t load_image(uint64_t name, uint64_t type, uint32_t cx, uint32_t cy, uint32_t fu, int ansi)
{
    last_error = 0;
    R[1] = 0;
    R[2] = name;
    R[8] = type;
    R[9] = cx;
    R[4] = (uint64_t)(uintptr_t)frame;
    frame[5] = cy;
    frame[6] = fu;
    if (ansi) ss_imp_LoadImageA();
    else ss_imp_LoadImageW();
    return R[0];
}

static uint64_t load_cursor_image(uint32_t idc)
{
    return load_image(idc, SS_IMAGE_CURSOR, SS_LI_SIZE, SS_LI_SIZE, SS_LR_SHARED, 0);
}

static uint64_t load_icon_image(uint32_t idi, uint32_t size)
{
    return load_image(idi, SS_IMAGE_ICON, size, size, SS_LR_SHARED, 0);
}

static void spi(uint32_t action, uint64_t ui, uint64_t p, uint32_t ini)
{
    last_error = 0;
    R[1] = action;
    R[2] = ui;
    R[8] = p;
    R[9] = ini;
    ss_imp_SystemParametersInfoW();
}

static uint32_t rd32(const uint8_t *b, unsigned off)
{
    return (uint32_t)b[off] | (uint32_t)b[off + 1] << 8 | (uint32_t)b[off + 2] << 16 | (uint32_t)b[off + 3] << 24;
}

static void run_cursor(void)
{
    unsigned i, j;
    uint64_t want, got;

    for (i = 0; i < sizeof cursors / sizeof cursors[0]; i++) {
        uint32_t idc = cursors[i];

        want = ss_cursor_image_handle_of(idc);
        CHECK(want != 0);
        CHECK(load_cursor(idc) == want && last_error == 0);
        CHECK(load_cursor_image(idc) == want && last_error == 0);
        CHECK(ss_cursor_image_idc_of(want) == idc);
        CHECK(ss_cursor_is_shared_handle(want) == 1);
    }
    for (i = 0; i < sizeof icons / sizeof icons[0]; i++) {
        uint32_t idi = icons[i];

        want = ss_cursor_icon_handle_of(idi);
        CHECK(want != 0);
        for (j = 0; j < sizeof cursors / sizeof cursors[0]; j++) CHECK(ss_cursor_image_handle_of(cursors[j]) != want);
        CHECK(load_icon_image(idi, 0) == want && last_error == 0);
        CHECK(load_icon_image(idi, SS_LI_SIZE) == want && last_error == 0);
        CHECK(ss_cursor_icon_idi_of(want) == idi);
        CHECK(ss_cursor_is_shared_handle(want) == 1);
    }
    /* the A form: an integer resource is the W call; a string name fails with ERROR_CALL_NOT_IMPLEMENTED (no read of the string) */
    CHECK(load_image(SS_CURSOR_IDC_HAND, SS_IMAGE_CURSOR, SS_LI_SIZE, SS_LI_SIZE, SS_LR_SHARED, 1) == ss_cursor_image_handle_of(SS_CURSOR_IDC_HAND));
    CHECK(last_error == 0);
    {
        static const char name[] = "ILTools";
        CHECK(load_image((uint64_t)(uintptr_t)name, SS_IMAGE_CURSOR, SS_LI_SIZE, SS_LI_SIZE, SS_LR_SHARED, 1) == 0);
        CHECK(last_error == ERROR_CALL_NOT_IMPLEMENTED);
    }
    /* identifiers that are not standard: NULL and ERROR_RESOURCE_TYPE_NOT_FOUND, through LoadCursorW and LoadImageW, no stop.
     * IDC_PEN (32631) is in Wine's header only and is not answered; 32700 and 32519 are not identifiers at all. */
    want = 0;
    CHECK(load_cursor(32631) == want && last_error == ERROR_RESOURCE_TYPE_NOT_FOUND);
    CHECK(load_cursor(32700) == want && last_error == ERROR_RESOURCE_TYPE_NOT_FOUND);
    CHECK(load_cursor_image(32631) == want && last_error == ERROR_RESOURCE_TYPE_NOT_FOUND);
    CHECK(load_icon_image(32519, 0) == want && last_error == ERROR_RESOURCE_TYPE_NOT_FOUND);
    CHECK(load_icon_image(32519, SS_LI_SIZE) == want && last_error == ERROR_RESOURCE_TYPE_NOT_FOUND);
    /* the cursor and icon handles of the table are distinct from the standard cursors (one object type, two regions) */
    got = ss_cursor_icon_handle_of(SS_ICON_IDI_APPLICATION);
    CHECK(ss_cursor_icon_idi_of(ss_cursor_handle_of(SS_CURSOR_IDC_ARROW)) == 0);
    CHECK(got != ss_cursor_handle_of(SS_CURSOR_IDC_ARROW));
    printf("ok cursor: %u cursors and %u icons answered, undefined identifiers return NULL\n",
           (unsigned)(sizeof cursors / sizeof cursors[0]), (unsigned)(sizeof icons / sizeof icons[0]));
}

static void run_spi(void)
{
    uint8_t buf[0x200];
    uint8_t lf[SS_SPI_LOGFONTW_SIZE];
    uint8_t ncm[SS_SPI_NCM_SIZE];
    uint32_t anim[2];
    unsigned i;
    static const char face[] = SS_SPI_FONT_FACE;

    /* SPI_GETWHEELSCROLLLINES: the value; a NULL buffer, a uiParam or fWinIni that is not zero: FALSE and ERROR_INVALID_PARAMETER */
    memset(buf, 0xAB, sizeof buf);
    spi(SS_SPI_GETWHEELSCROLLLINES, 0, (uint64_t)(uintptr_t)buf, 0);
    CHECK(R[0] == 1 && last_error == 0 && rd32(buf, 0) == SS_SPI_WHEELSCROLLLINES);
    spi(SS_SPI_GETWHEELSCROLLLINES, 0, 0, 0);
    CHECK(R[0] == 0 && last_error == ERROR_INVALID_PARAMETER);
    spi(SS_SPI_GETWHEELSCROLLLINES, 1, (uint64_t)(uintptr_t)buf, 0);
    CHECK(R[0] == 0 && last_error == ERROR_INVALID_PARAMETER);

    /* SPI_GETWORKAREA: the four numbers of the monitor's work area */
    spi(SS_SPI_GETWORKAREA, 0, (uint64_t)(uintptr_t)buf, 0);
    CHECK(R[0] == 1 && last_error == 0);
    CHECK((int32_t)rd32(buf, 0) == SS_MONITOR_WORK_LEFT && (int32_t)rd32(buf, 4) == SS_MONITOR_WORK_TOP);
    CHECK((int32_t)rd32(buf, 8) == SS_MONITOR_WORK_RIGHT && (int32_t)rd32(buf, 12) == SS_MONITOR_WORK_BOTTOM);

    /* SPI_GETICONTITLELOGFONT: uiParam is sizeof(LOGFONTW) = 0x5c; the face is Segoe UI in UTF-16 */
    spi(SS_SPI_GETICONTITLELOGFONT, SS_SPI_LOGFONTW_SIZE, (uint64_t)(uintptr_t)lf, 0);
    CHECK(R[0] == 1 && last_error == 0);
    CHECK((int32_t)rd32(lf, 0) == SS_SPI_FONT_HEIGHT);
    for (i = 0; face[i]; i++) CHECK(lf[28 + 2 * i] == (uint8_t)face[i] && lf[29 + 2 * i] == 0);
    CHECK(lf[28 + 2 * strlen(face)] == 0 && lf[29 + 2 * strlen(face)] == 0);
    spi(SS_SPI_GETICONTITLELOGFONT, SS_SPI_LOGFONTW_SIZE - 1, (uint64_t)(uintptr_t)lf, 0);
    CHECK(R[0] == 0 && last_error == ERROR_INVALID_PARAMETER);
    spi(SS_SPI_GETICONTITLELOGFONT, SS_SPI_LOGFONTW_SIZE, 0, 0);
    CHECK(R[0] == 0 && last_error == ERROR_INVALID_PARAMETER);

    /* SPI_GETNONCLIENTMETRICS: cbSize 0x1f8 (the padded border width is written), the guest's uiParam 0, and the fonts */
    memset(ncm, 0, sizeof ncm);
    ncm[0] = SS_SPI_NCM_SIZE & 0xFF;
    ncm[1] = (SS_SPI_NCM_SIZE >> 8) & 0xFF;
    spi(SS_SPI_GETNONCLIENTMETRICS, 0, (uint64_t)(uintptr_t)ncm, 0);
    CHECK(R[0] == 1 && last_error == 0);
    CHECK(rd32(ncm, SS_SPI_NCM_BORDERWIDTH) == SS_SPI_BORDERWIDTH);
    CHECK(rd32(ncm, SS_SPI_NCM_PADDEDBORDER) == SS_SPI_PADDEDBORDERWIDTH);
    CHECK(ncm[SS_SPI_NCM_CAPTIONFONT + 28] == 'S' && ncm[SS_SPI_NCM_MESSAGEFONT + 28] == 'S');
    CHECK(rd32(ncm, 0) == SS_SPI_NCM_SIZE);
    {
        uint32_t bad = SS_SPI_NCM_SIZE - 8;
        memcpy(ncm, &bad, 4);
        spi(SS_SPI_GETNONCLIENTMETRICS, 0, (uint64_t)(uintptr_t)ncm, 0);
        CHECK(R[0] == 0 && last_error == ERROR_INVALID_PARAMETER);
    }

    /* SPI_GETANIMATION and SPI_SETANIMATION: the value is kept for this process; a size that does not match fails */
    anim[0] = SS_SPI_ANIMATIONINFO_SIZE;
    anim[1] = 0;
    spi(SS_SPI_GETANIMATION, SS_SPI_ANIMATIONINFO_SIZE, (uint64_t)(uintptr_t)anim, 0);
    CHECK(R[0] == 1 && last_error == 0 && anim[1] == SS_SPI_MINANIMATE);
    anim[1] = 0;
    spi(SS_SPI_SETANIMATION, SS_SPI_ANIMATIONINFO_SIZE, (uint64_t)(uintptr_t)anim, 0);
    CHECK(R[0] == 1 && last_error == 0);
    anim[0] = SS_SPI_ANIMATIONINFO_SIZE;
    anim[1] = 9;
    spi(SS_SPI_GETANIMATION, SS_SPI_ANIMATIONINFO_SIZE, (uint64_t)(uintptr_t)anim, 0);
    CHECK(R[0] == 1 && anim[1] == 0);
    anim[0] = 4;
    spi(SS_SPI_GETANIMATION, SS_SPI_ANIMATIONINFO_SIZE, (uint64_t)(uintptr_t)anim, 0);
    CHECK(R[0] == 0 && last_error == ERROR_INVALID_PARAMETER);
    spi(SS_SPI_SETANIMATION, 4, (uint64_t)(uintptr_t)anim, 0);
    CHECK(R[0] == 0 && last_error == ERROR_INVALID_PARAMETER);

    /* an action that is not answered, and a set action whose value is not decided: FALSE and ERROR_INVALID_PARAMETER, nothing written */
    memset(buf, 0xCD, sizeof buf);
    spi(0x0026, 0, (uint64_t)(uintptr_t)buf, 0);
    CHECK(R[0] == 0 && last_error == ERROR_INVALID_PARAMETER);
    spi(0x004B, 0, (uint64_t)(uintptr_t)buf, 0);   /* SPI_SETFONTSMOOTHING: a set action, not answered (decision 0058) */
    CHECK(R[0] == 0 && last_error == ERROR_INVALID_PARAMETER);
    spi(0x7777, 0, (uint64_t)(uintptr_t)buf, 0);
    CHECK(R[0] == 0 && last_error == ERROR_INVALID_PARAMETER);
    for (i = 0; i < 16; i++) CHECK(buf[i] == 0xCD);
    printf("ok spi: answered queries return values, undefined actions and forms fail with ERROR_INVALID_PARAMETER\n");
}

int main(int argc, char **argv)
{
    if (argc == 2 && strcmp(argv[1], "cursor") == 0) {
        run_cursor();
        return 0;
    }
    if (argc == 2 && strcmp(argv[1], "spi") == 0) {
        run_spi();
        return 0;
    }
    if (argc == 2 && strcmp(argv[1], "stop-bitmap") == 0) {
        (void)load_image(SS_CURSOR_IDC_ARROW, 0, SS_LI_SIZE, SS_LI_SIZE, SS_LR_SHARED, 0);
        printf("not stopped\n");
        return 1;
    }
    if (argc == 2 && strcmp(argv[1], "stop-icon-module") == 0) {
        last_error = 0;
        R[1] = 0x400000u + 0x1000u;
        R[2] = SS_ICON_IDI_HAND;
        R[8] = SS_IMAGE_ICON;
        R[9] = SS_LI_SIZE;
        R[4] = (uint64_t)(uintptr_t)frame;
        frame[5] = SS_LI_SIZE;
        frame[6] = SS_LR_SHARED;
        ss_imp_LoadImageW();
        printf("not stopped\n");
        return 1;
    }
    fprintf(stderr, "usage: %s cursor|spi|stop-bitmap|stop-icon-module\n", argv[0]);
    return 3;
}
