use ss_wasmgen::imports_table::{find_row, parse_extra, rows_with_extra};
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

/// Compiles win_family_compliance_harness.c with ss_cursor.c, ss_loadimage.c and ss_spi.c into bin_path.
fn compile_harness(bin_path: &Path) {
    let runtime_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
    let harness = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/win_family_compliance_harness.c");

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
        .arg(runtime_dir.join("ss_spi.c"))
        .arg("-o")
        .arg(bin_path)
        .output()
        .expect("invoke cc to compile the Cursor, LoadImage and SystemParametersInfo family harness");
    assert!(
        compile.status.success(),
        "cc failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        compile.status,
        String::from_utf8_lossy(&compile.stdout),
        String::from_utf8_lossy(&compile.stderr),
    );
}

fn run_harness(bin_path: &Path, mode: &str) -> Output {
    Command::new(bin_path)
        .arg(mode)
        .output()
        .expect("run the Cursor, LoadImage and SystemParametersInfo family harness")
}

/// Issue #3388: LoadCursorW and LoadImageW answer the eighteen standard IDC_* cursors and the seven standard IDI_* icons with one shared handle
/// each; an identifier outside those sets returns NULL with ERROR_RESOURCE_TYPE_NOT_FOUND (1813) and does not stop the run.
#[test]
fn cursor_and_load_image_family_answers_standard_identifiers_and_fails_the_others() {
    let bin_path = repo_tmp(&format!("win_family_cursor_{}.bin", std::process::id()));
    let _cleanup = TempFiles(vec![bin_path.clone()]);
    compile_harness(&bin_path);

    let run = run_harness(&bin_path, "cursor");
    let stdout = String::from_utf8_lossy(&run.stdout);
    let stderr = String::from_utf8_lossy(&run.stderr);
    assert!(
        run.status.success(),
        "the Cursor and LoadImage family must pass (status {:?}):\nstdout:\n{stdout}\nstderr:\n{stderr}",
        run.status,
    );
    assert!(
        stdout.contains("ok cursor: 18 cursors and 7 icons"),
        "stdout:\n{stdout}"
    );
}

/// Issue #3388: SystemParametersInfoW answers the queries of the family with their values, and fails every undefined action or argument form
/// with FALSE and ERROR_INVALID_PARAMETER (87) without writing the buffer.
#[test]
fn spi_family_answers_queries_and_fails_undefined_forms() {
    let bin_path = repo_tmp(&format!("win_family_spi_{}.bin", std::process::id()));
    let _cleanup = TempFiles(vec![bin_path.clone()]);
    compile_harness(&bin_path);

    let run = run_harness(&bin_path, "spi");
    let stdout = String::from_utf8_lossy(&run.stdout);
    let stderr = String::from_utf8_lossy(&run.stderr);
    assert!(
        run.status.success(),
        "the SystemParametersInfoW family must pass (status {:?}):\nstdout:\n{stdout}\nstderr:\n{stderr}",
        run.status,
    );
    assert!(stdout.contains("ok spi:"), "stdout:\n{stdout}");
}

/// Issue #3388: LoadImageA is reached only through its row of harness/seeds/ship6-imports.txt (TABLE has none). The row must be the one that the
/// wiring table answers user32.dll!LoadImageA with (rows_with_extra and find_row, as the audit reads them), and the function it names must be
/// defined by runtime/ss_loadimage.c.
#[test]
fn load_image_a_is_reached_through_its_ship6_row() {
    let lift = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let seeds = fs::read_to_string(lift.join("harness/seeds/ship6-imports.txt")).expect("read ship6-imports.txt");
    let extra =
        parse_extra(&seeds).expect("ship6-imports.txt: no duplicate row, and no row that TABLE already answers");
    let rows = extra
        .iter()
        .filter(|(dll, api, _)| dll == "user32.dll" && api == "LoadImageA")
        .count();
    assert_eq!(
        rows, 1,
        "user32.dll LoadImageA must have exactly one row in ship6-imports.txt"
    );

    let table = rows_with_extra(&seeds).expect("ship6-imports.txt parses");
    let row = find_row(&table, "user32.dll!LoadImageA").expect("the wiring table answers user32.dll!LoadImageA");
    assert_eq!(row.func, "ss_imp_LoadImageA");
    assert_eq!(row.handler, "jmp_imp:LoadImageA");

    let source = fs::read_to_string(lift.join("runtime/ss_loadimage.c")).expect("read ss_loadimage.c");
    assert!(
        source.lines().any(|line| line == "void ss_imp_LoadImageA(void)"),
        "runtime/ss_loadimage.c must define {}",
        row.func,
    );
}

/// Issue #3388: the forms that stay unanswered still stop by name (a bitmap, a module's icon); only the undefined identifiers and the undefined
/// SystemParametersInfoW forms stopped being stops.
#[test]
fn unanswered_image_forms_still_stop_by_name() {
    let bin_path = repo_tmp(&format!("win_family_stop_{}.bin", std::process::id()));
    let _cleanup = TempFiles(vec![bin_path.clone()]);
    compile_harness(&bin_path);

    for (mode, why) in [
        ("stop-bitmap", "type 0 is neither IMAGE_CURSOR (2) nor IMAGE_ICON (1)"),
        ("stop-icon-module", "the icons of a module are not answered"),
    ] {
        let run = run_harness(&bin_path, mode);
        let stdout = String::from_utf8_lossy(&run.stdout);
        let stderr = String::from_utf8_lossy(&run.stderr);
        assert_eq!(
            run.status.code(),
            Some(2),
            "{mode} must stop (status {:?}):\nstdout:\n{stdout}\nstderr:\n{stderr}",
            run.status,
        );
        assert!(
            stderr.contains("ss_stop LoadImageW ") && stderr.contains(why),
            "the stop must name LoadImageW and the form ({why}):\n{stderr}",
        );
        assert!(
            !stdout.contains("not stopped"),
            "{mode} must not return a handle:\n{stdout}"
        );
    }
}
