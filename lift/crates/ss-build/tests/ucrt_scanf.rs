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

/// Issue #3041: the scanf engine (runtime/ss_ucrt_stdio.c: __stdio_common_vsscanf and __stdio_common_vswscanf) replaces the stops that
/// ucrt_vsscanf_converts_the_directives_and_counts_the_stores (c_runtime_fixes.rs) used to pin (an unknown conversion and a secure buffer that is too small).
/// ucrt_scanf_harness.c runs both entries natively, narrow and wide: the integers (the width, the assignment suppression, the sign, the length modifiers hh h
/// l ll L I64 I32 Z and a bare I), the strings and the characters (the width, the wide destination, %S and %C in the other width, and the unit of a wide scanf
/// with and without the legacy wide option), the sets %[ (a range, a negated set, a leading ]), the floating-point fields (strtod and strtof), %n, the skipped
/// white space, the empty input (-1), an input that ends in the middle of a conversion (-1 before the first completed conversion, else the count so far), the
/// match failure in the middle (the assignments so far), an unknown conversion (the assignments so far, no stop), an unknown option bit (ignored), and the NULL
/// and the missing arguments (-1). A stop of the run aborts the harness, so the test fails then.
#[test]
fn scanf_engine_converts_narrow_and_wide_input_without_stopping_the_run() {
    let runtime_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
    let harness = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/ucrt_scanf_harness.c");
    let bin_path =
        Path::new(env!("CARGO_MANIFEST_DIR")).join(format!("../../../.tmp-ucrt-scanf-{}.bin", std::process::id()));
    let _cleanup = TempFiles(vec![bin_path.clone()]);

    let compile = Command::new("cc")
        .args(["-std=gnu11", "-O2", "-Wall", "-Wextra", "-Werror"])
        .arg(format!("-I{}", runtime_dir.display()))
        .arg(&harness)
        .arg(runtime_dir.join("ss_ucrt_stdio.c"))
        .arg("-o")
        .arg(&bin_path)
        .output()
        .expect("invoke cc to compile the ucrt_scanf harness");
    assert!(
        compile.status.success(),
        "cc failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        compile.status,
        String::from_utf8_lossy(&compile.stdout),
        String::from_utf8_lossy(&compile.stderr),
    );

    let run = Command::new(&bin_path).output().expect("run the ucrt_scanf harness");
    let stderr = String::from_utf8_lossy(&run.stderr);
    assert!(
        run.status.success(),
        "ucrt_scanf harness failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        run.status,
        String::from_utf8_lossy(&run.stdout),
        stderr,
    );
}
