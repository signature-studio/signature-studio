//! The helper row of Python312.dll (Issue #2716: lift/plugins/python312/plugin.tsv) has the installer's size and SHA-256
//! (inputs/installer-files.tsv). ss-build is a binary crate, so the test reads the two tables itself.

use std::fs;
use std::path::PathBuf;

fn repo_file(rel: &str) -> String {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../..");
    fs::read_to_string(root.join(rel)).unwrap_or_else(|e| panic!("{rel}: {e}"))
}

/// The tab-separated rows of a table, without its `#` notes and blank lines (the header is the first row).
fn rows(text: &str) -> Vec<Vec<&str>> {
    text.lines()
        .filter(|l| !l.trim().is_empty() && !l.starts_with('#'))
        .map(|l| l.split('\t').collect())
        .collect()
}

#[test]
fn the_python312_helper_row_has_the_installer_size_and_sha256() {
    let plugin_text = repo_file("lift/plugins/python312/plugin.tsv");
    let plugin = rows(&plugin_text);
    assert_eq!(
        plugin[0],
        ["key", "guest", "role", "sha256", "size", "hook", "args", "omit"]
    );
    let [_, row] = plugin.as_slice() else {
        panic!("python312/plugin.tsv: one DLL row, got {}", plugin.len() - 1)
    };
    assert_eq!(row[0], "python312.dll");
    assert_eq!(row[1], r"Shared\Python\python312.dll");
    assert_eq!(row[2], "補助");
    assert_eq!(row[5], "none");
    assert_eq!(row[7], "-");

    // ss_load.c step 3b finds this realmod for the relative request Python\Python312.dll (ss_realmod_find_relative): the request is the path suffix
    // of the row (shared\python\python312.dll, the guest path in lower case) without its leading shared\, and the key is the base name.
    let base_of = |path: &str| path.rsplit('\\').next().unwrap().to_ascii_lowercase();
    assert_eq!(row[0], base_of(row[1]));
    let suffix = row[1].to_ascii_lowercase();
    assert!(
        suffix.starts_with(r"shared\python\"),
        "{suffix}: the relative request Python\\Python312.dll is not under Shared\\Python"
    );

    let installer_text = repo_file("inputs/installer-files.tsv");
    let installer = rows(&installer_text);
    let want = installer
        .iter()
        .find(|r| r.first() == Some(&r"Shared\Python\python312.dll"))
        .expect("inputs/installer-files.tsv has no Shared\\Python\\python312.dll row");
    assert_eq!(want[1], "7003928");
    assert_eq!(
        want[2],
        "0cc4e557972488eb99ea4aeb3d29f3ade974ef3bcd47c211911489a189a0b6f2"
    );
    assert_eq!((row[3], row[4]), (want[2], want[1]));
}
