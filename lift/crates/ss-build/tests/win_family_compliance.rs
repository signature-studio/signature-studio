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

/// Compiles win_family_compliance_harness.c with ss_cursor.c, ss_loadimage.c, ss_spi.c and ss_class.c into bin_path.
fn compile_harness(bin_path: &Path) {
    let runtime_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
    let harness = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/win_family_compliance_harness.c");

    let compile = Command::new("cc")
        .args([
            "-std=gnu11",
            "-O2",
            "-pthread",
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
        .arg(runtime_dir.join("ss_class.c"))
        .arg("-o")
        .arg(bin_path)
        .output()
        .expect("invoke cc to compile the Cursor, LoadImage, SystemParametersInfo and window class family harness");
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

/// Issue #3045: the window class table takes registrations and lookups from any guest thread, accepts UTF-16 names above 0x7F and resolves an
/// atom in GetClassInfoW and in the CreateWindowExW lookup; a class that UnregisterClassW removed is not found.
#[test]
fn class_family_takes_threads_utf16_names_and_atoms() {
    let bin_path = repo_tmp(&format!("win_family_class_{}.bin", std::process::id()));
    let _cleanup = TempFiles(vec![bin_path.clone()]);
    compile_harness(&bin_path);

    let run = run_harness(&bin_path, "class");
    let stdout = String::from_utf8_lossy(&run.stdout);
    let stderr = String::from_utf8_lossy(&run.stderr);
    assert!(
        run.status.success(),
        "the window class family must pass (status {:?}):\nstdout:\n{stdout}\nstderr:\n{stderr}",
        run.status,
    );
    assert!(stdout.contains("ok class:"), "stdout:\n{stdout}");
}

/// Issue #3045: a class call with an hInstance that is neither the lifted DLL nor a loaded module still stops by name (no class of it can exist).
#[test]
fn class_family_still_stops_for_an_hinstance_that_is_not_loaded() {
    let bin_path = repo_tmp(&format!("win_family_class_stop_{}.bin", std::process::id()));
    let _cleanup = TempFiles(vec![bin_path.clone()]);
    compile_harness(&bin_path);

    let run = run_harness(&bin_path, "stop-class-hinst");
    let stdout = String::from_utf8_lossy(&run.stdout);
    let stderr = String::from_utf8_lossy(&run.stderr);
    assert_eq!(
        run.status.code(),
        Some(2),
        "an unloaded hInstance must stop (status {:?}):\nstdout:\n{stdout}\nstderr:\n{stderr}",
        run.status,
    );
    assert!(
        stderr.contains("ss_stop GetClassInfoW ") && stderr.contains("not a lifted or loaded module"),
        "stderr:\n{stderr}"
    );
    assert!(!stdout.contains("not stopped"), "stdout:\n{stdout}");
}

/// Compiles win_family_window_harness.c with ss_win.c and ss_class.c: the CreateWindowExW family and the menu handles that it keeps.
fn compile_window_harness(bin_path: &Path) {
    let runtime_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
    let harness = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/win_family_window_harness.c");

    let compile = Command::new("cc")
        .args([
            "-std=gnu11",
            "-O2",
            "-Wall",
            "-Wextra",
            "-Werror",
            // ss_win.c compares an int with a size_t at two lines (356, 8083); the product build does not pass -Wextra.
            "-Wno-sign-compare",
        ])
        .arg(format!("-I{}", runtime_dir.display()))
        .arg(&harness)
        .arg(runtime_dir.join("ss_win.c"))
        .arg(runtime_dir.join("ss_class.c"))
        .arg("-lm")
        .arg("-o")
        .arg(bin_path)
        .output()
        .expect("invoke cc to compile the CreateWindowExW family harness");
    assert!(
        compile.status.success(),
        "cc failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        compile.status,
        String::from_utf8_lossy(&compile.stdout),
        String::from_utf8_lossy(&compile.stderr),
    );
}

/// Issue #3045: CreateWindowExW takes a message-only window (HWND_MESSAGE) with any dwStyle and dwExStyle (it is never shown), a class of a loaded
/// module as its hInstance, and a top-level window with a non-NULL hMenu: GetMenu gives the handle back, and SetMenu(NULL) clears it.
#[test]
fn create_window_family_answers_message_only_styles_loaded_modules_and_menu_handles() {
    let bin_path = repo_tmp(&format!("win_family_window_{}.bin", std::process::id()));
    let _cleanup = TempFiles(vec![bin_path.clone()]);
    compile_window_harness(&bin_path);

    let run = run_harness(&bin_path, "window");
    let stdout = String::from_utf8_lossy(&run.stdout);
    let stderr = String::from_utf8_lossy(&run.stderr);
    assert!(
        run.status.success(),
        "the CreateWindowExW family must pass (status {:?}):\nstdout:\n{stdout}\nstderr:\n{stderr}",
        run.status,
    );
    assert!(stdout.contains("ok window:"), "stdout:\n{stdout}");
}

/// Issue #3045: a CreateWindowExW call with an hInstance that is neither the lifted DLL nor a loaded module still stops by name.
#[test]
fn create_window_family_still_stops_for_an_hinstance_that_is_not_loaded() {
    let bin_path = repo_tmp(&format!("win_family_window_stop_{}.bin", std::process::id()));
    let _cleanup = TempFiles(vec![bin_path.clone()]);
    compile_window_harness(&bin_path);

    let run = run_harness(&bin_path, "stop-hinst");
    let stdout = String::from_utf8_lossy(&run.stdout);
    let stderr = String::from_utf8_lossy(&run.stderr);
    assert_eq!(
        run.status.code(),
        Some(2),
        "an unloaded hInstance must stop (status {:?}):\nstdout:\n{stdout}\nstderr:\n{stderr}",
        run.status,
    );
    assert!(
        stderr.contains("ss_stop CreateWindowExW ") && stderr.contains("not a lifted or loaded module"),
        "stderr:\n{stderr}"
    );
    assert!(!stdout.contains("not stopped"), "stdout:\n{stdout}");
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

/// Compiles win_family_condvar_harness.c with ss_sys.c. The rest of the runtime is not linked: the paths that the harness runs do not reach it,
/// and the scheduler (ss_thread.c) is absent, so the one-thread path of SleepConditionVariableCS is the one that runs.
fn compile_condvar_harness(bin_path: &Path) {
    let runtime_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
    let harness = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/win_family_condvar_harness.c");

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
        .arg(runtime_dir.join("ss_sys.c"))
        .arg("-Wl,--unresolved-symbols=ignore-all")
        .arg("-o")
        .arg(bin_path)
        .output()
        .expect("invoke cc to compile the condition variable family harness");
    assert!(
        compile.status.success(),
        "cc failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        compile.status,
        String::from_utf8_lossy(&compile.stdout),
        String::from_utf8_lossy(&compile.stderr),
    );
}

/// Issue #3045: SleepConditionVariableCS with one guest thread. A time-out returns FALSE with ERROR_TIMEOUT (1460) and advances the clock, a zero
/// time-out returns FALSE at once after releasing and acquiring the section again, the section stays held at its recursion count (one thread
/// takes nothing in between), and a wake with no waiter leaves the variable untouched.
#[test]
fn condvar_family_one_thread_times_out_keeping_the_section_and_ignores_wakes_without_waiters() {
    let bin_path = repo_tmp(&format!("win_family_condvar_{}.bin", std::process::id()));
    let _cleanup = TempFiles(vec![bin_path.clone()]);
    compile_condvar_harness(&bin_path);

    let run = Command::new(&bin_path)
        .output()
        .expect("run the condition variable family harness");
    let stdout = String::from_utf8_lossy(&run.stdout);
    let stderr = String::from_utf8_lossy(&run.stderr);
    assert!(
        run.status.success(),
        "the condition variable family must pass (status {:?}):\nstdout:\n{stdout}\nstderr:\n{stderr}",
        run.status,
    );
    assert!(stdout.contains("ok condvar:"), "stdout:\n{stdout}");
}

/// Issue #3045: with one guest thread no wake can come, so an INFINITE wait on a condition variable stops by name (it would never return).
#[test]
fn condvar_family_stops_for_an_infinite_wait_with_one_thread() {
    let bin_path = repo_tmp(&format!("win_family_condvar_stop_{}.bin", std::process::id()));
    let _cleanup = TempFiles(vec![bin_path.clone()]);
    compile_condvar_harness(&bin_path);

    let run = Command::new(&bin_path)
        .arg("infinite")
        .output()
        .expect("run the condition variable family harness (infinite)");
    let stdout = String::from_utf8_lossy(&run.stdout);
    let stderr = String::from_utf8_lossy(&run.stderr);
    assert!(
        !run.status.success(),
        "an INFINITE wait with one thread must stop (status {:?}):\nstdout:\n{stdout}\nstderr:\n{stderr}",
        run.status,
    );
    assert!(
        stderr.contains("fle: SleepConditionVariableCS(") && stderr.contains("would never return"),
        "stderr:\n{stderr}"
    );
    assert!(!stdout.contains("not stopped"), "stdout:\n{stdout}");
}

/// Compiles win_family_condvar_coop_harness.c, which includes ss_thread.c (the scheduler of the cooperative guest threads), with ss_sys.c.
fn compile_condvar_coop_harness(bin_path: &Path) {
    let runtime_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
    let harness = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/win_family_condvar_coop_harness.c");

    let compile = Command::new("cc")
        .args([
            "-std=gnu11",
            "-O2",
            "-pthread",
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
        .arg(runtime_dir.join("ss_sys.c"))
        // ss_thread.c (included above) defines __wrap_pthread_mutex_lock and __wrap_pthread_mutex_unlock and calls __real_ for the
        // real ones, so every pthread_mutex call of the scheduler's own lock goes through them.
        .args(["-Wl,--wrap=pthread_mutex_lock", "-Wl,--wrap=pthread_mutex_unlock"])
        .arg("-o")
        .arg(bin_path)
        .output()
        .expect("invoke cc to compile the condition variable cooperative-thread harness");
    assert!(
        compile.status.success(),
        "cc failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        compile.status,
        String::from_utf8_lossy(&compile.stdout),
        String::from_utf8_lossy(&compile.stderr),
    );
}

/// Issue #3045: with cooperative guest threads (the scheduler of ss_thread.c), SleepConditionVariableCS parks the waiter on the scheduler: a
/// WakeConditionVariable of another thread wakes it before its time-out (TRUE), a finite time-out returns FALSE with ERROR_TIMEOUT (1460) once the
/// clock reaches it and the section is held again, and another thread takes the section while the waiter waits.
#[test]
fn condvar_family_cooperative_threads_wake_time_out_and_free_the_section() {
    let bin_path = repo_tmp(&format!("win_family_condvar_coop_{}.bin", std::process::id()));
    let _cleanup = TempFiles(vec![bin_path.clone()]);
    compile_condvar_coop_harness(&bin_path);

    let run = Command::new(&bin_path)
        .arg("coop")
        .output()
        .expect("run the condition variable cooperative-thread harness");
    let stdout = String::from_utf8_lossy(&run.stdout);
    let stderr = String::from_utf8_lossy(&run.stderr);
    assert!(
        run.status.success(),
        "the condition variable family with cooperative threads must pass (status {:?}):\nstdout:\n{stdout}\nstderr:\n{stderr}",
        run.status,
    );
    assert!(stdout.contains("ok condvar coop:"), "stdout:\n{stdout}");
}

/// Compiles win_family_condvar_threads_harness.c with ss_sys.c and pthreads: the OS workers of the harness wait on the futex of their own records.
fn compile_condvar_threads_harness(bin_path: &Path) {
    let runtime_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
    let harness = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/win_family_condvar_threads_harness.c");

    let compile = Command::new("cc")
        .args([
            "-std=gnu11",
            "-O2",
            "-pthread",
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
        .arg(runtime_dir.join("ss_sys.c"))
        .arg("-Wl,--unresolved-symbols=ignore-all")
        .arg("-o")
        .arg(bin_path)
        .output()
        .expect("invoke cc to compile the condition variable OS-thread harness");
    assert!(
        compile.status.success(),
        "cc failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        compile.status,
        String::from_utf8_lossy(&compile.stdout),
        String::from_utf8_lossy(&compile.stderr),
    );
}

/// Issue #3045: with OS workers, WakeConditionVariable releases one waiter of its variable (the one that waited longest) and WakeAllConditionVariable
/// releases the rest; a wake of another variable is not taken for a waiter, a wake with no waiter is lost (the waiter that follows it times out), and
/// a 0 ms wait releases the section so that another OS worker takes it during the wait.
#[test]
fn condvar_family_wakes_match_one_or_all_per_variable_across_os_threads() {
    let bin_path = repo_tmp(&format!("win_family_condvar_threads_{}.bin", std::process::id()));
    let _cleanup = TempFiles(vec![bin_path.clone()]);
    compile_condvar_threads_harness(&bin_path);

    let run = Command::new(&bin_path)
        .output()
        .expect("run the condition variable OS-thread harness");
    let stdout = String::from_utf8_lossy(&run.stdout);
    let stderr = String::from_utf8_lossy(&run.stderr);
    assert!(
        run.status.success(),
        "the condition variable family across OS threads must pass (status {:?}):\nstdout:\n{stdout}\nstderr:\n{stderr}",
        run.status,
    );
    assert!(stdout.contains("ok condvar threads:"), "stdout:\n{stdout}");
}
