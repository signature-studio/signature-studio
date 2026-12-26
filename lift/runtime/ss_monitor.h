/* The virtual display monitor: user32!EnumDisplayMonitors and user32!GetMonitorInfoW (docs/decisions/0065-virtual-monitor.md;
 * the pages read and the source of every number are listed there and in docs/investigations/callback-caller.md). Same convention
 * as ss_imports.h: arguments in R[1] (rcx), R[2] (rdx), R[8] (r8), R[9] (r9); the Win32 return value in R[0]; the guest return
 * address stays on the stack for the caller's ret. Single guest thread only (decision 0017). EnumDisplayMonitors calls the guest's
 * MONITORENUMPROC through ss_call_guest (ss_callback.h, decision 0064).
 *
 * Nothing is read from the host: no display, no monitor, no EDID, no DPI setting, no X11 or Wayland. The one monitor is a value of
 * this lift environment, fixed, so that a run does not depend on the machine it runs on. Its rectangle is the virtual display of
 * decision 0053 (ss_gdc.h) with the origin of decision 0057 (ss_sysmetrics.h), by name, so the three cannot drift apart.
 *
 * Only the forms the guest uses are answered: EnumDisplayMonitors(NULL, NULL, proc, data), GetMonitorInfoW(the virtual monitor,
 * MONITORINFO with cbSize 0x28). Everything else stops the run through ss_stop (ss_env.h): "fle: <api>: <why>" and abort(). */
#ifndef SS_MONITOR_H
#define SS_MONITOR_H

#include <stdint.h>

/* The handle of the one virtual monitor (decision 0065, a PROVISIONAL choice): SS_MONITOR_HANDLE_BASE + 4. No page gives a value
 * for an HMONITOR. The region (64 KiB) lies directly after the one of the cursors loaded from the DLL (ss_loadimage.h: 0x7FDA0000 +
 * 0x210000 = up to 0x7FFB0000, Issue #1573: the real modules need that much, 1023 of them at the stride of 0x800 since Issue #3052) and does not overlap the regions of the virtual GDI objects (ss_gdi.h: 0x7FBA0000), the standard
 * cursors (ss_cursor.h: 0x7FCA0000) or the screen DCs (ss_gdc.h: 0x7FA90000). Below 0x80000000 like those, so that truncation to
 * 32 bits and sign extension give the same 64-bit value (Learn "Interprocess communication" lists windows and GDI objects, not
 * monitors: the same rule is applied by choice). Never 0 (MONITORENUMPROC: "This value will always be non-NULL"). */
#define SS_MONITOR_HANDLE_BASE UINT64_C(0x7FFB0000)
#define SS_MONITOR_REGION_SIZE UINT64_C(0x00010000)
#define SS_MONITOR_HANDLE      (SS_MONITOR_HANDLE_BASE + 4)

/* The monitor rectangle, in virtual-screen coordinates (decision 0065). Learn (The Virtual Screen): the primary monitor contains
 * the origin (0,0). The size is the one of the virtual display (decision 0053: SS_GDC_HORZRES x SS_GDC_VERTRES, a choice). */
#define SS_MONITOR_LEFT   0
#define SS_MONITOR_TOP    0
#define SS_MONITOR_RIGHT  1920   /* = SS_GDC_HORZRES, checked by a static assertion in ss_monitor.c */
#define SS_MONITOR_BOTTOM 1080   /* = SS_GDC_VERTRES */
/* Decision 0212 (screen1, PROVISIONAL, opt-in): the right and bottom edges above are the DEFAULTS; ss_screen.h makes them the values of the run (SS_MONITOR_W / SS_MONITOR_H in the engine's environment;
 * unset: 1920 x 1080, so nothing differs). They stay equal to SS_GDC_HORZRES / SS_GDC_VERTRES because both are the same function. */
#include "ss_screen.h"
_Static_assert(SS_MONITOR_RIGHT == SS_SCREEN_DEFAULT_W && SS_MONITOR_BOTTOM == SS_SCREEN_DEFAULT_H, "the defaults of ss_screen.h are the constants above");
#undef SS_MONITOR_RIGHT
#undef SS_MONITOR_BOTTOM
#define SS_MONITOR_RIGHT  SS_SCREEN_PX_W
#define SS_MONITOR_BOTTOM SS_SCREEN_PX_H

/* The work area (decision 0065, a PROVISIONAL choice): the whole monitor, because this environment has no task bar. Learn gives
 * the member and no value. SPI_GETWORKAREA (decision 0058) is the same quantity and is not answered yet: see decision 0065 for the
 * condition under which it must return exactly this rectangle. */
#define SS_MONITOR_WORK_LEFT   SS_MONITOR_LEFT
#define SS_MONITOR_WORK_TOP    SS_MONITOR_TOP
#define SS_MONITOR_WORK_RIGHT  SS_MONITOR_RIGHT
#define SS_MONITOR_WORK_BOTTOM SS_MONITOR_BOTTOM

/* MONITORINFO (Learn, MONITORINFO): cbSize, rcMonitor, rcWork, dwFlags. The flag value is the Windows SDK header's
 * (mingw-w64 winuser.h: 0x00000001); the Learn page names the flag and does not print its value. */
#define SS_MONITORINFO_SIZE          0x28   /* sizeof(MONITORINFO): 4 + 16 + 16 + 4 */
#define SS_MONITORINFOEXA_SIZE       0x48   /* sizeof(MONITORINFOEXA): + CHAR szDevice[CCHDEVICENAME = 32] (not answered) */
#define SS_MONITORINFOEXW_SIZE       0x68   /* sizeof(MONITORINFOEXW): + WCHAR szDevice[32] = 64 bytes (not answered) */
#define SS_MONITORINFOF_PRIMARY      0x00000001u
#define SS_MONITORINFO_OFF_MONITOR   4
#define SS_MONITORINFO_OFF_WORK      20
#define SS_MONITORINFO_OFF_FLAGS     36

/* user32!EnumDisplayMonitors: BOOL f(HDC hdc rcx, LPCRECT lprcClip rdx, MONITORENUMPROC lpfnEnum r8, LPARAM dwData r9).
 * user32!GetMonitorInfoW: BOOL f(HMONITOR hMonitor rcx, LPMONITORINFO lpmi rdx). */
void ss_imp_EnumDisplayMonitors(void);
void ss_imp_GetMonitorInfoW(void);

/* Decision 0126 (wall 100, PROVISIONAL; the notes are in ss_monitor.c): user32!MonitorFromPoint: HMONITOR f(POINT pt rcx, DWORD dwFlags edx), user32!MonitorFromRect: HMONITOR f(LPCRECT lprc rcx, DWORD dwFlags edx).
 * user32!MonitorFromWindow (ss_win.c): HMONITOR f(HWND, DWORD). ss_monitor_resolve: the handle (or NULL) for "the shape intersects the monitor" and dwFlags; ss_monitor_rect_intersects: the rectangle
 * has a non-zero area of intersection with the monitor. */
void ss_imp_MonitorFromPoint(void);
void ss_imp_MonitorFromRect(void);
void ss_imp_MonitorFromWindow(void);
uint64_t ss_monitor_resolve(const char *api, int intersects, uint32_t flags);
int ss_monitor_rect_intersects(int32_t l, int32_t t, int32_t r, int32_t b);

/* user32!EnumDisplaySettingsW (decision 0098, PROVISIONAL): BOOL f(LPCWSTR lpszDeviceName rcx, DWORD iModeNum edx, DEVMODEW *lpDevMode r8).
 * Only (NULL, ENUM_CURRENT_SETTINGS, a DEVMODEW whose dmSize is 0xDC) is answered: the current mode of the one virtual display, 32 bits per
 * pixel, SS_GDC_HORZRES x SS_GDC_VERTRES (decision 0053), SS_DISPLAYSETTINGS_FREQUENCY hertz; the five members the page lists are
 * set and the rest of the structure is written as 0. Every other form stops by name.
 * The numbers: ENUM_CURRENT_SETTINGS ((DWORD)-1), the DM_* bits and the DEVMODEW offsets are from the Windows SDK headers as mirrored by
 * mingw-w64 (winuser.h, wingdi.h) and from the member order and types of the Learn page (the sums are ours); Learn names them and does not
 * print the values. */
#define SS_ENUM_CURRENT_SETTINGS     0xFFFFFFFFu
#define SS_DEVMODEW_SIZE             0xDC
#define SS_DEVMODEW_OFF_SIZE         68     /* WCHAR dmDeviceName[32] (64) + dmSpecVersion, dmDriverVersion (2 + 2) */
#define SS_DEVMODEW_OFF_DRIVEREXTRA  70
#define SS_DEVMODEW_OFF_FIELDS       72
#define SS_DEVMODEW_OFF_BITSPERPEL   168
#define SS_DEVMODEW_OFF_PELSWIDTH    172
#define SS_DEVMODEW_OFF_PELSHEIGHT   176
#define SS_DEVMODEW_OFF_DISPLAYFLAGS 180
#define SS_DEVMODEW_OFF_FREQUENCY    184
#define SS_DM_BITSPERPEL             0x00040000u
#define SS_DM_PELSWIDTH              0x00080000u
#define SS_DM_PELSHEIGHT             0x00100000u
#define SS_DM_DISPLAYFLAGS           0x00200000u
#define SS_DM_DISPLAYFREQUENCY       0x00400000u
/* The refresh rate of the virtual display: a CHOICE of this environment (no page gives one). 60 Hz is also the rate the guest assumes when
 * the call fails (f_666d50 returns -60 then). */
/* ui1 (decision 0166, PROVISIONAL): SS_DISPLAYSETTINGS_FREQUENCY is the DEFAULT (60); the number EnumDisplaySettingsW reports is ss_display_settings_hz() of ss_thread.c:
 * the environment variable SS_DISPLAYSETTINGS_FREQUENCY if set (24..1000), else the same value as DwmFlush's SS_DWM_HZ (ss_display_hz()), else this default.
 * Once the guest has taken its rate from DwmGetCompositionTimingInfo (Issue #1848), that rate wins over the environment variable (ss_thread.c, ss_display_settings_hz).
 * If both variables are set and differ, a line goes to stderr: the guest reads the refresh rate from this call and is paced by DwmFlush, and nothing says what it does when the two disagree. */
#define SS_DISPLAYSETTINGS_FREQUENCY 60
void ss_imp_EnumDisplaySettingsW(void);

#endif
