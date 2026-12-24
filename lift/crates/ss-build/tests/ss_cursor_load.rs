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

/// Issue #3077 (kHs Filter): HeartCore.core_64 loads IDC_HAND (32649) with LoadCursorW(NULL, IDC_HAND). The fourteen standard identifiers are answered
/// by LoadCursorW and by LoadImageW(NULL, ..., IMAGE_CURSOR, 32, 32, LR_SHARED), each with the handle of ss_cursor_image_handle_of.
#[test]
fn load_cursor_and_load_image_answer_the_fourteen_standard_cursors() {
    let bin_path = repo_tmp(&format!("ss_cursor_load_{}.bin", std::process::id()));
    let _cleanup = TempFiles(vec![bin_path.clone()]);
    compile_harness(&bin_path);

    let run = run_harness(&bin_path, &[]);
    assert!(
        run.status.success(),
        "the fourteen standard cursors must be answered (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        run.status,
        String::from_utf8_lossy(&run.stdout),
        String::from_utf8_lossy(&run.stderr),
    );
}

/// Issue #3077: an identifier outside the fourteen standard cursors stops the run, through LoadCursorW and through LoadImageW. IDC_ICON (32641) is not
/// loaded by the guest and is not answered: no handle is made up for it.
#[test]
fn an_identifier_outside_the_fourteen_stops_load_cursor_and_load_image() {
    let bin_path = repo_tmp(&format!("ss_cursor_load_stop_{}.bin", std::process::id()));
    let _cleanup = TempFiles(vec![bin_path.clone()]);
    compile_harness(&bin_path);

    for (mode, api) in [("cursor", "LoadCursorW"), ("image", "LoadImageW")] {
        let run = run_harness(&bin_path, &[mode, "32641"]);
        let stdout = String::from_utf8_lossy(&run.stdout);
        let stderr = String::from_utf8_lossy(&run.stderr);
        assert_eq!(
            run.status.code(),
            Some(2),
            "{api} must stop on IDC_ICON 32641 (status {:?}):\nstdout:\n{stdout}\nstderr:\n{stderr}",
            run.status,
        );
        assert!(
            stderr.contains(&format!("ss_stop {api} ")) && stderr.contains("MAKEINTRESOURCE(32641)"),
            "the stop must name {api} and the identifier:\n{stderr}",
        );
        assert!(
            !stdout.contains("not stopped"),
            "{api} must not return a handle for IDC_ICON:\n{stdout}",
        );
    }
}
