//! Issue #1386 (the trap of the chord progression tool): a path that the compiled code does not take is an `unreachable` of the wasm, and the wasm
//! trap says nothing about where it was. In the hybrid, the trap is named first: `c.fle_hyb_unreachable(kind, fva, va)` (the C runtime prints
//! `fle: unreachable <kind> in f_<fva> at <va>`), then the `unreachable`. The test compiles a function whose only instruction is a VEX form (the
//! direct code takes no VEX path: the site is kind 1, at the instruction), runs it under node and checks the call and the trap that follows.
//! Skipped (and passing) when node is missing, or the host is not x86-64.
#![cfg(target_arch = "x86_64")]

use fe_wasmgen::{compile, Config};
use std::collections::HashMap;
use std::process::Command;

fn w16(b: &mut [u8], o: usize, v: u16) {
    b[o..o + 2].copy_from_slice(&v.to_le_bytes());
}
fn w32(b: &mut [u8], o: usize, v: u32) {
    b[o..o + 4].copy_from_slice(&v.to_le_bytes());
}
fn w64(b: &mut [u8], o: usize, v: u64) {
    b[o..o + 8].copy_from_slice(&v.to_le_bytes());
}

/// a PE with one function at 0x401000 (`code`), the same layout as small_ops_hybrid.rs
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

fn conf() -> Config {
    let mut ci: HashMap<String, String> = HashMap::new();
    ci.insert("dummy".into(), "fle_imp_dummy".into());
    Config {
        hybrid_r: Some(0x2000),
        tls_ctx: Some(0x2000),
        hybrid_x: Some(0x2200),
        hybrid_mx: Some((0x3000, 0x3100)),
        c_imports: Some(ci),
        mem_import: Some(("c".into(), "memory".into())),
        teb: Some(0x1000),
        ..Config::default()
    }
}

const JS: &str = r#"
const fs=require('fs');
const [wasmF, outF] = process.argv.slice(2);
const mem=new WebAssembly.Memory({initial:16,maximum:32768,shared:true});
const m=new WebAssembly.Module(fs.readFileSync(wasmF));
const imports={c:{memory:mem,__tls_base:new WebAssembly.Global({value:'i32',mutable:true},0)}};
const names=[];
for (const i of WebAssembly.Module.imports(m)) {
  if (i.kind!=='function') continue;
  names.push(i.module+'.'+i.name);
  imports[i.module]=imports[i.module]||{};
  imports[i.module][i.name]=()=>{ throw new Error('unexpected call of '+i.module+'.'+i.name); };
}
const calls=[];
imports.c.fle_hyb_unreachable=(k,f,v)=>{ calls.push([k,Number(f),Number(v)]); };
const inst=new WebAssembly.Instance(m,imports);
let error=null;
try { inst.exports.f_401000(); } catch (e) { error=e instanceof WebAssembly.RuntimeError ? 'RuntimeError: '+e.message : String(e); }
fs.writeFileSync(outF, JSON.stringify({names, calls, error}));
"#;

fn skip() -> bool {
    if Command::new("node").arg("--version").output().is_err() {
        eprintln!("SKIPPED node: not installed");
        return true;
    }
    false
}

#[test]
fn a_vex_path_names_its_site_before_the_trap() {
    if skip() {
        return;
    }
    // vaddsd xmm0, xmm0, xmm1 (VEX) ; ret
    let comp = compile(&pe(&[0xc5, 0xfb, 0x58, 0xc1, 0xc3]), &[], &[], &conf()).unwrap_or_else(|e| panic!("compile: {e}"));
    assert!(comp.fidx.contains_key(&0x401000), "the function was not lowered (it stays on the C path)");
    let dir = std::env::temp_dir().join(format!("fe-wasmgen-unreachable-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("t.wasm"), &comp.wasm).unwrap();
    std::fs::write(dir.join("run.cjs"), JS).unwrap();
    let o = Command::new("node").arg(dir.join("run.cjs")).arg(dir.join("t.wasm")).arg(dir.join("out.json")).output().unwrap();
    assert!(o.status.success(), "node: {}", String::from_utf8_lossy(&o.stderr));
    let txt = std::fs::read_to_string(dir.join("out.json")).unwrap();
    let _ = std::fs::remove_dir_all(&dir);
    assert!(txt.contains("\"c.fle_hyb_unreachable\""), "the module imports the named stop: {txt}");
    // kind 1 (the VEX path), the function's VA, and the VA of the instruction
    assert!(txt.contains("\"calls\":[[1,4198400,4198400]]"), "the named stop is called once, before the trap: {txt}");
    assert!(txt.contains("RuntimeError: unreachable"), "the trap follows the named stop: {txt}");
}
