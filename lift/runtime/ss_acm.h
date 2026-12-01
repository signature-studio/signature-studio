/* Decision 0229 (ref1, PROVISIONAL): msacm32 (Audio Compression Manager) with one driver, an MPEG Layer-3 decoder (see ss_acm.c). */
#ifndef SS_ACM_H
#define SS_ACM_H
void ss_imp_acm_DriverEnum(void);
void ss_imp_acm_DriverOpen(void);
void ss_imp_acm_DriverClose(void);
void ss_imp_acm_DriverDetailsA(void);
void ss_imp_acm_FormatChooseW(void);
void ss_imp_acm_FormatSuggest(void);
void ss_imp_acm_StreamOpen(void);
void ss_imp_acm_StreamClose(void);
void ss_imp_acm_StreamSize(void);
void ss_imp_acm_StreamPrepareHeader(void);
void ss_imp_acm_StreamUnprepareHeader(void);
void ss_imp_acm_StreamConvert(void);
void ss_imp_acm_StreamMessage(void);
#endif
