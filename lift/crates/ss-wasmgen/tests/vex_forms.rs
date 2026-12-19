//! Differential test of the Phase 1 VEX forms (`flags::is_vex_phase1`): VEX.128 and VEX.256 moves, packed and scalar arithmetic, bit logic and `vzeroupper`. One tiny function per
//! instruction (`vmovups ymm0,[rcx]; vmovups ymm1,[rcx+32]; <insn>; vmovups [rdx],ymm0; vmovups [rdx+32],ymm1; ret`) is lowered, run under node on random and special inputs,
//! and compared with the reference (Rust's IEEE operators and bitwise operators). The upper halves are checked as well: a VEX.128 write zeroes bits 255:128. Skipped (and
//! passing) when node is missing. The last case checks that a form outside Phase 1 (VFMADD231PS) is still lowered to a trap. The YMM upper halves live in the register
//! block (hybrid_x), so every case is compiled for the hybrid build; a case also checks that the upper halves survive a call, in both directions.

use ss_wasmgen::{compile, Config};
use std::collections::HashMap;
use std::io::Write;
use std::process::Command;

/// The hybrid build: the register block R (0x2000), FL, X (0x2200) and YH (0x2400) are in the linear memory `c.memory`, single-threaded (no `__tls_base`).
fn conf() -> Config {
    Config {
        export_funcs: true,
        hybrid_r: Some(0x2000),
        hybrid_x: Some(0x2200),
        c_imports: Some(HashMap::new()),
        mem_import: Some(("c".into(), "memory".into())),
        ..Config::default()
    }
}

/// Runs the export `f_401000` once per 64-byte input (ymm0 at bytes 0..32, ymm1 at 32..64, rcx = 0x10000, rdx = 0x20000, rsp = 0x80000 in the register block) and
/// copies `out` bytes at 0x20000 out per input. The output window is cleared first.
const RUN_JS: &str = "const fs=require('fs');const mem=new WebAssembly.Memory({initial:16});const m=new WebAssembly.Module(fs.readFileSync(process.argv[2]));\
    const imp={c:{memory:mem}};for(const x of WebAssembly.Module.imports(m)){if(x.kind!=='function')continue;imp[x.module]=imp[x.module]||{};imp[x.module][x.name]=()=>{throw new Error('unexpected call of '+x.name)};}\
    const i=new WebAssembly.Instance(m,imp);const inp=fs.readFileSync(process.argv[3]);const osz=+process.argv[5];const n=inp.length/64;const u8=new Uint8Array(mem.buffer);const dv=new DataView(mem.buffer);const out=Buffer.alloc(osz*n);\
    for(let k=0;k<n;k++){u8.set(inp.subarray(64*k,64*k+64),0x10000);u8.fill(0,0x20000,0x20000+osz);dv.setBigUint64(0x2020,0x80000n,true);dv.setBigUint64(0x2008,0x10000n,true);dv.setBigUint64(0x2010,0x20000n,true);i.exports.f_401000();out.set(u8.subarray(0x20000,0x20000+osz),osz*k);}\
    fs.writeFileSync(process.argv[4],out);";

fn w16(b: &mut [u8], o: usize, v: u16) {
    b[o..o + 2].copy_from_slice(&v.to_le_bytes());
}
fn w32(b: &mut [u8], o: usize, v: u32) {
    b[o..o + 4].copy_from_slice(&v.to_le_bytes());
}
fn w64(b: &mut [u8], o: usize, v: u64) {
    b[o..o + 8].copy_from_slice(&v.to_le_bytes());
}

/// A minimal PE32+ with .text (the functions at RVA 0x1000 + their offset) and .pdata (one entry per function), image base 0x400000.
fn pe(funcs: &[(usize, Vec<u8>)]) -> Vec<u8> {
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
    w32(&mut b, opt + 112 + 3 * 8 + 4, 12 * funcs.len() as u32);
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
    for (k, (off, code)) in funcs.iter().enumerate() {
        b[0x400 + off..0x400 + off + code.len()].copy_from_slice(code);
        w32(&mut b, 0x800 + 12 * k, 0x1000 + *off as u32);
        w32(&mut b, 0x800 + 12 * k + 4, 0x1000 + (*off + code.len()) as u32);
        w32(&mut b, 0x800 + 12 * k + 8, 0x2100);
    }
    b[0x900..0x904].copy_from_slice(&[1, 0, 0, 0]);
    b
}

fn have(tool: &str) -> bool {
    Command::new(tool).arg("--version").output().is_ok()
}

/// A three-byte VEX prefix (C4) with R, X, B clear (registers 0..7 only), the opcode and the ModRM bytes (and displacement) that follow it.
fn vex(map: u8, pp: u8, l: u8, op: u8, vvvv: u8, modrm: &[u8]) -> Vec<u8> {
    let mut v = vec![0xc4, 0xe0 | map, ((!vvvv & 0xf) << 3) | (l << 2) | pp, op];
    v.extend_from_slice(modrm);
    v
}

/// ModRM register-register form: reg field `r`, rm field `m`.
fn rr(r: u8, m: u8) -> u8 {
    0xc0 | (r << 3) | m
}

/// ModRM with [rcx + disp8] and reg field `r`.
fn mrcx(r: u8, disp: u8) -> [u8; 2] {
    [0x40 | (r << 3) | 1, disp]
}

#[derive(Clone, Copy, PartialEq)]
enum Cmp {
    Bits,
    F32,
    F64,
}

type Want = Box<dyn Fn(&[u8; 32], &[u8; 32]) -> ([u8; 32], [u8; 32])>;
type F32Op = fn(f32, f32) -> f32;
type F64Op = fn(f64, f64) -> f64;
type ByteOp = fn(u8, u8) -> u8;

struct Case {
    name: &'static str,
    insn: Vec<u8>,
    cmp: Cmp,
    want: Want,
}

fn lanes32(a: &[u8], b: &[u8], f: F32Op) -> Vec<u8> {
    (0..a.len() / 4)
        .flat_map(|l| {
            let x = f32::from_le_bytes(a[4 * l..4 * l + 4].try_into().unwrap());
            let y = f32::from_le_bytes(b[4 * l..4 * l + 4].try_into().unwrap());
            f(x, y).to_bits().to_le_bytes()
        })
        .collect()
}

fn lanes64(a: &[u8], b: &[u8], f: F64Op) -> Vec<u8> {
    (0..a.len() / 8)
        .flat_map(|l| {
            let x = f64::from_le_bytes(a[8 * l..8 * l + 8].try_into().unwrap());
            let y = f64::from_le_bytes(b[8 * l..8 * l + 8].try_into().unwrap());
            f(x, y).to_bits().to_le_bytes()
        })
        .collect()
}

fn bitw(a: &[u8], b: &[u8], f: ByteOp) -> Vec<u8> {
    a.iter().zip(b).map(|(&x, &y)| f(x, y)).collect()
}

/// The 16-byte low half of `a` with its low element replaced by `v` (scalar operations keep the other elements of src1).
fn scalar(a: &[u8], v: &[u8]) -> Vec<u8> {
    let mut o = a.to_vec();
    o[..v.len()].copy_from_slice(v);
    o
}

fn pad(v: &[u8]) -> [u8; 32] {
    let mut o = [0u8; 32];
    o[..v.len()].copy_from_slice(v);
    o
}

/// The result of a VEX.128 packed operation: the low half, the high half zero.
fn x128(v: &[u8]) -> [u8; 32] {
    pad(v)
}

/// The result of a VEX.256 operation: `lo` and `hi` both as computed.
fn y256(v: &[u8]) -> [u8; 32] {
    let mut o = [0u8; 32];
    o.copy_from_slice(&v[..32]);
    o
}

fn cases() -> Vec<Case> {
    let mut v: Vec<Case> = Vec::new();
    // moves: VEX.256 register and load forms, VEX.128 register and load forms (the high half of ymm0 becomes zero)
    let mv = |name: &'static str, insn: Vec<u8>, want: Want| Case {
        name,
        insn,
        cmp: Cmp::Bits,
        want,
    };
    v.push(mv(
        "vmovaps ymm0,ymm1",
        vex(1, 0, 1, 0x28, 0, &[rr(0, 1)]),
        Box::new(|_a, b| (*b, *b)),
    ));
    v.push(mv(
        "vmovups ymm0,[rcx+32]",
        vex(1, 0, 1, 0x10, 0, &mrcx(0, 0x20)),
        Box::new(|_a, b| (*b, *b)),
    ));
    v.push(mv(
        "vmovupd ymm1,ymm0",
        vex(1, 1, 1, 0x10, 0, &[rr(1, 0)]),
        Box::new(|a, _b| (*a, *a)),
    ));
    v.push(mv(
        "vmovapd ymm0,ymm1",
        vex(1, 1, 1, 0x28, 0, &[rr(0, 1)]),
        Box::new(|_a, b| (*b, *b)),
    ));
    v.push(mv(
        "vmovdqa ymm0,ymm1",
        vex(1, 1, 1, 0x6f, 0, &[rr(0, 1)]),
        Box::new(|_a, b| (*b, *b)),
    ));
    v.push(mv(
        "vmovdqu ymm0,ymm1",
        vex(1, 2, 1, 0x6f, 0, &[rr(0, 1)]),
        Box::new(|_a, b| (*b, *b)),
    ));
    v.push(mv(
        "vmovups xmm0,xmm1 (zeroes ymm0 high half)",
        vex(1, 0, 0, 0x10, 0, &[rr(0, 1)]),
        Box::new(|_a, b| (x128(&b[..16]), *b)),
    ));
    v.push(mv(
        "vmovaps xmm0,[rcx+32] (zeroes ymm0 high half)",
        vex(1, 0, 0, 0x28, 0, &mrcx(0, 0x20)),
        Box::new(|_a, b| (x128(&b[..16]), *b)),
    ));
    v.push(mv(
        "vmovups xmm1,xmm0 (ymm1 high half zeroed)",
        vex(1, 0, 0, 0x10, 0, &[rr(1, 0)]),
        Box::new(|a, _b| (*a, x128(&a[..16]))),
    ));
    // scalar moves: VEX.128, the high half is zeroed
    v.push(mv(
        "vmovss xmm0,xmm0,xmm1",
        vex(1, 2, 0, 0x10, 0, &[rr(0, 1)]),
        Box::new(|a, b| (x128(&scalar(&a[..16], &b[..4])), *b)),
    ));
    v.push(mv(
        "vmovsd xmm0,xmm0,xmm1",
        vex(1, 3, 0, 0x10, 0, &[rr(0, 1)]),
        Box::new(|a, b| (x128(&scalar(&a[..16], &b[..8])), *b)),
    ));
    v.push(mv(
        "vmovsd xmm0,[rcx+32]",
        vex(1, 3, 0, 0x10, 0, &mrcx(0, 0x20)),
        Box::new(|_a, b| (x128(&b[..8]), *b)),
    ));
    // packed arithmetic, bit logic: ymm0 = ymm0 op ymm1 (VEX.256), xmm0 = xmm0 op xmm1 (VEX.128)
    let f32ops: [(&'static str, u8, F32Op); 4] = [
        ("add", 0x58, |x, y| x + y),
        ("sub", 0x5c, |x, y| x - y),
        ("mul", 0x59, |x, y| x * y),
        ("div", 0x5e, |x, y| x / y),
    ];
    let f64ops: [(&'static str, u8, F64Op); 4] = [
        ("add", 0x58, |x, y| x + y),
        ("sub", 0x5c, |x, y| x - y),
        ("mul", 0x59, |x, y| x * y),
        ("div", 0x5e, |x, y| x / y),
    ];
    for (name, op, f) in f32ops {
        let f2 = f;
        v.push(Case {
            name: Box::leak(format!("vp{name}s ymm0,ymm0,ymm1").into_boxed_str()),
            insn: vex(1, 0, 1, op, 0, &[rr(0, 1)]),
            cmp: Cmp::F32,
            want: Box::new(move |a, b| (y256(&lanes32(a, b, f2)), *b)),
        });
        let f3 = f;
        v.push(Case {
            name: Box::leak(format!("v{name}ps xmm0,xmm0,xmm1").into_boxed_str()),
            insn: vex(1, 0, 0, op, 0, &[rr(0, 1)]),
            cmp: Cmp::F32,
            want: Box::new(move |a, b| (x128(&lanes32(&a[..16], &b[..16], f3)), *b)),
        });
        let f4 = f;
        v.push(Case {
            name: Box::leak(format!("v{name}ss xmm0,xmm0,xmm1").into_boxed_str()),
            insn: vex(1, 2, 0, op, 0, &[rr(0, 1)]),
            cmp: Cmp::F32,
            want: Box::new(move |a, b| {
                let r = lanes32(&a[..4], &b[..4], f4);
                (x128(&scalar(&a[..16], &r)), *b)
            }),
        });
    }
    for (name, op, f) in f64ops {
        let f2 = f;
        v.push(Case {
            name: Box::leak(format!("v{name}pd ymm0,ymm0,ymm1").into_boxed_str()),
            insn: vex(1, 1, 1, op, 0, &[rr(0, 1)]),
            cmp: Cmp::F64,
            want: Box::new(move |a, b| (y256(&lanes64(a, b, f2)), *b)),
        });
        let f3 = f;
        v.push(Case {
            name: Box::leak(format!("v{name}pd xmm0,xmm0,xmm1").into_boxed_str()),
            insn: vex(1, 1, 0, op, 0, &[rr(0, 1)]),
            cmp: Cmp::F64,
            want: Box::new(move |a, b| (x128(&lanes64(&a[..16], &b[..16], f3)), *b)),
        });
        let f4 = f;
        v.push(Case {
            name: Box::leak(format!("v{name}sd xmm0,xmm0,xmm1").into_boxed_str()),
            insn: vex(1, 3, 0, op, 0, &[rr(0, 1)]),
            cmp: Cmp::F64,
            want: Box::new(move |a, b| {
                let r = lanes64(&a[..8], &b[..8], f4);
                (x128(&scalar(&a[..16], &r)), *b)
            }),
        });
    }
    // the destination is also the second source: the old value is read
    v.push(Case {
        name: "vaddps ymm1,ymm0,ymm1 (destination = src2)",
        insn: vex(1, 0, 1, 0x58, 0, &[rr(1, 1)]),
        cmp: Cmp::F32,
        want: Box::new(|a, b| (*a, y256(&lanes32(a, b, |x, y| x + y)))),
    });
    // a memory second source (lo and hi halves)
    v.push(Case {
        name: "vmulps ymm0,ymm0,[rcx+32]",
        insn: vex(1, 0, 1, 0x59, 0, &mrcx(0, 0x20)),
        cmp: Cmp::F32,
        want: Box::new(|a, b| (y256(&lanes32(a, b, |x, y| x * y)), *b)),
    });
    v.push(Case {
        name: "vdivpd xmm0,xmm0,[rcx+32]",
        insn: vex(1, 1, 0, 0x5e, 0, &mrcx(0, 0x20)),
        cmp: Cmp::F64,
        want: Box::new(|a, b| (x128(&lanes64(&a[..16], &b[..16], |x, y| x / y)), *b)),
    });
    let bit: [(&'static str, u8, u8, ByteOp); 8] = [
        ("vxorps", 0, 0x57, |x, y| x ^ y),
        ("vxorpd", 1, 0x57, |x, y| x ^ y),
        ("vandps", 0, 0x54, |x, y| x & y),
        ("vandpd", 1, 0x54, |x, y| x & y),
        ("vorps", 0, 0x56, |x, y| x | y),
        ("vorpd", 1, 0x56, |x, y| x | y),
        ("vpxor", 1, 0xef, |x, y| x ^ y),
        ("vpor", 1, 0xeb, |x, y| x | y),
    ];
    for (name, pp, op, f) in bit {
        v.push(Case {
            name: Box::leak(format!("{name} ymm0,ymm0,ymm1").into_boxed_str()),
            insn: vex(1, pp, 1, op, 0, &[rr(0, 1)]),
            cmp: Cmp::Bits,
            want: Box::new(move |a, b| (y256(&bitw(a, b, f)), *b)),
        });
        v.push(Case {
            name: Box::leak(format!("{name} xmm1,xmm0,xmm1 (zeroes ymm1 high half)").into_boxed_str()),
            insn: vex(1, pp, 0, op, 0, &[rr(1, 1)]),
            cmp: Cmp::Bits,
            want: Box::new(move |a, b| (*a, x128(&bitw(&a[..16], &b[..16], f)))),
        });
    }
    // vpand: the 256-bit form (AVX2) is lowered as well, with the same operation on both halves
    v.push(Case {
        name: "vpand ymm0,ymm0,ymm1",
        insn: vex(1, 1, 1, 0xdb, 0, &[rr(0, 1)]),
        cmp: Cmp::Bits,
        want: Box::new(|a, b| (y256(&bitw(a, b, |x, y| x & y)), *b)),
    });
    // vzeroupper: bits 255:128 of every YMM register are zeroed, bits 127:0 are kept
    v.push(Case {
        name: "vzeroupper",
        insn: vec![0xc5, 0xf8, 0x77],
        cmp: Cmp::Bits,
        want: Box::new(|a, b| (x128(&a[..16]), x128(&b[..16]))),
    });
    v
}

fn to_int_bits(c: Cmp, a: &[u8], b: &[u8]) -> bool {
    match c {
        Cmp::Bits => a == b,
        Cmp::F32 => a.chunks(4).zip(b.chunks(4)).all(|(x, y)| {
            let (x, y) = (
                u32::from_le_bytes(x.try_into().unwrap()),
                u32::from_le_bytes(y.try_into().unwrap()),
            );
            x == y || (f32::from_bits(x).is_nan() && f32::from_bits(y).is_nan())
        }),
        Cmp::F64 => a.chunks(8).zip(b.chunks(8)).all(|(x, y)| {
            let (x, y) = (
                u64::from_le_bytes(x.try_into().unwrap()),
                u64::from_le_bytes(y.try_into().unwrap()),
            );
            x == y || (f64::from_bits(x).is_nan() && f64::from_bits(y).is_nan())
        }),
    }
}

fn rng(s: &mut u64) -> u64 {
    *s ^= *s << 13;
    *s ^= *s >> 7;
    *s ^= *s << 17;
    *s
}

/// 64-byte inputs: ymm0 (bytes 0..32) and ymm1 (bytes 32..64); half of the 8-byte words are special values (zeros, infinities, NaNs, denormals, the
/// rounding edges of the integer conversions).
fn inputs(n: usize) -> Vec<[u8; 64]> {
    let specials: [u64; 12] = [
        0,
        1 << 63,
        0x3ff0000000000000,
        0xbff0000000000000,
        0x7ff0000000000000,
        0xfff0000000000000,
        0x7ff8000000000000,
        0xfff8000000000001,
        0x000fffffffffffff,
        0x0010000000000000,
        0x4024000000000000,
        0x3f80000000000000,
    ];
    let mut s = 0x9e3779b97f4a7c15u64;
    (0..n)
        .map(|_| {
            let mut b = [0u8; 64];
            for l in 0..8 {
                let x = rng(&mut s);
                let w = if x.is_multiple_of(2) {
                    specials[(rng(&mut s) % specials.len() as u64) as usize]
                } else {
                    rng(&mut s)
                };
                b[8 * l..8 * l + 8].copy_from_slice(&w.to_le_bytes());
            }
            b
        })
        .collect()
}

#[test]
fn vex_forms_match_the_reference() {
    if !have("node") {
        eprintln!("SKIPPED node: not installed");
        return;
    }
    let ins = inputs(400);
    let dir = std::env::temp_dir().join(format!("ss-wasmgen-vex-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let mut flat: Vec<u8> = Vec::new();
    for b in &ins {
        flat.extend_from_slice(b);
    }
    let inp = dir.join("in.bin");
    std::fs::write(&inp, &flat).unwrap();
    let js = dir.join("run.cjs");
    std::fs::write(&js, RUN_JS).unwrap();
    let mut failures: Vec<String> = Vec::new();
    let all = cases();
    for c in &all {
        let mut code: Vec<u8> = Vec::new();
        code.extend_from_slice(&[0xc5, 0xfc, 0x10, 0x01]); // vmovups ymm0,[rcx]
        code.extend_from_slice(&[0xc5, 0xfc, 0x10, 0x49, 0x20]); // vmovups ymm1,[rcx+32]
        code.extend_from_slice(&c.insn);
        code.extend_from_slice(&[0xc5, 0xfc, 0x11, 0x02]); // vmovups [rdx],ymm0
        code.extend_from_slice(&[0xc5, 0xfc, 0x11, 0x4a, 0x20]); // vmovups [rdx+32],ymm1
        code.push(0xc3);
        let comp = match compile(&pe(&[(0, code)]), &[0x401000], &[], &conf()) {
            Ok(x) => x,
            Err(e) => {
                failures.push(format!("{}: compile: {e}", c.name));
                continue;
            }
        };
        if !comp.fidx.contains_key(&0x401000) {
            let row = comp.report.rows.iter().find(|r| r.va == 0x401000);
            failures.push(format!(
                "{}: not lowered: {:?} {:?}",
                c.name,
                row.map(|r| &r.status),
                row.map(|r| &r.direct)
            ));
            continue;
        }
        let w = dir.join("t.wasm");
        std::fs::write(&w, &comp.wasm).unwrap();
        if have("wasm-validate") {
            let o = Command::new("wasm-validate").arg(&w).output().unwrap();
            if !o.status.success() {
                failures.push(format!(
                    "{}: wasm-validate: {}",
                    c.name,
                    String::from_utf8_lossy(&o.stderr).lines().next().unwrap_or("")
                ));
                continue;
            }
        }
        let outp = dir.join("out.bin");
        let o = Command::new("node")
            .arg(&js)
            .arg(&w)
            .arg(&inp)
            .arg(&outp)
            .arg("64")
            .output()
            .unwrap();
        if !o.status.success() {
            failures.push(format!(
                "{}: node: {}",
                c.name,
                String::from_utf8_lossy(&o.stderr).lines().next().unwrap_or("")
            ));
            continue;
        }
        let got = std::fs::read(&outp).unwrap();
        let mut bad = 0;
        let mut first = String::new();
        for (k, b) in ins.iter().enumerate() {
            let a: [u8; 32] = b[..32].try_into().unwrap();
            let bb: [u8; 32] = b[32..].try_into().unwrap();
            let (w0, w1) = (c.want)(&a, &bb);
            let g = &got[64 * k..64 * k + 64];
            if !(to_int_bits(c.cmp, &g[..32], &w0) && to_int_bits(Cmp::Bits, &g[32..], &w1)) {
                bad += 1;
                if first.is_empty() {
                    first = format!("in {:02x?} want {:02x?} {:02x?} got {:02x?}", b, w0, w1, g);
                }
            }
        }
        if bad > 0 {
            failures.push(format!(
                "{}: {bad} of {} inputs differ; first: {first}",
                c.name,
                ins.len()
            ));
        }
    }
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::io::stdout().flush();
    eprintln!(
        "vex_forms: {} instruction forms x {} inputs compared with the reference",
        all.len(),
        ins.len()
    );
    assert!(failures.is_empty(), "\n{}", failures.join("\n"));
}

/// A form outside Phase 1 (VFMADD231PS, FMA) is still compiled to `unreachable`: the run stops there.
#[test]
fn vex_outside_phase1_still_traps() {
    if !have("node") {
        eprintln!("SKIPPED node: not installed");
        return;
    }
    let dir = std::env::temp_dir().join(format!("ss-wasmgen-vex-trap-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let mut code: Vec<u8> = Vec::new();
    code.extend_from_slice(&[0xc5, 0xfc, 0x10, 0x01]); // vmovups ymm0,[rcx]
    code.extend_from_slice(&vex(2, 1, 0, 0xb8, 0, &[rr(0, 1)])); // vfmadd231ps xmm0,xmm0,xmm1
    code.push(0xc3);
    let comp = compile(&pe(&[(0, code)]), &[0x401000], &[], &conf()).expect("compile");
    let w = dir.join("t.wasm");
    std::fs::write(&w, &comp.wasm).unwrap();
    let js = dir.join("run.cjs");
    std::fs::write(
        &js,
        "const fs=require('fs');const mem=new WebAssembly.Memory({initial:16});const m=new WebAssembly.Module(fs.readFileSync(process.argv[2]));\
         const imp={c:{memory:mem}};for(const x of WebAssembly.Module.imports(m)){if(x.kind!=='function')continue;imp[x.module]=imp[x.module]||{};imp[x.module][x.name]=()=>{throw new Error('unexpected call of '+x.name)};}\
         const i=new WebAssembly.Instance(m,imp);const dv=new DataView(mem.buffer);dv.setBigUint64(0x2008,0x10000n,true);dv.setBigUint64(0x2020,0x80000n,true);\
         try{i.exports.f_401000();console.log('RAN');}catch(e){console.log('TRAP '+e.message);}",
    )
    .unwrap();
    let o = Command::new("node").arg(&js).arg(&w).output().unwrap();
    let _ = std::fs::remove_dir_all(&dir);
    let out = String::from_utf8_lossy(&o.stdout);
    assert!(
        out.starts_with("TRAP"),
        "expected a trap, got: {out} {}",
        String::from_utf8_lossy(&o.stderr)
    );
}

/// The upper halves survive a call in both directions. F loads ymm0, calls G and stores ymm0 after the call. G stores the caller's ymm0 (both halves) to
/// [rdx+64] first, then either loads ymm0 from [rcx+32] (a 256-bit write that the caller must see) or runs `vzeroupper` (that zeroes the caller's upper half).
#[test]
fn vex_upper_halves_survive_calls() {
    if !have("node") {
        eprintln!("SKIPPED node: not installed");
        return;
    }
    let dir = std::env::temp_dir().join(format!("ss-wasmgen-vex-call-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let ins = inputs(200);
    let mut flat: Vec<u8> = Vec::new();
    for b in &ins {
        flat.extend_from_slice(b);
    }
    let inp = dir.join("in.bin");
    std::fs::write(&inp, &flat).unwrap();
    let js = dir.join("run.cjs");
    std::fs::write(&js, RUN_JS).unwrap();
    let mut f: Vec<u8> = vec![0xc5, 0xfc, 0x10, 0x01]; // vmovups ymm0,[rcx]
    f.push(0xe8); // call G at 0x100; the call ends at offset 9
    f.extend_from_slice(&(0x100i32 - 9).to_le_bytes());
    f.extend_from_slice(&[0xc5, 0xfc, 0x11, 0x02, 0xc3]); // vmovups [rdx],ymm0; ret
    let store = [0xc5, 0xfc, 0x11, 0x42, 0x40]; // vmovups [rdx+64],ymm0
    let mut g_write: Vec<u8> = store.to_vec();
    g_write.extend_from_slice(&[0xc5, 0xfc, 0x10, 0x41, 0x20, 0xc3]); // vmovups ymm0,[rcx+32]; ret
    let mut g_zero: Vec<u8> = store.to_vec();
    g_zero.extend_from_slice(&[0xc5, 0xf8, 0x77, 0xc3]); // vzeroupper; ret
    let mut failures: Vec<String> = Vec::new();
    for (name, g) in [("callee writes ymm0", g_write), ("callee runs vzeroupper", g_zero)] {
        let comp = match compile(&pe(&[(0, f.clone()), (0x100, g)]), &[0x401000, 0x401100], &[], &conf()) {
            Ok(x) => x,
            Err(e) => {
                failures.push(format!("{name}: compile: {e}"));
                continue;
            }
        };
        if !comp.fidx.contains_key(&0x401000) || !comp.fidx.contains_key(&0x401100) {
            failures.push(format!("{name}: not lowered"));
            continue;
        }
        let w = dir.join("t.wasm");
        std::fs::write(&w, &comp.wasm).unwrap();
        let outp = dir.join("out.bin");
        let o = Command::new("node")
            .arg(&js)
            .arg(&w)
            .arg(&inp)
            .arg(&outp)
            .arg("96")
            .output()
            .unwrap();
        if !o.status.success() {
            failures.push(format!(
                "{name}: node: {}",
                String::from_utf8_lossy(&o.stderr).lines().next().unwrap_or("")
            ));
            continue;
        }
        let got = std::fs::read(&outp).unwrap();
        let mut bad = 0;
        let mut first = String::new();
        for (k, b) in ins.iter().enumerate() {
            let g = &got[96 * k..96 * k + 96];
            // F stores the ymm0 that G left: the caller's low half, and the upper half G wrote (or zero after vzeroupper)
            let mut want_first = [0u8; 32];
            if name == "callee writes ymm0" {
                want_first.copy_from_slice(&b[32..64]);
            } else {
                want_first[..16].copy_from_slice(&b[..16]);
            }
            let want_store = &b[..32];
            if g[..32] != want_first || g[32..64] != [0u8; 32] || g[64..96] != *want_store {
                bad += 1;
                if first.is_empty() {
                    first = format!("in {:02x?} got {:02x?}", b, g);
                }
            }
        }
        if bad > 0 {
            failures.push(format!("{name}: {bad} of {} inputs differ; first: {first}", ins.len()));
        }
    }
    let _ = std::fs::remove_dir_all(&dir);
    assert!(failures.is_empty(), "\n{}", failures.join("\n"));
}
