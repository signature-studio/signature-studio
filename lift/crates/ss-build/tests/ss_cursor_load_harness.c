/* Issue #3077 (kHs Filter): user32!LoadCursorW(NULL, IDC_*) and user32!LoadImageW(NULL, IDC_*, IMAGE_CURSOR, 32, 32, LR_SHARED) for the
 * standard identifiers (ss_cursor.c, ss_loadimage.c), run natively. ss_cursor_load.rs compiles this file with ss_cursor.c and
 * ss_loadimage.c. Without an argument, the eighteen identifiers are answered by both functions with one handle each, and an identifier
 * that is not one of them returns NULL with ERROR_RESOURCE_TYPE_NOT_FOUND (Issue #3388). With the arguments "cursor" or "image" and an
 * identifier, that call is made and its handle and last error are printed. */
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_cursor.h"
#include "ss_loadimage.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

uint64_t R[16];
static uint64_t frame[8];        /* the guest's stack at the call: frame[5] = [rsp+0x28] (cy), frame[6] = [rsp+0x30] (fuLoad) */

void ss_stop(const char *api, const char *why) { fprintf(stderr, "ss_stop %s %s\n", api, why); exit(2); }
static uint32_t last_error;
void ss_set_last_error(uint32_t code) { last_error = code; }
int ss_res_cursor_group_ok(const char *api, uint32_t id) { (void)api; (void)id; return 0; }
int ss_res_cursor_group_ok_at(const char *api, uint64_t base, uint32_t id) { (void)api; (void)base; (void)id; return 0; }

void ss_imp_LoadCursorW(void);
void ss_imp_LoadImageW(void);

static const uint32_t standard[] = {
    SS_CURSOR_IDC_ARROW, SS_CURSOR_IDC_IBEAM, SS_CURSOR_IDC_WAIT, SS_CURSOR_IDC_CROSS, SS_CURSOR_IDC_UPARROW,
    SS_CURSOR_IDC_SIZE, SS_CURSOR_IDC_ICON, SS_CURSOR_IDC_SIZENWSE, SS_CURSOR_IDC_SIZENESW, SS_CURSOR_IDC_SIZEWE,
    SS_CURSOR_IDC_SIZENS, SS_CURSOR_IDC_SIZEALL, SS_CURSOR_IDC_NO, SS_CURSOR_IDC_HAND, SS_CURSOR_IDC_APPSTARTING,
    SS_CURSOR_IDC_HELP, SS_CURSOR_IDC_PIN, SS_CURSOR_IDC_PERSON,
};

static uint64_t load_cursor(uint32_t idc)
{
    R[1] = 0;
    R[2] = idc;
    ss_imp_LoadCursorW();
    return R[0];
}

static uint64_t load_image(uint32_t idc)
{
    R[1] = 0;
    R[2] = idc;
    R[8] = SS_IMAGE_CURSOR;
    R[9] = SS_LI_SIZE;
    R[4] = (uint64_t)(uintptr_t)frame;
    frame[5] = SS_LI_SIZE;
    frame[6] = SS_LR_SHARED;
    ss_imp_LoadImageW();
    return R[0];
}

int main(int argc, char **argv)
{
    unsigned i;

    if (argc == 3) {
        uint32_t idc = (uint32_t)strtoul(argv[2], NULL, 10);
        uint64_t h;

        last_error = 0;
        h = strcmp(argv[1], "image") == 0 ? load_image(idc) : load_cursor(idc);
        printf("handle=%llu last_error=%u\n", (unsigned long long)h, (unsigned)last_error);
        return 0;
    }
    for (i = 0; i < sizeof standard / sizeof standard[0]; i++) {
        uint32_t idc = standard[i];
        uint64_t want = ss_cursor_image_handle_of(idc);

        CHECK(want != 0u);
        CHECK(load_cursor(idc) == want);
        CHECK(load_image(idc) == want);
        CHECK(ss_cursor_image_idc_of(want) == idc);
        CHECK(ss_cursor_idc_of(want) == idc);
    }
    CHECK(load_cursor(SS_CURSOR_IDC_HAND) == ss_cursor_image_handle_of(SS_CURSOR_IDC_HAND));
    CHECK(load_cursor(SS_CURSOR_IDC_ARROW) == ss_cursor_handle_of(SS_CURSOR_IDC_ARROW));
    /* Issue #3472: the cursors of real modules (stride SS_LI_REALMOD_STRIDE): index k = 1023, the last one the table holds, is shared with its last named slot;
     * k = 1024 is the first handle of SS_HOOK_HANDLE_BASE, which is not a cursor */
    CHECK(ss_cursor_is_shared_handle(SS_LI_MODULE_HANDLE_BASE + SS_LI_REALMOD_STRIDE * 1023 + 4 * 6) == 1);
    CHECK(ss_cursor_is_shared_handle(SS_LI_MODULE_HANDLE_BASE + SS_LI_REALMOD_STRIDE * 1023 + 4 * (SS_LI_NAMED_FIRST + SS_LI_NAMED_MAX - 1)) == 1);
    CHECK(ss_cursor_is_shared_handle(SS_LI_MODULE_HANDLE_BASE + SS_LI_REALMOD_STRIDE * 1024 + 4) == 0);
    last_error = 0;
    CHECK(load_cursor(32700) == 0 && last_error == 1813u);
    last_error = 0;
    CHECK(load_image(32700) == 0 && last_error == 1813u);
    printf("ok LoadCursorW and LoadImageW answer the eighteen standard cursors\n");
    return 0;
}
