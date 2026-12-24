/* Issue #2742: the answers of runtime/ss_wall_pathcch.c and runtime/ss_wall_py312.c, run natively (as net_walls_harness.c does for ss_wall_net.c). The guest
 * addresses are real pointers (the native ss_addr is a cast); SetLastError is recorded here; RegCreateKeyExW is a stub that records its arguments and writes
 * a handle to phkResult. py312_walls.rs compiles this file with the two runtime files. */
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_imports.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

#define S_OK 0u
#define E_INVALIDARG 0x80070057u
#define E_NOTIMPL 0x80004001u
#define STRSAFE_E_INSUFFICIENT_BUFFER 0x8007007Au
#define ERROR_CALL_NOT_IMPLEMENTED 120u
#define ERROR_INVALID_HANDLE 6u
#define ERROR_INVALID_PARAMETER 87u
#define ERROR_NOT_ALL_ASSIGNED 1300u
#define ERROR_PRIVILEGE_NOT_HELD 1314u

void ss_imp_PathCchSkipRoot(void);
void ss_imp_PathCchCombineEx(void);
void ss_imp_AdjustTokenPrivileges(void);
void ss_imp_LookupPrivilegeValueA(void);
void ss_imp_RegConnectRegistryW(void);
void ss_imp_RegLoadKeyW(void);
void ss_imp_RegSaveKeyW(void);
void ss_imp_RegCreateKeyW(void);
void ss_imp_GetActiveProcessorCount(void);
void ss_imp_NeedCurrentDirectoryForExePathW(void);
void ss_imp_CancelIoEx(void);
void ss_imp_OpenProcess(void);
void ss_imp_CreateNamedPipeA(void);
void ss_imp_FindFirstVolumeW(void);
void ss_imp_CopyFile2(void);
void ss_imp_PssCaptureSnapshot(void);
void ss_imp_PssQuerySnapshot(void);
void ss_imp_DeleteProcThreadAttributeList(void);

uint64_t R[16];
static uint32_t last_error;

void ss_set_last_error(uint32_t code) { last_error = code; }
uint32_t ss_sys_nproc(void) { return 4; }

/* The arguments of the last RegCreateKeyExW call: rcx, rdx, r8, r9, then the stack arguments 5 to 9. */
static uint64_t rck[9];

void ss_imp_RegCreateKeyExW(void)
{
    int i;

    rck[0] = R[1];
    rck[1] = R[2];
    rck[2] = R[8];
    rck[3] = R[9];
    for (i = 4; i < 9; i++) rck[i] = ss_ld(R[4] + 0x28u + 8u * (uint64_t)(i - 4), 8);
    ss_st(rck[7], 8, 0x1234);
    R[0] = 0;
}

static uint64_t call(void (*f)(void), uint64_t a1, uint64_t a2)
{
    R[1] = a1;
    R[2] = a2;
    f();
    return R[0];
}

/* A wide string in one of 16 static buffers (the guest address of the copy). 0 for NULL. */
static uint16_t wbufs[16][300];
static unsigned wnext;

static uint64_t W(const char *s)
{
    uint16_t *b;
    size_t i;

    if (s == NULL) return 0;
    b = wbufs[wnext++ % 16];
    for (i = 0; s[i]; i++) b[i] = (uint16_t)(unsigned char)s[i];
    b[i] = 0;
    return (uint64_t)(uintptr_t)b;
}

/* PathCchSkipRoot: the offset of the root end in characters, or the HRESULT (in *hr). */
static uint64_t skip_root(const char *s, uint32_t *hr)
{
    uint64_t p = W(s), slot = 0;

    R[1] = p;
    R[2] = (uint64_t)(uintptr_t)&slot;
    ss_imp_PathCchSkipRoot();
    *hr = (uint32_t)R[0];
    if (*hr != S_OK) return 0;
    return (slot - p) / 2;
}

static uint32_t combine_flags(char *dst, size_t dst_size, uint64_t cch, const char *in, const char *more, uint32_t flags)
{
    static uint64_t stk[8];
    static uint16_t out[400];
    size_t i;

    memset(out, 0, sizeof out);
    memset(stk, 0, sizeof stk);
    stk[5] = flags;
    R[1] = (uint64_t)(uintptr_t)out;
    R[2] = cch;
    R[8] = W(in);
    R[9] = W(more);
    R[4] = (uint64_t)(uintptr_t)stk;
    ss_imp_PathCchCombineEx();
    if (dst_size > 0) {
        for (i = 0; i + 1 < dst_size && out[i]; i++) dst[i] = (char)out[i];
        dst[i < dst_size ? i : dst_size - 1] = 0;
    }
    return (uint32_t)R[0];
}

static uint32_t combine(char *dst, size_t dst_size, const char *in, const char *more)
{
    return combine_flags(dst, dst_size, 300, in, more, 0);
}

static void check_skip_root(void)
{
    uint32_t hr;

    CHECK(skip_root("C:\\Windows", &hr) == 3 && hr == S_OK);
    CHECK(skip_root("C:", &hr) == 2 && hr == S_OK);
    CHECK(skip_root("C:/x", &hr) == 3 && hr == S_OK);
    CHECK(skip_root("\\\\server\\share\\dir", &hr) == 15 && hr == S_OK);
    CHECK(skip_root("\\\\server\\share", &hr) == 14 && hr == S_OK);
    CHECK(skip_root("\\\\?\\C:\\x", &hr) == 7 && hr == S_OK);
    CHECK(skip_root("\\\\?\\UNC\\s\\h\\d", &hr) == 12 && hr == S_OK);
    CHECK(skip_root("\\dir", &hr) == 1 && hr == S_OK);
    CHECK(skip_root("dir", &hr) == 0 && hr == S_OK);
    skip_root("\\\\server", &hr);
    CHECK(hr == E_INVALIDARG);
    skip_root("\\\\", &hr);
    CHECK(hr == E_INVALIDARG);
    R[1] = 0;
    R[2] = (uint64_t)(uintptr_t)&hr;
    ss_imp_PathCchSkipRoot();
    CHECK((uint32_t)R[0] == E_INVALIDARG);
}

static void check_combine(void)
{
    char out[300];

    CHECK(combine(out, sizeof out, "C:\\a", "b") == S_OK && strcmp(out, "C:\\a\\b") == 0);
    CHECK(combine(out, sizeof out, "C:\\a\\", "b") == S_OK && strcmp(out, "C:\\a\\b") == 0);
    CHECK(combine(out, sizeof out, "C:\\a", "..\\b") == S_OK && strcmp(out, "C:\\b") == 0);
    CHECK(combine(out, sizeof out, "C:\\a\\b", ".\\c\\.\\d") == S_OK && strcmp(out, "C:\\a\\b\\c\\d") == 0);
    CHECK(combine(out, sizeof out, "C:\\a", "\\x") == S_OK && strcmp(out, "C:\\x") == 0);
    CHECK(combine(out, sizeof out, "C:\\a", "D:\\y") == S_OK && strcmp(out, "D:\\y") == 0);
    CHECK(combine(out, sizeof out, "C:\\a", "..\\..\\..\\z") == S_OK && strcmp(out, "C:\\z") == 0);
    CHECK(combine(out, sizeof out, "a\\b", "..\\c") == S_OK && strcmp(out, "a\\c") == 0);
    CHECK(combine(out, sizeof out, "a", "..\\..\\c") == S_OK && strcmp(out, "..\\c") == 0);
    CHECK(combine(out, sizeof out, NULL, NULL) == S_OK && strcmp(out, "\\") == 0);
    CHECK(combine(out, sizeof out, NULL, "C:\\m") == S_OK && strcmp(out, "C:\\m") == 0);
    CHECK(combine(out, sizeof out, "C:\\a", "") == S_OK && strcmp(out, "C:\\a") == 0);
    CHECK(combine_flags(out, sizeof out, 300, "C:\\a", "..\\b", 0x8u) == S_OK && strcmp(out, "C:\\a\\..\\b") == 0);
    CHECK(combine_flags(out, sizeof out, 4, "C:\\a\\b", "", 0) == STRSAFE_E_INSUFFICIENT_BUFFER);
    CHECK(combine_flags(out, sizeof out, 8, "C:\\a\\b", "", 0) == S_OK && strcmp(out, "C:\\a\\b") == 0);
    CHECK(combine_flags(out, sizeof out, 0, "C:\\a", "b", 0) == E_INVALIDARG);
    CHECK(combine_flags(out, sizeof out, 0x8001u, "C:\\a", "b", 0) == E_INVALIDARG);
    CHECK(combine_flags(out, sizeof out, 300, "C:\\a", "b", 0x10u) == E_NOTIMPL);
    CHECK(combine_flags(out, sizeof out, 300, "C:\\a", "b", 0x20u) == E_INVALIDARG);
    CHECK(combine(out, sizeof out, "\\\\server", "b") == S_OK && strcmp(out, "\\\\server\\b") == 0);
    CHECK(combine(out, sizeof out, "\\\\server", "") == E_INVALIDARG);
}

static void check_token_and_registry(void)
{
    uint64_t hk = 0, phk = (uint64_t)(uintptr_t)&hk;
    uint64_t sub = W("Software\\Probe");
    uint64_t guest_sp[8];

    R[1] = 7;
    R[2] = 1;
    R[8] = 0;
    ss_imp_AdjustTokenPrivileges();
    CHECK((uint32_t)R[0] == 1u && last_error == 0u);

    R[1] = 7;
    R[2] = 0;
    R[8] = 1;
    ss_imp_AdjustTokenPrivileges();
    CHECK((uint32_t)R[0] == 1u && last_error == ERROR_NOT_ALL_ASSIGNED);

    R[1] = 7;
    R[2] = 0;
    R[8] = 0;
    ss_imp_AdjustTokenPrivileges();
    CHECK((uint32_t)R[0] == 0u && last_error == ERROR_INVALID_PARAMETER);

    R[1] = 0x80000002u;
    R[2] = sub;
    R[8] = phk;
    R[4] = (uint64_t)(uintptr_t)guest_sp;
    ss_imp_RegCreateKeyW();
    CHECK((uint32_t)R[0] == 0u);
    CHECK(R[4] == (uint64_t)(uintptr_t)guest_sp);
    CHECK(rck[0] == 0x80000002u && rck[1] == sub && rck[2] == 0 && rck[3] == 0);
    CHECK(rck[4] == 0 && rck[5] == 0xF003Fu && rck[6] == 0 && rck[7] == phk && rck[8] == 0);
    CHECK(hk == 0x1234);

    CHECK(call(ss_imp_RegLoadKeyW, 0, 0) == ERROR_PRIVILEGE_NOT_HELD);
    CHECK(call(ss_imp_RegSaveKeyW, 0, 0) == ERROR_PRIVILEGE_NOT_HELD);
    CHECK(call(ss_imp_RegConnectRegistryW, 0, 0) == ERROR_CALL_NOT_IMPLEMENTED);
    CHECK(call(ss_imp_LookupPrivilegeValueA, 0, 0) == 0u && last_error == ERROR_CALL_NOT_IMPLEMENTED);
}

static void check_kernel32(void)
{
    CHECK(call(ss_imp_GetActiveProcessorCount, 0, 0) == 4u);
    CHECK(call(ss_imp_GetActiveProcessorCount, 0xFFFFu, 0) == 4u);
    CHECK(call(ss_imp_GetActiveProcessorCount, 1, 0) == 0u);

    CHECK(call(ss_imp_NeedCurrentDirectoryForExePathW, W("notepad.exe"), 0) == 1u);
    CHECK(call(ss_imp_NeedCurrentDirectoryForExePathW, W("bin\\x.exe"), 0) == 0u);
    CHECK(call(ss_imp_NeedCurrentDirectoryForExePathW, W("C:\\x.exe"), 0) == 0u);
    CHECK(call(ss_imp_NeedCurrentDirectoryForExePathW, 0, 0) == 1u);

    last_error = 0;
    CHECK(call(ss_imp_CancelIoEx, 0, 0) == 0u && last_error == ERROR_CALL_NOT_IMPLEMENTED);
    last_error = 0;
    CHECK(call(ss_imp_OpenProcess, 0, 0) == 0u && last_error == ERROR_INVALID_HANDLE);
    CHECK(call(ss_imp_CreateNamedPipeA, 0, 0) == UINT64_MAX);
    CHECK(call(ss_imp_FindFirstVolumeW, 0, 0) == UINT64_MAX);
    CHECK(call(ss_imp_CopyFile2, 0, 0) == E_NOTIMPL);
    CHECK(call(ss_imp_PssCaptureSnapshot, 0, 0) == ERROR_CALL_NOT_IMPLEMENTED);
    CHECK(call(ss_imp_PssQuerySnapshot, 0, 0) == ERROR_CALL_NOT_IMPLEMENTED);
    ss_imp_DeleteProcThreadAttributeList();
}

int main(void)
{
    check_skip_root();
    check_combine();
    check_token_and_registry();
    check_kernel32();
    return 0;
}
