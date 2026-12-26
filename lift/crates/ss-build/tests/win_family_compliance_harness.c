/* Issue #3388 and #3045: the Cursor / LoadImage family, the SystemParametersInfoW family and the window class family (ss_cursor.c,
 * ss_loadimage.c, ss_spi.c, ss_class.c), run natively. win_family_compliance.rs compiles this file with those four runtime files. The modes:
 * "cursor", "spi" and "class" run the checks of the family and print "ok ..."; "stop-bitmap" and "stop-icon-module" make a call that is not
 * answered, and "stop-class-hinst" a class call with a module that is not loaded, which must stop the run (exit status 2). */
#include <pthread.h>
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
#include "ss_modules.h"
#include "ss_class.h"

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
    /* Issue #3052: the last real module (position 1022 of ss_realmod_table, k = position + 1 = 1023 as in ss_cursor.c) has the shared handle
     * 0x7FDA0000 + 0x800 * 1023 + 4 (id 32762); k = 1024 (position 1023) would be the hook handles' region (SS_HOOK_HANDLE_BASE = 0x7FFA0000, ss_win.c),
     * so its handles are not shared cursors */
    CHECK(ss_cursor_is_shared_handle(0x7FF9F804u) == 1);
    CHECK(ss_cursor_is_shared_handle(0x7FFA0000u + 4u) == 0);
    CHECK(ss_cursor_is_shared_handle(0x7FFA0000u + 4u * 6u) == 0);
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

/* ss_class.c compares class names with the ASCII case folding of ss_env.c (the same definitions as the class suite of c_runtime_fixes.rs). */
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
    return an < bn ? -1 : an > bn ? 1 : 0;
}

/* R is one array for the whole process, so the threads of run_class take turns in the guest's register window through this lock; the
 * class table is still reached from each thread's own host thread id (the rule that stopped the second thread before #3045). */
static pthread_mutex_t r_lock = PTHREAD_MUTEX_INITIALIZER;
static uint64_t thread_atoms[4][8];

static void to_wide(uint16_t *out, const char *ascii)
{
    size_t i;

    for (i = 0; ascii[i]; i++) out[i] = (uint8_t)ascii[i];
    out[i] = 0;
}

/* RegisterClassW of a class with lpfnWndProc 0x401000, the lifted DLL (SS_EXE_HANDLE) and the name `name` (a UTF-16 string). Returns the atom. */
static uint64_t register_class_w(uint32_t style, const uint16_t *name)
{
    uint8_t wc[SS_CLASS_WNDCLASSW_SIZE];
    uint64_t proc = 0x401000u, hinst = SS_EXE_HANDLE, np = (uint64_t)(uintptr_t)name;

    memset(wc, 0, sizeof wc);
    memcpy(wc + 0, &style, 4);
    memcpy(wc + 8, &proc, 8);
    memcpy(wc + 24, &hinst, 8);
    memcpy(wc + 64, &np, 8);
    pthread_mutex_lock(&r_lock);
    R[1] = (uint64_t)(uintptr_t)wc;
    ss_imp_RegisterClassW();
    uint64_t atom = R[0];
    pthread_mutex_unlock(&r_lock);
    return atom;
}

/* GetClassInfoW(hinst, lpClassName, out): 1 and the 72 bytes, or 0 (no stop). */
static uint64_t get_class_info_w(uint64_t hinst, uint64_t name, uint8_t *out)
{
    uint64_t r;

    R[1] = hinst;
    R[2] = name;
    R[8] = (uint64_t)(uintptr_t)out;
    ss_imp_GetClassInfoW();
    r = R[0];
    return r;
}

static void *register_thread(void *arg)
{
    unsigned t = (unsigned)(uintptr_t)arg, k;

    for (k = 0; k < 8; k++) {
        char ascii[32];
        uint16_t name[32];

        snprintf(ascii, sizeof ascii, "Thread%uClass%u", t, k);
        to_wide(name, ascii);
        thread_atoms[t][k] = register_class_w(0x0003u, name);
    }
    return NULL;
}

static void run_class(void)
{
    pthread_t th[4];
    uint8_t info[SS_CLASS_WNDCLASSEXW_SIZE];
    uint16_t japanese[32], missing[32], atom2 = 0;
    uint64_t atom, wndproc = 0, count_before, count_after;
    uint32_t got_style = 0;
    unsigned t, k;

    count_before = ss_class_count();
    /* registrations from four guest threads (each with its own host thread id): every one answers an atom, the atoms are distinct */
    for (t = 0; t < 4; t++) CHECK(pthread_create(&th[t], NULL, register_thread, (void *)(uintptr_t)t) == 0);
    for (t = 0; t < 4; t++) CHECK(pthread_join(th[t], NULL) == 0);
    for (t = 0; t < 4; t++)
        for (k = 0; k < 8; k++) {
            unsigned u, v;

            CHECK(thread_atoms[t][k] >= SS_CLASS_ATOM_FIRST);
            for (u = 0; u < 4; u++)
                for (v = 0; v < 8; v++)
                    if (u != t || v != k) CHECK(thread_atoms[u][v] != thread_atoms[t][k]);
        }
    count_after = ss_class_count();
    CHECK(count_after == count_before + 32);

    /* a name with units above 0x7F (UTF-16 "テスト" + "Class"): registered, found by its name, and not found under another name */
    japanese[0] = 0x30C6; japanese[1] = 0x30B9; japanese[2] = 0x30C8;
    to_wide(japanese + 3, "Class");
    atom = register_class_w(0x0004u, japanese);
    CHECK(atom != 0);
    CHECK(get_class_info_w(SS_EXE_HANDLE, (uint64_t)(uintptr_t)japanese, info) == 1);
    memcpy(&got_style, info, 4);
    CHECK(got_style == 0x0004u);
    to_wide(missing, "Missing");
    CHECK(get_class_info_w(SS_EXE_HANDLE, (uint64_t)(uintptr_t)missing, info) == 0);

    /* lpClassName as an atom (GetClassInfoW and the lookup of CreateWindowExW): the class of that atom; an atom with no class gives 0 */
    CHECK(get_class_info_w(SS_EXE_HANDLE, thread_atoms[2][5], info) == 1);
    memcpy(&got_style, info, 4);
    CHECK(got_style == 0x0003u);
    CHECK(get_class_info_w(SS_EXE_HANDLE, 0xFFF0u, info) == 0);
    CHECK(ss_class_lookup("CreateWindowExW", thread_atoms[3][7], SS_EXE_HANDLE, &atom2, &wndproc) == 1);
    CHECK(atom2 == thread_atoms[3][7] && wndproc == 0x401000u);
    CHECK(ss_class_lookup("CreateWindowExW", 0xFFF0u, SS_EXE_HANDLE, &atom2, &wndproc) == 0);

    /* UnregisterClassW by atom: the class is not found afterwards (its atom is not reused) */
    R[1] = atom;
    R[2] = SS_EXE_HANDLE;
    ss_imp_UnregisterClassW();
    CHECK(R[0] == 1);
    CHECK(get_class_info_w(SS_EXE_HANDLE, atom, info) == 0);
    CHECK(get_class_info_w(SS_EXE_HANDLE, (uint64_t)(uintptr_t)japanese, info) == 0);
    printf("ok class: %u classes registered from four threads, atoms and UTF-16 names answered, unregistered atoms not found\n", 32u);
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
    if (argc == 2 && strcmp(argv[1], "class") == 0) {
        run_class();
        return 0;
    }
    if (argc == 2 && strcmp(argv[1], "stop-class-hinst") == 0) {
        uint16_t name[8];
        uint8_t info[SS_CLASS_WNDCLASSW_SIZE];

        to_wide(name, "Any");
        (void)get_class_info_w(0x1234000u, (uint64_t)(uintptr_t)name, info);
        printf("not stopped\n");
        return 1;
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
