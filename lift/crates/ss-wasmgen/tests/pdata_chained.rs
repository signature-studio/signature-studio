//! PIN-04 (Issue #2515): a plugin image whose exception directory has a chained RUNTIME_FUNCTION (UNW_FLAG_CHAININFO: a noncontiguous part of a function, reached
//! by a jump from the primary part) goes through the decoder and the generator. The part is no function start of its own: its parent is the start, the
//! part is decoded through the jump of the primary, and the generator lowers the primary.

use ss_wasmgen::{compile, Config};

const IMAGE_BASE: u64 = 0x40_0000;
const PRIMARY: u64 = IMAGE_BASE + 0x1000;
const PART: u64 = IMAGE_BASE + 0x1020;

fn w16(b: &mut [u8], o: usize, v: u16) {
    b[o..o + 2].copy_from_slice(&v.to_le_bytes());
}
fn w32(b: &mut [u8], o: usize, v: u32) {
    b[o..o + 4].copy_from_slice(&v.to_le_bytes());
}
fn w64(b: &mut [u8], o: usize, v: u64) {
    b[o..o + 8].copy_from_slice(&v.to_le_bytes());
}

/// A PE32+ with .text (RVA 0x1000) and .pdata (RVA 0x2000, file 0x800). The primary [0x1000, 0x1010) jumps to the part [0x1020, 0x1030); its UNWIND_INFO
/// (RVA 0x2100) is the primary's, and the part's (RVA 0x2140) is chained to the primary's RUNTIME_FUNCTION.
fn chained_pe() -> Vec<u8> {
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
    w64(&mut b, opt + 24, IMAGE_BASE);
    w32(&mut b, opt + 32, 0x1000);
    w32(&mut b, opt + 36, 0x200);
    w32(&mut b, opt + 56, 0x3000);
    w32(&mut b, opt + 60, 0x400);
    w16(&mut b, opt + 68, 3);
    w32(&mut b, opt + 108, 16);
    w32(&mut b, opt + 112 + 3 * 8, 0x2000);
    w32(&mut b, opt + 112 + 3 * 8 + 4, 24);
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
    // primary: jmp rel32 to 0x1020 (the next address is 0x1005), then padding
    let mut text = vec![0xcc; 0x40];
    text[0..5].copy_from_slice(&[0xe9, 0x1b, 0x00, 0x00, 0x00]);
    // part: mov eax, 42; ret
    text[0x20..0x26].copy_from_slice(&[0xb8, 0x2a, 0x00, 0x00, 0x00, 0xc3]);
    b[0x400..0x440].copy_from_slice(&text);
    // RUNTIME_FUNCTION of the primary and of the part
    w32(&mut b, 0x800, 0x1000);
    w32(&mut b, 0x804, 0x1010);
    w32(&mut b, 0x808, 0x2100);
    w32(&mut b, 0x80c, 0x1020);
    w32(&mut b, 0x810, 0x1030);
    w32(&mut b, 0x814, 0x2140);
    // UNWIND_INFO of the primary: version 1, no codes
    b[0x900..0x904].copy_from_slice(&[1, 0, 0, 0]);
    // UNWIND_INFO of the part: version 1, UNW_FLAG_CHAININFO (4), no codes, then the primary's RUNTIME_FUNCTION
    b[0x940..0x944].copy_from_slice(&[1 | (4 << 3), 0, 0, 0]);
    w32(&mut b, 0x944, 0x1000);
    w32(&mut b, 0x948, 0x1010);
    w32(&mut b, 0x94c, 0x2100);
    b
}

#[test]
fn the_part_is_no_function_start_and_is_decoded_through_the_jump_of_the_primary() {
    let data = chained_pe();
    let pe = ss_pe::Pe::parse(&data).unwrap();
    assert_eq!(pe.runtime_functions().unwrap().len(), 2);
    assert_eq!(ss_decode::pdata_seeds(&pe).unwrap(), vec![PRIMARY]);
    let a = ss_decode::analyze_with_pdata(&pe).unwrap();
    assert!(
        a.insns.contains_key(&PART),
        "the part is reached by the jump of the primary"
    );
}

#[test]
fn the_primary_with_a_chained_part_is_lowered_and_the_module_is_wasm() {
    let data = chained_pe();
    let pe = ss_pe::Pe::parse(&data).unwrap();
    let seeds = ss_decode::pdata_seeds(&pe).unwrap();
    let conf = Config {
        export_funcs: true,
        ..Config::default()
    };
    let c = compile(&data, &seeds, &[], &conf).expect("compile");
    assert_eq!(&c.wasm[..4], b"\0asm");
    assert!(
        c.fidx.contains_key(&PRIMARY),
        "the primary of the chained entries is a function"
    );
    assert!(
        c.report.rows.iter().any(|r| r.status == "ok"),
        "the primary must be lowered"
    );
}
