//! Imports that name a real module of the same link (Issue #3403). A DLL import whose DLL name is the file name of a real module of the link is
//! bound to that module's export, by name or by ordinal (`#<n>`), through the export directory of its image: the value is the module's ImageBase
//! plus the export RVA. The rule reads only the DLL name that the import gives and the export table; it names no DLL and no export (L-141).
//! An import that the module does not export (or that is a forwarder, which is not followed) is `Missing`: its row stops by its name.

use ss_pe::Export;

/// A real module of the link: the file name that an import gives it (`lib-a.dll`), its ImageBase after rebasing and its export table.
pub struct LinkModule<'a> {
    pub dll: &'a str,
    pub base: u64,
    pub exports: &'a [Export],
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Binding {
    /// The address of the export: the module's ImageBase plus the export RVA.
    Export(u64),
    /// The module has no such export: the import stops by its name.
    Missing,
}

/// The binding of the import `dll!api` (`api` is an export name, or `#<n>` for an ordinal), or None when no real module of the link has the DLL name.
pub fn bind(modules: &[LinkModule], dll: &str, api: &str) -> Option<Binding> {
    let module = modules.iter().find(|m| m.dll.eq_ignore_ascii_case(dll))?;
    let export = match api.strip_prefix('#') {
        Some(n) => n
            .parse::<u32>()
            .ok()
            .and_then(|ord| module.exports.iter().find(|e| e.ordinal == ord)),
        None => module.exports.iter().find(|e| e.name.as_deref() == Some(api)),
    };
    Some(match export {
        Some(e) if e.forwarder.is_none() => Binding::Export(module.base + e.rva as u64),
        _ => Binding::Missing,
    })
}

/// The dispatch rows of the imports that name a real module of the link (Issue #3403): the row of each IAT slot (its VA and the symbol of its C function),
/// the C definitions of those functions, and the number of each binding.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct BindRows {
    pub rows: Vec<(u64, String)>,
    pub defs: String,
    pub bound: usize,
    pub stopped: usize,
}

/// `unanswered` holds the IAT slot VA, the DLL and the API (`#<n>` for an ordinal) of each import that no table row answers. An import of a DLL that is no
/// real module of the link gets no row here, and keeps the path it had.
pub fn bind_rows(modules: &[LinkModule], unanswered: &[(u64, &str, &str)]) -> BindRows {
    let mut out = BindRows::default();
    for &(slot, dll, api) in unanswered {
        let Some(binding) = bind(modules, dll, api) else {
            continue;
        };
        let symbol = format!("ss_iat_row_{slot:x}");
        out.defs += &row_definition(&symbol, dll, api, binding);
        out.rows.push((slot, symbol));
        match binding {
            Binding::Export(_) => out.bound += 1,
            Binding::Missing => out.stopped += 1,
        }
    }
    out
}

/// The C definition of the function of an IAT slot row. An `Export` row dispatches the export's VA (ss_dispatch, the call that every indirect call ends in);
/// a `Missing` row stops by the name `dll!api` (ss_import_stop), as a slot that no row answers does.
fn row_definition(symbol: &str, dll: &str, api: &str, binding: Binding) -> String {
    match binding {
        Binding::Export(target) => format!("void {symbol}(void) {{ ss_dispatch(UINT64_C({target:#x})); }}\n"),
        Binding::Missing => {
            let import = format!("{}!{api}", dll.to_ascii_lowercase());
            let import = import.replace('\\', "\\\\").replace('"', "\\\"");
            format!("void {symbol}(void) {{ ss_import_stop(\"{import}\"); }}\n")
        }
    }
}

/// The file name of a module's source path (`dir\lib-a.dll` gives `lib-a.dll`); both separators split it.
pub fn file_name(src: &str) -> &str {
    src.rsplit(['/', '\\']).next().unwrap_or(src)
}
