//! Switch tables without an annotation (issue #3455, the check before the annotated tables of decision 0036 are removed in #3346).
//! Every synthetic image is analysed with `analyze_with_specs(&pe, &[], &[])`: no jump is named, no seed is passed, and the entry
//! point is the one function. A jump is resolved only by the generic paths of `jumptab.rs`:
//!
//! - Abs64 (`recognize_inline`, `inline_guard`): `lea B,[rip+k]; jmp [B+I*8+d]` behind a signed guard (`test`/`cmp`/`sub` with
//!   `jle`/`jg`) that bounds the index I; the table is the run of slots of that range.
//! - Rel32 (`recognize_msvc`, the table-relative `movsxd rT,[B+I*4]` of decision 0430): `cmp ecx,N; ja; lea B,[rip+T];
//!   movsxd rcx,[B+rcx*4]; add rcx,B; jmp rcx`, whose entries are signed offsets from the table start.
//! - Rel8 (`resolve_rel8`): 1-byte offsets from a base. With a `cmp idx,N; ja` guard the N+1 entries after it are the table. The
//!   guard is optional: without one, the run of strictly descending offsets that ends in 0x00 is the table, and any other run is not.
//!
//! Negative: a flag-writing or index-writing instruction between the guards of an Abs64 chain cuts the chain (`guard_gap_ok`), in the
//! plain form (between `jle` and `cmp`) and in the `sub` form (between `jg` and `sub`).
//! The unguarded run starts at slot 0, which is not a relocated pointer here, so nothing is resolved.
//!
//! Layout (ImageBase `IB`): .text RVA 0x1000 (the function), .rdata 0x2000 (the Rel32 and Rel8 tables), .xdata 0x3000, .pdata
//! 0x4000 (one RUNTIME_FUNCTION for the function), .reloc 0x5000 (DIR64 for the Abs64 slots).

use ss_decode::{analyze_with_specs, Analysis, Origin, Select};
use ss_pe::Pe;

const IB: u64 = 0x1_4000_0000;
const LFANEW: usize = 0x80;
const OPT_SIZE: usize = 240;
const SEC_TABLE: usize = LFANEW + 24 + OPT_SIZE;
const FILE_LEN: usize = 0xd00;

fn w16(b: &mut [u8], o: usize, v: u16) {
    b[o..o + 2].copy_from_slice(&v.to_le_bytes());
}
fn w32(b: &mut [u8], o: usize, v: u32) {
    b[o..o + 4].copy_from_slice(&v.to_le_bytes());
}
fn w64(b: &mut [u8], o: usize, v: u64) {
    b[o..o + 8].copy_from_slice(&v.to_le_bytes());
}

/// `rel32` displacement of an instruction whose next byte is `next`, to `target` (both VAs).
fn rel32(next: u64, target: u64) -> [u8; 4] {
    ((target as i64 - next as i64) as i32).to_le_bytes()
}

/// `rel8` displacement of an instruction whose next byte is `next`, to `target` (both VAs).
fn rel8(next: u64, target: u64) -> u8 {
    let d = target as i64 - next as i64;
    assert!((-128..128).contains(&d), "rel8 out of range");
    d as i8 as u8
}

/// The VA of the next byte of `c`, which is the code at RVA 0x1000.
fn next_va(c: &[u8]) -> u64 {
    IB + 0x1000 + c.len() as u64
}

fn pad_to(c: &mut Vec<u8>, va: u64) {
    while next_va(c) < va {
        c.push(0xcc);
    }
}

/// The relocated slots `table + 8k` for `k` in `ks` (their RVAs, for the `.reloc` directory).
fn slots(table: u64, ks: std::ops::RangeInclusive<u64>) -> Vec<u32> {
    ks.map(|k| (table + 8 * k - IB) as u32).collect()
}

/// Builds the PE: `text` at RVA 0x1000, `rdata` at 0x2000, DIR64 slots `relocs` (RVAs in .text), and one RUNTIME_FUNCTION
/// `[0x1000, func_end)`. The entry point is 0x1000.
fn build(text: &[u8], rdata: &[u8], relocs: &[u32], func_end: u32) -> Vec<u8> {
    let mut b = vec![0u8; FILE_LEN];
    w16(&mut b, 0, 0x5a4d);
    w32(&mut b, 0x3c, LFANEW as u32);
    w32(&mut b, LFANEW, 0x4550);
    let f = LFANEW + 4;
    w16(&mut b, f, 0x8664);
    w16(&mut b, f + 2, 5);
    w16(&mut b, f + 16, OPT_SIZE as u16);
    w16(&mut b, f + 18, 0x2022);
    let o = LFANEW + 24;
    w16(&mut b, o, 0x20b);
    w32(&mut b, o + 16, 0x1000);
    w64(&mut b, o + 24, IB);
    w32(&mut b, o + 32, 0x1000);
    w32(&mut b, o + 36, 0x200);
    w32(&mut b, o + 56, 0x6000);
    w32(&mut b, o + 60, 0x400);
    w16(&mut b, o + 68, 3);
    w32(&mut b, o + 108, 16);
    // one block for the page 0x1000; an odd number of entries gets an ABSOLUTE entry, which is zero
    let entries = relocs.len() + relocs.len() % 2;
    let reloc_size = 8 + 2 * entries as u32;
    w32(&mut b, o + 112 + 8 * 3, 0x4000);
    w32(&mut b, o + 116 + 8 * 3, 12);
    w32(&mut b, o + 112 + 8 * 5, 0x5000);
    w32(&mut b, o + 116 + 8 * 5, reloc_size);
    let sec = |b: &mut Vec<u8>, i: usize, name: &[u8], rva: u32, size: u32, raw: u32, flags: u32| {
        let s = SEC_TABLE + 40 * i;
        b[s..s + name.len()].copy_from_slice(name);
        w32(b, s + 8, size);
        w32(b, s + 12, rva);
        w32(b, s + 16, size);
        w32(b, s + 20, raw);
        w32(b, s + 36, flags);
    };
    sec(&mut b, 0, b".text", 0x1000, 0x400, 0x400, 0x6000_0020);
    sec(&mut b, 1, b".rdata", 0x2000, 0x200, 0x800, 0x4000_0040);
    sec(&mut b, 2, b".xdata", 0x3000, 0x100, 0xa00, 0x4000_0040);
    sec(&mut b, 3, b".pdata", 0x4000, 0x100, 0xb00, 0x4000_0040);
    sec(&mut b, 4, b".reloc", 0x5000, 0x100, 0xc00, 0x4200_0040);
    b[0x400..0x400 + text.len()].copy_from_slice(text);
    b[0x800..0x800 + rdata.len()].copy_from_slice(rdata);
    // UNWIND_INFO at 0x3000: version 1, no prolog codes
    b[0xa00] = 1;
    // RUNTIME_FUNCTION [0x1000, func_end) with UNWIND_INFO at 0x3000
    w32(&mut b, 0xb00, 0x1000);
    w32(&mut b, 0xb04, func_end);
    w32(&mut b, 0xb08, 0x3000);
    w32(&mut b, 0xc00, 0x1000);
    w32(&mut b, 0xc04, reloc_size);
    for (k, r) in relocs.iter().enumerate() {
        w16(&mut b, 0xc08 + 2 * k, 0xa000 | (r - 0x1000) as u16);
    }
    b
}

fn analyze(img: &[u8]) -> Analysis {
    let pe = Pe::parse(img).unwrap();
    analyze_with_specs(&pe, &[], &[]).unwrap()
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Gap {
    None,
    /// `and ecx,1`: writes the flags, not the index
    Flags,
    /// `mov rdx,rcx`: writes the index, not the flags
    Index,
}

/// Where the gap of an Abs64 chain goes: `Head` between `jle` and the first compare, `SubChain` between the `jg` and the `sub` of the
/// `sub` form.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Site {
    Head,
    SubChain,
}

fn put_gap(c: &mut Vec<u8>, gap: Gap) {
    match gap {
        Gap::None => {}
        Gap::Flags => c.extend([0x83, 0xe1, 0x01]), // and ecx,1
        Gap::Index => c.extend([0x48, 0x89, 0xca]), // mov rdx,rcx
    }
}

/// The Abs64 function at 0x1000: `test rdx,rdx; jle L; [gap]; cmp rdx,8; jg L; lea r10,[rip+table]; jmp [r10+rdx*8+d]`, or with
/// `cmp rdx,0x20; jg L; [gap]; sub rdx,8; jg L` in place of the `cmp` (then `d` is 0x40 and the range is -7..0). `L` is
/// `xor eax,eax; ret`. Slot `k` of the table (`table + 8k`) holds `IB + 0x1080 + 0x10k`; slot 0 is not relocated. Returns (code, jump
/// VA, table VA).
fn abs64_code(sub: bool, gap: Gap, site: Site) -> (Vec<u8>, u64, u64) {
    assert!(sub || site == Site::Head, "the plain form has no sub chain");
    const L: u64 = IB + 0x1070;
    let mut c = Vec::new();
    c.extend([0x48, 0x85, 0xd2]); // test rdx,rdx
    let next = next_va(&c) + 2;
    c.extend([0x7e, rel8(next, L)]); // jle L
    if site == Site::Head {
        put_gap(&mut c, gap);
    }
    if sub {
        c.extend([0x48, 0x83, 0xfa, 0x20]); // cmp rdx,0x20
        let next = next_va(&c) + 2;
        c.extend([0x7f, rel8(next, L)]); // jg L
        if site == Site::SubChain {
            put_gap(&mut c, gap);
        }
        c.extend([0x48, 0x83, 0xea, 0x08]); // sub rdx,8
        let next = next_va(&c) + 2;
        c.extend([0x7f, rel8(next, L)]); // jg L
    } else {
        c.extend([0x48, 0x83, 0xfa, 0x08]); // cmp rdx,8
        let next = next_va(&c) + 2;
        c.extend([0x7f, rel8(next, L)]); // jg L
    }
    let jmp: &[u8] = if sub {
        &[0x41, 0xff, 0x64, 0xd2, 0x40] // jmp [r10+rdx*8+0x40]
    } else {
        &[0x41, 0xff, 0x24, 0xd2] // jmp [r10+rdx*8]
    };
    let lea = next_va(&c);
    let jump = lea + 7;
    let table = jump + jmp.len() as u64;
    c.extend([0x4c, 0x8d, 0x15]); // lea r10,[rip+table]
    c.extend(rel32(jump, table));
    c.extend(jmp);
    for k in 0..9u64 {
        c.extend((IB + 0x1080 + 0x10 * k).to_le_bytes());
    }
    pad_to(&mut c, L);
    c.extend([0x31, 0xc0, 0xc3]); // L: xor eax,eax; ret
    pad_to(&mut c, IB + 0x1080);
    for k in 0..9u8 {
        c.extend([0xb8, k, 0, 0, 0, 0xc3]); // T_k: mov eax,k; ret
        pad_to(&mut c, IB + 0x1080 + 0x10 * (k as u64 + 1));
    }
    (c, jump, table)
}

fn abs64_image(sub: bool, gap: Gap, site: Site) -> (Vec<u8>, u64, u64) {
    let (code, jump, table) = abs64_code(sub, gap, site);
    let relocs = slots(table, 1..=8);
    (build(&code, &[], &relocs, 0x1200), jump, table)
}

/// The cases of a resolved slot switch: slot `table + 8k` and its target `IB + 0x1080 + 0x10k`, for `k` in `ks`.
fn slot_cases(table: u64, ks: std::ops::RangeInclusive<u64>) -> Vec<(u64, u64)> {
    ks.map(|k| (table + 8 * k, IB + 0x1080 + 0x10 * k)).collect()
}

#[test]
fn abs64_switch_guarded_by_test_and_cmp_is_resolved_without_an_annotation() {
    let (img, jump, table) = abs64_image(false, Gap::None, Site::Head);
    let a = analyze(&img);
    assert_eq!(a.jumptabs.len(), 1, "{:?}", a.closure.jumptab_rejected);
    let t = &a.jumptabs[&jump];
    assert_eq!(t.select, Select::Slot);
    assert_eq!(t.origin, Origin::Inline { table });
    // `test rdx,rdx; jle` gives 1..; `cmp rdx,8; jg` gives ..8: the slots of 1..=8, the first of them table+8
    assert_eq!(t.cases, slot_cases(table, 1..=8));
    for (_, tg) in &t.cases {
        assert!(a.insns.contains_key(tg), "{tg:#x} is not a decoded block");
    }
    assert!(
        a.closure.jumptab_rejected.is_empty(),
        "{:?}",
        a.closure.jumptab_rejected
    );
    assert_eq!(a.closure.indirect.by_kind.get("jmp:inline_table"), Some(&1));
    assert_eq!(
        a.closure.indirect.by_kind.get("jmp:unresolved").copied().unwrap_or(0),
        0
    );
}

#[test]
fn abs64_switch_guarded_by_test_cmp_and_sub_is_resolved_without_an_annotation() {
    let (img, jump, table) = abs64_image(true, Gap::None, Site::Head);
    let a = analyze(&img);
    assert_eq!(a.closure.inline_tables, 1, "{:?}", a.closure.jumptab_rejected);
    let t = &a.jumptabs[&jump];
    assert_eq!(t.select, Select::Slot);
    assert_eq!(t.origin, Origin::Inline { table });
    // `sub rdx,8; jg` leaves rdx-8 in -7..=0: the slots of the indexes are table+0x40+8I, i.e. table+8 ..= table+0x40
    assert_eq!(t.cases, slot_cases(table, 1..=8));
    assert!(
        a.closure.jumptab_rejected.is_empty(),
        "{:?}",
        a.closure.jumptab_rejected
    );
}

#[test]
fn abs64_guard_chain_cut_by_a_flag_or_index_write_is_not_resolved() {
    // the same code with one instruction between `jle` and `cmp`: the walk back from the `jg` stops at it, so no range is derived.
    // The unguarded run starts at slot 0, which is not a relocated pointer, so the jump stays unresolved
    for gap in [Gap::Flags, Gap::Index] {
        let (img, jump, _) = abs64_image(false, gap, Site::Head);
        let a = analyze(&img);
        assert!(!a.jumptabs.contains_key(&jump), "gap {:?}: resolved", gap as u8);
        assert_eq!(a.closure.inline_tables, 0, "gap {:?}", gap as u8);
        assert!(
            a.closure.jumptab_rejected.is_empty(),
            "gap {:?}: {:?}",
            gap as u8,
            a.closure.jumptab_rejected
        );
    }
    // control: without the gap the same jump is resolved
    let (img, jump, _) = abs64_image(false, Gap::None, Site::Head);
    assert!(analyze(&img).jumptabs.contains_key(&jump));
}

#[test]
fn abs64_sub_guard_chain_cut_by_a_flag_or_index_write_is_not_resolved() {
    // the `sub` form with one instruction between its `jg` and `sub`: the walk back from the second `jg` reaches `sub` and stops at the
    // gap, so the chain is only `sub; jg` and starts at `sub`. No lower bound is derived (`lo - 8` leaves the signed range), so the
    // table stays unread
    for gap in [Gap::Flags, Gap::Index] {
        let (img, jump, _) = abs64_image(true, gap, Site::SubChain);
        let a = analyze(&img);
        assert!(!a.jumptabs.contains_key(&jump), "gap {:?}: resolved", gap as u8);
        assert_eq!(a.closure.inline_tables, 0, "gap {:?}", gap as u8);
        assert!(
            a.closure.jumptab_rejected.is_empty(),
            "gap {:?}: {:?}",
            gap as u8,
            a.closure.jumptab_rejected
        );
    }
    // control: without the gap the same `sub` form is resolved
    let (img, jump, _) = abs64_image(true, Gap::None, Site::SubChain);
    assert!(analyze(&img).jumptabs.contains_key(&jump));
}

/// Rel32 switch at 0x1000: `cmp ecx,4; ja default; lea rax,[rip+T]; movsxd rcx,[rax+rcx*4]; add rcx,rax; jmp rcx` with T = .rdata
/// 0x2000. Entry k is `target_k - T` (signed, 4 bytes); target_k = `IB + 0x1020 + 0x10k`, `mov eax,k; ret`.
fn rel32_image() -> (Vec<u8>, Vec<u8>, u64) {
    let table = IB + 0x2000;
    let mut c = vec![0x83, 0xf9, 0x04]; // cmp ecx,4
    let next = next_va(&c) + 2;
    c.extend([0x77, rel8(next, IB + 0x1080)]); // ja default
    let lea = next_va(&c);
    c.extend([0x48, 0x8d, 0x05]); // lea rax,[rip+T]
    c.extend(rel32(lea + 7, table));
    c.extend([0x48, 0x63, 0x0c, 0x88]); // movsxd rcx,[rax+rcx*4]
    c.extend([0x48, 0x01, 0xc1]); // add rcx,rax
    c.extend([0xff, 0xe1]); // jmp rcx
    pad_to(&mut c, IB + 0x1020);
    for k in 0..5u64 {
        let t = IB + 0x1020 + 0x10 * k;
        c.extend([0xb8, k as u8, 0, 0, 0, 0xc3]);
        pad_to(&mut c, t + 0x10);
    }
    pad_to(&mut c, IB + 0x1080);
    c.extend([0x31, 0xc0, 0xc3]); // default: xor eax,eax; ret
    let mut rdata = Vec::new();
    for k in 0..5u64 {
        let t = (IB + 0x1020 + 0x10 * k) as i64 - table as i64;
        rdata.extend((t as i32).to_le_bytes());
    }
    (c, rdata, table)
}

#[test]
fn rel32_table_relative_switch_is_resolved_without_an_annotation() {
    let (code, rdata, _) = rel32_image();
    let img = build(&code, &rdata, &[], 0x1100);
    let a = analyze(&img);
    let jump = IB + 0x1013;
    assert_eq!(a.closure.msvc_tables, 1, "{:?}", a.closure.msvc_rejected);
    assert!(
        a.closure.jumptab_rejected.is_empty(),
        "{:?}",
        a.closure.jumptab_rejected
    );
    let t = &a.jumptabs[&jump];
    assert!(matches!(t.origin, Origin::Msvc { rel: true, .. }), "{:?}", t.origin);
    assert_eq!(t.select, Select::Target);
    let want: Vec<(u64, u64)> = (0..5u64)
        .map(|k| {
            let tg = IB + 0x1020 + 0x10 * k;
            (tg, tg)
        })
        .collect();
    assert_eq!(t.cases, want);
    assert_eq!(a.closure.indirect.by_kind.get("jmp:msvc_table"), Some(&1));
}

/// Rel8 switch (the shape of decision 0102's ICC form): `[cmp ecx,3; ja default;] lea r15,[rip+ImageBase]; movzx eax,byte
/// [r15+rcx+T]; lea rdx,[r15+rax+base]; jmp rdx`, T = .rdata 0x2000, base = the VA after the jump, with the four targets
/// `base + 0x10k`. The offsets are `offsets` (entry k is the offset of case k).
fn rel8_image(guard: bool, offsets: [u8; 4]) -> (Vec<u8>, Vec<u8>, u64) {
    let table = IB + 0x2000;
    let mut c = Vec::new();
    if guard {
        c.extend([0x83, 0xf9, 0x03]); // cmp ecx,3
        let next = next_va(&c) + 2;
        c.extend([0x77, rel8(next, IB + 0x1080)]); // ja default
    }
    let lea = next_va(&c);
    c.extend([0x4c, 0x8d, 0x3d]); // lea r15,[rip+ImageBase]
    c.extend(rel32(lea + 7, IB));
    c.extend([0x41, 0x0f, 0xb6, 0x84, 0x0f]); // movzx eax,byte [r15+rcx+disp32]
    c.extend(((table - IB) as u32).to_le_bytes());
    let base = next_va(&c) + 8 + 2;
    c.extend([0x49, 0x8d, 0x94, 0x07]); // lea rdx,[r15+rax+disp32]
    c.extend(((base - IB) as u32).to_le_bytes());
    c.extend([0xff, 0xe2]); // jmp rdx
    for k in 0..4u64 {
        let t = base + 0x10 * k;
        pad_to(&mut c, t);
        c.extend([0xb8, k as u8, 0, 0, 0, 0xc3]);
    }
    if guard {
        pad_to(&mut c, IB + 0x1080);
        c.extend([0x31, 0xc0, 0xc3]); // default: xor eax,eax; ret
    }
    (c, offsets.to_vec(), base)
}

#[test]
fn rel8_table_with_an_index_guard_is_resolved_without_an_annotation() {
    let (code, rdata, base) = rel8_image(true, [0x00, 0x10, 0x20, 0x30]);
    let img = build(&code, &rdata, &[], 0x1100);
    let a = analyze(&img);
    let jump = base - 2;
    assert_eq!(a.closure.jumptabs, 1, "{:?}", a.closure.jumptab_rejected);
    assert!(
        a.closure.jumptab_rejected.is_empty(),
        "{:?}",
        a.closure.jumptab_rejected
    );
    let t = &a.jumptabs[&jump];
    assert_eq!(t.select, Select::Target);
    let want: Vec<(u64, u64)> = (0..4u64).map(|k| (base + 0x10 * k, base + 0x10 * k)).collect();
    assert_eq!(t.cases, want);
}

#[test]
fn rel8_unguarded_table_that_is_not_a_descending_run_stays_unresolved() {
    // without a guard `resolve_rel8` reads the offsets only while they strictly descend, and the run must reach 0x00. Here the descent
    // breaks at the second offset (0x20 is not below 0x10) before any 0x00, so no table is read: the jump stays unresolved and goes to ss-interp
    let (code, rdata, base) = rel8_image(false, [0x10, 0x20, 0x00, 0x30]);
    let img = build(&code, &rdata, &[], 0x1100);
    let a = analyze(&img);
    let jump = base - 2;
    assert!(!a.jumptabs.contains_key(&jump), "{:?}", a.jumptabs.get(&jump));
    assert_eq!(a.closure.jumptabs, 0);
    assert_eq!(a.closure.indirect.by_kind.get("jmp:unresolved"), Some(&1));
    assert!(
        a.closure.jumptab_rejected.is_empty(),
        "{:?}",
        a.closure.jumptab_rejected
    );
}

#[test]
fn rel8_unguarded_descending_run_ending_in_zero_is_resolved() {
    // the guard is optional in `resolve_rel8`: the strictly descending run 0x30, 0x20, 0x10, 0x00 is read without a `cmp; ja` in front
    // of it, and resolves to the four targets, the same as the guarded table
    let (code, rdata, base) = rel8_image(false, [0x30, 0x20, 0x10, 0x00]);
    let img = build(&code, &rdata, &[], 0x1100);
    let a = analyze(&img);
    let jump = base - 2;
    assert_eq!(a.closure.jumptabs, 1, "{:?}", a.closure.jumptab_rejected);
    assert!(
        a.closure.jumptab_rejected.is_empty(),
        "{:?}",
        a.closure.jumptab_rejected
    );
    let t = &a.jumptabs[&jump];
    assert_eq!(t.select, Select::Target);
    let want: Vec<(u64, u64)> = (0..4u64).map(|k| (base + 0x10 * k, base + 0x10 * k)).collect();
    assert_eq!(t.cases, want);
}
