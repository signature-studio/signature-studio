/* The WebView2 loader of the virtual machine (Issue #1355). See ss_webview2.c. The module webview2loader.dll (ss_modules.c, N = 42) answers GetProcAddress with the rows of ss_imports.c's TABLE. */
#pragma once

#include <stdint.h>

/* The pseudo-VAs of the method slots of the modelled COM interfaces (S-wv2-slot-range): SS_WV2_SLOT_BASE + SS_WV2_SLOT_STEP * slot. The range lies above the response table's rows
 * (0x7FF900000010 + 0x10 * k) and below the DirectSound slots (0x7FF940000000, ss_dsound.h). */
#define SS_WV2_SLOT_BASE UINT64_C(0x7FF950000000)
#define SS_WV2_SLOT_STEP UINT64_C(0x10)

/* webview2loader.dll!CreateCoreWebView2EnvironmentWithOptions, CreateCoreWebView2Environment, GetAvailableCoreWebView2BrowserVersionString, CompareBrowserVersions: rows of the response table. */
void ss_imp_CreateCoreWebView2EnvironmentWithOptions(void);
void ss_imp_CreateCoreWebView2Environment(void);
void ss_imp_GetAvailableCoreWebView2BrowserVersionString(void);
void ss_imp_CompareBrowserVersions(void);

/* The method slot hook of ss_win_try_thunk (ss_win.c): 1 and the method has run when `va` is a slot of this model, else 0. */
int ss_wv2_try_slot(uint64_t va);

/* Issue #1362 / Multi-WebView2 isolation: the page has loaded the document of a Navigate (ss_g3_wv2_loaded_id),
 * and the engine's idle fires the navigation's events per view (ss_wv2_pump, called by ss_thread_idle_hook before it waits). */
void ss_wv2_page_loaded_id(uint32_t id);
void ss_wv2_pump(void);
