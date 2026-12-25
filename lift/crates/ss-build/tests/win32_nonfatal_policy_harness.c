/* Issue #3046: the requests that the Win32 pages define as failures are answered with the failure value, the last error and a
 * "fle-warn:" line (ss_warn_once, ss_env.c), and the run goes on. Run natively: the guest addresses are host pointers, the
 * stack argument 5 is read from R[4] + 0x28 (ss_arg). win32_nonfatal_policy.rs compiles this file with ss_env.c, ss_winmm.c,
 * ss_crypt.c and ss_vmap.c and checks the exit status and the stderr lines. */
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_crypt.h"
#include "ss_gdc.h"
#include "ss_sys.h"
#include "ss_vmap.h"
#include "ss_winmm.h"
#include "ss_xmm.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

#define REG_BASE UINT64_C(0x10000000)
#define UNTRACKED UINT64_C(0x20000000)
#define CRYPT_VERIFYCONTEXT_ 0xF0000000u

uint64_t R[16];
ss_xmm X[16];
static uint32_t last_error;
static uint8_t region_pages[2] = { 4, 4 };   /* PAGE_READWRITE, committed */
static unsigned set_calls;
static uint64_t set_from, set_to;
static uint32_t set_prot;
static uint64_t frame[14];

/* the stack of a call: [rsp + 0x28] is argument 5 */
static void call_frame(uint64_t a5)
{
    memset(frame, 0, sizeof frame);
    frame[5] = a5;
    R[4] = (uint64_t)(uintptr_t)frame;
}

static void expect_last_error(uint32_t want) { CHECK(last_error == want); }

void ss_set_last_error(uint32_t code) { last_error = code; }
uint64_t ss_sys_clock_ticks(void) { return 0; }
uint32_t ss_sys_nproc(void) { return 4; }
const uint16_t *ss_appfile_cmdline_w(void) { static const uint16_t empty[1] = { 0 }; return empty; }
const char *ss_appfile_cmdline_a(void) { return ""; }
const uint16_t *ss_realmod_running_cmdline_w(void) { static const uint16_t empty[1] = { 0 }; return empty; }
const char *ss_realmod_running_cmdline_a(void) { return ""; }

uint32_t ss_midi_host_count(uint32_t dir) { (void)dir; return 1; }
uint32_t ss_midi_host_port(uint32_t dir, uint32_t index) { return dir * 16u + index + 1u; }
uint32_t ss_midi_host_name(uint32_t dir, uint32_t index, uint16_t *dst, uint32_t cap) { (void)dir; (void)index; (void)dst; (void)cap; return 0; }
uint64_t ss_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9)
{
    (void)va; (void)rcx; (void)rdx; (void)r8; (void)r9;
    ss_stop("ss_call_guest", "not used by the non-fatal policy harness");
    return 0;
}
void ss_imp_GetFileAttributesW(void) { ss_stop("GetFileAttributesW", "not used by the non-fatal policy harness"); }
void ss_midi_host_send(uint32_t token, uint32_t msg, uint32_t n) { (void)token; (void)msg; (void)n; }
void ss_midi_host_long_byte(uint32_t b) { (void)b; }
void ss_midi_host_long_send(uint32_t token) { (void)token; }
uint32_t ss_js_midi_poll(uint32_t *buf, uint32_t max) { (void)buf; (void)max; return 0; }
uint64_t ss_thread_spawn(void (*body)(uint64_t), uint64_t arg) { (void)body; (void)arg; return 0; }
uint32_t ss_thread_wait_objects(const char *api, uint32_t n, const uint64_t *h, int all, uint32_t ms, int msg, uint32_t mask)
{
    (void)api; (void)n; (void)h; (void)all; (void)ms; (void)msg; (void)mask;
    return 0;
}

int ss_sys_region_at(uint64_t addr, ss_sys_region_view *out)
{
    if (addr < REG_BASE || addr >= REG_BASE + 2u * SS_PAGE_SIZE) return 0;
    out->base = REG_BASE;
    out->size = 2u * SS_PAGE_SIZE;
    out->alloc_protect = 4u;
    out->pages = region_pages;
    return 1;
}

void ss_sys_set_protection(uint64_t from, uint64_t to, uint32_t win_prot)
{
    set_calls++;
    set_from = from;
    set_to = to;
    set_prot = win_prot;
}

void ss_vfs_add_close_hook(int (*hook)(uint64_t h)) { (void)hook; }
#define WRITE_ONLY_FILE UINT64_C(0x30000000)
#define READ_ONLY_FILE UINT64_C(0x40000000)
static const uint8_t write_only_bytes[16];
static const uint8_t read_only_bytes[16];
int ss_vfs_file_info(const char *api, uint64_t h, const uint8_t **data, uint64_t *size, unsigned *can_read, unsigned *can_write)
{
    (void)api;
    if (h == READ_ONLY_FILE) {
        *data = read_only_bytes;
        *size = sizeof read_only_bytes;
        *can_read = 1;
        *can_write = 0;
        return 1;
    }
    if (h != WRITE_ONLY_FILE) return 0;
    *data = write_only_bytes;
    *size = sizeof write_only_bytes;
    *can_read = 0;
    *can_write = 1;
    return 1;
}
int ss_vfs_file_read_at(const char *api, uint64_t h, uint64_t off, void *dst, size_t len)
{
    (void)api; (void)h; (void)off; (void)dst; (void)len;
    return 0;
}

static void test_winmm(void)
{
    uint8_t caps[64];
    uint16_t text[32];
    uint32_t phm = 0, timecaps[2] = { 0, 0 }, dword = 0;

    /* midiOutGetDevCapsW: a NULL caps pointer is MMSYSERR_INVALPARAM (11); an identifier above 32 bits is MMSYSERR_BADDEVICEID (2) */
    R[1] = 0; R[2] = 0; R[8] = sizeof caps;
    ss_imp_midiOutGetDevCapsW();
    CHECK(R[0] == 11u);
    R[1] = UINT64_C(0x100000000); R[2] = (uint64_t)(uintptr_t)caps; R[8] = sizeof caps;
    ss_imp_midiOutGetDevCapsW();
    CHECK(R[0] == 2u);
    /* cbmic zero copies nothing and returns MMSYSERR_NOERROR */
    R[1] = 0; R[2] = (uint64_t)(uintptr_t)caps; R[8] = 0;
    ss_imp_midiInGetDevCapsW();
    CHECK(R[0] == 0u);
    R[1] = UINT64_C(0x100000000); R[2] = (uint64_t)(uintptr_t)caps; R[8] = sizeof caps;
    ss_imp_midiInGetDevCapsW();
    CHECK(R[0] == 2u);

    /* midiOutGetErrorTextW: the default text, cut to the buffer, is the first call (its warning is the one win32_nonfatal_policy.rs checks: ss_warn_once
     * prints once per API, so the NULL text and the number out of range below print nothing and are checked by their return values) */
    R[1] = 1; R[2] = (uint64_t)(uintptr_t)text; R[8] = 32;
    ss_imp_midiOutGetErrorTextW();
    CHECK(R[0] == 0u);
    CHECK(memcmp(text, u"Unknown error", sizeof u"Unknown error") == 0);
    R[1] = 1; R[2] = (uint64_t)(uintptr_t)text; R[8] = 5;
    ss_imp_midiOutGetErrorTextW();
    CHECK(R[0] == 0u && memcmp(text, u"Unkn", 8) == 0 && text[4] == 0u);
    R[1] = 1; R[2] = (uint64_t)(uintptr_t)text; R[8] = 0;
    ss_imp_midiOutGetErrorTextW();
    CHECK(R[0] == 0u);
    R[1] = 1; R[2] = 0; R[8] = 8;
    ss_imp_midiOutGetErrorTextW();
    CHECK(R[0] == 11u);
    R[1] = 200; R[2] = (uint64_t)(uintptr_t)text; R[8] = 32;
    ss_imp_midiOutGetErrorTextW();
    CHECK(R[0] == 9u);

    /* midiInOpen: NULL handle pointer is MMSYSERR_INVALPARAM (11); a flag other than a callback type, and a callback type the page does not list, are MMSYSERR_INVALFLAG (10) */
    R[1] = 0; R[2] = 0; R[8] = 0; R[9] = 0;
    call_frame(0);
    ss_imp_midiInOpen();
    CHECK(R[0] == 11u);
    R[1] = (uint64_t)(uintptr_t)&phm; R[2] = 0; R[8] = 0; R[9] = 0;
    call_frame(0x100u);
    ss_imp_midiInOpen();
    CHECK(R[0] == 10u);
    call_frame(0x40000u);
    ss_imp_midiInOpen();
    CHECK(R[0] == 10u);
    call_frame(0u);
    ss_imp_midiInOpen();
    CHECK(R[0] == 0u && phm != 0u);

    /* timeEndPeriod without a matching timeBeginPeriod is TIMERR_NOCANDO (97), and the second such call prints nothing new */
    R[1] = 7;
    ss_imp_timeEndPeriod();
    CHECK(R[0] == 97u);
    ss_imp_timeEndPeriod();
    CHECK(R[0] == 97u);
    R[1] = 1;
    ss_imp_timeBeginPeriod();
    CHECK(R[0] == 0u);
    ss_imp_timeEndPeriod();
    CHECK(R[0] == 0u);

    /* timeGetDevCaps: a cbtc other than sizeof(TIMECAPS) is TIMERR_NOCANDO (97) */
    R[1] = (uint64_t)(uintptr_t)timecaps; R[2] = 4;
    ss_imp_timeGetDevCaps();
    CHECK(R[0] == 97u);
    R[1] = (uint64_t)(uintptr_t)timecaps; R[2] = 8;
    ss_imp_timeGetDevCaps();
    CHECK(R[0] == 0u && timecaps[0] == 1u);

    /* acmMetrics: another metric is MMSYSERR_INVALPARAM, a non-NULL hao is MMSYSERR_INVALHANDLE (5), a NULL pointer is MMSYSERR_INVALPARAM */
    R[1] = 0; R[2] = 49; R[8] = (uint64_t)(uintptr_t)&dword;
    ss_imp_acmMetrics();
    CHECK(R[0] == 11u);
    R[1] = 1; R[2] = 50; R[8] = (uint64_t)(uintptr_t)&dword;
    ss_imp_acmMetrics();
    CHECK(R[0] == 5u);
    R[1] = 0; R[2] = 50; R[8] = 0;
    ss_imp_acmMetrics();
    CHECK(R[0] == 11u);
    R[1] = 0; R[2] = 50; R[8] = (uint64_t)(uintptr_t)&dword;
    ss_imp_acmMetrics();
    CHECK(R[0] == 0u && dword == 18u);
}

static void test_crypt(void)
{
    uint64_t prov = 0, hash = 0;
    uint8_t buf[32];
    uint32_t len = sizeof buf;
    static const char msg[] = "abc";

    /* CryptAcquireContextA: NULL phProv is ERROR_INVALID_PARAMETER (87); a named container is NTE_KEYSET_NOT_DEF (0x80090019) */
    R[1] = 0; R[2] = 0; R[8] = 0; R[9] = 1;
    call_frame(CRYPT_VERIFYCONTEXT_);
    ss_imp_CryptAcquireContextA();
    CHECK(R[0] == 0u);
    expect_last_error(87u);
    R[1] = (uint64_t)(uintptr_t)&prov; R[2] = (uint64_t)(uintptr_t)"named"; R[8] = 0; R[9] = 1;
    call_frame(CRYPT_VERIFYCONTEXT_);
    ss_imp_CryptAcquireContextA();
    CHECK(R[0] == 0u);
    expect_last_error(0x80090019u);
    R[1] = (uint64_t)(uintptr_t)&prov; R[2] = 0; R[8] = 0; R[9] = 1;
    call_frame(CRYPT_VERIFYCONTEXT_);
    ss_imp_CryptAcquireContextA();
    CHECK(R[0] == 1u && prov != 0u);

    /* CryptCreateHash: an ALG_ID other than CALG_MD5 is NTE_BAD_ALGID (0x80090008) */
    R[1] = prov; R[2] = 0x800Eu; R[8] = 0; R[9] = 0;
    call_frame((uint64_t)(uintptr_t)&hash);
    ss_imp_CryptCreateHash();
    CHECK(R[0] == 0u);
    expect_last_error(0x80090008u);
    R[1] = prov; R[2] = 0x8003u; R[8] = 0; R[9] = 0;
    call_frame((uint64_t)(uintptr_t)&hash);
    ss_imp_CryptCreateHash();
    CHECK(R[0] == 1u && hash != 0u);

    /* CryptHashData: a NULL data pointer with a length is ERROR_INVALID_PARAMETER; dwFlags other than 0 is NTE_BAD_FLAGS (0x80090009) */
    R[1] = hash; R[2] = 0; R[8] = 3; R[9] = 0;
    ss_imp_CryptHashData();
    CHECK(R[0] == 0u);
    expect_last_error(87u);
    R[1] = hash; R[2] = (uint64_t)(uintptr_t)msg; R[8] = 3; R[9] = 1;
    ss_imp_CryptHashData();
    CHECK(R[0] == 0u);
    expect_last_error(0x80090009u);
    R[1] = hash; R[2] = (uint64_t)(uintptr_t)msg; R[8] = 3; R[9] = 0;
    ss_imp_CryptHashData();
    CHECK(R[0] == 1u);

    /* CryptGetHashParam: an unknown dwParam is NTE_BAD_TYPE (0x8009000A); a NULL length is ERROR_INVALID_PARAMETER */
    R[1] = hash; R[2] = 99; R[8] = (uint64_t)(uintptr_t)buf; R[9] = (uint64_t)(uintptr_t)&len;
    call_frame(0);
    ss_imp_CryptGetHashParam();
    CHECK(R[0] == 0u);
    expect_last_error(0x8009000Au);
    R[1] = hash; R[2] = 2; R[8] = (uint64_t)(uintptr_t)buf; R[9] = 0;
    call_frame(0);
    ss_imp_CryptGetHashParam();
    CHECK(R[0] == 0u);
    expect_last_error(87u);

    /* a handle this file did not issue is a bad handle (FALSE, NTE_BAD_HASH) and not a stop */
    R[1] = 0x12345u;
    ss_imp_CryptDestroyHash();
    CHECK(R[0] == 0u);
    expect_last_error(0x80090002u);
}

static void test_vmap(void)
{
    uint8_t mbi[SS_MBI_SIZE];
    uint32_t old = 0;

    /* VirtualQuery: a dwLength below MEMORY_BASIC_INFORMATION and a NULL buffer are ERROR_INVALID_PARAMETER (87) and return 0 */
    R[1] = REG_BASE; R[2] = (uint64_t)(uintptr_t)mbi; R[8] = 8;
    ss_imp_VirtualQuery();
    CHECK(R[0] == 0u);
    expect_last_error(87u);
    R[1] = REG_BASE; R[2] = 0; R[8] = SS_MBI_SIZE;
    ss_imp_VirtualQuery();
    CHECK(R[0] == 0u);
    expect_last_error(87u);

    /* VirtualProtect: a protection that is not one of the six, a zero size, a NULL old-protection pointer and an address no region holds */
    R[1] = REG_BASE; R[2] = SS_PAGE_SIZE; R[8] = 0x100u; R[9] = (uint64_t)(uintptr_t)&old;
    call_frame(0);
    ss_imp_VirtualProtect();
    CHECK(R[0] == 0u);
    expect_last_error(87u);
    R[1] = REG_BASE; R[2] = 0; R[8] = 2u; R[9] = (uint64_t)(uintptr_t)&old;
    ss_imp_VirtualProtect();
    CHECK(R[0] == 0u);
    expect_last_error(87u);
    R[1] = UNTRACKED; R[2] = SS_PAGE_SIZE; R[8] = 4u; R[9] = (uint64_t)(uintptr_t)&old;
    ss_imp_VirtualProtect();
    CHECK(R[0] == 0u);
    expect_last_error(50u);
    CHECK(set_calls == 0u);

    /* a committed page of a region is changed: the old protection is stored and the change is passed on */
    R[1] = REG_BASE; R[2] = SS_PAGE_SIZE; R[8] = 2u; R[9] = (uint64_t)(uintptr_t)&old;
    ss_imp_VirtualProtect();
    CHECK(R[0] == 1u && old == 4u);
    CHECK(set_calls == 1u && set_from == REG_BASE && set_to == REG_BASE + SS_PAGE_SIZE && set_prot == 2u);

    /* OpenFileMappingW: a NULL lpName is ERROR_INVALID_PARAMETER (87) and NULL */
    R[8] = 0;
    ss_imp_OpenFileMappingW();
    CHECK(R[0] == 0u);
    expect_last_error(87u);

    /* CreateFileMappingW: an anonymous object of size 0 is NULL and ERROR_INVALID_PARAMETER (87), the code an assumption; this is the first request
     * of CreateFileMappingW that warns, so its line is the one ss_warn_once prints (later requests of the same API print nothing) */
    R[1] = UINT64_C(0xFFFFFFFFFFFFFFFF); R[2] = 0; R[8] = 0x04u; R[9] = 0;
    call_frame(0);
    frame[6] = 0;
    ss_imp_CreateFileMappingW();
    CHECK(R[0] == 0u);
    expect_last_error(87u);
    /* CreateFileMappingW (PAGE_READONLY) with a maximum size of 32 above the 16 bytes of the file: NULL and ERROR_INVALID_PARAMETER (87), an assumption */
    R[1] = READ_ONLY_FILE; R[2] = 0; R[8] = 0x02u; R[9] = 0;
    call_frame(32);
    frame[6] = 0;
    ss_imp_CreateFileMappingW();
    CHECK(R[0] == 0u);
    expect_last_error(87u);
    /* CreateFileMappingW: a named object, a SEC_* attribute and a security descriptor are not implemented: NULL and ERROR_NOT_SUPPORTED (50) */
    R[1] = UINT64_C(0xFFFFFFFFFFFFFFFF); R[2] = 0; R[8] = 0x04u; R[9] = 0;
    call_frame(SS_PAGE_SIZE);
    frame[6] = (uint64_t)(uintptr_t)&old;
    ss_imp_CreateFileMappingW();
    CHECK(R[0] == 0u);
    expect_last_error(50u);
    R[1] = UINT64_C(0xFFFFFFFFFFFFFFFF); R[2] = 0; R[8] = 0x01000004u; R[9] = 0;
    call_frame(SS_PAGE_SIZE);
    frame[6] = 0;
    ss_imp_CreateFileMappingW();
    CHECK(R[0] == 0u);
    expect_last_error(50u);
    R[1] = UINT64_C(0xFFFFFFFFFFFFFFFF); R[2] = (uint64_t)(uintptr_t)&old; R[8] = 0x04u; R[9] = 0;
    call_frame(SS_PAGE_SIZE);
    frame[6] = 0;
    ss_imp_CreateFileMappingW();
    CHECK(R[0] == 0u);
    expect_last_error(50u);
    /* CreateFileMappingW (PAGE_READONLY) on a file handle without read access: NULL and ERROR_ACCESS_DENIED (5), the code an assumption */
    last_error = 0;
    R[1] = WRITE_ONLY_FILE; R[2] = 0; R[8] = 0x02u; R[9] = 0;
    call_frame(0);
    ss_imp_CreateFileMappingW();
    CHECK(R[0] == 0u);
    expect_last_error(5u);
}

/* ss_ole.c looks up CLSID keys (reg_has_key): the virtual registry is empty here, so a lookup answers ERROR_FILE_NOT_FOUND */
void ss_imp_RegOpenKeyExW(void) { R[0] = 2u; }
void ss_imp_RegCloseKey(void) { R[0] = 0; }

void ss_imp_GetEnvironmentVariableW(void);
void ss_imp_SetEnvironmentVariableW(void);
void ss_imp_ExpandEnvironmentStringsW(void);
void ss_imp_FreeEnvironmentStringsW(void);
void ss_imp_GetStartupInfoW(void);
void ss_imp_GetComputerNameExW(void);
void ss_imp_SHGetFolderPathW(void);

/* Issue #3046: the environment requests the pages define as failures return their failure value (the first is the one the warning
 * lines of win32_nonfatal_policy.rs check, so each API's first call is its warning) */
static void test_env(void)
{
    uint16_t out[64];
    uint8_t path[SS_PAGE_SIZE];
    size_t i;
    uint16_t name_nul_eq[] = u"a=b";
    uint16_t src_bad[] = u"%abc";
    uint16_t src_ok[] = u"%SystemRoot%";
    uint16_t sysroot[] = u"SystemRoot";
    uint16_t unset[] = u"NO_SUCH_VARIABLE_3046";

    /* GetEnvironmentVariableW: a NULL name is ERROR_INVALID_PARAMETER (87); a name with '=' names no variable: ERROR_ENVVAR_NOT_FOUND (203) */
    R[1] = 0; R[2] = (uint64_t)(uintptr_t)out; R[8] = 64;
    ss_imp_GetEnvironmentVariableW();
    CHECK(R[0] == 0u);
    expect_last_error(87u);
    R[1] = (uint64_t)(uintptr_t)name_nul_eq; R[2] = (uint64_t)(uintptr_t)out; R[8] = 64;
    ss_imp_GetEnvironmentVariableW();
    CHECK(R[0] == 0u);
    expect_last_error(203u);
    /* a found name with a NULL buffer too small for the value: the required size comes back, nothing is written, and a NULL buffer that would hold it is ERROR_INVALID_PARAMETER */
    R[1] = (uint64_t)(uintptr_t)sysroot; R[2] = 0; R[8] = 0;
    ss_imp_GetEnvironmentVariableW();
    CHECK(R[0] == strlen(SS_VIRTUAL_WINDOWS_DIR) + 1u);
    R[1] = (uint64_t)(uintptr_t)sysroot; R[2] = 0; R[8] = 1000;
    ss_imp_GetEnvironmentVariableW();
    CHECK(R[0] == 0u);
    expect_last_error(87u);

    /* ExpandEnvironmentStringsW: a NULL source, lpSrc == lpDst, a NULL lpDst with nSize > 0, and a '%' the page does not define are ERROR_INVALID_PARAMETER (87) */
    R[1] = 0; R[2] = (uint64_t)(uintptr_t)out; R[8] = 64;
    ss_imp_ExpandEnvironmentStringsW();
    CHECK(R[0] == 0u);
    expect_last_error(87u);
    R[1] = (uint64_t)(uintptr_t)out; R[2] = (uint64_t)(uintptr_t)out; R[8] = 64;
    ss_imp_ExpandEnvironmentStringsW();
    CHECK(R[0] == 0u);
    expect_last_error(87u);
    R[1] = (uint64_t)(uintptr_t)src_ok; R[2] = 0; R[8] = 64;
    ss_imp_ExpandEnvironmentStringsW();
    CHECK(R[0] == 0u);
    expect_last_error(87u);
    R[1] = (uint64_t)(uintptr_t)src_bad; R[2] = (uint64_t)(uintptr_t)out; R[8] = 64;
    ss_imp_ExpandEnvironmentStringsW();
    CHECK(R[0] == 0u);
    expect_last_error(87u);
    R[1] = (uint64_t)(uintptr_t)src_ok; R[2] = (uint64_t)(uintptr_t)out; R[8] = 64;
    ss_imp_ExpandEnvironmentStringsW();
    CHECK(R[0] == strlen(SS_VIRTUAL_WINDOWS_DIR) + 1u);
    for (i = 0; i < strlen(SS_VIRTUAL_WINDOWS_DIR); i++) CHECK(out[i] == (uint8_t)SS_VIRTUAL_WINDOWS_DIR[i]);
    CHECK(out[strlen(SS_VIRTUAL_WINDOWS_DIR)] == 0u);

    /* SetEnvironmentVariableW: a NULL name is ERROR_INVALID_PARAMETER (87); deleting a variable that is not there succeeds and changes nothing */
    R[1] = 0; R[2] = 0;
    ss_imp_SetEnvironmentVariableW();
    CHECK(R[0] == 0u);
    expect_last_error(87u);
    R[1] = (uint64_t)(uintptr_t)unset; R[2] = 0;
    ss_imp_SetEnvironmentVariableW();
    CHECK(R[0] == 1u);

    /* FreeEnvironmentStringsW: a pointer GetEnvironmentStringsW did not return is FALSE with ERROR_INVALID_PARAMETER (87) */
    R[1] = 0x1234u;
    ss_imp_FreeEnvironmentStringsW();
    CHECK(R[0] == 0u);
    expect_last_error(87u);

    /* GetStartupInfoW: a NULL structure pointer writes nothing and returns */
    R[1] = 0;
    ss_imp_GetStartupInfoW();

    /* GetComputerNameExW: NameType 2 (a DNS domain) is the page's undefined case: FALSE with ERROR_NOT_SUPPORTED (50) */
    R[1] = 2; R[2] = (uint64_t)(uintptr_t)out; R[8] = 64;
    ss_imp_GetComputerNameExW();
    CHECK(R[0] == 0u);
    expect_last_error(50u);

    /* SHGetFolderPathW: a CSIDL the runtime does not answer and a non-NULL hToken are E_INVALIDARG (0x80070057) and the last error is kept */
    R[1] = 0; R[2] = 0x7fu; R[8] = 0; R[9] = 0;
    call_frame((uint64_t)(uintptr_t)path);
    ss_imp_SHGetFolderPathW();
    CHECK(R[0] == 0x80070057u);
    R[1] = 0; R[2] = 0x14u; R[8] = 1; R[9] = 0;
    call_frame((uint64_t)(uintptr_t)path);
    ss_imp_SHGetFolderPathW();
    CHECK(R[0] == 0x80070057u);
    R[1] = 0; R[2] = 0x14u; R[8] = 0; R[9] = 0;
    call_frame((uint64_t)(uintptr_t)path);
    ss_imp_SHGetFolderPathW();
    CHECK(R[0] == 0u);
}

void ss_imp_CoInitialize(void);
void ss_imp_CoUninitialize(void);
void ss_imp_SHGetSpecialFolderLocation(void);
void ss_imp_ILCreateFromPathW(void);
void ss_imp_IsEqualGUID(void);
void ss_imp_StringFromGUID2(void);
void ss_imp_StringFromCLSID(void);
void ss_imp_CLSIDFromString(void);
void ss_imp_CoCreateInstance(void);
void ss_imp_SHChangeNotifyRegister(void);
uint32_t ss_ole_com_depth(void);

/* Issue #3046: the ole32 requests the pages define as failures (a NULL argument, an unsupported flag or string form) return the
 * failure value; the run goes on. The guest buffers are host memory here. */
static void test_ole(void)
{
    uint64_t pidl_slot = 0, frame_buf[8];
    uint8_t guid[16];
    uint16_t str[40];

    /* CoInitialize: a non-NULL pvReserved is E_INVALIDARG and changes no count; the NULL call initializes */
    R[1] = 1;
    ss_imp_CoInitialize();
    CHECK(R[0] == 0x80070057u);
    CHECK(ss_ole_com_depth() == 0u);
    R[1] = 0;
    ss_imp_CoInitialize();
    CHECK(R[0] == 0u && ss_ole_com_depth() == 1u);
    ss_imp_CoUninitialize();

    /* SHGetSpecialFolderLocation: a non-NULL hwnd, a CSIDL the runtime does not answer and a NULL ppidl are E_INVALIDARG (0x80070057) */
    R[1] = 1; R[2] = 0x14u; R[8] = (uint64_t)(uintptr_t)&pidl_slot;
    ss_imp_SHGetSpecialFolderLocation();
    CHECK(R[0] == 0x80070057u);
    R[1] = 0; R[2] = 0x7fu; R[8] = (uint64_t)(uintptr_t)&pidl_slot;
    ss_imp_SHGetSpecialFolderLocation();
    CHECK(R[0] == 0x80070057u && pidl_slot == 0u);
    R[1] = 0; R[2] = 0x14u; R[8] = 0;
    ss_imp_SHGetSpecialFolderLocation();
    CHECK(R[0] == 0x80070057u);
    R[1] = 0; R[2] = 0x14u; R[8] = (uint64_t)(uintptr_t)&pidl_slot;
    ss_imp_SHGetSpecialFolderLocation();
    CHECK(R[0] == 0u && pidl_slot != 0u);

    /* ILCreateFromPathW: a NULL path gives NULL with ERROR_INVALID_PARAMETER (87) */
    R[1] = 0;
    ss_imp_ILCreateFromPathW();
    CHECK(R[0] == 0u);
    expect_last_error(87u);

    /* IsEqualGUID: a NULL argument is FALSE; StringFromGUID2: a NULL pointer writes no characters and returns 0 */
    memset(guid, 0, sizeof guid);
    R[1] = 0; R[2] = (uint64_t)(uintptr_t)guid;
    ss_imp_IsEqualGUID();
    CHECK(R[0] == 0u);
    R[1] = 0; R[2] = (uint64_t)(uintptr_t)str; R[8] = 40;
    ss_imp_StringFromGUID2();
    CHECK(R[0] == 0u);

    /* StringFromCLSID: a NULL CLSID is E_INVALIDARG; CLSIDFromString: a string that is not a braced GUID (a ProgID) is E_NOTIMPL (0x80004001) */
    R[1] = 0; R[2] = (uint64_t)(uintptr_t)&pidl_slot;
    ss_imp_StringFromCLSID();
    CHECK(R[0] == 0x80070057u);
    R[1] = (uint64_t)(uintptr_t)u"abc"; R[2] = (uint64_t)(uintptr_t)guid;
    ss_imp_CLSIDFromString();
    CHECK(R[0] == 0x800401F3u);

    /* CoCreateInstance: a NULL CLSID is E_INVALIDARG and a NULL ppv is E_POINTER (0x80004003) */
    R[1] = 0;
    pidl_slot = 0x1234u;
    memset(frame_buf, 0, sizeof frame_buf);
    frame_buf[5] = (uint64_t)(uintptr_t)&pidl_slot;
    R[4] = (uint64_t)(uintptr_t)frame_buf;
    ss_imp_CoCreateInstance();
    CHECK(R[0] == 0x80070057u && pidl_slot == 0u);
    R[1] = (uint64_t)(uintptr_t)guid;
    frame_buf[5] = 0;
    ss_imp_CoCreateInstance();
    CHECK(R[0] == 0x80004003u);

    /* SHChangeNotifyRegister: a cEntries other than 1 and a NULL pshcne are invalid parameters: 0 (arguments 5 and 6 of the frame) */
    memset(frame_buf, 0, sizeof frame_buf);
    frame_buf[5] = 2u;
    R[4] = (uint64_t)(uintptr_t)frame_buf;
    R[1] = 0; R[2] = 1; R[8] = 0; R[9] = 0;
    ss_imp_SHChangeNotifyRegister();
    CHECK(R[0] == 0u);
    frame_buf[5] = 1u;
    frame_buf[6] = 0;
    ss_imp_SHChangeNotifyRegister();
    CHECK(R[0] == 0u);
}

void ss_imp_SysReAllocStringLen(void);
void ss_imp_VariantInit(void);
void ss_imp_VariantClear(void);
void ss_imp_VariantCopy(void);
void ss_imp_GetErrorInfo(void);
void ss_imp_SafeArrayGetElemsize(void);
void ss_imp_SafeArrayCreate(void);
void ss_imp_SafeArrayAccessData(void);
void ss_imp_SafeArrayUnaccessData(void);
void ss_imp_SafeArrayGetElement(void);
void ss_imp_VariantCopyInd(void);

/* a 24-byte VARIANT: vt at offset 0, the value at offset 8 */
static void var_put(uint64_t at, uint16_t vt, uint64_t val)
{
    memset((void *)(uintptr_t)at, 0, 24);
    memcpy((void *)(uintptr_t)at, &vt, 2);
    memcpy((void *)(uintptr_t)(at + 8), &val, 8);
}

/* the vt field and the 8 bytes at offset 8 of a VARIANT at `at` */
static uint16_t var_vt(uint64_t at)
{
    uint16_t vt;

    memcpy(&vt, (const void *)(uintptr_t)at, 2);
    return vt;
}

static uint64_t var_word(uint64_t at)
{
    uint64_t w;

    memcpy(&w, (const void *)(uintptr_t)(at + 8), 8);
    return w;
}

/* the element data of a one-dimensional safe array, through SafeArrayAccessData and SafeArrayUnaccessData */
static uint64_t sa_data(uint64_t psa)
{
    uint64_t data = 0;

    R[1] = psa; R[2] = (uint64_t)(uintptr_t)&data;
    ss_imp_SafeArrayAccessData();
    CHECK(R[0] == 0u);
    R[1] = psa;
    ss_imp_SafeArrayUnaccessData();
    CHECK(R[0] == 0u);
    return data;
}

/* Issue #3046: the oleaut32 requests the pages define as failures (a NULL pointer, a dest equal to the source, a reserved flag, an
 * unknown element type) return the failure value; the run goes on. */
static void test_oleaut(void)
{
    uint64_t var[3], dv[3], bounds[1], slot = 0;

    /* SysReAllocStringLen: a NULL pbstr is FALSE */
    R[1] = 0; R[2] = 0; R[8] = 0;
    ss_imp_SysReAllocStringLen();
    CHECK(R[0] == 0u);

    /* VariantInit: a NULL pvarg writes nothing and returns */
    R[1] = 0;
    ss_imp_VariantInit();

    /* VariantCopy: dest equal to src is E_INVALIDARG and nothing is cleared */
    memset(var, 0, sizeof var);
    R[1] = (uint64_t)(uintptr_t)var; R[2] = (uint64_t)(uintptr_t)var;
    ss_imp_VariantCopy();
    CHECK(R[0] == 0x80070057u);

    /* VariantClear: a VT_ARRAY | VT_I4 variant with a NULL parray is E_INVALIDARG */
    memset(var, 0, sizeof var);
    var[0] = 0x2003u;
    R[1] = (uint64_t)(uintptr_t)var;
    ss_imp_VariantClear();
    CHECK(R[0] == 0x80070057u);

    /* GetErrorInfo: dwReserved other than 0 and a NULL pperrinfo are E_INVALIDARG; a zero reserved with a pointer is S_FALSE */
    R[1] = 1; R[2] = (uint64_t)(uintptr_t)&slot;
    ss_imp_GetErrorInfo();
    CHECK(R[0] == 0x80070057u);
    R[1] = 0; R[2] = 0;
    ss_imp_GetErrorInfo();
    CHECK(R[0] == 0x80070057u);
    R[1] = 0; R[2] = (uint64_t)(uintptr_t)&slot;
    ss_imp_GetErrorInfo();
    CHECK(R[0] == 1u && slot == 0u);

    /* SafeArrayGetElemsize: a NULL array is 0; SafeArrayCreate: a VT_RECORD element and several dimensions are NULL */
    R[1] = 0;
    ss_imp_SafeArrayGetElemsize();
    CHECK(R[0] == 0u);
    bounds[0] = 1u;
    R[1] = 36u; R[2] = 1u; R[8] = (uint64_t)(uintptr_t)bounds;
    ss_imp_SafeArrayCreate();
    CHECK(R[0] == 0u);
    R[1] = 3u; R[2] = 2u; R[8] = (uint64_t)(uintptr_t)bounds;
    ss_imp_SafeArrayCreate();
    CHECK(R[0] == 0u);

    /* SafeArrayCreate: a zero cElements is NULL */
    bounds[0] = 0u;
    R[1] = 3u; R[2] = 1u; R[8] = (uint64_t)(uintptr_t)bounds;
    ss_imp_SafeArrayCreate();
    CHECK(R[0] == 0u);

    /* VariantClear: VT_RECORD needs IRecordInfo and is DISP_E_BADVARTYPE (0x80020008) */
    memset(var, 0, sizeof var);
    var[0] = 36u;
    R[1] = (uint64_t)(uintptr_t)var;
    ss_imp_VariantClear();
    CHECK(R[0] == 0x80020008u);

    /* VariantCopyInd: a VT_BYREF | VT_I4 variant with a NULL pointer is E_INVALIDARG */
    memset(var, 0, sizeof var);
    memset(dv, 0, sizeof dv);
    var[0] = 0x4003u;
    R[1] = (uint64_t)(uintptr_t)dv;
    R[2] = (uint64_t)(uintptr_t)var;
    ss_imp_VariantCopyInd();
    CHECK(R[0] == 0x80070057u);

    /* SafeArrayGetElement: an element VARIANT of VT_ARRAY | VT_VARIANT whose nested array has a second element of VARTYPE 29
     * (VT_USERDEFINED, which no VARIANT has) is not copied. The copy of the first element is released, DISP_E_BADVARTYPE is
     * returned, pv is not written and the source array is unchanged. Made valid, the same element is copied and released. */
    {
        uint64_t b2[1] = { 2u }, b1[1] = { 1u }, inner, outer, idata, odata, copy, copy_pv[3] = { 0, 0, 0 };
        int32_t idx = 0;

        R[1] = 12u; R[2] = 1u; R[8] = (uint64_t)(uintptr_t)b2;
        ss_imp_SafeArrayCreate();
        CHECK(R[0] != 0u);
        inner = R[0];
        idata = sa_data(inner);
        var_put(idata, 3u, 7u);
        var_put(idata + 24u, 29u, 0u);

        R[1] = 12u; R[2] = 1u; R[8] = (uint64_t)(uintptr_t)b1;
        ss_imp_SafeArrayCreate();
        CHECK(R[0] != 0u);
        outer = R[0];
        odata = sa_data(outer);
        var_put(odata, 0x200Cu, inner);

        R[1] = outer; R[2] = (uint64_t)(uintptr_t)&idx; R[8] = (uint64_t)(uintptr_t)copy_pv;
        ss_imp_SafeArrayGetElement();
        CHECK(R[0] == 0x80020008u);
        CHECK(var_vt((uint64_t)(uintptr_t)copy_pv) == 0u);
        CHECK(var_vt(idata) == 3u && var_word(idata) == 7u);

        var_put(idata + 24u, 3u, 9u);
        R[1] = outer; R[2] = (uint64_t)(uintptr_t)&idx; R[8] = (uint64_t)(uintptr_t)copy_pv;
        ss_imp_SafeArrayGetElement();
        CHECK(R[0] == 0u);
        CHECK(var_vt((uint64_t)(uintptr_t)copy_pv) == 0x200Cu);
        copy = copy_pv[1];
        CHECK(copy != 0u && copy != inner);
        R[1] = (uint64_t)(uintptr_t)copy_pv;
        ss_imp_VariantClear();
        CHECK(R[0] == 0u);
    }
}

/* ss_gdi.c is linked without the DC and window modules. The tests below do not reach them; a call would stop the harness here.
 * The one exception is live_screen_dc: a DC of the entire screen with no window table linked (ss_win_dc_query is weak and unset), whose target is refused. */
#define NOT_LINKED(name) void name(void) { fprintf(stderr, "FAIL harness: %s is not linked into this harness\n", #name); exit(1); }
static uint64_t live_screen_dc;
int ss_gdc_is_live(uint64_t h) { return live_screen_dc != 0 && h == live_screen_dc; }
int ss_gdc_dc_info(uint64_t h, ss_gdc_info *out)
{
    if (!ss_gdc_is_live(h)) return 0;
    memset(out, 0, sizeof *out);
    out->kind = SS_GDC_K_SCREEN;
    return 1;
}
NOT_LINKED(ss_win_api_trace_on)

void ss_imp_BitBlt(void);
void ss_imp_StretchBlt(void);
void ss_imp_StretchDIBits(void);
void ss_imp_PatBlt(void);
void ss_imp_CreateHalftonePalette(void);
void ss_imp_DeleteDC(void);
void ss_imp_CreateCompatibleDC(void);
void ss_imp_CreateBitmap(void);
void ss_imp_GetObjectW(void);
void ss_imp_GetBitmapBits(void);
void ss_imp_SetBitmapBits(void);
void ss_imp_GetDIBits(void);
void ss_imp_SetDIBits(void);
void ss_imp_UnrealizeObject(void);
void ss_imp_GetIconInfo(void);
void ss_imp_SelectObject(void);
void ss_imp_CreatePen(void);
void ss_imp_CreatePenIndirect(void);
void ss_imp_CreateSolidBrush(void);
void ss_imp_CreateBrushIndirect(void);
void ss_imp_SetTextColor(void);
void ss_imp_SelectPalette(void);
void ss_imp_CreateCompatibleBitmap(void);
void ss_imp_CreateRectRgn(void);
void ss_imp_GetClipRgn(void);
void ss_imp_ExtSelectClipRgn(void);
void ss_imp_IntersectClipRect(void);
void ss_imp_ExcludeClipRect(void);

/* a BITMAPINFOHEADER of 40 bytes with one plane, BI_RGB: biSize, biWidth, biHeight, biBitCount */
static void bmih_set(uint32_t bmi[10], uint32_t size, uint32_t width, int32_t height, uint16_t bpp)
{
    memset(bmi, 0, 40);
    bmi[0] = size;
    bmi[1] = width;
    bmi[2] = (uint32_t)height;
    ((uint16_t *)bmi)[6] = 1;
    ((uint16_t *)bmi)[7] = bpp;
}

static void call_getdibits(uint64_t hbm, uint64_t bits, uint32_t *bmi, uint64_t usage)
{
    R[1] = 0; R[2] = hbm; R[8] = 0; R[9] = 1; call_frame(bits);
    frame[6] = (uint64_t)(uintptr_t)bmi;
    frame[7] = usage;
    ss_imp_GetDIBits();
}

static void test_gdi_rop(void)
{
    static const struct { void (*call)(void); unsigned rop_arg; } cases[] = {
        { ss_imp_BitBlt, 9 }, { ss_imp_StretchBlt, 11 }, { ss_imp_StretchDIBits, 13 }, { ss_imp_PatBlt, 6 },
    };
    uint64_t dc;
    uint32_t bmi[10], pixel = 0;

    R[1] = 0;
    ss_imp_CreateCompatibleDC();
    CHECK(R[0] != 0u);
    dc = R[0];
    bmih_set(bmi, 40, 1, 1, 24);

    for (unsigned i = 0; i < sizeof cases / sizeof cases[0]; ++i) {
        R[1] = dc; R[2] = 0; R[8] = 0; R[9] = 1; call_frame(1);
        if (cases[i].rop_arg == 13) {
            frame[8] = frame[9] = 1;
            frame[10] = (uint64_t)(uintptr_t)&pixel;
            frame[11] = (uint64_t)(uintptr_t)bmi;
        } else if (cases[i].rop_arg != 6) {
            frame[6] = dc;
            frame[9] = frame[10] = 1;
        }
        frame[cases[i].rop_arg] = 0x00CC0021u; /* not SRCCOPY: its low word must be 0x0020 */
        for (unsigned attempt = 0; attempt < 2; ++attempt) {
            last_error = 0;
            R[0] = 1;
            cases[i].call();
            CHECK(R[0] == 0u);
            expect_last_error(87u);
        }
    }

    /* PatBlt also rejects a known ROP that requires a source rectangle. */
    last_error = 0;
    R[1] = dc; R[2] = 0; R[8] = 0; R[9] = 1; call_frame(1);
    frame[6] = 0x00CC0020u; /* SRCCOPY */
    R[0] = 1;
    ss_imp_PatBlt();
    CHECK(R[0] == 0u);
    expect_last_error(87u);
}

static void test_gdi(void)
{
    uint64_t bmp, icon_info_slot, brush, mdc;
    uint32_t bmi[10];
    uint8_t bits_buf[64];

    /* CreateBitmap: the monochrome cursor-mask form with no bits */
    R[1] = 1; R[2] = 1; R[8] = 1; R[9] = 1; call_frame(0);
    ss_imp_CreateBitmap();
    CHECK(R[0] != 0u);
    bmp = R[0];

    /* GetObjectW with a NULL pv: the page's byte count (BITMAP, 32), nothing is stored and the call succeeds */
    R[1] = bmp; R[2] = 32; R[8] = 0;
    ss_imp_GetObjectW();
    CHECK(R[0] == 32u);

    /* GetBitmapBits with a NULL buffer: zero and ERROR_INVALID_PARAMETER */
    last_error = 0;
    R[1] = bmp; R[2] = 4; R[8] = 0;
    ss_imp_GetBitmapBits();
    CHECK(R[0] == 0u);
    expect_last_error(87u);

    /* SetBitmapBits with a number never issued: zero and ERROR_INVALID_HANDLE (6), and its warning is the first SetBitmapBits line of the run.
     * GetBitmapBits with the same number: zero and ERROR_INVALID_HANDLE (6); its warning is not printed again */
    last_error = 0;
    R[1] = 0x1000; R[2] = 4; R[8] = (uint64_t)(uintptr_t)bits_buf;
    ss_imp_SetBitmapBits();
    CHECK(R[0] == 0u);
    expect_last_error(6u);
    last_error = 0;
    R[1] = 0x1000; R[2] = 4; R[8] = (uint64_t)(uintptr_t)bits_buf;
    ss_imp_GetBitmapBits();
    CHECK(R[0] == 0u);
    expect_last_error(6u);

    /* UnrealizeObject with a NULL handle: zero and ERROR_INVALID_HANDLE (6), and its warning is the first UnrealizeObject line of the run */
    last_error = 0;
    R[1] = 0;
    ss_imp_UnrealizeObject();
    CHECK(R[0] == 0u);
    expect_last_error(6u);

    /* CreateHalftonePalette with a NULL hdc: NULL and ERROR_INVALID_HANDLE (6). DeleteDC of a number never issued: 0 and ERROR_INVALID_HANDLE (6) */
    last_error = 0;
    R[1] = 0;
    ss_imp_CreateHalftonePalette();
    CHECK(R[0] == 0u);
    expect_last_error(6u);
    last_error = 0;
    R[1] = 0x1000;
    ss_imp_DeleteDC();
    CHECK(R[0] == 0u);
    expect_last_error(6u);

    /* GetDIBits with a NULL lpvBits and a biBitCount of 8: the colour table of the page is not modelled: zero and ERROR_NOT_SUPPORTED (50).
     * It is the first GetDIBits warning of the run, so its line is the one win32_nonfatal_policy.rs checks (ss_warn_once prints once per API) */
    last_error = 0;
    bmih_set(bmi, 40, 1, 1, 8);
    call_getdibits(bmp, 0, bmi, 0);
    CHECK(R[0] == 0u);
    expect_last_error(50u);

    /* GetDIBits with a NULL lpbmi: zero and ERROR_INVALID_PARAMETER (its warning is not printed again) */
    last_error = 0;
    R[1] = 0; R[2] = bmp; R[8] = 0; R[9] = 1; call_frame(0);
    ss_imp_GetDIBits();
    CHECK(R[0] == 0u);
    expect_last_error(87u);

    /* GetDIBits with DIB_PAL_COLORS, a core header (biSize 12), an 8-bit request with bits and a width the bitmap does not have: zero and ERROR_NOT_SUPPORTED (50) */
    last_error = 0;
    bmih_set(bmi, 40, 1, 1, 24);
    call_getdibits(bmp, (uint64_t)(uintptr_t)bits_buf, bmi, 1);
    CHECK(R[0] == 0u);
    expect_last_error(50u);
    last_error = 0;
    bmih_set(bmi, 12, 1, 1, 24);
    call_getdibits(bmp, (uint64_t)(uintptr_t)bits_buf, bmi, 0);
    CHECK(R[0] == 0u);
    expect_last_error(50u);
    last_error = 0;
    bmih_set(bmi, 40, 1, 1, 8);
    call_getdibits(bmp, (uint64_t)(uintptr_t)bits_buf, bmi, 0);
    CHECK(R[0] == 0u);
    expect_last_error(50u);
    last_error = 0;
    bmih_set(bmi, 40, 2, 1, 24);
    call_getdibits(bmp, (uint64_t)(uintptr_t)bits_buf, bmi, 0);
    CHECK(R[0] == 0u);
    expect_last_error(50u);

    /* SetDIBits with a NULL lpvBits and lpbmi: zero and ERROR_INVALID_PARAMETER (87), nothing is stored */
    last_error = 0;
    R[1] = 0; R[2] = bmp; R[8] = 0; R[9] = 1; call_frame(0);
    ss_imp_SetDIBits();
    CHECK(R[0] == 0u);
    expect_last_error(87u);

    /* SetDIBits with DIB_PAL_COLORS (iUsage 1) of a 24-bit DIB: the palette of the DC is not modelled, so zero and ERROR_NOT_SUPPORTED (50); the run goes on */
    last_error = 0;
    bmih_set(bmi, 40, 1, 1, 24);
    R[1] = 0; R[2] = bmp; R[8] = 0; R[9] = 1; call_frame((uint64_t)(uintptr_t)bits_buf);
    frame[6] = (uint64_t)(uintptr_t)bmi;
    frame[7] = 1;
    ss_imp_SetDIBits();
    CHECK(R[0] == 0u);
    expect_last_error(50u);

    /* GetDIBits and SetDIBits with a number never issued as the bitmap: zero and ERROR_INVALID_HANDLE (6); the buffers are not written */
    last_error = 0;
    bmih_set(bmi, 40, 1, 1, 24);
    call_getdibits(0x1000, (uint64_t)(uintptr_t)bits_buf, bmi, 0);
    CHECK(R[0] == 0u);
    expect_last_error(6u);
    last_error = 0;
    bmih_set(bmi, 40, 1, 1, 24);
    R[1] = 0; R[2] = 0x1000; R[8] = 0; R[9] = 1; call_frame((uint64_t)(uintptr_t)bits_buf);
    frame[6] = (uint64_t)(uintptr_t)bmi;
    frame[7] = 0;
    ss_imp_SetDIBits();
    CHECK(R[0] == 0u);
    expect_last_error(6u);

    /* GetIconInfo with a NULL piconinfo: zero and ERROR_INVALID_PARAMETER (the icon is not looked at) */
    last_error = 0;
    R[1] = bmp; R[2] = 0;
    ss_imp_GetIconInfo();
    CHECK(R[0] == 0u);
    expect_last_error(87u);

    /* GetIconInfo with a NULL hIcon: zero and ERROR_INVALID_HANDLE (the page names no code); piconinfo is not written */
    last_error = 0;
    icon_info_slot = 0x1234u;
    R[1] = 0; R[2] = (uint64_t)(uintptr_t)&icon_info_slot;
    ss_imp_GetIconInfo();
    CHECK(R[0] == 0u && icon_info_slot == 0x1234u);
    expect_last_error(6u);

    /* SelectObject with a NULL hdc or a NULL object: NULL (the page names NULL for an error, no code) */
    R[1] = 0; R[2] = bmp;
    ss_imp_SelectObject();
    CHECK(R[0] == 0u);
    R[1] = bmp; R[2] = 0;
    ss_imp_SelectObject();
    CHECK(R[0] == 0u);

    /* SetTextColor, SelectPalette and CreateCompatibleBitmap with a NULL hdc: CLR_INVALID or NULL, and ERROR_INVALID_HANDLE (6); the object is not looked at */
    last_error = 0;
    R[1] = 0; R[2] = 0x00FF0000u;
    ss_imp_SetTextColor();
    CHECK(R[0] == 0xFFFFFFFFu);
    expect_last_error(6u);
    last_error = 0;
    R[1] = 0; R[2] = bmp;
    ss_imp_SelectPalette();
    CHECK(R[0] == 0u);
    expect_last_error(6u);
    last_error = 0;
    R[1] = 0; ss_imp_CreateCompatibleDC();
    mdc = R[0];
    CHECK(mdc != 0u);
    last_error = 0;
    R[1] = mdc; R[2] = 0x1000;
    ss_imp_SelectPalette();
    CHECK(R[0] == 0u);
    expect_last_error(6u);
    last_error = 0;
    R[1] = 0; R[2] = 4; R[8] = 4;
    ss_imp_CreateCompatibleBitmap();
    CHECK(R[0] == 0u);
    expect_last_error(6u);

    /* BitBlt with a NULL hdc: zero and ERROR_INVALID_HANDLE (6); its warning line is the ROP one of test_gdi_rop (ss_warn_once prints once per API) */
    last_error = 0;
    R[1] = 0; R[2] = 0; R[8] = 0; R[9] = 1; call_frame(1);
    frame[6] = 0; frame[7] = 0; frame[8] = 0; frame[9] = 0x00CC0020u;
    R[0] = 1;
    ss_imp_BitBlt();
    CHECK(R[0] == 0u);
    expect_last_error(6u);

    /* CreatePenIndirect and CreateBrushIndirect with a NULL structure: NULL and ERROR_INVALID_PARAMETER */
    last_error = 0;
    R[1] = 0;
    ss_imp_CreatePenIndirect();
    CHECK(R[0] == 0u);
    expect_last_error(87u);
    last_error = 0;
    R[1] = 0;
    ss_imp_CreateBrushIndirect();
    CHECK(R[0] == 0u);
    expect_last_error(87u);

    /* CreatePen with a style the runtime does not answer (7): NULL and ERROR_NOT_SUPPORTED (50); PS_SOLID with width 1 is a pen */
    last_error = 0;
    R[1] = 7; R[2] = 1; R[8] = 0x0000FFu;
    ss_imp_CreatePen();
    CHECK(R[0] == 0u);
    expect_last_error(50u);
    R[1] = 0; R[2] = 1; R[8] = 0x0000FFu;
    ss_imp_CreatePen();
    CHECK(R[0] != 0u);

    /* CreateSolidBrush with a plain colour is a brush; a palette colour (high byte 1) is NULL and ERROR_NOT_SUPPORTED */
    R[1] = 0x00FF0000u;
    ss_imp_CreateSolidBrush();
    CHECK(R[0] != 0u);
    last_error = 0;
    R[1] = 0x01000001u;
    ss_imp_CreateSolidBrush();
    CHECK(R[0] == 0u);
    expect_last_error(50u);

    /* UnrealizeObject of a brush made by the guest: 1; of the bitmap (a kind the page gives no result for here): zero and ERROR_NOT_SUPPORTED (50) */
    R[1] = 0x00FF0000u;
    ss_imp_CreateSolidBrush();
    brush = R[0];
    CHECK(brush != 0u);
    last_error = 0;
    R[1] = brush;
    ss_imp_UnrealizeObject();
    CHECK(R[0] == 1u);
    last_error = 0;
    R[1] = bmp;
    ss_imp_UnrealizeObject();
    CHECK(R[0] == 0u);
    expect_last_error(50u);
}

/* The clip calls on a screen DC whose target is refused (no window table): each answers 0 with ERROR_NOT_SUPPORTED (50) and warns once
 * with its reason, and the clip of the DC is not changed: GetClipRgn then answers 0 (no application-defined region). */
static void test_gdi_clip_refused(void)
{
    uint64_t rgn, dc = SS_GDC_HANDLE_BASE + 4;

    live_screen_dc = dc;
    R[1] = 0; R[2] = 0; R[8] = 0; R[9] = 10;
    ss_imp_CreateRectRgn();
    CHECK(R[0] != 0u);
    rgn = R[0];

    last_error = 0;
    R[1] = dc; R[2] = rgn; R[8] = 1;   /* RGN_AND */
    ss_imp_ExtSelectClipRgn();
    CHECK(R[0] == 0u);
    expect_last_error(50u);

    last_error = 0;
    R[1] = dc; R[2] = 0; R[8] = 0; R[9] = 10; call_frame(10);
    ss_imp_IntersectClipRect();
    CHECK(R[0] == 0u);
    expect_last_error(50u);

    last_error = 0;
    R[1] = dc; R[2] = 0; R[8] = 0; R[9] = 10; call_frame(10);
    ss_imp_ExcludeClipRect();
    CHECK(R[0] == 0u);
    expect_last_error(50u);

    R[1] = dc; R[2] = rgn;
    ss_imp_GetClipRgn();
    CHECK(R[0] == 0u);
    live_screen_dc = 0;
}

int main(void)
{
    test_winmm();
    test_crypt();
    test_vmap();
    test_env();
    test_ole();
    test_oleaut();
    test_gdi_rop();
    test_gdi();
    test_gdi_clip_refused();
    printf("OK\n");
    return 0;
}
