//! Issue #2842: a guest trap is named before it stops. The block of an int3 or a ud2 (`Term::Trap`) calls `c.ss_trap_stop(va, kind)` right before its `unreachable`, with the VA of the trapping
//! instruction and the class of the trap (0 interrupt, 1 exception: `ir::TrapKind`). Without the C path (no `c_imports`) the module imports no stop and the trap stays a bare `unreachable`.
use ss_wasmgen::{compile, Config};
use std::collections::HashMap;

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

/// The signed LEB128 of `v` (the operand of i64.const and i32.const).
fn sleb(mut v: i64) -> Vec<u8> {
    let mut out = Vec::new();
    loop {
        let byte = (v & 0x7f) as u8;
        v >>= 7;
        let done = (v == 0 && byte & 0x40 == 0) || (v == -1 && byte & 0x40 != 0);
        out.push(if done { byte } else { byte | 0x80 });
        if done {
            return out;
        }
    }
}

fn contains(hay: &[u8], needle: &[u8]) -> bool {
    hay.windows(needle.len()).any(|w| w == needle)
}

/// The wasm of the function at 0x401000 holding `code`, compiled in the hybrid mode with the C path's imports.
fn compile_hybrid(code: &[u8]) -> Vec<u8> {
    let mut ci: HashMap<String, String> = HashMap::new();
    ci.insert("dummy".into(), "ss_imp_dummy".into());
    let conf = Config {
        hybrid_r: Some(0x2000),
        tls_ctx: Some(0x2000),
        hybrid_x: Some(0x2200),
        hybrid_mx: Some((0x3000, 0x3100)),
        c_imports: Some(ci),
        mem_import: Some(("c".into(), "memory".into())),
        teb: Some(0x1000),
        ..Config::default()
    };
    let comp = compile(&pe(code), &[], &[], &conf).expect("compile");
    assert!(comp.fidx.contains_key(&0x401000), "the trap function is not lowered");
    comp.wasm
}

/// The stop call of a trap at `va` of class `kind` precedes an `unreachable`: `i64.const va`, `i32.const kind`, `call idx` (an unsigned LEB128), `unreachable` (0x00).
fn stop_before_unreachable(wasm: &[u8], va: u64, kind: i64) -> bool {
    let mut pat = vec![0x42];
    pat.extend(sleb(va as i64));
    pat.push(0x41);
    pat.extend(sleb(kind));
    pat.push(0x10);
    wasm.windows(pat.len()).enumerate().any(|(p, w)| {
        if w != pat.as_slice() {
            return false;
        }
        let mut q = p + pat.len();
        while wasm.get(q).is_some_and(|b| b & 0x80 != 0) {
            q += 1;
        }
        wasm.get(q + 1) == Some(&0x00)
    })
}

#[test]
fn an_int3_names_its_va_and_class_before_the_unreachable() {
    let wasm = compile_hybrid(&[0xcc, 0xc3]);
    assert!(contains(&wasm, b"ss_trap_stop"));
    assert!(
        stop_before_unreachable(&wasm, 0x401000, 0),
        "no stop of the interrupt before the unreachable"
    );
}

#[test]
fn a_ud2_names_its_va_and_class_before_the_unreachable() {
    let wasm = compile_hybrid(&[0x0f, 0x0b]);
    assert!(
        stop_before_unreachable(&wasm, 0x401000, 1),
        "no stop of the exception before the unreachable"
    );
}

#[test]
fn without_the_c_path_a_trap_imports_no_stop() {
    let comp = compile(&pe(&[0xcc, 0xc3]), &[], &[], &Config::default()).expect("compile");
    assert!(comp.fidx.contains_key(&0x401000), "the trap function is not lowered");
    assert!(!contains(&comp.wasm, b"ss_trap_stop"));
}
