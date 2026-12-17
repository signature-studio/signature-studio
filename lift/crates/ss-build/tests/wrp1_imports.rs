use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};

fn seed_path(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../harness/seeds")
        .join(name)
}

fn split_rows(text: &str) -> Vec<Vec<String>> {
    text.lines()
        .filter(|line| !line.trim().is_empty() && !line.starts_with('#'))
        .map(|line| line.split_whitespace().map(String::from).collect())
        .collect()
}

fn rows_of(name: &str) -> Vec<Vec<String>> {
    split_rows(&fs::read_to_string(seed_path(name)).unwrap())
}

fn runtime_source() -> String {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
    let mut text = String::new();
    for entry in fs::read_dir(&dir).unwrap() {
        let path = entry.unwrap().path();
        if path.extension().is_some_and(|ext| ext == "c") {
            text.push_str(&fs::read_to_string(&path).unwrap());
            text.push('\n');
        }
    }
    text
}

/// The C sources that every engine build links: the runtime and the VST3 glue of harness/two/wrp1_vst3_imp.c (harness/two/harness-inputs.txt).
fn engine_source() -> String {
    let glue = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../harness/two/wrp1_vst3_imp.c");
    runtime_source() + &fs::read_to_string(glue).unwrap()
}

#[test]
fn wrp1_rows_name_defined_runtime_functions() {
    let rows = rows_of("wrp1-imports.txt");
    let source = engine_source();
    let mut pairs = BTreeSet::new();
    for row in &rows {
        assert_eq!(row.len(), 3, "a row is <dll> <API> <runtime function>: {row:?}");
        assert!(row[0].ends_with(".dll") || row[0].ends_with(".drv"), "{row:?}");
        assert!(
            pairs.insert((row[0].to_lowercase(), row[1].clone())),
            "the (dll, API) pair is listed twice: {row:?}"
        );
        let definition = format!("void {}(void)", row[2]);
        assert!(
            source.lines().any(|line| line.starts_with(&definition)),
            "{row:?}: no runtime definition"
        );
    }
}

/// The (dll, API) pairs that a wiring table answers: the rows of the TABLE of ss-wasmgen (imports_table.rs, every quoted DLL name followed by the
/// quoted API name) and the rows of harness/seeds/ship6-imports.txt (the --extra-imports list of the plugin modules).
fn wired_pairs() -> BTreeSet<(String, String)> {
    let table =
        fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("../ss-wasmgen/src/imports_table.rs")).unwrap();
    let quoted: Vec<&str> = table.split('"').skip(1).step_by(2).collect();
    let mut pairs: BTreeSet<(String, String)> = quoted
        .windows(2)
        .filter(|w| w[0].ends_with(".dll") || w[0].ends_with(".drv"))
        .map(|w| (w[0].to_lowercase(), w[1].to_string()))
        .collect();
    for row in rows_of("ship6-imports.txt") {
        pairs.insert((row[0].to_lowercase(), row[1].clone()));
    }
    pairs
}

/// The held list (Issue #1742): the imports of the two Fruity Wrapper bodies that no wiring table answers, with their status (the header of the file).
/// The rows are data: a pair has a row here only while it is unwired.
#[test]
fn the_held_list_rows_are_well_formed() {
    let text = fs::read_to_string(seed_path("wrp1-held-imports.txt")).unwrap();
    let mut pairs = BTreeSet::new();
    for row in &split_rows(&text) {
        assert_eq!(
            row.len(),
            3,
            "a held row is <dll> <API> <row-missing|direct|no-direct-call>: {row:?}"
        );
        assert!(
            matches!(row[2].as_str(), "row-missing" | "direct" | "no-direct-call"),
            "{row:?}"
        );
        assert!(
            pairs.insert((row[0].to_lowercase(), row[1].clone())),
            "the (dll, API) pair is listed twice: {row:?}"
        );
    }
    assert!(!pairs.is_empty());
}

/// The walls that the Fruity Wrapper's direct calls reach (Issue #1742: TextOutW and the job-object walls) are each wired by a row of the shipping list and
/// defined in the runtime, so the plugin modules reach them through the table. A wall that is defined but not wired would be unreachable in the engine.
#[test]
fn the_fruity_wrapper_walls_are_wired_in_the_shipping_list() {
    let walls = [
        ("gdi32.dll", "TextOutW", "ss_imp_TextOutW"),
        ("kernel32.dll", "CreateJobObjectW", "ss_imp_CreateJobObjectW"),
        (
            "kernel32.dll",
            "SetInformationJobObject",
            "ss_imp_SetInformationJobObject",
        ),
    ];
    let rows = rows_of("ship6-imports.txt");
    let source = runtime_source();
    for (dll, api, function) in walls {
        assert!(
            rows.iter()
                .any(|row| row[0] == dll && row[1] == api && row[2] == function),
            "{api} has no row in ship6-imports.txt"
        );
        let definition = format!("void {function}(void)");
        assert!(
            source.lines().any(|line| line.starts_with(&definition)),
            "{function}: no runtime definition"
        );
    }
}

/// Each held pair is unwired (no row of a wiring table), and its status agrees with the engine link: row-missing has a wall (a defined ss_imp_<API>
/// in the runtime or in the VST3 glue), direct and no-direct-call have none. A pair that a table starts to answer must leave the list, and a wall that is removed must leave it too.
#[test]
fn the_held_pairs_are_unwired_and_their_status_matches_the_runtime() {
    let text = fs::read_to_string(seed_path("wrp1-held-imports.txt")).unwrap();
    let wired = wired_pairs();
    assert!(
        wired.contains(&("gdi32.dll".to_string(), "ExtTextOutW".to_string())),
        "the TABLE rows are not read"
    );
    let source = engine_source();
    for row in &split_rows(&text) {
        let (dll, api) = (row[0].to_lowercase(), row[1].clone());
        assert!(
            !wired.contains(&(dll.clone(), api.clone())),
            "{row:?} is answered by a wiring table: remove it from the held list"
        );
        let defined = source
            .lines()
            .any(|line| line.starts_with(&format!("void ss_imp_{api}(void)")));
        match row[2].as_str() {
            "row-missing" => assert!(defined, "{row:?}: the wall is not defined in runtime"),
            _ => assert!(
                !defined,
                "{row:?}: the wall is defined in runtime: its status is row-missing"
            ),
        }
    }
}

/// A wall is defined once in the engine link: a second definition in the runtime or in the VST3 glue is a duplicate symbol at wasm-ld (Issue #2163).
#[test]
fn each_engine_wall_is_defined_once() {
    let mut definitions: BTreeMap<String, usize> = BTreeMap::new();
    for line in engine_source().lines() {
        let Some(rest) = line.strip_prefix("void ss_imp_") else {
            continue;
        };
        let Some((name, after)) = rest.split_once("(void)") else {
            continue;
        };
        let after = after.trim();
        if !(after.is_empty() || after.starts_with('{')) {
            continue;
        }
        *definitions.entry(name.to_string()).or_insert(0) += 1;
    }
    let twice: Vec<&String> = definitions
        .iter()
        .filter(|(_, count)| **count > 1)
        .map(|(name, _)| name)
        .collect();
    assert!(twice.is_empty(), "defined more than once in the engine link: {twice:?}");
}
