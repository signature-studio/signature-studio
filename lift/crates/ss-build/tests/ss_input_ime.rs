use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

struct TempFiles(Vec<PathBuf>);

impl Drop for TempFiles {
    fn drop(&mut self) {
        for path in &self.0 {
            let _ = fs::remove_file(path);
        }
    }
}

/// Issue #2251 (generic path of #1947): an IME's text (SS_TXT_*) reaches the focus window whatever its class: each unit is a WM_CHAR, a replaced or ended composition
/// takes its units away with a VK_BACK each, and a focus change takes the composition away where it was typed. A key an IME took is withheld from the window that
/// holds the composition only; the other windows get it as a key, and TranslateMessage makes no letter from it (Space, Enter and Escape keep theirs).
/// A dead key is such a key: it types no character of its physical key, and its accent comes as the commit of the browser's composition.
/// DefWindowProcW answers the composition messages with 0.
#[test]
fn ime_composition_reaches_the_focus_window_and_ime_keys_wait_for_it() {
    run_input_harness("ime", &[]);
}

#[test]
fn f12_dismisses_the_list_and_restores_only_the_hidden_workspace_panels() {
    run_input_harness("f12", &["f12"]);
}

fn run_input_harness(name: &str, args: &[&str]) {
    let runtime_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
    let harness = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/ss_input_ime_harness.c");
    let bin_path = runtime_dir.join(format!(".tmp-ss-input-{name}-{}.bin", std::process::id()));
    let _cleanup = TempFiles(vec![bin_path.clone()]);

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
        .arg(runtime_dir.join("ss_input.c"))
        .arg(runtime_dir.join("ss_cursor.c"))
        .arg("-o")
        .arg(&bin_path)
        .output()
        .expect("invoke cc to compile the ss_input IME harness");
    assert!(
        compile.status.success(),
        "cc failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        compile.status,
        String::from_utf8_lossy(&compile.stdout),
        String::from_utf8_lossy(&compile.stderr),
    );

    let run = Command::new(&bin_path)
        .args(args)
        .output()
        .expect("run the ss_input harness");
    assert!(
        run.status.success(),
        "ss_input IME harness failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        run.status,
        String::from_utf8_lossy(&run.stdout),
        String::from_utf8_lossy(&run.stderr),
    );
}
