use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

/// The scratch directory of the test: inside the repository (AGENTS.md forbids files outside it), removed on exit.
struct ScratchDir(PathBuf);

impl Drop for ScratchDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// Issue #2711: the "no network" answers of runtime/ss_wall_net.c return the values their pages document: WSAStartup WSASYSNOTREADY, the other
/// Winsock calls that need a started Winsock WSANOTINITIALISED (with SOCKET_ERROR or INVALID_SOCKET), htons and htonl are computed, and GetAdaptersInfo
/// ERROR_NO_DATA (ERROR_INVALID_PARAMETER for a NULL size pointer). inet_addr is not in that list: it reads the a.b.c.d form only (a choice of ss_wall_net.c;
/// the 1-3 part forms of its page answer INADDR_NONE), so its cases pin that choice. net_walls_harness.c is compiled with ss_wall_net.c.
#[test]
fn the_no_network_answers_return_their_values() {
    let runtime_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
    let harness = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/net_walls_harness.c");
    let scratch = ScratchDir(
        Path::new(env!("CARGO_MANIFEST_DIR")).join(format!("../../../.tmp-net-walls-{}", std::process::id())),
    );
    fs::create_dir_all(&scratch.0).expect("create the scratch directory");
    let bin_path = scratch.0.join("net_walls");

    let compile = Command::new("cc")
        .args([
            "-std=gnu11",
            "-O2",
            "-Wall",
            "-Wextra",
            "-Werror",
            "-Wno-attributes",
            "-Wno-unused-parameter",
        ])
        .arg(format!("-I{}", runtime_dir.display()))
        .arg(&harness)
        .arg(runtime_dir.join("ss_wall_net.c"))
        .arg("-o")
        .arg(&bin_path)
        .output()
        .expect("invoke cc to compile the ss_wall_net harness");
    assert!(
        compile.status.success(),
        "cc failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        compile.status,
        String::from_utf8_lossy(&compile.stdout),
        String::from_utf8_lossy(&compile.stderr),
    );

    let run = Command::new(&bin_path).output().expect("run the ss_wall_net harness");
    assert!(
        run.status.success(),
        "ss_wall_net harness failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        run.status,
        String::from_utf8_lossy(&run.stdout),
        String::from_utf8_lossy(&run.stderr),
    );
}
