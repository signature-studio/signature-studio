//! Differential test of the Phase 1 VEX forms (`flags::is_vex_phase1`): VEX.128 and VEX.256 moves, packed and scalar arithmetic, bit logic and `vzeroupper`, and the Phase 2
//! forms (`vmovntps` to memory from a YMM register, `vpslld` by an immediate on an XMM register). One tiny function per instruction (`vmovups ymm0,[rcx]; vmovups ymm1,[rcx+32]; <insn>; vmovups [rdx],ymm0;
//! vmovups [rdx+32],ymm1; ret`) is lowered, run under node on random and special inputs, and compared with the reference (Rust's IEEE operators, bitwise operators and shifts).
//! The upper halves are checked as well: a VEX.128 write zeroes bits 255:128. Skipped (and passing) when node is missing. The last cases check that the forms outside Phase 1
//! (VFMADD231PS, and the EVEX and XOP forms) are still lowered to a trap. The YMM upper halves live in the register block (hybrid_x), so every case is compiled for the hybrid
//! build; a case also checks that the upper halves survive a call, in both directions.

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

/// The hybrid build with the MXCSR window (`hybrid_mx`: the MXCSR at 0x3000, the scratch buffer at 0x3100): the arithmetic forms are checked against the C path's function
/// in `RUN_JS`, which writes the marker 0xa5 into the result slot.
fn conf_mx() -> Config {
    Config {
        hybrid_mx: Some((0x3000, 0x3100)),
        ..conf()
    }
}

/// Runs the export `f_401000` once per 64-byte input (ymm0 at bytes 0..32, ymm1 at 32..64, rcx = 0x10000, rdx = 0x20000, rsp = 0x80000 in the register block) and
/// copies `out` bytes at 0x20000 out per input. The output window is cleared first. A call of the C path (`ss_hyb_mx`) writes the marker 0xa5 into the result slot;
/// the output file `<out>.slow` has one byte per input, 1 if the C path ran for it.
const RUN_JS: &str = "const fs=require('fs');const mem=new WebAssembly.Memory({initial:16});const m=new WebAssembly.Module(fs.readFileSync(process.argv[2]));let slow=0;\
    const imp={c:{memory:mem}};for(const x of WebAssembly.Module.imports(m)){if(x.kind!=='function')continue;imp[x.module]=imp[x.module]||{};imp[x.module][x.name]=x.name==='ss_hyb_mx'?(k,imm)=>{slow=1;u8.fill(0xa5,0x3120,0x3130);}:()=>{throw new Error('unexpected call of '+x.name)};}\
    const i=new WebAssembly.Instance(m,imp);const inp=fs.readFileSync(process.argv[3]);const osz=+process.argv[5];const n=inp.length/64;const u8=new Uint8Array(mem.buffer);const dv=new DataView(mem.buffer);const out=Buffer.alloc(osz*n);const sl=Buffer.alloc(n);dv.setUint32(0x3000,+(process.argv[6]||0),true);\
    for(let k=0;k<n;k++){u8.set(inp.subarray(64*k,64*k+64),0x10000);u8.fill(0,0x20000,0x20000+osz);dv.setBigUint64(0x2020,0x80000n,true);dv.setBigUint64(0x2008,0x10000n,true);dv.setBigUint64(0x2010,0x20000n,true);slow=0;i.exports.f_401000();sl[k]=slow;out.set(u8.subarray(0x20000,0x20000+osz),osz*k);}\
    fs.writeFileSync(process.argv[4],out);fs.writeFileSync(process.argv[4]+'.slow',sl);";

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
    // vpslld by an immediate: the destination is vvvv (xmm0), the source is ModRM.rm (xmm1), the opcode extension /6 is in the reg field
    let mut shift3x = vex(1, 1, 0, 0x72, 0, &[rr(6, 1)]);
    shift3x.push(3);
    v.push(mv(
        "vpslld xmm0,xmm1,3 (immediate, zeroes ymm0 high half)",
        shift3x,
        Box::new(|_a, b| (x128(&shl32(&b[..16], 3)), *b)),
    ));
    let mut shift40x = vex(1, 1, 0, 0x72, 0, &[rr(6, 1)]);
    shift40x.push(40);
    v.push(mv(
        "vpslld xmm0,xmm1,40 (immediate, zero)",
        shift40x,
        Box::new(|_a, b| ([0u8; 32], *b)),
    ));
    v.push(mv(
        "vpslld xmm0,xmm1,31 (largest nonzero shift count)",
        vec![0xc5, 0xf9, 0x72, rr(6, 1), 31],
        Box::new(|_a, b| (x128(&shl32(&b[..16], 31)), *b)),
    ));
    v
}

/// `vpslld`: each 32-bit lane of `a` shifted left by `c`, zero when `c` is 32 or more.
fn shl32(a: &[u8], c: u64) -> Vec<u8> {
    (0..a.len() / 4)
        .flat_map(|l| {
            let x = u32::from_le_bytes(a[4 * l..4 * l + 4].try_into().unwrap());
            (if c < 32 { x << c } else { 0 }).to_le_bytes()
        })
        .collect()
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
    check_reference("direct", &conf(), 0);
}

/// The same forms in the hybrid build with the MXCSR window, in the default state (RC = 0, all exceptions masked), with PE set (0x1fa0, the state the window needs) and
/// clear (0x1f80). The packed forms take the direct lowering (`mx_pk_fast`) in both. The scalar forms take it for the operands in the window; the others call the C
/// path, and their results are the marker (see `check_reference`).
#[test]
fn vex_forms_match_the_reference_under_hybrid_mx() {
    check_reference("hybrid-mx", &conf_mx(), 0x1fa0);
    check_reference("hybrid-mx-pe-clear", &conf_mx(), 0x1f80);
}

fn check_reference(tag: &str, cfg: &Config, mxcsr: u32) {
    if !have("node") {
        eprintln!("SKIPPED node: not installed");
        return;
    }
    let ins = inputs(400);
    let dir = std::env::temp_dir().join(format!("ss-wasmgen-vex-{tag}-{}", std::process::id()));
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
        let comp = match compile(&pe(&[(0, code)]), &[0x401000], &[], cfg) {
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
            .arg(mxcsr.to_string())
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
        let slow = std::fs::read(dir.join("out.bin.slow")).unwrap();
        let mut bad = 0;
        let mut first = String::new();
        for (k, b) in ins.iter().enumerate() {
            let a: [u8; 32] = b[..32].try_into().unwrap();
            let bb: [u8; 32] = b[32..].try_into().unwrap();
            let (w0, w1) = (c.want)(&a, &bb);
            let g = &got[64 * k..64 * k + 64];
            let low_ok = if slow[k] != 0 {
                // the C path's function ran: its result is the marker, the upper half of the VEX.128 destination is zero
                g[..16] == [0xa5; 16] && g[16..32] == [0; 16]
            } else {
                to_int_bits(c.cmp, &g[..32], &w0)
            };
            if !(low_ok && to_int_bits(Cmp::Bits, &g[32..], &w1)) {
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

/// Runs the function at 0x401000 of a compiled module (argv[2]) and prints `TRAP <message>` when it stops at a trapping instruction, `RAN` otherwise.
const TRAP_JS: &str = "const fs=require('fs');const mem=new WebAssembly.Memory({initial:16});const m=new WebAssembly.Module(fs.readFileSync(process.argv[2]));\
     const imp={c:{memory:mem}};for(const x of WebAssembly.Module.imports(m)){if(x.kind!=='function')continue;imp[x.module]=imp[x.module]||{};imp[x.module][x.name]=()=>{throw new Error('unexpected call of '+x.name)};}\
     const i=new WebAssembly.Instance(m,imp);const dv=new DataView(mem.buffer);dv.setBigUint64(0x2008,0x10000n,true);dv.setBigUint64(0x2020,0x80000n,true);\
     try{i.exports.f_401000();console.log('RAN');}catch(e){console.log('TRAP '+e.message);}";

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
    std::fs::write(&js, TRAP_JS).unwrap();
    let o = Command::new("node").arg(&js).arg(&w).output().unwrap();
    let _ = std::fs::remove_dir_all(&dir);
    let out = String::from_utf8_lossy(&o.stdout);
    assert!(
        out.starts_with("TRAP"),
        "expected a trap, got: {out} {}",
        String::from_utf8_lossy(&o.stderr)
    );
}

/// `vmovntps` (the non-temporal store) is a plain store here: VEX.256 `[rdx],ymm0` writes the 32 bytes of ymm0. The output window is cleared before each run, so the bytes
/// that are not stored stay zero.
/// See `docs/vex-phase2-2847.md` for the scope of Phase 2a.
#[test]
fn vmovntps_stores_the_register() {
    if !have("node") {
        eprintln!("SKIPPED node: not installed");
        return;
    }
    let ins = inputs(64);
    let dir = std::env::temp_dir().join(format!("ss-wasmgen-vex-movnt-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let flat: Vec<u8> = ins.iter().flatten().copied().collect();
    let inp = dir.join("in.bin");
    std::fs::write(&inp, &flat).unwrap();
    let js = dir.join("run.cjs");
    std::fs::write(&js, RUN_JS).unwrap();
    let mut code: Vec<u8> = Vec::new();
    code.extend_from_slice(&[0xc5, 0xfc, 0x10, 0x01]); // vmovups ymm0,[rcx]
    code.extend_from_slice(&[0xc5, 0xfc, 0x10, 0x49, 0x20]); // vmovups ymm1,[rcx+32]
    code.extend_from_slice(&vex(1, 0, 1, 0x2b, 0, &[0x02])); // vmovntps [rdx],ymm0
    code.push(0xc3);
    let comp = compile(&pe(&[(0, code)]), &[0x401000], &[], &conf()).expect("compile");
    assert!(
        comp.fidx.contains_key(&0x401000),
        "the function with vmovntps is not lowered"
    );
    let w = dir.join("t.wasm");
    std::fs::write(&w, &comp.wasm).unwrap();
    let outp = dir.join("out.bin");
    let o = Command::new("node")
        .arg(&js)
        .arg(&w)
        .arg(&inp)
        .arg(&outp)
        .arg("64")
        .output()
        .unwrap();
    assert!(
        o.status.success(),
        "node: {}",
        String::from_utf8_lossy(&o.stderr).lines().next().unwrap_or("")
    );
    let got = std::fs::read(&outp).unwrap();
    let mut bad = 0;
    for (k, b) in ins.iter().enumerate() {
        let mut want = [0u8; 64];
        want[..32].copy_from_slice(&b[..32]);
        if got[64 * k..64 * k + 64] != want {
            bad += 1;
        }
    }
    let _ = std::fs::remove_dir_all(&dir);
    assert!(bad == 0, "vmovntps: {bad} of {} inputs differ", ins.len());
}

/// The EVEX and XOP forms are outside Phase 1 as well (`flags::is_vex_phase1` requires VEX): each is compiled to `unreachable`, and the run stops there.
#[test]
fn evex_and_xop_still_trap() {
    if !have("node") {
        eprintln!("SKIPPED node: not installed");
        return;
    }
    let dir = std::env::temp_dir().join(format!("ss-wasmgen-evex-xop-trap-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let js = dir.join("run.cjs");
    std::fs::write(&js, TRAP_JS).unwrap();
    let forms: [(&str, &[u8]); 2] = [
        ("vmovaps zmm0,zmm1 (EVEX)", &[0x62, 0xf1, 0x7c, 0x48, 0x28, 0xc1]),
        ("vprotb xmm0,xmm1,xmm2 (XOP)", &[0x8f, 0xe9, 0x70, 0x90, 0xc2]),
    ];
    for (name, insn) in forms {
        let mut code: Vec<u8> = Vec::new();
        code.extend_from_slice(&[0xc5, 0xfc, 0x10, 0x01]); // vmovups ymm0,[rcx]
        code.extend_from_slice(insn);
        code.push(0xc3);
        let comp =
            compile(&pe(&[(0, code)]), &[0x401000], &[], &conf()).unwrap_or_else(|e| panic!("{name}: compile: {e}"));
        let w = dir.join("t.wasm");
        std::fs::write(&w, &comp.wasm).unwrap();
        let o = Command::new("node").arg(&js).arg(&w).output().unwrap();
        let out = String::from_utf8_lossy(&o.stdout);
        assert!(
            out.starts_with("TRAP"),
            "{name}: expected a trap, got: {out} {}",
            String::from_utf8_lossy(&o.stderr)
        );
    }
    let _ = std::fs::remove_dir_all(&dir);
}

/// The Phase 2 mnemonics outside the forms of the #2842 report stay `unreachable`: `vmovntps` to memory from an XMM register, and `vpslld` by a YMM count or by an XMM
/// count (register or memory), or on a YMM register by an immediate.
#[test]
fn phase2_mnemonics_outside_the_report_still_trap() {
    if !have("node") {
        eprintln!("SKIPPED node: not installed");
        return;
    }
    let dir = std::env::temp_dir().join(format!("ss-wasmgen-phase2-trap-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let js = dir.join("run.cjs");
    std::fs::write(&js, TRAP_JS).unwrap();
    let forms: Vec<(&str, Vec<u8>)> = vec![
        ("vmovntps [rdx],xmm1 (VEX.128)", vex(1, 0, 0, 0x2b, 0, &[0x0a])),
        (
            "vpslld ymm0,ymm1,3 (VEX.256 immediate)",
            vex(1, 1, 1, 0x72, 0, &[rr(6, 1), 3]),
        ),
        (
            "vpslld xmm0,xmm1,xmm2 (count register)",
            vex(1, 1, 0, 0xf2, 1, &[rr(0, 2)]),
        ),
        (
            "vpslld xmm0,xmm1,[rcx+32] (count in memory)",
            vex(1, 1, 0, 0xf2, 1, &mrcx(0, 0x20)),
        ),
    ];
    for (name, insn) in forms {
        let mut code: Vec<u8> = Vec::new();
        code.extend_from_slice(&[0xc5, 0xfc, 0x10, 0x01]); // vmovups ymm0,[rcx]
        code.extend_from_slice(&insn);
        code.push(0xc3);
        let comp =
            compile(&pe(&[(0, code)]), &[0x401000], &[], &conf()).unwrap_or_else(|e| panic!("{name}: compile: {e}"));
        assert!(
            comp.report.stats.trapped_vex.contains_key(&0x401004),
            "{name}: the function is not lowered with a trapped site at the instruction (after the 4-byte vmovups)"
        );
        let w = dir.join("t.wasm");
        std::fs::write(&w, &comp.wasm).unwrap();
        let o = Command::new("node").arg(&js).arg(&w).output().unwrap();
        let out = String::from_utf8_lossy(&o.stdout);
        assert!(
            out.starts_with("TRAP"),
            "{name}: expected a trap, got: {out} {}",
            String::from_utf8_lossy(&o.stderr)
        );
    }
    let _ = std::fs::remove_dir_all(&dir);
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

/// The arithmetic forms under a closed MXCSR window (RC = 1: the direct lowering is not exact for that state): each computes its lanes in the C path's function,
/// so the result is the marker 0xa5 that `RUN_JS` writes, as the SSE forms' results are (the C path rounds with the MXCSR of the run). The VEX.128 upper half is zero.
#[test]
fn vex_arithmetic_under_a_closed_window_takes_the_c_path() {
    if !have("node") {
        eprintln!("SKIPPED node: not installed");
        return;
    }
    // (form, encoding, 256-bit, offset of the result in the output: ymm0 at 0, ymm1 at 32)
    let forms: [(&str, Vec<u8>, bool, usize); 6] = [
        ("vaddps xmm0,xmm0,xmm1", vex(1, 0, 0, 0x58, 0, &[rr(0, 1)]), false, 0),
        ("vmulpd ymm0,ymm0,ymm1", vex(1, 1, 1, 0x59, 0, &[rr(0, 1)]), true, 0),
        (
            "vdivps ymm1,ymm0,ymm1 (destination = src2)",
            vex(1, 0, 1, 0x5e, 0, &[rr(1, 1)]),
            true,
            32,
        ),
        ("vsubss xmm0,xmm0,xmm1", vex(1, 2, 0, 0x5c, 0, &[rr(0, 1)]), false, 0),
        ("vdivsd xmm0,xmm0,xmm1", vex(1, 3, 0, 0x5e, 0, &[rr(0, 1)]), false, 0),
        ("vmulss xmm0,xmm0,xmm1", vex(1, 2, 0, 0x59, 0, &[rr(0, 1)]), false, 0),
    ];
    let ins = inputs(16);
    let dir = std::env::temp_dir().join(format!("ss-wasmgen-vex-rc-{}", std::process::id()));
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
    for (name, insn, wide, dst) in &forms {
        let mut code: Vec<u8> = Vec::new();
        code.extend_from_slice(&[0xc5, 0xfc, 0x10, 0x01]); // vmovups ymm0,[rcx]
        code.extend_from_slice(&[0xc5, 0xfc, 0x10, 0x49, 0x20]); // vmovups ymm1,[rcx+32]
        code.extend_from_slice(insn);
        code.extend_from_slice(&[0xc5, 0xfc, 0x11, 0x02]); // vmovups [rdx],ymm0
        code.extend_from_slice(&[0xc5, 0xfc, 0x11, 0x4a, 0x20]); // vmovups [rdx+32],ymm1
        code.push(0xc3);
        let comp = match compile(&pe(&[(0, code)]), &[0x401000], &[], &conf_mx()) {
            Ok(x) => x,
            Err(e) => {
                failures.push(format!("{name}: compile: {e}"));
                continue;
            }
        };
        if !comp.fidx.contains_key(&0x401000) {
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
            .arg("64")
            .arg("16256") // 0x3f80: RC = 1, all exceptions masked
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
        let mut want = [0xa5u8; 32];
        if !*wide {
            want[16..].fill(0);
        }
        let at = |k: usize| &got[64 * k + dst..64 * k + dst + 32];
        let bad = (0..ins.len()).filter(|&k| at(k) != want).count();
        if bad > 0 {
            failures.push(format!(
                "{name}: {bad} of {} inputs differ; first got {:02x?}",
                ins.len(),
                at(0)
            ));
        }
    }
    let _ = std::fs::remove_dir_all(&dir);
    assert!(failures.is_empty(), "\n{}", failures.join("\n"));
}

/// Lane-0 operands of the scalar forms: every pair of the special values of the width (zeros, denormals, the smallest and largest normals, ordinary numbers, infinities,
/// NaNs); the other lanes are random, so the bits above the low lane are checked too.
fn scalar_inputs(dbl: bool) -> Vec<[u8; 64]> {
    let f32s: [u32; 13] = [
        0,
        0x8000_0000,
        1,
        0x007f_ffff,
        0x0080_0000,
        0x3f80_0000,
        0x4049_0fdb,
        0x7f7f_ffff,
        0x7f80_0000,
        0xff80_0000,
        0x7fc0_0000,
        0x3e80_0000,
        0x3380_0000,
    ];
    let f64s: [u64; 13] = [
        0,
        1 << 63,
        1,
        0x000f_ffff_ffff_ffff,
        0x0010_0000_0000_0000,
        0x3ff0_0000_0000_0000,
        0x4009_21fb_5444_2d18,
        0x7fef_ffff_ffff_ffff,
        0x7ff0_0000_0000_0000,
        0xfff0_0000_0000_0000,
        0x7ff8_0000_0000_0000,
        0x3fe0_0000_0000_0000,
        0x3c90_0000_0000_0000,
    ];
    let mut s = 0x2545_f491_4f6c_dd1du64;
    let mut out = Vec::new();
    for a in 0..13 {
        for b in 0..13 {
            let mut x = [0u8; 64];
            for l in 0..8 {
                x[8 * l..8 * l + 8].copy_from_slice(&rng(&mut s).to_le_bytes());
            }
            if dbl {
                x[..8].copy_from_slice(&f64s[a].to_le_bytes());
                x[32..40].copy_from_slice(&f64s[b].to_le_bytes());
            } else {
                x[..4].copy_from_slice(&f32s[a].to_le_bytes());
                x[32..36].copy_from_slice(&f32s[b].to_le_bytes());
            }
            out.push(x);
        }
    }
    out
}

/// The scalar arithmetic VEX forms take the guard and the windows of their SSE forms (`mx_arith`): in every MXCSR state, FTZ and DAZ set and PE clear included, the low
/// 128 bits of `vaddss xmm0,xmm0,xmm1` equal those of `addss xmm0,xmm1` for every input, and a C path call (the marker) happens for the same inputs in both.
#[test]
fn vex_scalar_arithmetic_matches_the_sse_form_in_every_mxcsr_state() {
    if !have("node") {
        eprintln!("SKIPPED node: not installed");
        return;
    }
    // (name, VEX form, SSE form of the same operation, 64-bit lanes)
    let forms: [(&str, Vec<u8>, Vec<u8>, bool); 8] = [
        (
            "add ss",
            vex(1, 2, 0, 0x58, 0, &[rr(0, 1)]),
            vec![0xf3, 0x0f, 0x58, rr(0, 1)],
            false,
        ),
        (
            "sub ss",
            vex(1, 2, 0, 0x5c, 0, &[rr(0, 1)]),
            vec![0xf3, 0x0f, 0x5c, rr(0, 1)],
            false,
        ),
        (
            "mul ss",
            vex(1, 2, 0, 0x59, 0, &[rr(0, 1)]),
            vec![0xf3, 0x0f, 0x59, rr(0, 1)],
            false,
        ),
        (
            "div ss",
            vex(1, 2, 0, 0x5e, 0, &[rr(0, 1)]),
            vec![0xf3, 0x0f, 0x5e, rr(0, 1)],
            false,
        ),
        (
            "add sd",
            vex(1, 3, 0, 0x58, 0, &[rr(0, 1)]),
            vec![0xf2, 0x0f, 0x58, rr(0, 1)],
            true,
        ),
        (
            "sub sd",
            vex(1, 3, 0, 0x5c, 0, &[rr(0, 1)]),
            vec![0xf2, 0x0f, 0x5c, rr(0, 1)],
            true,
        ),
        (
            "mul sd",
            vex(1, 3, 0, 0x59, 0, &[rr(0, 1)]),
            vec![0xf2, 0x0f, 0x59, rr(0, 1)],
            true,
        ),
        (
            "div sd",
            vex(1, 3, 0, 0x5e, 0, &[rr(0, 1)]),
            vec![0xf2, 0x0f, 0x5e, rr(0, 1)],
            true,
        ),
    ];
    // MXCSR: FTZ and DAZ with PE set and clear, the default with PE clear and set, RC = 1 (the closed window)
    let states: [u32; 5] = [0x9fe0, 0x9f80, 0x1f80, 0x1fa0, 0x3fa0];
    let dir = std::env::temp_dir().join(format!("ss-wasmgen-vex-sse-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let inp = dir.join("in.bin");
    let js = dir.join("run.cjs");
    std::fs::write(&js, RUN_JS).unwrap();
    let mut failures: Vec<String> = Vec::new();
    for (name, vex_insn, sse_insn, dbl) in &forms {
        let ins = scalar_inputs(*dbl);
        let flat: Vec<u8> = ins.iter().flatten().copied().collect();
        std::fs::write(&inp, &flat).unwrap();
        let mut wasm = Vec::new();
        for (tag, insn) in [("vex", vex_insn), ("sse", sse_insn)] {
            let mut code: Vec<u8> = Vec::new();
            code.extend_from_slice(&[0xc5, 0xfc, 0x10, 0x01]); // vmovups ymm0,[rcx]
            code.extend_from_slice(&[0xc5, 0xfc, 0x10, 0x49, 0x20]); // vmovups ymm1,[rcx+32]
            code.extend_from_slice(insn);
            code.extend_from_slice(&[0xc5, 0xfc, 0x11, 0x02]); // vmovups [rdx],ymm0
            code.push(0xc3);
            let comp = compile(&pe(&[(0, code)]), &[0x401000], &[], &conf_mx()).expect("compile");
            if !comp.fidx.contains_key(&0x401000) {
                failures.push(format!("{name} {tag}: not lowered"));
                continue;
            }
            let w = dir.join(format!("{tag}.wasm"));
            std::fs::write(&w, &comp.wasm).unwrap();
            wasm.push(w);
        }
        if wasm.len() != 2 {
            continue;
        }
        for mx in states {
            let mut outs = Vec::new();
            for w in &wasm {
                let outp = dir.join("out.bin");
                let o = Command::new("node")
                    .arg(&js)
                    .arg(w)
                    .arg(&inp)
                    .arg(&outp)
                    .arg("16")
                    .arg(mx.to_string())
                    .output()
                    .unwrap();
                if !o.status.success() {
                    failures.push(format!(
                        "{name} mxcsr {mx:#x}: node: {}",
                        String::from_utf8_lossy(&o.stderr).lines().next().unwrap_or("")
                    ));
                    break;
                }
                outs.push(std::fs::read(&outp).unwrap());
            }
            if outs.len() != 2 {
                continue;
            }
            let bad: Vec<usize> = (0..ins.len())
                .filter(|&k| outs[0][16 * k..16 * k + 16] != outs[1][16 * k..16 * k + 16])
                .collect();
            if let Some(&k) = bad.first() {
                failures.push(format!(
                    "{name} mxcsr {mx:#x}: {} of {} inputs differ; first in {:02x?}: vex {:02x?} sse {:02x?}",
                    bad.len(),
                    ins.len(),
                    &ins[k][..16],
                    &outs[0][16 * k..16 * k + 16],
                    &outs[1][16 * k..16 * k + 16]
                ));
            }
        }
    }
    let _ = std::fs::remove_dir_all(&dir);
    assert!(failures.is_empty(), "\n{}", failures.join("\n"));
}

/// The arithmetic forms are lowered in the build with the C part's thread-local register page (`tls_ctx`, where YH is read through `__tls_base`), and under the window.
#[test]
fn vex_arithmetic_lowers_with_the_tls_register_page() {
    let mut code: Vec<u8> = vec![0xc5, 0xfc, 0x10, 0x01]; // vmovups ymm0,[rcx]
    code.extend_from_slice(&vex(1, 0, 1, 0x58, 0, &[rr(0, 1)])); // vaddps ymm0,ymm0,ymm1
    code.push(0xc3);
    let mut ci: HashMap<String, String> = HashMap::new();
    ci.insert("dummy".into(), "ss_imp_dummy".into());
    let cfg = Config {
        hybrid_r: Some(0x2000),
        tls_ctx: Some(0x2000),
        hybrid_x: Some(0x2200),
        hybrid_mx: Some((0x3000, 0x3100)),
        c_imports: Some(ci),
        mem_import: Some(("c".into(), "memory".into())),
        teb: Some(0x1000),
        ..Config::default()
    };
    let comp = compile(&pe(&[(0, code)]), &[0x401000], &[], &cfg).expect("compile");
    assert!(
        comp.fidx.contains_key(&0x401000),
        "the function with VEX arithmetic is not lowered"
    );
}
