//! The except landings of the exception handlers (decision 0132, `docs/investigations/seh-model.md`), read from the image alone.
//!
//! Every UNWIND_INFO with UNW_FLAG_EHANDLER or UNW_FLAG_UHANDLER names a language-specific handler (an RVA in the image), and the
//! handler data after it is a scope table: `u32 count;  count x { u32 begin, end, f2, f3 }` (RVAs; begin <= pc < end). Two readings of
//! the entries are known, and a handler is taken with a reading that every function naming it reads:
//! ```text
//! Delphi (_DelphiExceptionHandler: FLEngine_x64.dll, QFC, ILTools; the code is not a Microsoft format)
//!   f2 == 0   try..finally : f3 = the RVA of the finally funclet (a .pdata function)
//!   f2 == 2   try..except (any exception) : f3 = the RVA of the landing, inside the function
//!   f2 >  2   try..except on ... : f2 = the RVA of  u32 count; count x { u32 type-cell RVA, u32 landing RVA }
//! MSVC (__C_specific_handler)
//!   f3 == 0   __finally : f2 = the RVA of the finally funclet (a .pdata function)
//!   f2 == 0   __except (EXCEPTION_CONTINUE_SEARCH) : no landing
//!   f2 == 1   __except (EXCEPTION_EXECUTE_HANDLER) : f3 = the landing, inside the function
//!   f2 >  1   __except (filter) : f2 = the RVA of a filter function in an executable section, f3 = the landing
//! ```
//! The caller gives no handler RVA: the handlers and their tables come from `.pdata` alone. A handler is a scope-table handler when
//! some function of it reads as a table of at least one scope (under one of the two readings); then every function of it must read,
//! and one that does not is an error (a corrupt table of a Delphi or MSVC handler must not lose its landings silently). A handler that
//! no function reads as a scope table but that some function reads as a C++ FuncInfo (`__CxxFrameHandler3`) takes the catch
//! continuations of `cxx_eh` as its landings; the catches that `cxx_eh` cannot read are listed in `cxx_unresolved` and give no landing.
//! Any other handler (a `__GSHandlerCheck`, ...) is listed in `skipped_handlers` and gives no landing. A handler that a scope-table
//! reading and the C++ reading both take is an error, and so is a handler that both readings read completely with different landings,
//! since the image does not say which one it is. Every range is checked (`begin < end` inside the function, a landing inside the
//! function, a finally funclet at a .pdata function start).

use crate::cxx_eh;
use ss_pe::{Pe, RuntimeFunction};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Debug, Default, Clone)]
pub struct SehLandings {
    /// Function start VA (the primary RUNTIME_FUNCTION's BeginAddress) -> its landings (VA, ascending, distinct).
    pub by_func: BTreeMap<u64, Vec<u64>>,
    /// The handler RVAs whose tables were read (scope tables, or C++ FuncInfos).
    pub handlers: BTreeSet<u32>,
    /// The handler RVAs that no reading takes, or that the two readings take differently.
    pub skipped_handlers: BTreeSet<u32>,
    /// The C++ catches whose continuation `cxx_eh` could not read: they give no landing, and the reasons are kept here.
    pub cxx_unresolved: Vec<cxx_eh::Unresolved>,
    /// Functions with a read handler (finally-only ones included).
    pub handler_functions: usize,
    pub scopes: usize,
    pub finally_scopes: usize,
    pub bare_except_scopes: usize,
    pub typed_except_scopes: usize,
    /// `on` table entries (Delphi) and filters (MSVC): one per typed landing.
    pub typed_entries: usize,
}

impl SehLandings {
    pub fn landing_vas(&self) -> BTreeSet<u64> {
        self.by_func.values().flatten().copied().collect()
    }

    fn absorb(&mut self, o: SehLandings) {
        for (f, ls) in o.by_func {
            self.by_func.entry(f).or_default().extend(ls);
        }
        self.handler_functions += o.handler_functions;
        self.scopes += o.scopes;
        self.finally_scopes += o.finally_scopes;
        self.bare_except_scopes += o.bare_except_scopes;
        self.typed_except_scopes += o.typed_except_scopes;
        self.typed_entries += o.typed_entries;
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Reading {
    Delphi,
    Msvc,
}

const MAX_SCOPES: usize = 4096;
const MAX_ON_ENTRIES: usize = 256;

fn le32(b: &[u8], o: usize) -> u32 {
    u32::from_le_bytes([b[o], b[o + 1], b[o + 2], b[o + 3]])
}

/// The landings of every function whose UNWIND_INFO names a handler that is a scope-table handler (see the module comment).
/// An unreadable UNWIND_INFO, or handler data whose address overflows the RVA space, is an error for any handler.
pub fn landings(pe: &Pe<'_>) -> Result<SehLandings, String> {
    let rfs = pe.runtime_functions().map_err(|e| format!(".pdata: {e}"))?;
    let begins: BTreeSet<u32> = rfs.iter().map(|r| r.begin_rva).collect();
    let mut by_handler: BTreeMap<u32, Vec<(RuntimeFunction, u32)>> = BTreeMap::new();
    for rf in &rfs {
        let ui = pe
            .unwind_info(rf.unwind_rva)
            .map_err(|e| format!("unwind info {:#x}: {e}", rf.unwind_rva))?;
        let Some(h) = ui.handler_rva else { continue };
        let tail = rf
            .unwind_rva
            .checked_add(4 + 2 * ((ui.count_of_codes as u32 + 1) & !1))
            .filter(|t| t.checked_add(8).is_some())
            .ok_or_else(|| {
                format!(
                    "unwind info {:#x}: the handler data overflows the RVA space",
                    rf.unwind_rva
                )
            })?;
        by_handler.entry(h).or_default().push((*rf, tail));
    }
    let cxx = cxx_eh::catch_landings(pe)?;
    let mut out = SehLandings::default();
    for (&h, funcs) in &by_handler {
        let (delphi, delphi_recognized) = read_all(pe, funcs, Reading::Delphi, &begins);
        let (msvc, msvc_recognized) = read_all(pe, funcs, Reading::Msvc, &begins);
        let cpp = cxx.handlers.contains(&h);
        match (delphi, msvc) {
            (Ok(t), Ok(u)) if t.by_func != u.by_func => {
                return Err(format!(
                    "handler {h:#x}: its tables give different landings by the Delphi and the MSVC reading; the image does not say which one it is"
                ));
            }
            (Ok(_), _) | (_, Ok(_)) if cpp => {
                return Err(format!(
                    "handler {h:#x}: its tables are read as scope tables and its FuncInfos as C++ FuncInfos; the image does not say which one it is"
                ));
            }
            (Ok(t), _) | (_, Ok(t)) => {
                out.absorb(t);
                out.handlers.insert(h);
            }
            (Err(e), Err(m)) if delphi_recognized || msvc_recognized => {
                let e = if delphi_recognized { e } else { m };
                return Err(format!("handler {h:#x}: {e}"));
            }
            _ if cpp => {
                for (rf, _) in funcs {
                    let f = pe.rva_to_va(rf.begin_rva);
                    if let Some(ls) = cxx.by_func.get(&f) {
                        out.by_func.entry(f).or_default().extend(ls.iter().copied());
                    }
                }
                out.handlers.insert(h);
            }
            _ => {
                out.skipped_handlers.insert(h);
            }
        }
    }
    out.cxx_unresolved = cxx.unresolved;
    for v in out.by_func.values_mut() {
        v.sort_unstable();
        v.dedup();
    }
    Ok(out)
}

/// Reads the scope tables of all functions of one handler with `reading`. The result is the landings when every function reads, else
/// the first failure; the flag is whether some function reads as a table of at least one scope.
fn read_all(
    pe: &Pe<'_>,
    funcs: &[(RuntimeFunction, u32)],
    reading: Reading,
    begins: &BTreeSet<u32>,
) -> (Result<SehLandings, String>, bool) {
    let mut t = SehLandings::default();
    let mut recognized = false;
    let mut first_error = None;
    for &(rf, tail) in funcs {
        let mut one = SehLandings::default();
        match read_table(pe, rf, tail, reading, begins, &mut one) {
            Ok(()) => {
                recognized |= one.scopes > 0;
                t.absorb(one);
            }
            Err(e) => {
                first_error.get_or_insert(e);
            }
        }
    }
    (first_error.map_or(Ok(t), Err), recognized)
}

/// Reads the scope table of one function (its handler data at `tail`) with `reading` into `t`. A failure of any scope fails the table.
fn read_table(
    pe: &Pe<'_>,
    rf: RuntimeFunction,
    tail: u32,
    reading: Reading,
    begins: &BTreeSet<u32>,
    t: &mut SehLandings,
) -> Result<(), String> {
    let fva = pe.rva_to_va(rf.begin_rva);
    let at = |off: u32| {
        tail.checked_add(off)
            .ok_or_else(|| format!("scope table of {fva:#x}: the RVA {tail:#x} + {off:#x} overflows"))
    };
    let hdr = pe
        .slice_at_rva(at(4)?, 4)
        .map_err(|e| format!("scope table of {fva:#x}: {e}"))?;
    let n = le32(hdr, 0) as usize;
    if n > MAX_SCOPES {
        return Err(format!("scope table of {fva:#x}: {n} scopes"));
    }
    let body_len = n
        .checked_mul(16)
        .ok_or_else(|| format!("scope table of {fva:#x}: {n} scopes overflow the table size"))?;
    let body = pe
        .slice_at_rva(at(8)?, body_len)
        .map_err(|e| format!("scope table of {fva:#x}: {e}"))?;
    t.handler_functions += 1;
    for i in 0..n {
        let (b, e, f2, f3) = (
            le32(body, 16 * i),
            le32(body, 16 * i + 4),
            le32(body, 16 * i + 8),
            le32(body, 16 * i + 12),
        );
        if !(rf.begin_rva <= b && b < e && e <= rf.end_rva) {
            return Err(format!(
                "function {fva:#x}: scope {i} [{b:#x},{e:#x}) is not inside the function"
            ));
        }
        t.scopes += 1;
        let finally_funclet = match reading {
            Reading::Delphi if f2 == 0 => Some(f3),
            Reading::Msvc if f3 == 0 => Some(f2),
            _ => None,
        };
        if let Some(funclet) = finally_funclet {
            if !begins.contains(&funclet) {
                return Err(format!(
                    "function {fva:#x}: scope {i}: the finally funclet {funclet:#x} is not a .pdata function start"
                ));
            }
            t.finally_scopes += 1;
            continue;
        }
        match (reading, f2) {
            (Reading::Delphi, 1) => return Err(format!("function {fva:#x}: scope {i}: f2 == 1 is not a Delphi scope")),
            (Reading::Delphi, 2) | (Reading::Msvc, 1) => {
                add_landing(t, pe, rf, fva, i, f3)?;
                t.bare_except_scopes += 1;
            }
            (Reading::Msvc, 0) => t.typed_except_scopes += 1,
            (Reading::Msvc, _) => {
                if !pe.sections.iter().any(|s| s.is_executable() && s.contains_rva(f2)) {
                    return Err(format!(
                        "function {fva:#x}: scope {i}: the filter {f2:#x} is not in an executable section"
                    ));
                }
                add_landing(t, pe, rf, fva, i, f3)?;
                t.typed_except_scopes += 1;
                t.typed_entries += 1;
            }
            (Reading::Delphi, _) => {
                let on = pe
                    .slice_at_rva(f2, 4)
                    .map_err(|e| format!("function {fva:#x}: scope {i}: on table {f2:#x}: {e}"))?;
                let k = le32(on, 0) as usize;
                if k > MAX_ON_ENTRIES {
                    return Err(format!("function {fva:#x}: scope {i}: on table with {k} entries"));
                }
                let ents_rva = f2
                    .checked_add(4)
                    .ok_or_else(|| format!("function {fva:#x}: scope {i}: on table {f2:#x} overflows the RVA space"))?;
                let ents_len = k.checked_mul(8).ok_or_else(|| {
                    format!("function {fva:#x}: scope {i}: on table with {k} entries overflows its size")
                })?;
                let ents = pe
                    .slice_at_rva(ents_rva, ents_len)
                    .map_err(|e| format!("function {fva:#x}: scope {i}: on table {f2:#x}: {e}"))?;
                for j in 0..k {
                    add_landing(t, pe, rf, fva, i, le32(ents, 8 * j + 4))?;
                    t.typed_entries += 1;
                }
                t.typed_except_scopes += 1;
            }
        }
    }
    Ok(())
}

fn add_landing(
    t: &mut SehLandings,
    pe: &Pe<'_>,
    rf: RuntimeFunction,
    fva: u64,
    i: usize,
    l: u32,
) -> Result<(), String> {
    if !(rf.begin_rva < l && l < rf.end_rva) {
        return Err(format!(
            "function {fva:#x}: scope {i}: the landing {l:#x} is not inside the function"
        ));
    }
    let v = t.by_func.entry(fva).or_default();
    let lv = pe.rva_to_va(l);
    if !v.contains(&lv) {
        v.push(lv);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::landings;
    use ss_pe::Pe;

    const LFANEW: usize = 0x80;
    const OPT_SIZE: usize = 240;
    const IMAGE_BASE: u64 = 0x40_0000;
    const HANDLER: u32 = 0x1800;
    const SCN_CODE_EXEC_READ: u32 = 0x6000_0020;

    fn w16(b: &mut [u8], o: usize, v: u16) {
        b[o..o + 2].copy_from_slice(&v.to_le_bytes());
    }
    fn w32(b: &mut [u8], o: usize, v: u32) {
        b[o..o + 4].copy_from_slice(&v.to_le_bytes());
    }
    fn w64(b: &mut [u8], o: usize, v: u64) {
        b[o..o + 8].copy_from_slice(&v.to_le_bytes());
    }

    /// A PE32+ whose only section is `.pdata` at RVA `va`; `pdata` is its whole 0x1000-byte content, and the exception
    /// directory is that section. The section is executable too, so a filter RVA in it is code.
    fn pdata_pe(va: u32, pdata: &[u8]) -> Vec<u8> {
        let mut b = vec![0u8; 0x400 + 0x1000];
        w16(&mut b, 0, 0x5a4d);
        w32(&mut b, 0x3c, LFANEW as u32);
        w32(&mut b, LFANEW, 0x4550);
        let f = LFANEW + 4;
        w16(&mut b, f, 0x8664);
        w16(&mut b, f + 2, 1);
        w16(&mut b, f + 16, OPT_SIZE as u16);
        w16(&mut b, f + 18, 0x2022);
        let o = LFANEW + 24;
        w16(&mut b, o, 0x20b);
        w32(&mut b, o + 16, 0x1000);
        w64(&mut b, o + 24, IMAGE_BASE);
        w32(&mut b, o + 32, 0x1000);
        w32(&mut b, o + 36, 0x200);
        w32(&mut b, o + 56, 0x2000);
        w32(&mut b, o + 60, 0x400);
        w16(&mut b, o + 68, 3);
        w32(&mut b, o + 108, 16);
        w32(&mut b, o + 112 + 3 * 8, va);
        w32(&mut b, o + 112 + 3 * 8 + 4, 12);
        let s = o + OPT_SIZE;
        b[s..s + 6].copy_from_slice(b".pdata");
        w32(&mut b, s + 8, 0x1000);
        w32(&mut b, s + 12, va);
        w32(&mut b, s + 16, 0x1000);
        w32(&mut b, s + 20, 0x400);
        w32(&mut b, s + 36, SCN_CODE_EXEC_READ);
        b[0x400..0x1400].copy_from_slice(pdata);
        b
    }

    /// RUNTIME_FUNCTION `i` [begin, begin + 0x10) written at the start of `p`, with its UNWIND_INFO (no codes) at `unwind` (an RVA in
    /// the section starting at `va`), which names `handler` and is followed by the scope table `scopes` (its count, then the entries).
    fn put_function(p: &mut [u8], va: u32, i: usize, begin: u32, unwind: u32, handler: u32, scopes: &[[u32; 4]]) {
        let at = |rva: u32| (rva - va) as usize;
        w32(p, 12 * i, begin);
        w32(p, 12 * i + 4, begin + 0x10);
        w32(p, 12 * i + 8, unwind);
        p[at(unwind)] = 0x09;
        w32(p, at(unwind) + 4, handler);
        w32(p, at(unwind) + 8, scopes.len() as u32);
        for (k, s) in scopes.iter().enumerate() {
            for (j, v) in s.iter().enumerate() {
                w32(p, at(unwind) + 12 + 16 * k + 4 * j, *v);
            }
        }
    }

    /// One RUNTIME_FUNCTION [0x1000, 0x1010) whose UNWIND_INFO names `handler` (see `put_function`).
    fn one_function(va: u32, unwind: u32, handler: u32, scopes: &[[u32; 4]]) -> Vec<u8> {
        let mut p = vec![0u8; 0x1000];
        put_function(&mut p, va, 0, 0x1000, unwind, handler, scopes);
        p
    }

    /// Two functions that name `HANDLER`: [0x1000, 0x1010) with the bare Delphi except [0x1000, 0x1008) -> 0x1004, and
    /// [0x1020, 0x1030) whose one scope has the `on` table offset `on`.
    fn two_delphi_functions(on: u32) -> Vec<u8> {
        let va = 0x2000;
        let mut p = vec![0u8; 0x1000];
        put_function(&mut p, va, 0, 0x1000, 0x2010, HANDLER, &[[0x1000, 0x1008, 2, 0x1004]]);
        put_function(&mut p, va, 1, 0x1020, 0x2040, HANDLER, &[[0x1020, 0x1028, on, 0]]);
        let mut img = pdata_pe(va, &p);
        w32(&mut img, LFANEW + 24 + 116 + 3 * 8, 24);
        img
    }

    #[test]
    fn a_delphi_landing_is_found_from_the_pdata_alone() {
        let va = 0x2000;
        let img = pdata_pe(va, &one_function(va, 0x2010, HANDLER, &[[0x1000, 0x1008, 2, 0x1004]]));
        let pe = Pe::parse(&img).unwrap();
        let l = landings(&pe).unwrap();
        assert_eq!(l.by_func[&(IMAGE_BASE + 0x1000)], vec![IMAGE_BASE + 0x1004]);
        assert_eq!(l.handlers.iter().copied().collect::<Vec<_>>(), vec![HANDLER]);
        assert!(l.skipped_handlers.is_empty());
    }

    #[test]
    fn an_msvc_execute_handler_landing_is_found_from_the_pdata_alone() {
        let va = 0x2000;
        let img = pdata_pe(va, &one_function(va, 0x2010, HANDLER, &[[0x1000, 0x1008, 1, 0x1004]]));
        let pe = Pe::parse(&img).unwrap();
        let l = landings(&pe).unwrap();
        assert_eq!(l.by_func[&(IMAGE_BASE + 0x1000)], vec![IMAGE_BASE + 0x1004]);
        assert_eq!(l.handlers.iter().copied().collect::<Vec<_>>(), vec![HANDLER]);
        assert_eq!(l.bare_except_scopes, 1);
    }

    #[test]
    fn an_msvc_filter_landing_is_found_when_the_filter_is_code() {
        let va = 0x2000;
        let mut p = one_function(va, 0x2010, HANDLER, &[[0x1000, 0x1008, 0x2400, 0x1004]]);
        // the filter at 0x2400 starts with code bytes (sub rsp, 28h), which the Delphi reading cannot take as a count
        p[0x400..0x404].copy_from_slice(&[0x48, 0x83, 0xec, 0x28]);
        let img = pdata_pe(va, &p);
        let pe = Pe::parse(&img).unwrap();
        let l = landings(&pe).unwrap();
        assert_eq!(l.by_func[&(IMAGE_BASE + 0x1000)], vec![IMAGE_BASE + 0x1004]);
        assert_eq!(l.typed_except_scopes, 1);
        assert!(l.skipped_handlers.is_empty());
    }

    /// A RUNTIME_FUNCTION [begin, begin + 0x10) without a handler (a finally funclet): its UNWIND_INFO (no codes) at `unwind`.
    fn put_plain_function(p: &mut [u8], va: u32, i: usize, begin: u32, unwind: u32) {
        w32(p, 12 * i, begin);
        w32(p, 12 * i + 4, begin + 0x10);
        w32(p, 12 * i + 8, unwind);
        p[(unwind - va) as usize] = 0x01;
    }

    /// MSVC `__try {} __finally {}` and `__try {} __except (1) {}` under one `__C_specific_handler`: the finally function
    /// [0x1000, 0x1010) has the funclet [0x1020, 0x1030) in f2 (f3 == 0), and the except function [0x1030, 0x1040) has the landing 0x1034.
    #[test]
    fn an_msvc_finally_and_an_except_under_one_handler_are_both_read() {
        let va = 0x2000;
        let mut p = vec![0u8; 0x1000];
        put_function(&mut p, va, 0, 0x1000, 0x2040, HANDLER, &[[0x1000, 0x1008, 0x1020, 0]]);
        put_plain_function(&mut p, va, 1, 0x1020, 0x2080);
        put_function(&mut p, va, 2, 0x1030, 0x20c0, HANDLER, &[[0x1030, 0x1038, 1, 0x1034]]);
        let mut img = pdata_pe(va, &p);
        w32(&mut img, LFANEW + 24 + 116 + 3 * 8, 36);
        let pe = Pe::parse(&img).unwrap();
        let l = landings(&pe).unwrap();
        assert_eq!(l.by_func.len(), 1);
        assert_eq!(l.by_func[&(IMAGE_BASE + 0x1030)], vec![IMAGE_BASE + 0x1034]);
        assert_eq!(l.handlers.iter().copied().collect::<Vec<_>>(), vec![HANDLER]);
        assert!(l.skipped_handlers.is_empty());
        assert_eq!((l.finally_scopes, l.bare_except_scopes), (1, 1));
    }

    /// An MSVC `__except` whose filter is EXCEPTION_CONTINUE_SEARCH (f2 == 0 with f3 != 0) never catches: it has no landing.
    #[test]
    fn an_msvc_continue_search_scope_has_no_landing() {
        let va = 0x2000;
        let img = pdata_pe(va, &one_function(va, 0x2010, HANDLER, &[[0x1000, 0x1008, 0, 0x1004]]));
        let pe = Pe::parse(&img).unwrap();
        let l = landings(&pe).unwrap();
        assert!(l.by_func.is_empty());
        assert_eq!(l.handlers.iter().copied().collect::<Vec<_>>(), vec![HANDLER]);
        assert!(l.skipped_handlers.is_empty());
        assert_eq!(l.typed_except_scopes, 1);
    }

    #[test]
    fn a_table_that_no_reading_takes_is_skipped_not_an_error() {
        let va = 0x2000;
        let mut p = one_function(va, 0x2010, HANDLER, &[[0x1000, 0x1008, 2, 0x1004]]);
        // the magic is far more than the scope count of either reading; as a FuncInfo RVA it is outside the image, so cxx_eh reads nothing
        w32(&mut p, (0x2010 - va) as usize + 8, 0x1993_0522);
        let img = pdata_pe(va, &p);
        let pe = Pe::parse(&img).unwrap();
        let l = landings(&pe).unwrap();
        assert!(l.by_func.is_empty());
        assert!(l.skipped_handlers.contains(&HANDLER));
        assert!(l.handlers.is_empty());
    }

    #[test]
    fn an_on_table_offset_past_the_32_bit_space_is_an_error_once_the_handler_is_recognized() {
        let img = two_delphi_functions(0xffff_ffff);
        let pe = Pe::parse(&img).unwrap();
        assert!(landings(&pe).is_err());
    }

    /// A lone scope of the same shape is not an error: no function reads as a scope table, so the handler is not recognized, and its
    /// data is indistinguishable from a C++ FuncInfo (`a_table_that_no_reading_takes_is_skipped_not_an_error`), which the image may contain.
    #[test]
    fn a_lone_on_table_offset_past_the_32_bit_space_is_skipped_not_a_panic() {
        let va = 0x2000;
        let img = pdata_pe(
            va,
            &one_function(va, 0x2010, HANDLER, &[[0x1000, 0x1008, 0xffff_ffff, 0]]),
        );
        let pe = Pe::parse(&img).unwrap();
        let l = landings(&pe).unwrap();
        assert!(l.by_func.is_empty());
        assert!(l.skipped_handlers.contains(&HANDLER));
    }

    #[test]
    fn a_scope_table_past_the_32_bit_space_is_an_error_not_a_panic() {
        let va = 0xffff_f000;
        let mut p = vec![0u8; 0x1000];
        w32(&mut p, 0, 0x1000);
        w32(&mut p, 4, 0x1010);
        w32(&mut p, 8, 0xffff_fff8);
        p[0xff8] = 0x09;
        w32(&mut p, 0xffc, HANDLER);
        let img = pdata_pe(va, &p);
        let pe = Pe::parse(&img).unwrap();
        assert!(landings(&pe).is_err());
    }

    /// A chained piece (a noncontiguous part of a function: UNW_FLAG_CHAININFO, no handler, the parent RUNTIME_FUNCTION in its UNWIND_INFO) is one more
    /// entry of the directory. It is not a handler function, and the landing of the primary is still listed for the primary's range.
    fn with_chained_piece(flags: u8) -> Vec<u8> {
        let va = 0x2000;
        let mut p = one_function(va, 0x2100, HANDLER, &[[0x1000, 0x1008, 2, 0x1004]]);
        let at = |rva: u32| (rva - va) as usize;
        // the second RUNTIME_FUNCTION [0x1020, 0x1030) with its UNWIND_INFO at 0x2040: no codes, the parent [0x1000, 0x1010) with its UNWIND_INFO at 0x2100
        w32(&mut p, 12, 0x1020);
        w32(&mut p, 16, 0x1030);
        w32(&mut p, 20, 0x2040);
        p[at(0x2040)] = 1 | (flags << 3);
        w32(&mut p, at(0x2040) + 4, 0x1000);
        w32(&mut p, at(0x2040) + 8, 0x1010);
        w32(&mut p, at(0x2040) + 12, 0x2100);
        let mut img = pdata_pe(va, &p);
        w32(&mut img, LFANEW + 24 + 116 + 3 * 8, 24);
        img
    }

    #[test]
    fn a_chained_piece_is_not_a_handler_function_and_the_primary_keeps_its_landing() {
        let img = with_chained_piece(4);
        let pe = Pe::parse(&img).unwrap();
        assert_eq!(pe.runtime_functions().unwrap().len(), 2);
        let l = landings(&pe).unwrap();
        assert_eq!(l.handler_functions, 1);
        assert_eq!(l.by_func.len(), 1);
        assert_eq!(l.by_func[&(IMAGE_BASE + 0x1000)], vec![IMAGE_BASE + 0x1004]);
    }

    #[test]
    fn a_chained_piece_with_a_handler_flag_is_an_error() {
        let img = with_chained_piece(4 | 1);
        let pe = Pe::parse(&img).unwrap();
        assert!(landings(&pe).is_err());
    }
}
