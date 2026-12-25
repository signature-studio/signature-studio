//! Issue #2510 (IMP-01): every import named by the repo's fixed inputs is answered, across all modules.
//!
//! A DLL import (`dll!API`) is answered only by a row of the response table: a row of TABLE (ss-wasmgen imports_table.rs) or of the shipping list that
//! plugins.rs gives to EXTRA_IMPORTS. gen-tables gives an IAT row only to an import with such a row (gen_tables.rs, inspect_pe), and a delay-loaded name is
//! answered through the same rows by GetProcAddress (ss_resp_table, ss_modules.c). A definition alone does not answer a DLL import: the lifted code reaches
//! the runtime function only through its IAT slot, and without a row the slot stops at run time (ss_import_stop). An ordinal import (`#n`) is answered by a row
//! whose API is the same `#n` (Issue #2711): gen-tables looks an ordinal up the way it looks a name up (gen_tables.rs, inspect_pe), and the row names the export by
//! its number (ws2_32.dll #1 in ship6-imports.txt). GetProcAddress finds a row by name only. A C-side name (harness/hyb/c-imports-engine.txt,
//! the `--c-imports` list of ss-build) has no DLL: the lifted code calls its `ss_imp_<name>` directly, so a row or a runtime definition answers it.
//!
//! The inputs are every `*-imports.txt` of harness/seeds (static, delay-loaded and ordinal names alike; wrp1-held-imports.txt included, so a held pair fails),
//! the shipping list, and the C-side list. The PE import tables are not in the repo, so an import that only a lifted image names is not covered here.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};

/// A row of the response table: the DLL as the table gives it, the API name and the runtime function.
struct Row {
    dll: String,
    api: String,
    func: String,
}

/// An import of the fixed inputs: the module (empty for a C-side name), the import name, the runtime function.
type Key = (String, String, String);

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..")
}

fn quoted(text: &str) -> Vec<&str> {
    text.split('"').skip(1).step_by(2).collect()
}

/// The rows of TABLE (imports_table.rs): each row is four quoted strings, DLL, API, runtime function and handler.
fn table_rows() -> Vec<Row> {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../ss-wasmgen/src/imports_table.rs");
    let text = fs::read_to_string(&path).unwrap();
    let start = text
        .find("const TABLE: &[(&str, &str, &str, &str)] = &[")
        .expect("imports_table.rs: no TABLE");
    let block = &text[start..];
    let block = &block[..block.find("\n];").expect("imports_table.rs: TABLE is not closed")];
    let rows: String = block
        .lines()
        .filter(|line| !line.trim_start().starts_with("//"))
        .collect::<Vec<_>>()
        .join("\n");
    let quotes = quoted(&rows);
    assert_eq!(quotes.len() % 4, 0, "every TABLE row is four quoted strings");
    quotes
        .chunks(4)
        .map(|c| {
            assert!(c[0].ends_with(".dll") || c[0].ends_with(".drv"), "{c:?}");
            assert!(c[2].starts_with("ss_imp_") && c[3].starts_with("jmp_imp:"), "{c:?}");
            Row {
                dll: c[0].to_string(),
                api: c[1].to_string(),
                func: c[2].to_string(),
            }
        })
        .collect()
}

/// The shipping list: the path that plugins.rs gives to EXTRA_IMPORTS (the --extra-imports table of the plugin modules).
fn shipping_list() -> PathBuf {
    let text = fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("src/plugins.rs")).unwrap();
    let line = text
        .lines()
        .find(|l| l.starts_with("const EXTRA_IMPORTS: &str = "))
        .expect("plugins.rs: no EXTRA_IMPORTS");
    repo_root().join(quoted(line)[0])
}

/// The rows of a seed table: `<dll> <API> <runtime function>` (decision 0156). A line that starts with '#' is a comment.
fn rows_of(path: &Path) -> Vec<Vec<String>> {
    let text = fs::read_to_string(path).unwrap_or_else(|e| panic!("{}: {e}", path.display()));
    text.lines()
        .filter(|line| !line.trim().is_empty() && !line.trim_start().starts_with('#'))
        .map(|line| {
            let fields: Vec<String> = line.split_whitespace().map(String::from).collect();
            assert_eq!(
                fields.len(),
                3,
                "{}: a row is <dll> <API> <function>: {line}",
                path.display()
            );
            fields
        })
        .collect()
}

/// Every import that the fixed inputs name, once per (module, API, function), with the file that names it first.
fn named_imports() -> BTreeMap<Key, String> {
    let seeds = repo_root().join("lift/harness/seeds");
    let mut files: Vec<PathBuf> = fs::read_dir(&seeds)
        .unwrap()
        .map(|e| e.unwrap().path())
        .filter(|p| {
            p.file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.ends_with("-imports.txt"))
        })
        .collect();
    files.sort();
    files.push(shipping_list());
    let mut out = BTreeMap::new();
    for file in &files {
        let source = file.file_name().unwrap().to_string_lossy().into_owned();
        for f in rows_of(file) {
            out.entry((f[0].to_lowercase(), f[1].clone(), f[2].clone()))
                .or_insert_with(|| source.clone());
        }
    }
    let c_side = repo_root().join("lift/harness/hyb/c-imports-engine.txt");
    let text = fs::read_to_string(&c_side).unwrap();
    for line in text
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
    {
        let name = line.split('=').next().unwrap();
        out.entry((String::new(), name.to_string(), format!("ss_imp_{name}")))
            .or_insert_with(|| "c-imports-engine.txt".to_string());
    }
    out
}

/// The `ss_imp_` functions that the runtime defines: a line of lift/runtime/*.c and *.h that is `void ss_imp_<name>(void)` and then a body (`{`, or the
/// brace on the next line). A prototype (`;`, or a weak reference with an attribute), a mention in a comment, and a call are not definitions.
fn runtime_imp_names() -> BTreeSet<String> {
    let mut out = BTreeSet::new();
    for entry in fs::read_dir(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime")).unwrap() {
        let path = entry.unwrap().path();
        if !path.extension().is_some_and(|ext| ext == "c" || ext == "h") {
            continue;
        }
        let text = fs::read_to_string(&path).unwrap();
        for line in text.lines() {
            let Some(rest) = line.trim_start().strip_prefix("void ss_imp_") else {
                continue;
            };
            let name: String = rest
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric() || *c == '_')
                .collect();
            if let Some(tail) = rest[name.len()..].strip_prefix("(void)") {
                let tail = tail.trim();
                if tail.is_empty() || tail.starts_with('{') {
                    out.insert(format!("ss_imp_{name}"));
                }
            }
        }
    }
    out
}

/// Whether the import is answered. A DLL import is answered by a row of `table` with its (dll, API) pair, an ordinal (`#n`) included. A C-side
/// name is answered by a row or by a runtime definition.
fn answered(module: &str, api: &str, func: &str, table: &[Row], defined: &BTreeSet<String>) -> bool {
    if module.is_empty() {
        defined.contains(func) || table.iter().any(|r| r.func == func)
    } else {
        table.iter().any(|r| r.dll.eq_ignore_ascii_case(module) && r.api == api)
    }
}

fn response_table() -> Vec<Row> {
    let mut table = table_rows();
    for f in rows_of(&shipping_list()) {
        table.push(Row {
            dll: f[0].clone(),
            api: f[1].clone(),
            func: f[2].clone(),
        });
    }
    table
}

#[test]
fn every_import_of_the_fixed_inputs_is_answered() {
    let names = named_imports();
    assert!(
        names.len() > 1000,
        "the fixed inputs name {} imports; the read is short",
        names.len()
    );
    let table = response_table();
    let defined = runtime_imp_names();
    let unanswered: Vec<String> = names
        .iter()
        .filter(|((module, api, func), _)| !answered(module, api, func, &table, &defined))
        .map(|((module, api, func), source)| {
            let module = if module.is_empty() { "-" } else { module };
            format!("{module}\t{api}\t{func}\t{source}")
        })
        .collect();
    assert!(
        unanswered.is_empty(),
        "{} import(s) have no answer (module, import name, function, file):\n{}",
        unanswered.len(),
        unanswered.join("\n")
    );
}

/// The check itself: a DLL import with only a definition is not answered, a row answers the import of its own (dll, API) pair (an ordinal too), and a definition answers a C-side name.
#[test]
fn a_definition_alone_answers_only_a_c_side_name() {
    let table = vec![
        Row {
            dll: "kernel32.dll".to_string(),
            api: "Sleep".to_string(),
            func: "ss_imp_Sleep".to_string(),
        },
        Row {
            dll: "d2d1.dll".to_string(),
            api: "#1".to_string(),
            func: "ss_imp_Ordinal1".to_string(),
        },
    ];
    let defined: BTreeSet<String> = ["ss_imp_Other", "ss_imp_Sleep"].into_iter().map(String::from).collect();
    assert!(answered("kernel32.dll", "Sleep", "ss_imp_Sleep", &table, &defined));
    assert!(!answered("kernel32.dll", "Other", "ss_imp_Other", &table, &defined));
    assert!(answered("d2d1.dll", "#1", "ss_imp_Ordinal1", &table, &defined));
    assert!(!answered("d2d1.dll", "#2", "ss_imp_Ordinal2", &table, &defined));
    assert!(!answered("kernel32.dll", "#1", "ss_imp_Ordinal1", &table, &defined));
    assert!(answered("", "Other", "ss_imp_Other", &table, &defined));
    assert!(!answered("", "Missing", "ss_imp_Missing", &table, &defined));
}

#[test]
fn the_table_and_the_shipping_list_are_read_in_full() {
    let table = response_table();
    assert!(table.len() > 900, "the response table has {} rows", table.len());
    assert!(rows_of(&shipping_list()).len() > 100);
}

#[test]
fn d2d1_ordinals_match_the_windows_x64_export_table() {
    let table = response_table();
    let defined = runtime_imp_names();
    let fixture = include_str!("fixtures/windows-x64-d2d1-ordinals.txt");
    let mut exports = fixture.lines().filter(|line| !line.starts_with('#'));
    let (ordinal, name) = exports.next().unwrap().split_once(' ').unwrap();
    assert!(exports.next().is_none());
    let handler = format!("ss_imp_{name}");
    assert!(defined.contains(&handler));
    assert!(answered("d2d1.dll", name, &handler, &table, &defined));
    assert!(answered("d2d1.dll", &format!("#{ordinal}"), &handler, &table, &defined));
}

/// Issue #2928: the data import std::cout is no function row, and the DATA_ROWS of imports_table.rs name for it the object that the runtime defines
/// (ss_msvcp140.c). gen-tables writes that object's address into the IAT slot, so the guest loads the object pointer from the slot.
#[test]
fn the_data_import_std_cout_holds_an_object_the_runtime_defines() {
    let api = "?cout@std@@3V?$basic_ostream@DU?$char_traits@D@std@@@1@A";
    assert!(
        table_rows().iter().all(|r| r.api != api),
        "std::cout is named by a function row"
    );
    let text =
        fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("../ss-wasmgen/src/imports_table.rs")).unwrap();
    let data = text.split("pub const DATA_ROWS").nth(1).expect("DATA_ROWS");
    let data = &data[..data.find("];").expect("end of DATA_ROWS")];
    assert!(
        quoted(data)
            .windows(3)
            .any(|w| w == ["msvcp140.dll", api, "ss_msvcp_cout_obj"]),
        "DATA_ROWS has no row for std::cout"
    );
    let runtime = fs::read_to_string(repo_root().join("lift/runtime/ss_msvcp140.c")).unwrap();
    assert!(
        runtime.contains("uint8_t ss_msvcp_cout_obj["),
        "the runtime defines no ss_msvcp_cout_obj"
    );
}

/// Issue #2928: the _Smanip result of setw and setprecision holds the pseudo-VA of the _Pfun row of the shipping list (no PE import names it). ss_msvcp140.c
/// finds that VA by name in ss_resp_table, so the row and its runtime definition must both exist.
#[test]
fn the_smanip_pfun_row_is_in_the_shipping_list_and_defined_in_the_runtime() {
    let rows = rows_of(&shipping_list());
    assert!(
        rows.iter()
            .any(|r| r[0] == "msvcp140.dll" && r[1] == "_Smanip_Pfun" && r[2] == "ss_imp_msvcp_smanip_pfun"),
        "the shipping list has no _Smanip_Pfun row"
    );
    let runtime = fs::read_to_string(repo_root().join("lift/runtime/ss_msvcp140.c")).unwrap();
    assert!(
        runtime
            .lines()
            .any(|l| l.starts_with("void ss_imp_msvcp_smanip_pfun(void)")),
        "ss_imp_msvcp_smanip_pfun is not defined"
    );
    assert!(
        runtime.contains("\"_Smanip_Pfun\""),
        "ss_msvcp140.c finds the row by its name"
    );
}
