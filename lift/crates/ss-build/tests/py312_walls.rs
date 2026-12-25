//! Issue #2742 (python312.dll): the walls of runtime/ss_wall_py312.c, each with its row in the Issue #2742 section of harness/seeds/ship6-imports.txt.
//! The C harness links the wall file alone: the runtime functions that the walls call (ss_stop, ss_set_last_error, the virtual registry, the process ID
//! and the processor count) are stubs here, so each test fixes the arguments and the answer that the wall gives back.

use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

const SEED: &str = include_str!("../../../harness/seeds/ship6-imports.txt");

const C_PY312_HARNESS: &str = r#"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_imports.h"
#include "ss_env.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

void ss_imp_PathCchSkipRoot(void);
void ss_imp_PathCchCombineEx(void);
void ss_imp_GetActiveProcessorCount(void);
void ss_imp_CancelIoEx(void);
void ss_imp_OpenProcess(void);
void ss_imp_RegCreateKeyW(void);
void ss_imp_RegLoadKeyW(void);
void ss_imp_PssCaptureSnapshot(void);
void ss_imp_RegConnectRegistryW(void);
void ss_imp_AddDllDirectory(void);
void ss_imp_FindFirstVolumeW(void);
void ss_imp_FindNextVolumeW(void);
void ss_imp_CreateNamedPipeA(void);
void ss_imp_CreateWaitableTimerExW(void);
void ss_imp_InitializeProcThreadAttributeList(void);

uint64_t R[16];
static uint32_t g_last_error;
static uint64_t g_key_sub, g_key_access, g_key_out, g_key_options;

void ss_set_last_error(uint32_t code) { g_last_error = code; }

void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "STOP %s: %s\n", api, why);
    exit(3);
}

void ss_imp_GetCurrentProcessId(void) { R[0] = 0x1234; }
uint32_t ss_sys_nproc(void) { return 4; }

/* The stub of the virtual registry: it reads the stack arguments of RegCreateKeyExW from R[4] as the wall lays them out (the 5th at R[4] + 0x28). */
void ss_imp_RegCreateKeyExW(void)
{
    uint64_t *frame = (uint64_t *)(uintptr_t)R[4];

    g_key_sub = R[2];
    g_key_options = frame[5];
    g_key_access = frame[6];
    g_key_out = frame[8];
    R[0] = 0;
}

static uint16_t *wide(const char *s)
{
    size_t n = strlen(s), i;
    uint16_t *w = calloc(n + 1, sizeof *w);

    for (i = 0; i < n; i++) w[i] = (uint16_t)(unsigned char)s[i];
    return w;
}

static uint64_t addr(const void *p) { return (uint64_t)(uintptr_t)p; }

static size_t units(const uint16_t *w)
{
    size_t n = 0;
    while (w[n]) n++;
    return n;
}

static void skip_root(const char *path, uint64_t *hr, size_t *off)
{
    uint16_t *w = wide(path);
    uint64_t end = 0;

    R[1] = addr(w);
    R[2] = addr(&end);
    ss_imp_PathCchSkipRoot();
    *hr = R[0];
    *off = end ? (size_t)((end - addr(w)) / 2) : (size_t)-1;
    free(w);
}

static uint64_t combine_flags(uint16_t *out, uint64_t cch, const char *path, const char *more, uint32_t flags)
{
    uint16_t *p = path ? wide(path) : NULL, *m = more ? wide(more) : NULL;
    uint64_t frame[8] = { 0 };

    frame[5] = flags;
    R[1] = addr(out);
    R[2] = cch;
    R[8] = addr(p);
    R[9] = addr(m);
    R[4] = addr(frame);
    ss_imp_PathCchCombineEx();
    free(p);
    free(m);
    return R[0];
}

static uint64_t combine(uint16_t *out, uint64_t cch, const char *path, const char *more)
{
    return combine_flags(out, cch, path, more, 0);
}

static int same(const uint16_t *w, const char *s)
{
    size_t i, n = strlen(s);
    if (units(w) != n) return 0;
    for (i = 0; i < n; i++) if (w[i] != (unsigned char)s[i]) return 0;
    return 1;
}

int main(int argc, char **argv)
{
    uint64_t hr;
    size_t off;
    uint16_t out[64];
    uint16_t small[4];
    uint64_t saved_sp;
    uint64_t stk[10];
    uint16_t *sub = wide("Software\\Test");
    uint64_t slot = 0;

    if (argc > 1 && strcmp(argv[1], "flags") == 0) {
        combine_flags(out, 64, "C:\\a", "b", 0x10);
        return 0;
    }
    if (argc > 1 && strcmp(argv[1], "long") == 0) {
        char longs[258];
        uint16_t big[300];

        memset(longs, 'a', 257);
        longs[257] = 0;
        combine(big, 300, "C:\\", longs);
        return 0;
    }
    if (argc > 1 && strcmp(argv[1], "drive") == 0) {
        combine(out, 64, "C:", "b");
        return 0;
    }
    if (argc > 1 && strcmp(argv[1], "volume") == 0) {
        skip_root("\\\\?\\Volume{0}\\dir", &hr, &off);
        return 0;
    }
    if (argc > 1 && strcmp(argv[1], "physical") == 0) {
        skip_root("\\\\.\\PhysicalDrive0\\x", &hr, &off);
        return 0;
    }
    if (argc > 1 && strcmp(argv[1], "bare_device") == 0) {
        skip_root("\\\\?\\", &hr, &off);
        return 0;
    }
    if (argc > 1 && strcmp(argv[1], "unc_share") == 0) {
        skip_root("\\\\?\\UNC\\srv", &hr, &off);
        return 0;
    }
    if (argc > 1 && strcmp(argv[1], "unc_server") == 0) {
        skip_root("\\\\", &hr, &off);
        return 0;
    }
    if (argc > 1 && strcmp(argv[1], "slash") == 0) {
        combine(out, 64, "C:\\a/b", "c");
        return 0;
    }
    if (argc > 1 && strcmp(argv[1], "trailing") == 0) {
        combine(out, 64, "C:\\a ", "b");
        return 0;
    }

    skip_root("C:\\dir\\file", &hr, &off);
    CHECK(hr == 0 && off == 3);
    skip_root("C:dir", &hr, &off);
    CHECK(hr == 0 && off == 2);
    skip_root("\\\\srv\\share\\x", &hr, &off);
    CHECK(hr == 0 && off == 12);
    skip_root("\\\\?\\UNC\\srv\\share\\x", &hr, &off);
    CHECK(hr == 0 && off == 18);
    skip_root("\\\\.\\UNC\\srv\\share\\x", &hr, &off);
    CHECK(hr == 0 && off == 18);
    skip_root("\\\\?\\C:\\dir", &hr, &off);
    CHECK(hr == 0 && off == 7);
    skip_root("\\\\?\\C:", &hr, &off);
    CHECK(hr == 0 && off == 6);
    skip_root("\\root", &hr, &off);
    CHECK(hr == 0 && off == 1);
    skip_root("relative\\path", &hr, &off);
    CHECK(hr == 0x80070057u && off == (size_t)-1);

    CHECK(combine(out, 64, "C:\\a", "b") == 0 && same(out, "C:\\a\\b"));
    CHECK(combine(out, 64, "C:\\a\\", "b") == 0 && same(out, "C:\\a\\b"));
    CHECK(combine(out, 64, "C:\\a", "") == 0 && same(out, "C:\\a"));
    CHECK(combine(out, 64, "", "b\\c") == 0 && same(out, "b\\c"));
    CHECK(combine(out, 64, "C:\\a", "D:\\x") == 0 && same(out, "D:\\x"));
    CHECK(combine(out, 64, "C:\\a", "\\\\srv\\share") == 0 && same(out, "\\\\srv\\share"));
    CHECK(combine(out, 64, "C:\\a.b", "c.d") == 0 && same(out, "C:\\a.b\\c.d"));
    CHECK(combine(small, 4, "C:\\a", "b") == 0x8007006Fu);
    CHECK(combine(out, 0, "C:\\a", "b") == 0x80070057u);
    CHECK(combine(out, 64, NULL, NULL) == 0 && units(out) == 0);
    {
        char fits[257];
        uint16_t big[300];

        memset(fits, 'a', 256);
        fits[256] = 0;
        CHECK(combine(big, 300, "C:\\", fits) == 0 && units(big) == 259);
    }

    R[1] = 0;
    ss_imp_GetActiveProcessorCount();
    CHECK(R[0] == 4);
    R[1] = 0xFFFF;
    ss_imp_GetActiveProcessorCount();
    CHECK(R[0] == 4);
    R[1] = 1;
    ss_imp_GetActiveProcessorCount();
    CHECK(R[0] == 0 && g_last_error == 87);

    ss_imp_CancelIoEx();
    CHECK(R[0] == 0 && g_last_error == 1168);

    R[8] = 0x9999;
    ss_imp_OpenProcess();
    CHECK(R[0] == 0 && g_last_error == 87);

    R[0] = 0;
    ss_imp_PssCaptureSnapshot();
    CHECK(R[0] == 50);

    memset(stk, 0, sizeof stk);
    saved_sp = addr(stk);
    R[1] = 0x80000001u;
    R[2] = addr(sub);
    R[8] = addr(&slot);
    R[4] = saved_sp;
    ss_imp_RegCreateKeyW();
    CHECK(R[0] == 0);
    CHECK(R[4] == saved_sp);
    CHECK(g_key_sub == addr(sub) && g_key_access == 0xF003Fu && g_key_options == 0 && g_key_out == addr(&slot));

    R[0] = 0;
    ss_imp_RegLoadKeyW();
    CHECK(R[0] == 1314);

    {
        uint16_t *srv = wide("srv");
        uint64_t hkey_out = 0;

        R[1] = addr(srv);
        R[2] = 0x80000002u;
        R[8] = addr(&hkey_out);
        ss_imp_RegConnectRegistryW();
        CHECK(R[0] == 53 && hkey_out == 0);
        free(srv);
    }

    R[1] = 0;
    ss_imp_AddDllDirectory();
    CHECK(R[0] == 0 && g_last_error == 50);

    ss_imp_FindFirstVolumeW();
    CHECK(R[0] == UINT64_C(0xFFFFFFFFFFFFFFFF) && g_last_error == 50);
    ss_imp_FindNextVolumeW();
    CHECK(R[0] == 0 && g_last_error == 6);

    ss_imp_CreateNamedPipeA();
    CHECK(R[0] == UINT64_C(0xFFFFFFFFFFFFFFFF) && g_last_error == 50);

    ss_imp_CreateWaitableTimerExW();
    CHECK(R[0] == 0 && g_last_error == 50);

    ss_imp_InitializeProcThreadAttributeList();
    CHECK(R[0] == 0 && g_last_error == 50);

    printf("ok\n");
    return 0;
}
"#;

/// The modes of the C harness that stop the run by name (exit 3): the answer of the wall is not modelled, so no value is made up.
const STOP_MODES: [(&str, &str); 10] = [
    ("flags", "STOP PathCchCombineEx: the PATHCCH_* flags"),
    ("long", "STOP PathCchCombineEx: a result of MAX_PATH units or more"),
    ("drive", "STOP PathCchCombineEx: a drive without a separator"),
    ("slash", "STOP PathCchCombineEx: a segment that the page normalizes"),
    ("trailing", "STOP PathCchCombineEx: a segment that the page normalizes"),
    (
        "volume",
        "STOP PathCchSkipRoot: a device path that is neither a drive nor a UNC form",
    ),
    (
        "physical",
        "STOP PathCchSkipRoot: a device path that is neither a drive nor a UNC form",
    ),
    (
        "bare_device",
        "STOP PathCchSkipRoot: a device path that is neither a drive nor a UNC form",
    ),
    ("unc_share", "STOP PathCchSkipRoot: a UNC path without a share name"),
    ("unc_server", "STOP PathCchSkipRoot: a UNC path without a server name"),
];

fn runtime_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime")
}

/// The text of `seed` from the line after its header line `head` (`# Issue #2742 `) up to the next line that starts with `# Issue #`, or to the end.
/// ship6-imports.txt is append-only (decision 0015), so a later section can follow this one. None when there is no header line `head`.
fn section_after<'a>(seed: &'a str, head: &str) -> Option<&'a str> {
    let mut start = None;
    let mut offset = 0;
    for line in seed.split_inclusive('\n') {
        match start {
            Some(from) if line.starts_with("# Issue #") => return Some(&seed[from..offset]),
            Some(_) => {}
            None if line.starts_with(head) => start = Some(offset + line.len()),
            None => {}
        }
        offset += line.len();
    }
    start.map(|from| &seed[from..])
}

fn seed_section() -> &'static str {
    section_after(SEED, "# Issue #2742 ").expect("ship6-imports.txt: the Issue #2742 section")
}

fn rows_of(section: &str) -> Vec<Vec<&str>> {
    section
        .lines()
        .filter(|line| !line.trim().is_empty() && !line.starts_with('#'))
        .map(|line| line.split_whitespace().collect())
        .collect()
}

fn section_rows() -> Vec<Vec<&'static str>> {
    rows_of(seed_section())
}

#[test]
fn section_after_stops_at_the_next_issue_header() {
    let seed = "\
row.dll EarlierApi ss_imp_EarlierApi
# Issue #2742 (python312.dll)
a.dll ApiA ss_imp_ApiA
# a comment
b.dll ApiB ss_imp_ApiB
# Issue #3000 (a later section)
c.dll ApiC ss_imp_ApiC
";
    let section = section_after(seed, "# Issue #2742 ").unwrap();
    assert_eq!(
        rows_of(section),
        vec![
            vec!["a.dll", "ApiA", "ss_imp_ApiA"],
            vec!["b.dll", "ApiB", "ss_imp_ApiB"]
        ]
    );
    assert!(section_after(seed, "# Issue #9 ").is_none());
}

#[test]
fn py312_rows_name_defined_walls_once() {
    let dir = runtime_dir();
    let wall = fs::read_to_string(dir.join("ss_wall_py312.c")).unwrap();
    let proc = fs::read_to_string(dir.join("ss_proc.c")).unwrap();
    let dlg1 = fs::read_to_string(dir.join("ss_wall_dlg1.c")).unwrap();
    let defined_in = |source: &str, func: &str| source.contains(&format!("void {func}(void)\n"));

    let rows = section_rows();
    assert_eq!(rows.len(), 44, "the rows of the Issue #2742 section");
    let mut pairs = BTreeSet::new();
    for row in &rows {
        let [dll, api, func] = row.as_slice() else {
            panic!("a row of the Issue #2742 section is not `<dll> <API> <function>`: {row:?}");
        };
        assert!(
            pairs.insert((dll.to_string(), api.to_string())),
            "{dll}!{api} is in the section twice"
        );
        assert!(
            defined_in(&wall, func) || defined_in(&proc, func) || defined_in(&dlg1, func),
            "{dll}!{api}: {func} is not defined in the runtime"
        );
    }

    let walls = wall.matches("\nvoid ss_imp_").count() + usize::from(wall.starts_with("void ss_imp_"));
    assert_eq!(walls, 42, "the walls that ss_wall_py312.c defines");
}

#[test]
fn py312_rows_match_the_unanswered_snapshot() {
    let snapshot =
        fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/py312_unanswered_imports.txt")).unwrap();
    let expected: BTreeSet<(String, String)> = snapshot
        .lines()
        .filter(|line| !line.trim().is_empty() && !line.starts_with('#'))
        .map(|line| {
            let parts: Vec<&str> = line.split_whitespace().collect();
            let [dll, api] = parts.as_slice() else {
                panic!("a snapshot line is not `<dll> <API>`: {line:?}");
            };
            (dll.to_string(), api.to_string())
        })
        .collect();
    let rows: BTreeSet<(String, String)> = section_rows()
        .iter()
        .map(|row| (row[0].to_string(), row[1].to_string()))
        .collect();
    assert_eq!(
        rows, expected,
        "the Issue #2742 rows are the python312.dll imports that had no row before"
    );
}

#[test]
fn py312_walls_answer_their_pages() {
    let base = Path::new(env!("CARGO_TARGET_TMPDIR"));
    let c_path = base.join("ss_py312_walls.c");
    let bin_path = base.join("ss_py312_walls.bin");
    fs::write(&c_path, C_PY312_HARNESS).expect("write C harness");
    let dir = runtime_dir();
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
        .arg(format!("-I{}", dir.display()))
        .arg(&c_path)
        .arg(dir.join("ss_wall_py312.c"))
        .arg("-o")
        .arg(&bin_path)
        .output()
        .expect("invoke cc");
    assert!(
        compile.status.success(),
        "cc failed:\n{}",
        String::from_utf8_lossy(&compile.stderr)
    );
    let run = Command::new(&bin_path).output().expect("run harness");
    let stops: Vec<_> = STOP_MODES
        .iter()
        .map(|(mode, expect)| {
            let out = Command::new(&bin_path)
                .arg(mode)
                .output()
                .expect("run harness in a stop mode");
            (*mode, *expect, out)
        })
        .collect();
    let _ = fs::remove_file(&c_path);
    let _ = fs::remove_file(&bin_path);
    assert!(
        run.status.success(),
        "harness failed:\nstdout: {}\nstderr: {}",
        String::from_utf8_lossy(&run.stdout),
        String::from_utf8_lossy(&run.stderr)
    );
    for (mode, expect, out) in stops {
        assert_eq!(out.status.code(), Some(3), "{mode}: the wall stops the run by name");
        assert!(
            String::from_utf8_lossy(&out.stderr).contains(expect),
            "{mode}: the stop names the wall and the reason:\n{}",
            String::from_utf8_lossy(&out.stderr)
        );
    }
}
