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

/// Issue #2756: the CRT fd and FILE layer (runtime/ss_ucrt_stdio.c) on the virtual volume (ss_vfs_crt_*). The C harness runs the fd and FILE functions natively:
/// a write, a close and a read back (fputs, fwrite, fputc, fgets, fread, getc, rewind, ftell, _wopen, _open (narrow name), _write, _lseek, _read, _close, setvbuf,
/// clearerr; the fopen append modes "ab" and "a+b" write at the end), a missing file (NULL or -1 with errno 2), a lazy file of the install tree read through its reader, a read-only file (a write, a truncating or an
/// appending open fail with errno 13), the standard streams (stdout and stderr go to the engine's stderr, stdin is at its end, and _kbhit answers 0), _umask (the previous mask; other
/// bits are EINVAL) and _wstat64i32 (the mode and the size of a file; errno 2 for a missing one, 22 for a trailing separator on an existing file, and 0 for a
/// trailing separator on an existing directory).
/// A byte pushed back by ungetc is read first by _read (stdin too), a SEEK_CUR _lseek counts it as read back, and a successful seek or a write drops it.
/// SetEndOfFile (ss_wall_dlg1.c) on a range that another handle has locked fails with ERROR_LOCK_VIOLATION (33), and the cut is done once the lock is released.
/// ReadFile (ss_vfs.c) reads zero bytes at a locked position with success, but a one-byte read there fails with 33.
/// fseek, _fseeki64 and _ftelli64 move the pointer for SEEK_SET, SEEK_CUR and SEEK_END and clear the end-of-file flag; a bad whence or a position before the start
/// is -1 with errno 22, and a closed stream is -1 with errno 9. The narrow fopen and _errno (the address of the errno) are checked with them.
/// _O_TEMPORARY and the fopen letter D remove the file at its last close (errno 2 after it); the letter T is a hint and the file stays.
/// ss_ucrt_stdio_harness.c has the checks; the stderr of a passing run carries the stdout and stderr lines.
#[test]
fn crt_fd_and_file_layer_reads_and_writes_the_volume() {
    let runtime_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
    let harness = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/ss_ucrt_stdio_harness.c");
    let bin_path =
        Path::new(env!("CARGO_MANIFEST_DIR")).join(format!("../../../.tmp-ss-ucrt-stdio-{}.bin", std::process::id()));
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
        .arg(runtime_dir.join("ss_ucrt_stdio.c"))
        .arg(runtime_dir.join("ss_vfs.c"))
        .arg(runtime_dir.join("ss_wall_dlg1.c"))
        .arg("-o")
        .arg(&bin_path)
        .output()
        .expect("invoke cc to compile the ss_ucrt_stdio harness");
    assert!(
        compile.status.success(),
        "cc failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        compile.status,
        String::from_utf8_lossy(&compile.stdout),
        String::from_utf8_lossy(&compile.stderr),
    );

    let run = Command::new(&bin_path).output().expect("run the ss_ucrt_stdio harness");
    let stderr = String::from_utf8_lossy(&run.stderr);
    assert!(
        run.status.success(),
        "ss_ucrt_stdio harness failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        run.status,
        String::from_utf8_lossy(&run.stdout),
        stderr,
    );
    assert!(
        stderr.contains("hello stdout")
            && stderr.contains("hello stderr")
            && stderr.contains("fd two")
            && stderr.contains("printf stderr: 42"),
        "stdout and stderr writes must reach the engine's stderr:\n{stderr}",
    );
}

const STDIO: &str = "api-ms-win-crt-stdio-l1-1-0.dll";
const FILESYSTEM: &str = "api-ms-win-crt-filesystem-l1-1-0.dll";
const PYTHON312: &str = "Shared\\Python\\python312.dll";

/// The rows of one DLL in TABLE (imports_table.rs): (api, handler symbol, handler name) of each `("<dll>", "<api>", "<symbol>", "<handler>")` tuple. The text is
/// compared without whitespace, so rustfmt's line breaks do not matter.
fn table_rows(dll: &str) -> Vec<(String, String, String)> {
    let table =
        fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("../ss-wasmgen/src/imports_table.rs")).unwrap();
    let compact: String = table.split_whitespace().collect();
    let head = format!("(\"{dll}\",\"");
    compact
        .match_indices(&head)
        .map(|(at, _)| {
            let parts: Vec<&str> = compact[at + head.len()..].split('"').collect();
            (parts[0].to_string(), parts[2].to_string(), parts[4].to_string())
        })
        .collect()
}

/// The runtime sources (runtime/*.c): each handler symbol of a row must be defined in one of them, or the link fails at the first import that uses it.
fn runtime_sources() -> String {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
    let mut text = String::new();
    for entry in fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.extension().is_some_and(|e| e == "c") {
            text.push_str(&fs::read_to_string(path).unwrap());
        }
    }
    text
}

/// Issue #2756: every row of the stdio-l1 and filesystem-l1 DLLs (TABLE, and the seed rows of ship6-imports.txt) names a handler `ss_imp_<api>` with the name
/// `jmp_imp:<api>`, and the runtime defines that handler. Both DLLs have rows.
#[test]
fn crt_rows_name_a_runtime_handler() {
    let runtime = runtime_sources();
    let seeds = include_str!("../../../harness/seeds/ship6-imports.txt");
    for dll in [STDIO, FILESYSTEM] {
        let rows = table_rows(dll);
        assert!(!rows.is_empty(), "imports_table.rs has no row of {dll}");
        for (api, symbol, handler) in &rows {
            assert_eq!(symbol, &format!("ss_imp_{api}"), "{dll}!{api}");
            assert_eq!(handler, &format!("jmp_imp:{api}"), "{dll}!{api}");
            assert!(
                runtime.contains(&format!("void {symbol}(void)")),
                "{dll}!{api}: no runtime definition of {symbol}"
            );
        }
        for line in seeds.lines().filter(|l| l.starts_with(dll)) {
            let cols: Vec<&str> = line.split_whitespace().collect();
            assert_eq!(cols.len(), 3, "seed row of {dll}: {line}");
            assert!(
                runtime.contains(&format!("void {}(void)", cols[2])),
                "seed row {line}: no runtime definition"
            );
        }
    }
}

/// Check the registrations against the in-scope audit snapshot. The real-DLL test in ss-pe checks that snapshot against the PE imports.
#[test]
fn crt_registrations_match_the_audit_snapshot() {
    let extract = include_str!("ss_ucrt_stdio_imports.tsv");
    let seeds = include_str!("../../../harness/seeds/ship6-imports.txt");
    for dll in [STDIO, FILESYSTEM] {
        let mut imported: Vec<String> = extract
            .lines()
            .filter(|l| !l.starts_with('#'))
            .filter_map(|l| {
                let cols: Vec<&str> = l.split('\t').collect();
                assert_eq!(cols.len(), 5, "row of the PE extract: {l}");
                (cols[0] == dll).then(|| cols[1].to_string())
            })
            .collect();
        imported.sort();
        imported.dedup();
        let mut answered: Vec<String> = table_rows(dll)
            .into_iter()
            .map(|(api, _, _)| api)
            .chain(
                seeds
                    .lines()
                    .filter(|l| l.starts_with(dll))
                    .map(|l| l.split_whitespace().nth(1).unwrap_or("").to_string()),
            )
            .collect();
        let registered = answered.len();
        answered.sort();
        answered.dedup();
        assert_eq!(
            answered.len(),
            registered,
            "{dll}: a function is registered more than once"
        );
        assert_eq!(
            answered, imported,
            "{dll}: imports_table.rs and ship6-imports.txt differ from the in-scope audit snapshot"
        );
    }
}

/// Issue #2756: python312.dll imports the stdio-l1 and filesystem-l1 DLLs. The installer manifest (inputs/installer-files.tsv, column 5 of the
/// Shared\Python\python312.dll row) lists the DLLs python312.dll imports.
#[test]
fn crt_dlls_are_imported_by_python312() {
    let manifest =
        fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../inputs/installer-files.tsv")).unwrap();
    let imports = manifest
        .lines()
        .find_map(|line| {
            let cols: Vec<&str> = line.split('\t').collect();
            (cols.first() == Some(&PYTHON312)).then(|| cols.get(4).copied().unwrap_or(""))
        })
        .expect("inputs/installer-files.tsv has a row for Shared\\Python\\python312.dll");
    let dlls: Vec<String> = imports.split(';').map(|d| d.to_ascii_lowercase()).collect();
    for dll in [STDIO, FILESYSTEM] {
        assert!(
            dlls.contains(&dll.to_string()),
            "python312.dll imports {dll} (inputs/installer-files.tsv): {imports}"
        );
    }
}
