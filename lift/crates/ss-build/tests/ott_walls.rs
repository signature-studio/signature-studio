//! Issue #2991 (OTT): the non-GDI+ imports of OTT.vst3 that no row answered at audit time (docs/ott-import-audit-2949.md). Each has exactly one response
//! row (existing ship6 seed or appended to TABLE per decision 0015), a runtime definition, and a behavioral test: a C harness that runs the
//! C definition, or for FindResourceA the unit test of lift/crates/ss-rt-rust/src/res.rs (find_resource_a_name_is_read_from_memory_and_looked_up_in_the_image).
//! The shell32 ordinal 74 (SHCreateStdEnumFmtEtc; the ordinal is Wine's shell32.spec, UNOFFICIAL) returns an IEnumFORMATETC object (ss_ole.c).

use ss_wasmgen::imports_table::rows_with_extra;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

/// (DLL, API, the file under lift/ that defines the runtime function)
const OTT_WALLS: &[(&str, &str, &str)] = &[
    ("kernel32.dll", "FindResourceA", "crates/ss-rt-rust/src/res.rs"),
    (
        "kernel32.dll",
        "FreeLibraryAndExitThread",
        "harness/two/wrp1_vst3_imp.c",
    ),
    ("kernel32.dll", "InitializeConditionVariable", "runtime/ss_sys.c"),
    ("kernel32.dll", "InitializeSRWLock", "runtime/ss_sys.c"),
    ("kernel32.dll", "SleepConditionVariableCS", "runtime/ss_sys.c"),
    ("user32.dll", "GetWindowTextLengthW", "runtime/ss_win.c"),
    ("ole32.dll", "GetHGlobalFromStream", "runtime/ss_ole.c"),
    ("user32.dll", "SetMenuInfo", "runtime/ss_crash1_menu.c"),
    ("shell32.dll", "#74", "runtime/ss_ole.c"),
    ("gdi32.dll", "AddFontResourceExW", "runtime/ss_gdi.c"),
    ("gdi32.dll", "RemoveFontResourceExW", "runtime/ss_gdi.c"),
];

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..")
}

fn runtime_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime")
}

const SHIP6_IMPORTS: &str = include_str!("../../../harness/seeds/ship6-imports.txt");

const OTT_SEEDED: &[(&str, &str)] = &[
    ("kernel32.dll", "FreeLibraryAndExitThread"),
    ("kernel32.dll", "InitializeConditionVariable"),
    ("kernel32.dll", "SleepConditionVariableCS"),
    ("shell32.dll", "#74"),
];

#[test]
fn every_ott_wall_has_one_row_and_a_runtime_definition() {
    let table = rows_with_extra(SHIP6_IMPORTS).expect("shipping seed must parse against TABLE");
    for &(dll, api, file) in OTT_WALLS {
        let rows: Vec<_> = table.iter().filter(|r| r.dll == dll && r.api == api).collect();
        assert_eq!(rows.len(), 1, "{dll} {api}: rows in TABLE and ship6 imports");
        let func = &rows[0].func;
        assert_eq!(rows[0].handler, format!("jmp_imp:{api}"), "{dll} {api}: handler");
        let source = fs::read_to_string(repo_root().join("lift").join(file)).unwrap();
        let defined = source.lines().any(|l| {
            let l = l.trim_start();
            l.starts_with(&format!("void {func}(void)")) || l.starts_with(&format!("pub extern \"C\" fn {func}("))
        });
        assert!(defined, "{dll} {api}: {func} is defined in lift/{file}");
    }
}

#[test]
fn ott_rows_are_appended_after_the_existing_rows() {
    let table = rows_with_extra("").unwrap();
    let expected: Vec<_> = OTT_WALLS
        .iter()
        .map(|&(dll, api, _)| (dll, api))
        .filter(|pair| !OTT_SEEDED.contains(pair))
        .collect();
    let tail: Vec<_> = table[table.len() - expected.len()..]
        .iter()
        .map(|r| (r.dll.as_str(), r.api.as_str()))
        .collect();
    assert_eq!(
        tail, expected,
        "only the new rows are appended to TABLE, in this order (decision 0015)"
    );
    for &(dll, api) in OTT_SEEDED {
        assert!(
            !table.iter().any(|r| r.dll == dll && r.api == api),
            "{dll}!{api} stays in ship6"
        );
    }
}

struct TempFiles(Vec<PathBuf>);

impl Drop for TempFiles {
    fn drop(&mut self) {
        for path in &self.0 {
            let _ = fs::remove_file(path);
        }
    }
}

#[test]
fn ott_replacements_link_alongside_heartcore_walls() {
    let output = repo_root().join(format!(".tmp-ott-runtime-{}.o", std::process::id()));
    let _cleanup = TempFiles(vec![output.clone()]);
    let runtime = runtime_dir();
    // Like the engine link, these units must not provide multiple strong definitions.
    // A relocatable link checks that without needing the unrelated runtime units.
    let link = Command::new("cc")
        .args(["-std=gnu11", "-r"])
        .args(["ss_wall_heartcore.c", "ss_sys.c", "ss_ole.c"].map(|unit| runtime.join(unit)))
        .arg("-o")
        .arg(output)
        .output()
        .expect("link OTT and HeartCore runtime units");
    assert!(
        link.status.success(),
        "cc failed:\n{}",
        String::from_utf8_lossy(&link.stderr)
    );
}

/// Compiles `harness` with the runtime `units` (and the include directories), links with `ld_flags`, and runs it: it must print "ok".
/// The temporary files are in the repository (.tmp-*), as the other C harnesses of this crate.
fn build_and_run_ott_harness(
    tag: &str,
    harness: &str,
    includes: &[PathBuf],
    units: &[PathBuf],
    cflags: &[&str],
    ld_flags: &[&str],
) {
    let base = Path::new(env!("CARGO_MANIFEST_DIR")).join(format!("../../../.tmp-ott-{tag}-{}", std::process::id()));
    let c_path = base.with_extension("c");
    let bin_path = base.with_extension("bin");
    let _cleanup = TempFiles(vec![c_path.clone(), bin_path.clone()]);
    fs::write(&c_path, harness).expect("write C harness");
    let compile = Command::new("cc")
        .args([
            "-std=gnu11",
            "-O2",
            "-Wall",
            "-Wextra",
            "-Werror",
            "-Wno-attributes",
            "-Wno-deprecated-declarations",
            "-Wno-maybe-uninitialized",
        ])
        .args(cflags)
        .arg(format!("-I{}", runtime_dir().display()))
        .args(includes.iter().map(|dir| format!("-I{}", dir.display())))
        .arg(&c_path)
        .args(units)
        .args(ld_flags)
        .arg("-o")
        .arg(&bin_path)
        .output()
        .expect("invoke cc");
    assert!(
        compile.status.success(),
        "cc failed:\n{}",
        String::from_utf8_lossy(&compile.stderr)
    );
    let run = Command::new(&bin_path).output().expect("run C harness");
    assert!(
        run.status.success(),
        "the OTT walls failed ({tag}):\nstdout:\n{}\nstderr:\n{}",
        String::from_utf8_lossy(&run.stdout),
        String::from_utf8_lossy(&run.stderr)
    );
    assert_eq!(
        String::from_utf8_lossy(&run.stdout).trim(),
        "ok",
        "{tag}: the harness reports ok"
    );
}

/// kernel32!InitializeSRWLock, InitializeConditionVariable and SleepConditionVariableCS (ss_sys.c) with one guest thread: the initialized
/// 8 bytes are zero and no other byte is written; a finite time-out returns FALSE with ERROR_TIMEOUT (1460) and advances the clock by that time,
/// and a zero time-out does the same with no time.
const C_OTT_SYNC_HARNESS: &str = r#"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

#include "ss_runtime.h"
#include "ss_sys.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

uint64_t R[16];
static uint32_t g_last_error;
void ss_set_last_error(uint32_t code) { g_last_error = code; }
void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "FAIL stop in %s: %s\n", api, why);
    exit(1);
}
uint32_t ss_thread_current(void) { return 1; }
uint32_t ss_thread_count(void) { return 1; }

int main(void)
{
    uint64_t srw[2] = {~UINT64_C(0), ~UINT64_C(0)};
    uint64_t cv[2] = {~UINT64_C(0), ~UINT64_C(0)};
    uint64_t cs[8] = {0};
    uint32_t t0, t1;

    R[1] = (uint64_t)(uintptr_t)srw;
    ss_imp_InitializeSRWLock();
    CHECK(srw[0] == 0);
    CHECK(srw[1] == ~UINT64_C(0));

    R[1] = (uint64_t)(uintptr_t)cv;
    ss_imp_InitializeConditionVariable();
    CHECK(cv[0] == 0);
    CHECK(cv[1] == ~UINT64_C(0));

    R[1] = (uint64_t)(uintptr_t)cs;
    ss_imp_InitializeCriticalSection();
    R[1] = (uint64_t)(uintptr_t)cs;
    ss_imp_EnterCriticalSection();

    R[1] = 0;
    ss_imp_GetTickCount();
    t0 = (uint32_t)R[0];
    R[1] = (uint64_t)(uintptr_t)cv;
    R[2] = (uint64_t)(uintptr_t)cs;
    R[8] = 100;
    g_last_error = 0;
    ss_imp_SleepConditionVariableCS();
    CHECK(R[0] == 0);
    CHECK(g_last_error == 1460);
    R[1] = 0;
    ss_imp_GetTickCount();
    t1 = (uint32_t)R[0];
    CHECK(t1 - t0 >= 100);

    R[1] = (uint64_t)(uintptr_t)cv;
    R[2] = (uint64_t)(uintptr_t)cs;
    R[8] = 0;
    g_last_error = 0;
    ss_imp_SleepConditionVariableCS();
    CHECK(R[0] == 0);
    CHECK(g_last_error == 1460);

    R[1] = (uint64_t)(uintptr_t)cs;
    ss_imp_LeaveCriticalSection();
    printf("ok\n");
    return 0;
}
"#;

#[test]
fn ott_sync_walls_answer_as_their_pages_say() {
    let dir = runtime_dir();
    build_and_run_ott_harness(
        "sync",
        C_OTT_SYNC_HARNESS,
        std::slice::from_ref(&dir),
        &[dir.join("ss_sys.c")],
        &[],
        &["-Wl,--unresolved-symbols=ignore-all"],
    );
}

/// user32!GetWindowTextLengthW (ss_win.c, included so that the window table is reachable): the length of the text of a live window, zero for a
/// NULL, an unknown or a destroyed window. The harness sets the table itself: one live window of 5 units of text.
const C_OTT_WINDOW_TEXT_HARNESS: &str = r#"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

#include "ss_win.c"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

uint64_t R[16];
void ss_set_last_error(uint32_t code) { (void)code; }
void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "FAIL stop in %s: %s\n", api, why);
    exit(1);
}
int main(void)
{
    uint64_t live = SS_WIN_HANDLE_BASE + SS_WIN_HANDLE_STEP;

    tab = calloc(2, sizeof *tab);
    CHECK(tab != NULL);
    tab_cap = 2;
    tab_n = 1;
    tab[0].live = 1;
    tab[0].text_len = 5;

    R[1] = live;
    ss_imp_GetWindowTextLengthW();
    CHECK(R[0] == 5);

    R[1] = 0;
    ss_imp_GetWindowTextLengthW();
    CHECK(R[0] == 0);

    R[1] = SS_WIN_HANDLE_BASE + 2 * SS_WIN_HANDLE_STEP;
    ss_imp_GetWindowTextLengthW();
    CHECK(R[0] == 0);

    tab[0].live = 0;
    R[1] = live;
    ss_imp_GetWindowTextLengthW();
    CHECK(R[0] == 0);
    printf("ok\n");
    return 0;
}
"#;

#[test]
fn ott_get_window_text_length_answers_the_length_of_a_live_window() {
    let dir = runtime_dir();
    build_and_run_ott_harness(
        "wintext",
        C_OTT_WINDOW_TEXT_HARNESS,
        std::slice::from_ref(&dir),
        &[],
        &["-Wno-sign-compare"],
        &["-Wl,--unresolved-symbols=ignore-all"],
    );
}

/// kernel32!FreeLibraryAndExitThread (harness/two/wrp1_vst3_imp.c): its ExitThread gets the exit code (rdx), and nothing else is passed on.
const C_OTT_EXIT_HARNESS: &str = r#"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

#include "ss_runtime.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

uint64_t R[16];
static int exited;
static uint32_t exit_code;
void ss_imp_ExitThread(void)
{
    exited = 1;
    exit_code = (uint32_t)R[1];
}
void ss_imp_FreeLibraryAndExitThread(void);

int main(void)
{
    R[1] = 0x7000;
    R[2] = 3;
    ss_imp_FreeLibraryAndExitThread();
    CHECK(exited == 1);
    CHECK(exit_code == 3);
    printf("ok\n");
    return 0;
}
"#;

#[test]
fn ott_free_library_and_exit_thread_exits_with_the_code() {
    let dir = runtime_dir();
    let harness_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../lift/harness/two");
    build_and_run_ott_harness(
        "exit",
        C_OTT_EXIT_HARNESS,
        &[dir, harness_dir.clone()],
        &[harness_dir.join("wrp1_vst3_imp.c")],
        &[],
        &["-Wl,--unresolved-symbols=ignore-all"],
    );
}

/// ole32!GetHGlobalFromStream (ss_ole.c) on a stream that CreateStreamOnHGlobal made with a GMEM_FIXED block (ss_glob.c): the handle comes back in
/// *phglobal and the result is S_OK. On a stream made with a NULL handle, the handle is a new movable object (ss_glob.c) and its bytes are the stream's
/// bytes after a write. ss_ole.c is included so that the write of the stream (istream_write_raw) can be called directly.
const C_OTT_STREAM_HARNESS: &str = r#"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_ole.c"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

uint64_t R[16];
void ss_set_last_error(uint32_t code) { (void)code; }
void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "FAIL stop in %s: %s\n", api, why);
    exit(1);
}

int main(void)
{
    uint64_t stream_slot = 0, handle_out = 0, null_slot = 0, null_handle = 0, fixed = 0;
    const uint8_t *bytes = NULL;
    uint64_t n = 0;

    R[1] = 0;
    R[2] = 16;
    ss_imp_GlobalAlloc();
    fixed = R[0];
    CHECK(fixed != 0);
    R[1] = fixed;
    R[2] = 0;
    R[8] = (uint64_t)(uintptr_t)&stream_slot;
    ss_imp_CreateStreamOnHGlobal();
    CHECK(R[0] == 0);
    CHECK(stream_slot != 0);

    R[0] = 99;
    R[1] = stream_slot;
    R[2] = (uint64_t)(uintptr_t)&handle_out;
    ss_imp_GetHGlobalFromStream();
    CHECK(R[0] == 0);
    CHECK(handle_out == fixed);

    R[1] = 0;
    R[2] = 1;
    R[8] = (uint64_t)(uintptr_t)&null_slot;
    ss_imp_CreateStreamOnHGlobal();
    CHECK(R[0] == 0);
    CHECK(null_slot != 0);

    R[0] = 99;
    R[1] = null_slot;
    R[2] = (uint64_t)(uintptr_t)&null_handle;
    ss_imp_GetHGlobalFromStream();
    CHECK(R[0] == 0);
    CHECK(null_handle != 0 && null_handle != 0x5000);
    CHECK(ss_glob_movable_bytes(null_handle, &bytes, &n) && n == 0);

    CHECK(istream_write_raw((ss_hglob_stream *)(uintptr_t)null_slot, (const uint8_t *)"hello", 5) == SS_HR_S_OK);
    CHECK(ss_glob_movable_bytes(null_handle, &bytes, &n) && n == 5 && memcmp(bytes, "hello", 5) == 0);
    printf("ok\n");
    return 0;
}
"#;

#[test]
fn ott_get_hglobal_from_stream_returns_the_handle_of_the_stream() {
    let dir = runtime_dir();
    build_and_run_ott_harness(
        "hglobal",
        C_OTT_STREAM_HARNESS,
        std::slice::from_ref(&dir),
        &[dir.join("ss_glob.c")],
        &[],
        &["-Wl,--unresolved-symbols=ignore-all"],
    );
}

/// A zero-byte GMEM_MOVEABLE object (GlobalAlloc with 0 bytes: a live handle whose block is NULL in ss_glob.c) is a movable handle for
/// CreateStreamOnHGlobal, not a freed one: the write before GetHGlobalFromStream is kept, GlobalLock on the handle reads it, and the writes after
/// the handle was given out are copied into the object (the lock is released before the write that has to grow the block).
const C_OTT_STREAM_ZERO_HARNESS: &str = r#"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_ole.c"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

uint64_t R[16];
void ss_set_last_error(uint32_t code) { (void)code; }
void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "FAIL stop in %s: %s\n", api, why);
    exit(1);
}

int main(void)
{
    uint64_t h = 0, stream_slot = 0, out = 0;
    const uint8_t *bytes = NULL;
    uint64_t n = 0;

    R[1] = 0x0002;
    R[2] = 0;
    ss_imp_GlobalAlloc();
    h = R[0];
    CHECK(h != 0);
    CHECK(ss_glob_movable_live(h));

    R[1] = h;
    R[2] = 0;
    R[8] = (uint64_t)(uintptr_t)&stream_slot;
    ss_imp_CreateStreamOnHGlobal();
    CHECK(R[0] == 0 && stream_slot != 0);
    CHECK(istream_write_raw((ss_hglob_stream *)(uintptr_t)stream_slot, (const uint8_t *)"hi", 2) == SS_HR_S_OK);

    R[0] = 99;
    R[1] = stream_slot;
    R[2] = (uint64_t)(uintptr_t)&out;
    ss_imp_GetHGlobalFromStream();
    CHECK(R[0] == 0 && out == h);

    R[1] = h;
    ss_imp_GlobalLock();
    CHECK(R[0] != 0);
    CHECK(memcmp((const void *)(uintptr_t)R[0], "hi", 2) == 0);
    R[1] = h;
    ss_imp_GlobalUnlock();

    CHECK(istream_write_raw((ss_hglob_stream *)(uintptr_t)stream_slot, (const uint8_t *)"!", 1) == SS_HR_S_OK);
    CHECK(ss_glob_movable_bytes(h, &bytes, &n) && n == 3 && memcmp(bytes, "hi!", 3) == 0);
    printf("ok\n");
    return 0;
}
"#;

#[test]
fn ott_get_hglobal_from_stream_follows_a_zero_byte_movable_handle() {
    let dir = runtime_dir();
    build_and_run_ott_harness(
        "hglobal-zero",
        C_OTT_STREAM_ZERO_HARNESS,
        std::slice::from_ref(&dir),
        &[dir.join("ss_glob.c")],
        &[],
        &["-Wl,--unresolved-symbols=ignore-all"],
    );
}

/// A stream over a movable handle keeps no copy of the handle's bytes (ss_ole.c): a write through GlobalLock after CreateStreamOnHGlobal is read
/// by the stream, a write of the stream replaces only its own bytes, and both are read through GlobalLock on the handle GetHGlobalFromStream gives
/// (the guest writes ABCD through the lock; the stream writes x at 0, so the handle holds xBCD; later the guest writes 1234 and the stream writes Z at 1).
const C_OTT_STREAM_GUEST_WRITE_HARNESS: &str = r#"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_ole.c"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

uint64_t R[16];
void ss_set_last_error(uint32_t code) { (void)code; }
void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "FAIL stop in %s: %s\n", api, why);
    exit(1);
}

static void guest_write(uint64_t h, const char *text, size_t n)
{
    R[1] = h;
    ss_imp_GlobalLock();
    CHECK(R[0] != 0);
    memcpy((void *)(uintptr_t)R[0], text, n);
    R[1] = h;
    ss_imp_GlobalUnlock();
}

static void expect_handle_bytes(uint64_t h, const char *text, size_t n)
{
    R[1] = h;
    ss_imp_GlobalLock();
    CHECK(R[0] != 0);
    CHECK(memcmp((const void *)(uintptr_t)R[0], text, n) == 0);
    R[1] = h;
    ss_imp_GlobalUnlock();
}

int main(void)
{
    uint64_t h = 0, slot = 0, out = 0;
    const uint8_t *bytes = NULL;
    uint64_t n = 0;

    R[1] = 0x0002;
    R[2] = 4;
    ss_imp_GlobalAlloc();
    h = R[0];
    CHECK(h != 0);

    R[1] = h;
    R[2] = 0;
    R[8] = (uint64_t)(uintptr_t)&slot;
    ss_imp_CreateStreamOnHGlobal();
    CHECK(R[0] == 0 && slot != 0);

    guest_write(h, "ABCD", 4);
    CHECK(istream_write_raw((ss_hglob_stream *)(uintptr_t)slot, (const uint8_t *)"x", 1) == SS_HR_S_OK);
    CHECK(ss_glob_movable_bytes(h, &bytes, &n) && n == 4 && memcmp(bytes, "xBCD", 4) == 0);

    R[0] = 99;
    R[1] = slot;
    R[2] = (uint64_t)(uintptr_t)&out;
    ss_imp_GetHGlobalFromStream();
    CHECK(R[0] == 0 && out == h);
    expect_handle_bytes(out, "xBCD", 4);

    guest_write(out, "1234", 4);
    CHECK(istream_write_raw((ss_hglob_stream *)(uintptr_t)slot, (const uint8_t *)"Z", 1) == SS_HR_S_OK);
    expect_handle_bytes(out, "1Z34", 4);
    CHECK(ss_glob_movable_bytes(h, &bytes, &n) && n == 4 && memcmp(bytes, "1Z34", 4) == 0);
    printf("ok\n");
    return 0;
}
"#;

#[test]
fn ott_stream_over_a_movable_handle_shares_the_bytes_of_the_handle() {
    let dir = runtime_dir();
    build_and_run_ott_harness(
        "hglobal-guest-write",
        C_OTT_STREAM_GUEST_WRITE_HARNESS,
        std::slice::from_ref(&dir),
        &[dir.join("ss_glob.c")],
        &[],
        &["-Wl,--unresolved-symbols=ignore-all"],
    );
}

/// The stops of the stream (ss_ole.c and ss_glob.c included): a GetHGlobalFromStream of a stream without a handle (istream_new with 0), a
/// CreateStreamOnHGlobal of a value that is not a live block, a write past the end of a GMEM_FIXED block (the block cannot grow), a write to a
/// GMEM_FIXED block that the guest freed, a change that would have to move a locked object, and a change of a handle that GlobalFree freed. Each one
/// stops by name (the reason names the case); the harness catches the stop with longjmp, as the font harness does. A change that fits the locked
/// block, and a change inside a GMEM_FIXED block, are not stops (ott_stream_over_a_fixed_block_reads_and_writes_the_block).
const C_OTT_STREAM_STOP_HARNESS: &str = r#"
#include <setjmp.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_ole.c"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

uint64_t R[16];
static jmp_buf at_stop;
static const char *stopped_in;
static const char *stopped_why;
void ss_set_last_error(uint32_t code) { (void)code; }
void ss_stop(const char *api, const char *why)
{
    stopped_why = why;
    stopped_in = api;
    longjmp(at_stop, 1);
}

int main(void)
{
    uint64_t out = 0, fixed = 0, slot = 0, locked_slot = 0, freed_slot = 0, h = 0;
    ss_hglob_stream *clone;
    const uint8_t *bytes = NULL;
    uint64_t n = 0;

    clone = istream_new(NULL, 0, 0, 0, 0);
    CHECK(clone != NULL);
    if (setjmp(at_stop) == 0) {
        R[1] = (uint64_t)(uintptr_t)clone;
        R[2] = (uint64_t)(uintptr_t)&out;
        ss_imp_GetHGlobalFromStream();
        CHECK(0);
    }
    CHECK(strcmp(stopped_in, "GetHGlobalFromStream") == 0);

    if (setjmp(at_stop) == 0) {
        R[1] = 0x5000;
        R[2] = 0;
        R[8] = (uint64_t)(uintptr_t)&slot;
        ss_imp_CreateStreamOnHGlobal();
        CHECK(0);
    }
    CHECK(strcmp(stopped_in, "CreateStreamOnHGlobal") == 0);
    CHECK(strstr(stopped_why, "not a live") != NULL);

    R[1] = 0;
    R[2] = 4;
    ss_imp_GlobalAlloc();
    fixed = R[0];
    CHECK(fixed != 0);
    R[1] = fixed;
    R[2] = 0;
    R[8] = (uint64_t)(uintptr_t)&slot;
    ss_imp_CreateStreamOnHGlobal();
    CHECK(R[0] == 0 && slot != 0);
    ((ss_hglob_stream *)(uintptr_t)slot)->pos = 4;
    if (setjmp(at_stop) == 0) {
        CHECK(istream_write_raw((ss_hglob_stream *)(uintptr_t)slot, (const uint8_t *)"x", 1) == SS_HR_S_OK);
        CHECK(0);
    }
    CHECK(strcmp(stopped_in, "IStream") == 0);
    CHECK(strstr(stopped_why, "GMEM_FIXED") != NULL);

    R[1] = 0;
    R[2] = 4;
    ss_imp_GlobalAlloc();
    fixed = R[0];
    CHECK(fixed != 0);
    R[1] = fixed;
    R[2] = 0;
    R[8] = (uint64_t)(uintptr_t)&slot;
    ss_imp_CreateStreamOnHGlobal();
    CHECK(R[0] == 0 && slot != 0);
    R[1] = fixed;
    ss_imp_GlobalFree();
    CHECK(R[0] == 0);
    if (setjmp(at_stop) == 0) {
        CHECK(istream_write_raw((ss_hglob_stream *)(uintptr_t)slot, (const uint8_t *)"z", 1) == SS_HR_S_OK);
        CHECK(0);
    }
    CHECK(strcmp(stopped_in, "IStream") == 0);
    CHECK(strstr(stopped_why, "no longer live") != NULL);

    R[1] = 0;
    R[2] = 1;
    R[8] = (uint64_t)(uintptr_t)&locked_slot;
    ss_imp_CreateStreamOnHGlobal();
    CHECK(R[0] == 0 && locked_slot != 0);
    R[1] = locked_slot;
    R[2] = (uint64_t)(uintptr_t)&h;
    ss_imp_GetHGlobalFromStream();
    CHECK(R[0] == 0 && h != 0);
    R[1] = h;
    ss_imp_GlobalLock();
    CHECK(R[0] != 0);
    CHECK(istream_write_raw((ss_hglob_stream *)(uintptr_t)locked_slot, (const uint8_t *)"h", 1) == SS_HR_S_OK);
    CHECK(ss_glob_movable_bytes(h, &bytes, &n) && n == 1 && bytes[0] == 'h');
    if (setjmp(at_stop) == 0) {
        CHECK(istream_write_raw((ss_hglob_stream *)(uintptr_t)locked_slot, (const uint8_t *)"ello", 4) == SS_HR_S_OK);
        CHECK(0);
    }
    CHECK(strcmp(stopped_in, "IStream") == 0);

    R[1] = 0;
    R[2] = 1;
    R[8] = (uint64_t)(uintptr_t)&freed_slot;
    ss_imp_CreateStreamOnHGlobal();
    CHECK(R[0] == 0 && freed_slot != 0);
    R[1] = freed_slot;
    R[2] = (uint64_t)(uintptr_t)&h;
    ss_imp_GetHGlobalFromStream();
    CHECK(R[0] == 0 && h != 0);
    R[1] = h;
    ss_imp_GlobalFree();
    CHECK(R[0] == 0);
    if (setjmp(at_stop) == 0) {
        CHECK(istream_write_raw((ss_hglob_stream *)(uintptr_t)freed_slot, (const uint8_t *)"z", 1) == SS_HR_S_OK);
        CHECK(0);
    }
    CHECK(strcmp(stopped_in, "IStream") == 0);
    CHECK(strstr(stopped_why, "GlobalFree") != NULL);
    printf("ok\n");
    return 0;
}
"#;

#[test]
fn ott_stream_changes_stop_by_name_when_the_handle_cannot_follow() {
    let dir = runtime_dir();
    build_and_run_ott_harness(
        "streamstop",
        C_OTT_STREAM_STOP_HARNESS,
        std::slice::from_ref(&dir),
        &[dir.join("ss_glob.c")],
        &[],
        &["-Wl,--unresolved-symbols=ignore-all"],
    );
}

/// A stream over a GMEM_FIXED block keeps no copy (ss_ole.c): the guest's write through the block's pointer is read by Read (vtable slot 3), Seek
/// (slot 5) moves back, and the stream's Write (slot 4) is seen through the pointer. Stat (slot 12) reports the size, and GetHGlobalFromStream gives
/// the block. The stream is called through its vtable (ss_ole_try_slot), as the guest calls it.
const C_OTT_STREAM_FIXED_HARNESS: &str = r#"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_ole.c"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

uint64_t R[16];
void ss_set_last_error(uint32_t code) { (void)code; }
void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "FAIL stop in %s: %s\n", api, why);
    exit(1);
}

static uint64_t istream_call(uint64_t this_ptr, unsigned slot, uint64_t a2, uint64_t a8, uint64_t a9)
{
    R[1] = this_ptr;
    R[2] = a2;
    R[8] = a8;
    R[9] = a9;
    CHECK(ss_ole_try_slot(SS_OLE_SLOT_BASE + (uint64_t)slot * SS_OLE_SLOT_STEP) == 1);
    return R[0];
}

int main(void)
{
    uint64_t fixed = 0, slot = 0, out = 0, got = 0, stat[10];
    uint8_t buf[4];
    const uint8_t *block;

    R[1] = 0;
    R[2] = 4;
    ss_imp_GlobalAlloc();
    fixed = R[0];
    CHECK(fixed != 0);
    memcpy((void *)(uintptr_t)fixed, "abcd", 4);
    R[1] = fixed;
    R[2] = 0;
    R[8] = (uint64_t)(uintptr_t)&slot;
    ss_imp_CreateStreamOnHGlobal();
    CHECK(R[0] == 0 && slot != 0);
    block = (const uint8_t *)(uintptr_t)fixed;

    ((uint8_t *)(uintptr_t)fixed)[0] = 'X';
    CHECK(istream_call(slot, 3, (uint64_t)(uintptr_t)buf, 4, (uint64_t)(uintptr_t)&got) == SS_HR_S_OK);
    CHECK(got == 4 && memcmp(buf, "Xbcd", 4) == 0);

    CHECK(istream_call(slot, 5, 0, 0, 0) == SS_HR_S_OK);
    CHECK(istream_call(slot, 4, (uint64_t)(uintptr_t)"Q", 1, 0) == SS_HR_S_OK);
    CHECK(memcmp(block, "Qbcd", 4) == 0);

    memset(stat, 0, sizeof stat);
    CHECK(istream_call(slot, 12, (uint64_t)(uintptr_t)stat, 0, 0) == SS_HR_S_OK);
    CHECK(stat[2] == 4);

    R[0] = 99;
    R[1] = slot;
    R[2] = (uint64_t)(uintptr_t)&out;
    ss_imp_GetHGlobalFromStream();
    CHECK(R[0] == 0 && out == fixed);

    CHECK(istream_call(slot, 5, 0, 0, 0) == SS_HR_S_OK);
    got = 0;
    CHECK(istream_call(slot, 3, (uint64_t)(uintptr_t)buf, 4, (uint64_t)(uintptr_t)&got) == SS_HR_S_OK);
    CHECK(got == 4 && memcmp(buf, "Qbcd", 4) == 0);
    printf("ok\n");
    return 0;
}
"#;

#[test]
fn ott_stream_over_a_fixed_block_reads_and_writes_the_block() {
    let dir = runtime_dir();
    build_and_run_ott_harness(
        "fixed-block",
        C_OTT_STREAM_FIXED_HARNESS,
        std::slice::from_ref(&dir),
        &[dir.join("ss_glob.c")],
        &[],
        &["-Wl,--unresolved-symbols=ignore-all"],
    );
}

/// IStream::CopyTo (vtable slot 7, ss_ole.c) from a stream over a movable handle into another stream over the same handle, whose write moves the
/// position to 1 MiB and so grows the object (it moves when the object is not locked). The source's bytes are copied to a host temporary before that
/// write, so the copy holds the bytes the source had at the call. The source's position moves to the end of the copied bytes, and the bytes before the
/// grown part are the source's bytes.
const C_OTT_STREAM_COPY_ALIAS_HARNESS: &str = r#"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_ole.c"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

uint64_t R[16];
void ss_set_last_error(uint32_t code) { (void)code; }
void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "FAIL stop in %s: %s\n", api, why);
    exit(1);
}

static uint64_t istream_call(uint64_t this_ptr, unsigned slot, uint64_t a2, uint64_t a8, uint64_t a9)
{
    R[1] = this_ptr;
    R[2] = a2;
    R[8] = a8;
    R[9] = a9;
    CHECK(ss_ole_try_slot(SS_OLE_SLOT_BASE + (uint64_t)slot * SS_OLE_SLOT_STEP) == 1);
    return R[0];
}

int main(void)
{
    enum { GROW = 1 << 20 };
    uint64_t h = 0, src = 0, dst = 0, frame[8], read = 0, written = 0;
    const uint8_t *bytes = NULL;
    uint64_t n = 0;

    R[1] = 0x0002;
    R[2] = 8;
    ss_imp_GlobalAlloc();
    h = R[0];
    CHECK(h != 0);
    R[1] = h;
    ss_imp_GlobalLock();
    CHECK(R[0] != 0);
    memcpy((void *)(uintptr_t)R[0], "abcdefgh", 8);
    R[1] = h;
    ss_imp_GlobalUnlock();

    R[1] = h;
    R[2] = 0;
    R[8] = (uint64_t)(uintptr_t)&src;
    ss_imp_CreateStreamOnHGlobal();
    CHECK(R[0] == 0 && src != 0);
    R[1] = h;
    R[2] = 0;
    R[8] = (uint64_t)(uintptr_t)&dst;
    ss_imp_CreateStreamOnHGlobal();
    CHECK(R[0] == 0 && dst != 0);
    ((ss_hglob_stream *)(uintptr_t)dst)->pos = GROW;

    memset(frame, 0, sizeof frame);
    frame[5] = (uint64_t)(uintptr_t)&written;
    R[4] = (uint64_t)(uintptr_t)frame;
    CHECK(istream_call(src, 7, dst, 8, (uint64_t)(uintptr_t)&read) == SS_HR_S_OK);
    CHECK(read == 8 && written == 8);
    CHECK(((ss_hglob_stream *)(uintptr_t)src)->pos == 8);
    CHECK(((ss_hglob_stream *)(uintptr_t)dst)->pos == GROW + 8);

    CHECK(ss_glob_movable_bytes(h, &bytes, &n) && n == GROW + 8);
    CHECK(memcmp(bytes, "abcdefgh", 8) == 0);
    CHECK(memcmp(bytes + GROW, "abcdefgh", 8) == 0);
    printf("ok\n");
    return 0;
}
"#;

#[test]
fn ott_stream_copy_to_stages_the_source_before_the_destination_write() {
    let dir = runtime_dir();
    build_and_run_ott_harness(
        "copy-alias",
        C_OTT_STREAM_COPY_ALIAS_HARNESS,
        std::slice::from_ref(&dir),
        &[dir.join("ss_glob.c")],
        &[],
        &["-Wl,--unresolved-symbols=ignore-all"],
    );
}

/// user32!SetMenuInfo (ss_crash1_menu.c, included so that the menu table is reachable): the fields that fMask names are stored, MIM_APPLYTOSUBMENUS
/// stores them in the submenus as well, and a size that is not MENUINFO (40 on x64), a NULL pointer, or a handle that is not a menu give FALSE.
/// The menus are built with the table's own functions, and the popup item of the menu is set directly (the insertion is not what is tested here).
const C_OTT_MENU_INFO_HARNESS: &str = r#"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_crash1_menu.c"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

uint64_t R[16];
static uint32_t g_last_error;
void ss_set_last_error(uint32_t code) { g_last_error = code; }
void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "FAIL stop in %s: %s\n", api, why);
    exit(1);
}

typedef struct {
    uint32_t cbSize, fMask, dwStyle, cyMax;
    uint64_t hbrBack;
    uint32_t dwContextHelpID;
    uint64_t dwMenuData;
} MENUINFO_X64;

static void add_popup(uint64_t parent, uint64_t sub)
{
    ss_menu *m = get_menu(parent, 0);

    m->items = calloc(1, sizeof *m->items);
    CHECK(m->items != NULL);
    m->items[0].type = MF_POPUP;
    m->items[0].sub = sub;
    m->n = 1;
}

static uint32_t set_info(uint64_t h, const MENUINFO_X64 *mi)
{
    R[1] = h;
    R[2] = (uint64_t)(uintptr_t)mi;
    ss_imp_SetMenuInfo();
    return (uint32_t)R[0];
}

int main(void)
{
    uint64_t top = new_menu(0), sub = new_menu(MF_POPUP), other = new_menu(0);
    ss_menu *m = get_menu(top, 0), *s = get_menu(sub, 0), *o = get_menu(other, 0);
    MENUINFO_X64 mi;

    add_popup(top, sub);
    memset(&mi, 0, sizeof mi);
    mi.cbSize = 40;
    mi.fMask = MIM_STYLE | MIM_MAXHEIGHT;
    mi.dwStyle = 0x4;
    mi.cyMax = 300;
    mi.hbrBack = 0x99;
    mi.dwContextHelpID = 7;
    mi.dwMenuData = 0x1234;
    CHECK(set_info(top, &mi) == 1);
    CHECK(m->info.style == 0x4 && m->info.max_height == 300);
    CHECK(m->info.back == 0 && m->info.help_id == 0 && m->info.data == 0);
    CHECK(s->info.style == 0 && s->info.max_height == 0);

    mi.fMask = MIM_HELPID | MIM_MENUDATA | MIM_APPLYTOSUBMENUS;
    CHECK(set_info(top, &mi) == 1);
    CHECK(m->info.help_id == 7 && m->info.data == 0x1234 && m->info.style == 0x4);
    CHECK(s->info.help_id == 7 && s->info.data == 0x1234);
    CHECK(o->info.help_id == 0 && o->info.data == 0);

    g_last_error = 0;
    mi.cbSize = 72;
    CHECK(set_info(top, &mi) == 0);
    CHECK(g_last_error == 87);
    mi.cbSize = 40;

    g_last_error = 0;
    CHECK(set_info(top, NULL) == 0);
    CHECK(g_last_error == 87);

    g_last_error = 0;
    CHECK(set_info(0x1234, &mi) == 0);
    CHECK(g_last_error == 1401);
    printf("ok\n");
    return 0;
}
"#;

/// shell32!SHCreateStdEnumFmtEtc (ss_ole.c) and the IEnumFORMATETC it returns, called through the vtable slots as the guest does (ss_ole_try_slot):
/// the structures are copied when the object is made, Next gives S_OK or S_FALSE with pceltFetched, Skip goes to the end, Reset and Clone follow the
/// position, QueryInterface answers IUnknown and IEnumFORMATETC only, and the object is released when its count is zero.
const C_OTT_ENUM_FMT_HARNESS: &str = r#"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_ole.c"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

uint64_t R[16];
void ss_set_last_error(uint32_t code) { (void)code; }
void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "FAIL stop in %s: %s\n", api, why);
    exit(1);
}

static uint64_t slot_va(unsigned i)
{
    return SS_OLE_SLOT_BASE + (uint64_t)(SS_ISTREAM_SLOTS + SS_ISHELLFOLDER_SLOTS + i) * SS_OLE_SLOT_STEP;
}

static void set_cf(uint8_t *formatetc, uint16_t cf)
{
    memset(formatetc, 0, 32);
    memcpy(formatetc, &cf, 2);
}

static uint16_t get_cf(const uint8_t *formatetc)
{
    uint16_t cf;

    memcpy(&cf, formatetc, 2);
    return cf;
}

static uint32_t next(uint64_t e, uint32_t celt, uint8_t *out, uint32_t *fetched)
{
    R[1] = e;
    R[2] = celt;
    R[8] = (uint64_t)(uintptr_t)out;
    R[9] = (uint64_t)(uintptr_t)fetched;
    CHECK(ss_ole_try_slot(slot_va(3)) == 1);
    return (uint32_t)R[0];
}

static uint32_t skip(uint64_t e, uint32_t celt)
{
    R[1] = e;
    R[2] = celt;
    CHECK(ss_ole_try_slot(slot_va(4)) == 1);
    return (uint32_t)R[0];
}

int main(void)
{
    static const uint8_t iid_enum[16] = {0x03, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xC0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46};
    static const uint8_t iid_other[16] = {0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xC0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46};
    uint8_t afmt[3 * 32], out[3 * 32], one[32];
    uint64_t penum = 0, pclone = 0, pempty = 0, ppv = 0;
    uint32_t fetched = 99;

    set_cf(afmt, 1);
    set_cf(afmt + 32, 2);
    set_cf(afmt + 64, 3);
    R[1] = 3;
    R[2] = (uint64_t)(uintptr_t)afmt;
    R[8] = (uint64_t)(uintptr_t)&penum;
    ss_imp_SHCreateStdEnumFmtEtc();
    CHECK(R[0] == 0 && penum != 0);
    memset(afmt, 0, sizeof afmt);

    CHECK(next(penum, 2, out, &fetched) == 0 && fetched == 2);
    CHECK(get_cf(out) == 1 && get_cf(out + 32) == 2);
    CHECK(next(penum, 2, out, &fetched) == 1 && fetched == 1 && get_cf(out) == 3);
    CHECK(next(penum, 1, out, &fetched) == 1 && fetched == 0);

    R[1] = penum;
    CHECK(ss_ole_try_slot(slot_va(5)) == 1 && R[0] == 0);
    CHECK(skip(penum, 1) == 0);
    CHECK(next(penum, 1, out, &fetched) == 0 && fetched == 1 && get_cf(out) == 2);
    CHECK(skip(penum, 5) == 1);
    CHECK(next(penum, 1, out, &fetched) == 1 && fetched == 0);

    R[1] = penum;
    CHECK(ss_ole_try_slot(slot_va(5)) == 1 && R[0] == 0);
    R[1] = penum;
    R[2] = (uint64_t)(uintptr_t)&pclone;
    CHECK(ss_ole_try_slot(slot_va(6)) == 1 && R[0] == 0 && pclone != 0 && pclone != penum);
    CHECK(next(pclone, 3, out, &fetched) == 0 && fetched == 3);
    CHECK(get_cf(out) == 1 && get_cf(out + 32) == 2 && get_cf(out + 64) == 3);
    CHECK(next(penum, 1, one, &fetched) == 0 && fetched == 1 && get_cf(one) == 1);
    CHECK(next(penum, 1, one, &fetched) == 0 && fetched == 1 && get_cf(one) == 2);

    R[1] = penum;
    R[2] = (uint64_t)(uintptr_t)iid_enum;
    R[8] = (uint64_t)(uintptr_t)&ppv;
    CHECK(ss_ole_try_slot(slot_va(0)) == 1 && R[0] == 0 && ppv == penum);
    R[1] = penum;
    R[2] = (uint64_t)(uintptr_t)iid_other;
    R[8] = (uint64_t)(uintptr_t)&ppv;
    CHECK(ss_ole_try_slot(slot_va(0)) == 1 && R[0] == 0x80004002u && ppv == 0);
    R[1] = penum;
    CHECK(ss_ole_try_slot(slot_va(1)) == 1 && R[0] == 3);
    R[1] = penum;
    CHECK(ss_ole_try_slot(slot_va(2)) == 1 && R[0] == 2);
    R[1] = penum;
    CHECK(ss_ole_try_slot(slot_va(2)) == 1 && R[0] == 1);
    R[1] = penum;
    CHECK(ss_ole_try_slot(slot_va(2)) == 1 && R[0] == 0);
    R[1] = pclone;
    CHECK(ss_ole_try_slot(slot_va(2)) == 1 && R[0] == 0);

    R[1] = 3;
    R[2] = (uint64_t)(uintptr_t)afmt;
    R[8] = 0;
    ss_imp_SHCreateStdEnumFmtEtc();
    CHECK(R[0] == 0x80070057u);

    R[1] = 0;
    R[2] = 0;
    R[8] = (uint64_t)(uintptr_t)&pempty;
    ss_imp_SHCreateStdEnumFmtEtc();
    CHECK(R[0] == 0 && pempty != 0);
    CHECK(next(pempty, 1, one, &fetched) == 1 && fetched == 0);
    R[1] = pempty;
    CHECK(ss_ole_try_slot(slot_va(2)) == 1 && R[0] == 0);

    R[1] = 1;
    R[2] = (uint64_t)(uintptr_t)afmt;
    R[8] = (uint64_t)(uintptr_t)&penum;
    ss_imp_SHCreateStdEnumFmtEtc();
    CHECK(R[0] == 0 && penum != 0);
    CHECK(next(penum, 2, one, NULL) == 0x80070057u);
    CHECK(next(penum, 1, one, NULL) == 0 && get_cf(one) == 0);
    printf("ok\n");
    return 0;
}
"#;

#[test]
fn ott_shcreate_std_enum_fmt_etc_enumerates_the_formats_through_its_vtable() {
    let dir = runtime_dir();
    build_and_run_ott_harness(
        "enumfmt",
        C_OTT_ENUM_FMT_HARNESS,
        std::slice::from_ref(&dir),
        &[],
        &[],
        &["-Wl,--unresolved-symbols=ignore-all"],
    );
}

#[test]
fn ott_set_menu_info_stores_the_fields_of_the_menu() {
    let dir = runtime_dir();
    build_and_run_ott_harness(
        "menuinfo",
        C_OTT_MENU_INFO_HARNESS,
        std::slice::from_ref(&dir),
        &[],
        &["-Wno-sign-compare"],
        &["-Wl,--unresolved-symbols=ignore-all"],
    );
}

/// gdi32!AddFontResourceExW and RemoveFontResourceExW (ss_gdi.c included). The harness has its own virtual volume of six files: a TrueType face,
/// an OpenType face, a collection of 3 fonts, a collection of 0, a text file and a file of 4 bytes. The guest's names are host buffers (the native
/// build maps a guest address to itself). The count, the removal by name (case folded) and fl, the missing file, every stop by name, and the stop of
/// EnumFontFamiliesExW while a registered font is enumerable are checked. A NULL name, an fl bit other than FR_PRIVATE and FR_NOT_ENUM and a non-zero pdv
/// fail with 0 and ERROR_INVALID_PARAMETER (Issue #3046); the harness catches a stop with longjmp, as the other OTT harnesses do.
const C_OTT_FONT_RESOURCE_HARNESS: &str = r#"
#include <setjmp.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_gdi.c"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

uint64_t R[16];
static jmp_buf hf_at_stop;
static const char *hf_stopped_in;
static uint32_t hf_last_error;
void ss_set_last_error(uint32_t code) { hf_last_error = code; }
uint16_t ss_w_fold(uint16_t c) { return c >= 'A' && c <= 'Z' ? (uint16_t)(c + 32) : c; }
void ss_stop(const char *api, const char *why)
{
    (void)why;
    hf_stopped_in = api;
    longjmp(hf_at_stop, 1);
}
void ss_warn_once(const char *api, const char *why) { (void)api; (void)why; }

static const uint8_t hf_face[16] = { 0x00, 0x01, 0x00, 0x00 };
static const uint8_t hf_otto[16] = { 'O', 'T', 'T', 'O' };
static const uint8_t hf_set3[16] = { 't', 't', 'c', 'f', 0, 1, 0, 0, 0, 0, 0, 3 };
static const uint8_t hf_set0[16] = { 't', 't', 'c', 'f', 0, 1, 0, 0, 0, 0, 0, 0 };
static const uint8_t hf_text[] = "hello, this is not a font";
static const uint8_t hf_short4[4] = { 0x00, 0x01, 0x00, 0x00 };
static const struct { const char *name; const uint8_t *data; size_t n; } hf_files[] = {
    { "C:\\fonts\\face.ttf", hf_face, sizeof hf_face },
    { "C:\\fonts\\otto.otf", hf_otto, sizeof hf_otto },
    { "C:\\fonts\\set3.ttc", hf_set3, sizeof hf_set3 },
    { "C:\\fonts\\set0.ttc", hf_set0, sizeof hf_set0 },
    { "C:\\fonts\\note.txt", hf_text, sizeof hf_text - 1 },
    { "C:\\fonts\\short.ttf", hf_short4, sizeof hf_short4 },
};

int ss_vfs_path_read(const uint16_t *wpath, uint64_t off, void *dst, size_t len, uint64_t *size)
{
    for (size_t k = 0; k < sizeof hf_files / sizeof hf_files[0]; k++) {
        size_t i = 0;

        while (wpath[i] && hf_files[k].name[i] && wpath[i] == (uint16_t)(unsigned char)hf_files[k].name[i]) i++;
        if (wpath[i] != 0 || hf_files[k].name[i] != 0) continue;
        *size = hf_files[k].n;
        if (dst == NULL && len == 0) return 1;
        if (off > hf_files[k].n || len > hf_files[k].n - off) return 0;
        memcpy(dst, hf_files[k].data + off, len);
        return 1;
    }
    return 0;
}

static uint64_t hf_wide(uint16_t *out, const char *s)
{
    size_t i;

    for (i = 0; s[i]; i++) out[i] = (uint16_t)(unsigned char)s[i];
    out[i] = 0;
    return (uint64_t)(uintptr_t)out;
}

static int hf_add(const char *name, uint64_t fl)
{
    uint16_t w[64];

    R[1] = hf_wide(w, name);
    R[2] = fl;
    R[8] = 0;
    ss_imp_AddFontResourceExW();
    return (int)R[0];
}

static int hf_remove(const char *name, uint64_t fl)
{
    uint16_t w[64];

    R[1] = hf_wide(w, name);
    R[2] = fl;
    R[8] = 0;
    ss_imp_RemoveFontResourceExW();
    return (int)R[0];
}

/* Runs one call that must stop by name (api). */
static void hf_expect_stop(const char *api, uint64_t name, uint64_t fl, uint64_t pdv, int remove)
{
    if (setjmp(hf_at_stop) == 0) {
        R[1] = name;
        R[2] = fl;
        R[8] = pdv;
        if (remove) ss_imp_RemoveFontResourceExW();
        else ss_imp_AddFontResourceExW();
        CHECK(0);
    }
    CHECK(strcmp(hf_stopped_in, api) == 0);
}

/* Runs one call that the page does not define (a NULL name, an fl bit other than FR_PRIVATE and FR_NOT_ENUM, a non-zero pdv): 0 and ERROR_INVALID_PARAMETER, no stop. */
static void hf_expect_fail(uint64_t name, uint64_t fl, uint64_t pdv, int remove)
{
    R[0] = 1;
    hf_last_error = 0;
    R[1] = name;
    R[2] = fl;
    R[8] = pdv;
    if (remove) ss_imp_RemoveFontResourceExW();
    else ss_imp_AddFontResourceExW();
    CHECK(R[0] == 0);
    CHECK(hf_last_error == 87);
}

int main(void)
{
    uint16_t w[64];

    CHECK(hf_add("C:\\fonts\\face.ttf", 0) == 1);
    CHECK(hf_add("C:\\fonts\\otto.otf", SS_GDI_FR_NOT_ENUM) == 1);
    CHECK(hf_add("C:\\fonts\\set3.ttc", SS_GDI_FR_PRIVATE) == 3);

    hf_last_error = 0;
    CHECK(hf_add("C:\\fonts\\missing.ttf", 0) == 0);
    CHECK(hf_last_error == 2);

    CHECK(hf_remove("c:\\FONTS\\FACE.TTF", 0) == 1);
    CHECK(hf_remove("C:\\fonts\\face.ttf", 0) == 0);
    CHECK(hf_remove("C:\\fonts\\set3.ttc", 0) == 0);
    CHECK(hf_remove("C:\\fonts\\set3.ttc", SS_GDI_FR_PRIVATE) == 1);
    CHECK(hf_remove("C:\\fonts\\otto.otf", SS_GDI_FR_NOT_ENUM) == 1);
    CHECK(hf_remove("C:\\fonts\\otto.otf", SS_GDI_FR_NOT_ENUM) == 0);

    hf_expect_fail(0, 0, 0, 0);
    hf_expect_fail(hf_wide(w, "C:\\fonts\\face.ttf"), 0x40, 0, 0);
    hf_expect_fail(hf_wide(w, "C:\\fonts\\face.ttf"), 0, 1, 0);
    hf_expect_fail(0, 0, 0, 1);
    hf_expect_fail(hf_wide(w, "C:\\fonts\\face.ttf"), 0x80, 0, 1);
    hf_expect_fail(hf_wide(w, "C:\\fonts\\face.ttf"), 0, 1, 1);
    hf_expect_stop("AddFontResourceExW", hf_wide(w, "C:\\fonts\\note.txt"), 0, 0, 0);
    hf_expect_stop("AddFontResourceExW", hf_wide(w, "C:\\fonts\\set0.ttc"), 0, 0, 0);
    hf_expect_stop("AddFontResourceExW", hf_wide(w, "C:\\fonts\\short.ttf"), 0, 0, 0);

    CHECK(hf_add("C:\\fonts\\face.ttf", 0) == 1);
    if (setjmp(hf_at_stop) == 0) {
        R[1] = 0;
        ss_imp_EnumFontFamiliesExW();
        CHECK(0);
    }
    CHECK(strcmp(hf_stopped_in, "EnumFontFamiliesExW") == 0);
    printf("ok\n");
    return 0;
}
"#;

#[test]
fn ott_add_font_resource_counts_the_fonts_of_a_file_and_remove_font_resource_removes_them() {
    let dir = runtime_dir();
    build_and_run_ott_harness(
        "fontres",
        C_OTT_FONT_RESOURCE_HARNESS,
        std::slice::from_ref(&dir),
        &[],
        &["-Wno-sign-compare", "-Wno-unused-parameter"],
        &["-Wl,--unresolved-symbols=ignore-all"],
    );
}
