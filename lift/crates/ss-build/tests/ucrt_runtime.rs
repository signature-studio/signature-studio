use ss_wasmgen::imports_table::{find_row, rows_with_extra, Row};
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

fn shipping_response_rows() -> Vec<Row> {
    rows_with_extra(include_str!("../../../harness/seeds/ship6-imports.txt")).expect("valid shipping response table")
}

/// Issue #2743: the UCRT and vcruntime140.dll rows that Shared\Python\python312.dll needs. Every such row names a runtime function, and each of
/// those functions is defined in a runtime source file (runtime/ss_*.c), so the row is answered by code and not only by a name.
#[test]
fn every_ucrt_and_vcruntime_row_names_a_function_the_runtime_defines() {
    let lift = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let rows = shipping_response_rows();
    let crt: Vec<_> = rows
        .iter()
        .filter(|row| row.dll.starts_with("api-ms-win-crt-") || row.dll == "vcruntime140.dll")
        .collect();
    assert!(crt.len() >= 80, "only {} UCRT and vcruntime140.dll rows", crt.len());

    let mut defined = String::new();
    for entry in fs::read_dir(lift.join("runtime")).expect("read lift/runtime") {
        let path = entry.expect("runtime entry").path();
        let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("").to_string();
        if name.starts_with("ss_") && name.ends_with(".c") {
            defined.push_str(&fs::read_to_string(&path).expect("read a runtime source"));
        }
    }
    let defines = |func: &str| {
        let api = func.trim_start_matches("ss_imp_");
        defined.contains(&format!("void {func}(void)"))
            || defined.contains(&format!("UCRT_MATH1({api}, "))
            || defined.contains(&format!("UCRT_MATH2({api}, "))
    };
    let missing: Vec<&str> = crt
        .iter()
        .filter(|row| !defines(&row.func))
        .map(|row| row.api.as_str())
        .collect();
    assert!(
        missing.is_empty(),
        "UCRT and vcruntime140.dll rows with no runtime definition: {missing:?}"
    );
}

/// Issue #2743: every import of Shared\Python\python312.dll from the UCRT and vcruntime140.dll (tests/python312_crt_imports.txt, the list that
/// ss-wasmgen audit-imports gives for the file) has a row, in TABLE or in the shipping list. An import with no row is a call that the run does not answer.
#[test]
fn every_python312_crt_import_has_a_row() {
    let imports = include_str!("python312_crt_imports.txt");
    let rows = shipping_response_rows();

    let mut total = 0;
    let mut missing = Vec::new();
    for line in imports.lines().filter(|l| !l.trim().is_empty() && !l.starts_with('#')) {
        let f: Vec<&str> = line.split_whitespace().collect();
        assert_eq!(f.len(), 2, "a python312 import is <dll> <API>: {line}");
        total += 1;
        if find_row(&rows, &format!("{}!{}", f[0], f[1])).is_none() {
            missing.push(format!("{} {}", f[0], f[1]));
        }
    }
    assert_eq!(
        total, 178,
        "the python312.dll list has 178 UCRT and vcruntime140.dll imports (ss-pe's real-DLL gate checks the list against the PE)"
    );
    assert!(missing.is_empty(), "python312.dll imports with no row: {missing:?}");
}

/// Issue #2743: the UCRT answers are built in with the rest of the runtime, with no conditional compilation (L-002).
#[test]
fn ucrt_runtime_source_has_no_conditional_compilation() {
    let runtime_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
    let source = fs::read_to_string(runtime_dir.join("ss_ucrt.c")).expect("read runtime/ss_ucrt.c");
    assert!(!source.contains("#if"), "ss_ucrt.c has a conditional compilation");
}

/// Issue #2743: the functions of ss_ucrt.c behave as the C standard and the page of each function give. The harness (tests/ucrt_runtime_harness.c)
/// runs ss_ucrt.c natively, with the stand-ins of the other runtime files: the start-up cells, the wide and narrow strings, ctype, strtol, setlocale,
/// _heapmin, the environment (_wgetenv, _wputenv, _wputenv_s), _wgetcwd, the clock and _time64, signal and raise, _exit (in a child
/// process), the console, the process functions, strerror and the errno messages. The environment rows include __p__wenviron, whose array follows the
/// puts (_wputenv, _wputenv_s) as _wgetenv does.
#[test]
fn ucrt_functions_behave_as_the_c_standard_and_the_pages_give() {
    let runtime_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
    let harness = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/ucrt_runtime_harness.c");
    let bin_path = Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!("ss_ucrt_runtime_{}.bin", std::process::id()));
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
            "-pthread",
        ])
        .arg(format!("-I{}", runtime_dir.display()))
        .arg(&harness)
        .arg(runtime_dir.join("ss_ucrt.c"))
        .arg("-o")
        .arg(&bin_path)
        .arg("-lm")
        .output()
        .expect("invoke cc to compile the UCRT harness");
    assert!(
        compile.status.success(),
        "cc failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        compile.status,
        String::from_utf8_lossy(&compile.stdout),
        String::from_utf8_lossy(&compile.stderr),
    );

    let run = Command::new(&bin_path).output().expect("run the UCRT harness");
    assert!(
        run.status.success(),
        "UCRT harness failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        run.status,
        String::from_utf8_lossy(&run.stdout),
        String::from_utf8_lossy(&run.stderr),
    );
    assert_eq!(String::from_utf8_lossy(&run.stdout).trim(), "ok");
}

/// The body of the runtime function `func` (its definition `void func(void)` and the braces that follow it), or None when no runtime source defines it.
fn function_body(source: &str, func: &str) -> Option<String> {
    let head = format!("void {func}(void)");
    let at = source.find(&head)?;
    let open = at + source[at..].find('{')?;
    let mut depth = 0usize;
    for (i, c) in source[open..].char_indices() {
        match c {
            '{' => depth += 1,
            '}' => {
                depth -= 1;
                if depth == 0 {
                    return Some(source[open..open + i + 1].to_string());
                }
            }
            _ => {}
        }
    }
    None
}

/// Issue #2743: no python312.dll import of the UCRT or vcruntime140.dll is answered by a stub. A stub is a body that calls ucrt_unmodelled (a named
/// failure that the page does not give) or ss_warn (a named answer with no model behind it). The bodies are read from every runtime source file, and
/// an import whose function has no body in them is reported too (it is not answered at all).
#[test]
fn every_python312_crt_import_is_implemented_and_not_a_stub() {
    let lift = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let imports = include_str!("python312_crt_imports.txt");
    let rows = shipping_response_rows();
    let mut defined = String::new();
    for entry in fs::read_dir(lift.join("runtime")).expect("read lift/runtime") {
        let path = entry.expect("runtime entry").path();
        let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("").to_string();
        if name.starts_with("ss_") && name.ends_with(".c") {
            defined.push_str(&fs::read_to_string(&path).expect("read a runtime source"));
        }
    }
    let mut undefined = Vec::new();
    let mut stubs = Vec::new();
    for line in imports.lines().filter(|l| !l.trim().is_empty() && !l.starts_with('#')) {
        let (dll, api) = line.split_once(' ').expect("<dll> <API>");
        let import = format!("{dll}!{api}");
        let row = find_row(&rows, &import).unwrap_or_else(|| panic!("unanswered: {import}"));
        match function_body(&defined, &row.func) {
            None => undefined.push(import),
            Some(body) if body.contains("ucrt_unmodelled(") || body.contains("ss_warn(") => stubs.push(import),
            Some(_) => {}
        }
    }
    assert!(
        undefined.is_empty(),
        "python312.dll imports with no runtime body: {undefined:?}"
    );
    assert!(stubs.is_empty(), "python312.dll imports answered by a stub: {stubs:?}");
}
