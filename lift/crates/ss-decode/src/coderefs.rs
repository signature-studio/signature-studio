//! Code references from `lea` (Issue #2409): the addresses in `.text` that a `lea reg,[rip+disp32]` names and that are not a `.pdata` function start.
//!
//! `lea` carries no base relocation, so neither `relocseeds` (DIR64 values) nor `dataflow` (constants of a block, file contents of a table)
//! sees the address it names. This module lists those addresses with a class and the byte before each one, so that the owner of a stopped
//! indirect call can tell what kind of entry the address is. It takes no decision: a candidate is not a seed, and nothing here feeds `lift`.
//!
//! The scan is a linear sweep of each executable range from its first byte, so a `lea` inside data in code is listed too. One row is one
//! `lea` (`site_va`) and one address (`target_va`). Classes, checked in this order (a target is never a function start here):
//! - `interior`: the target lies in a `.pdata` range (`begin` inclusive, `end` exclusive, every RUNTIME_FUNCTION entry, chained parts
//!   included) and is not a function start.
//! - `start`: the target lies in no `.pdata` range and the byte at `target - 1` is `C3` (ret), `CC` (int3) or `00`.
//! - `other`: neither.

use crate::{CodeRange, Text};
use iced_x86::{Decoder, DecoderOptions, Mnemonic};
use ss_pe::Pe;
use std::collections::BTreeSet;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Class {
    Start,
    Interior,
    Other,
}

impl Class {
    pub fn name(self) -> &'static str {
        match self {
            Class::Start => "start",
            Class::Interior => "interior",
            Class::Other => "other",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CodeRef {
    /// The address that the `lea` names.
    pub target_va: u64,
    /// VA of the `lea`.
    pub site_va: u64,
    pub class: Class,
    /// The byte at `target_va - 1` when that byte is in code, else `None`.
    pub byte_before: Option<u8>,
}

/// The `.pdata` function ranges as disjoint ascending intervals (overlapping and adjacent ranges are merged), so that `contains` is a
/// binary search.
pub struct FunctionRanges(Vec<(u64, u64)>);

impl FunctionRanges {
    /// `ranges` are `[begin, end)` pairs in any order; an empty one is dropped.
    pub fn new(ranges: &[(u64, u64)]) -> Self {
        let mut v: Vec<(u64, u64)> = ranges.iter().copied().filter(|&(b, e)| b < e).collect();
        v.sort_unstable();
        let mut out: Vec<(u64, u64)> = Vec::new();
        for (b, e) in v {
            match out.last_mut() {
                Some(last) if b <= last.1 => last.1 = last.1.max(e),
                _ => out.push((b, e)),
            }
        }
        FunctionRanges(out)
    }

    pub fn contains(&self, va: u64) -> bool {
        let i = self.0.partition_point(|&(b, _)| b <= va);
        i > 0 && va < self.0[i - 1].1
    }
}

/// Every `lea reg,[rip+disp]` of `ranges`, as (VA of the `lea`, address it names). Each range is decoded linearly from its first byte.
pub fn lea_targets(ranges: &[CodeRange<'_>]) -> Vec<(u64, u64)> {
    let mut out = Vec::new();
    for r in ranges {
        for i in Decoder::with_ip(64, r.bytes, r.va, DecoderOptions::NONE) {
            if i.mnemonic() == Mnemonic::Lea && i.is_ip_rel_memory_operand() {
                out.push((i.ip(), i.ip_rel_memory_address()));
            }
        }
    }
    out
}

/// The byte at `va - 1`, when that byte lies in one of `ranges`.
pub fn byte_before(ranges: &[CodeRange<'_>], va: u64) -> Option<u8> {
    let prev = va.checked_sub(1)?;
    let r = ranges.iter().find(|r| r.contains(prev))?;
    Some(r.bytes[(prev - r.va) as usize])
}

/// The class of `target` (see the module comment). `before` is `byte_before` of the target.
pub fn classify(target: u64, before: Option<u8>, functions: &FunctionRanges) -> Class {
    if functions.contains(target) {
        Class::Interior
    } else if matches!(before, Some(0xC3 | 0xCC | 0x00)) {
        Class::Start
    } else {
        Class::Other
    }
}

/// The `lea` targets of `ranges` that lie in `ranges` and are not in `starts` (the `.pdata` function starts), with their class,
/// sorted by target VA and then by site VA. `pdata` are the `.pdata` ranges (`[begin, end)`).
pub fn code_refs(ranges: &[CodeRange<'_>], pdata: &[(u64, u64)], starts: &[u64]) -> Vec<CodeRef> {
    let functions = FunctionRanges::new(pdata);
    let starts: BTreeSet<u64> = starts.iter().copied().collect();
    let mut out: Vec<CodeRef> = lea_targets(ranges)
        .into_iter()
        .filter(|&(_, t)| ranges.iter().any(|r| r.contains(t)) && !starts.contains(&t))
        .map(|(site_va, target_va)| {
            let before = byte_before(ranges, target_va);
            CodeRef {
                target_va,
                site_va,
                class: classify(target_va, before, &functions),
                byte_before: before,
            }
        })
        .collect();
    out.sort_by_key(|r| (r.target_va, r.site_va));
    out
}

/// `code_refs` for the image `pe`: `.text` is every executable section (`Text::from_pe`), the `.pdata` ranges are every RUNTIME_FUNCTION
/// entry (`begin` to `end`), and the starts are `Pe::function_start_vas`.
pub fn analyze(pe: &Pe<'_>) -> Result<Vec<CodeRef>, String> {
    let text = Text::from_pe(pe)?;
    let pdata: Vec<(u64, u64)> = pe
        .runtime_functions()
        .map_err(|e| format!("pdata: {e}"))?
        .iter()
        .map(|f| (pe.rva_to_va(f.begin_rva), pe.rva_to_va(f.end_rva)))
        .collect();
    let starts = pe.function_start_vas().map_err(|e| format!("pdata: {e}"))?;
    Ok(code_refs(text.ranges(), &pdata, &starts))
}

#[cfg(test)]
mod tests {
    use super::*;

    const BASE: u64 = 0x1000;

    /// `lea rax,[rip+disp]` (`op` 8D) or `mov rax,[rip+disp]` (`op` 8B) at `site`, naming `target`.
    fn rip_op(op: u8, site: u64, target: u64) -> Vec<u8> {
        let disp = (target as i64 - (site as i64 + 7)) as i32;
        let mut v = vec![0x48, op, 0x05];
        v.extend_from_slice(&disp.to_le_bytes());
        v
    }

    /// `len` bytes of int3 from `BASE`, with `parts` (VA, bytes) written over them.
    fn image(len: usize, parts: &[(u64, Vec<u8>)]) -> Vec<u8> {
        let mut buf = vec![0xCC; len];
        for (va, b) in parts {
            let off = (va - BASE) as usize;
            buf[off..off + b.len()].copy_from_slice(b);
        }
        buf
    }

    fn refs_of(parts: &[(u64, Vec<u8>)], pdata: &[(u64, u64)], starts: &[u64]) -> Vec<CodeRef> {
        let bytes = image(0x100, parts);
        code_refs(
            &[CodeRange {
                va: BASE,
                bytes: &bytes,
            }],
            pdata,
            starts,
        )
    }

    #[test]
    fn lea_into_text_is_a_candidate() {
        let refs = refs_of(&[(0x1000, rip_op(0x8D, 0x1000, 0x1040))], &[], &[]);
        assert_eq!(refs.len(), 1);
        assert_eq!((refs[0].target_va, refs[0].site_va), (0x1040, 0x1000));
    }

    #[test]
    fn byte_before_ret_int3_or_zero_is_start() {
        for before in [0xC3, 0xCC, 0x00] {
            let refs = refs_of(
                &[(0x1000, rip_op(0x8D, 0x1000, 0x1040)), (0x103F, vec![before])],
                &[],
                &[],
            );
            assert_eq!(refs[0].class, Class::Start, "byte {before:#x}");
            assert_eq!(refs[0].byte_before, Some(before));
        }
    }

    #[test]
    fn inside_pdata_range_is_interior_whatever_the_byte_before() {
        let refs = refs_of(
            &[(0x1000, rip_op(0x8D, 0x1000, 0x1080)), (0x107F, vec![0xC3])],
            &[(0x1060, 0x10A0)],
            &[],
        );
        assert_eq!(refs[0].class, Class::Interior);
        assert_eq!(refs[0].byte_before, Some(0xC3));
    }

    #[test]
    fn address_outside_text_is_absent() {
        let refs = refs_of(
            &[
                (0x1000, rip_op(0x8D, 0x1000, 0x1200)),
                (0x1007, rip_op(0x8D, 0x1007, 0x0FF0)),
            ],
            &[],
            &[],
        );
        assert!(refs.is_empty());
    }

    #[test]
    fn function_start_and_non_lea_are_absent() {
        let refs = refs_of(
            &[
                (0x1000, rip_op(0x8D, 0x1000, 0x1020)),
                (0x1007, rip_op(0x8B, 0x1007, 0x1040)),
            ],
            &[],
            &[0x1020],
        );
        assert!(refs.is_empty());
    }

    #[test]
    fn other_when_not_in_pdata_and_not_after_a_terminator() {
        let refs = refs_of(
            &[(0x1000, rip_op(0x8D, 0x1000, 0x1040)), (0x103F, vec![0x90])],
            &[],
            &[],
        );
        assert_eq!(refs[0].class, Class::Other);
        assert_eq!(refs[0].byte_before, Some(0x90));
    }

    #[test]
    fn target_at_the_first_byte_of_text_has_no_byte_before() {
        let refs = refs_of(&[(0x1007, rip_op(0x8D, 0x1007, 0x1000))], &[], &[]);
        assert_eq!(refs[0].class, Class::Other);
        assert_eq!(refs[0].byte_before, None);
    }

    #[test]
    fn function_ranges_merge_and_bound_each_range() {
        let f = FunctionRanges::new(&[(0x40, 0x40), (0x18, 0x30), (0x10, 0x20)]);
        assert!(f.contains(0x10) && f.contains(0x2F));
        assert!(!f.contains(0x0F) && !f.contains(0x30) && !f.contains(0x40));
    }
}
