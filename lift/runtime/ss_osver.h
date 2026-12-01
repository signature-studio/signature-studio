/* The emulated Windows that the lift runtime shows to the guest, and the version
 * APIs that read it (docs/decisions/0014-emulated-os.md).
 *
 * The OS values live in one place: ss_emulated_os in ss_osver.c. Changing the
 * emulated OS means editing that definition and nothing else. */
#ifndef SS_OSVER_H
#define SS_OSVER_H

#include <stdint.h>

typedef struct {
    uint32_t major;        /* dwMajorVersion */
    uint32_t minor;        /* dwMinorVersion */
    uint32_t build;        /* dwBuildNumber */
    uint32_t platform_id;  /* dwPlatformId */
    uint16_t sp_major;     /* wServicePackMajor */
    uint16_t sp_minor;     /* wServicePackMinor */
    uint16_t suite_mask;   /* wSuiteMask */
    uint8_t product_type;  /* wProductType */
    /* szCSDVersion is the empty string for every OS this runtime can emulate. */
} ss_osver_t;

extern const ss_osver_t ss_emulated_os;

/* Structure layout (MSDN: OSVERSIONINFOW, OSVERSIONINFOEXW). The page lists the
 * members and their types; the offsets below follow from those types (DWORD 4,
 * WCHAR 2, WORD 2, BYTE 1, no padding is needed). The EXW size 0x11c is the value
 * FLEngine itself stores in dwOSVersionInfoSize (f_409b30, 0x409b56). */
#define SS_OSVI_SIZE_OFF       0u
#define SS_OSVI_MAJOR_OFF      4u
#define SS_OSVI_MINOR_OFF      8u
#define SS_OSVI_BUILD_OFF      12u
#define SS_OSVI_PLATFORM_OFF   16u
#define SS_OSVI_CSD_OFF        20u
#define SS_OSVI_CSD_BYTES      256u    /* WCHAR szCSDVersion[128] */
#define SS_OSVERSIONINFOW_SIZE 276u    /* 20 + 256 */
#define SS_OSVIEX_SPMAJOR_OFF  276u
#define SS_OSVIEX_SPMINOR_OFF  278u
#define SS_OSVIEX_SUITE_OFF    280u
#define SS_OSVIEX_PRODTYPE_OFF 282u
#define SS_OSVIEX_RESERVED_OFF 283u
#define SS_OSVERSIONINFOEXW_SIZE 284u  /* 0x11c */

/* OSVERSIONINFOA / OSVERSIONINFOEXA (MSDN: OSVERSIONINFOA, OSVERSIONINFOEXA; decision 0102 W4): the same members with CHAR
 * szCSDVersion[128]; the first five members have the offsets above, the extra members of the EX form follow the 128 bytes. */
#define SS_OSVERSIONINFOA_SIZE  148u   /* 20 + 128 = 0x94 */
#define SS_OSVIEXA_SPMAJOR_OFF  148u
#define SS_OSVIEXA_SPMINOR_OFF  150u
#define SS_OSVIEXA_SUITE_OFF    152u
#define SS_OSVIEXA_PRODTYPE_OFF 154u
#define SS_OSVERSIONINFOEXA_SIZE 156u  /* 0x9c */

/* dwTypeMask and TypeMask flags (MSDN: VerifyVersionInfoW, VerSetConditionMask). */
#define SS_VER_MINORVERSION     0x01u
#define SS_VER_MAJORVERSION     0x02u
#define SS_VER_BUILDNUMBER      0x04u
#define SS_VER_PLATFORMID       0x08u
#define SS_VER_SERVICEPACKMINOR 0x10u
#define SS_VER_SERVICEPACKMAJOR 0x20u
#define SS_VER_SUITENAME        0x40u
#define SS_VER_PRODUCT_TYPE     0x80u

/* Conditions (MSDN: VerSetConditionMask, Condition). */
#define SS_VER_EQUAL         1u
#define SS_VER_GREATER       2u
#define SS_VER_GREATER_EQUAL 3u
#define SS_VER_LESS          4u
#define SS_VER_LESS_EQUAL    5u
#define SS_VER_AND           6u
#define SS_VER_OR            7u

#define SS_ERROR_OLD_WIN_VERSION 1150u

/* VerifyVersionInfoW against an arbitrary OS (the import uses ss_emulated_os).
 * info points at an OSVERSIONINFOEXW. Returns 1 when the OS satisfies the
 * requirements, 0 when not. Cases the MSDN pages do not define stop the run. */
int ss_osver_check(const ss_osver_t *os, const uint8_t *info, uint32_t type_mask,
                    uint64_t condition_mask);

/* GetVersion's packed DWORD and GetVersionExW's fill, for an arbitrary OS. The second
 * returns 1 on success, 0 when dwOSVersionInfoSize is not one of the two sizes. */
uint32_t ss_osver_getversion(const ss_osver_t *os);
int ss_osver_get_version_ex(const ss_osver_t *os, uint8_t *info);

/* GetVersionExA's fill (decision 0102 W4), same contract as ss_osver_get_version_ex for the two ANSI sizes. */
int ss_osver_get_version_ex_a(const ss_osver_t *os, uint8_t *info);

/* kernel32!VerifyVersionInfoW: BOOL (LPOSVERSIONINFOEXW, DWORD, DWORDLONG). */
void ss_imp_VerifyVersionInfoW(void);

/* kernel32!GetVersion: DWORD GetVersion(void). */
void ss_imp_GetVersion(void);

/* kernel32!GetVersionExW: BOOL GetVersionExW(LPOSVERSIONINFOW). */
void ss_imp_GetVersionExW(void);

/* kernel32!GetVersionExA: BOOL GetVersionExA(LPOSVERSIONINFOA) (decision 0102 W4). */
void ss_imp_GetVersionExA(void);

#endif
