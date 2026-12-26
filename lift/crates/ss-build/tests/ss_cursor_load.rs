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

/// Issue #3006: a non-NULL hInstance is a module's cursor, not a standard one, and the standard table answers only a NULL hInstance (IDC_ARROW included).
/// This harness links no module resources: the weak ss_cursor_load_named of decision 0125 is absent, so LoadCursorW stops and names the hInstance. A build
/// with ss_res.c loads the module's cursor by name or ordinal instead, so this test holds only for a build without ss_res.c.
#[test]
fn load_cursor_with_a_module_instance_stops_without_its_resources() {
    let bin_path = repo_tmp(&format!("ss_cursor_load_inst_{}.bin", std::process::id()));
    let _cleanup = TempFiles(vec![bin_path.clone()]);
    compile_harness(&bin_path);

    let run = run_harness(&bin_path, &["cursor-module", "400000", "32512"]);
    let stdout = String::from_utf8_lossy(&run.stdout);
    let stderr = String::from_utf8_lossy(&run.stderr);
    assert_eq!(
        run.status.code(),
        Some(2),
        "LoadCursorW must stop on a non-NULL hInstance (status {:?}):\nstdout:\n{stdout}\nstderr:\n{stderr}",
        run.status,
    );
    assert!(
        stderr.contains("ss_stop LoadCursorW ") && stderr.contains("hInstance is not NULL"),
        "the stop must name LoadCursorW and the hInstance:\n{stderr}",
    );
    assert!(
        !stdout.contains("not stopped"),
        "LoadCursorW must not return a handle for a module's cursor:\n{stdout}",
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
