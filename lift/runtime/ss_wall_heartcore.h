/* Walls of the Kilohearts shared core HeartCore.core_64 and kHs Filter.vst3_64 (Issue #2892). Same convention as ss_imports.h: arguments in R[1] (rcx), R[2] (rdx), ...;
 * the Win32 return value in R[0]. A build reaches a function only through its row of harness/seeds/ship6-imports.txt. The file is ss_wall_heartcore.c. */
#pragma once

/* kernel32 */
void ss_imp_InitializeConditionVariable(void);
void ss_imp_SleepConditionVariableCS(void);
void ss_imp_CreateActCtxW(void);
void ss_imp_ActivateActCtx(void);
void ss_imp_DeactivateActCtx(void);
void ss_imp_ReleaseActCtx(void);
void ss_imp_WaitNamedPipeA(void);
void ss_imp_CreateEventA(void);
void ss_imp_OpenEventA(void);
void ss_imp_CreateSemaphoreA(void);
void ss_imp_CreateWaitableTimerA(void);
void ss_imp_SetWaitableTimer(void);
void ss_imp_CreateFileMappingA(void);
void ss_imp_GetEnvironmentVariableA(void);
void ss_imp_EnumSystemLocalesA(void);
void ss_imp_GetStringTypeExA(void);
void ss_imp_FoldStringW(void);
void ss_imp_GetCurrencyFormatW(void);
void ss_imp_GetFinalPathNameByHandleW(void);
void ss_imp_CopyFileExW(void);
void ss_imp_MoveFileExW(void);
void ss_imp_CreateDirectoryExW(void);

/* shell32 */
void ss_imp_SHCreateStdEnumFmtEtc(void);

/* user32 */
void ss_imp_DialogBoxIndirectParamW(void);
void ss_imp_GetDialogBaseUnits(void);
void ss_imp_LoadStringA(void);
void ss_imp_MapDialogRect(void);

/* advapi32 */
void ss_imp_AllocateAndInitializeSid(void);
void ss_imp_SetEntriesInAclW(void);
void ss_imp_GetNamedSecurityInfoW(void);
void ss_imp_SetNamedSecurityInfoW(void);
void ss_imp_RegGetValueW(void);
void ss_imp_CryptAcquireContextW(void);
void ss_imp_CryptGenRandom(void);

/* bcrypt */
void ss_imp_BCryptGenRandom(void);

/* crypt32 */
void ss_imp_CertOpenStore(void);
void ss_imp_CertAddCertificateContextToStore(void);
void ss_imp_CertCreateCertificateChainEngine(void);
void ss_imp_CertEnumCertificatesInStore(void);
void ss_imp_CertFindExtension(void);
void ss_imp_CertFreeCertificateChain(void);
void ss_imp_CertFreeCertificateChainEngine(void);
void ss_imp_CertGetCertificateChain(void);
void ss_imp_CryptDecodeObjectEx(void);
void ss_imp_CryptStringToBinaryW(void);
void ss_imp_PFXImportCertStore(void);

/* psapi */
void ss_imp_EnumProcessModules(void);
void ss_imp_GetModuleInformation(void);

/* setupapi */
void ss_imp_SetupDiGetClassDevsW(void);
void ss_imp_SetupDiDestroyDeviceInfoList(void);
void ss_imp_SetupDiEnumDeviceInfo(void);
void ss_imp_SetupDiEnumDeviceInterfaces(void);
void ss_imp_SetupDiGetDeviceInstanceIdA(void);
void ss_imp_SetupDiGetDeviceInterfaceDetailA(void);
void ss_imp_SetupDiGetDeviceRegistryPropertyW(void);
