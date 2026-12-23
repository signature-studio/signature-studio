//! Issue #2999: the back edge of a loop whose natural loop holds a `pause` (a spin-wait, #1393) calls `c.ss_hyb_spin_slice`; the back edge of every other loop keeps `c.ss_hyb_loop_slice`.
//! Two functions with the same loop: f_401000 has a `pause` in the loop header, f_401020 has two nops there. Each runs 20000 back edges, so the countdown of the scheduler point ends several times.
//! The module runs under node with counting imports (the imports of the C path are plain counters). Skipped (and passing) when node is missing.
use ss_wasmgen::{compile, Config};
use std::collections::HashMap;
use std::fs;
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

/// A PE whose .text holds `funcs` (offset in .text, bytes); every function is in .pdata.
fn pe(funcs: &[(usize, Vec<u8>)]) -> Vec<u8> {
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
    w32(&mut b, opt + 56, 0x4000);
    w32(&mut b, opt + 60, 0x400);
    w16(&mut b, opt + 68, 3);
    w32(&mut b, opt + 108, 16);
    w32(&mut b, opt + 112 + 3 * 8, 0x3000);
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
    section(0, b".text", 0x1000, 0x1000, 0x400, 0x400, 0x60000020);
    section(1, b".pdata", 0x200, 0x3000, 0x400, 0x800, 0x40000040);
    for (k, (off, code)) in funcs.iter().enumerate() {
        b[0x400 + off..0x400 + off + code.len()].copy_from_slice(code);
        w32(&mut b, 0x800 + 12 * k, 0x1000 + *off as u32);
        w32(&mut b, 0x800 + 12 * k + 4, 0x1000 + (*off + code.len()) as u32);
        w32(&mut b, 0x800 + 12 * k + 8, 0x3100);
    }
    b[0x900..0x904].copy_from_slice(&[1, 0, 0, 0]);
    b
}

fn have(tool: &str) -> bool {
    Command::new(tool).arg("--version").output().is_ok()
}

/// xor ecx,ecx; L: <body> inc ecx; cmp ecx,20000; jb L; ret   (L is the loop header: the first block after the xor)
fn loop_code(body: [u8; 2]) -> Vec<u8> {
    let mut c = vec![0x31, 0xc9];
    c.extend_from_slice(&body);
    c.extend_from_slice(&[0xff, 0xc1]);
    c.extend_from_slice(&[0x81, 0xf9, 0x20, 0x4e, 0x00, 0x00]);
    let jb = c.len();
    c.extend_from_slice(&[0x0f, 0x82]);
    c.extend_from_slice(&(2 - (jb as i32 + 6)).to_le_bytes());
    c.push(0xc3);
    c
}

const JS: &str = r#"
const fs=require('fs');
const [wasmF, spinF, plainF] = process.argv.slice(2);
const mem=new WebAssembly.Memory({initial:128,maximum:32768,shared:true});
const dv=new DataView(mem.buffer);
const m=new WebAssembly.Module(fs.readFileSync(wasmF));
const imports={c:{memory:mem,ss_ctx: new WebAssembly.Global({value:'i32'},0x2000), ss_teb: new WebAssembly.Global({value:'i32'},0x1000), ss_dispatch_hook: new WebAssembly.Global({value:'i32'},0x3318), __tls_base:new WebAssembly.Global({value:'i32',mutable:true},0)}};
const calls={};
for (const i of WebAssembly.Module.imports(m)) {
  if (i.kind!=='function') continue;
  imports[i.module]=imports[i.module]||{};
  imports[i.module][i.name]=()=>{ calls[i.name]=(calls[i.name]||0)+1; };
}
const inst=new WebAssembly.Instance(m,imports);
dv.setBigUint64(0x2000+8*4,0x80000n,true);
for (const [name,f] of [['spin',spinF],['plain',plainF]]) {
  for (const k of Object.keys(calls)) delete calls[k];
  inst.exports[f]();
  console.log(name+' spin='+(calls.ss_hyb_spin_slice||0)+' loop='+(calls.ss_hyb_loop_slice||0)+' dispatch='+(calls.ss_hyb_dispatch||0));
}
"#;

#[test]
fn a_loop_with_a_pause_calls_the_spin_slice_and_other_loops_the_loop_slice() {
    if !have("node") {
        eprintln!("SKIPPED node: not installed");
        return;
    }
    let data = pe(&[(0x0, loop_code([0xf3, 0x90])), (0x20, loop_code([0x90, 0x90]))]);
    let mut ci: HashMap<String, String> = HashMap::new();
    ci.insert("dummy".into(), "ss_imp_dummy".into());
    let conf = Config {
        hybrid_r: Some(0x2000),
        tls_ctx: true,
        hybrid_x: Some(0x2200),
        hybrid_mx: Some((0x3000, 0x3100)),
        c_imports: Some(ci),
        mem_import: Some(("c".into(), "memory".into())),
        teb: true,
        hybrid_progress: Some(0x3200),
        hybrid_dispatch: Some((0x3308, 0x3310)),
        ..Config::default()
    };
    let c = compile(&data, &[0x401000, 0x401020], &[], &conf).expect("compile");
    for va in [0x401000u64, 0x401020] {
        let row = c
            .report
            .rows
            .iter()
            .find(|r| r.va == va)
            .expect("the function is in the report");
        assert_eq!(row.status, "ok", "{va:#x}: {}", row.status);
    }
    let dir = std::env::temp_dir().join(format!("ss-wasmgen-spin-{}", std::process::id()));
    fs::create_dir_all(&dir).unwrap();
    let wasm = dir.join("spin.wasm");
    fs::write(&wasm, &c.wasm).unwrap();
    let js = dir.join("run.cjs");
    fs::write(&js, JS).unwrap();
    let o = Command::new("node")
        .arg(&js)
        .arg(&wasm)
        .arg("f_401000")
        .arg("f_401020")
        .output()
        .unwrap();
    let _ = fs::remove_dir_all(&dir);
    assert!(
        o.status.success(),
        "node failed: {}",
        String::from_utf8_lossy(&o.stderr).chars().take(400).collect::<String>()
    );
    let out = String::from_utf8_lossy(&o.stdout).to_string();
    let lines: Vec<&str> = out.lines().collect();
    assert_eq!(lines.len(), 2, "output: {out}");
    assert!(
        lines[0].starts_with("spin spin=") && !lines[0].contains("spin=0 ") && lines[0].ends_with(" loop=0 dispatch=0"),
        "a loop with a pause must call only ss_hyb_spin_slice: {}",
        lines[0]
    );
    assert!(
        lines[1].starts_with("plain spin=0 ") && !lines[1].ends_with(" loop=0 dispatch=0"),
        "a loop without a pause must call only ss_hyb_loop_slice: {}",
        lines[1]
    );
}
