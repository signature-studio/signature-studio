/* Decision 0210 (api2, PROVISIONAL, opt-in): shell32 answers (ss_api2.h): ShellExecuteA and ShellExecuteExW. The file drag-and-drop family (DragQueryFileW, DragQueryPoint, DragFinish) is NOT here: lift/out-crash1 (decision 0209,
 * ss_crash1_drag.c) provides it; harness/api2/api2_drag.c is the Wine-checked oracle for it. */
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_imports.h"
#include "ss_env.h"
#include "ss_api2.h"
#include "ss_realmod.h"
#include "ss_open_url.h"

#define ERR_NO_ASSOCIATION 1155u
#define ERR_INVALID_PARAMETER 87u
#define SE_ERR_NOASSOC 31u
#define SEE_MASK_NOCLOSEPROCESS 0x00000040u

/* ---- ShellExecute, the answer of the virtual machine: no association ----
 * S-ia2-shellexecute-noassoc (decision 0171, ss_wall_ia2.c, kept): no program is associated with a URL or a file type in the virtual machine's registry (decision 0129) and no process is ever started, so the call answers the failure the page defines for that case; it
 * is NOT "the browser opened". Learn (ShellExecuteA): the return value is "greater than 32 if successful, or an error value that is less than or equal to 32"; SE_ERR_NOASSOC 31 "There is no application associated with the given file name extension". Learn
 * (ShellExecuteExW): "Returns TRUE if successful; otherwise, FALSE. Call GetLastError for extended error information"; hInstApp "If the function succeeds, it sets this member to a value greater than 32. If the function fails, it is set to an SE_ERR_XXX error value that
 * indicates the cause of the failure"; ERROR_NO_ASSOCIATION 1155 (System Error Codes). A NULL lpFile is not a file to open: it takes the same failure (S-ia2-null-file, a choice: the page does not give the answer, and an object named by a class or an ID list is not modelled). A NULL or short SHELLEXECUTEINFOW (cbSize below 112) fails with ERROR_INVALID_PARAMETER (87) (S-ia2-cbsize, a choice). */
static void ascii_of(char *dst, size_t cap, uint64_t p)
{
    size_t i = 0;

    if (p) for (; i + 1 < cap; i++) {
        uint32_t c = (uint32_t)ss_ld(p + i, 1);

        if (c == 0) break;
        dst[i] = (char)(c >= 0x20 && c < 0x7F ? c : '?');
    }
    dst[i] = 0;
}

static void ascii_of_w(char *dst, size_t cap, uint64_t p)
{
    size_t i = 0;

    if (p) for (; i + 1 < cap; i++) {
        uint32_t c = (uint32_t)ss_ld(p + 2u * i, 2);

        if (c == 0) break;
        dst[i] = (char)(c >= 0x20 && c < 0x7F ? c : '?');
    }
    dst[i] = 0;
}

/* shell32!ShellExecuteA: HINSTANCE f(HWND hwnd rcx, LPCSTR lpOperation rdx, LPCSTR lpFile r8, LPCSTR lpParameters r9, LPCSTR lpDirectory [5], INT nShowCmd [6]). */
void ss_imp_ShellExecuteA(void)
{
    char op[40], file[300], par[200];

    if (R[8] != 0 && ss_shell_try_open_url_a("ShellExecuteA", R[2], R[8])) {
        R[0] = SS_OPEN_URL_HINST;
        return;
    }
    ascii_of(op, sizeof op, R[2]);
    ascii_of(file, sizeof file, R[8]);
    ascii_of(par, sizeof par, R[9]);
    fprintf(stderr, "fle: ShellExecuteA NOT CARRIED OUT (no association in the virtual machine; S-ia2-shellexecute-noassoc): verb \"%s\", file \"%s\", parameters \"%s\"; answered SE_ERR_NOASSOC (31)\n", op, file, par);
    R[0] = SE_ERR_NOASSOC;
}

/* shell32!ShellExecuteExW: BOOL f(SHELLEXECUTEINFOW *pExecInfo rcx). SHELLEXECUTEINFOW (shellapi.h, x64): cbSize @0, fMask @4, hwnd @8, lpVerb @16, lpFile @24, lpParameters @32, lpDirectory @40, nShow @48, hInstApp @56, ... (S-api2-5: the page lists the
 * members in this order; the offsets are the x64 layout of that order). */
void ss_imp_ShellExecuteExW(void)
{
    static const char api[] = "ShellExecuteExW";
    uint64_t p = R[1], file_w, started = 0;
    char op[40], file[300], par[200];

    if (p == 0 || ss_ld(p, 4) < 112u) {
        ss_set_last_error(ERR_INVALID_PARAMETER);
        R[0] = 0;
        return;
    }
    file_w = ss_ld(p + 24, 8);
    /* Issue #1499 (Phase B): the table's program is started as a thread of this engine (ss_realmod.c). hProcess is that thread when SEE_MASK_NOCLOSEPROCESS is set, else NULL (Learn). */
    if (file_w != 0 && SS_REALMOD_PRESENT() && ss_realmod_shell_program(api, ss_ld(p + 16, 8), file_w, ss_ld(p + 32, 8), &started)) {
        ss_st(p + 56, 8, 33);
        ss_st(p + 104, 8, (ss_ld(p + 4, 4) & SEE_MASK_NOCLOSEPROCESS) ? started : 0);
        R[0] = 1;
        return;
    }
    if (file_w != 0 && ss_shell_try_open_url_w(api, ss_ld(p + 16, 8), file_w)) {
        ss_st(p + 56, 8, SS_OPEN_URL_HINST);
        ss_st(p + 104, 8, 0);
        R[0] = 1;
        return;
    }
    ascii_of_w(op, sizeof op, ss_ld(p + 16, 8));
    ascii_of_w(file, sizeof file, ss_ld(p + 24, 8));
    ascii_of_w(par, sizeof par, ss_ld(p + 32, 8));
    fprintf(stderr, "fle: ShellExecuteExW NOT CARRIED OUT (no association in the virtual machine; S-ia2-shellexecute-noassoc): verb \"%s\", file \"%s\", parameters \"%s\"; hInstApp = SE_ERR_NOASSOC (31), ERROR_NO_ASSOCIATION (1155)\n", op, file, par);
    ss_st(p + 56, 8, SE_ERR_NOASSOC);
    ss_set_last_error(ERR_NO_ASSOCIATION);
    R[0] = 0;
}
