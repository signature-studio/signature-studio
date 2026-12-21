/* Virtual ASIO 2.x COM driver ("Signature Studio ASIO") for the lifted engine.
 * Exposes a 24-slot Steinberg x64 IASIO interface over CoCreateInstance with 2 float32 inputs
 * and 2 float32 outputs, driven by a dedicated TIME_CRITICAL cooperative guest thread that
 * publishes directly to the planar Float32 SPSC audio ring without DirectSound int16 conversion. */
#pragma once

#include <stdint.h>

/* Pseudo-VA slot range for IASIO vtable methods (above DirectSound 0x7FF940000000, WebView2 0x7FF950000000, RT procs 0x7FF960000000). */
#define SS_ASIO_SLOT_BASE UINT64_C(0x7FF970000000)
#define SS_ASIO_SLOT_STEP UINT64_C(0x10)

#define SS_ASIO_CLSID_STR  "{516A57D0-7E31-4B8F-9A12-55545544494F}"
#define SS_ASIO_DRV_NAME   "Signature Studio ASIO"
#define SS_ASIO_DLL_PATH   "C:\\Windows\\System32\\ss_asio.dll"

/* 1 if rclsid is CLSID_SignatureStudioASIO, the class that ss_asio_cocreate serves (ss_ole.c's CoGetClassObject stops for it: no class factory is modelled). */
int ss_asio_serves_clsid(uint64_t rclsid);

/* CoCreateInstance hook (called from ss_ole.c). Returns 1 if rclsid matched CLSID_SignatureStudioASIO. */
int ss_asio_cocreate(uint64_t rclsid, uint64_t outer, uint32_t clsctx, uint64_t riid, uint64_t ppv, uint32_t *hr);
/* Indirect call slot hook (called from ss_win.c ss_win_try_thunk). Returns 1 if va is an IASIO slot. */
int ss_asio_try_slot(uint64_t va);

/* Scheduler & DirectSound coexistence hooks (weakly referenced by ss_dsound.c and ss_thread.c). */
int ss_asio_has_driver(void);
int ss_asio_active(void);
void ss_asio_poll(void);
int ss_asio_next_tick(uint64_t *out);
double ss_asio_slack_ms(void);
uint64_t ss_asio_unlock_gen(void);
/* Exported snapshot of per-quantum ASIO callback CPU %: double[8] = [quanta, avgPct, p95Pct, maxPct, over50, over80, over100, quantumMs]. */
const double *ss_asio_stats(void);

/* Seeds the virtual registry (HKLM\SOFTWARE\ASIO, HKCR\CLSID\...\InprocServer32, HKCU default device) and dummy VFS DLL before guest start. */
void ss_asio_seed_environment(void);
