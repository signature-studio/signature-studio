//! Issue #3365 and #3428: the generic hook candidates of a PE (`hooks::generic_hook_candidates`), with or without `--hook-points`. The PE is synthetic: a .text
//! (RVA 0x1000, file 0x400) whose function starts are the RUNTIME_FUNCTIONs of a .pdata (RVA 0x2000, file 0x800).
//! Issue #3490: the VirtualProtect candidates (`hooks::virtual_protect_candidates`) of a PE with a KERNEL32 import table (`virtual_protect_pe`).

use ss_wasmgen::hooks::{engine_mode, generic_hook_candidates, virtual_protect_candidates, SiteOverride};
use ss_wasmgen::{compile, Compiled, Config};
use std::collections::{BTreeSet, HashMap, HashSet};

const IMAGE_BASE: u64 = 0x40_0000;
const MOV: u64 = IMAGE_BASE + 0x1000; // mov eax, 1; ret: a start that no table names
const JMP: u64 = IMAGE_BASE + 0x1010; // starts with e9 (jmp rel32)
const RET: u64 = IMAGE_BASE + 0x1020; // ret alone: one byte, and the next start is 1 byte after it
const NEXT: u64 = IMAGE_BASE + 0x1021; // xor eax, eax; ret
const TABLE: u64 = IMAGE_BASE + 0x1040; // a start that the hook-point table names
const OPAQUE: u64 = IMAGE_BASE + 0x1050; // 06 (push es: no code in 64-bit mode): a start that cannot be decoded, so it is opaque

fn w16(b: &mut [u8], o: usize, v: u16) {
    b[o..o + 2].copy_from_slice(&v.to_le_bytes());
}
fn w32(b: &mut [u8], o: usize, v: u32) {
    b[o..o + 4].copy_from_slice(&v.to_le_bytes());
}
fn w64(b: &mut [u8], o: usize, v: u64) {
    b[o..o + 8].copy_from_slice(&v.to_le_bytes());
}

/// A PE32+ whose .pdata holds one RUNTIME_FUNCTION per start (all share one UNWIND_INFO: version 1, no codes).
fn synthetic_pe() -> Vec<u8> {
    let starts: [(u64, u64); 6] = [
        (MOV, MOV + 6),
        (JMP, JMP + 6),
        (RET, RET + 1),
        (NEXT, NEXT + 3),
        (TABLE, TABLE + 6),
        (OPAQUE, OPAQUE + 2),
    ];
    let mut b = vec![0u8; 0xc00];
    let (lf, opt) = (0x80usize, 0x80 + 24);
    let sec = opt + 240;
    w16(&mut b, 0, 0x5a4d);
    w32(&mut b, 0x3c, lf as u32);
    w32(&mut b, lf, 0x4550);
    let f = lf + 4;
    w16(&mut b, f, 0x8664);
    w16(&mut b, f + 2, 2);
    w16(&mut b, f + 16, 240);
    w16(&mut b, f + 18, 0x2022);
    w16(&mut b, opt, 0x20b);
    w32(&mut b, opt + 16, (TABLE - IMAGE_BASE) as u32);
    w64(&mut b, opt + 24, IMAGE_BASE);
    w32(&mut b, opt + 32, 0x1000);
    w32(&mut b, opt + 36, 0x200);
    w32(&mut b, opt + 56, 0x3000);
    w32(&mut b, opt + 60, 0x400);
    w16(&mut b, opt + 68, 3);
    w32(&mut b, opt + 108, 16);
    w32(&mut b, opt + 112 + 3 * 8, 0x2000);
    w32(&mut b, opt + 112 + 3 * 8 + 4, 12 * starts.len() as u32);
    let mut section = |i: usize, name: &[u8], vs: u32, rva: u32, rs: u32, rp: u32, ch: u32| {
        let s = sec + 40 * i;
        b[s..s + name.len()].copy_from_slice(name);
        w32(&mut b, s + 8, vs);
        w32(&mut b, s + 12, rva);
        w32(&mut b, s + 16, rs);
        w32(&mut b, s + 20, rp);
        w32(&mut b, s + 36, ch);
    };
    section(0, b".text", 0x400, 0x1000, 0x400, 0x400, 0x60000020);
    section(1, b".pdata", 0x200, 0x2000, 0x400, 0x800, 0x40000040);
    let mut text = vec![0xcc; 0x80];
    text[0x00..0x06].copy_from_slice(&[0xb8, 0x01, 0x00, 0x00, 0x00, 0xc3]);
    text[0x10..0x16].copy_from_slice(&[0xe9, 0x00, 0x00, 0x00, 0x00, 0xc3]);
    text[0x20] = 0xc3;
    text[0x21..0x24].copy_from_slice(&[0x31, 0xc0, 0xc3]);
    text[0x40..0x46].copy_from_slice(&[0xe8, 0xbb, 0xff, 0xff, 0xff, 0xc3]); // call MOV; ret: the entry point calls the first start
    text[0x50..0x52].copy_from_slice(&[0x06, 0xc3]);
    b[0x400..0x480].copy_from_slice(&text);
    for (i, &(begin, end)) in starts.iter().enumerate() {
        let o = 0x800 + 12 * i;
        w32(&mut b, o, (begin - IMAGE_BASE) as u32);
        w32(&mut b, o + 4, (end - IMAGE_BASE) as u32);
        w32(&mut b, o + 8, 0x2100);
    }
    b[0x900..0x904].copy_from_slice(&[1, 0, 0, 0]);
    b
}

fn file_offset(va: u64) -> usize {
    (va - IMAGE_BASE - 0x1000 + 0x400) as usize
}

fn orig5_in(data: &[u8], va: u64) -> u64 {
    let o = file_offset(va);
    data[o..o + 5]
        .iter()
        .enumerate()
        .fold(0, |v, (k, &b)| v | (b as u64) << (8 * k))
}

#[test]
fn a_start_that_no_table_names_is_a_candidate_and_the_explicit_one_is_not() {
    let data = synthetic_pe();
    let pe = ss_pe::Pe::parse(&data).unwrap();
    let vas: Vec<u64> = generic_hook_candidates(&pe, &[TABLE], engine_mode(true))
        .unwrap()
        .iter()
        .map(|h| h.va)
        .collect();
    assert!(
        vas.contains(&MOV),
        "a pdata start that the table does not name is a candidate"
    );
    assert!(vas.contains(&NEXT));
    assert!(
        !vas.contains(&TABLE),
        "an explicit hook point is not a candidate of its own"
    );
}

#[test]
fn a_start_with_e9_and_a_function_that_the_next_start_overlaps_are_no_candidates() {
    let data = synthetic_pe();
    let pe = ss_pe::Pe::parse(&data).unwrap();
    let vas: Vec<u64> = generic_hook_candidates(&pe, &[TABLE], engine_mode(true))
        .unwrap()
        .iter()
        .map(|h| h.va)
        .collect();
    assert_eq!(
        vas,
        vec![MOV, NEXT, OPAQUE],
        "only the starts whose 5 bytes are free of e9 and of the next hook point"
    );
}

#[test]
fn the_orig5_of_a_candidate_is_the_five_bytes_of_the_pe() {
    let data = synthetic_pe();
    let pe = ss_pe::Pe::parse(&data).unwrap();
    let c = generic_hook_candidates(&pe, &[TABLE], engine_mode(true)).unwrap();
    assert!(!c.is_empty());
    for h in &c {
        assert_eq!(h.orig5, orig5_in(&data, h.va), "orig5 of {:#x}", h.va);
    }
    let mov = c.iter().find(|h| h.va == MOV).unwrap();
    assert_eq!(mov.orig5, 0x1b8, "b8 01 00 00 00 read little-endian");
}

/// The candidates (`va -> orig5`) of the synthetic PE in the mode of `conf`: the table that main.rs (compile) gets.
fn table(data: &[u8], conf: &Config) -> Vec<(u64, u64)> {
    let pe = ss_pe::Pe::parse(data).unwrap();
    generic_hook_candidates(&pe, &[TABLE], conf.guard_mode())
        .unwrap()
        .iter()
        .map(|h| (h.va, h.orig5))
        .collect()
}

fn with_table(data: &[u8], mut conf: Config) -> Config {
    conf.hook_candidates = table(data, &conf);
    conf
}

/// The engine build's configuration (hybrid, C imports, interpreter fallback), without candidates.
fn base() -> Config {
    let mut c_imports: HashMap<String, String> = HashMap::new();
    c_imports.insert("dummy".into(), "ss_imp_dummy".into());
    Config {
        hybrid_r: Some(0x2000),
        c_imports: Some(c_imports),
        mem_import: Some(("c".into(), "memory".into())),
        interp_fallback: true,
        ..Config::default()
    }
}

fn hybrid_config(data: &[u8]) -> Config {
    with_table(data, base())
}

fn compile_result(data: &[u8], conf: Config) -> Result<Compiled, String> {
    let pe = ss_pe::Pe::parse(data).unwrap();
    let seeds = ss_decode::pdata_seeds(&pe).unwrap();
    compile(data, &seeds, &[], &conf)
}

fn compiled(data: &[u8], conf: Config) -> Compiled {
    compile_result(data, conf).expect("compile")
}

fn uleb(b: &[u8], at: &mut usize) -> usize {
    let (mut v, mut shift) = (0usize, 0);
    loop {
        let x = b[*at];
        *at += 1;
        v |= ((x & 0x7f) as usize) << shift;
        shift += 7;
        if x & 0x80 == 0 {
            return v;
        }
    }
}

fn name(b: &[u8], at: &mut usize) -> String {
    let n = uleb(b, at);
    let s = String::from_utf8(b[*at..*at + n].to_vec()).unwrap();
    *at += n;
    s
}

fn limits(b: &[u8], at: &mut usize) {
    let flag = b[*at];
    *at += 1;
    uleb(b, at);
    if flag & 1 == 1 {
        uleb(b, at);
    }
}

/// The function imports (`module.field`, in index order) and the bodies of the defined functions. The sections are read as the
/// binary format gives them, so a malformed section fails the test.
fn functions(wasm: &[u8]) -> (Vec<String>, Vec<&[u8]>) {
    assert_eq!(&wasm[..8], b"\0asm\x01\0\0\0", "a wasm 1.0 module");
    let (mut imports, mut bodies) = (Vec::new(), Vec::new());
    let mut at = 8;
    while at < wasm.len() {
        let id = wasm[at];
        let mut p = at + 1;
        let size = uleb(wasm, &mut p);
        let end = p + size;
        if id == 2 {
            for _ in 0..uleb(wasm, &mut p) {
                let module = name(wasm, &mut p);
                let field = name(wasm, &mut p);
                let kind = wasm[p];
                p += 1;
                match kind {
                    0 => {
                        uleb(wasm, &mut p);
                        imports.push(format!("{module}.{field}"));
                    }
                    1 => {
                        p += 1;
                        limits(wasm, &mut p);
                    }
                    2 => limits(wasm, &mut p),
                    3 => p += 2,
                    _ => panic!("import kind {kind}"),
                }
            }
        } else if id == 10 {
            for _ in 0..uleb(wasm, &mut p) {
                let len = uleb(wasm, &mut p);
                bodies.push(&wasm[p..p + len]);
                p += len;
            }
        }
        at = end;
    }
    (imports, bodies)
}

/// Whether the function `entry` calls the function import `field` (a `call` with the index of the import in its body).
fn calls_import(wasm: &[u8], entry: u32, field: &str) -> bool {
    let (imports, bodies) = functions(wasm);
    let Some(idx) = imports.iter().position(|n| n.ends_with(&format!(".{field}"))) else {
        return false;
    };
    assert!(idx < 0x80, "the index of {field} is one byte in LEB128");
    let Some(body) = (entry as usize).checked_sub(imports.len()).and_then(|i| bodies.get(i)) else {
        return false;
    };
    body.windows(2).any(|w| w == [0x10, idx as u8])
}

#[test]
fn a_generated_candidate_gets_the_entry_guard_and_the_module_is_wasm() {
    let data = synthetic_pe();
    let c = compiled(&data, hybrid_config(&data));
    assert_eq!(&c.wasm[..4], b"\0asm");
    assert!(c.fidx.contains_key(&MOV), "the candidate is generated");
    assert!(c.report.rows.iter().any(|r| r.status == "ok"));
    assert!(
        calls_import(&c.wasm, c.fidx[&MOV], "ss_hook_target"),
        "the entry of the candidate calls ss_hook_target before its body"
    );
}

#[test]
fn a_candidate_on_a_swap_entry_or_a_pruned_stub_is_guarded_in_front_of_the_stub() {
    let data = synthetic_pe();
    let mut conf = hybrid_config(&data);
    conf.swap_entries = vec![(NEXT, "probe".into())];
    conf.prune_vas = BTreeSet::from([MOV]);
    let c = compiled(&data, conf);
    assert!(
        calls_import(&c.wasm, c.fidx[&NEXT], "ss_swap_probe"),
        "NEXT enters the swap stub"
    );
    assert!(
        calls_import(&c.wasm, c.fidx[&NEXT], "ss_hook_target"),
        "the swap stub of NEXT is guarded"
    );
    assert!(
        calls_import(&c.wasm, c.fidx[&MOV], "ss_hook_target"),
        "the entry of the pruned MOV is guarded"
    );
}

#[test]
fn every_candidate_that_the_module_enters_starts_with_the_guard() {
    let data = synthetic_pe();
    let mut swap = hybrid_config(&data);
    swap.swap_entries = vec![(NEXT, "probe".into())];
    let mut prune = hybrid_config(&data);
    prune.prune_vas = BTreeSet::from([MOV]);
    for conf in [hybrid_config(&data), swap, prune] {
        let c = compiled(&data, conf);
        for (va, _) in table(&data, &base()) {
            let entry = *c
                .fidx
                .get(&va)
                .unwrap_or_else(|| panic!("a candidate {va:#x} has an entry of its own"));
            assert!(
                calls_import(&c.wasm, entry, "ss_hook_target"),
                "a candidate {va:#x} goes through the guard"
            );
        }
    }
}

#[test]
fn a_candidate_is_generated_and_guarded_without_pdata_seeds() {
    let data = synthetic_pe();
    let c = compile(&data, &[], &[], &hybrid_config(&data)).expect("compile");
    for (va, _) in table(&data, &base()) {
        assert!(
            calls_import(&c.wasm, c.fidx[&va], "ss_hook_target"),
            "the candidate {va:#x} is an entry without --pdata"
        );
    }
}

fn guarded_set(c: &Compiled) -> BTreeSet<u64> {
    c.guarded_hook_candidates.iter().copied().collect()
}

/// The table of gen-tables for a hybrid module (`engine_mode(true)`) is the set that its compile guards.
#[test]
fn the_engine_table_of_a_hybrid_module_is_the_set_that_its_compile_guards() {
    let data = synthetic_pe();
    let engine_table: BTreeSet<u64> =
        generic_hook_candidates(&ss_pe::Pe::parse(&data).unwrap(), &[TABLE], engine_mode(true))
            .unwrap()
            .iter()
            .map(|h| h.va)
            .collect();
    assert_eq!(guarded_set(&compiled(&data, hybrid_config(&data))), engine_table);
}

/// gen-tables judges a module by its row in hyb-args.tsv (`engine_mode`), and compile by its arguments (`Config::guard_mode`). The row's arguments are
/// the engine build's (`--hybrid-r`, `--c-imports`, `--interp-fallback`, no list): the mode that compile gets is the one gen-tables uses.
#[test]
fn the_mode_of_a_hyb_args_row_is_the_mode_that_its_compile_gets() {
    let conf = base();
    let (compile, table) = (conf.guard_mode(), engine_mode(true));
    assert_eq!(compile.hybrid, table.hybrid);
    assert_eq!(compile.interp_fallback, table.interp_fallback);
    assert_eq!(compile.hybrid_only.is_none(), table.hybrid_only.is_none());
    let outside = Config {
        hybrid_r: None,
        ..base()
    };
    assert_eq!(outside.guard_mode().hybrid, engine_mode(false).hybrid);
}

/// Without `--hook-points`, a hybrid module still has its candidates: they come from the PE alone (the `.pdata` starts), not from a hook file.
#[test]
fn a_hybrid_module_without_hook_points_has_candidates_and_its_compile_guards_them() {
    let data = synthetic_pe();
    let pe = ss_pe::Pe::parse(&data).unwrap();
    let conf = base();
    let cands = generic_hook_candidates(&pe, &[], conf.guard_mode()).unwrap();
    let want: BTreeSet<u64> = cands.iter().map(|h| h.va).collect();
    assert_eq!(
        want,
        BTreeSet::from([MOV, NEXT, TABLE, OPAQUE]),
        "every start of the module is a candidate: there is no explicit hook point"
    );
    let conf = Config {
        hook_candidates: cands.iter().map(|h| (h.va, h.orig5)).collect(),
        ..base()
    };
    let c = compiled(&data, conf);
    assert_eq!(guarded_set(&c), want);
    for &va in &want {
        assert!(
            calls_import(&c.wasm, c.fidx[&va], "ss_hook_target"),
            "{va:#x} goes through the guard without a hook file"
        );
    }
}

/// A module outside hyb-args.tsv (not hybrid) has no candidate in gen-tables and none in its compile, with or without `--hook-points`.
#[test]
fn a_module_outside_hyb_args_has_no_candidates_in_its_table_or_its_compile() {
    let data = synthetic_pe();
    let pe = ss_pe::Pe::parse(&data).unwrap();
    assert!(generic_hook_candidates(&pe, &[], engine_mode(false))
        .unwrap()
        .is_empty());
    assert!(generic_hook_candidates(&pe, &[TABLE], engine_mode(false))
        .unwrap()
        .is_empty());
    let c = compiled(
        &data,
        Config {
            hybrid_r: None,
            ..base()
        },
    );
    assert!(guarded_set(&c).is_empty());
}

/// A candidate on the entry of an HLE entry is guarded in front of the HLE check, and compiles (dsp, Blend2D: their lists overlap the candidates).
#[test]
fn a_candidate_on_an_hle_entry_is_guarded_in_front_of_the_hle_check() {
    let data = synthetic_pe();
    let mut conf = hybrid_config(&data);
    conf.hle_entries = vec![(NEXT, "probe".into())];
    let c = compiled(&data, conf);
    assert!(
        calls_import(&c.wasm, c.fidx[&NEXT], "ss_hle_probe"),
        "NEXT keeps its HLE check"
    );
    assert!(
        calls_import(&c.wasm, c.fidx[&NEXT], "ss_hook_target"),
        "the entry of the HLE candidate is guarded"
    );
}

#[test]
fn each_configuration_guards_exactly_the_candidates_it_can_guard() {
    let data = synthetic_pe();
    let all = BTreeSet::from([MOV, NEXT, OPAQUE]);
    let only_next = HashSet::from([NEXT]);
    let cases = [
        ("shipping", base(), all.clone()),
        (
            "an opaque start without the fallback",
            Config {
                interp_fallback: false,
                ..base()
            },
            BTreeSet::from([MOV, NEXT]),
        ),
        (
            "a start outside the hybrid-only list",
            Config {
                interp_fallback: false,
                hybrid_only: Some(only_next.clone()),
                ..base()
            },
            BTreeSet::from([NEXT]),
        ),
        (
            "a start outside the list with the fallback",
            Config {
                hybrid_only: Some(only_next.clone()),
                ..base()
            },
            all.clone(),
        ),
        (
            "a module without hybrid mode",
            Config {
                hybrid_r: None,
                ..base()
            },
            BTreeSet::new(),
        ),
    ];
    for (what, conf, want) in cases {
        let conf = with_table(&data, conf);
        let table_set: BTreeSet<u64> = conf.hook_candidates.iter().map(|&(va, _)| va).collect();
        assert_eq!(table_set, want, "{what}: the table has the guardable starts only");
        let c = compiled(&data, conf);
        assert_eq!(guarded_set(&c), want, "{what}");
        for &va in &want {
            assert!(
                calls_import(&c.wasm, c.fidx[&va], "ss_hook_target"),
                "{what}: {va:#x} goes through the guard"
            );
        }
    }
}

/// A candidate that `--prune-list` names and that no kept code reaches (NEXT is a `.pdata` start only) gets its prune stub with the guard, and the table
/// names it: the guarded set is the table (Issue #3428: the overlap of the candidates and the prune list).
#[test]
fn a_pruned_candidate_that_no_kept_code_reaches_is_guarded_by_its_prune_stub() {
    let data = synthetic_pe();
    let mut conf = hybrid_config(&data);
    conf.prune_vas = BTreeSet::from([NEXT]);
    let table_set: BTreeSet<u64> = conf.hook_candidates.iter().map(|&(va, _)| va).collect();
    assert!(table_set.contains(&NEXT), "the table names the pruned start");
    let c = compiled(&data, conf);
    assert_eq!(guarded_set(&c), table_set, "the guarded candidates are the table");
    assert!(
        functions(&c.wasm).0.iter().any(|n| n == "c.ss_prune_stop"),
        "the prune stub of NEXT calls ss_prune_stop"
    );
    assert!(
        calls_import(&c.wasm, c.fidx[&NEXT], "ss_hook_target"),
        "the entry of NEXT is guarded in front of its prune stub"
    );
}

/// A site override (`--site-overrides`) in a candidate: the override is in the body of the candidate, and the entry is still guarded (Issue #3428).
#[test]
fn a_candidate_with_a_site_override_compiles_and_is_guarded() {
    let data = synthetic_pe();
    let mut conf = hybrid_config(&data);
    conf.site_overrides = vec![SiteOverride {
        va: NEXT,
        reg: 0,
        disp: 0,
        expect: 0,
        new: 1,
    }];
    let c = compiled(&data, conf);
    assert!(
        functions(&c.wasm).0.iter().any(|n| n == "c.ss_site_store32"),
        "the override of NEXT is applied in its body"
    );
    assert!(
        calls_import(&c.wasm, c.fidx[&NEXT], "ss_hook_target"),
        "the entry of NEXT is guarded with the override"
    );
}

#[test]
fn a_candidate_outside_the_hybrid_only_list_is_guarded_by_the_interpreter_stub() {
    let data = synthetic_pe();
    let conf = with_table(
        &data,
        Config {
            hybrid_only: Some(HashSet::from([NEXT])),
            ..base()
        },
    );
    let c = compiled(&data, conf);
    assert!(
        calls_import(&c.wasm, c.fidx[&MOV], "ss_hook_target"),
        "MOV enters the interp stub"
    );
    assert!(
        calls_import(&c.wasm, c.fidx[&OPAQUE], "ss_hook_target"),
        "OPAQUE enters the interp stub"
    );
}

#[test]
fn a_candidate_of_a_module_without_hybrid_mode_is_left_out_and_builds() {
    let data = synthetic_pe();
    let conf = with_table(
        &data,
        Config {
            hybrid_r: None,
            ..base()
        },
    );
    assert!(conf.hook_candidates.is_empty(), "no candidate without hybrid mode");
    let c = compiled(&data, conf);
    assert!(
        guarded_set(&c).is_empty(),
        "no candidate has a guard without hybrid mode"
    );
    assert!(!c.wasm.is_empty());
}

#[test]
fn a_function_that_is_no_candidate_has_no_guard() {
    let data = synthetic_pe();
    let c = compiled(&data, hybrid_config(&data));
    assert!(
        !calls_import(&c.wasm, c.fidx[&TABLE], "ss_hook_target"),
        "a start that no hook point names is entered without the guard"
    );
}

const ALLOC_SLOT: u32 = 0x3040; // IAT slot of VirtualAlloc (.idata, RVA 0x3000)
const PROTECT_SLOT: u32 = 0x3048; // IAT slot of VirtualProtect
const VP_CALL: u64 = IMAGE_BASE + 0x1000; // call [VirtualProtect]; ret
const VP_PLAIN: u64 = IMAGE_BASE + 0x1010; // mov eax, 1; ret: calls nothing
const VP_E9: u64 = IMAGE_BASE + 0x1020; // jmp next; call [VirtualProtect]; ret: starts with e9
const VP_OVERLAP: u64 = IMAGE_BASE + 0x1040; // call [VirtualProtect]; ret: the next start lies inside its call
const VP_OVERLAP_NEXT: u64 = IMAGE_BASE + 0x1041; // the 5 bytes after the call's first byte (adc eax, imm32; ret): calls nothing
const ALLOC_CALLER: u64 = IMAGE_BASE + 0x1050; // call [VirtualAlloc]; ret: an import that is not VirtualProtect
const VP_TAIL: u64 = IMAGE_BASE + 0x1060; // jmp [VirtualProtect]: a tail call through the slot

/// The bytes of a `call` (`op` 0x15) or a `jmp` (`op` 0x25) through the IAT slot `slot` (RVA), for the instruction at RVA `at`.
fn through_slot(op: u8, at: u32, slot: u32) -> [u8; 6] {
    let d = (slot as i64 - at as i64 - 6) as i32;
    let d = d.to_le_bytes();
    [0xff, op, d[0], d[1], d[2], d[3]]
}

/// A PE32+ with a KERNEL32 import table (`VirtualAlloc` and `VirtualProtect`, RVA 0x3000, file 0xc00) and a .pdata of the functions of
/// `VP_CALL`..`VP_TAIL`, each one RUNTIME_FUNCTION (the unwind info at RVA 0x2100, version 1 without codes).
fn virtual_protect_pe() -> Vec<u8> {
    let starts: [(u64, u64); 7] = [
        (VP_CALL, VP_CALL + 7),
        (VP_PLAIN, VP_PLAIN + 6),
        (VP_E9, VP_E9 + 12),
        (VP_OVERLAP, VP_OVERLAP + 7),
        (VP_OVERLAP_NEXT, VP_OVERLAP_NEXT + 6),
        (ALLOC_CALLER, ALLOC_CALLER + 7),
        (VP_TAIL, VP_TAIL + 6),
    ];
    let mut b = vec![0u8; 0xe00];
    let (lf, opt) = (0x80usize, 0x80 + 24);
    let sec = opt + 240;
    w16(&mut b, 0, 0x5a4d);
    w32(&mut b, 0x3c, lf as u32);
    w32(&mut b, lf, 0x4550);
    let f = lf + 4;
    w16(&mut b, f, 0x8664);
    w16(&mut b, f + 2, 3);
    w16(&mut b, f + 16, 240);
    w16(&mut b, f + 18, 0x2022);
    w16(&mut b, opt, 0x20b);
    w64(&mut b, opt + 24, IMAGE_BASE);
    w32(&mut b, opt + 32, 0x1000);
    w32(&mut b, opt + 36, 0x200);
    w32(&mut b, opt + 56, 0x4000);
    w32(&mut b, opt + 60, 0x400);
    w16(&mut b, opt + 68, 3);
    w32(&mut b, opt + 108, 16);
    w32(&mut b, opt + 112 + 8, 0x3000);
    w32(&mut b, opt + 112 + 8 + 4, 40);
    w32(&mut b, opt + 112 + 3 * 8, 0x2000);
    w32(&mut b, opt + 112 + 3 * 8 + 4, 12 * starts.len() as u32);
    let mut section = |i: usize, name: &[u8], vs: u32, rva: u32, rs: u32, rp: u32, ch: u32| {
        let s = sec + 40 * i;
        b[s..s + name.len()].copy_from_slice(name);
        w32(&mut b, s + 8, vs);
        w32(&mut b, s + 12, rva);
        w32(&mut b, s + 16, rs);
        w32(&mut b, s + 20, rp);
        w32(&mut b, s + 36, ch);
    };
    section(0, b".text", 0x400, 0x1000, 0x400, 0x400, 0x60000020);
    section(1, b".pdata", 0x200, 0x2000, 0x400, 0x800, 0x40000040);
    section(2, b".idata", 0x200, 0x3000, 0x200, 0xc00, 0x40000040);
    let rva = |va: u64| (va - IMAGE_BASE) as u32;
    let mut text = vec![0xcc; 0x400];
    let at = |va: u64| (va - IMAGE_BASE - 0x1000) as usize;
    let mut put = |va: u64, bytes: &[u8]| text[at(va)..at(va) + bytes.len()].copy_from_slice(bytes);
    put(VP_CALL, &through_slot(0x15, rva(VP_CALL), PROTECT_SLOT));
    put(VP_CALL + 6, &[0xc3]);
    put(VP_PLAIN, &[0xb8, 0x01, 0x00, 0x00, 0x00, 0xc3]);
    put(VP_E9, &[0xe9, 0x00, 0x00, 0x00, 0x00]);
    put(VP_E9 + 5, &through_slot(0x15, rva(VP_E9 + 5), PROTECT_SLOT));
    put(VP_E9 + 11, &[0xc3]);
    put(VP_OVERLAP, &through_slot(0x15, rva(VP_OVERLAP), PROTECT_SLOT));
    put(VP_OVERLAP + 6, &[0xc3]);
    put(ALLOC_CALLER, &through_slot(0x15, rva(ALLOC_CALLER), ALLOC_SLOT));
    put(ALLOC_CALLER + 6, &[0xc3]);
    put(VP_TAIL, &through_slot(0x25, rva(VP_TAIL), PROTECT_SLOT));
    b[0x400..0x800].copy_from_slice(&text);
    for (i, &(begin, end)) in starts.iter().enumerate() {
        let o = 0x800 + 12 * i;
        w32(&mut b, o, (begin - IMAGE_BASE) as u32);
        w32(&mut b, o + 4, (end - IMAGE_BASE) as u32);
        w32(&mut b, o + 8, 0x2100);
    }
    b[0x900..0x904].copy_from_slice(&[1, 0, 0, 0]);
    // The import directory (RVA 0x3000): one descriptor for KERNEL32.dll (no OriginalFirstThunk, so the IAT is read), then the null descriptor.
    w32(&mut b, 0xc00 + 12, 0x3090);
    w32(&mut b, 0xc00 + 16, 0x3040);
    w64(&mut b, 0xc40, 0x30b0);
    w64(&mut b, 0xc48, 0x30c0);
    b[0xc90..0xc90 + 13].copy_from_slice(b"KERNEL32.dll\0");
    b[0xcb2..0xcb2 + 13].copy_from_slice(b"VirtualAlloc\0");
    b[0xcc2..0xcc2 + 15].copy_from_slice(b"VirtualProtect\0");
    b
}

fn vp_candidates(data: &[u8], mode: ss_wasmgen::hooks::GuardMode<'_>) -> Vec<u64> {
    let pe = ss_pe::Pe::parse(data).unwrap();
    virtual_protect_candidates(&pe, &[], mode)
        .unwrap()
        .iter()
        .map(|h| h.va)
        .collect()
}

#[test]
fn a_start_that_calls_or_jumps_through_the_virtual_protect_slot_is_a_candidate() {
    let data = virtual_protect_pe();
    let vas = vp_candidates(&data, engine_mode(true));
    assert!(vas.contains(&VP_CALL), "a call through the IAT slot of VirtualProtect");
    assert!(vas.contains(&VP_TAIL), "a jump through it (a tail call) as well");
}

#[test]
fn an_e9_start_and_a_start_that_the_next_start_overlaps_are_no_virtual_protect_candidates() {
    let data = virtual_protect_pe();
    assert_eq!(
        vp_candidates(&data, engine_mode(true)),
        vec![VP_CALL, VP_TAIL],
        "only the callers whose 5 bytes are free of e9 and of the next start; no start that calls another import or nothing"
    );
}

#[test]
fn every_virtual_protect_candidate_is_a_generic_candidate_with_the_same_orig5() {
    let data = virtual_protect_pe();
    let pe = ss_pe::Pe::parse(&data).unwrap();
    let generic = generic_hook_candidates(&pe, &[], engine_mode(true)).unwrap();
    for h in virtual_protect_candidates(&pe, &[], engine_mode(true)).unwrap() {
        let g = generic
            .iter()
            .find(|g| g.va == h.va)
            .unwrap_or_else(|| panic!("{:#x} is a generic candidate too", h.va));
        assert_eq!(g.orig5, h.orig5, "orig5 of {:#x}", h.va);
        assert_eq!(
            h.orig5,
            orig5_in(&data, h.va),
            "orig5 of {:#x} is the bytes of the PE",
            h.va
        );
    }
}

#[test]
fn a_module_without_a_virtual_protect_import_or_outside_hybrid_mode_has_no_virtual_protect_candidate() {
    let plain = synthetic_pe();
    assert!(vp_candidates(&plain, engine_mode(true)).is_empty(), "no import table");
    let data = virtual_protect_pe();
    assert!(
        vp_candidates(&data, engine_mode(false)).is_empty(),
        "a module without hybrid mode"
    );
}
