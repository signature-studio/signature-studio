//! Issue #2913: a VEX, EVEX or XOP instruction outside Phase 1 that stays trapped is recorded in `LowerStats::trapped_vex` by its VA, with its form (the encoding, the
//! mnemonic and the register width in bits). A Phase 1 form is lowered and recorded nowhere.
use ss_wasmgen::{compile, Config};
use std::collections::{BTreeMap, HashMap};

fn w16(b: &mut [u8], o: usize, v: u16) {
    b[o..o + 2].copy_from_slice(&v.to_le_bytes());
}
fn w32(b: &mut [u8], o: usize, v: u32) {
    b[o..o + 4].copy_from_slice(&v.to_le_bytes());
}
fn w64(b: &mut [u8], o: usize, v: u64) {
    b[o..o + 8].copy_from_slice(&v.to_le_bytes());
}

/// A minimal PE32+ with .text (the code at RVA 0x1000) and .pdata (one function), image base 0x400000.
fn pe(code: &[u8]) -> Vec<u8> {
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
    w32(&mut b, opt + 16, 0x1000);
    w64(&mut b, opt + 24, 0x400000);
    w32(&mut b, opt + 32, 0x1000);
    w32(&mut b, opt + 36, 0x200);
    w32(&mut b, opt + 56, 0x3000);
    w32(&mut b, opt + 60, 0x400);
    w16(&mut b, opt + 68, 3);
    w32(&mut b, opt + 108, 16);
    w32(&mut b, opt + 112 + 3 * 8, 0x2000);
    w32(&mut b, opt + 112 + 3 * 8 + 4, 12);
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
    b[0x400..0x400 + code.len()].copy_from_slice(code);
    w32(&mut b, 0x800, 0x1000);
    w32(&mut b, 0x804, 0x1000 + code.len() as u32);
    w32(&mut b, 0x808, 0x2100);
    b[0x900..0x904].copy_from_slice(&[1, 0, 0, 0]);
    b
}

/// The trapped sites of the function at 0x401000 holding `code`, compiled for the hybrid build (as vex_forms.rs).
fn sites(code: &[u8]) -> BTreeMap<u64, String> {
    let conf = Config {
        hybrid_r: Some(0x2000),
        hybrid_x: Some(0x2200),
        c_imports: Some(HashMap::new()),
        mem_import: Some(("c".into(), "memory".into())),
        ..Config::default()
    };
    let comp = compile(&pe(code), &[], &[], &conf).expect("compile");
    assert!(comp.fidx.contains_key(&0x401000), "the function is not lowered");
    comp.report.stats.trapped_vex
}

#[test]
fn a_vex_form_outside_phase1_is_recorded_by_va_and_form() {
    // vpshufb xmm0,xmm1,xmm2 (VEX.128, 0F38)
    let s = sites(&[0xc4, 0xe2, 0x71, 0x00, 0xc2, 0xc3]);
    assert_eq!(s.len(), 1);
    assert_eq!(s.get(&0x401000).map(String::as_str), Some("VEX vpshufb 128"));
}

#[test]
fn an_evex_form_is_recorded_by_va_and_form() {
    // vpaddd zmm0,zmm1,zmm2 (EVEX.512, 0F)
    let s = sites(&[0x62, 0xf1, 0x75, 0x48, 0xfe, 0xc2, 0xc3]);
    assert_eq!(s.get(&0x401000).map(String::as_str), Some("EVEX vpaddd 512"));
}

#[test]
fn an_xop_form_is_recorded_by_va_and_form() {
    // vpperm xmm0,xmm1,xmm2,xmm3 (XOP map 8, opcode A3, the fourth register in imm8[7:4])
    let s = sites(&[0x8f, 0xe8, 0x70, 0xa3, 0xc2, 0x30, 0xc3]);
    assert_eq!(s.get(&0x401000).map(String::as_str), Some("XOP vpperm 128"));
}

#[test]
fn each_trapped_site_is_recorded_once_by_va_in_ascending_order() {
    let code = [
        0xc4, 0xe2, 0x75, 0x00, 0xc2, // vpshufb ymm0,ymm1,ymm2 at 0x401000
        0x62, 0xf1, 0x75, 0x48, 0xfe, 0xc2, // vpaddd zmm0,zmm1,zmm2 at 0x401005
        0x8f, 0xe8, 0x70, 0xa3, 0xc2, 0x30, // vpperm xmm0,xmm1,xmm2,xmm3 at 0x40100b
        0xc3,
    ];
    let s = sites(&code);
    let got: Vec<(u64, &str)> = s.iter().map(|(va, form)| (*va, form.as_str())).collect();
    assert_eq!(
        got,
        vec![
            (0x401000, "VEX vpshufb 256"),
            (0x401005, "EVEX vpaddd 512"),
            (0x40100b, "XOP vpperm 128"),
        ]
    );
}

#[test]
fn a_general_purpose_register_gives_the_width_when_no_vector_register_does() {
    // andn eax,ecx,edx (BMI1, VEX.LZ.0F38)
    let s = sites(&[0xc4, 0xe2, 0x70, 0xf2, 0xc2, 0xc3]);
    assert_eq!(s.get(&0x401000).map(String::as_str), Some("VEX andn 32"));
}

#[test]
fn a_form_without_a_register_operand_omits_its_width() {
    // vzeroall (VEX.256, no operand; not a Phase 1 form)
    let s = sites(&[0xc5, 0xfc, 0x77, 0xc3]);
    assert_eq!(s.get(&0x401000).map(String::as_str), Some("VEX vzeroall"));
}

#[test]
fn a_phase1_form_is_lowered_and_recorded_nowhere() {
    // vaddps xmm0,xmm1,xmm2 (VEX.128, Phase 1)
    let s = sites(&[0xc5, 0xf0, 0x58, 0xc2, 0xc3]);
    assert!(s.is_empty(), "a Phase 1 form is recorded: {s:?}");
}

#[test]
fn a_phase2a_form_is_lowered_and_recorded_nowhere() {
    // vmovntps [rdx],ymm0 (VEX.256), then vpslld xmm0,xmm1,3 (VEX.128 with an immediate): the two forms of #2847
    let s = sites(&[0xc5, 0xfc, 0x2b, 0x02, 0xc5, 0xf9, 0x72, 0xf1, 0x03, 0xc3]);
    assert!(s.is_empty(), "a Phase 2a form is recorded: {s:?}");
}

#[test]
fn a_vpslld_outside_phase2a_is_recorded_by_va_and_form() {
    // vpslld ymm0,ymm1,3 (VEX.256 with an immediate: the YMM form is not in Phase 2a)
    let s = sites(&[0xc5, 0xfd, 0x72, 0xf1, 0x03, 0xc3]);
    assert_eq!(s.get(&0x401000).map(String::as_str), Some("VEX vpslld 256"));
}
