/* user32!SystemParametersInfoW (docs/decisions/0058-virtual-spi.md; the page read is listed there and in
 * docs/investigations/spi-caller.md). Stateless. The uiActions that this environment has a value for are answered; every
 * other uiAction, a NULL pvParam where the page needs one, and a cbSize or uiParam that does not match the structure fail with
 * FALSE and ERROR_INVALID_PARAMETER (Learn: "an invalid parameter value" is a reason of failure; the page gives no other code
 * for these forms, so it is the code of the rule the runtime applies). Nothing here reads the host: no settings, no registry,
 * no mouse, no theme, no font, no window, no clock, no file. Only the process-local values of SPI_SETANIMATION and
 * SPI_SETFONTSMOOTHING are kept; no user profile is touched and nothing is broadcast. */
#include <stdint.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_imports.h"
#include "ss_spi.h"
#include "ss_monitor.h"

/* Learn, System Error Codes: ERROR_INVALID_PARAMETER is 87 (OFFICIAL). */
#define SS_SPI_ERROR_INVALID_PARAMETER 87u

/* iMinAnimate of SPI_GETANIMATION / SPI_SETANIMATION (decision 0242): the value of this process, starting at the desktop default. */
static uint32_t min_animate = SS_SPI_MINANIMATE;

/* The font smoothing flag of SPI_SETFONTSMOOTHING / SPI_GETFONTSMOOTHING: the value of this process only, starting at the provisional default. */
static uint32_t font_smoothing = SS_SPI_FONTSMOOTHING;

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

/* FALSE with ERROR_INVALID_PARAMETER: the result of every form that is not answered. */
static void fail_invalid(void)
{
    ss_set_last_error(SS_SPI_ERROR_INVALID_PARAMETER);
    R[0] = 0;
}

/* A get action that writes one 4-byte value at pvParam: uiParam must be zero and pvParam must not be NULL (Learn: "If not otherwise indicated,
 * you must specify zero" for uiParam); otherwise FALSE with ERROR_INVALID_PARAMETER. */
static void answer_get_dword(uint32_t ui, uint64_t p, uint32_t value)
{
    if (p == 0 || ui != 0) { fail_invalid(); return; }
    ss_st(p, 4, value);
    R[0] = 1;
}

/* user32!SystemParametersInfoW: BOOL f(UINT uiAction ecx, UINT uiParam edx, PVOID pvParam r8, UINT fWinIni r9d). Learn: the
 * return value is nonzero on success; on failure 0 and GetLastError gives the extended error information.
 * Answered:
 *  - SPI_GETWHEELSCROLLLINES (0x68): "The pvParam parameter must point to a UINT variable that receives the number of lines.
 *    The default value is 3." uiParam must be zero ("If not otherwise indicated, you must specify zero"). Writes the 4 bytes at
 *    pvParam and returns 1. The last error is left alone.
 *  - SPI_GETWORKAREA (0x30), decision 0098: uiParam zero, the work area of the primary monitor (ss_monitor.h).
 *  - SPI_GETFONTSMOOTHINGCONTRAST (0x200C), SPI_GETCURSORSHADOW (0x101A), SPI_GETFONTSMOOTHINGTYPE (0x200A) and
 *    SPI_GETFONTSMOOTHINGORIENTATION (0x2012): one UINT or BOOL at pvParam, uiParam zero (decisions 0102, 0103, 0106).
 *  - SPI_GETANIMATION (0x48) and SPI_SETANIMATION (0x49), decision 0126 and 0242: uiParam and cbSize are sizeof(ANIMATIONINFO) = 8.
 *  - SPI_GETICONTITLELOGFONT (0x1f), decision 0066: uiParam is sizeof(LOGFONTW) = 0x5c; writes the provisional font.
 *  - SPI_GETNONCLIENTMETRICS (0x29), decision 0066: cbSize is 0x1f8 or 0x1f4; uiParam is cbSize (the page's rule) or 0 (the
 *    guest's form). Writes the four fonts, iBorderWidth = 1 and, for cbSize 0x1f8 only, iPaddedBorderWidth = 4.
 * fWinIni is for a set action only (Learn), so it is not looked at for a get action. Every other uiAction (the set actions that
 * this environment does not keep: decision 0058), a NULL pvParam where the page needs one, and a uiParam or cbSize that does not
 * match fail with FALSE and ERROR_INVALID_PARAMETER.
 *  - SPI_GETDRAGFULLWINDOWS (0x26), SPI_GETTOOLTIPANIMATION (0x1016), SPI_GETTOOLTIPFADE (0x1018), SPI_GETFONTSMOOTHING (0x4A): one BOOL at
 *    pvParam, uiParam zero (ss_spi.h: PROVISIONAL values, no default on the page).
 *  - SPI_SETFONTSMOOTHING (0x4B): uiParam TRUE or FALSE ("TRUE to enable font smoothing, FALSE to disable it"); pvParam is not used. The flag is
 *    kept for this process (as SPI_SETANIMATION keeps iMinAnimate), fWinIni's SPIF_UPDATEINIFILE / SPIF_SENDCHANGE write nothing; returns 1.
 *    uiParam other than 0 or 1 fails with FALSE and ERROR_INVALID_PARAMETER.
 * Only the low DWORD of rcx, rdx and r9 is an argument (UINT). */
void ss_imp_SystemParametersInfoW(void)
{
    uint32_t action = (uint32_t)R[1];
    uint32_t ui = (uint32_t)R[2];

    if (action == SS_SPI_GETDRAGFULLWINDOWS) { answer_get_dword(ui, R[8], SS_SPI_DRAGFULLWINDOWS); return; }
    if (action == SS_SPI_GETTOOLTIPANIMATION) { answer_get_dword(ui, R[8], SS_SPI_TOOLTIPANIMATION); return; }
    if (action == SS_SPI_GETTOOLTIPFADE) { answer_get_dword(ui, R[8], SS_SPI_TOOLTIPFADE); return; }
    if (action == SS_SPI_GETFONTSMOOTHING) { answer_get_dword(ui, R[8], font_smoothing); return; }
    if (action == SS_SPI_SETFONTSMOOTHING) {
        if (ui > 1) { fail_invalid(); return; }
        font_smoothing = ui;
        R[0] = 1;
        return;
    }
    if (action == SS_SPI_GETWHEELSCROLLLINES) {
        if (R[8] == 0 || ui != 0) { fail_invalid(); return; }
        ss_st(R[8], 4, SS_SPI_WHEELSCROLLLINES);
        R[0] = 1;
        return;
    }
    if (action == SS_SPI_GETWORKAREA) {
        /* Decision 0098 (PROVISIONAL; the condition is the one decision 0065 wrote down): the RECT is the work area of the primary monitor,
         * the same four numbers as rcWork of GetMonitorInfoW (ss_monitor.h), which has no taskbar. */
        if (R[8] == 0 || ui != 0) { fail_invalid(); return; }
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
         * default is written (nothing in this environment sets another); the value of a real machine is not known. */
        if (R[8] == 0 || ui != 0) { fail_invalid(); return; }
        ss_st(R[8], 4, SS_SPI_FONTSMOOTHINGCONTRAST);
        R[0] = 1;
        return;
    }
    if (action == SS_SPI_GETCURSORSHADOW) {
        /* Decision 0106 (PROVISIONAL value, none on the page): a BOOL at pvParam (4 bytes). FALSE (see ss_spi.h). */
        if (R[8] == 0 || ui != 0) { fail_invalid(); return; }
        ss_st(R[8], 4, SS_SPI_CURSORSHADOW);
        R[0] = 1;
        return;
    }
    if (action == SS_SPI_GETFONTSMOOTHINGTYPE) {
        /* Decision 0103 (PROVISIONAL value): "Retrieves the type of font smoothing. The pvParam parameter must point to a UINT that
         * receives the information. The possible values are FE_FONTSMOOTHINGSTANDARD and FE_FONTSMOOTHINGCLEARTYPE." The GET entry names
         * no default; the SET entry (0x200B) says "The default is FE_FONTSMOOTHINGSTANDARD", which is the value answered (see ss_spi.h). */
        if (R[8] == 0 || ui != 0) { fail_invalid(); return; }
        ss_st(R[8], 4, SS_SPI_FONTSMOOTHING_STANDARD);
        R[0] = 1;
        return;
    }
    if (action == SS_SPI_GETFONTSMOOTHINGORIENTATION) {
        /* Decision 0103 (PROVISIONAL value, none on the page): "Retrieves the font smoothing orientation. The pvParam parameter must point
         * to a UINT that receives the information. The possible values are FE_FONTSMOOTHINGORIENTATIONBGR and
         * FE_FONTSMOOTHINGORIENTATIONRGB." Neither is named the default; RGB (1) is answered (see ss_spi.h). */
        if (R[8] == 0 || ui != 0) { fail_invalid(); return; }
        ss_st(R[8], 4, SS_SPI_FONTSMOOTHINGORIENTATION_RGB);
        R[0] = 1;
        return;
    }
    if (action == SS_SPI_GETANIMATION) {
        /* Decision 0126 wall 92 (PROVISIONAL, S-spi-animation, a CHOICE WITHOUT A SOURCE): Learn SPI_GETANIMATION: "Retrieves the animation effects associated with user actions. The pvParam parameter must point to an
         * ANIMATIONINFO structure that receives the information. Set the cbSize member of this structure and the uiParam parameter to sizeof(ANIMATIONINFO)"; ANIMATIONINFO { UINT cbSize; int iMinAnimate }: "If this
         * member is nonzero, minimize and restore animation is enabled; otherwise it is disabled". The pages give no default. 0 is answered: the virtual machine has no minimize / restore animation (nothing in the
         * model animates a window; withdrawn when a measurement of a real configuration is available). */
        if (R[8] == 0 || ui != SS_SPI_ANIMATIONINFO_SIZE || (uint32_t)ss_ld(R[8], 4) != SS_SPI_ANIMATIONINFO_SIZE) { fail_invalid(); return; }
        ss_st(R[8] + 4, 4, min_animate);
        R[0] = 1;
        return;
    }
    if (action == SS_SPI_SETANIMATION) {
        /* Decision 0242 (pick1): Learn SPI_SETANIMATION: "Sets the animation effects associated with user actions. The pvParam parameter must point to an ANIMATIONINFO structure that contains the new
         * parameters. Set the cbSize member of this structure and the uiParam parameter to sizeof(ANIMATIONINFO), and set the iMinAnimate member to specify whether minimize/restore animation is enabled";
         * the return value is nonzero on success. The new iMinAnimate is kept for SPI_GETANIMATION (this process only: fWinIni's SPIF_UPDATEINIFILE / SPIF_SENDCHANGE write no user profile and send no
         * broadcast, as everywhere in this file). */
        if (R[8] == 0 || ui != SS_SPI_ANIMATIONINFO_SIZE || (uint32_t)ss_ld(R[8], 4) != SS_SPI_ANIMATIONINFO_SIZE) { fail_invalid(); return; }
        min_animate = (uint32_t)ss_ld(R[8] + 4, 4) != 0;
        R[0] = 1;
        return;
    }
    if (action == SS_SPI_GETICONTITLELOGFONT) {
        uint8_t lf[SS_SPI_LOGFONTW_SIZE];

        if (R[8] == 0 || ui != SS_SPI_LOGFONTW_SIZE) { fail_invalid(); return; }
        build_font(lf);
        put_bytes(R[8], lf, SS_SPI_LOGFONTW_SIZE);
        R[0] = 1;
        return;
    }
    if (action == SS_SPI_GETNONCLIENTMETRICS) {
        uint8_t lf[SS_SPI_LOGFONTW_SIZE], zero[SS_SPI_LOGFONTW_SIZE];
        uint64_t p = R[8];
        uint32_t cb;
        unsigned i;
        static const uint32_t fonts[4] = { SS_SPI_NCM_CAPTIONFONT, SS_SPI_NCM_MENUFONT, SS_SPI_NCM_STATUSFONT, SS_SPI_NCM_MESSAGEFONT };

        if (p == 0) { fail_invalid(); return; }
        cb = (uint32_t)ss_ld(p, 4);
        if ((cb != SS_SPI_NCM_SIZE && cb != SS_SPI_NCM_SIZE_NO_PADDED) || (ui != 0 && ui != cb)) { fail_invalid(); return; }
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
    fail_invalid();
}
