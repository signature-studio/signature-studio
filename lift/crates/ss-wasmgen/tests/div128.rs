//! 128/64-bit division of DIV r64 and IDIV r64 (`divu128` / `divs128` in ss-wasmgen). The lowered wasm runs in node and every outcome
//! (quotient and remainder, or the trap where #DE is raised) is compared with Rust's u128 / i128 arithmetic.

use ss_wasmgen::{compile, Config};
use std::collections::HashMap;
use std::process::Command;

/// (hi, lo, d): the dividend hi:lo and the divisor d, as 64-bit patterns.
type Case = (u64, u64, u64);
/// (quotient, remainder), or None where #DE is raised.
type Outcome = Option<(u64, u64)>;

const DIV_RCX: [u8; 7] = [0x48, 0xf7, 0xf1, 0x49, 0x89, 0x11, 0xc3]; // div rcx; mov [r9], rdx; ret
const IDIV_RCX: [u8; 7] = [0x48, 0xf7, 0xf9, 0x49, 0x89, 0x11, 0xc3]; // idiv rcx; mov [r9], rdx; ret

fn w16(b: &mut [u8], o: usize, v: u16) {
    b[o..o + 2].copy_from_slice(&v.to_le_bytes());
}
fn w32(b: &mut [u8], o: usize, v: u32) {
    b[o..o + 4].copy_from_slice(&v.to_le_bytes());
}
fn w64(b: &mut [u8], o: usize, v: u64) {
    b[o..o + 8].copy_from_slice(&v.to_le_bytes());
}

/// A PE32+ with the functions of `funcs` (RVA 0x1000 + offset each) in .text.
fn pe(funcs: &[(u32, &[u8])]) -> Vec<u8> {
    let mut b = vec![0u8; 0x1000];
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
    w32(&mut b, opt + 112 + 3 * 8 + 4, (funcs.len() * 12) as u32);
    let mut section = |i: usize, name: &[u8], vs: u32, rva: u32, rs: u32, rp: u32, ch: u32| {
        let s = sec + 40 * i;
        b[s..s + name.len()].copy_from_slice(name);
        w32(&mut b, s + 8, vs);
        w32(&mut b, s + 12, rva);
        w32(&mut b, s + 16, rs);
        w32(&mut b, s + 20, rp);
        w32(&mut b, s + 36, ch);
    };
    section(0, b".text", 0x600, 0x1000, 0x600, 0x400, 0x60000020);
    section(1, b".pdata", 0x200, 0x2000, 0x400, 0xa00, 0x40000040);
    for (idx, (off, code)) in funcs.iter().enumerate() {
        let p = 0x400 + *off as usize;
        b[p..p + code.len()].copy_from_slice(code);
        w32(&mut b, 0xa00 + idx * 12, 0x1000 + *off);
        w32(&mut b, 0xa00 + idx * 12 + 4, 0x1000 + *off + code.len() as u32);
        w32(&mut b, 0xa00 + idx * 12 + 8, 0x2100);
    }
    b[0xb00..0xb04].copy_from_slice(&[1, 0, 0, 0]);
    b
}

fn have(tool: &str) -> bool {
    Command::new(tool).arg("--version").output().is_ok()
}

fn hyb_conf() -> Config {
    Config {
        hybrid_r: Some(0x2000),
        tls_ctx: true,
        hybrid_x: Some(0x2200),
        c_imports: Some(HashMap::new()),
        mem_import: Some(("c".into(), "memory".into())),
        ..Config::default()
    }
}

/// Unsigned reference: #DE when d == 0 or the quotient needs more than 64 bits.
fn ref_div(&(hi, lo, d): &Case) -> Outcome {
    if d == 0 {
        return None;
    }
    let n = ((hi as u128) << 64) | lo as u128;
    let q = u64::try_from(n / d as u128).ok()?;
    Some((q, (n % d as u128) as u64))
}

/// Signed reference: #DE when d == 0 or the quotient (truncated toward zero) is outside the i64 range.
fn ref_idiv(&(hi, lo, d): &Case) -> Outcome {
    let n = (((hi as u128) << 64) | lo as u128) as i128;
    let d = d as i64 as i128;
    let q = i64::try_from(n.checked_div(d)?).ok()?;
    let r = n - q as i128 * d;
    Some((q as u64, r as i64 as u64))
}

struct Rng(u64);

impl Rng {
    fn next_u64(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }
    /// A random value with a random number of significant bits (1 to 64).
    fn bits(&mut self) -> u64 {
        let l = 1 + self.next_u64() % 64;
        self.next_u64() >> (64 - l)
    }
}

/// Operands built from extreme 32-bit digits: the quotient digit estimates of the division by two digits need correction there.
fn digit_cases(r: &mut Rng, n: usize) -> Vec<Case> {
    const EXTREME: [u64; 7] = [0, 1, 2, 0x7fff_ffff, 0x8000_0000, 0xffff_fffe, 0xffff_ffff];
    fn digit(r: &mut Rng) -> u64 {
        if r.next_u64().is_multiple_of(3) {
            r.next_u64() & 0xffff_ffff
        } else {
            EXTREME[(r.next_u64() % EXTREME.len() as u64) as usize]
        }
    }
    let mut v = Vec::with_capacity(n);
    for _ in 0..n {
        let d = ((digit(r) << 32) | digit(r)).max(1);
        let hi = match r.next_u64() % 3 {
            0 => d - 1,
            1 => ((digit(r) << 32) | digit(r)) % d,
            _ => (digit(r) << 32) | digit(r),
        };
        v.push((hi, (digit(r) << 32) | digit(r), d));
    }
    v
}

fn unsigned_cases() -> Vec<Case> {
    let mut v: Vec<Case> = vec![
        (0, 0, 1),
        (0, 5, 0),
        (1, 0, 2),
        (1, 0, 1),
        (0, u64::MAX, 1),
        (0, u64::MAX, u64::MAX),
        (u64::MAX - 1, u64::MAX, u64::MAX),
        (1, 0, 0x8000_0000_0000_0000),
        (0x8000_0000_0000_0000, 0, 0x8000_0000_0000_0001),
        (0x7fff_ffff_ffff_ffff, u64::MAX, 0x8000_0000_0000_0000),
        (0x1234, 0x5678, 1),
        (3, 0, 0xffff_ffff_0000_0001),
        (0xffff_ffff, 0, 0x1_0000_0000),
    ];
    let mut r = Rng(0x9e37_79b9_7f4a_7c15);
    for _ in 0..3000 {
        let d = r.bits().max(1);
        let hi = match r.next_u64() % 8 {
            0 => d - 1,
            1 => d,
            2 => r.next_u64(),
            _ => r.next_u64() % d,
        };
        v.push((hi, r.next_u64(), d));
    }
    v.extend(digit_cases(&mut r, 3000));
    v
}

fn signed_cases() -> Vec<Case> {
    let mut v: Vec<Case> = vec![
        (0, 0, 1),
        (0, 1 << 63, 1),
        (u64::MAX, 1 << 63, 1),
        (u64::MAX, (1 << 63) - 1, 1),
        (0, (1 << 63) - 1, 1),
        (0, 1 << 63, u64::MAX),
        (u64::MAX, 1 << 63, u64::MAX),
        (1, 0, (-2i64) as u64),
        (1, 2, (-2i64) as u64),
        (1 << 62, 0, 1 << 63),
        (1 << 62, 0, (1 << 63) - 1),
        (u64::MAX, u64::MAX, u64::MAX),
        (0, 7, 2),
        (u64::MAX, u64::MAX - 6, 2),
        (0, 5, 0),
        (u64::MAX, u64::MAX, 0),
        (1, 0, 0),
    ];
    let mut r = Rng(0x2545_f491_4f6c_dd1d);
    for _ in 0..3000 {
        let mag = r.bits().max(1);
        let d = if r.next_u64().is_multiple_of(2) {
            mag as i64
        } else {
            (mag as i64).wrapping_neg()
        };
        let dd = d as i128;
        // n = q * d + rem with |rem| < |d|, the quotient near the i64 limits in a quarter of the cases
        let q: i128 = match r.next_u64() % 8 {
            0 => i64::MAX as i128,
            1 => i64::MIN as i128,
            2 => i64::MAX as i128 + 1,
            3 => i64::MIN as i128 - 1,
            _ => r.next_u64() as i64 as i128,
        };
        let rem = (r.next_u64() as i128) % (2 * dd.abs()) - dd.abs();
        let n = q * dd + rem;
        v.push(((n >> 64) as u64, n as u64, d as u64));
    }
    for _ in 0..1000 {
        let d = r.bits();
        v.push((r.next_u64(), r.next_u64(), d));
    }
    v.extend(
        digit_cases(&mut r, 2000)
            .into_iter()
            .map(|(h, l, d)| (h, l, if h & 1 == 0 { d } else { d.wrapping_neg() })),
    );
    v
}

/// Runs `code` (a function at 0x401000 in hybrid mode, with rax, rcx, rdx in R[]) for each case. The code stores rdx (the remainder)
/// at [r9] = 0x4000, since rdx is not live at the return.
fn run_hybrid(name: &str, code: &[u8], cases: &[Case]) -> Vec<Outcome> {
    let comp = compile(&pe(&[(0, code)]), &[], &[], &hyb_conf()).unwrap();
    assert!(comp.fidx.contains_key(&0x401000), "the division must lower");
    let dir = std::env::temp_dir().join(format!("ss-wasmgen-div128-{name}-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let w = dir.join("div.wasm");
    let cs = dir.join("cases.txt");
    std::fs::write(&w, &comp.wasm).unwrap();
    let text: String = cases.iter().map(|(h, l, d)| format!("{h} {l} {d}\n")).collect();
    std::fs::write(&cs, text).unwrap();
    let o = Command::new("node")
        .arg("-e")
        .arg(
            "const fs=require('fs');\n\
             const mem=new WebAssembly.Memory({initial:16,maximum:65536,shared:true});\n\
             const tls=new WebAssembly.Global({value:'i32',mutable:true},0x1000);\n\
             const m=new WebAssembly.Module(fs.readFileSync(process.argv[1]));\n\
             const imp={c:{memory:mem,ss_ctx: new WebAssembly.Global({value:'i32'},0x1000), ss_teb: new WebAssembly.Global({value:'i32'},0x1000), ss_dispatch_hook: new WebAssembly.Global({value:'i32'},0x3318), __tls_base:tls}};\n\
             for(const x of WebAssembly.Module.imports(m)){if(x.kind==='function'&&!imp.c[x.name])imp.c[x.name]=()=>{throw new Error('unexp '+x.name);};}\n\
             const i=new WebAssembly.Instance(m,imp);\n\
             const dv=new DataView(mem.buffer);\n\
             const out=[];\n\
             for(const line of fs.readFileSync(process.argv[2],'utf8').split('\\n')){\n\
               if(!line)continue;\n\
               const[hi,lo,d]=line.split(' ').map(BigInt);\n\
               dv.setBigUint64(0x2000,lo,true);\n\
               dv.setBigUint64(0x2008,d,true);\n\
               dv.setBigUint64(0x2010,hi,true);\n\
               dv.setBigUint64(0x2020,0x80000n,true);\n\
               dv.setBigUint64(0x2048,0x4000n,true);\n\
               try{i.exports.f_401000();out.push(dv.getBigUint64(0x2000,true)+' '+dv.getBigUint64(0x4000,true));}\n\
               catch(e){if(!(e instanceof WebAssembly.RuntimeError))throw e;out.push('T');}\n\
             }\n\
             console.log(out.join('\\n'));\n",
        )
        .arg(&w)
        .arg(&cs)
        .output()
        .unwrap();
    let _ = std::fs::remove_dir_all(&dir);
    assert!(o.status.success(), "node: {}", String::from_utf8_lossy(&o.stderr));
    let got: Vec<Outcome> = String::from_utf8_lossy(&o.stdout)
        .lines()
        .map(|l| {
            if l == "T" {
                None
            } else {
                let mut it = l.split(' ').map(|x| x.parse::<u64>().unwrap());
                Some((it.next().unwrap(), it.next().unwrap()))
            }
        })
        .collect();
    assert_eq!(got.len(), cases.len());
    got
}

fn check(name: &str, cases: &[Case], got: &[Outcome], want: fn(&Case) -> Outcome) {
    for (case, g) in cases.iter().zip(got) {
        let w = want(case);
        assert_eq!(
            *g, w,
            "{name} hi={:#018x} lo={:#018x} d={:#018x}",
            case.0, case.1, case.2
        );
    }
    assert!(got.iter().any(|g| g.is_none()), "{name}: no trapping case was run");
    assert!(got.iter().any(|g| g.is_some()), "{name}: no quotient case was run");
}

#[test]
fn div_r64_is_the_exact_128_by_64_quotient() {
    if !have("node") {
        eprintln!("SKIPPED div128: node is not installed");
        return;
    }
    // the case of the audit: RDX:RAX = 2^64, divisor 2 -> RAX = 2^63, RDX = 0
    let cases = unsigned_cases();
    let got = run_hybrid("div", &DIV_RCX, &cases);
    assert_eq!(got[2], Some((0x8000_0000_0000_0000, 0)));
    check("div r64", &cases, &got, ref_div);
}

#[test]
fn idiv_r64_is_the_exact_signed_128_by_64_quotient() {
    if !have("node") {
        eprintln!("SKIPPED div128: node is not installed");
        return;
    }
    let cases = signed_cases();
    let got = run_hybrid("idiv", &IDIV_RCX, &cases);
    check("idiv r64", &cases, &got, ref_idiv);
}

/// Standalone module (no C part): the operands come from the arguments and memory, and rdx is stored for the check.
#[test]
fn div_and_idiv_r64_work_in_a_standalone_module() {
    if !have("node") {
        eprintln!("SKIPPED div128 standalone: node is not installed");
        return;
    }
    let mut cases: Vec<Case> = vec![(1, 0, 2), (0, 7, 2), (0, 5, 0), (5, 0, 5)];
    let mut r = Rng(0x0123_4567_89ab_cdef);
    for _ in 0..40 {
        let d = r.bits().max(1);
        cases.push((r.next_u64() % d, r.next_u64(), d));
    }
    // mov rax, [r9]; div|idiv rcx; mov [r9], rax; mov [r8], rdx; ret
    for (name, code, want) in [
        (
            "div",
            [
                0x49, 0x8b, 0x01, 0x48, 0xf7, 0xf1, 0x49, 0x89, 0x01, 0x49, 0x89, 0x10, 0xc3,
            ],
            ref_div as fn(&Case) -> Outcome,
        ),
        (
            "idiv",
            [
                0x49, 0x8b, 0x01, 0x48, 0xf7, 0xf9, 0x49, 0x89, 0x01, 0x49, 0x89, 0x10, 0xc3,
            ],
            ref_idiv as fn(&Case) -> Outcome,
        ),
    ] {
        let comp = compile(
            &pe(&[(0, &code)]),
            &[],
            &[],
            &Config {
                export_funcs: true,
                ..Config::default()
            },
        )
        .unwrap();
        assert!(comp.fidx.contains_key(&0x401000), "{name} must lower");
        let dir = std::env::temp_dir().join(format!("ss-wasmgen-div128-sa-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let w = dir.join("sa.wasm");
        let cs = dir.join("cases.txt");
        std::fs::write(&w, &comp.wasm).unwrap();
        let text: String = cases.iter().map(|(h, l, d)| format!("{h} {l} {d}\n")).collect();
        std::fs::write(&cs, text).unwrap();
        let o = Command::new("node")
            .arg("-e")
            .arg(
                "const fs=require('fs');\n\
                 const mem=new WebAssembly.Memory({initial:16});\n\
                 const m=new WebAssembly.Module(fs.readFileSync(process.argv[1]));\n\
                 const i=new WebAssembly.Instance(m,{env:{mem}});\n\
                 const dv=new DataView(mem.buffer);\n\
                 const out=[];\n\
                 for(const line of fs.readFileSync(process.argv[2],'utf8').split('\\n')){\n\
                   if(!line)continue;\n\
                   const[hi,lo,d]=line.split(' ').map(BigInt);\n\
                   dv.setBigUint64(0x10000,lo,true);\n\
                   try{i.exports.f_401000(0x80000n,d,hi,0x10008n,0x10000n);out.push(dv.getBigUint64(0x10000,true)+' '+dv.getBigUint64(0x10008,true));}\n\
                   catch(e){if(!(e instanceof WebAssembly.RuntimeError))throw e;out.push('T');}\n\
                 }\n\
                 console.log(out.join('\\n'));\n",
            )
            .arg(&w)
            .arg(&cs)
            .output()
            .unwrap();
        let _ = std::fs::remove_dir_all(&dir);
        assert!(
            o.status.success(),
            "{name} node: {}",
            String::from_utf8_lossy(&o.stderr)
        );
        let got: Vec<Outcome> = String::from_utf8_lossy(&o.stdout)
            .lines()
            .map(|l| {
                if l == "T" {
                    None
                } else {
                    let mut it = l.split(' ').map(|x| x.parse::<u64>().unwrap());
                    Some((it.next().unwrap(), it.next().unwrap()))
                }
            })
            .collect();
        assert_eq!(got.len(), cases.len());
        check(name, &cases, &got, want);
    }
}
