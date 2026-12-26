//! Issue #3365: the generic hook candidates of a PE with `--hook-points` (`hooks::generic_hook_candidates`). The PE is synthetic: a .text (RVA 0x1000,
//! file 0x400) whose function starts are the RUNTIME_FUNCTIONs of a .pdata (RVA 0x2000, file 0x800).

use ss_wasmgen::hooks::{generic_hook_candidates, SHIPPING};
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
    let vas: Vec<u64> = generic_hook_candidates(&pe, &[TABLE], SHIPPING)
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
    let vas: Vec<u64> = generic_hook_candidates(&pe, &[TABLE], SHIPPING)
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
    let c = generic_hook_candidates(&pe, &[TABLE], SHIPPING).unwrap();
    assert!(!c.is_empty());
    for h in &c {
        assert_eq!(h.orig5, orig5_in(&data, h.va), "orig5 of {:#x}", h.va);
    }
    let mov = c.iter().find(|h| h.va == MOV).unwrap();
    assert_eq!(mov.orig5, 0x1b8, "b8 01 00 00 00 read little-endian");
}

/// The candidates (`va -> orig5`) of the synthetic PE in the mode of `conf`: the table that gen-tables (`SHIPPING`) or compile gets.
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

/// The table of gen-tables (`SHIPPING`) is the set that the engine build's configuration guards.
#[test]
fn the_shipping_configuration_guards_every_candidate_of_the_table() {
    let data = synthetic_pe();
    let shipping_table: BTreeSet<u64> = generic_hook_candidates(&ss_pe::Pe::parse(&data).unwrap(), &[TABLE], SHIPPING)
        .unwrap()
        .iter()
        .map(|h| h.va)
        .collect();
    assert_eq!(guarded_set(&compiled(&data, hybrid_config(&data))), shipping_table);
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
