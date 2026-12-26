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

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..")
}

/// The VFS family of runtime/ss_vfs.c and the initialization-file walls of runtime/ss_wall_ia2v.c, checked natively by vfs_family_compliance_harness.c
/// (compiled with ss_vfs.c, ss_vmap.c, ss_wall_dlg1.c and ss_wall_ia2v.c; the ss_realmod_* functions of one fake real module are defined there, ss_realmod.c is not linked);
/// a lazy file over the 256 MiB resident limit opens, maps (CreateFileMappingW, MapViewOfFile) and reads without a stop, and a write or a SetEndOfFile answers the limit,
/// and a copy or a move of such a file (or of a tree that holds one) under the user's profile answers ERROR_DISK_FULL (112) and changes nothing:
/// GetFileInformationByHandleEx answers the standard get classes (0, 1, 2, 7, 8, 9, 16, 17, 18) and answers every other class with FALSE and ERROR_INVALID_PARAMETER (87)
/// without stopping; PathCanonicalizeW reads "/" as "\", drops the "\\?\" prefix, keeps the "X:" of a drive-relative path and fails a UNC path with ERROR_BAD_NETPATH (53);
/// CreateFileW, FindFirstFileExW and SetFileAttributesW answer a value they do not accept with INVALID_HANDLE_VALUE or 0 and 87 (and accept the standard hints and rights);
/// GetTempFileNameW with uUnique 0 creates the file of the first free name (a name that a streamed file holds is not free, and that file keeps its bytes); GetModuleFileNameW/A answer the executable, the lifted DLL, a registered real module and
/// the name of a virtual module in C:\Windows\System32 and the handle of no module (0 with 126); a UNC path (also \\?\UNC\) fails with ERROR_BAD_NETPATH (53) and a
/// drive-relative path is relative to the current folder; the volume root and a directory fail CreateFileW and CopyFileW with ERROR_ACCESS_DENIED (5) and do not stop;
/// a VST3 module in its bundle opens by its canonical path; the suffix rule of a real module path
/// (ss_realmod_path.h) matches its last components with a non-ASCII unit above them, and a path that the normalizer does not accept (a UNC path, a drive other
/// than C) matches no entry; GetPrivateProfileStringW/IntA and WritePrivateProfileStringW read and write
/// CP1252, UTF-8 and UTF-16 text of any size. The harness states each check in its own line. The Rust normalizer that the harness mocks (ss_rt_path_parse)
/// is tested by the unit tests of lift/crates/ss-rt-rust/src/path.rs.
#[test]
fn vfs_family_answers_standard_values_without_stopping() {
    let runtime_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
    let harness = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/vfs_family_compliance_harness.c");
    let bin_path = repo_root().join(format!(".tmp-vfs-family-compliance-{}.bin", std::process::id()));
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
        .arg(runtime_dir.join("ss_vfs.c"))
        .arg(runtime_dir.join("ss_vmap.c"))
        .arg(runtime_dir.join("ss_wall_dlg1.c"))
        .arg(runtime_dir.join("ss_wall_ia2v.c"))
        .arg("-o")
        .arg(&bin_path)
        .output()
        .expect("invoke cc to compile the vfs family harness");
    assert!(
        compile.status.success(),
        "cc failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        compile.status,
        String::from_utf8_lossy(&compile.stdout),
        String::from_utf8_lossy(&compile.stderr)
    );

    let run = Command::new(&bin_path).output().expect("run the vfs family harness");
    assert!(
        run.status.success(),
        "the vfs family harness failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        run.status,
        String::from_utf8_lossy(&run.stdout),
        String::from_utf8_lossy(&run.stderr)
    );
    assert_eq!(String::from_utf8_lossy(&run.stdout).trim(), "ok");
}

/// Issue #3043: the answer of GetFileInformationByHandleEx has exactly one row of the response table, the one of harness/seeds/ship6-imports.txt (#2742):
/// ss-wasmgen refuses a row that imports_table.rs TABLE repeats (parse_extra). The wall is in ss_wall_dlg1.c and hands the call to ss_vfs.c, which holds its classes.
#[test]
fn get_file_information_by_handle_ex_has_its_row_in_the_response_table() {
    let table =
        fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("../ss-wasmgen/src/imports_table.rs")).unwrap();
    assert_eq!(
        table.matches("\"GetFileInformationByHandleEx\"").count(),
        0,
        "imports_table.rs must not repeat the row of ship6-imports.txt for GetFileInformationByHandleEx"
    );
    let ship6 = fs::read_to_string(repo_root().join("lift/harness/seeds/ship6-imports.txt")).unwrap();
    assert_eq!(
        ship6
            .lines()
            .filter(|line| line.starts_with("kernel32.dll GetFileInformationByHandleEx "))
            .count(),
        1,
        "ship6-imports.txt must have exactly one row for GetFileInformationByHandleEx"
    );
    let dlg1 = fs::read_to_string(runtime_dir().join("ss_wall_dlg1.c")).unwrap();
    assert!(dlg1.contains("void ss_imp_GetFileInformationByHandleEx(void)\n"));
    let ss_vfs = fs::read_to_string(runtime_dir().join("ss_vfs.c")).unwrap();
    assert!(ss_vfs.contains("void ss_vfs_get_file_information_by_handle_ex(void)\n"));
}

/// Issue #3043 (item 5): a lazy index is read whole and may be up to 512 MiB, and the lazy seed files have no limit of their own (vfs_lazy.h does not compare with the limit).
#[test]
fn seed_file_limit_is_512_mib_and_lazy_files_have_no_limit() {
    let seed = fs::read_to_string(repo_root().join("lift/harness/vfs_seed.h")).unwrap();
    assert!(
        seed.contains("#define VS_MAX_FILE_BYTES (UINT64_C(512) << 20)"),
        "lift/harness/vfs_seed.h: VS_MAX_FILE_BYTES must be 512 MiB"
    );
    let lazy = fs::read_to_string(repo_root().join("lift/harness/vfs_lazy.h")).unwrap();
    assert!(
        !lazy.contains("VS_MAX_FILE_BYTES"),
        "lift/harness/vfs_lazy.h must not compare a lazy file with the eager limit"
    );
}

fn runtime_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime")
}
