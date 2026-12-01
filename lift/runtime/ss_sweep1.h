/* Decision 0215 (sweep1, PROVISIONAL, opt-in): API answers written from the Microsoft Learn pages for the walls that the systematic sweep (lift/out-sweep1/tools, docs/0215-systematic-sweep.md) found. A row for these
 * functions exists only in lift/harness/seeds/sweep1-imports.txt (fe-lift lift --extra-imports); without the rows the generated C is the one of the earlier decisions. Same convention as ss_imports.h: arguments in
 * R[1] (rcx), R[2] (rdx), R[8] (r8), R[9] (r9) and from the fifth on at [R[4] + 0x28 + 8 * (n - 5)]; the Win32 return value in R[0]. */
#ifndef SS_SWEEP1_H
#define SS_SWEEP1_H

#include <stdint.h>

/* user32 keyboard-layout family (ss_sweep1_kbd.c) */
void ss_imp_GetKeyboardLayoutNameW(void);
void ss_imp_GetKeyboardLayoutNameA(void);
void ss_imp_GetKeyboardLayoutList(void);
void ss_imp_LoadKeyboardLayoutW(void);
void ss_imp_LoadKeyboardLayoutA(void);
void ss_imp_ActivateKeyboardLayout(void);
void ss_imp_ToUnicode(void);
void ss_imp_ToUnicodeEx(void);
void ss_imp_ToAscii(void);
void ss_imp_ToAsciiEx(void);
void ss_imp_VkKeyScanW(void);
void ss_imp_VkKeyScanExW(void);
void ss_imp_VkKeyScanA(void);
void ss_imp_VkKeyScanExA(void);
void ss_imp_OemKeyScan(void);
void ss_imp_MapVirtualKeyExW(void);
void ss_imp_MapVirtualKeyA(void);
void ss_imp_MapVirtualKeyExA(void);

/* defined in ss_input.c (the existing MapVirtualKeyW; not declared in an installed header) */
void ss_imp_MapVirtualKeyW(void);

#endif
