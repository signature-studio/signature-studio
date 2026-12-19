use std::collections::BTreeSet;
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
        }
    }
    text
}

#[test]
fn wrp1_rows_name_defined_runtime_functions() {
    let rows = rows_of("wrp1-imports.txt");
    let source = runtime_source();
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
/// The rows are data: a pair has a row here only while it is unwired. An empty list is valid (the state after Issue #2435), so the header line is the check
/// that the file was read at all.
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
    assert!(
        text.contains("# Format: <dll> <API> <status>"),
        "the held list keeps its format header: an empty list is the state after Issue #2435, not a file that did not parse"
    );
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

/// Issue #2240: no held pair has status direct any more. The 22 direct calls had no wall: each has its row in ship6-imports.txt and its wall defined in the runtime, and
/// the held list keeps none of them.
#[test]
fn no_held_pair_is_direct_and_the_direct_calls_of_issue_2240_are_wired() {
    let held = fs::read_to_string(seed_path("wrp1-held-imports.txt")).unwrap();
    assert_eq!(split_rows(&held).iter().filter(|row| row[2] == "direct").count(), 0);
    let walls = [
        (
            "kernel32.dll",
            "AddVectoredExceptionHandler",
            "ss_imp_AddVectoredExceptionHandler",
        ),
        (
            "imagehlp.dll",
            "ImageDirectoryEntryToData",
            "ss_imp_ImageDirectoryEntryToData",
        ),
        ("imagehlp.dll", "ImageRvaToVa", "ss_imp_ImageRvaToVa"),
        ("user32.dll", "FindWindowExW", "ss_imp_FindWindowExW"),
        ("user32.dll", "GetDlgItem", "ss_imp_GetDlgItem"),
        ("gdi32.dll", "EnumFontsW", "ss_imp_EnumFontsW"),
        ("kernel32.dll", "GetCPInfoExW", "ss_imp_GetCPInfoExW"),
        ("kernel32.dll", "EnumCalendarInfoW", "ss_imp_EnumCalendarInfoW"),
        ("user32.dll", "DefFrameProcW", "ss_imp_DefFrameProcW"),
        ("user32.dll", "TranslateMDISysAccel", "ss_imp_TranslateMDISysAccel"),
        ("shell32.dll", "SHAppBarMessage", "ss_imp_SHAppBarMessage"),
        ("shell32.dll", "Shell_NotifyIconW", "ss_imp_Shell_NotifyIconW"),
        ("gdi32.dll", "StartDocW", "ss_imp_StartDocW"),
        ("gdi32.dll", "EndDoc", "ss_imp_EndDoc"),
        ("gdi32.dll", "StartPage", "ss_imp_StartPage"),
        ("gdi32.dll", "EndPage", "ss_imp_EndPage"),
        ("gdi32.dll", "SetAbortProc", "ss_imp_SetAbortProc"),
        ("winspool.drv", "OpenPrinterW", "ss_imp_OpenPrinterW"),
        ("winspool.drv", "ClosePrinter", "ss_imp_ClosePrinter"),
        ("winspool.drv", "DocumentPropertiesW", "ss_imp_DocumentPropertiesW"),
        ("winspool.drv", "EnumPrintersW", "ss_imp_EnumPrintersW"),
        ("winspool.drv", "GetDefaultPrinterW", "ss_imp_GetDefaultPrinterW"),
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

/// Issue #2435: the 11 direct-call pairs with status no-direct-call are gone from the held list, each has its row in ship6-imports.txt and its wall defined in the runtime
/// (comdlg32 in ss_filedlg.c, the scroll bar calls in ss_win.c, RtlUnwind in ss_proc.c, the rest in ss_wall_wrp1.c).
#[test]
fn the_issue_2435_calls_are_wired() {
    let held = fs::read_to_string(seed_path("wrp1-held-imports.txt")).unwrap();
    for api in [
        "GetOpenFileNameW",
        "GetSaveFileNameW",
        "CreateDCW",
        "CreateICW",
        "RtlUnwind",
        "DefMDIChildProcW",
        "EnableScrollBar",
        "GetScrollPos",
        "GetScrollRange",
        "SetScrollPos",
        "SetScrollRange",
    ] {
        assert!(
            !held.lines().any(|line| line.split_whitespace().nth(1) == Some(api)),
            "{api} is still held"
        );
    }
    let walls = [
        ("comdlg32.dll", "GetOpenFileNameW", "ss_imp_GetOpenFileNameW"),
        ("comdlg32.dll", "GetSaveFileNameW", "ss_imp_GetSaveFileNameW"),
        ("gdi32.dll", "CreateDCW", "ss_imp_CreateDCW"),
        ("gdi32.dll", "CreateICW", "ss_imp_CreateICW"),
        ("kernel32.dll", "RtlUnwind", "ss_imp_RtlUnwind"),
        ("user32.dll", "DefMDIChildProcW", "ss_imp_DefMDIChildProcW"),
        ("user32.dll", "EnableScrollBar", "ss_imp_EnableScrollBar"),
        ("user32.dll", "GetScrollPos", "ss_imp_GetScrollPos"),
        ("user32.dll", "GetScrollRange", "ss_imp_GetScrollRange"),
        ("user32.dll", "SetScrollPos", "ss_imp_SetScrollPos"),
        ("user32.dll", "SetScrollRange", "ss_imp_SetScrollRange"),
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

/// Each held pair is unwired (no row of a wiring table), and its status agrees with the runtime: row-missing has a wall (a defined ss_imp_<API>),
/// direct and no-direct-call have none. A pair that a table starts to answer must leave the list, and a wall that is removed must leave it too.
#[test]
fn the_held_pairs_are_unwired_and_their_status_matches_the_runtime() {
    let text = fs::read_to_string(seed_path("wrp1-held-imports.txt")).unwrap();
    let wired = wired_pairs();
    assert!(
        wired.contains(&("gdi32.dll".to_string(), "ExtTextOutW".to_string())),
        "the TABLE rows are not read"
    );
    let source = runtime_source();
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
