//! Issue #2535 (phase 1): the Direct3D 11 and DXGI creation calls are rows of the response table, and each row's runtime function is defined
//! in runtime/ss_d3d.c, so an import of one of them is answered (with the failure that makes the caller take its "could not create" path)
//! and does not stop on the unsupported path. The drawing calls are not rows (phase 2).
use ss_wasmgen::imports_table::{lookup, lookup_call};
use std::fs;
use std::path::Path;

const CREATION_CALLS: &[(&str, &str)] = &[
    ("d3d11.dll", "D3D11CreateDevice"),
    ("d3d11.dll", "D3D11CreateDeviceAndSwapChain"),
    ("dxgi.dll", "CreateDXGIFactory"),
    ("dxgi.dll", "CreateDXGIFactory1"),
    ("dxgi.dll", "CreateDXGIFactory2"),
];

#[test]
fn each_creation_call_has_a_row_whose_runtime_function_is_defined() {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime/ss_d3d.c");
    let source = fs::read_to_string(path).unwrap();
    for (dll, api) in CREATION_CALLS {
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
    for (dll, api) in CREATION_CALLS {
        let import = format!("{}!{api}", dll.to_uppercase());
        let (func, handler) = lookup_call(&import).unwrap_or_else(|| panic!("{import}: no call row"));
        assert_eq!(func, format!("ss_imp_{api}"));
        assert_eq!(handler, format!("call_imp:{api}"));
    }
}
