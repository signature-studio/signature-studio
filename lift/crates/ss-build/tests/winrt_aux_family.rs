//! Issue #3051 (Type-B B2-6): the WinRT string and activation walls and the fail-soft walls of runtime/ss_winrt_aux.c, run natively.
//! The guest addresses are real pointers (the native ss_addr is a cast), so the harness passes the addresses of its own buffers as guest
//! arguments. Each function is called with its arguments in R[1] (rcx), R[2] (rdx), R[8] (r8) and R[9] (r9), as the lifted code does.
//! The second test checks that each row of harness/seeds/ship6-imports.txt for these DLLs names a function that ss_winrt_aux.c defines.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

const C_WINRT_AUX_HARNESS: &str = r#"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_imports.h"
#include "ss_winrt_aux.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

#define S_OK 0u
#define S_FALSE 1u
#define E_POINTER 0x80004003u
#define E_NOINTERFACE 0x80004002u
#define E_INVALIDARG 0x80070057u
#define REGDB_E_CLASSNOTREG 0x80040154u
#define RPC_E_CHANGED_MODE 0x80010106u
#define DXGI_ERROR_UNSUPPORTED 0x887A0004u
#define TYPE_E_ELEMENTNOTFOUND 0x8002802Bu
#define NTE_PROV_DLL_NOT_FOUND 0x8009001Eu
#define NTE_INVALID_HANDLE 0x80090026u
#define ERROR_INVALID_HANDLE 6u
#define ERROR_NOT_SUPPORTED 50u
#define ERROR_NONE_MAPPED 1332u
#define ERROR_WINHTTP_CANNOT_CONNECT 12029u

uint64_t R[16];
static uint32_t g_last_error;
void ss_set_last_error(uint32_t code) { g_last_error = code; }

static uint64_t call(void (*f)(void), uint64_t a1, uint64_t a2, uint64_t a8, uint64_t a9)
{
    R[1] = a1;
    R[2] = a2;
    R[8] = a8;
    R[9] = a9;
    f();
    return R[0];
}
static uint64_t addr(const void *p) { return (uint64_t)(uintptr_t)p; }
static int all_zero(const uint8_t *p, size_t n)
{
    size_t i;
    for (i = 0; i < n; i++) if (p[i] != 0) return 0;
    return 1;
}

static const uint16_t text[] = { 'S', 'i', 'g', 0x00E9, 0xD83C, 0xDFB5 };
static const uint16_t name_w[] = { 'W', 'i', 'n', 'H', 't', 't', 'p', 0 };

int main(void)
{
    uint64_t hs = 0, len_out = 0, empty = 1, href = 0, factory = 0xFF, dev = 0xFF, session, prov = 0x55;
    uint64_t header[3];
    uint64_t scheme = 0x77, token_buf[2], size = 0x40;
    uint8_t key[20], buf[16];
    uint32_t idx = 0x99;
    const uint16_t *raw;
    const uint16_t *src = text;

    /* WindowsCreateString: an owned copy, read back through the accessors, then deleted */
    CHECK(call(ss_imp_WindowsCreateString, addr(src), 6, addr(&hs), 0) == S_OK);
    CHECK(hs != 0);
    CHECK(call(ss_imp_WindowsGetStringLen, hs, 0, 0, 0) == 6);
    raw = (const uint16_t *)(uintptr_t)call(ss_imp_WindowsGetStringRawBuffer, hs, addr(&len_out), 0, 0);
    CHECK(len_out == 6);
    CHECK(memcmp(raw, text, sizeof text) == 0);
    CHECK(raw[6] == 0);
    CHECK(raw != src);
    CHECK(call(ss_imp_WindowsDeleteString, hs, 0, 0, 0) == S_OK);
    CHECK(call(ss_imp_WindowsDeleteString, 0, 0, 0, 0) == S_OK);

    /* an empty string is the NULL HSTRING, and its buffer is an empty string */
    CHECK(call(ss_imp_WindowsCreateString, addr(src), 0, addr(&empty), 0) == S_OK);
    CHECK(empty == 0);
    CHECK(call(ss_imp_WindowsGetStringLen, 0, 0, 0, 0) == 0);
    raw = (const uint16_t *)(uintptr_t)call(ss_imp_WindowsGetStringRawBuffer, 0, addr(&len_out), 0, 0);
    CHECK(raw != NULL && raw[0] == 0 && len_out == 0);

    /* the argument checks: a NULL output pointer, a NULL source with a length */
    CHECK(call(ss_imp_WindowsCreateString, addr(src), 6, 0, 0) == E_POINTER);
    hs = 0;
    CHECK(call(ss_imp_WindowsCreateString, 0, 6, addr(&hs), 0) == E_INVALIDARG);
    CHECK(hs == 0);

    /* the block of n units must fit in size_t before malloc. The native size_t is 64 bits, so the 32-bit size_t of wasm32 is passed as UINT32_MAX:
     * the largest length that fits is near 0x7FFFFFF6 (0x7FFFFFF8 with the 12-byte struct of wasm32), and one more unit does not fit */
    CHECK(ss_hstr_fits(6, UINT32_MAX));
    CHECK(ss_hstr_fits(0x7FFFFFFFu, UINT64_MAX));
    CHECK(!ss_hstr_fits(0x7FFFFFFFu, UINT32_MAX));
    CHECK(!ss_hstr_fits(0, 0));
    {
        uint32_t lo = 0, hi = 0x7FFFFFFFu;
        while (hi - lo > 1) {
            uint32_t mid = lo + (hi - lo) / 2;
            if (ss_hstr_fits(mid, UINT32_MAX)) lo = mid;
            else hi = mid;
        }
        CHECK(lo >= 0x7FFFFFF0u && lo < 0x7FFFFFFFu);
        CHECK(ss_hstr_fits(lo, UINT32_MAX) && !ss_hstr_fits(hi, UINT32_MAX));
    }

    /* WindowsCreateStringReference: no copy, the string lives in the caller's header, and deleting it frees nothing */
    memset(header, 0, sizeof header);
    CHECK(call(ss_imp_WindowsCreateStringReference, addr(src), 4, addr(header), addr(&href)) == S_OK);
    CHECK(href == addr(header));
    CHECK(call(ss_imp_WindowsGetStringLen, href, 0, 0, 0) == 4);
    raw = (const uint16_t *)(uintptr_t)call(ss_imp_WindowsGetStringRawBuffer, href, addr(&len_out), 0, 0);
    CHECK(raw == src && len_out == 4);
    CHECK(call(ss_imp_WindowsDeleteString, href, 0, 0, 0) == S_OK);
    CHECK(memcmp(src, text, sizeof text) == 0);
    CHECK(call(ss_imp_WindowsCreateStringReference, addr(src), 4, 0, addr(&href)) == E_POINTER);

    /* RoInitialize counts the initialisations: S_OK, then S_FALSE for a repeat in the same mode, RPC_E_CHANGED_MODE for the other mode */
    CHECK(call(ss_imp_RoInitialize, 1, 0, 0, 0) == S_OK);
    CHECK(call(ss_imp_RoInitialize, 1, 0, 0, 0) == S_FALSE);
    CHECK(call(ss_imp_RoInitialize, 0, 0, 0, 0) == RPC_E_CHANGED_MODE);
    ss_imp_RoUninitialize();
    ss_imp_RoUninitialize();
    CHECK(call(ss_imp_RoInitialize, 0, 0, 0, 0) == S_OK);
    ss_imp_RoUninitialize();
    ss_imp_RoUninitialize();
    CHECK(call(ss_imp_RoInitialize, 2, 0, 0, 0) == E_INVALIDARG);
    CHECK(call(ss_imp_RoInitialize, 1, 0, 0, 0) == S_OK);
    ss_imp_RoUninitialize();

    /* RoGetActivationFactory: no WinRT server is registered, so REGDB_E_CLASSNOTREG and a NULL factory */
    CHECK(call(ss_imp_WindowsCreateString, addr(src), 6, addr(&hs), 0) == S_OK);
    CHECK(call(ss_imp_RoGetActivationFactory, hs, 0x1234, addr(&factory), 0) == REGDB_E_CLASSNOTREG);
    CHECK(factory == 0);
    factory = 0xFF;
    CHECK(call(ss_imp_RoGetActivationFactory, 0, 0x1234, addr(&factory), 0) == E_INVALIDARG);
    CHECK(factory == 0);
    CHECK(call(ss_imp_WindowsDeleteString, hs, 0, 0, 0) == S_OK);

    /* d3d12 and dxcore: no device and no adapter factory */
    CHECK(call(ss_imp_D3D12CreateDevice, 0, 0xC000, 0, addr(&dev)) == DXGI_ERROR_UNSUPPORTED);
    CHECK(dev == 0);
    CHECK(call(ss_imp_D3D12CreateDevice, 0, 0xC000, 0, 0) == DXGI_ERROR_UNSUPPORTED);
    CHECK(call(ss_imp_DXCoreCreateAdapterFactory, 0x1234, addr(&factory), 0, 0) == E_NOINTERFACE);
    CHECK(factory == 0);

    /* winhttp: the session opens, the connect fails with ERROR_WINHTTP_CANNOT_CONNECT, and the other handles are invalid */
    session = call(ss_imp_WinHttpOpen, addr(name_w), 0, 0, 0);
    CHECK(session != 0);
    g_last_error = 0;
    CHECK(call(ss_imp_WinHttpConnect, session, addr(name_w), 443, 0) == 0);
    CHECK(g_last_error == ERROR_WINHTTP_CANNOT_CONNECT);
    g_last_error = 0;
    CHECK(call(ss_imp_WinHttpConnect, 0, addr(name_w), 443, 0) == 0);
    CHECK(g_last_error == ERROR_INVALID_HANDLE);
    g_last_error = 0;
    CHECK(call(ss_imp_WinHttpOpenRequest, 0, addr(name_w), 0, 0) == 0);
    CHECK(g_last_error == ERROR_INVALID_HANDLE);
    g_last_error = 0;
    CHECK(call(ss_imp_WinHttpSendRequest, 0, 0, 0, 0) == 0);
    CHECK(g_last_error == ERROR_INVALID_HANDLE);
    CHECK(call(ss_imp_WinHttpCloseHandle, session, 0, 0, 0) == 1);
    g_last_error = 0;
    CHECK(call(ss_imp_WinHttpCloseHandle, 0, 0, 0, 0) == 0);
    CHECK(g_last_error == ERROR_INVALID_HANDLE);

    /* ncrypt: no key storage provider (the handle is zeroed), and no object to free */
    CHECK(call(ss_imp_NCryptOpenStorageProvider, addr(&prov), addr(name_w), 0, 0) == NTE_PROV_DLL_NOT_FOUND);
    CHECK(prov == 0);
    CHECK(call(ss_imp_NCryptFreeObject, 0x1, 0, 0, 0) == NTE_INVALID_HANDLE);

    /* secur32: GetUserNameExW is FALSE with ERROR_NONE_MAPPED and leaves the buffer alone */
    memset(buf, 0x55, sizeof buf);
    g_last_error = 0;
    CHECK(call(ss_imp_GetUserNameExW, 2, addr(buf), addr(&size), 0) == 0);
    CHECK(g_last_error == ERROR_NONE_MAPPED);
    CHECK(buf[0] == 0x55 && buf[15] == 0x55);

    /* propsys: TYPE_E_ELEMENTNOTFOUND, and the PROPERTYKEY out is zeroed */
    memset(key, 0xAB, sizeof key);
    CHECK(call(ss_imp_PSGetPropertyKeyFromName, addr(name_w), addr(key), 0, 0) == TYPE_E_ELEMENTNOTFOUND);
    CHECK(all_zero(key, sizeof key));

    /* powrprof: the error code is the return value, and no scheme is returned */
    CHECK(call(ss_imp_PowerGetActiveScheme, 0x80000001u, addr(&scheme), 0, 0) == ERROR_NOT_SUPPORTED);
    CHECK(scheme == 0);
    CHECK(call(ss_imp_PowerSetActiveScheme, 0x80000001u, addr(&scheme), 0, 0) == ERROR_NOT_SUPPORTED);

    /* avrt: no MMCSS task (NULL handle with ERROR_NOT_SUPPORTED), and no handle to revert or prioritise */
    g_last_error = 0;
    CHECK(call(ss_imp_AvSetMmThreadCharacteristicsW, addr(name_w), addr(&idx), 0, 0) == 0);
    CHECK(g_last_error == ERROR_NOT_SUPPORTED);
    CHECK(idx == 0x99);
    g_last_error = 0;
    CHECK(call(ss_imp_AvRevertMmThreadCharacteristics, 0, 0, 0, 0) == 0);
    CHECK(g_last_error == ERROR_INVALID_HANDLE);
    g_last_error = 0;
    CHECK(call(ss_imp_AvSetMmThreadPriority, 0, 1, 0, 0) == 0);
    CHECK(g_last_error == ERROR_INVALID_HANDLE);

    /* userenv: no profile (FALSE with ERROR_NOT_SUPPORTED), and the buffer and the size are left alone */
    memset(token_buf, 0x55, sizeof token_buf);
    g_last_error = 0;
    CHECK(call(ss_imp_GetUserProfileDirectoryW, 0x4, addr(token_buf), addr(&size), 0) == 0);
    CHECK(g_last_error == ERROR_NOT_SUPPORTED);
    CHECK(size == 0x40);
    CHECK(token_buf[0] == UINT64_C(0x5555555555555555));

    printf("winrt_aux: all checks passed\n");
    return 0;
}
"#;

/// The scratch directory of the test: inside the repository (AGENTS.md forbids files outside it), removed on exit.
struct ScratchDir(PathBuf);

impl Drop for ScratchDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn runtime_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime")
}

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..")
}

/// Issue #3051: the WinRT string round trip (an owned and a reference string, the empty string, the argument checks and the 32-bit size bound of
/// an owned string), the RoInitialize count, and the answers of the fail-soft walls (the values their pages give, and the choices of
/// ss_winrt_aux.c, which are in its comment).
#[test]
fn the_winrt_strings_and_the_fail_soft_answers_return_their_values() {
    let scratch = ScratchDir(repo_root().join(format!(".tmp-winrt-aux-{}", std::process::id())));
    fs::create_dir_all(&scratch.0).expect("create the scratch directory");
    let harness = scratch.0.join("winrt_aux_harness.c");
    fs::write(&harness, C_WINRT_AUX_HARNESS).expect("write the harness");
    let bin_path = scratch.0.join("winrt_aux");

    let compile = Command::new("cc")
        .args([
            "-std=gnu11",
            "-O2",
            "-Wall",
            "-Wextra",
            "-Werror",
            "-Wno-attributes",
            "-Wno-unused-parameter",
        ])
        .arg(format!("-I{}", runtime_dir().display()))
        .arg(&harness)
        .arg(runtime_dir().join("ss_winrt_aux.c"))
        .arg("-o")
        .arg(&bin_path)
        .output()
        .expect("invoke cc to compile the ss_winrt_aux harness");
    assert!(
        compile.status.success(),
        "cc failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        compile.status,
        String::from_utf8_lossy(&compile.stdout),
        String::from_utf8_lossy(&compile.stderr),
    );

    let run = Command::new(&bin_path).output().expect("run the ss_winrt_aux harness");
    assert!(
        run.status.success(),
        "ss_winrt_aux harness failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        run.status,
        String::from_utf8_lossy(&run.stdout),
        String::from_utf8_lossy(&run.stderr),
    );
}

/// The DLLs whose rows ss_winrt_aux.c answers (the API Set names as the imports give them).
const FAMILY_DLLS: [&str; 11] = [
    "api-ms-win-core-winrt-l1-1-0.dll",
    "api-ms-win-core-winrt-string-l1-1-0.dll",
    "d3d12.dll",
    "dxcore.dll",
    "winhttp.dll",
    "ncrypt.dll",
    "secur32.dll",
    "propsys.dll",
    "powrprof.dll",
    "avrt.dll",
    "userenv.dll",
];

/// Issue #3051: every row of ship6-imports.txt for these DLLs is `<dll> <API> ss_imp_<API>`, once, and each runtime function is defined (a body, not a
/// prototype) in ss_winrt_aux.c. A row without its definition would fail at link time, and a definition without a row would never be reached.
#[test]
fn every_family_row_names_a_function_that_the_file_defines() {
    let seed =
        fs::read_to_string(repo_root().join("lift/harness/seeds/ship6-imports.txt")).expect("read ship6-imports.txt");
    let source = fs::read_to_string(runtime_dir().join("ss_winrt_aux.c")).expect("read ss_winrt_aux.c");

    let rows: Vec<(String, String, String)> = seed
        .lines()
        .filter(|line| !line.trim_start().starts_with('#') && !line.trim().is_empty())
        .map(|line| line.split_whitespace().map(String::from).collect::<Vec<_>>())
        .filter(|fields| fields.len() == 3 && FAMILY_DLLS.iter().any(|dll| fields[0].eq_ignore_ascii_case(dll)))
        .map(|fields| (fields[0].clone(), fields[1].clone(), fields[2].clone()))
        .collect();

    assert_eq!(rows.len(), 25, "the family rows of ship6-imports.txt: {rows:?}");

    let mut pairs: Vec<(String, String)> = rows
        .iter()
        .map(|(d, a, _)| (d.to_ascii_lowercase(), a.clone()))
        .collect();
    pairs.sort();
    pairs.dedup();
    assert_eq!(pairs.len(), rows.len(), "a (DLL, API) pair has two rows");

    for (dll, api, func) in &rows {
        assert_eq!(func, &format!("ss_imp_{api}"), "{dll}!{api} names {func}");
        let defined = source
            .lines()
            .any(|line| line.starts_with(&format!("void {func}(void)")) && !line.trim_end().ends_with(';'));
        assert!(defined, "{func} (row {dll}!{api}) has no definition in ss_winrt_aux.c");
    }
}
