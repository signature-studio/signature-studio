use std::env;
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

/// Issue #2345 (#2301): the default processing of WM_SETCURSOR shows the sizing cursor of a sizing border (HTLEFT ... HTBOTTOMRIGHT): IDC_SIZEWE for the left and right edges,
/// IDC_SIZENS for the top and bottom edges, IDC_SIZENWSE and IDC_SIZENESW for the corners. A point of the client area keeps the class cursor, and the other non-client points keep the arrow.
/// The handles come from ss_cursor_image_handle_of, so the test compiles ss_cursor.c with ss_input.c and the harness.
#[test]
fn default_set_cursor_shows_the_sizing_cursor_of_each_sizing_border() {
    let runtime_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
    let harness = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/ss_input_setcursor_harness.c");
    let bin_path = env::temp_dir().join(format!("ss_input_setcursor_{}.bin", std::process::id()));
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
        .expect("invoke cc to compile the ss_input WM_SETCURSOR harness");
    assert!(
        compile.status.success(),
        "cc failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        compile.status,
        String::from_utf8_lossy(&compile.stdout),
        String::from_utf8_lossy(&compile.stderr),
    );

    let run = Command::new(&bin_path)
        .output()
        .expect("run the ss_input WM_SETCURSOR harness");
    assert!(
        run.status.success(),
        "ss_input WM_SETCURSOR harness failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        run.status,
        String::from_utf8_lossy(&run.stdout),
        String::from_utf8_lossy(&run.stderr),
    );
}
