use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

struct TempFiles(Vec<PathBuf>);

impl Drop for TempFiles {
    fn drop(&mut self) {
        for path in &self.0 {
            let _ = fs::remove_file(path);
        }
    }
}

/// A file of the repository's `.tmp-*` names (AGENTS.md: no file outside the repository).
fn repo_tmp(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .join(format!(".tmp-{name}"))
}

/// Compiles ss_cursor_load_harness.c with ss_cursor.c and ss_loadimage.c into bin_path.
fn compile_harness(bin_path: &Path) {
    let runtime_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
    let harness = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/ss_cursor_load_harness.c");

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
            "-Wno-unused-parameter",
        ])
        .arg(format!("-I{}", runtime_dir.display()))
        .arg(&harness)
        .arg(runtime_dir.join("ss_cursor.c"))
        .arg(runtime_dir.join("ss_loadimage.c"))
        .arg("-o")
        .arg(bin_path)
        .output()
        .expect("invoke cc to compile the LoadCursorW and LoadImageW harness");
    assert!(
        compile.status.success(),
        "cc failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        compile.status,
        String::from_utf8_lossy(&compile.stdout),
        String::from_utf8_lossy(&compile.stderr),
    );
}

fn run_harness(bin_path: &Path, args: &[&str]) -> Output {
    Command::new(bin_path)
        .args(args)
        .output()
        .expect("run the LoadCursorW and LoadImageW harness")
}

/// Issue #3077 (kHs Filter): HeartCore.core_64 loads IDC_HAND (32649) with LoadCursorW(NULL, IDC_HAND). The eighteen standard identifiers are answered
/// by LoadCursorW and by LoadImageW(NULL, ..., IMAGE_CURSOR, 32, 32, LR_SHARED), each with the handle of ss_cursor_image_handle_of.
/// Issue #3472: the harness also checks the cursors of real modules at the limit (k = 1023 is shared, k = 1024 is not).
#[test]
fn load_cursor_and_load_image_answer_the_eighteen_standard_cursors() {
    let bin_path = repo_tmp(&format!("ss_cursor_load_{}.bin", std::process::id()));
    let _cleanup = TempFiles(vec![bin_path.clone()]);
    compile_harness(&bin_path);

    let run = run_harness(&bin_path, &[]);
    assert!(
        run.status.success(),
        "the eighteen standard cursors must be answered (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        run.status,
        String::from_utf8_lossy(&run.stdout),
        String::from_utf8_lossy(&run.stderr),
    );
}

/// Issue #3388: an identifier that is not a standard cursor does not stop the run. LoadCursorW and LoadImageW return NULL and set
/// ERROR_RESOURCE_TYPE_NOT_FOUND (1813); no handle is made up for it. 32700 is not an identifier of any standard cursor.
#[test]
fn an_undefined_identifier_returns_null_and_resource_type_not_found() {
    let bin_path = repo_tmp(&format!("ss_cursor_load_undefined_{}.bin", std::process::id()));
    let _cleanup = TempFiles(vec![bin_path.clone()]);
    compile_harness(&bin_path);

    for mode in ["cursor", "image"] {
        let run = run_harness(&bin_path, &[mode, "32700"]);
        let stdout = String::from_utf8_lossy(&run.stdout);
        let stderr = String::from_utf8_lossy(&run.stderr);
        assert!(
            run.status.success(),
            "{mode} must not stop on an undefined identifier (status {:?}):\nstdout:\n{stdout}\nstderr:\n{stderr}",
            run.status,
        );
        assert!(
            stdout.contains("handle=0 last_error=1813"),
            "{mode} must return NULL with ERROR_RESOURCE_TYPE_NOT_FOUND:\n{stdout}",
        );
    }
}

/// The value of the integer literal that follows `prefix` on the first line of `path` that holds it. UINT64_C(...) is looked through, the spaces after the
/// name and the underscores are ignored, a hexadecimal literal starts with 0x, and a decimal one may end with a u suffix.
fn literal_after(path: &str, prefix: &str) -> u64 {
    let text = fs::read_to_string(path).unwrap_or_else(|e| panic!("{path}: {e}"));
    let line = text
        .lines()
        .find(|l| l.contains(prefix))
        .unwrap_or_else(|| panic!("{path}: no line with {prefix:?}"));
    let rest = &line[line.find(prefix).unwrap() + prefix.len()..];
    let rest = rest.trim_start().strip_prefix("UINT64_C(").unwrap_or(rest.trim_start());
    let token: String = rest
        .chars()
        .take_while(|c| c.is_ascii_hexdigit() || *c == 'x' || *c == '_')
        .filter(|c| *c != '_')
        .collect();
    match token.strip_prefix("0x") {
        Some(hex) => {
            u64::from_str_radix(hex, 16).unwrap_or_else(|_| panic!("{path}: {prefix:?} is not a hexadecimal number"))
        }
        None => token
            .parse()
            .unwrap_or_else(|_| panic!("{path}: {prefix:?} is not a number")),
    }
}

/// Issue #3472: the cursor handles of a real module are one formula in the C runtime (ss_cursor.c and ss_loadimage.h) and in the Rust runtime (res.rs).
/// Their bases and strides are equal, the slots of one module fit in one stride, and the handles of the 1023 modules that the table holds (k = 1..1023)
/// lie below SS_HOOK_HANDLE_BASE (ss_win.c). The sizes that bound the modules are one: RM_MAX (ss_realmod.c) = 1024, the shared-cursor bound and the
/// harness and selftest arrays = RM_MAX, the image table VQ_MAX_IMAGES = RM_MAX + 1 (the FLEngine's image and one per module), IH_MAX_MODS = RM_MAX (ss_vmap.c).
#[test]
fn the_real_module_cursor_stride_and_the_module_limit_are_the_same_in_c_and_rust() {
    let runtime = concat!(env!("CARGO_MANIFEST_DIR"), "/../../runtime");
    let c_cursor = format!("{runtime}/ss_cursor.c");
    let c_loadimage = format!("{runtime}/ss_loadimage.h");
    let rust_res = concat!(env!("CARGO_MANIFEST_DIR"), "/../ss-rt-rust/src/res.rs");

    let stride = literal_after(&c_cursor, "#define SHARED_MODULE_STRIDE ");
    assert_eq!(stride, 0x800, "the stride of the cursors of a real module");
    assert_eq!(
        literal_after(&c_loadimage, "#define SS_LI_REALMOD_STRIDE "),
        stride,
        "ss_loadimage.h"
    );
    assert_eq!(
        literal_after(rust_res, "pub const SS_LI_REALMOD_STRIDE: u64 = "),
        stride,
        "res.rs"
    );

    let base = literal_after(&c_cursor, "#define SHARED_MODULE_BASE ");
    assert_eq!(
        literal_after(&c_loadimage, "#define SS_LI_MODULE_HANDLE_BASE "),
        base,
        "ss_loadimage.h"
    );
    assert_eq!(
        literal_after(rust_res, "pub const SS_LI_MODULE_HANDLE_BASE: u64 = "),
        base,
        "res.rs"
    );
    let hook = literal_after(&format!("{runtime}/ss_win.c"), "#define SS_HOOK_HANDLE_BASE ");

    let named_first = literal_after(&c_loadimage, "#define SS_LI_NAMED_FIRST ");
    let named_max = literal_after(&c_loadimage, "#define SS_LI_NAMED_MAX ");
    assert!(
        4 * (named_first + named_max) <= stride,
        "the named slots fit in one stride"
    );
    let last_named = base + stride * 1023 + 4 * (named_first + named_max - 1);
    assert!(
        last_named < hook,
        "the cursors of the 1023rd module end at {last_named:#x}, below the hook handles at {hook:#x}"
    );
    assert!(
        base + stride * 1024 <= hook,
        "a 1024th module's cursors would start at {:#x}, above the hook handles",
        base + stride * 1024
    );

    let rm_max = literal_after(&format!("{runtime}/ss_realmod.c"), "#define RM_MAX ");
    assert_eq!(rm_max, 1024);
    assert_eq!(
        literal_after(&c_cursor, "#define SHARED_MODULE_REALMODS "),
        rm_max,
        "ss_cursor.c"
    );
    assert_eq!(
        literal_after(&format!("{runtime}/ss_vmap.c"), "#define VQ_MAX_IMAGES "),
        rm_max + 1,
        "ss_vmap.c: the FLEngine's image and one per module"
    );
    assert_eq!(
        literal_after(&format!("{runtime}/ss_vmap.c"), "#define IH_MAX_MODS "),
        rm_max,
        "ss_vmap.c: the hook modules"
    );
    let harness = concat!(env!("CARGO_MANIFEST_DIR"), "/../../harness/two");
    assert_eq!(
        literal_after(&format!("{harness}/main_two.c"), "enum { MAIN_REAL_MAX = "),
        rm_max,
        "main_two.c"
    );
    assert_eq!(
        literal_after(&format!("{harness}/response_file_selftest.c"), "#define REAL_MAX "),
        rm_max,
        "response_file_selftest.c"
    );
}
