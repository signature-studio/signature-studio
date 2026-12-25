/* user32!SystemParametersInfoW (docs/decisions/0058-virtual-spi.md; the page read is listed there and in
 * docs/investigations/spi-caller.md). Stateless. The uiActions listed below are answered. Every other uiAction, and every argument form
 * that the page does not define (a NULL pvParam, a size that does not match, uiParam or fWinIni not zero for a get action), fails with
 * FALSE and ERROR_INVALID_PARAMETER (Issue #3388: no stop). Nothing here reads the host: no settings, no registry, no mouse, no theme, no
 * font, no window, no clock, no file. Nothing is written either: no parameter is set and no user profile is touched. */
#include <stdint.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_imports.h"
#include "ss_spi.h"
#include "ss_monitor.h"

/* The Win32 error of an argument form that fails (System Error Codes: ERROR_INVALID_PARAMETER, 87). The page of SystemParametersInfoW names
 * no value for these forms, so the code is a choice. */
#define SS_SPI_ERROR_INVALID_PARAMETER 87u

/* iMinAnimate of SPI_GETANIMATION / SPI_SETANIMATION (decision 0242): the value of this process, starting at the desktop default. */
static uint32_t min_animate = SS_SPI_MINANIMATE;

/* The provisional system font of decision 0066 as the 92 bytes of a LOGFONTW (little-endian fields, lfFaceName as UTF-16). */
static void build_font(uint8_t *lf)
{
    static const char face[] = SS_SPI_FONT_FACE;
    uint32_t h = (uint32_t)(int32_t)SS_SPI_FONT_HEIGHT, w = SS_SPI_FONT_WEIGHT;
    unsigned i;

    for (i = 0; i < SS_SPI_LOGFONTW_SIZE; i++) lf[i] = 0;
    for (i = 0; i < 4; i++) {
        lf[i] = (uint8_t)(h >> (8 * i));       /* lfHeight */
        lf[16 + i] = (uint8_t)(w >> (8 * i));  /* lfWeight; lfWidth, lfEscapement, lfOrientation stay 0 */
    }
    lf[20] = 0; lf[21] = 0; lf[22] = 0;        /* lfItalic, lfUnderline, lfStrikeOut */
    lf[23] = SS_SPI_FONT_CHARSET;
    lf[24] = SS_SPI_FONT_OUTPRECISION;
    lf[25] = SS_SPI_FONT_CLIPPRECISION;
    lf[26] = SS_SPI_FONT_QUALITY;
    lf[27] = SS_SPI_FONT_PITCHANDFAMILY;
    for (i = 0; face[i]; i++) lf[28 + 2 * i] = (uint8_t)face[i];   /* ASCII only: the high byte of each unit stays 0 */
}

/* Writes n bytes (a multiple of 4) at the guest address a. */
static void put_bytes(uint64_t a, const uint8_t *b, unsigned n)
{
    unsigned i;

    for (i = 0; i < n; i += 4)
        ss_st(a + i, 4, (uint64_t)b[i] | (uint64_t)b[i + 1] << 8 | (uint64_t)b[i + 2] << 16 | (uint64_t)b[i + 3] << 24);
}

/* The result of a form that the page does not define: FALSE and ERROR_INVALID_PARAMETER. Nothing is written. */
static void fail_invalid(void)
{
    ss_set_last_error(SS_SPI_ERROR_INVALID_PARAMETER);
    R[0] = 0;
}

/* The argument form of a get action that takes a buffer and no uiParam and no fWinIni (the page: "If not otherwise indicated, you must specify
 * zero"; fWinIni is for a set action only): pvParam is not NULL, uiParam 0 and fWinIni 0. */
static int plain_get_form(uint64_t p, uint32_t ui, uint32_t ini)
{
    return p != 0 && ui == 0 && ini == 0;
}

/* user32!SystemParametersInfoW: BOOL f(UINT uiAction ecx, UINT uiParam edx, PVOID pvParam r8, UINT fWinIni r9d). Learn: the
 * return value is nonzero on success; on failure 0 and GetLastError gives the extended error information. The page does not say
 * which argument forms fail, so a form it does not define fails with ERROR_INVALID_PARAMETER.
 * Answered:
 *  - SPI_GETWHEELSCROLLLINES (0x68): "The pvParam parameter must point to a UINT variable that receives the number of lines.
 *    The default value is 3." uiParam is not used ("If not otherwise indicated, you must specify zero"); fWinIni is only for a
 *    set action. Writes the 4 bytes at pvParam and returns 1. The last error is left alone.
 *  - SPI_GETICONTITLELOGFONT (0x1f), decision 0066 (PROVISIONAL values): "The uiParam parameter specifies the size of a LOGFONT
 *    structure, and the pvParam parameter must point to the LOGFONT structure to fill in." The guest passes 0x5c and a LOGFONTW;
 *    uiParam other than 0x5c, a NULL pvParam and a fWinIni other than 0 are forms the page does not define: they fail. Writes the 92
 *    bytes of the provisional system font and returns 1. The last error is left alone.
 *  - SPI_GETNONCLIENTMETRICS (0x29), decision 0066: "pvParam must point to a NONCLIENTMETRICS structure ... Set the cbSize
 *    member of this structure and the uiParam parameter to sizeof(NONCLIENTMETRICS)". cbSize must be 0x1f8 or 0x1f4 (the structure with and
 *    without iPaddedBorderWidth); uiParam is cbSize (the page's rule) or 0 (the guest's form at 0x840045, 0x866493 and 0x991d3d;
 *    the page does not say 0 fails); another uiParam fails. Writes the four fonts the guest reads (caption, menu, status, message),
 *    iBorderWidth = 1 and, for cbSize 0x1f8 only, iPaddedBorderWidth = 4 (both the page's defaults). Every other field is
 *    undecided (the guest reads none of them as far as the static reading goes) and is written as 0 so that no stack garbage
 *    is read; cbSize and the bytes after the structure are not touched.
 * Only the low DWORD of rcx, rdx and r9 is an argument (UINT). */
void ss_imp_SystemParametersInfoW(void)
{
    uint32_t action = (uint32_t)R[1];
    uint32_t ui = (uint32_t)R[2];
    uint32_t ini = (uint32_t)R[9];
    unsigned i;

    if (action == SS_SPI_GETWHEELSCROLLLINES) {
        if (!plain_get_form(R[8], ui, ini)) { fail_invalid(); return; }
        ss_st(R[8], 4, SS_SPI_WHEELSCROLLLINES);
        R[0] = 1;
        return;
    }
    if (action == SS_SPI_GETWORKAREA) {
        /* Decision 0098 (PROVISIONAL; the condition is the one decision 0065 wrote down): the RECT is the work area of the primary monitor,
         * the same four numbers as rcWork of GetMonitorInfoW (ss_monitor.h), which has no taskbar. */
        if (!plain_get_form(R[8], ui, ini)) { fail_invalid(); return; }
        ss_st(R[8], 4, (uint32_t)SS_MONITOR_WORK_LEFT);
        ss_st(R[8] + 4, 4, (uint32_t)SS_MONITOR_WORK_TOP);
        ss_st(R[8] + 8, 4, (uint32_t)SS_MONITOR_WORK_RIGHT);
        ss_st(R[8] + 12, 4, (uint32_t)SS_MONITOR_WORK_BOTTOM);
        R[0] = 1;
        return;
    }
    if (action == SS_SPI_GETFONTSMOOTHINGCONTRAST) {
        /* Decision 0102 W13 (provisional): "Retrieves a contrast value that is used in ClearType smoothing. The pvParam parameter must
         * point to a UINT that receives the information. Valid contrast values are from 1000 to 2200. The default value is 1400." The
         * default is written (nothing in this environment sets another); the value of a real machine is not known. uiParam and fWinIni
         * are not defined for a get action, as for the wheel lines. */
        if (!plain_get_form(R[8], ui, ini)) { fail_invalid(); return; }
        ss_st(R[8], 4, SS_SPI_FONTSMOOTHINGCONTRAST);
        R[0] = 1;
        return;
    }
    if (action == SS_SPI_GETCURSORSHADOW) {
        /* Decision 0106 (PROVISIONAL value, none on the page): a BOOL at pvParam (4 bytes). FALSE (see ss_spi.h). The same argument rules as the
         * contrast: uiParam and fWinIni are not defined for a get action. */
        if (!plain_get_form(R[8], ui, ini)) { fail_invalid(); return; }
        ss_st(R[8], 4, SS_SPI_CURSORSHADOW);
        R[0] = 1;
        return;
    }
    if (action == SS_SPI_GETFONTSMOOTHINGTYPE) {
        /* Decision 0103 (PROVISIONAL value): "Retrieves the type of font smoothing. The pvParam parameter must point to a UINT that
         * receives the information. The possible values are FE_FONTSMOOTHINGSTANDARD and FE_FONTSMOOTHINGCLEARTYPE." The GET entry names
         * no default (decision 0102 left this action a stop for that reason); the SET entry (0x200B) says "The default is
         * FE_FONTSMOOTHINGSTANDARD", which is the value answered (see ss_spi.h). The same argument rules as the contrast. */
        if (!plain_get_form(R[8], ui, ini)) { fail_invalid(); return; }
        ss_st(R[8], 4, SS_SPI_FONTSMOOTHING_STANDARD);
        R[0] = 1;
        return;
    }
    if (action == SS_SPI_GETFONTSMOOTHINGORIENTATION) {
        /* Decision 0103 (PROVISIONAL value, none on the page): "Retrieves the font smoothing orientation. The pvParam parameter must point
         * to a UINT that receives the information. The possible values are FE_FONTSMOOTHINGORIENTATIONBGR and
         * FE_FONTSMOOTHINGORIENTATIONRGB." Neither is named the default; RGB (1) is answered (see ss_spi.h). The same argument rules. */
        if (!plain_get_form(R[8], ui, ini)) { fail_invalid(); return; }
        ss_st(R[8], 4, SS_SPI_FONTSMOOTHINGORIENTATION_RGB);
        R[0] = 1;
        return;
    }
    if (action == SS_SPI_GETANIMATION) {
        /* Decision 0126 wall 92 (PROVISIONAL, S-spi-animation, a CHOICE WITHOUT A SOURCE): Learn SPI_GETANIMATION: "Retrieves the animation effects associated with user actions. The pvParam parameter must point to an
         * ANIMATIONINFO structure that receives the information. Set the cbSize member of this structure and the uiParam parameter to sizeof(ANIMATIONINFO)"; ANIMATIONINFO { UINT cbSize; int iMinAnimate }: "If this
         * member is nonzero, minimize and restore animation is enabled; otherwise it is disabled". The pages give no default. 0 is answered: the virtual machine has no minimize / restore animation (nothing in the
         * model animates a window; withdrawn when a measurement of a real configuration is available). uiParam and cbSize other than 8, a NULL pvParam and fWinIni not 0 fail (the page does not define them). */
        if (R[8] == 0 || ui != SS_SPI_ANIMATIONINFO_SIZE || ini != 0) { fail_invalid(); return; }
        if ((uint32_t)ss_ld(R[8], 4) != SS_SPI_ANIMATIONINFO_SIZE) { fail_invalid(); return; }
        ss_st(R[8] + 4, 4, min_animate);
        R[0] = 1;
        return;
    }
    if (action == SS_SPI_SETANIMATION) {
        /* Decision 0242 (pick1): Learn SPI_SETANIMATION: "Sets the animation effects associated with user actions. The pvParam parameter must point to an ANIMATIONINFO structure that contains the new
         * parameters. Set the cbSize member of this structure and the uiParam parameter to sizeof(ANIMATIONINFO), and set the iMinAnimate member to specify whether minimize/restore animation is enabled";
         * the return value is nonzero on success. The new iMinAnimate is kept for SPI_GETANIMATION (this process only: fWinIni's SPIF_UPDATEINIFILE / SPIF_SENDCHANGE write no user profile and send no
         * broadcast, as everywhere in this file). The same argument rules as the get action. */
        if (R[8] == 0 || ui != SS_SPI_ANIMATIONINFO_SIZE) { fail_invalid(); return; }
        if ((uint32_t)ss_ld(R[8], 4) != SS_SPI_ANIMATIONINFO_SIZE) { fail_invalid(); return; }
        min_animate = (uint32_t)ss_ld(R[8] + 4, 4) != 0;
        R[0] = 1;
        return;
    }
    if (action == SS_SPI_GETICONTITLELOGFONT) {
        uint8_t lf[SS_SPI_LOGFONTW_SIZE];

        if (R[8] == 0 || ui != SS_SPI_LOGFONTW_SIZE || ini != 0) { fail_invalid(); return; }
        build_font(lf);
        put_bytes(R[8], lf, SS_SPI_LOGFONTW_SIZE);
        R[0] = 1;
        return;
    }
    if (action == SS_SPI_GETNONCLIENTMETRICS) {
        uint8_t lf[SS_SPI_LOGFONTW_SIZE], zero[SS_SPI_LOGFONTW_SIZE];
        uint64_t p = R[8];
        uint32_t cb;
        static const uint32_t fonts[4] = { SS_SPI_NCM_CAPTIONFONT, SS_SPI_NCM_MENUFONT, SS_SPI_NCM_STATUSFONT, SS_SPI_NCM_MESSAGEFONT };

        if (p == 0 || ini != 0) { fail_invalid(); return; }
        cb = (uint32_t)ss_ld(p, 4);
        if (cb != SS_SPI_NCM_SIZE && cb != SS_SPI_NCM_SIZE_NO_PADDED) { fail_invalid(); return; }
        if (ui != 0 && ui != cb) { fail_invalid(); return; }
        build_font(lf);
        for (i = 0; i < SS_SPI_LOGFONTW_SIZE; i++) zero[i] = 0;
        ss_st(p + SS_SPI_NCM_BORDERWIDTH, 4, SS_SPI_BORDERWIDTH);
        for (i = 8; i < SS_SPI_NCM_CAPTIONFONT; i += 4) ss_st(p + i, 4, 0);         /* iScrollWidth .. iCaptionHeight: undecided */
        put_bytes(p + SS_SPI_NCM_SMCAPTIONFONT - 8, zero, 8);                        /* iSmCaptionWidth, iSmCaptionHeight: undecided */
        put_bytes(p + SS_SPI_NCM_SMCAPTIONFONT, zero, SS_SPI_LOGFONTW_SIZE);        /* lfSmCaptionFont: undecided */
        put_bytes(p + SS_SPI_NCM_MENUFONT - 8, zero, 8);                             /* iMenuWidth, iMenuHeight: undecided */
        for (i = 0; i < 4; i++) put_bytes(p + fonts[i], lf, SS_SPI_LOGFONTW_SIZE);
        if (cb == SS_SPI_NCM_SIZE) ss_st(p + SS_SPI_NCM_PADDEDBORDER, 4, SS_SPI_PADDEDBORDERWIDTH);
        R[0] = 1;
        return;
    }
    /* Every other uiAction: not answered (the guest's call sites do not use it, or the page's value is not decided: decision 0058). */
    fail_invalid();
}
