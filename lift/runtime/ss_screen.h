/* The size of the virtual screen as a value of the RUN (decision 0212, screen1, PROVISIONAL, opt-in).
 *
 * Until now the virtual display was a constant of the build: SS_GDC_HORZRES x SS_GDC_VERTRES = 1920 x 1080 (ss_gdc.h, decision 0053, a choice without a source) and
 * every other place that answers a screen size (GetSystemMetrics SM_CXSCREEN.., GetDeviceCaps HORZRES.., the monitor rectangle and its work area of ss_monitor.h, EnumDisplaySettingsW,
 * SPI_GETWORKAREA, the cursor clip, the rectangle of the desktop window, the default window size) is that pair by NAME. This header makes the pair a value read once from the
 * engine's environment, like the refresh rate of decision 0166 (SS_DWM_HZ): the page measures the room it has for the screen and passes
 *     SS_MONITOR_W=<pixels>   SS_MONITOR_H=<pixels>   SS_MONITOR_DPR=<ratio x 10000>
 * through the manifest's engine.env. Unset (the default of every bundle and of every test) they are 1920, 1080 and 10000 (DPR 1: 100%, DPI 96) and nothing differs from the constants.
 * The ratio is the page's device pixel ratio as a whole number of ten-thousandths (DPR 1.5 is 15000). The scale and the DPI of the display follow from it (ss_screen_scale_percent and
 * ss_screen_dpi below): the guest's screen is the device pixels of the room, and the guest is told the DPI of those pixels. A value that is not a whole number of decimal digits, or is
 * outside its limits (SS_SCREEN_MIN_*..SS_SCREEN_MAX_* for the sizes, SS_SCREEN_DPR_MIN_E4..SS_SCREEN_DPR_MAX_E4 for the ratio), is ignored (the default is used for that one dimension);
 * the page validates before it passes.
 *
 * Header only (static inline functions and one weak variable, the same answer in every translation unit): the runtime files that answer a screen size are linked into tests and builds
 * that do not all link one more file. Single guest thread. The environment is read at the first use and is not looked at again; ss_screen_set changes the pair afterwards (section 3 of the
 * decision). The environment is the engine's own configuration, not the host's display: no display, no monitor, no DPI setting of the host is read. */
#ifndef SS_SCREEN_SIZE_H
#define SS_SCREEN_SIZE_H

#include <stdint.h>
#include <stdlib.h>

#define SS_SCREEN_DEFAULT_W 1920u   /* = SS_GDC_HORZRES of ss_gdc.h and SS_MONITOR_RIGHT of ss_monitor.h (the checks are in those headers) */
#define SS_SCREEN_DEFAULT_H 1080u
/* S-screen1-limits (a choice without a source): 8K at the most. The lower bound is what the guest's own layout needs to have any room (FL's minimum window); not measured. */
#define SS_SCREEN_MIN_W 640u
#define SS_SCREEN_MIN_H 480u
#define SS_SCREEN_MAX_W 7680u
#define SS_SCREEN_MAX_H 4320u

static inline uint32_t ss_screen_dim(const char *name, uint32_t def, uint32_t lo, uint32_t hi)
{
    const char *e = getenv(name);
    uint32_t v = 0;

    if (e == NULL || *e == '\0') return def;
    for (; *e != '\0'; e++) {
        if (*e < '0' || *e > '9' || v > 100000u) return def;
        v = v * 10u + (uint32_t)(*e - '0');
    }
    return v >= lo && v <= hi ? v : def;
}

/* The one pair of numbers every translation unit shares: a WEAK definition in the header (the linker keeps one), so that no file has to be added to a link line (the tests link fixed lists of runtime
 * files) and a later change (ss_screen_set) is seen everywhere. 0 = not read from the environment yet. */
__attribute__((weak)) uint32_t ss_screen_px[2];

static inline uint32_t ss_screen_w(void)
{
    if (ss_screen_px[0] == 0) ss_screen_px[0] = ss_screen_dim("SS_MONITOR_W", SS_SCREEN_DEFAULT_W, SS_SCREEN_MIN_W, SS_SCREEN_MAX_W);
    return ss_screen_px[0];
}

static inline uint32_t ss_screen_h(void)
{
    if (ss_screen_px[1] == 0) ss_screen_px[1] = ss_screen_dim("SS_MONITOR_H", SS_SCREEN_DEFAULT_H, SS_SCREEN_MIN_H, SS_SCREEN_MAX_H);
    return ss_screen_px[1];
}

/* The device pixel ratio of the page, in the engine's environment as SS_MONITOR_DPR=<ratio x 10000> (a whole number: 1.5 is 15000; the page passes Math.round(dpr * 10000)), read with the same
 * reader as the sizes. Unset, or outside SS_SCREEN_DPR_MIN_E4..SS_SCREEN_DPR_MAX_E4 (a choice without a source: 0.25 to 5, the browser's zoom range the page can pass), it is
 * SS_SCREEN_DPR_DEFAULT_E4 (100%). */
#define SS_SCREEN_DPR_DEFAULT_E4 10000u
#define SS_SCREEN_DPR_MIN_E4     2500u
#define SS_SCREEN_DPR_MAX_E4     50000u
__attribute__((weak)) uint32_t ss_screen_dpr_e4[1];

static inline uint32_t ss_screen_dpr(void)
{
    if (ss_screen_dpr_e4[0] == 0) ss_screen_dpr_e4[0] = ss_screen_dim("SS_MONITOR_DPR", SS_SCREEN_DPR_DEFAULT_E4, SS_SCREEN_DPR_MIN_E4, SS_SCREEN_DPR_MAX_E4);
    return ss_screen_dpr_e4[0];
}

/* The scale in percent: round(DPR x 100) (Windows' scale factor for this DPR; the rounding is half up). */
static inline uint32_t ss_screen_scale_percent(void) { return (ss_screen_dpr() + 50u) / 100u; }

/* The DPI of the display, the value that GetDeviceCaps(LOGPIXELSX / LOGPIXELSY), shcore!GetDpiForMonitor and the scaled system metrics answer: MulDiv(96, scale percent, 100)
 * (96 is the DPI of 100%, SS_SCREEN_DPI_DEFAULT). MulDiv rounds to the nearest whole number. Unset: 96, as before. */
#define SS_SCREEN_DPI_DEFAULT 96u
static inline uint32_t ss_screen_dpi(void) { return (SS_SCREEN_DPI_DEFAULT * ss_screen_scale_percent() + 50u) / 100u; }

/* Sets the size of the run (a display change while the engine runs, decision 0212 section 3); returns 0 and changes nothing when a dimension is outside the limits. The caller (ss_input.c, apply_display)
 * tells the guest; this function only changes the numbers every answer is made from. */
static inline int ss_screen_set(uint32_t w, uint32_t h)
{
    if (w < SS_SCREEN_MIN_W || w > SS_SCREEN_MAX_W || h < SS_SCREEN_MIN_H || h > SS_SCREEN_MAX_H) return 0;
    ss_screen_px[0] = w;
    ss_screen_px[1] = h;
    return 1;
}

#define SS_SCREEN_PX_DPI ((int32_t)ss_screen_dpi())

#define SS_SCREEN_PX_W ((int32_t)ss_screen_w())
#define SS_SCREEN_PX_H ((int32_t)ss_screen_h())
/* The physical size in millimetres, rounded to the nearest (decision 0121): pixels * 25.4 / 96 = pixels * 254 / (96 * 10), at the 96 DPI of 100%. The size of the monitor does not change with the
 * scale, so the scale does not enter here. At 96 DPI 1920 -> 508 and 1080 -> 286 (285.75), as the constants were. */
#define SS_SCREEN_HORZSIZE_MM ((int32_t)(((uint32_t)SS_SCREEN_PX_W * 254u + SS_SCREEN_DPI_DEFAULT * 5u) / (SS_SCREEN_DPI_DEFAULT * 10u)))
#define SS_SCREEN_VERTSIZE_MM ((int32_t)(((uint32_t)SS_SCREEN_PX_H * 254u + SS_SCREEN_DPI_DEFAULT * 5u) / (SS_SCREEN_DPI_DEFAULT * 10u)))

#endif
