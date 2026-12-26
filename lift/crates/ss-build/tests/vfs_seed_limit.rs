use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

/// The start-up of the seeding neither reads nor hashes a file of the list (#1345), so the SHA-256 field is all zeros here and is never checked.
const SHA256_UNCHECKED: &str = "0000000000000000000000000000000000000000000000000000000000000000";

struct ScratchDir(PathBuf);

impl Drop for ScratchDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn scratch(name: &str) -> ScratchDir {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join(format!("../../../.tmp-vfs-seed-limit-{}-{name}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).expect("create the scratch directory");
    ScratchDir(dir)
}

fn compile_harness(scratch: &Path) -> PathBuf {
    let runtime_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
    let harness_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../harness");
    let harness = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/vfs_seed_limit_harness.c");
    let bin_path = scratch.join("vfs-seed-limit");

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
        .arg(format!("-I{}", harness_dir.display()))
        .arg(&harness)
        .arg(runtime_dir.join("ss_vfs.c"))
        .arg("-o")
        .arg(&bin_path)
        .output()
        .expect("invoke cc to compile the vfs_seed harness");
    assert!(
        compile.status.success(),
        "cc failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        compile.status,
        String::from_utf8_lossy(&compile.stdout),
        String::from_utf8_lossy(&compile.stderr),
    );
    bin_path
}

/// Makes a sparse host file of `size` bytes in `root` and runs the harness on a list of one row that puts it on the volume.
fn seed_one_file(bin: &Path, root: &Path, name: &str, size: u64) -> Output {
    let host = fs::File::create(root.join(name)).expect("create the host file");
    host.set_len(size).expect("make the host file sparse");
    drop(host);
    let list = root.join("seed.tsv");
    fs::write(
        &list,
        format!("C:\\Program Files\\Shared\\{name}\t{name}\t{SHA256_UNCHECKED}\n"),
    )
    .expect("write the seed list");
    Command::new(bin)
        .env("SS_VFS_SEED", &list)
        .env("SS_VFS_SEED_ROOT", root)
        .output()
        .expect("run the vfs_seed harness")
}

/// Issue #3077: like seed_one_file, with the host file's modification time set to `mtime`. The harness prints the write time of the file on the volume.
fn seed_one_file_probed(bin: &Path, root: &Path, name: &str, mtime: SystemTime) -> Output {
    let host = fs::File::create(root.join(name)).expect("create the host file");
    host.set_len(3).expect("make the host file 3 bytes");
    host.set_modified(mtime).expect("set the host file's modification time");
    drop(host);
    let list = root.join("seed.tsv");
    fs::write(
        &list,
        format!("C:\\Program Files\\Shared\\{name}\t{name}\t{SHA256_UNCHECKED}\n"),
    )
    .expect("write the seed list");
    Command::new(bin)
        .arg(format!("C:\\Program Files\\Shared\\{name}"))
        .env("SS_VFS_SEED", &list)
        .env("SS_VFS_SEED_ROOT", root)
        .output()
        .expect("run the vfs_seed harness")
}

/// Issue #2893: the shared core of an external plugin is 76,642,304 bytes (it was refused above 64 MiB).
/// A sparse file of that size is put on the volume, and the seeding finishes.
#[test]
fn a_seed_file_of_76_642_304_bytes_is_put_on_the_volume() {
    let dir = scratch("put");
    let root = fs::canonicalize(&dir.0).expect("canonicalize the scratch directory");
    let bin = compile_harness(&root);

    let run = seed_one_file(&bin, &root, "shared-core.core_64", 76_642_304);
    let stdout = String::from_utf8_lossy(&run.stdout);
    let stderr = String::from_utf8_lossy(&run.stderr);
    assert!(
        run.status.success(),
        "a seed file of 76,642,304 bytes must be put (status {:?}):\nstdout:\n{stdout}\nstderr:\n{stderr}",
        run.status,
    );
    assert!(
        stdout.contains("vfs seed: done, 1 files"),
        "the seeding must finish with the file:\n{stdout}",
    );
}

/// Issue #3043: a seed file has no size limit, since its bytes are read when the guest reads them (vfs_lazy.h). A sparse file of 512 MiB + 1 bytes is put on the volume.
#[test]
fn a_seed_file_over_512_mib_is_put_on_the_volume() {
    let dir = scratch("put-large");
    let root = fs::canonicalize(&dir.0).expect("canonicalize the scratch directory");
    let bin = compile_harness(&root);

    let run = seed_one_file(&bin, &root, "over-512-mib.core_64", 536_870_913);
    let stdout = String::from_utf8_lossy(&run.stdout);
    let stderr = String::from_utf8_lossy(&run.stderr);
    assert!(
        run.status.success(),
        "a seed file of 536,870,913 bytes must be put (status {:?}):\nstdout:\n{stdout}\nstderr:\n{stderr}",
        run.status,
    );
    assert!(
        stdout.contains("vfs seed: done, 1 files"),
        "the seeding must finish with the file:\n{stdout}",
    );
}

/// Issue #3043: a lazy index is read whole at the start-up, so it is limited to 512 MiB (vfs_seed.h VS_MAX_FILE_BYTES). An index of 536,870,913 bytes is refused before anything is put, and the message names the host file and the limit.
#[test]
fn a_lazy_index_over_512_mib_is_refused_by_its_name() {
    let dir = scratch("refuse");
    let root = fs::canonicalize(&dir.0).expect("canonicalize the scratch directory");
    let bin = compile_harness(&root);

    let name = "too-large.ix";
    let host = fs::File::create(root.join(name)).expect("create the index file");
    host.set_len(536_870_913).expect("make the index file sparse");
    drop(host);
    let list = root.join("seed.tsv");
    fs::write(
        &list,
        format!("C:\\Program Files\\Shared\\\t@lazy:{name}\t{SHA256_UNCHECKED}\n"),
    )
    .expect("write the seed list");
    let run = Command::new(&bin)
        .env("SS_VFS_SEED", &list)
        .env("SS_VFS_SEED_ROOT", &root)
        .output()
        .expect("run the vfs_seed harness");
    let stdout = String::from_utf8_lossy(&run.stdout);
    let stderr = String::from_utf8_lossy(&run.stderr);
    assert!(
        !run.status.success(),
        "a lazy index of 536,870,913 bytes must be refused (status {:?}):\nstdout:\n{stdout}\nstderr:\n{stderr}",
        run.status,
    );
    assert!(
        stderr.contains(name) && stderr.contains("is larger than 512 MiB"),
        "the refusal must name the host file and the limit:\n{stderr}",
    );
    assert!(
        !stdout.contains("vfs seed: done"),
        "a refused list must not finish:\n{stdout}",
    );
}

/// Issue #3077: the browser host reports a modification time of 0 when it does not know one. A seed file with that time is dated the volume's
/// clock start (SS_VFS_CLOCK_START, 2021-01-01T00:00:00Z), not 1970-01-01, whose time_t 0 makes the kHs Filter loader take the absent debug core.
/// A seed file with a modification time keeps it: FILETIME = Unix seconds * 10^7 + 116,444,736,000,000,000.
#[test]
fn a_seed_file_without_a_modification_time_is_dated_the_clock_start() {
    let dir = scratch("mtime");
    let root = fs::canonicalize(&dir.0).expect("canonicalize the scratch directory");
    let bin = compile_harness(&root);

    let run = seed_one_file_probed(&bin, &root, "unknown-time.core_64", UNIX_EPOCH);
    let stdout = String::from_utf8_lossy(&run.stdout);
    let stderr = String::from_utf8_lossy(&run.stderr);
    assert!(
        run.status.success(),
        "the seeding must finish (status {:?}):\nstdout:\n{stdout}\nstderr:\n{stderr}",
        run.status,
    );
    assert!(
        stdout.contains("wt 132539328000000000"),
        "a seed file with mtime 0 must be dated SS_VFS_CLOCK_START (132539328000000000):\n{stdout}",
    );
}

/// Issue #3077: the modification time of a seed file that has one is kept (1,700,000,000 Unix seconds = 133444736000000000 FILETIME ticks).
#[test]
fn a_seed_file_with_a_modification_time_keeps_it() {
    let dir = scratch("keep-mtime");
    let root = fs::canonicalize(&dir.0).expect("canonicalize the scratch directory");
    let bin = compile_harness(&root);

    let run = seed_one_file_probed(
        &bin,
        &root,
        "dated.core_64",
        UNIX_EPOCH + Duration::from_secs(1_700_000_000),
    );
    let stdout = String::from_utf8_lossy(&run.stdout);
    let stderr = String::from_utf8_lossy(&run.stderr);
    assert!(
        run.status.success(),
        "the seeding must finish (status {:?}):\nstdout:\n{stdout}\nstderr:\n{stderr}",
        run.status,
    );
    assert!(
        stdout.contains("wt 133444736000000000"),
        "a seed file with mtime 1700000000 must keep it (133444736000000000):\n{stdout}",
    );
}

/// Issue #3295: 30,000 seed rows in one directory are all put. The time of the seeding is printed for the report and is not checked.
#[test]
fn thirty_thousand_seed_rows_in_one_directory_are_all_put() {
    const ROWS: usize = 30_000;
    let dir = scratch("thirty-thousand");
    let root = fs::canonicalize(&dir.0).expect("canonicalize the scratch directory");
    let bin = compile_harness(&root);

    let mut rows = String::new();
    for i in 0..ROWS {
        let name = format!("part-{i:05}.bin");
        fs::write(root.join(&name), [0u8]).expect("create the host file");
        rows.push_str(&format!(
            "C:\\Program Files\\Shared\\{name}\t{name}\t{SHA256_UNCHECKED}\n"
        ));
    }
    let list = root.join("seed.tsv");
    fs::write(&list, rows).expect("write the seed list");

    let started = Instant::now();
    let run = Command::new(&bin)
        .env("SS_VFS_SEED", &list)
        .env("SS_VFS_SEED_ROOT", &root)
        .output()
        .expect("run the vfs_seed harness");
    eprintln!(
        "vfs seed of {ROWS} rows in one directory: {:.3} s",
        started.elapsed().as_secs_f64()
    );
    let stdout = String::from_utf8_lossy(&run.stdout);
    let stderr = String::from_utf8_lossy(&run.stderr);
    assert!(
        run.status.success(),
        "the seeding of {ROWS} rows must finish (status {:?}):\nstderr:\n{stderr}",
        run.status,
    );
    assert!(
        stdout.contains("vfs seed: done, 30000 files"),
        "the seeding must put all {ROWS} rows:\nstderr:\n{stderr}",
    );
}
