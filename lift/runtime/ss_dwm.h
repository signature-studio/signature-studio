/* dwmapi additions of decision 0171 (see ss_dwm.c). */
#ifndef SS_DWM_H
#define SS_DWM_H

void ss_imp_DwmIsCompositionEnabled(void);
/* dwmapi!DwmExtendFrameIntoClientArea: HRESULT f(HWND rcx, const MARGINS *rdx). */
void ss_imp_DwmExtendFrameIntoClientArea(void);

/* dwmapi!DwmGetCompositionTimingInfo (decision 0302): HRESULT f(HWND rcx = NULL, DWM_TIMING_INFO *rdx). */
void ss_imp_DwmGetCompositionTimingInfo(void);

#endif
