//! The import audit of `ss-wasmgen audit-imports`: the denominator of the Win32 imports of PE images.
//!
//! Every import of an image is one of four kinds: a static import by name or by ordinal (data directory 1), or a
//! delay-loaded import by name or by ordinal (data directory 13). Each one is matched against the wiring table
//! (`imports_table::rows_with_extra`) the way `gen-tables` matches a name: `dll!name`, the DLL name without case, and then
//! the canonical DLL of an API Set or a forwarder (`imports_table::canonical_dll`).
//! An ordinal import is `dll!#<n>`. A distinct import (the same DLL, kind and symbol, in any number of images) is listed once.

use crate::imports_table::{data_row, find_row, Row};
use ss_pe::{ImportSymbol, Pe};
use std::collections::BTreeSet;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Kind {
    StaticName,
    StaticOrdinal,
    DelayName,
    DelayOrdinal,
}

impl Kind {
    pub const ALL: [Kind; 4] = [
        Kind::StaticName,
        Kind::StaticOrdinal,
        Kind::DelayName,
        Kind::DelayOrdinal,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Kind::StaticName => "static-name",
            Kind::StaticOrdinal => "static-ordinal",
            Kind::DelayName => "delay-name",
            Kind::DelayOrdinal => "delay-ordinal",
        }
    }
}

/// One distinct import. `dll` is in lower case; `symbol` is the API name or `#<ordinal>`; `handler` is the handler
/// of the row that answers it, or None when no row does.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct Entry {
    pub dll: String,
    pub kind: Kind,
    pub symbol: String,
    pub handler: Option<String>,
}

/// The distinct imports of the audited images, sorted by (dll, kind, symbol).
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Report {
    entries: BTreeSet<Entry>,
}

impl Report {
    pub fn entries(&self) -> impl Iterator<Item = &Entry> {
        self.entries.iter()
    }

    /// (distinct imports, resolved ones) of `kind`, or of all kinds when None.
    pub fn count(&self, kind: Option<Kind>) -> (usize, usize) {
        tally(&self.entries, kind)
    }

    pub fn unresolved(&self) -> usize {
        let (total, resolved) = self.count(None);
        total - resolved
    }

    /// TSV: a header line, then one line per distinct import (`dll symbol kind resolved handler`; `resolved` is
    /// `yes` or `no`, and `handler` is `-` when unresolved), then `#summary` lines (total, resolved and unresolved per
    /// kind, and `all`). Lines that start with `#` are not imports.
    pub fn to_tsv(&self) -> String {
        let mut s = String::from("dll\tsymbol\tkind\tresolved\thandler\n");
        for e in &self.entries {
            let (resolved, handler) = match &e.handler {
                Some(h) => ("yes", h.as_str()),
                None => ("no", "-"),
            };
            s += &format!("{}\t{}\t{}\t{resolved}\t{handler}\n", e.dll, e.symbol, e.kind.as_str());
        }
        s += "#summary\tkind\ttotal\tresolved\tunresolved\n";
        let per_kind = Kind::ALL.iter().map(|&k| (k.as_str(), self.count(Some(k))));
        for (label, (total, resolved)) in per_kind.chain(std::iter::once(("all", self.count(None)))) {
            s += &format!("#summary\t{label}\t{total}\t{resolved}\t{}\n", total - resolved);
        }
        s
    }
}

/// Lists the imports of `images` (`(name, bytes)`; the name is for error messages) against `rows`. An image that does not
/// parse, or whose import directories cannot be read, is an error: no import is skipped silently.
pub fn audit(images: &[(&str, &[u8])], rows: &[Row]) -> Result<Report, String> {
    let mut entries = BTreeSet::new();
    for &(name, bytes) in images {
        let pe = Pe::parse(bytes).map_err(|e| format!("{name}: {e}"))?;
        let statics = pe.imports().map_err(|e| format!("{name}: static imports: {e}"))?;
        let delays = pe
            .delay_imports()
            .map_err(|e| format!("{name}: delay-loaded imports: {e}"))?;
        for (imports, delayed) in [(statics, false), (delays, true)] {
            for imp in imports {
                for ent in imp.entries {
                    let (kind, symbol) = match ent.symbol {
                        ImportSymbol::Name { name: api, .. } => {
                            (if delayed { Kind::DelayName } else { Kind::StaticName }, api)
                        }
                        ImportSymbol::Ordinal(o) => (
                            if delayed {
                                Kind::DelayOrdinal
                            } else {
                                Kind::StaticOrdinal
                            },
                            format!("#{o}"),
                        ),
                    };
                    let import = format!("{}!{symbol}", imp.dll);
                    let handler = find_row(rows, &import)
                        .map(|r| r.handler.clone())
                        .or_else(|| data_row(&import).map(|object| format!("data:{object}")));
                    entries.insert(Entry {
                        dll: imp.dll.to_ascii_lowercase(),
                        kind,
                        symbol,
                        handler,
                    });
                }
            }
        }
    }
    Ok(Report { entries })
}

/// The counting rule: (distinct imports, resolved ones) among `entries`, of `kind` or of all kinds when None.
pub fn tally<'a>(entries: impl IntoIterator<Item = &'a Entry>, kind: Option<Kind>) -> (usize, usize) {
    entries
        .into_iter()
        .filter(|e| kind.is_none_or(|k| e.kind == k))
        .fold((0, 0), |(t, r), e| (t + 1, r + usize::from(e.handler.is_some())))
}

/// The judgement of `--max-unresolved`: `unresolved` equal to `max` passes, and one more fails.
pub fn check_limit(unresolved: usize, max: usize) -> Result<(), String> {
    if unresolved > max {
        Err(format!("{unresolved} unresolved imports exceed --max-unresolved {max}"))
    } else {
        Ok(())
    }
}

/// Fails when more than `max` distinct imports are unresolved (`audit-imports --max-unresolved`).
pub fn check_max_unresolved(report: &Report, max: usize) -> Result<(), String> {
    check_limit(report.unresolved(), max)
}
