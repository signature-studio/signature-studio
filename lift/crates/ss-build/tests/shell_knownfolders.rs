//! Issue #3044 (Type-B B2-2): SHGetKnownFolderPath, SHGetFolderPathW/A and the body of SHGetSpecialFolderPathW of runtime/ss_filedlg.c. The harness includes that unit, so the table of known folders is the one the engine ships.
//! Checked: every standard KNOWN_FOLDER_FLAG combination is accepted without a stop, KF_FLAG_CREATE makes the folder on the volume (and only then), an unknown GUID answers
//! HRESULT_FROM_WIN32(ERROR_FILE_NOT_FOUND) with NULL and no stop, a NULL argument answers E_INVALIDARG, and a bit that no standard value defines still stops the run.
//! Checked for the CSIDL functions: each csidl of the table answers the path of its GUID, CSIDL_FLAG_CREATE makes the folder, an unknown csidl or dwFlags answers E_INVALIDARG without a stop, and the ANSI form writes bytes.
//! Checked across the APIs: the csidl lookup of SHGetSpecialFolderLocation (ss_ole.c) is the table, and the link's hook holds no csidl of the table (one path per csidl).

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

const C_KNOWN_FOLDERS_HARNESS: &str = r#"
#include <setjmp.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_filedlg.c"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

uint64_t R[16];

static jmp_buf g_stop;
void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "ss_stop(%s): %s\n", api, why);
    longjmp(g_stop, 1);
}

void ss_warn(const char *api, uint64_t value)
{
    (void)api;
    (void)value;
}

int ss_win_api_trace_on(void)
{
    return 0;
}

void ss_warn_once(const char *api, const char *why)
{
    (void)api;
    (void)why;
}
uint64_t ss_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9)
{
    (void)va;
    (void)rcx;
    (void)rdx;
    (void)r8;
    (void)r9;
    ss_stop("ss_call_guest", "not used by the known-folder test");
    return 0;
}

void ss_imp_CoTaskMemAlloc(void)
{
    R[0] = (uint64_t)(uintptr_t)malloc((size_t)R[1]);
}

void ss_imp_GetFileAttributesW(void)
{
    ss_stop("GetFileAttributesW", "not used by the known-folder test");
}

static uint32_t g_make_ret;
static unsigned g_make_calls;
static uint16_t g_made[260];

int ss_vfs_make_dirs(const uint16_t *wdir)
{
    size_t i = 0;

    g_make_calls++;
    while (i < 259 && wdir[i] != 0) {
        g_made[i] = wdir[i];
        i++;
    }
    g_made[i] = 0;
    return (int)g_make_ret;
}

int ss_vfs_put_file(const uint16_t *wpath, uint8_t *data, uint64_t size)
{
    (void)wpath;
    (void)data;
    (void)size;
    ss_stop("ss_vfs_put_file", "not used by the known-folder test");
    return 0;
}

int ss_vfs_file_state(const uint16_t *wpath, uint64_t *size, unsigned *opens, uint64_t *wt, const uint8_t **data)
{
    (void)wpath;
    (void)size;
    (void)opens;
    (void)wt;
    (void)data;
    ss_stop("ss_vfs_file_state", "not used by the known-folder test");
    return 0;
}

size_t ss_w_len(const uint16_t *s)
{
    size_t n = 0;

    while (s[n] != 0) n++;
    return n;
}

int ss_w_icmp(const uint16_t *a, size_t an, const uint16_t *b, size_t bn)
{
    (void)a;
    (void)an;
    (void)b;
    (void)bn;
    ss_stop("ss_w_icmp", "not used by the known-folder test");
    return 0;
}

uint16_t *ss_w_read_alloc(const char *api, uint64_t guest, size_t maxlen, size_t *len)
{
    (void)guest;
    (void)maxlen;
    (void)len;
    ss_stop(api, "not used by the known-folder test");
    return NULL;
}

void ss_w_write(uint64_t dst, const uint16_t *src, size_t units)
{
    memcpy((void *)(uintptr_t)dst, src, units * sizeof *src);
}

uint16_t *ss_w_from_ascii(const char *s)
{
    size_t n = strlen(s), i;
    uint16_t *d = malloc((n + 1) * sizeof *d);

    if (d == NULL) abort();
    for (i = 0; i <= n; i++) d[i] = (uint16_t)(unsigned char)s[i];
    return d;
}

/* SHGetKnownFolderPath with the arguments of the call; the answer is the HRESULT, or UINT64_MAX when the call stopped. */
static uint64_t call_kf(const void *rfid, uint32_t flags, uint64_t token, uint64_t *out)
{
    R[1] = (uint64_t)(uintptr_t)rfid;
    R[2] = flags;
    R[8] = token;
    R[9] = (uint64_t)(uintptr_t)out;
    if (setjmp(g_stop) != 0) return UINT64_MAX;
    ss_imp_SHGetKnownFolderPath();
    return R[0];
}

static void wide_is(const uint16_t *w, const char *s)
{
    size_t i;

    for (i = 0;; i++) {
        CHECK(w[i] == (uint16_t)(unsigned char)s[i]);
        if (s[i] == 0) break;
    }
}

static const guid_t g_desktop = { 0xb4bfcc3a, 0xdb2c, 0x424c, { 0xb0, 0x29, 0x7f, 0xe9, 0x9a, 0x87, 0xc6, 0x41 } };
static const char g_desktop_path[] = "C:\\Users\\user\\Desktop";

static void check_every_standard_flag_combination(void)
{
    static const uint32_t bits[13] = { 0x80000000u, 0x00080000u, 0x00040000u, 0x00020000u, 0x00010000u, 0x8000u, 0x4000u,
                                       0x2000u, 0x1000u, 0x800u, 0x400u, 0x200u, 0x100u };
    uint32_t all = 0;
    unsigned mask, b;

    for (b = 0; b < 13; b++) all |= bits[b];
    CHECK(all == KF_FLAGS_STANDARD);
    for (mask = 0; mask < (1u << 13); mask++) {
        uint32_t flags = 0;
        unsigned before = g_make_calls;
        uint64_t out = 0, hr;

        for (b = 0; b < 13; b++)
            if (mask & (1u << b)) flags |= bits[b];
        g_make_ret = 0;
        hr = call_kf(&g_desktop, flags, 0, &out);
        CHECK(hr == 0);
        CHECK(out != 0);
        wide_is((const uint16_t *)(uintptr_t)out, g_desktop_path);
        CHECK(g_make_calls - before == ((flags & KF_FLAG_CREATE) ? 1u : 0u));
        free((void *)(uintptr_t)out);
    }
}

static void check_every_row_of_the_table(void)
{
    static const guid_t profile = { 0x5e6c858f, 0x0e22, 0x4760, { 0x9a, 0xfe, 0xea, 0x33, 0x17, 0xb6, 0x71, 0x73 } };
    static const guid_t fonts = { 0xfd228cb7, 0xae11, 0x4ae3, { 0x86, 0x4c, 0x16, 0xf3, 0x91, 0x0a, 0xb8, 0xfe } };
    static const guid_t program_files_x86 = { 0x7c5a40ef, 0xa0fb, 0x4bfc, { 0x87, 0x4a, 0xc0, 0xf2, 0xe0, 0xb9, 0xfa, 0x8e } };
    size_t n = sizeof known_folders / sizeof known_folders[0], i, k;
    uint64_t out = 0;

    CHECK(n >= 40);
    for (i = 0; i < n; i++) {
        for (k = i + 1; k < n; k++) CHECK(!guid_eq(&known_folders[i].id, &known_folders[k].id));
        CHECK(call_kf(&known_folders[i].id, 0, 0, &out) == 0);
        CHECK(out != 0);
        wide_is((const uint16_t *)(uintptr_t)out, known_folders[i].path);
        free((void *)(uintptr_t)out);
    }
    CHECK(call_kf(&profile, 0, 0, &out) == 0);
    wide_is((const uint16_t *)(uintptr_t)out, "C:\\Users\\user");
    free((void *)(uintptr_t)out);
    CHECK(call_kf(&fonts, 0, 0, &out) == 0);
    wide_is((const uint16_t *)(uintptr_t)out, "C:\\Windows\\Fonts");
    free((void *)(uintptr_t)out);
    CHECK(call_kf(&program_files_x86, 0, 0, &out) == 0);
    wide_is((const uint16_t *)(uintptr_t)out, "C:\\Program Files (x86)");
    free((void *)(uintptr_t)out);
}

static void check_unknown_guid_answers_not_found(void)
{
    static const guid_t unknown = { 0x12345678, 0x9abc, 0xdef0, { 1, 2, 3, 4, 5, 6, 7, 8 } };
    unsigned before = g_make_calls;
    uint64_t out = 0xDEADu;

    CHECK(call_kf(&unknown, 0, 0, &out) == 0x80070002u);
    CHECK(out == 0);
    out = 0xDEADu;
    CHECK(call_kf(&unknown, KF_FLAG_CREATE, 0, &out) == 0x80070002u);
    CHECK(out == 0);
    CHECK(g_make_calls == before);
}

static void check_create_flag_makes_the_folder(void)
{
    uint64_t out = 0;
    unsigned before;

    g_make_ret = 0;
    g_make_calls = 0;
    CHECK(call_kf(&g_desktop, KF_FLAG_CREATE, 0, &out) == 0);
    CHECK(g_make_calls == 1);
    wide_is(g_made, g_desktop_path);
    free((void *)(uintptr_t)out);

    before = g_make_calls;
    CHECK(call_kf(&g_desktop, 0x00004000u, 0, &out) == 0);
    CHECK(g_make_calls == before);
    free((void *)(uintptr_t)out);

    g_make_ret = 1;
    out = 0xDEADu;
    CHECK(call_kf(&g_desktop, KF_FLAG_CREATE, 0, &out) == 0x8007007Bu);
    CHECK(out == 0);
    g_make_ret = 5;
    out = 0xDEADu;
    CHECK(call_kf(&g_desktop, KF_FLAG_CREATE, 0, &out) == 0x80070003u);
    CHECK(out == 0);
    g_make_ret = 0;
}

static void check_null_arguments_answer_e_invalidarg(void)
{
    uint64_t out = 0xDEADu;

    CHECK(call_kf(NULL, 0, 0, &out) == 0x80070057u);
    CHECK(out == 0xDEADu);
    CHECK(call_kf(&g_desktop, 0, 0, NULL) == 0x80070057u);
}

static void check_undefined_input_still_stops(void)
{
    uint64_t out = 0;

    CHECK(call_kf(&g_desktop, 0x00000001u, 0, &out) == UINT64_MAX);
    CHECK(call_kf(&g_desktop, 0, 1, &out) == UINT64_MAX);
}

/* SHGetFolderPathW (wide) or SHGetFolderPathA with the arguments of the call: the fifth one is read from [R[4] + 0x28], the frame. The answer is the HRESULT, or UINT64_MAX when the call stopped. */
static uint64_t call_folder(int wide, uint32_t csidl, uint64_t token, uint32_t flags, uint64_t out)
{
    uint64_t frame[8];

    memset(frame, 0, sizeof frame);
    frame[5] = out;
    R[1] = 0x77;
    R[2] = csidl;
    R[8] = token;
    R[9] = flags;
    R[4] = (uint64_t)(uintptr_t)frame;
    if (setjmp(g_stop) != 0) return UINT64_MAX;
    if (wide) ss_env_folder_path("SHGetFolderPathW");
    else ss_env_folder_path_a("SHGetFolderPathA");
    return R[0];
}

static size_t csidl_rows(void)
{
    size_t i, n = 0;

    for (i = 0; i < sizeof known_folders / sizeof known_folders[0]; i++)
        if (known_folders[i].csidl != 0) n++;
    return n;
}

/* Every row with a csidl: SHGetFolderPathW answers the path of the row, and SHGetKnownFolderPath of the row's GUID answers the same path (one table). */
static void check_every_csidl_answers_the_path_of_its_guid(void)
{
    size_t n = sizeof known_folders / sizeof known_folders[0], i, k;
    uint16_t buf[260];

    CHECK(csidl_rows() >= 30);
    for (i = 0; i < n; i++) {
        uint64_t kout = 0;

        if (known_folders[i].csidl == 0) continue;
        for (k = i + 1; k < n; k++) CHECK(known_folders[k].csidl != known_folders[i].csidl);
        memset(buf, 0, sizeof buf);
        CHECK(call_folder(1, known_folders[i].csidl, 0, 0, (uint64_t)(uintptr_t)buf) == 0);
        wide_is(buf, known_folders[i].path);
        CHECK(call_kf(&known_folders[i].id, 0, 0, &kout) == 0);
        wide_is((const uint16_t *)(uintptr_t)kout, known_folders[i].path);
        free((void *)(uintptr_t)kout);
    }
}

static void check_csidl_literals(void)
{
    static const struct { uint32_t csidl; const char *path; } want[] = {
        { 0x0005, "C:\\Users\\user\\Documents" },
        { 0x0010, "C:\\Users\\user\\Desktop" },
        { 0x0014, "C:\\Windows\\Fonts" },
        { 0x001a, "C:\\Users\\user\\AppData\\Roaming" },
        { 0x001c, "C:\\Users\\user\\AppData\\Local" },
        { 0x0023, "C:\\ProgramData" },
        { 0x0024, "C:\\Windows" },
        { 0x0025, "C:\\Windows\\System32" },
        { 0x0026, "C:\\Program Files" },
        { 0x0028, "C:\\Users\\user" },
        { 0x0029, "C:\\Windows\\SysWOW64" },
        { 0x002a, "C:\\Program Files (x86)" },
        { 0x002c, "C:\\Program Files (x86)\\Common Files" },
        { 0x0030, "C:\\Users\\user\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Administrative Tools" },
    };
    uint16_t buf[260];
    size_t i;

    for (i = 0; i < sizeof want / sizeof want[0]; i++) {
        memset(buf, 0, sizeof buf);
        CHECK(call_folder(1, want[i].csidl, 0, 0, (uint64_t)(uintptr_t)buf) == 0);
        wide_is(buf, want[i].path);
    }
}

static void check_csidl_create_flag_makes_the_folder(void)
{
    uint16_t buf[260];
    uint64_t out = (uint64_t)(uintptr_t)buf;
    unsigned before;

    g_make_ret = 0;
    g_make_calls = 0;
    memset(buf, 0, sizeof buf);
    CHECK(call_folder(1, 0x1a | CSIDL_FLAG_CREATE, 0, 0, out) == 0);
    CHECK(g_make_calls == 1);
    wide_is(g_made, "C:\\Users\\user\\AppData\\Roaming");
    wide_is(buf, "C:\\Users\\user\\AppData\\Roaming");

    before = g_make_calls;
    CHECK(call_folder(1, 0x1a, 0, 0, out) == 0);
    CHECK(call_folder(1, 0x1a | 0x4000u | 0x2000u | 0x1000u | 0x0800u, 0, 1, out) == 0);
    CHECK(g_make_calls == before);

    g_make_ret = 1;
    memset(buf, 0, sizeof buf);
    CHECK(call_folder(1, 0x1a | CSIDL_FLAG_CREATE, 0, 0, out) == 0x8007007Bu);
    CHECK(buf[0] == 0);
    g_make_ret = 5;
    CHECK(call_folder(1, 0x1a | CSIDL_FLAG_CREATE, 0, 0, out) == 0x80070003u);
    CHECK(buf[0] == 0);
    g_make_ret = 0;
}

/* The answers that Win32 gives without a stop: an undefined csidl (the virtual CSIDL_DESKTOP, 0, included), a dwFlags other than 0 and 1, a non-NULL hToken, and a NULL buffer (Issue #3046). */
static void check_csidl_errors_answer_without_a_stop(void)
{
    uint16_t buf[260];
    uint64_t out = (uint64_t)(uintptr_t)buf;

    buf[0] = 0xDEAD;
    CHECK(call_folder(1, 0, 0, 0, out) == 0x80070057u);
    CHECK(call_folder(1, 0x3f, 0, 0, out) == 0x80070057u);
    CHECK(call_folder(1, 0x1a | 0x10000u, 0, 0, out) == 0x80070057u);
    CHECK(call_folder(1, 0x1a, 0, 2, out) == 0x80070057u);
    CHECK(call_folder(1, 0x1a, 0, 0, 0) == 0x80070057u);
    CHECK(buf[0] == 0xDEAD);
    CHECK(call_folder(1, 0x1a, 0, 1, out) == 0);
    CHECK(call_folder(1, 0x1a, 1, 0, out) == 0x80070057u);
}

static void check_csidl_ansi_writes_bytes(void)
{
    char buf[260];
    uint64_t out = (uint64_t)(uintptr_t)buf;
    unsigned before = g_make_calls;

    g_make_ret = 0;
    memset(buf, 0x5A, sizeof buf);
    CHECK(call_folder(0, 0x2a, 0, 0, out) == 0);
    CHECK(strcmp(buf, "C:\\Program Files (x86)") == 0);
    CHECK(call_folder(0, 0x1a | CSIDL_FLAG_CREATE, 0, 0, out) == 0);
    CHECK(strcmp(buf, "C:\\Users\\user\\AppData\\Roaming") == 0);
    CHECK(g_make_calls == before + 1);
    CHECK(call_folder(0, 0, 0, 0, out) == 0x80070057u);
}

/* SHGetSpecialFolderLocation (ss_ole.c) answers the csidl rows through ss_known_folder_csidl_path: the path of each row, and NULL for 0 and for a value that is not a row (a flag bit included: no mask). */
static void check_csidl_lookup_answers_the_table(void)
{
    size_t n = sizeof known_folders / sizeof known_folders[0], i;

    for (i = 0; i < n; i++) {
        const char *path;

        if (known_folders[i].csidl == 0) continue;
        path = ss_known_folder_csidl_path(known_folders[i].csidl);
        CHECK(path != NULL);
        CHECK(strcmp(path, known_folders[i].path) == 0);
    }
    CHECK(ss_known_folder_csidl_path(0) == NULL);
    CHECK(ss_known_folder_csidl_path(0x3f) == NULL);
    CHECK(ss_known_folder_csidl_path(0x1a | CSIDL_FLAG_CREATE) == NULL);
}

static void check_table_guids_by_their_own_values(void)
{
    static const guid_t windows = { 0xf38bf404, 0x1d43, 0x42f2, { 0x93, 0x05, 0x67, 0xde, 0x0b, 0x28, 0xfc, 0x23 } };
    static const guid_t system = { 0x1ac14e77, 0x02e7, 0x4e5d, { 0xb7, 0x44, 0x2e, 0xb1, 0xae, 0x51, 0x98, 0xb7 } };
    static const guid_t program_data = { 0x62ab5d82, 0xfdc1, 0x4dc3, { 0xa9, 0xdd, 0x07, 0x0d, 0x1d, 0x49, 0x5d, 0x97 } };
    static const guid_t music = { 0x4bd8d571, 0x6d19, 0x48d3, { 0xbe, 0x97, 0x42, 0x22, 0x20, 0x08, 0x0e, 0x43 } };
    static const guid_t roaming = { 0x3eb685db, 0x65f9, 0x4cf6, { 0xa0, 0x3a, 0xe3, 0xef, 0x65, 0x72, 0x9f, 0x3d } };
    static const struct { const guid_t *id; const char *path; } want[] = {
        { &windows, "C:\\Windows" },
        { &system, "C:\\Windows\\System32" },
        { &program_data, "C:\\ProgramData" },
        { &music, "C:\\Users\\user\\Music" },
        { &roaming, "C:\\Users\\user\\AppData\\Roaming" },
    };
    uint64_t out = 0;
    size_t i;

    for (i = 0; i < sizeof want / sizeof want[0]; i++) {
        CHECK(call_kf(want[i].id, 0, 0, &out) == 0);
        wide_is((const uint16_t *)(uintptr_t)out, want[i].path);
        free((void *)(uintptr_t)out);
    }
}

int main(void)
{
    check_every_standard_flag_combination();
    check_every_row_of_the_table();
    check_unknown_guid_answers_not_found();
    check_create_flag_makes_the_folder();
    check_null_arguments_answer_e_invalidarg();
    check_undefined_input_still_stops();
    check_every_csidl_answers_the_path_of_its_guid();
    check_csidl_literals();
    check_csidl_create_flag_makes_the_folder();
    check_csidl_errors_answer_without_a_stop();
    check_csidl_ansi_writes_bytes();
    check_csidl_lookup_answers_the_table();
    check_table_guids_by_their_own_values();
    printf("shell_knownfolders: ok (%zu folders, %zu csidl)\n", sizeof known_folders / sizeof known_folders[0], csidl_rows());
    return 0;
}
"#;

fn runtime_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime")
}

/// Compiles the harness (which includes runtime/ss_filedlg.c) with the warnings of the runtime build as errors, and runs it.
fn build_and_run_known_folders_harness() {
    let base = Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!("shell_knownfolders_{}", std::process::id()));
    let c_path = base.with_extension("c");
    let bin_path = base.with_extension("bin");
    fs::write(&c_path, C_KNOWN_FOLDERS_HARNESS).expect("write C harness");
    let compile = Command::new("cc")
        .args(["-std=gnu11", "-O2", "-Wall", "-Wextra", "-Werror"])
        .arg(format!("-I{}", runtime_dir().display()))
        .arg(&c_path)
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
    let _ = fs::remove_file(&c_path);
    let _ = fs::remove_file(&bin_path);
    assert!(
        run.status.success(),
        "the known-folder checks failed:\nstdout:\n{}\nstderr:\n{}",
        String::from_utf8_lossy(&run.stdout),
        String::from_utf8_lossy(&run.stderr)
    );
}

#[test]
fn known_folders_accept_every_flag_create_the_folder_and_answer_unknown_ids_without_a_stop() {
    build_and_run_known_folders_harness();
}

/// The table of runtime/ss_filedlg.c holds at least 40 folders, one row each (the count of the GUID rows; the harness checks that they are distinct).
#[test]
fn known_folder_table_holds_at_least_forty_folders() {
    let source = fs::read_to_string(runtime_dir().join("ss_filedlg.c")).unwrap();
    let start = source
        .find("static const known_folder known_folders[] = {")
        .expect("known_folders");
    let block = &source[start..];
    let block = &block[..block.find("\n};").expect("known_folders is closed")];
    let rows = block.lines().filter(|line| line.starts_with("    { { 0x")).count();
    assert!(rows >= 40, "the known folders: {rows}");
}

/// The csidl column of the table, in row order, without the rows whose csidl is 0 (the folders with none).
fn table_csidls() -> Vec<u32> {
    let source = fs::read_to_string(runtime_dir().join("ss_filedlg.c")).unwrap();
    let start = source
        .find("static const known_folder known_folders[] = {")
        .expect("known_folders");
    let block = &source[start..];
    let block = &block[..block.find("\n};").expect("known_folders is closed")];
    let mut csidls = Vec::new();
    for row in block.lines().filter(|line| line.starts_with("    { { 0x")) {
        let csidl = row
            .split("} }, ")
            .nth(1)
            .and_then(|rest| rest.split(',').next())
            .expect("the GUID is followed by the csidl")
            .trim();
        if csidl == "0" {
            continue;
        }
        csidls.push(u32::from_str_radix(csidl.trim_start_matches("0x"), 16).expect("the csidl is hexadecimal"));
    }
    csidls
}

/// The csidl column of the same table: each row with a csidl holds a value that no other row holds, and there are at least 30 of them.
#[test]
fn known_folder_csidl_column_holds_each_csidl_once() {
    let csidls = table_csidls();
    for (i, value) in csidls.iter().enumerate() {
        assert!(!csidls[..i].contains(value), "the csidl {value:#x} is held by two rows");
    }
    assert!(csidls.len() >= 30, "the csidl rows: {}", csidls.len());
}

/// Issue #3044: the csidl of one folder has one path in every API. SHGetSpecialFolderLocation (ss_ole.c) answers the table through ss_known_folder_csidl_path, and the link's
/// hook (harness/two/wrp1_vst3_imp.c, ss_special_folder_extra) holds no csidl that the table holds, so no csidl gets a second path there (CSIDL_DESKTOP 0x00 is the one the table has no row for).
#[test]
fn special_folder_location_answers_the_table_and_the_link_holds_no_table_csidl() {
    let ole = fs::read_to_string(runtime_dir().join("ss_ole.c")).unwrap();
    assert!(
        ole.contains("ss_known_folder_csidl_path(csidl)"),
        "ss_ole.c answers the csidl through the known-folder table"
    );
    let csidls = table_csidls();
    let hook =
        fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../harness/two/wrp1_vst3_imp.c")).unwrap();
    let start = hook
        .find("const char *ss_special_folder_extra(uint32_t csidl)")
        .expect("the link's hook");
    let body = &hook[start..];
    let body = &body[..body.find("\n}").expect("the hook is closed")];
    let mut labels = 0;
    for label in body.lines().filter_map(|line| line.trim().strip_prefix("case 0x")) {
        let digits: String = label.chars().take_while(|c| c.is_ascii_hexdigit()).collect();
        let value = u32::from_str_radix(&digits, 16).expect("the case label is hexadecimal");
        assert!(
            !csidls.contains(&value),
            "the link answers csidl {value:#x}, which the known-folder table holds"
        );
        labels += 1;
    }
    assert!(
        labels <= 1,
        "the link answers {labels} csidls: only CSIDL_DESKTOP is left to it"
    );
}
