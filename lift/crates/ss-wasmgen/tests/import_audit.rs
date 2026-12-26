use ss_pe::{ImportSymbol, Pe};
use ss_wasmgen::audit::{audit, check_limit, check_max_unresolved, tally, Entry, Kind, Report};
use ss_wasmgen::imports_table::{
    canonical_dll, dispatch_and_resp_tables, find_row, lookup, lookup_call, rows_with_extra,
};
use std::collections::BTreeSet;

const SHIP6: &str = include_str!("../../../harness/seeds/ship6-imports.txt");
const IMAGE_BASE: u64 = 0x1_4000_0000;
const LFANEW: u32 = 0x80;
const SECTION_RVA: u32 = 0x1000;
const SECTION_RAW: usize = 0x400;
const SECTION_LEN: usize = 0x1000;
const DIRS_AT: usize = 0x98 + 112;

enum Sym {
    Name(&'static str),
    Ordinal(u16),
}

struct Module {
    dll: &'static str,
    syms: Vec<Sym>,
}

struct Table {
    name: u32,
    int: u32,
    iat: u32,
}

fn w16(b: &mut [u8], o: usize, v: u16) {
    b[o..o + 2].copy_from_slice(&v.to_le_bytes());
}
fn w32(b: &mut [u8], o: usize, v: u32) {
    b[o..o + 4].copy_from_slice(&v.to_le_bytes());
}
fn w64(b: &mut [u8], o: usize, v: u64) {
    b[o..o + 8].copy_from_slice(&v.to_le_bytes());
}
fn at(rva: u32) -> usize {
    SECTION_RAW + (rva - SECTION_RVA) as usize
}
fn alloc(next: &mut u32, len: u32) -> u32 {
    let r = *next;
    *next += (len + 7) & !7;
    r
}

fn write_module(b: &mut [u8], next: &mut u32, m: &Module) -> Table {
    let name = alloc(next, m.dll.len() as u32 + 1);
    b[at(name)..at(name) + m.dll.len()].copy_from_slice(m.dll.as_bytes());
    let n = m.syms.len() as u32;
    let int = alloc(next, 8 * (n + 1));
    let iat = alloc(next, 8 * (n + 1));
    for (k, sym) in m.syms.iter().enumerate() {
        let v = match sym {
            Sym::Name(api) => {
                let hn = alloc(next, 2 + api.len() as u32 + 1);
                w16(b, at(hn), k as u16);
                b[at(hn) + 2..at(hn) + 2 + api.len()].copy_from_slice(api.as_bytes());
                hn as u64
            }
            Sym::Ordinal(o) => (1u64 << 63) | *o as u64,
        };
        w64(b, at(int) + 8 * k, v);
        w64(b, at(iat) + 8 * k, v);
    }
    Table { name, int, iat }
}

/// A PE32+ image with one section (RVA 0x1000, file bytes 0x400..0x1400). It holds the static import descriptors
/// (data directory 1) and the delay-load descriptors (data directory 13, Attributes 1, RVA form) of the modules,
/// with their name tables, IAT arrays and hint/name entries.
fn image(statics: &[Module], delays: &[Module]) -> Vec<u8> {
    let mut b = vec![0u8; SECTION_RAW + SECTION_LEN];
    let mut next = SECTION_RVA;
    let static_dir = alloc(&mut next, 20 * (statics.len() as u32 + 1));
    let delay_dir = alloc(&mut next, 32 * (delays.len() as u32 + 1));
    let static_tables: Vec<Table> = statics.iter().map(|m| write_module(&mut b, &mut next, m)).collect();
    for (i, t) in static_tables.iter().enumerate() {
        let d = at(static_dir) + 20 * i;
        w32(&mut b, d, t.int);
        w32(&mut b, d + 12, t.name);
        w32(&mut b, d + 16, t.iat);
    }
    for (i, m) in delays.iter().enumerate() {
        let t = write_module(&mut b, &mut next, m);
        let d = at(delay_dir) + 32 * i;
        w32(&mut b, d, 1);
        w32(&mut b, d + 4, t.name);
        w32(&mut b, d + 12, t.iat);
        w32(&mut b, d + 16, t.int);
    }
    let mut dirs = [(0u32, 0u32); 16];
    if !statics.is_empty() {
        dirs[1] = (static_dir, 20 * (statics.len() as u32 + 1));
    }
    if !delays.is_empty() {
        dirs[13] = (delay_dir, 32 * (delays.len() as u32 + 1));
    }
    header(&mut b, &dirs);
    b
}

fn header(b: &mut [u8], dirs: &[(u32, u32)]) {
    b[0..2].copy_from_slice(b"MZ");
    w32(b, 0x3c, LFANEW);
    w32(b, LFANEW as usize, 0x4550);
    let f = LFANEW as usize + 4;
    w16(b, f, 0x8664);
    w16(b, f + 2, 1);
    w16(b, f + 16, 240);
    w16(b, f + 18, 0x2022);
    let o = f + 20;
    w16(b, o, 0x20b);
    w32(b, o + 16, SECTION_RVA);
    w32(b, o + 20, SECTION_RVA);
    w64(b, o + 24, IMAGE_BASE);
    w32(b, o + 32, 0x1000);
    w32(b, o + 36, 0x200);
    w32(b, o + 56, 0x2000);
    w32(b, o + 60, 0x400);
    w16(b, o + 68, 3);
    w32(b, o + 108, 16);
    for (i, (rva, size)) in dirs.iter().enumerate() {
        w32(b, o + 112 + 8 * i, *rva);
        w32(b, o + 116 + 8 * i, *size);
    }
    let s = o + 240;
    b[s..s + 6].copy_from_slice(b".idata");
    w32(b, s + 8, SECTION_LEN as u32);
    w32(b, s + 12, SECTION_RVA);
    w32(b, s + 16, SECTION_LEN as u32);
    w32(b, s + 20, SECTION_RAW as u32);
    w32(b, s + 36, 0xc000_0040);
}

/// Two static modules (one DLL named in another letter case, so it has to be merged) and two delay-loaded modules.
/// Distinct imports: 6 (7 occurrences); the table (TABLE and SHIP6) answers kernel32!Sleep and dwmapi!DwmGetCompositionTimingInfo.
fn sample_image() -> Vec<u8> {
    image(
        &[
            Module {
                dll: "kernel32.dll",
                syms: vec![Sym::Name("Sleep"), Sym::Ordinal(16)],
            },
            Module {
                dll: "GDI32.dll",
                syms: vec![Sym::Name("NoSuchApi")],
            },
            Module {
                dll: "KERNEL32.dll",
                syms: vec![Sym::Name("Sleep")],
            },
        ],
        &[
            Module {
                dll: "dwmapi.dll",
                syms: vec![Sym::Name("DwmGetCompositionTimingInfo"), Sym::Ordinal(3)],
            },
            Module {
                dll: "nosuch.dll",
                syms: vec![Sym::Name("Foo")],
            },
        ],
    )
}

fn audit_one(img: &[u8], extra: &str) -> Result<Report, String> {
    let rows = rows_with_extra(extra)?;
    audit(&[("sample.dll", img)], &rows)
}

const SAMPLE_TSV: &[&str] = &[
    "dll\tsymbol\tkind\tresolved\thandler",
    "dwmapi.dll\tDwmGetCompositionTimingInfo\tdelay-name\tyes\tjmp_imp:DwmGetCompositionTimingInfo",
    "dwmapi.dll\t#3\tdelay-ordinal\tno\t-",
    "gdi32.dll\tNoSuchApi\tstatic-name\tno\t-",
    "kernel32.dll\tSleep\tstatic-name\tyes\tjmp_imp:Sleep",
    "kernel32.dll\t#16\tstatic-ordinal\tno\t-",
    "nosuch.dll\tFoo\tdelay-name\tno\t-",
    "#summary\tkind\ttotal\tresolved\tunresolved",
    "#summary\tstatic-name\t2\t1\t1",
    "#summary\tstatic-ordinal\t1\t0\t1",
    "#summary\tdelay-name\t2\t1\t1",
    "#summary\tdelay-ordinal\t1\t0\t1",
    "#summary\tall\t6\t2\t4",
];

#[test]
fn tsv_lists_every_distinct_import_once_with_its_resolution() {
    let report = audit_one(&sample_image(), SHIP6).unwrap();
    assert_eq!(report.to_tsv(), SAMPLE_TSV.join("\n") + "\n");
}

#[test]
fn every_import_of_the_image_is_listed_none_is_dropped() {
    let img = sample_image();
    let pe = Pe::parse(&img).unwrap();
    let mut expected = BTreeSet::new();
    for (imports, delayed) in [(pe.imports().unwrap(), false), (pe.delay_imports().unwrap(), true)] {
        for imp in imports {
            for ent in imp.entries {
                let (kind, symbol) = match ent.symbol {
                    ImportSymbol::Name { name, .. } => (if delayed { Kind::DelayName } else { Kind::StaticName }, name),
                    ImportSymbol::Ordinal(o) => (
                        if delayed {
                            Kind::DelayOrdinal
                        } else {
                            Kind::StaticOrdinal
                        },
                        format!("#{o}"),
                    ),
                };
                expected.insert((imp.dll.to_lowercase(), kind, symbol));
            }
        }
    }
    assert_eq!(expected.len(), 6);
    let report = audit_one(&img, SHIP6).unwrap();
    let listed: BTreeSet<_> = report
        .entries()
        .map(|e| (e.dll.clone(), e.kind, e.symbol.clone()))
        .collect();
    assert_eq!(listed, expected);
}

#[test]
fn the_extra_file_is_the_only_source_of_the_delay_row() {
    let img = sample_image();
    assert_eq!(audit_one(&img, "").unwrap().unresolved(), 5);
    assert_eq!(audit_one(&img, SHIP6).unwrap().unresolved(), 4);
}

#[test]
fn an_ordinal_row_answers_an_ordinal_import() {
    let img = sample_image();
    let report = audit_one(&img, "dwmapi.dll #3 ss_imp_DwmOrdinal3").unwrap();
    let e = report
        .entries()
        .find(|e| e.dll == "dwmapi.dll" && e.symbol == "#3")
        .unwrap();
    assert_eq!(e.kind, Kind::DelayOrdinal);
    assert_eq!(e.handler.as_deref(), Some("jmp_imp:#3"));
}

#[test]
fn unresolved_count_over_the_limit_fails_closed() {
    let report = audit_one(&sample_image(), SHIP6).unwrap();
    assert_eq!(report.unresolved(), 4);
    let err = check_max_unresolved(&report, 3).unwrap_err();
    assert!(err.contains("4 unresolved"), "{err}");
    assert!(check_max_unresolved(&report, 4).is_ok());
    assert!(check_max_unresolved(&report, 0).is_err());
}

#[test]
fn the_report_does_not_depend_on_the_order_of_the_images() {
    let a = sample_image();
    let b = image(
        &[Module {
            dll: "user32.dll",
            syms: vec![Sym::Name("MessageBoxW"), Sym::Name("Sleep")],
        }],
        &[],
    );
    let rows = rows_with_extra(SHIP6).unwrap();
    let ab = audit(&[("a", &a), ("b", &b)], &rows).unwrap().to_tsv();
    let ba = audit(&[("b", &b), ("a", &a)], &rows).unwrap().to_tsv();
    assert_eq!(ab, ba);
}

#[test]
fn a_broken_import_directory_fails_closed() {
    let mut img = sample_image();
    w32(&mut img, DIRS_AT + 8 * 13, 0x9000);
    let err = audit_one(&img, SHIP6).unwrap_err();
    assert!(err.contains("delay-loaded imports"), "{err}");

    let mut img = sample_image();
    w32(&mut img, DIRS_AT + 8, 0x9000);
    let err = audit_one(&img, SHIP6).unwrap_err();
    assert!(err.contains("static imports"), "{err}");
}

#[test]
fn an_image_without_import_directories_is_an_empty_report() {
    let report = audit_one(&image(&[], &[]), SHIP6).unwrap();
    assert_eq!(report.count(None), (0, 0));
    assert_eq!(report.unresolved(), 0);
    assert!(report.to_tsv().ends_with("#summary\tall\t0\t0\t0\n"));
}

#[test]
fn the_shipping_extra_file_parses_without_duplicates() {
    let base = rows_with_extra("").unwrap();
    let full = rows_with_extra(SHIP6).unwrap();
    let file_rows = SHIP6
        .lines()
        .filter(|l| !l.trim().is_empty() && !l.trim_start().starts_with('#'))
        .count();
    assert_eq!(full.len() - base.len(), file_rows);
    assert!(find_row(&base, "dwmapi.dll!DwmGetCompositionTimingInfo").is_none());
    assert!(find_row(&full, "DWMAPI.DLL!DwmGetCompositionTimingInfo").is_some());
    let wall = find_row(&full, "gdi32.dll!TextOutW").unwrap();
    assert_eq!(wall.func, "ss_imp_TextOutW");
    assert_eq!(wall.handler, "jmp_imp:TextOutW");
}

#[test]
fn an_extra_row_that_repeats_the_table_or_a_row_is_rejected() {
    assert!(rows_with_extra("kernel32.dll Sleep ss_imp_Sleep").is_err());
    assert!(rows_with_extra("x.dll A ss_imp_A\nX.DLL A ss_imp_A2").is_err());
    assert!(rows_with_extra("x.dll A not_a_runtime_function").is_err());
}

#[test]
fn tally_counts_distinct_entries_and_the_resolved_ones_of_a_kind() {
    let entry = |kind: Kind, symbol: &str, handler: Option<&str>| Entry {
        dll: "x.dll".to_string(),
        kind,
        symbol: symbol.to_string(),
        handler: handler.map(str::to_string),
    };
    let entries = [
        entry(Kind::StaticName, "A", Some("jmp_imp:A")),
        entry(Kind::StaticName, "B", None),
        entry(Kind::DelayName, "A", None),
        entry(Kind::StaticOrdinal, "#1", None),
    ];
    assert_eq!(tally(&entries, None), (4, 1));
    assert_eq!(tally(&entries, Some(Kind::StaticName)), (2, 1));
    assert_eq!(tally(&entries, Some(Kind::DelayName)), (1, 0));
    assert_eq!(tally(&entries, Some(Kind::DelayOrdinal)), (0, 0));
}

#[test]
fn the_limit_passes_at_the_count_and_fails_one_above_it() {
    assert!(check_limit(0, 0).is_ok());
    assert!(check_limit(4, 4).is_ok());
    assert_eq!(
        check_limit(5, 4).unwrap_err(),
        "5 unresolved imports exceed --max-unresolved 4"
    );
}

const UNRESOLVED: [&str; 4] = ["NoSuchA", "NoSuchB", "NoSuchC", "NoSuchD"];

/// One resolved import (kernel32!Sleep) and `n` unresolved ones in nosuch.dll, half static and the rest delay-loaded.
fn image_with_unresolved(n: usize) -> Vec<u8> {
    let names = |r: std::ops::Range<usize>| -> Vec<Sym> { UNRESOLVED[r].iter().map(|&a| Sym::Name(a)).collect() };
    image(
        &[
            Module {
                dll: "kernel32.dll",
                syms: vec![Sym::Name("Sleep")],
            },
            Module {
                dll: "nosuch.dll",
                syms: names(0..n / 2),
            },
        ],
        &[Module {
            dll: "nosuch.dll",
            syms: names(n / 2..n),
        }],
    )
}

#[test]
fn max_unresolved_passes_at_the_count_and_fails_one_above_it_on_synthetic_images() {
    let rows = rows_with_extra("").unwrap();
    for n in 0..=UNRESOLVED.len() {
        let img = image_with_unresolved(n);
        let report = audit(&[("a.dll", &img), ("b.dll", &img)], &rows).unwrap();
        assert_eq!(report.count(None), (n + 1, 1), "n = {n}");
        assert_eq!(report.unresolved(), n, "n = {n}");
        for max in 0..=n + 1 {
            let verdict = check_max_unresolved(&report, max);
            assert_eq!(verdict.is_ok(), max >= n, "n = {n}, max = {max}");
            if let Err(e) = verdict {
                assert_eq!(e, format!("{n} unresolved imports exceed --max-unresolved {max}"));
            }
        }
    }
}

#[test]
fn a_distinct_import_is_counted_once_by_dll_name_case_kind_and_symbol() {
    let a = image(
        &[Module {
            dll: "nosuch.dll",
            syms: vec![Sym::Name("Foo"), Sym::Ordinal(16)],
        }],
        &[],
    );
    let b = image(
        &[Module {
            dll: "NOSUCH.dll",
            syms: vec![Sym::Name("Foo")],
        }],
        &[],
    );
    let c = image(
        &[],
        &[Module {
            dll: "nosuch.dll",
            syms: vec![Sym::Name("Foo")],
        }],
    );
    let rows = rows_with_extra("").unwrap();
    let report = audit(&[("a", &a), ("b", &b), ("c", &c)], &rows).unwrap();
    assert_eq!(report.count(None), (3, 0));
    assert_eq!(report.count(Some(Kind::StaticName)), (1, 0));
    assert_eq!(report.count(Some(Kind::StaticOrdinal)), (1, 0));
    assert_eq!(report.count(Some(Kind::DelayName)), (1, 0));
    assert_eq!(report.count(Some(Kind::DelayOrdinal)), (0, 0));
    assert_eq!(report.unresolved(), 3);
}

#[test]
fn an_api_set_contract_and_a_forwarder_have_the_canonical_dll_of_their_host() {
    assert_eq!(canonical_dll("api-ms-win-core-synch-l1-1-0.dll"), "kernel32.dll");
    assert_eq!(canonical_dll("API-MS-WIN-CRT-MULTIBYTE-L1-1-0.DLL"), "ucrtbase.dll");
    assert_eq!(canonical_dll("api-ms-win-core-com-l1-1-0.dll"), "ole32.dll");
    assert_eq!(canonical_dll("api-ms-win-ntuser-sysparams-l1-1-0.dll"), "user32.dll");
    assert_eq!(canonical_dll("api-ms-win-shcore-scaling-l1-1-1.dll"), "shcore.dll");
    assert_eq!(canonical_dll("kernelbase.dll"), "kernel32.dll");
    assert_eq!(canonical_dll("msvcrt.dll"), "ucrtbase.dll");
    assert_eq!(canonical_dll("ucrtbase.dll"), "ucrtbase.dll");
    assert_eq!(canonical_dll("dwmapi.dll"), "dwmapi.dll");
    assert_eq!(
        canonical_dll("api-ms-win-core-ioring-l1-1-0.dll"),
        "api-ms-win-core-ioring-l1-1-0.dll"
    );
}

#[test]
fn an_api_set_import_is_answered_by_the_row_of_its_host() {
    let rows = rows_with_extra("").unwrap();
    let synch = "api-ms-win-core-synch-l1-1-0.dll!WaitForSingleObject";
    let row = find_row(&rows, synch).unwrap();
    assert_eq!(
        (row.dll.as_str(), row.func.as_str()),
        ("kernel32.dll", "ss_imp_WaitForSingleObject")
    );
    assert_eq!(
        lookup(synch),
        Some(("ss_imp_WaitForSingleObject", "jmp_imp:WaitForSingleObject"))
    );
    assert_eq!(
        lookup_call(synch),
        Some(("ss_imp_WaitForSingleObject", "call_imp:WaitForSingleObject"))
    );
    assert_eq!(
        lookup("kernelbase.dll!GetLastError"),
        Some(("ss_imp_GetLastError", "jmp_imp:GetLastError"))
    );
    assert_eq!(
        lookup_call("KERNELBASE.DLL!GetLastError"),
        Some(("ss_imp_GetLastError", "call_imp:GetLastError"))
    );
    assert!(lookup("api-ms-win-core-synch-l1-1-0.dll!NoSuchApi").is_none());
}

#[test]
fn the_crt_api_sets_and_their_forwarders_share_one_canonical_dll() {
    let rows = rows_with_extra(
        "api-ms-win-crt-multibyte-l1-1-0.dll _mbslen ss_imp__mbslen\napi-ms-win-crt-heap-l1-1-0.dll malloc ss_imp_malloc\napi-ms-win-crt-string-l1-1-0.dll memcpy ss_imp_memcpy",
    )
    .unwrap();
    let func = |import: &str| find_row(&rows, import).map(|r| r.func.as_str());
    assert_eq!(func("ucrtbase.dll!_mbslen"), Some("ss_imp__mbslen"));
    assert_eq!(func("api-ms-win-crt-string-l1-1-0.dll!_mbslen"), Some("ss_imp__mbslen"));
    assert_eq!(func("ucrtbase.dll!malloc"), Some("ss_imp_malloc"));
    assert_eq!(func("msvcrt.dll!malloc"), Some("ss_imp_malloc"));
    assert_eq!(func("api-ms-win-crt-heap-l1-1-0.dll!malloc"), Some("ss_imp_malloc"));
    assert_eq!(func("msvcrt.dll!memcpy"), Some("ss_imp_memcpy"));
    assert_eq!(func("kernel32.dll!malloc"), None);
}

#[test]
fn an_exact_dll_name_is_answered_before_an_api_set_of_the_same_host() {
    let rows =
        rows_with_extra("api-ms-win-crt-heap-l1-1-0.dll malloc ss_imp_heap_malloc\nucrtbase.dll malloc ss_imp_malloc")
            .unwrap();
    let func = |import: &str| find_row(&rows, import).map(|r| r.func.as_str());
    assert_eq!(func("ucrtbase.dll!malloc"), Some("ss_imp_malloc"));
    assert_eq!(func("msvcrt.dll!malloc"), Some("ss_imp_heap_malloc"));
}

#[test]
fn an_ordinal_import_is_answered_only_by_a_row_of_its_exact_dll_name() {
    let extra = "ucrtbase.dll #1 ss_imp_UcrtOrdinal1\nkernel32.dll #2 ss_imp_KernelOrdinal2";
    let rows = rows_with_extra(extra).unwrap();
    let func = |import: &str| find_row(&rows, import).map(|r| r.func.as_str());
    assert_eq!(func("ucrtbase.dll!#1"), Some("ss_imp_UcrtOrdinal1"));
    assert_eq!(func("UCRTBASE.DLL!#1"), Some("ss_imp_UcrtOrdinal1"));
    assert_eq!(func("kernel32.dll!#2"), Some("ss_imp_KernelOrdinal2"));
    assert_eq!(func("msvcrt.dll!#1"), None);
    assert_eq!(func("api-ms-win-crt-heap-l1-1-0.dll!#1"), None);
    assert_eq!(func("kernelbase.dll!#2"), None);
    assert_eq!(func("api-ms-win-core-synch-l1-1-0.dll!#2"), None);

    let img = image(
        &[Module {
            dll: "msvcrt.dll",
            syms: vec![Sym::Ordinal(1)],
        }],
        &[],
    );
    assert_eq!(audit_one(&img, extra).unwrap().unresolved(), 1);
}

#[test]
fn every_row_keeps_its_table_position_and_its_pseudo_va() {
    let rows = rows_with_extra("").unwrap();
    for row in &rows {
        let import = format!("{}!{}", row.dll, row.api);
        assert!(std::ptr::eq(find_row(&rows, &import).unwrap(), row), "{import}");
    }
    let tables = dispatch_and_resp_tables(&BTreeSet::new());
    let resp: Vec<&str> = tables
        .split("ss_resp_table[] = {\n")
        .nth(1)
        .unwrap()
        .lines()
        .take_while(|l| !l.starts_with("};"))
        .collect();
    assert_eq!(resp.len(), rows.len());
    for (k, (row, line)) in rows.iter().zip(resp).enumerate() {
        let va = 0x7FF9_0000_0000u64 + 0x10 * (k as u64 + 1);
        let entry = format!(
            "\"{}\", \"{}\", UINT64_C({va:#x})",
            row.dll.to_ascii_lowercase(),
            row.api
        );
        assert!(line.contains(&entry), "row {k}: {line}");
    }
}

/// Issue #3403: an import whose DLL is a real module of the link is bound to that module's export (base + RVA), by name or by ordinal. The rule reads
/// the DLL name and the export table only: the same export under another DLL name binds the same way, and no name of a DLL is special.
#[test]
fn an_import_of_a_real_module_of_the_link_is_bound_to_its_export() {
    use ss_pe::Export;
    use ss_wasmgen::link_exports::{bind, Binding, LinkModule};

    let export = |name: &str, ordinal: u32, rva: u32| Export {
        name: Some(name.to_string()),
        ordinal,
        rva,
        va: 0,
        forwarder: None,
    };
    let first = [export("av_frame_alloc", 171, 0xaa00), export("av_free", 172, 0x1000)];
    let second = [export("av_frame_alloc", 171, 0xaa00)];
    let link = [
        LinkModule {
            folder: "",
            dll: "lib-a.dll",
            index: 0,
            base: 0x1_0000_0000,
            exports: &first,
        },
        LinkModule {
            folder: "",
            dll: "made-up.dll",
            index: 1,
            base: 0x2_0000_0000,
            exports: &second,
        },
    ];

    assert_eq!(
        bind(&link, "", "lib-a.dll", "av_frame_alloc"),
        Some(Binding::Export {
            module: 0,
            target: 0x1_0000_0000 + 0xaa00
        })
    );
    assert_eq!(
        bind(&link, "", "LIB-A.DLL", "av_free"),
        Some(Binding::Export {
            module: 0,
            target: 0x1_0000_1000
        })
    );
    assert_eq!(
        bind(&link, "", "lib-a.dll", "#172"),
        Some(Binding::Export {
            module: 0,
            target: 0x1_0000_1000
        })
    );
    assert_eq!(
        bind(&link, "", "made-up.dll", "av_frame_alloc"),
        Some(Binding::Export {
            module: 1,
            target: 0x2_0000_0000 + 0xaa00
        })
    );
}

/// Issue #3191: a module is named by the file name of its guest path, which is the name its importers give it (`avcodec-58.dll`), and it has the folder
/// of that path. Two modules with one file name in two folders are told apart by the folder of the importing module; the name of one module alone binds from any folder.
#[test]
fn an_import_names_a_module_by_its_file_name_and_its_folder_breaks_a_tie() {
    use ss_pe::Export;
    use ss_wasmgen::link_exports::{bind, Binding, LinkModule};

    let export = |rva: u32| Export {
        name: Some("av_frame_alloc".to_string()),
        ordinal: 171,
        rva,
        va: 0,
        forwarder: None,
    };
    let helper = [export(0xaa00)];
    let copy_a = [export(0xbb00)];
    let copy_b = [export(0xcc00)];
    let link = [
        LinkModule {
            folder: "shared/ffmpeg/x64",
            dll: "avcodec-58.dll",
            index: 0,
            base: 0x1_0000_0000,
            exports: &helper,
        },
        LinkModule {
            folder: "plugins/a",
            dll: "engine_x64.dll",
            index: 1,
            base: 0x2_0000_0000,
            exports: &copy_a,
        },
        LinkModule {
            folder: "plugins/b",
            dll: "engine_x64.dll",
            index: 2,
            base: 0x3_0000_0000,
            exports: &copy_b,
        },
    ];

    assert_eq!(
        bind(&link, "plugins/c", "avcodec-58.dll", "av_frame_alloc"),
        Some(Binding::Export {
            module: 0,
            target: 0x1_0000_0000 + 0xaa00
        })
    );
    assert_eq!(
        bind(&link, "plugins/b", "engine_x64.dll", "av_frame_alloc"),
        Some(Binding::Export {
            module: 2,
            target: 0x3_0000_0000 + 0xcc00
        })
    );
    assert_eq!(
        bind(&link, "plugins/a", "ENGINE_X64.DLL", "av_frame_alloc"),
        Some(Binding::Export {
            module: 1,
            target: 0x2_0000_0000 + 0xbb00
        })
    );
    assert_eq!(bind(&link, "plugins/c", "engine_x64.dll", "av_frame_alloc"), None);
}

/// Issue #3403 (c): an import whose DLL is a real module of the link but whose export the module does not have (a name, an ordinal, or a forwarder that is
/// not followed) is Missing; an import of a DLL that is no real module of the link is no binding (None), and the caller keeps it as before.
#[test]
fn an_import_without_its_export_in_a_real_module_is_missing_and_other_dlls_are_no_binding() {
    use ss_pe::Export;
    use ss_wasmgen::link_exports::{bind, Binding, LinkModule};

    let exports = [
        Export {
            name: Some("av_free".to_string()),
            ordinal: 1,
            rva: 0x1000,
            va: 0,
            forwarder: None,
        },
        Export {
            name: Some("av_forwarded".to_string()),
            ordinal: 2,
            rva: 0x9000,
            va: 0,
            forwarder: Some("lib-b.Target".to_string()),
        },
    ];
    let link = [LinkModule {
        folder: "",
        dll: "lib-a.dll",
        index: 0,
        base: 0x1_0000_0000,
        exports: &exports,
    }];

    assert_eq!(bind(&link, "", "lib-a.dll", "av_missing"), Some(Binding::Missing));
    assert_eq!(bind(&link, "", "lib-a.dll", "#3"), Some(Binding::Missing));
    assert_eq!(bind(&link, "", "lib-a.dll", "#x"), Some(Binding::Missing));
    assert_eq!(bind(&link, "", "lib-a.dll", "av_forwarded"), Some(Binding::Missing));
    assert_eq!(bind(&link, "", "lib-c.dll", "av_free"), None);
    assert_eq!(bind(&[], "", "lib-a.dll", "av_free"), None);
}

/// Issue #3403 (a)(b): an unanswered import that names a real module gets the row of its IAT slot, and the row's function dispatches the export's VA
/// (base + RVA). The DLL name is only the key of the lookup: the same export under another real module's name gets the same row, with that module's base.
#[test]
fn an_unanswered_import_of_a_real_module_is_a_row_that_dispatches_the_export() {
    use ss_pe::Export;
    use ss_wasmgen::link_exports::{bind_rows, LinkModule};

    let export = |name: &str, ordinal: u32, rva: u32| Export {
        name: Some(name.to_string()),
        ordinal,
        rva,
        va: 0,
        forwarder: None,
    };
    let first = [export("av_frame_alloc", 171, 0xaa00)];
    let second = [export("av_frame_alloc", 171, 0xaa00)];
    let link = [
        LinkModule {
            folder: "",
            dll: "lib-a.dll",
            index: 0,
            base: 0x1_0000_0000,
            exports: &first,
        },
        LinkModule {
            folder: "",
            dll: "made-up.dll",
            index: 1,
            base: 0x2_0000_0000,
            exports: &second,
        },
    ];
    let unanswered = [
        (0x1_4000_1000u64, "", "lib-a.dll", "av_frame_alloc"),
        (0x1_4000_1008u64, "", "MADE-UP.DLL", "av_frame_alloc"),
        (0x1_4000_1010u64, "", "lib-c.dll", "av_frame_alloc"),
    ];
    let rows = bind_rows(&link, &unanswered);
    assert_eq!(
        rows.rows,
        [
            (0x1_4000_1000, "ss_iat_row_140001000".to_string()),
            (0x1_4000_1008, "ss_iat_row_140001008".to_string()),
        ]
    );
    assert_eq!(
        rows.defs,
        "void ss_iat_row_140001000(void) { if (ss_realmod_loaded(0)) ss_dispatch(UINT64_C(0x10000aa00)); else ss_import_stop(\"lib-a.dll!av_frame_alloc\"); }\n\
         void ss_iat_row_140001008(void) { if (ss_realmod_loaded(1)) ss_dispatch(UINT64_C(0x20000aa00)); else ss_import_stop(\"made-up.dll!av_frame_alloc\"); }\n"
    );
    assert_eq!((rows.bound, rows.stopped), (2, 0));
}

/// Issue #3191 (review): a row that dispatches an export of a real module asks the module whether it is loaded first. An image that is not loaded is not
/// mapped and has run no DllMain, so the row stops by the import's name there, as a row without an export does; the module's realmod index is the one of its row.
#[test]
fn an_export_row_dispatches_only_while_its_real_module_is_loaded() {
    use ss_pe::Export;
    use ss_wasmgen::link_exports::{bind_rows, LinkModule};

    let exports = [Export {
        name: Some("avcodec_open2".to_string()),
        ordinal: 1,
        rva: 0x5000,
        va: 0,
        forwarder: None,
    }];
    let link = [
        LinkModule {
            folder: "",
            dll: "lib-a.dll",
            index: 0,
            base: 0x1_0000_0000,
            exports: &[],
        },
        LinkModule {
            folder: "shared/ffmpeg/x64",
            dll: "avcodec-58.dll",
            index: 7,
            base: 0x2_0000_0000,
            exports: &exports,
        },
    ];
    let rows = bind_rows(
        &link,
        &[(0x1_4000_5000u64, "shared/ffmpeg/x64", "avcodec-58.dll", "avcodec_open2")],
    );
    assert_eq!(rows.rows, [(0x1_4000_5000, "ss_iat_row_140005000".to_string())]);
    assert_eq!(
        rows.defs,
        "void ss_iat_row_140005000(void) { if (ss_realmod_loaded(7)) ss_dispatch(UINT64_C(0x200005000)); else ss_import_stop(\"avcodec-58.dll!avcodec_open2\"); }\n"
    );
    assert_eq!((rows.bound, rows.stopped), (1, 0));
}

/// Issue #3191: the imports of a module from the helpers of its own folder (ILVideo_x64.dll and the FFmpeg helpers) are rows that dispatch the helper's
/// export. The folder of the importer gives the row of an import that is not a helper's, and a helper without the API stops by the import's name.
#[test]
fn the_imports_of_a_module_from_the_helpers_of_its_folder_are_rows() {
    use ss_pe::Export;
    use ss_wasmgen::link_exports::{bind_rows, LinkModule};

    let exports = [Export {
        name: Some("avcodec_open2".to_string()),
        ordinal: 1,
        rva: 0x5000,
        va: 0,
        forwarder: None,
    }];
    let link = [LinkModule {
        folder: "shared/ffmpeg/x64",
        dll: "avcodec-58.dll",
        index: 0,
        base: 0x1_0000_0000,
        exports: &exports,
    }];
    let unanswered = [
        (0x1_4000_4000u64, "shared/ffmpeg/x64", "avcodec-58.dll", "avcodec_open2"),
        (
            0x1_4000_4008u64,
            "shared/ffmpeg/x64",
            "avcodec-58.dll",
            "avcodec_missing",
        ),
        (0x1_4000_4010u64, "shared/ffmpeg/x64", "kernel32.dll", "CreateThread"),
    ];
    let rows = bind_rows(&link, &unanswered);
    assert_eq!(
        rows.rows,
        [
            (0x1_4000_4000, "ss_iat_row_140004000".to_string()),
            (0x1_4000_4008, "ss_iat_row_140004008".to_string()),
        ]
    );
    assert_eq!((rows.bound, rows.stopped), (1, 1));
    assert!(
        rows.defs.contains(
            "void ss_iat_row_140004000(void) { if (ss_realmod_loaded(0)) ss_dispatch(UINT64_C(0x100005000)); else ss_import_stop(\"avcodec-58.dll!avcodec_open2\"); }\n"
        ),
        "{}",
        rows.defs
    );
    assert!(
        rows.defs
            .contains("void ss_iat_row_140004008(void) { ss_import_stop(\"avcodec-58.dll!avcodec_missing\"); }\n"),
        "{}",
        rows.defs
    );
}

/// Issue #3403 (c): an unanswered import that names a real module without the export (a name, an ordinal, or a forwarder that is not followed) keeps its row,
/// and the row stops by the import's name as ss_import_stop does. An import of a DLL that is no real module of the link gets no row.
#[test]
fn an_unanswered_import_without_its_export_in_a_real_module_stops_by_its_name() {
    use ss_pe::Export;
    use ss_wasmgen::link_exports::{bind_rows, LinkModule};

    let exports = [
        Export {
            name: Some("av_free".to_string()),
            ordinal: 1,
            rva: 0x1000,
            va: 0,
            forwarder: None,
        },
        Export {
            name: Some("av_forwarded".to_string()),
            ordinal: 2,
            rva: 0x9000,
            va: 0,
            forwarder: Some("lib-b.Target".to_string()),
        },
    ];
    let link = [LinkModule {
        folder: "",
        dll: "lib-a.dll",
        index: 0,
        base: 0x1_0000_0000,
        exports: &exports,
    }];
    let unanswered = [
        (0x1_4000_2000u64, "", "lib-a.dll", "av_missing"),
        (0x1_4000_2008u64, "", "lib-a.dll", "#3"),
        (0x1_4000_2010u64, "", "lib-a.dll", "av_forwarded"),
        (0x1_4000_2018u64, "", "lib-c.dll", "av_free"),
    ];
    let rows = bind_rows(&link, &unanswered);
    assert_eq!(rows.rows.len(), 3);
    assert_eq!((rows.bound, rows.stopped), (0, 3));
    assert!(rows
        .defs
        .contains("void ss_iat_row_140002000(void) { ss_import_stop(\"lib-a.dll!av_missing\"); }\n"));
    assert!(rows
        .defs
        .contains("void ss_iat_row_140002008(void) { ss_import_stop(\"lib-a.dll!#3\"); }\n"));
    assert!(rows
        .defs
        .contains("void ss_iat_row_140002010(void) { ss_import_stop(\"lib-a.dll!av_forwarded\"); }\n"));
    assert!(!rows.defs.contains("ss_iat_row_140002018"), "{}", rows.defs);
}

/// The name that a stop row gives in C is a C string: a quote in the DLL name is escaped.
#[test]
fn a_stop_row_names_the_import_as_a_c_string() {
    use ss_wasmgen::link_exports::{bind_rows, LinkModule};

    let link = [LinkModule {
        folder: "",
        dll: "odd\"name.dll",
        index: 0,
        base: 0x1_0000_0000,
        exports: &[],
    }];
    let rows = bind_rows(&link, &[(0x1_4000_3000u64, "", "odd\"name.dll", "x")]);
    assert!(
        rows.defs.contains("ss_import_stop(\"odd\\\"name.dll!x\")"),
        "{}",
        rows.defs
    );
}
