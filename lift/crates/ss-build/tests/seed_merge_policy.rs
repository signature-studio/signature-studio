//! 追記専用の擬似 VA 表が、並列のブランチで同じ末尾へ行を足されたときに両方を残して自動マージされることを確かめる。
//! `.gitattributes` の `merge=union` は `git merge` が使う union ドライバで、`git merge-file --union` と同じ結果になる。

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

const UNION_PATHS: [&str; 3] = [
    "tools/e2e/README.md",
    "lift/harness/seeds/ship6-imports.txt",
    "lift/crates/ss-wasmgen/src/imports_table.rs",
];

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

#[test]
fn seed_tables_are_marked_merge_union() {
    let attributes = fs::read_to_string(repo_root().join(".gitattributes")).expect("read .gitattributes");
    let lines: Vec<&str> = attributes.lines().collect();
    for path in UNION_PATHS {
        let k = lines
            .iter()
            .position(|line| line.split_whitespace().eq([path, "merge=union"]))
            .unwrap_or_else(|| panic!("{path} has no `merge=union` line in .gitattributes"));
        assert!(
            k > 0 && lines[k - 1].starts_with('#'),
            "{path}: the line above the `merge=union` line must be a `#` comment giving the reason"
        );
    }
}

/// `git merge-file -p` の結果（終了コード、マージ結果）。終了コードは衝突の数で、`--union` のときは 0 になる。
fn merge_file(tag: &str, base: &str, ours: &str, theirs: &str, union: bool) -> (Option<i32>, String) {
    let stem = format!(".tmp-seed-merge-{tag}-{}", std::process::id());
    let root = repo_root();
    let [ours_path, base_path, theirs_path] =
        ["ours", "base", "theirs"].map(|side| root.join(format!("{stem}-{side}")));
    let _cleanup = TempFiles(vec![ours_path.clone(), base_path.clone(), theirs_path.clone()]);
    fs::write(&ours_path, ours).expect("write ours");
    fs::write(&base_path, base).expect("write base");
    fs::write(&theirs_path, theirs).expect("write theirs");
    let mut command = Command::new("git");
    command.arg("merge-file").arg("-p");
    if union {
        command.arg("--union");
    }
    let output = command
        .arg(&ours_path)
        .arg(&base_path)
        .arg(&theirs_path)
        .output()
        .expect("run git merge-file");
    (
        output.status.code(),
        String::from_utf8(output.stdout).expect("merge result is UTF-8"),
    )
}

/// 同じ基底の末尾へ両ブランチが行を足すと、`--union` なしでは衝突し、`--union` ありでは両方の行を残して自動マージされる。
fn assert_union_keeps_both(tag: &str, base: &str, ours: &str, theirs: &str, expected: &str) {
    let (plain, _) = merge_file(&format!("{tag}-plain"), base, ours, theirs, false);
    assert_eq!(
        plain,
        Some(1),
        "{tag}: without --union the two appended rows must conflict"
    );
    let (union, merged) = merge_file(&format!("{tag}-union"), base, ours, theirs, true);
    assert!(
        !merged.contains("<<<<<<<") && !merged.contains("=======") && !merged.contains(">>>>>>>"),
        "{tag}: --union left conflict markers:\n{merged}"
    );
    assert_eq!(union, Some(0), "{tag}: --union must merge without conflict");
    assert_eq!(
        merged, expected,
        "{tag}: both appended rows must remain after the base rows, in order"
    );
}

#[test]
fn ship6_style_rows_appended_at_end_survive_union_merge() {
    let base = "# 追記専用の表（テスト用の固定の基底）\n\
                ws2_32.dll #116 ss_imp_WSACleanup\n\
                iphlpapi.dll GetAdaptersInfo ss_imp_GetAdaptersInfo\n";
    let row_a = "winmm.dll timeBeginPeriod ss_imp_timeBeginPeriod\n";
    let row_b = "wininet.dll InternetOpenA ss_imp_InternetOpenA\n";
    assert_union_keeps_both(
        "ship6",
        base,
        &format!("{base}{row_a}"),
        &format!("{base}{row_b}"),
        &format!("{base}{row_a}{row_b}"),
    );
}

#[test]
fn table_rows_inserted_before_closing_line_survive_union_merge() {
    let base = "const TABLE: &[(&str, &str, &str, &str)] = &[\n\
                \x20   (\"kernel32.dll\", \"TlsAlloc\", \"ss_imp_TlsAlloc\", \"jmp_imp:TlsAlloc\"),\n\
                \x20   (\"kernel32.dll\", \"LocalAlloc\", \"ss_imp_LocalAlloc\", \"jmp_imp:LocalAlloc\"),\n\
                ];\n";
    let row_a = "    (\"winmm.dll\", \"timeBeginPeriod\", \"ss_imp_timeBeginPeriod\", \"jmp_imp:timeBeginPeriod\"),\n";
    let row_b = "    (\"wininet.dll\", \"InternetOpenA\", \"ss_imp_InternetOpenA\", \"jmp_imp:InternetOpenA\"),\n";
    let (head, closing) = base.split_at(base.len() - "];\n".len());
    assert_union_keeps_both(
        "table",
        base,
        &format!("{head}{row_a}{closing}"),
        &format!("{head}{row_b}{closing}"),
        &format!("{head}{row_a}{row_b}{closing}"),
    );
}
