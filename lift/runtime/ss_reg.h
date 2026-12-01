/* In-memory virtual registry and the advapi32 answers (docs/decisions/0018-virtual-fs-reg-env.md). The host
 * registry is never read: the five predefined roots exist and are empty, and only what the guest creates is
 * visible. The return value of every function is an LSTATUS (0 = ERROR_SUCCESS, else a system error code),
 * set in R[0]; the guest return address stays on the stack for the caller's ret (see ss_imports.h). The
 * error numbers and helpers are in ss_env.h; the handle regions are in ss_vfs.h. */
#ifndef SS_REG_H
#define SS_REG_H

#include <stdint.h>

#include "ss_vfs.h"

/* Predefined key handles. The Microsoft pages read for this work (Predefined Keys, RegOpenKeyExW, ...) name
 * the keys but do not give their numeric values; these values are the winnt.h constants from memory and are
 * not confirmed by those pages. FLEngine itself passes 0x80000001 and 0x80000002 (objdump of f_419... at
 * 0x419a12 and 0x419a40), which agrees with HKEY_CURRENT_USER and HKEY_LOCAL_MACHINE. */
#define SS_HKEY_CLASSES_ROOT   UINT64_C(0xFFFFFFFF80000000)
#define SS_HKEY_CURRENT_USER   UINT64_C(0xFFFFFFFF80000001)
#define SS_HKEY_LOCAL_MACHINE  UINT64_C(0xFFFFFFFF80000002)
#define SS_HKEY_USERS          UINT64_C(0xFFFFFFFF80000003)
#define SS_HKEY_CURRENT_CONFIG UINT64_C(0xFFFFFFFF80000005)

/* Value types (MSDN: Registry Value Types gives the names; the numbers are from winnt.h, unconfirmed by the
 * page). */
#define SS_REG_NONE      0u
#define SS_REG_SZ        1u
#define SS_REG_EXPAND_SZ 2u
#define SS_REG_BINARY    3u
#define SS_REG_DWORD     4u
#define SS_REG_DWORD_BE  5u
#define SS_REG_LINK      6u
#define SS_REG_MULTI_SZ  7u
#define SS_REG_QWORD     11u

#define SS_KEY_QUERY_VALUE        0x1u
#define SS_KEY_SET_VALUE          0x2u
#define SS_KEY_CREATE_SUB_KEY     0x4u
#define SS_KEY_ENUMERATE_SUB_KEYS 0x8u

void ss_imp_RegOpenKeyExW(void);
void ss_imp_RegOpenKeyExA(void);
void ss_imp_RegQueryValueExW(void);
void ss_imp_RegCloseKey(void);
void ss_imp_RegCreateKeyExW(void);
void ss_imp_RegSetValueExW(void);
void ss_imp_RegEnumKeyExW(void);
void ss_imp_RegEnumValueW(void);
void ss_imp_RegDeleteKeyW(void);
void ss_imp_RegDeleteKeyExW(void);
void ss_imp_RegDeleteValueW(void);
void ss_imp_RegQueryInfoKeyW(void);
void ss_imp_RegFlushKey(void);

/* Issue #1383: replays the HKCU values the page saved, after the seed values, and starts recording the changes under HKCU (ss_reg.c) */
void ss_reg_restore_saved(void);

#endif
