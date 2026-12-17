//! The except landings of the Delphi exception handler (decision 0132, `docs/investigations/seh-model.md`).
//!
//! FLEngine_x64.dll (and QFC, ILTools) have ONE language-specific handler (RVA 0x4112c0 in FLEngine; 0x40e590 and 0x40cc60 in QFC and
//! ILTools, the same 452 instructions) for every function with an unwind handler. The handler's data, which follows the handler RVA in
//! the UNWIND_INFO, is a scope table (the shape the handler reads; reading of its code, not a Microsoft format):
//! ```text
//! u32 count;  count x { u32 begin, end, f2, f3 }            (RVAs; begin <= pc < end)
//!   f2 == 0   try..finally : f3 = the RVA of the finally funclet (a .pdata function)
//!   f2 == 2   try..except (any exception) : f3 = the RVA of the landing, inside the function
//!   f2 >  2   try..except on ... : f2 = the RVA of  u32 count; count x { u32 type-cell RVA, u32 landing RVA }
//! ```
//! This module lists the landings (f2 == 2 and the `on` tables) of the functions whose UNWIND_INFO names a given handler RVA. The caller
//! gives the handler RVAs to `delphi_landings`, or leaves the choice to `delphi_handler` (Issue #1726). Every range is checked
//! (`begin < end` inside the function, a landing inside the function and inside its scope's function); one that fails is an error, not a guess.

use ss_pe::Pe;
use std::collections::{BTreeMap, BTreeSet};

#[derive(Debug, Default, Clone)]
pub struct SehLandings {
    /// Function start VA (the primary RUNTIME_FUNCTION's BeginAddress) -> its landings (VA, ascending, distinct).
    pub by_func: BTreeMap<u64, Vec<u64>>,
    /// Functions with the handler (finally-only ones included).
    pub handler_functions: usize,
    pub scopes: usize,
    pub finally_scopes: usize,
    pub bare_except_scopes: usize,
    pub typed_except_scopes: usize,
    /// `on` table entries.
    pub typed_entries: usize,
}

impl SehLandings {
    pub fn landing_vas(&self) -> BTreeSet<u64> {
        self.by_func.values().flatten().copied().collect()
    }
}

fn le32(b: &[u8], o: usize) -> u32 {
    u32::from_le_bytes([b[o], b[o + 1], b[o + 2], b[o + 3]])
}

/// The landings of every function whose UNWIND_INFO has UNW_FLAG_EHANDLER or UNW_FLAG_UHANDLER and the handler RVA in `handlers`.
/// An empty `handlers` gives an empty result. A function with such a handler that is a chained piece, a scope that is not inside the
/// function, or a landing outside it is an error.
pub fn delphi_landings(pe: &Pe<'_>, handlers: &[u32]) -> Result<SehLandings, String> {
    let mut out = SehLandings::default();
    if handlers.is_empty() {
        return Ok(out);
    }
    let rfs = pe.runtime_functions().map_err(|e| format!(".pdata: {e}"))?;
    let begins: BTreeSet<u32> = rfs.iter().map(|r| r.begin_rva).collect();
    for rf in rfs {
        let ui = pe
            .unwind_info(rf.unwind_rva)
            .map_err(|e| format!("unwind info {:#x}: {e}", rf.unwind_rva))?;
        match ui.handler_rva {
            Some(h) if handlers.contains(&h) => {}
            _ => continue,
        }
        let tail = rf
            .unwind_rva
            .checked_add(4 + 2 * ((ui.count_of_codes as u32 + 1) & !1))
            .ok_or_else(|| format!("unwind info {:#x}: the handler RVA overflows", rf.unwind_rva))?;
        let fva = pe.rva_to_va(rf.begin_rva);
        let at = |off: u32| {
            tail.checked_add(off)
                .ok_or_else(|| format!("scope table of {fva:#x}: the RVA {tail:#x} + {off:#x} overflows"))
        };
        let hdr = pe
            .slice_at_rva(at(4)?, 4)
            .map_err(|e| format!("scope table of {fva:#x}: {e}"))?;
        let n = le32(hdr, 0) as usize;
        if n > 4096 {
            return Err(format!("scope table of {fva:#x}: {n} scopes"));
        }
        let body_len = n
            .checked_mul(16)
            .ok_or_else(|| format!("scope table of {fva:#x}: {n} scopes overflow the table size"))?;
        let body = pe
            .slice_at_rva(at(8)?, body_len)
            .map_err(|e| format!("scope table of {fva:#x}: {e}"))?;
        out.handler_functions += 1;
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
            out.scopes += 1;
            let land = |l: u32, out: &mut SehLandings| -> Result<(), String> {
                if !(rf.begin_rva < l && l < rf.end_rva) {
                    return Err(format!(
                        "function {fva:#x}: scope {i}: the landing {l:#x} is not inside the function"
                    ));
                }
                let v = out.by_func.entry(fva).or_default();
                let lv = pe.rva_to_va(l);
                if !v.contains(&lv) {
                    v.push(lv);
                }
                Ok(())
            };
            match f2 {
                0 => {
                    if !begins.contains(&f3) {
                        return Err(format!(
                            "function {fva:#x}: scope {i}: the finally funclet {f3:#x} is not a .pdata function start"
                        ));
                    }
                    out.finally_scopes += 1;
                }
                1 => {
                    return Err(format!(
                        "function {fva:#x}: scope {i}: f2 == 1 is not a shape of the reading"
                    ))
                }
                2 => {
                    land(f3, &mut out)?;
                    out.bare_except_scopes += 1;
                }
                _ => {
                    let t = pe
                        .slice_at_rva(f2, 4)
                        .map_err(|e| format!("function {fva:#x}: scope {i}: on table {f2:#x}: {e}"))?;
                    let k = le32(t, 0) as usize;
                    if k > 256 {
                        return Err(format!("function {fva:#x}: scope {i}: on table with {k} entries"));
                    }
                    let ents_rva = f2.checked_add(4).ok_or_else(|| {
                        format!("function {fva:#x}: scope {i}: on table {f2:#x} overflows the RVA space")
                    })?;
                    let ents_len = k.checked_mul(8).ok_or_else(|| {
                        format!("function {fva:#x}: scope {i}: on table with {k} entries overflows its size")
                    })?;
                    let ents = pe
                        .slice_at_rva(ents_rva, ents_len)
                        .map_err(|e| format!("function {fva:#x}: scope {i}: on table {f2:#x}: {e}"))?;
                    for j in 0..k {
                        land(le32(ents, 8 * j + 4), &mut out)?;
                        out.typed_entries += 1;
                    }
                    out.typed_except_scopes += 1;
                }
            }
        }
    }
    for v in out.by_func.values_mut() {
        v.sort_unstable();
    }
    Ok(out)
}

/// What `delphi_handler` finds in the `.pdata` of a DLL (Issue #1726).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DelphiHandler {
    /// No UNWIND_INFO names a handler.
    NoHandler,
    /// The one handler that the UNWIND_INFOs name. It is taken as it is: `delphi_landings` checks its table when the lift reads it.
    Only(u32),
    /// Of two or more handlers, the one that reads as a Delphi scope table.
    Reader(u32),
    /// Of two or more handlers, none reads as a Delphi scope table: the DLL has no Delphi handler as far as the reading goes.
    NoReader,
}

/// The Delphi handler of a DLL (Issue #1726), from the distinct handler RVAs that its UNWIND_INFOs name. One handler is taken as it is
/// (`Only`). Of two or more, a handler reads when `delphi_landings` returns `Ok` for it: exactly one reader is taken (`Reader`), none
/// reading is `NoReader` (the caller decides), and two or more readers stop as `Err` with the RVAs and the readers: nothing is guessed.
pub fn delphi_handler(pe: &Pe<'_>) -> Result<DelphiHandler, String> {
    let handlers = pe.exception_handler_rvas().map_err(|e| format!(".pdata: {e}"))?;
    match handlers.as_slice() {
        [] => Ok(DelphiHandler::NoHandler),
        [one] => Ok(DelphiHandler::Only(*one)),
        _ => {
            let readers: Vec<u32> = handlers
                .iter()
                .copied()
                .filter(|h| delphi_landings(pe, &[*h]).is_ok())
                .collect();
            match readers.as_slice() {
                [] => Ok(DelphiHandler::NoReader),
                [one] => Ok(DelphiHandler::Reader(*one)),
                _ => Err(format!(
                    "{} of the {} handler RVAs read as a Delphi scope table, and exactly one is wanted (handlers: {}; read: {}); nothing is guessed",
                    readers.len(),
                    handlers.len(),
                    rva_list(&handlers),
                    rva_list(&readers)
                )),
            }
        }
    }
}

fn rva_list(rvas: &[u32]) -> String {
    rvas.iter().map(|h| format!("{h:#x}")).collect::<Vec<_>>().join(", ")
}

#[cfg(test)]
mod tests {
    use super::delphi_landings;
    use ss_pe::Pe;

    const LFANEW: usize = 0x80;
    const OPT_SIZE: usize = 240;
    const IMAGE_BASE: u64 = 0x40_0000;
    const HANDLER: u32 = 0x1800;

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
    /// directory is that section.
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
        w32(&mut b, s + 36, 0x4000_0040);
        b[0x400..0x1400].copy_from_slice(pdata);
        b
    }

    /// One RUNTIME_FUNCTION [0x1000, 0x1010) whose UNWIND_INFO (no codes) names `HANDLER`, at `unwind` (an RVA in the section
    /// starting at `va`), followed by a scope table of one scope `scope`.
    fn one_scope(va: u32, unwind: u32, scope: [u32; 4]) -> Vec<u8> {
        let mut p = vec![0u8; 0x1000];
        let at = |rva: u32| (rva - va) as usize;
        w32(&mut p, 0, 0x1000);
        w32(&mut p, 4, 0x1010);
        w32(&mut p, 8, unwind);
        p[at(unwind)] = 0x09;
        w32(&mut p, at(unwind) + 4, HANDLER);
        w32(&mut p, at(unwind) + 8, 1);
        for (i, v) in scope.iter().enumerate() {
            w32(&mut p, at(unwind) + 12 + 4 * i, *v);
        }
        p
    }

    #[test]
    fn a_landing_inside_the_function_is_listed() {
        let va = 0x2000;
        let img = pdata_pe(va, &one_scope(va, 0x2010, [0x1000, 0x1008, 2, 0x1004]));
        let pe = Pe::parse(&img).unwrap();
        let l = delphi_landings(&pe, &[HANDLER]).unwrap();
        assert_eq!(l.by_func[&(IMAGE_BASE + 0x1000)], vec![IMAGE_BASE + 0x1004]);
    }

    #[test]
    fn an_on_table_offset_past_the_32_bit_space_is_an_error() {
        let va = 0x2000;
        let img = pdata_pe(va, &one_scope(va, 0x2010, [0x1000, 0x1008, 0xffff_ffff, 0]));
        let pe = Pe::parse(&img).unwrap();
        assert!(delphi_landings(&pe, &[HANDLER]).is_err());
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
        assert!(delphi_landings(&pe, &[HANDLER]).is_err());
    }
}
