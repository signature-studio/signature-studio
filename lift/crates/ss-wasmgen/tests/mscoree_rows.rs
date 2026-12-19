//! Issue #2543 (phase 1): the mscoree.dll names that the records show are rows of the response table, and each row's runtime function is defined
//! in runtime/ss_mscoree.c, so an import of one of them is answered and does not stop on the unsupported path. A mscoree.dll name with no row is not
//! answered: it has no row in either form (IAT jump or call), so the import stays unresolved, as import_audit.rs reports it.
use ss_wasmgen::imports_table::{find_row, lookup, lookup_call, rows_with_extra};
use std::fs;
use std::path::Path;

const CLR_CALLS: &[(&str, &str)] = &[("mscoree.dll", "_CorDllMain"), ("mscoree.dll", "CorExitProcess")];

#[test]
fn each_mscoree_name_has_a_row_whose_runtime_function_is_defined() {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime/ss_mscoree.c");
    let source = fs::read_to_string(path).unwrap();
    for (dll, api) in CLR_CALLS {
        let import = format!("{dll}!{api}");
        let (func, handler) = lookup(&import).unwrap_or_else(|| panic!("{import}: no row in the response table"));
        assert_eq!(func, format!("ss_imp_{api}"));
        assert_eq!(handler, format!("jmp_imp:{api}"));
        let definition = format!("void {func}(void)");
        assert!(
            source.lines().any(|line| line.starts_with(&definition)),
            "{func}: no runtime definition"
        );
    }
}

#[test]
fn a_call_through_the_iat_slot_reaches_the_same_row() {
    for (dll, api) in CLR_CALLS {
        let import = format!("{}!{api}", dll.to_uppercase());
        let (func, handler) = lookup_call(&import).unwrap_or_else(|| panic!("{import}: no call row"));
        assert_eq!(func, format!("ss_imp_{api}"));
        assert_eq!(handler, format!("call_imp:{api}"));
    }
}

#[test]
fn a_mscoree_name_without_a_row_is_not_answered() {
    let rows = rows_with_extra("").unwrap();
    for import in [
        "mscoree.dll!CorBindToRuntime",
        "mscoree.dll!CLRCreateInstance",
        "mscoree.dll!_CorExeMain",
    ] {
        assert!(lookup(import).is_none(), "{import}: answered by a row");
        assert!(lookup_call(import).is_none(), "{import}: answered by a call row");
        assert!(
            find_row(&rows, import).is_none(),
            "{import}: listed in the wiring table"
        );
    }
}
