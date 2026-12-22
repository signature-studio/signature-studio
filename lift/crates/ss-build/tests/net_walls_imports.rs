use ss_wasmgen::imports_table::{find_row, rows_with_extra, Row};
use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

/// Issue #2711: the ws2_32.dll, iphlpapi.dll and comdlg32.dll imports of the FL Studio Mobile body are answered by the response table. The imports are read from
/// tests/fixtures/fl-studio-mobile-net-imports.txt (the static import directory of the body image, SHA-256 33cb1a74...), not from the image, because the image is not in
/// the repository. The answers are the rows of TABLE and of harness/seeds/ship6-imports.txt. The other imports of the body (kernel32, user32) are outside this issue
/// and are not checked here.
const NET_DLLS: [&str; 3] = ["ws2_32.dll", "iphlpapi.dll", "comdlg32.dll"];

fn read(rel: &str) -> String {
    fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join(rel)).unwrap()
}

fn data_rows(text: &str) -> Vec<Vec<String>> {
    text.lines()
        .filter(|line| !line.trim().is_empty() && !line.starts_with('#'))
        .map(|line| line.split_whitespace().map(String::from).collect())
        .collect()
}

/// The imports of the body: `<dll> <API> <kind>` per row.
fn body_imports() -> Vec<Vec<String>> {
    let rows = data_rows(&read("tests/fixtures/fl-studio-mobile-net-imports.txt"));
    for row in &rows {
        assert_eq!(row.len(), 3, "{row:?}: a row is <dll> <API> <kind>");
        assert!(
            NET_DLLS.iter().any(|d| row[0] == *d),
            "{row:?}: not a ws2_32, iphlpapi or comdlg32 import"
        );
    }
    rows
}

fn response_table() -> Vec<Row> {
    rows_with_extra(&read("../../harness/seeds/ship6-imports.txt")).unwrap()
}

/// The names of the ws2_32 ordinals in Wine's dlls/ws2_32/ws2_32.spec (tests/fixtures/wine-ws2_32-ordinals.txt, a verbatim copy of its lines): ordinal -> name.
fn wine_ws2_32_names() -> BTreeMap<u32, String> {
    read("tests/fixtures/wine-ws2_32-ordinals.txt")
        .lines()
        .filter(|line| !line.trim().is_empty() && !line.starts_with('#'))
        .map(|line| {
            let mut fields = line.split_whitespace();
            let n: u32 = fields.next().unwrap().parse().unwrap();
            assert_eq!(fields.next(), Some("stdcall"), "{line}: a line of the spec");
            let name = fields.next().unwrap().split('(').next().unwrap().to_string();
            (n, name)
        })
        .collect()
}

/// The row of the response table that answers an import (`<dll> <API> <kind>`).
fn answer<'a>(table: &'a [Row], row: &[String]) -> &'a Row {
    find_row(table, &format!("{}!{}", row[0], row[1]))
        .unwrap_or_else(|| panic!("{row:?}: no row of the response table"))
}

#[test]
fn every_net_import_of_the_body_is_answered() {
    let table = response_table();
    let unanswered: Vec<String> = body_imports()
        .iter()
        .filter(|row| find_row(&table, &format!("{}!{}", row[0], row[1])).is_none())
        .map(|row| format!("{}!{}", row[0], row[1]))
        .collect();
    assert!(
        unanswered.is_empty(),
        "imports of the body that neither TABLE nor harness/seeds/ship6-imports.txt answers: {unanswered:?}"
    );
}

#[test]
fn the_body_imports_are_static_and_the_ordinal_rows_name_the_winsock_functions() {
    let table = response_table();
    let names = wine_ws2_32_names();
    let imports = body_imports();
    for row in &imports {
        let kind = if row[1].starts_with('#') {
            "static-ordinal"
        } else {
            "static-name"
        };
        assert_eq!(row[2], kind, "{row:?}: the kind is not the kind of its API");
    }
    for row in imports.iter().filter(|row| row[0] == "ws2_32.dll") {
        assert!(row[1].starts_with('#'), "{row:?}: the body imports ws2_32 by ordinal");
        let n: u32 = row[1][1..].parse().unwrap();
        let name = names
            .get(&n)
            .unwrap_or_else(|| panic!("{row:?}: ordinal {n} is not in tests/fixtures/wine-ws2_32-ordinals.txt"));
        let answer = find_row(&table, &format!("ws2_32.dll!#{n}"))
            .unwrap_or_else(|| panic!("{row:?}: no row in ship6-imports.txt"));
        assert_eq!(
            answer.func,
            format!("ss_imp_{name}"),
            "{row:?}: the row does not name the Winsock function of the spec"
        );
    }
}

#[test]
fn the_net_answers_name_defined_runtime_functions() {
    let runtime_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
    let mut source = String::new();
    for entry in fs::read_dir(&runtime_dir).unwrap() {
        let path = entry.unwrap().path();
        if path.extension().is_some_and(|ext| ext == "c") {
            source.push_str(&fs::read_to_string(&path).unwrap());
        }
    }
    let table = response_table();
    for row in body_imports() {
        let func = &answer(&table, &row).func;
        let definition = format!("void {func}(void)");
        assert!(
            source.lines().any(|line| line.starts_with(&definition)),
            "{row:?}: no runtime definition of {func}"
        );
    }
}
