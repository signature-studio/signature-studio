//! Differential tests for Project Crucible P3 DSP hot-path lowerings in ss-wasmgen:
//!   - RCR (count 1 & multi-bit) CF/OF flags (MSVC powf in reverb_x64/elastique/oggio/comp_eng_x64)
//!   - MUL 8/16/32/64-bit CF/OF flags (elastique)
//!   - PTEST CF/ZF flags (elastique)
//!   - Pure-leaf MMX (Delphi Graphics32 BlendReg 0x660c40 + pmulhuw/movq/packuswb/emms)
//!   - Native Wasm shared-memory atomic RMW (aligned fast path + misaligned C fallback)
//!   - Inlining tiny pure-leaf live-flag helpers (Intel IPP 0x38e4970 pattern)
#![cfg(target_arch = "x86_64")]

use ss_wasmgen::{compile, Config};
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

fn pe_multi(funcs: &[(u32, &[u8])]) -> Vec<u8> {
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

/// Hybrid TLS config with non-zero `__tls_base` (0x1000) + `tls_ctx` (0x1000) -> R[] at linear address 0x2000.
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

#[test]
fn rcr_mul_ptest_match_architecture() {
    if !have("node") {
        return;
    }
    let dir = std::env::temp_dir().join(format!("ss-wasmgen-dsp-hot-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();

    // 1) RCR edx, 1 after bt ecx, 0 (sets CF = ecx & 1): returns (res << 8) | (OF << 1) | CF in RAX
    let rcr32_1: Vec<u8> = vec![
        0x0f, 0xba, 0xe1, 0x00, // bt ecx, 0
        0xd1, 0xda, // rcr edx, 1
        0x0f, 0x92, 0xc0, // setb al (CF)
        0x0f, 0x90, 0xc1, // seto cl (OF)
        0x0f, 0xb6, 0xc0, // movzx eax, al
        0x0f, 0xb6, 0xc9, // movzx ecx, cl
        0xd1, 0xe1, // shl ecx, 1
        0x09, 0xc8, // or eax, ecx
        0x48, 0xc1, 0xe2, 0x08, // shl rdx, 8
        0x48, 0x09, 0xd0, // or rax, rdx
        0xc3,
    ];
    let comp = compile(&pe_multi(&[(0, &rcr32_1)]), &[], &[], &hyb_conf()).unwrap();
    assert!(comp.fidx.contains_key(&0x401000), "rcr32_1 must lower");
    let w = dir.join("rcr.wasm");
    std::fs::write(&w, &comp.wasm).unwrap();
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
             const cases=[[0,0],[1,0],[0,1],[1,1],[0,0x80000000],[1,0x80000000],[0,0x7fffffff],[1,0xdeadbeef]];\n\
             for(const[cf,v]of cases){\n\
               dv.setBigUint64(0x2000+4*8,0x80000n,true);\n\
               dv.setBigUint64(0x2000+1*8,BigInt(cf),true);\n\
               dv.setBigUint64(0x2000+2*8,BigInt(v),true);\n\
               i.exports.f_401000();\n\
               const got=dv.getBigUint64(0x2000,true);\n\
               const res=((v>>>1)|((cf&1)<<31))>>>0;\n\
               const cfOut=v&1;\n\
               const ofOut=((res>>>31)^((res>>>30)&1))&1;\n\
               const want=(BigInt(res)<<8n)|BigInt((ofOut<<1)|cfOut);\n\
               if(got!==want)throw new Error(`rcr(${cf},${v.toString(16)}): got ${got.toString(16)} want ${want.toString(16)}`);\n\
             }\n",
        )
        .arg(&w)
        .output()
        .unwrap();
    assert!(o.status.success(), "rcr node: {}", String::from_utf8_lossy(&o.stderr));

    // 2) MUL r64: rcx * rdx -> returns (OF << 1) | CF in RAX
    let mul64: Vec<u8> = vec![
        0x48, 0x89, 0xc8, // mov rax, rcx
        0x48, 0xf7, 0xe2, // mul rdx
        0x0f, 0x92, 0xc0, // setb al
        0x0f, 0x90, 0xc1, // seto cl
        0x0f, 0xb6, 0xc0, // movzx eax, al
        0x0f, 0xb6, 0xc9, // movzx ecx, cl
        0xd1, 0xe1, // shl ecx, 1
        0x09, 0xc8, // or eax, ecx
        0xc3,
    ];
    let comp2 = compile(&pe_multi(&[(0, &mul64)]), &[], &[], &hyb_conf()).unwrap();
    assert!(comp2.fidx.contains_key(&0x401000), "mul64 flags must lower");
    let w2 = dir.join("mul.wasm");
    std::fs::write(&w2, &comp2.wasm).unwrap();
    let o2 = Command::new("node")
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
             for(const[a,b,ov]of [[0n,0n,0n],[3n,5n,0n],[0xffffffffn,0xffffffffn,0n],[0x100000000n,0x100000000n,3n],[0xffffffffffffffffn,2n,3n]]){\n\
               dv.setBigUint64(0x2000+4*8,0x80000n,true);\n\
               dv.setBigUint64(0x2000+1*8,a,true);\n\
               dv.setBigUint64(0x2000+2*8,b,true);\n\
               i.exports.f_401000();\n\
               const got=dv.getBigUint64(0x2000,true);\n\
               if(got!==ov)throw new Error(`mul(${a},${b}): got ${got} want ${ov}`);\n\
             }\n",
        )
        .arg(&w2)
        .output()
        .unwrap();
    assert!(o2.status.success(), "mul node: {}", String::from_utf8_lossy(&o2.stderr));

    // 3) PTEST xmm0, xmm1: [rcx]=xmm0, [rdx]=xmm1 -> returns (ZF << 1) | CF in RAX
    let ptest_code: Vec<u8> = vec![
        0xf3, 0x0f, 0x6f, 0x01, // movdqu xmm0, [rcx]
        0xf3, 0x0f, 0x6f, 0x0a, // movdqu xmm1, [rdx]
        0x66, 0x0f, 0x38, 0x17, 0xc1, // ptest xmm0, xmm1
        0x0f, 0x92, 0xc0, // setb al (CF)
        0x0f, 0x94, 0xc1, // sete cl (ZF)
        0x0f, 0xb6, 0xc0, // movzx eax, al
        0x0f, 0xb6, 0xc9, // movzx ecx, cl
        0xd1, 0xe1, // shl ecx, 1
        0x09, 0xc8, // or eax, ecx
        0xc3,
    ];
    let comp3 = compile(&pe_multi(&[(0, &ptest_code)]), &[], &[], &hyb_conf()).unwrap();
    assert!(comp3.fidx.contains_key(&0x401000), "ptest must lower");
    let w3 = dir.join("ptest.wasm");
    std::fs::write(&w3, &comp3.wasm).unwrap();
    let o3 = Command::new("node")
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
             const cases=[[0n,0n,0n,0n,3n],[0xf0n,0n,0x0fn,0n,2n],[0xffn,0n,0x0fn,0n,1n],[0x0fn,0n,0x11n,0n,0n]];\n\
             for(const[a0,a1,b0,b1,want]of cases){\n\
               dv.setBigUint64(0x10000,a0,true);dv.setBigUint64(0x10008,a1,true);\n\
               dv.setBigUint64(0x10010,b0,true);dv.setBigUint64(0x10018,b1,true);\n\
               dv.setBigUint64(0x2000+4*8,0x80000n,true);\n\
               dv.setBigUint64(0x2000+1*8,0x10000n,true);\n\
               dv.setBigUint64(0x2000+2*8,0x10010n,true);\n\
               i.exports.f_401000();\n\
               const got=dv.getBigUint64(0x2000,true);\n\
               if(got!==want)throw new Error(`ptest: got ${got} want ${want}`);\n\
             }\n",
        )
        .arg(&w3)
        .output()
        .unwrap();
    assert!(
        o3.status.success(),
        "ptest node: {}",
        String::from_utf8_lossy(&o3.stderr)
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn pure_leaf_mmx_blendreg_matches_host_and_emits_emms() {
    if !have("node") {
        return;
    }
    // Exact 16-instruction Delphi Graphics32 BlendReg from FLEngine_x64.dll @ 0x660c40:
    // BlendReg(F: ecx, B: edx, M: r8d) -> eax
    let blendreg: Vec<u8> = vec![
        0x0f, 0xef, 0xe4, // pxor mm4, mm4
        0x41, 0x0f, 0x6e, 0xd0, // movd mm2, r8d
        0x0f, 0x6e, 0xc2, // movd mm0, edx
        0x0f, 0x6e, 0xc9, // movd mm1, ecx
        0x0f, 0x60, 0xc4, // punpcklbw mm0, mm4
        0x0f, 0x60, 0xcc, // punpcklbw mm1, mm4
        0x0f, 0x70, 0xd2, 0xc0, // pshufw mm2, mm2, 0xc0
        0x0f, 0xe9, 0xc8, // psubsw mm1, mm0
        0x0f, 0x71, 0xf2, 0x04, // psllw mm2, 4
        0x0f, 0x71, 0xf1, 0x04, // psllw mm1, 4
        0x0f, 0xe5, 0xca, // pmulhw mm1, mm2
        0x0f, 0xfd, 0xc1, // paddw mm0, mm1
        0x0f, 0x67, 0xc0, // packuswb mm0, mm0
        0x0f, 0x7e, 0xc0, // movd eax, mm0
        0x0f, 0x77, // emms
        0xc3, // ret
    ];
    let comp = compile(&pe_multi(&[(0, &blendreg)]), &[], &[], &hyb_conf()).unwrap();
    assert!(comp.fidx.contains_key(&0x401000), "BlendReg MMX must lower");
    let dir = std::env::temp_dir().join(format!("ss-wasmgen-mmx-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let w = dir.join("mmx.wasm");
    std::fs::write(&w, &comp.wasm).unwrap();
    let o = Command::new("node")
        .arg("-e")
        .arg(
            "const fs=require('fs');\n\
             const mem=new WebAssembly.Memory({initial:16,maximum:65536,shared:true});\n\
             const tls=new WebAssembly.Global({value:'i32',mutable:true},0x1000);\n\
             let emms=0;\n\
             const m=new WebAssembly.Module(fs.readFileSync(process.argv[1]));\n\
             const imp={c:{memory:mem,ss_ctx: new WebAssembly.Global({value:'i32'},0x1000), ss_teb: new WebAssembly.Global({value:'i32'},0x1000), ss_dispatch_hook: new WebAssembly.Global({value:'i32'},0x3318), __tls_base:tls,ss_hyb_emms:()=>{emms++;}}};\n\
             for(const x of WebAssembly.Module.imports(m)){if(x.kind==='function'&&!imp.c[x.name])imp.c[x.name]=()=>{throw new Error('unexp '+x.name);};}\n\
             const i=new WebAssembly.Instance(m,imp);\n\
             const dv=new DataView(mem.buffer);\n\
             function ref(f,b,a){\n\
               let out=0;\n\
               const m0=(a&0xff)<<4;\n\
               for(let k=0;k<4;k++){\n\
                 const fc=(f>>>(8*k))&0xff, bc=(b>>>(8*k))&0xff;\n\
                 const mk=(k===3)?0:m0;\n\
                 const diff=((fc-bc)<<4);\n\
                 const prod=(diff*mk)>>16;\n\
                 const c=Math.max(0,Math.min(255,bc+prod));\n\
                 out|=(c<<(8*k));\n\
               }\n\
               return out>>>0;\n\
             }\n\
             for(const[f,b,a]of [[0xff112233,0xaa445566,0],[0xff112233,0xaa445566,128],[0x00ffffff,0xff000000,255],[0x80102030,0x40f0e0d0,73]]){\n\
               dv.setBigUint64(0x2000+4*8,0x80000n,true);\n\
               dv.setBigUint64(0x2000+1*8,BigInt(f),true);\n\
               dv.setBigUint64(0x2000+2*8,BigInt(b),true);\n\
               dv.setBigUint64(0x2000+8*8,BigInt(a),true);\n\
               i.exports.f_401000();\n\
               const got=Number(dv.getBigUint64(0x2000,true)&0xffffffffn);\n\
               const want=ref(f,b,a);\n\
               if(got!==want)throw new Error(`BlendReg(${f.toString(16)},${b.toString(16)},${a}): got ${got.toString(16)} want ${want.toString(16)}`);\n\
             }\n\
             if(emms!==4)throw new Error('emms='+emms);\n",
        )
        .arg(&w)
        .output()
        .unwrap();
    let _ = std::fs::remove_dir_all(&dir);
    assert!(o.status.success(), "mmx node: {}", String::from_utf8_lossy(&o.stderr));
}

#[test]
fn inline_tiny_live_flag_helper_compiles_caller() {
    if !have("node") {
        return;
    }
    let caller: Vec<u8> = vec![
        0x48, 0x21, 0xc9, // and rcx, rcx
        0x74, 0x05, // je 0x40100a
        0xe8, 0x16, 0x00, 0x00, 0x00, // call 0x401020
        0x48, 0x89, 0xc8, // mov rax, rcx
        0xc3, // ret
    ];
    let helper: Vec<u8> = vec![
        0x7c, 0x05, // jl 0x401027
        0x48, 0x83, 0xc1, 0x0a, // add rcx, 10
        0xc3, // ret
        0x48, 0x83, 0xe9, 0x0a, // sub rcx, 10
        0xc3, // ret
    ];
    let comp = compile(&pe_multi(&[(0, &caller), (0x20, &helper)]), &[], &[], &hyb_conf()).unwrap();
    assert!(
        comp.fidx.contains_key(&0x401000),
        "caller of live-flag helper must compile natively!"
    );
    let dir = std::env::temp_dir().join(format!("ss-wasmgen-inline-fl-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let w = dir.join("inl.wasm");
    std::fs::write(&w, &comp.wasm).unwrap();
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
             for(const[x,want]of [[0n,0n],[5n,15n],[-3n,-13n]]){\n\
               dv.setBigUint64(0x2000+4*8,0x80000n,true);\n\
               dv.setBigInt64(0x2000+1*8,x,true);\n\
               i.exports.f_401000();\n\
               const got=dv.getBigInt64(0x2000,true);\n\
               if(got!==want)throw new Error(`inl(${x}): got ${got} want ${want}`);\n\
             }\n",
        )
        .arg(&w)
        .output()
        .unwrap();
    let _ = std::fs::remove_dir_all(&dir);
    assert!(
        o.status.success(),
        "inline-fl node: {}",
        String::from_utf8_lossy(&o.stderr)
    );
}

#[test]
fn tls_shared_atomic_rmw_uses_native_wasm_atomics_for_aligned_and_fallback_for_misaligned() {
    if !have("node") {
        return;
    }
    let xadd32: Vec<u8> = vec![
        0xf0, 0x0f, 0xc1, 0x11, // lock xadd [rcx], edx
        0x89, 0xd0, // mov eax, edx
        0xc3,
    ];
    let comp = compile(&pe_multi(&[(0, &xadd32)]), &[], &[], &hyb_conf()).unwrap();
    assert!(comp.fidx.contains_key(&0x401000), "lock xadd must lower");
    let dir = std::env::temp_dir().join(format!("ss-wasmgen-atomic-rmw-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let w = dir.join("atom.wasm");
    std::fs::write(&w, &comp.wasm).unwrap();
    let o = Command::new("node")
        .arg("-e")
        .arg(
            "const fs=require('fs');\n\
             const mem=new WebAssembly.Memory({initial:16,maximum:65536,shared:true});\n\
             const tls=new WebAssembly.Global({value:'i32',mutable:true},0x1000);\n\
             let fallback=0;\n\
             const dv=new DataView(mem.buffer);\n\
             const m=new WebAssembly.Module(fs.readFileSync(process.argv[1]));\n\
             const imp={c:{memory:mem,ss_ctx: new WebAssembly.Global({value:'i32'},0x1000), ss_teb: new WebAssembly.Global({value:'i32'},0x1000), ss_dispatch_hook: new WebAssembly.Global({value:'i32'},0x3318), __tls_base:tls,ss_hyb_xadd:(a,n,v)=>{fallback++;const o=dv.getUint32(Number(a),true);dv.setUint32(Number(a),(o+Number(v))>>>0,true);return BigInt(o);}}};\n\
             for(const x of WebAssembly.Module.imports(m)){if(x.kind==='function'&&!imp.c[x.name])imp.c[x.name]=()=>{throw new Error('unexp '+x.name);};}\n\
             const i=new WebAssembly.Instance(m,imp);\n\
             dv.setUint32(0x10000,100,true);\n\
             dv.setBigUint64(0x2000+4*8,0x80000n,true);\n\
             dv.setBigUint64(0x2000+1*8,0x10000n,true);\n\
             dv.setBigUint64(0x2000+2*8,23n,true);\n\
             i.exports.f_401000();\n\
             if(fallback!==0)throw new Error('aligned hit fallback: '+fallback);\n\
             if(dv.getBigUint64(0x2000,true)!==100n||dv.getUint32(0x10000,true)!==123)throw new Error('aligned bad result');\n\
             dv.setUint32(0x10001,50,true);\n\
             dv.setBigUint64(0x2000+1*8,0x10001n,true);\n\
             dv.setBigUint64(0x2000+2*8,7n,true);\n\
             i.exports.f_401000();\n\
             if(fallback!==1)throw new Error('misaligned did not hit fallback: '+fallback);\n\
             if(dv.getBigUint64(0x2000,true)!==50n||dv.getUint32(0x10001,true)!==57)throw new Error('misaligned bad result');\n",
        )
        .arg(&w)
        .output()
        .unwrap();
    let _ = std::fs::remove_dir_all(&dir);
    assert!(
        o.status.success(),
        "atomic-rmw node: {}",
        String::from_utf8_lossy(&o.stderr)
    );
}
