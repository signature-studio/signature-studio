//! Issue #2742: the imports of Shared\Python\python312.dll from bcrypt, api-ms-win-core-path, ws2_32, version, advapi32 and kernel32 are answered, and their
//! answers are the documented ones. tests/fixtures/python312-win32-imports.txt is the static import directory of the image (the image is not in the repo):
//! every row must be answered by a row of harness/seeds/ship6-imports.txt (or TABLE), and the ws2_32 ordinals must name the functions of Wine's ws2_32.spec.
//! The rows that this issue adds (the section after its marker in ship6-imports.txt) must each be defined exactly once in lift/runtime/*.c: a second definition
//! is a wasm-ld duplicate symbol. The C harness tests/py312_walls_harness.c runs the new answers natively.

use ss_wasmgen::imports_table::{find_row, rows_with_extra, Row};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

/// The scratch directory of the C harness: inside the repository (AGENTS.md forbids files outside it), removed on exit.
struct ScratchDir(PathBuf);

impl Drop for ScratchDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn read(rel: &str) -> String {
    fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join(rel)).unwrap()
}

fn data_rows(text: &str) -> Vec<Vec<String>> {
    text.lines()
        .filter(|line| !line.trim().is_empty() && !line.starts_with('#'))
        .map(|line| line.split_whitespace().map(String::from).collect())
        .collect()
}

fn response_table() -> Vec<Row> {
    rows_with_extra(&read("../../harness/seeds/ship6-imports.txt")).unwrap()
}

/// The names of the ws2_32 ordinals in Wine's ws2_32.spec (tests/fixtures/wine-ws2_32-ordinals.txt): ordinal -> name.
fn wine_ws2_32_names() -> BTreeMap<u32, String> {
    read("tests/fixtures/wine-ws2_32-ordinals.txt")
        .lines()
        .filter(|line| !line.trim().is_empty() && !line.starts_with('#'))
        .map(|line| {
            let mut fields = line.split_whitespace();
            let n: u32 = fields.next().unwrap().parse().unwrap();
            let name = fields.nth(1).unwrap().split('(').next().unwrap().to_string();
            (n, name)
        })
        .collect()
}

/// The rows that this issue adds to harness/seeds/ship6-imports.txt: the data lines after its marker.
fn issue_rows() -> Vec<Vec<String>> {
    let text = read("../../harness/seeds/ship6-imports.txt");
    let start = text
        .find("# Issue #2742")
        .expect("ship6-imports.txt: no section of Issue #2742");
    data_rows(&text[start..])
}

#[test]
fn every_import_of_the_python_image_in_scope_is_answered() {
    let table = response_table();
    let names = wine_ws2_32_names();
    let rows = data_rows(&read("tests/fixtures/python312-win32-imports.txt"));
    assert_eq!(
        rows.len(),
        183,
        "the static import directory of python312.dll has 183 rows in these six DLLs"
    );

    let mut unanswered = Vec::new();
    for row in &rows {
        assert_eq!(row.len(), 3, "{row:?}: a row is <dll> <API> <kind>");
        let import = format!("{}!{}", row[0], row[1]);
        let Some(answer) = find_row(&table, &import) else {
            unanswered.push(import);
            continue;
        };
        if row[0] == "ws2_32.dll" {
            let n: u32 = row[1][1..].parse().unwrap();
            let name = names
                .get(&n)
                .unwrap_or_else(|| panic!("{import}: ordinal {n} is not in tests/fixtures/wine-ws2_32-ordinals.txt"));
            assert_eq!(
                answer.func,
                format!("ss_imp_{name}"),
                "{import}: the row does not name the Winsock function of the spec"
            );
        }
    }
    assert!(
        unanswered.is_empty(),
        "imports of python312.dll that no row answers: {unanswered:?}"
    );
}

#[test]
fn the_rows_of_this_issue_are_defined_once_in_the_runtime() {
    let runtime = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
    let mut sources = Vec::new();
    for entry in fs::read_dir(&runtime).unwrap() {
        let path = entry.unwrap().path();
        if path.extension().is_some_and(|ext| ext == "c") {
            sources.push(fs::read_to_string(&path).unwrap());
        }
    }
    let rows = issue_rows();
    assert_eq!(
        rows.len(),
        44,
        "the section of Issue #2742: 36 kernel32, 6 advapi32 and 2 api-ms-win-core-path rows"
    );
    for row in &rows {
        let func = &row[2];
        assert!(func.starts_with("ss_imp_"), "{row:?}: a runtime function");
        let definition = format!("void {func}(void)");
        let definitions: usize = sources
            .iter()
            .map(|source| {
                source
                    .lines()
                    .filter(|line| {
                        line.trim_start().strip_prefix(&definition).is_some_and(|tail| {
                            let tail = tail.trim();
                            tail.is_empty() || tail.starts_with('{')
                        })
                    })
                    .count()
            })
            .sum();
        assert_eq!(
            definitions, 1,
            "{row:?}: {func} must be defined once in lift/runtime/*.c (a second definition is a wasm-ld duplicate symbol)"
        );
    }
}

#[test]
fn the_python_walls_answer_their_documented_values() {
    let runtime_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
    let harness = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/py312_walls_harness.c");
    let scratch = ScratchDir(
        Path::new(env!("CARGO_MANIFEST_DIR")).join(format!("../../../.tmp-py312-walls-{}", std::process::id())),
    );
    fs::create_dir_all(&scratch.0).expect("create the scratch directory");
    let bin_path = scratch.0.join("py312_walls");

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
        .arg(runtime_dir.join("ss_wall_pathcch.c"))
        .arg(runtime_dir.join("ss_wall_py312.c"))
        .arg("-o")
        .arg(&bin_path)
        .output()
        .expect("invoke cc to compile the py312 walls harness");
    assert!(
        compile.status.success(),
        "cc failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        compile.status,
        String::from_utf8_lossy(&compile.stdout),
        String::from_utf8_lossy(&compile.stderr),
    );

    let run = Command::new(&bin_path).output().expect("run the py312 walls harness");
    assert!(
        run.status.success(),
        "py312 walls harness failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        run.status,
        String::from_utf8_lossy(&run.stdout),
        String::from_utf8_lossy(&run.stderr),
    );
}
