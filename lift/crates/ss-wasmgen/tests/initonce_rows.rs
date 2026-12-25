//! Issue #3180: kernel32!InitOnceBeginInitialize and InitOnceComplete are rows of the response table. The rows are the appended rows of
//! harness/seeds/ship6-imports.txt (the --extra-imports of the plugin modules, so not TABLE: parse_extra refuses a row in both), and each row's
//! runtime function is defined once, in runtime/ss_wall_dec1.c next to InitOnceExecuteOnce.
use ss_wasmgen::imports_table::{find_row, rows_with_extra};
use std::fs;
use std::path::Path;

const INIT_ONCE_CALLS: &[&str] = &["InitOnceBeginInitialize", "InitOnceComplete"];

fn c_sources() -> Vec<String> {
    let base = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let mut texts = Vec::new();
    for dir in [base.join("runtime"), base.join("harness/two")] {
        for entry in fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.extension().and_then(|ext| ext.to_str()) == Some("c") {
                texts.push(fs::read_to_string(path).unwrap());
            }
        }
    }
    texts
}

#[test]
fn each_init_once_call_has_a_row_whose_runtime_function_is_defined() {
    let seed = include_str!("../../../harness/seeds/ship6-imports.txt");
    let rows = rows_with_extra(seed).unwrap();
    let runtime =
        fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime/ss_wall_dec1.c")).unwrap();
    for api in INIT_ONCE_CALLS {
        let import = format!("kernel32.dll!{api}");
        let row = find_row(&rows, &import).unwrap_or_else(|| panic!("{import}: no row in the response table"));
        assert_eq!(row.func, format!("ss_imp_{api}"));
        assert_eq!(row.handler, format!("jmp_imp:{api}"));
        let definition = format!("void {}(void)", row.func);
        assert!(
            runtime.lines().any(|line| line.starts_with(&definition)),
            "{}: no runtime definition in runtime/ss_wall_dec1.c",
            row.func
        );
    }
}

#[test]
fn each_init_once_call_is_defined_in_one_place_only() {
    let sources = c_sources();
    for api in INIT_ONCE_CALLS {
        let definition = format!("void ss_imp_{api}(void)");
        let count: usize = sources
            .iter()
            .map(|text| {
                text.lines()
                    .filter(|line| line.starts_with(&definition) && !line.ends_with(';'))
                    .count()
            })
            .sum();
        assert_eq!(count, 1, "ss_imp_{api}: runtime and harness/two definitions");
    }
}
