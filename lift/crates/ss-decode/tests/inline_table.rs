//! Inline absolute-pointer tables (decision 0102 W3, provisional): `lea B,[rip+k]` right before `jmp qword [B+I*8+d]`, the table of absolute
//! code pointers following the jump in the function's own code (the shape of the Delphi `FillChar` tail; FLEngine's 0x40d253 is the same
//! idiom, annotated by hand since decision 0036). The table is the run of DIR64-relocated slots from the `lea` target that point into the
//! function; the lifted jump compares the address the jump really computes (`Select::Slot`).
//!
//! Synthetic PE32+ (ImageBase 0x1_4000_0000):
//!
//! | section | RVA    | content |
//! |---------|--------|---------|
//! | .text   | 0x1000 | F at 0x1000: `lea r10,[rip+5]` (0x1000, 7 bytes), `jmp [r10+rdx*8+0x40]` (0x1007, 5 bytes), the table at 0x100c (9 slots); targets T_k at 0x1080+0x10k (`mov eax,k; ret`); G at 0x1200 (a second function, the entry) |
//! | .xdata  | 0x2000 | UNWIND_INFO (version 1, no codes) |
//! | .pdata  | 0x3000 | F = [0x1000, 0x1200), G = [0x1200, 0x1210) |
//! | .reloc  | 0x4000 | DIR64 for the table slots |
//!
//! The real files (skipped when absent): FLEngine_x64.dll has the idiom once, found from its code with no annotation (Issue #3346), so `inline_tables` is 1 and `jumptabs` 4; the
//! QuickFontCache_x64.dll of the installer (lift/out-qfc/, not in the repository) has it at 0x40c163.

use ss_decode::{analyze_with_pdata_adjustors as analyze, Origin, Select};
use ss_pe::Pe;
use std::path::PathBuf;

/// `analyze` with no annotated jump table: the synthetic images below are analysed from their code and their `.pdata` alone.
fn analyze_unannotated(pe: &Pe<'_>) -> Result<ss_decode::Analysis, String> {
    ss_decode::analyze_with_specs(pe, &ss_decode::pdata_and_adjustor_seeds(pe)?, &[])
}

const IB: u64 = 0x1_4000_0000;
const LFANEW: usize = 0x80;
const OPT_SIZE: usize = 240;
const SEC_TABLE: usize = LFANEW + 24 + OPT_SIZE;
const FILE_LEN: usize = 0xe00;

fn w16(b: &mut [u8], o: usize, v: u16) {
    b[o..o + 2].copy_from_slice(&v.to_le_bytes());
}
fn w32(b: &mut [u8], o: usize, v: u32) {
    b[o..o + 4].copy_from_slice(&v.to_le_bytes());
}
fn w64(b: &mut [u8], o: usize, v: u64) {
    b[o..o + 8].copy_from_slice(&v.to_le_bytes());
}
fn rel(next: u32, target: u32) -> [u8; 4] {
    ((target as i64 - next as i64) as i32).to_le_bytes()
}

#[derive(Clone, Copy, Default)]
struct Variant {
    /// slot 0 is not in the relocation directory
    unrelocated_first: bool,
    /// slot 5 points at G (another function): the run ends there
    foreign_slot5: bool,
    /// slot 7 is not in the relocation directory
    unrelocated_slot7: bool,
    /// the `lea` loads an address outside F (0x1300) instead of the end of the jump
    table_outside: bool,
    /// `mov r10,rcx` instead of the `lea` (7 bytes: `mov r10,rcx` + nops)
    no_lea: bool,
    /// scale 4 instead of 8
    scale4: bool,
    /// the guard of FLEngine's 0x40d253 (issue #3368) in front of the `lea`: `test rdx,rdx; jle L; cmp rdx,0x20; jg L; sub rdx,8; jg L`
    /// (L = 0x1070, `xor eax,eax; ret`), which bounds the index to -7..0; the `lea`, the jump and the table move 17 bytes on
    guard: bool,
    /// with `guard`: the `jle` lands on the `sub` inside the guard chain, so the chain is entered without its first guard
    guard_entry: bool,
    /// a guard whose first instruction is a `sub` that can wrap: `sub rdx,8; jg L; cmp rdx,-7; jl L` (L = 0x1070); the `lea`, the jump and the
    /// table move 12 bytes on
    guard_wrap: bool,
    /// a guard with negative immediates: `cmp rdx,-7; jl L; test rdx,rdx; jg L` (L = 0x1070), which bounds the index to -7..0 as the guard
    /// above does; the `lea`, the jump and the table move 11 bytes on
    guard_negative: bool,
    /// with `guard`: G (the entry of the image) is `call` to this RVA of F, then `ret` (0 = G is just `ret`); a direct call into the guard chain
    /// (at its `cmp` 0x1005 or its `sub` 0x100b) is a closure function that enters the chain past its first guard
    call_into: u32,
    /// the guard of `guard` with an unrelated `mov ecx,k` (it writes neither rdx nor the flags) between each two of its instructions:
    /// `test rdx,rdx; jle L; mov ecx,1; cmp rdx,0x20; mov ecx,2; jg L; sub rdx,8; mov ecx,3; jg L` (L = 0x1070), which bounds the index to
    /// -7..0 as `guard` does; the `lea`, the jump and the table move 32 bytes on
    guard_gaps: bool,
}

fn build(v: Variant) -> Vec<u8> {
    let mut b = vec![0u8; FILE_LEN];
    w16(&mut b, 0, 0x5a4d);
    w32(&mut b, 0x3c, LFANEW as u32);
    w32(&mut b, LFANEW, 0x4550);
    let f = LFANEW + 4;
    w16(&mut b, f, 0x8664);
    w16(&mut b, f + 2, 4);
    w16(&mut b, f + 16, OPT_SIZE as u16);
    w16(&mut b, f + 18, 0x2022);
    let o = LFANEW + 24;
    w16(&mut b, o, 0x20b);
    w32(&mut b, o + 16, 0x1200);
    w64(&mut b, o + 24, IB);
    w32(&mut b, o + 32, 0x1000);
    w32(&mut b, o + 36, 0x200);
    w32(&mut b, o + 56, 0x5000);
    w32(&mut b, o + 60, 0x400);
    w16(&mut b, o + 68, 3);
    w32(&mut b, o + 108, 16);
    let section = |b: &mut Vec<u8>, i: usize, name: &[u8], rva: u32, size: u32, raw: u32, flags: u32| {
        let s = SEC_TABLE + 40 * i;
        b[s..s + name.len()].copy_from_slice(name);
        w32(b, s + 8, size);
        w32(b, s + 12, rva);
        w32(b, s + 16, size);
        w32(b, s + 20, raw);
        w32(b, s + 36, flags);
    };
    section(&mut b, 0, b".text", 0x1000, 0x400, 0x400, 0x6000_0020);
    section(&mut b, 1, b".xdata", 0x2000, 0x200, 0x800, 0x4000_0040);
    section(&mut b, 2, b".pdata", 0x3000, 0x200, 0xa00, 0x4000_0040);
    section(&mut b, 3, b".reloc", 0x4000, 0x200, 0xc00, 0x4200_0040);
    let text = |b: &mut Vec<u8>, rva: u32, bytes: &[u8]| {
        let at = 0x400 + (rva - 0x1000) as usize;
        b[at..at + bytes.len()].copy_from_slice(bytes);
    };
    // F: the `lea` at `lea`, the jump at `jmp`, the table at `tbl` (0x100c without the guard)
    let guard_len: u32 = if v.guard {
        17
    } else if v.guard_wrap {
        12
    } else if v.guard_negative {
        11
    } else if v.guard_gaps {
        32
    } else {
        0
    };
    let lea = 0x1000 + guard_len;
    let (jmp, tbl) = (lea + 7, lea + 12);
    let lea_target = if v.table_outside { 0x1300 } else { tbl };
    if v.guard_wrap {
        text(&mut b, 0x1000, &[0x48, 0x83, 0xea, 0x08]); // sub rdx,8
        text(&mut b, 0x1004, &[0x7f, (0x1070 - 0x1006) as u8]); // jg L
        text(&mut b, 0x1006, &[0x48, 0x83, 0xfa, 0xf9]); // cmp rdx,-7
        text(&mut b, 0x100a, &[0x7c, (0x1070 - 0x100c) as u8]); // jl L
    }
    if v.guard_negative {
        text(&mut b, 0x1000, &[0x48, 0x83, 0xfa, 0xf9]); // cmp rdx,-7
        text(&mut b, 0x1004, &[0x7c, (0x1070 - 0x1006) as u8]); // jl L
        text(&mut b, 0x1006, &[0x48, 0x85, 0xd2]); // test rdx,rdx
        text(&mut b, 0x1009, &[0x7f, (0x1070 - 0x100b) as u8]); // jg L
    }
    if v.guard {
        let l: u32 = if v.guard_entry { 0x100b } else { 0x1070 };
        text(&mut b, 0x1000, &[0x48, 0x85, 0xd2]); // test rdx,rdx
        text(&mut b, 0x1003, &[0x7e, (l - 0x1005) as u8]); // jle L
        text(&mut b, 0x1005, &[0x48, 0x83, 0xfa, 0x20]); // cmp rdx,0x20
        text(&mut b, 0x1009, &[0x7f, (0x1070 - 0x100b) as u8]); // jg L
        text(&mut b, 0x100b, &[0x48, 0x83, 0xea, 0x08]); // sub rdx,8
        text(&mut b, 0x100f, &[0x7f, (0x1070 - 0x1011) as u8]); // jg L
    }
    if v.guard_gaps {
        text(&mut b, 0x1000, &[0x48, 0x85, 0xd2]); // test rdx,rdx
        text(&mut b, 0x1003, &[0x7e, (0x1070 - 0x1005) as u8]); // jle L
        text(&mut b, 0x1005, &[0xb9, 1, 0, 0, 0]); // mov ecx,1
        text(&mut b, 0x100a, &[0x48, 0x83, 0xfa, 0x20]); // cmp rdx,0x20
        text(&mut b, 0x100e, &[0xb9, 2, 0, 0, 0]); // mov ecx,2
        text(&mut b, 0x1013, &[0x7f, (0x1070 - 0x1015) as u8]); // jg L
        text(&mut b, 0x1015, &[0x48, 0x83, 0xea, 0x08]); // sub rdx,8
        text(&mut b, 0x1019, &[0xb9, 3, 0, 0, 0]); // mov ecx,3
        text(&mut b, 0x101e, &[0x7f, (0x1070 - 0x1020) as u8]); // jg L
    }
    if v.guard || v.guard_wrap || v.guard_negative || v.guard_gaps {
        text(&mut b, 0x1070, &[0x31, 0xc0, 0xc3]); // L: xor eax,eax; ret
    }
    if v.no_lea {
        text(&mut b, lea, &[0x49, 0x89, 0xca, 0x90, 0x90, 0x90, 0x90]); // mov r10,rcx; nop x4
    } else {
        text(&mut b, lea, &[&[0x4c, 0x8d, 0x15][..], &rel(jmp, lea_target)].concat());
    }
    if v.scale4 {
        text(&mut b, jmp, &[0x41, 0xff, 0x64, 0x92, 0x40]); // jmp [r10+rdx*4+0x40]
    } else {
        text(&mut b, jmp, &[0x41, 0xff, 0x64, 0xd2, 0x40]); // jmp [r10+rdx*8+0x40]
    }
    // the table: 9 slots, the tenth (tbl+0x48) is not a pointer into F
    for k in 0..9u32 {
        let t = if v.foreign_slot5 && k == 5 {
            0x1200
        } else {
            0x1080 + 0x10 * k
        };
        text(&mut b, tbl + 8 * k, &(IB + t as u64).to_le_bytes());
    }
    text(&mut b, tbl + 0x48, &[0x90; 8]);
    for k in 0..9u32 {
        text(&mut b, 0x1080 + 0x10 * k, &[0xb8, k as u8, 0, 0, 0, 0xc3]); // mov eax,k; ret
    }
    // G: `call` into F when `call_into` is set (5 bytes, the next instruction is at 0x1205), then `ret`
    let mut g = Vec::new();
    if v.call_into != 0 {
        g.push(0xe8);
        g.extend_from_slice(&rel(0x1205, v.call_into));
    }
    g.push(0xc3);
    text(&mut b, 0x1200, &g);
    // .xdata
    b[0x800] = 1;
    // .pdata: F, G
    for (k, (begin, end)) in [(0x1000u32, 0x1200u32), (0x1200, 0x1210)].into_iter().enumerate() {
        w32(&mut b, 0xa00 + 12 * k, begin);
        w32(&mut b, 0xa00 + 12 * k + 4, end);
        w32(&mut b, 0xa00 + 12 * k + 8, 0x2000);
    }
    w32(&mut b, o + 112 + 8 * 3, 0x3000);
    w32(&mut b, o + 116 + 8 * 3, 24);
    // .reloc: page 0x1000, DIR64 for the slots (offsets 0x0c + 8k)
    let offs: Vec<u16> = (0..9u16)
        .filter(|&k| !(v.unrelocated_first && k == 0) && !(v.unrelocated_slot7 && k == 7))
        .map(|k| (tbl - 0x1000) as u16 + 8 * k)
        .collect();
    let n = (offs.len() + 1) & !1;
    w32(&mut b, 0xc00, 0x1000);
    w32(&mut b, 0xc04, 8 + 2 * n as u32);
    for (k, off) in offs.iter().enumerate() {
        w16(&mut b, 0xc08 + 2 * k, 0xa000 | off);
    }
    w32(&mut b, o + 112 + 8 * 5, 0x4000);
    w32(&mut b, o + 116 + 8 * 5, 8 + 2 * n as u32);
    b
}

const JMP: u64 = IB + 0x1007;

#[test]
fn the_table_is_the_run_of_relocated_pointers_into_the_function() {
    let img = build(Variant::default());
    let pe = Pe::parse(&img).unwrap();
    let a = analyze_unannotated(&pe).unwrap();
    assert_eq!(
        (
            a.closure.jumptabs,
            a.closure.inline_tables,
            a.closure.stub_tables,
            a.closure.msvc_tables
        ),
        (1, 1, 0, 0),
        "{:?}",
        a.closure.jumptab_rejected
    );
    let t = &a.jumptabs[&JMP];
    assert_eq!(t.select, Select::Slot);
    assert_eq!(t.origin, Origin::Inline { table: IB + 0x100c });
    let want: Vec<(u64, u64)> = (0..9u64)
        .map(|k| (IB + 0x100c + 8 * k, IB + 0x1080 + 0x10 * k))
        .collect();
    assert_eq!(t.cases, want);
    // every target is a decoded block of the closure, and the jump is no longer counted as unresolved
    for (_, tg) in &t.cases {
        assert!(a.insns.contains_key(tg), "{tg:#x}");
    }
    assert_eq!(
        a.closure.indirect.by_kind.get("jmp:inline_table"),
        Some(&1),
        "{:?}",
        a.closure.indirect.by_kind
    );
    assert_eq!(
        a.closure.indirect.by_kind.get("jmp:unresolved").copied().unwrap_or(0),
        0,
        "{:?}",
        a.closure.indirect.by_kind
    );
    assert!(a.closure.jumptab_rejected.is_empty());
}

#[test]
fn the_run_ends_at_a_slot_that_is_not_relocated_or_points_out_of_the_function() {
    // a pointer to another function ends the run at 5 slots
    let img = build(Variant {
        foreign_slot5: true,
        ..Default::default()
    });
    let a = analyze_unannotated(&Pe::parse(&img).unwrap()).unwrap();
    assert_eq!(a.jumptabs[&JMP].cases.len(), 5, "{:?}", a.closure.jumptab_rejected);
    // a slot without a relocation ends it at 7
    let img = build(Variant {
        unrelocated_slot7: true,
        ..Default::default()
    });
    let a = analyze_unannotated(&Pe::parse(&img).unwrap()).unwrap();
    assert_eq!(a.jumptabs[&JMP].cases.len(), 7);
}

#[test]
fn a_table_without_a_relocated_first_slot_or_outside_the_function_is_not_recognised_and_nothing_is_reported() {
    for (label, v) in [
        (
            "first slot",
            Variant {
                unrelocated_first: true,
                ..Default::default()
            },
        ),
        (
            "outside",
            Variant {
                table_outside: true,
                ..Default::default()
            },
        ),
    ] {
        let img = build(v);
        let a = analyze_unannotated(&Pe::parse(&img).unwrap()).unwrap();
        assert_eq!((a.closure.jumptabs, a.closure.inline_tables), (0, 0), "{label}");
        assert!(a.jumptabs.is_empty(), "{label}");
        // `lea B,[rip+k]; jmp [B+I*8+d]` is a common shape that is simply not this form: the other tests of the workspace assert that
        // `jumptab_rejected` stays empty for the real files, so nothing is reported here either
        assert!(
            a.closure.jumptab_rejected.is_empty(),
            "{label}: {:?}",
            a.closure.jumptab_rejected
        );
    }
}

#[test]
fn other_shapes_are_not_recognised() {
    // no `lea` right before the jump; scale 4
    for (label, v) in [
        (
            "no lea",
            Variant {
                no_lea: true,
                ..Default::default()
            },
        ),
        (
            "scale 4",
            Variant {
                scale4: true,
                ..Default::default()
            },
        ),
    ] {
        let img = build(v);
        let a = analyze_unannotated(&Pe::parse(&img).unwrap()).unwrap();
        assert_eq!((a.closure.jumptabs, a.closure.inline_tables), (0, 0), "{label}");
        assert!(
            a.closure.jumptab_rejected.is_empty(),
            "{label}: {:?}",
            a.closure.jumptab_rejected
        );
        assert!(a.jumptabs.is_empty(), "{label}");
    }
}

const GUARDED_JMP: u64 = IB + 0x1018;
const GUARDED_TABLE: u64 = IB + 0x101d;
const WRAP_JMP: u64 = IB + 0x1013;
const WRAP_TABLE: u64 = IB + 0x1018;
const NEG_JMP: u64 = IB + 0x1012;
const NEG_TABLE: u64 = IB + 0x1017;
const GAPS_JMP: u64 = IB + 0x1027;
const GAPS_TABLE: u64 = IB + 0x102c;

#[test]
fn a_signed_guard_in_front_of_the_jump_narrows_the_table_to_its_index_range() {
    // `test rdx,rdx; jle; cmp rdx,0x20; jg; sub rdx,8; jg` leaves rdx-8 in -7..0, so the slots are table+8 .. table+0x40 (8 slots, the
    // first is B+8); the run from B that the unguarded table reads has 9 slots, the first of them B itself (index -8)
    let img = build(Variant {
        guard: true,
        ..Default::default()
    });
    let a = analyze_unannotated(&Pe::parse(&img).unwrap()).unwrap();
    assert_eq!(
        (a.closure.jumptabs, a.closure.inline_tables),
        (1, 1),
        "{:?}",
        a.closure.jumptab_rejected
    );
    let t = &a.jumptabs[&GUARDED_JMP];
    assert_eq!(t.select, Select::Slot);
    assert_eq!(t.origin, Origin::Inline { table: GUARDED_TABLE });
    let want: Vec<(u64, u64)> = (1..=8u64)
        .map(|m| (GUARDED_TABLE + 8 * m, IB + 0x1080 + 0x10 * m))
        .collect();
    assert_eq!(t.cases, want);
    assert!(
        a.closure.jumptab_rejected.is_empty(),
        "{:?}",
        a.closure.jumptab_rejected
    );
    assert_eq!(a.closure.indirect.by_kind.get("jmp:inline_table"), Some(&1));
}

#[test]
fn a_guarded_run_that_stops_inside_its_range_is_not_a_table() {
    // slot 7 is index -1 (`B + 0x40 - 8`), inside -7..0 and not relocated: the run from the first slot of the range stops at 6 of the 8
    // entries, and an index that reaches slot 7 would miss the table where the jump goes on, so no table is reported
    let img = build(Variant {
        guard: true,
        unrelocated_slot7: true,
        ..Default::default()
    });
    let a = analyze_unannotated(&Pe::parse(&img).unwrap()).unwrap();
    assert_eq!(
        (a.closure.jumptabs, a.closure.inline_tables),
        (0, 0),
        "{:?}",
        a.closure.jumptab_rejected
    );
    assert!(a.jumptabs.is_empty());
}

#[test]
fn a_branch_into_the_guard_chain_rejects_the_table() {
    // the first guard's `jle` lands on the `sub` inside the chain, which skips the `cmp` and the `jg` in front of it: the index is then
    // not bounded on that way in, so no table is reported (the check after the closure, as for the MSVC idioms)
    let img = build(Variant {
        guard: true,
        guard_entry: true,
        ..Default::default()
    });
    let a = analyze_unannotated(&Pe::parse(&img).unwrap()).unwrap();
    assert_eq!((a.closure.jumptabs, a.closure.inline_tables), (0, 0));
    assert!(a.jumptabs.is_empty());
    assert!(
        a.closure
            .jumptab_rejected
            .iter()
            .any(|(va, e)| *va == GUARDED_JMP && e.contains("lands at")),
        "{:?}",
        a.closure.jumptab_rejected
    );
}

#[test]
fn a_call_into_the_guard_chain_rejects_the_table() {
    // G calls the `cmp` or the `sub` of the chain: that closure function starts inside (first guard, jump] with no branch to it, so the
    // index is not bounded on that way in. No branch lands there (`landings_in_idioms` sees none), so the closure functions decide
    for (label, call_into) in [("cmp", 0x1005), ("sub", 0x100b)] {
        let img = build(Variant {
            guard: true,
            call_into,
            ..Default::default()
        });
        let a = analyze_unannotated(&Pe::parse(&img).unwrap()).unwrap();
        assert_eq!((a.closure.jumptabs, a.closure.inline_tables), (0, 0), "{label}");
        assert!(a.jumptabs.is_empty(), "{label}");
        assert!(
            a.closure
                .jumptab_rejected
                .iter()
                .any(|(va, e)| *va == GUARDED_JMP && e.contains("closure function")),
            "{label}: {:?}",
            a.closure.jumptab_rejected
        );
    }
}

#[test]
fn unrelated_instructions_between_the_guards_do_not_cut_the_chain() {
    // the `mov ecx,k` between `jle` and `cmp`, between `cmp` and `jg`, and between `jg` and `sub` change neither rdx nor the flags, so the
    // chain is the one of `a_signed_guard_…`: rdx-8 in -7..0, the 8 slots from B+8 and no slot of index -8 (B itself)
    let img = build(Variant {
        guard_gaps: true,
        ..Default::default()
    });
    let a = analyze_unannotated(&Pe::parse(&img).unwrap()).unwrap();
    assert_eq!(
        (a.closure.jumptabs, a.closure.inline_tables),
        (1, 1),
        "{:?}",
        a.closure.jumptab_rejected
    );
    let t = &a.jumptabs[&GAPS_JMP];
    assert_eq!(t.select, Select::Slot);
    assert_eq!(t.origin, Origin::Inline { table: GAPS_TABLE });
    let want: Vec<(u64, u64)> = (1..=8u64)
        .map(|m| (GAPS_TABLE + 8 * m, IB + 0x1080 + 0x10 * m))
        .collect();
    assert_eq!(t.cases, want);
    assert!(
        a.closure.jumptab_rejected.is_empty(),
        "{:?}",
        a.closure.jumptab_rejected
    );
    assert_eq!(a.closure.indirect.by_kind.get("jmp:inline_table"), Some(&1));
}

#[test]
fn a_guard_whose_sub_can_wrap_derives_no_range() {
    // `sub rdx,8` is the first instruction of the chain, so rdx is anything there: for rdx = 0x8000...0 the result wraps to 0x7fff...f8,
    // which `jg` does not take, and the later `cmp rdx,-7; jl` would bound a value that the jump never sees. No range is derived, and the
    // table is the unguarded run of 9 slots from the `lea` target (the first of them is B itself, index -8)
    let img = build(Variant {
        guard_wrap: true,
        ..Default::default()
    });
    let a = analyze_unannotated(&Pe::parse(&img).unwrap()).unwrap();
    assert_eq!(
        (a.closure.jumptabs, a.closure.inline_tables),
        (1, 1),
        "{:?}",
        a.closure.jumptab_rejected
    );
    let t = &a.jumptabs[&WRAP_JMP];
    assert_eq!(t.origin, Origin::Inline { table: WRAP_TABLE });
    let want: Vec<(u64, u64)> = (0..9u64)
        .map(|k| (WRAP_TABLE + 8 * k, IB + 0x1080 + 0x10 * k))
        .collect();
    assert_eq!(t.cases, want);
}

#[test]
fn a_negative_immediate_in_the_guard_bounds_the_index_like_a_positive_one() {
    // `cmp rdx,-7; jl; test rdx,rdx; jg` leaves rdx in -7..0 (the range of the guard above, the same 8 slots from B+8): the immediate is
    // sign-extended, so a read of -7 as a large positive value would leave an empty range and no table
    let img = build(Variant {
        guard_negative: true,
        ..Default::default()
    });
    let a = analyze_unannotated(&Pe::parse(&img).unwrap()).unwrap();
    assert_eq!(
        (a.closure.jumptabs, a.closure.inline_tables),
        (1, 1),
        "{:?}",
        a.closure.jumptab_rejected
    );
    let t = &a.jumptabs[&NEG_JMP];
    assert_eq!(t.select, Select::Slot);
    assert_eq!(t.origin, Origin::Inline { table: NEG_TABLE });
    let want: Vec<(u64, u64)> = (1..=8u64)
        .map(|m| (NEG_TABLE + 8 * m, IB + 0x1080 + 0x10 * m))
        .collect();
    assert_eq!(t.cases, want);
    assert!(
        a.closure.jumptab_rejected.is_empty(),
        "{:?}",
        a.closure.jumptab_rejected
    );
}

fn real(env: &str, default: &str) -> Option<Vec<u8>> {
    let p = std::env::var_os(env)
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(default));
    match std::fs::read(&p) {
        Ok(d) => Some(d),
        Err(e) => {
            eprintln!("SKIPPED: {}: {e}", p.display());
            None
        }
    }
}

#[test]
fn flengine_has_the_idiom_once_and_it_is_found_without_annotation() {
    let Some(data) = real("FLENGINE_PE", "../../out-app/host/binaries/win64/FLEngine_x64.dll") else {
        return;
    };
    let pe = Pe::parse(&data).unwrap();
    let a = analyze(&pe).unwrap();
    assert_eq!(
        (a.closure.jumptabs, a.closure.inline_tables),
        (4, 1),
        "{:?}",
        a.closure.jumptab_rejected
    );
    let t = &a.jumptabs[&0x40d253];
    assert_eq!(t.origin, Origin::Inline { table: 0x40d258 });
    let slots: Vec<u64> = (0..8).map(|k| 0x40d260 + 8 * k).collect();
    assert!(
        slots.iter().all(|v| t.cases.iter().any(|(c, _)| c == v)),
        "{:?}",
        t.cases
    );
}

#[test]
fn quickfontcache_has_the_idiom_at_0x40c163() {
    let Some(data) = real("QFC_PE", "../../out-qfc/quickfontcache_x64.dll") else {
        return;
    };
    let pe = Pe::parse(&data).unwrap();
    let a = analyze(&pe).unwrap();
    // the origin is the `lea` target, and the run is the 9 unguarded slots from it
    let t = &a.jumptabs[&0x40c163];
    assert_eq!(t.origin, Origin::Inline { table: 0x40c168 });
    assert_eq!(t.cases.len(), 9, "{:?}", t.cases);
    assert_eq!(t.cases[0].0, 0x40c168);
    assert!(a.closure.inline_tables >= 1);
}
