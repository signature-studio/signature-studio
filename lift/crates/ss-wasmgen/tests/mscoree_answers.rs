//! Issue #2543: the mscoree.dll answers, run natively (mscoree_answers_harness.c with runtime/ss_mscoree.c). _CorDllMain returns FALSE with the last error
//! 1114, and the run goes on. CorExitProcess is an exit request: it stops the run by name, with the exit code, and does not return.
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

const SS_STOP_STATUS: i32 = 3;

fn run_harness(mode: &str) -> Output {
    let manifest = Path::new(env!("CARGO_MANIFEST_DIR"));
    let runtime_dir = manifest.join("../../runtime");
    let harness = manifest.join("tests/mscoree_answers_harness.c");
    let bin_path: PathBuf = Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!("mscoree_answers_{mode}"));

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
        .arg(runtime_dir.join("ss_mscoree.c"))
        .arg("-o")
        .arg(&bin_path)
        .output()
        .expect("invoke cc to compile the mscoree.dll answers harness");
    assert!(
        compile.status.success(),
        "cc failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        compile.status,
        String::from_utf8_lossy(&compile.stdout),
        String::from_utf8_lossy(&compile.stderr),
    );

    let run = Command::new(&bin_path)
        .arg(mode)
        .output()
        .expect("run the mscoree.dll answers harness");
    let _ = fs::remove_file(&bin_path);
    run
}

#[test]
fn dll_main_answers_false_with_the_dll_init_error_and_the_run_goes_on() {
    let run = run_harness("dll_main");
    assert!(
        run.status.success(),
        "harness failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        run.status,
        String::from_utf8_lossy(&run.stdout),
        String::from_utf8_lossy(&run.stderr),
    );
    assert!(String::from_utf8_lossy(&run.stdout).contains("ok _CorDllMain"));
}

#[test]
fn corexitprocess_stops_the_run_by_name_with_the_exit_code() {
    let run = run_harness("exit_process");
    let stderr = String::from_utf8_lossy(&run.stderr);
    assert_eq!(
        run.status.code(),
        Some(SS_STOP_STATUS),
        "CorExitProcess did not stop the run (status {:?}):\nstderr:\n{stderr}",
        run.status,
    );
    assert!(
        stderr.contains("ss_stop CorExitProcess"),
        "stop line does not name the call:\n{stderr}"
    );
    assert!(
        stderr.contains("exit code 42"),
        "stop line does not show the exit code:\n{stderr}"
    );
}
