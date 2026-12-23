//! Differential tests for M4-A Zero-Clift SSE3/SSSE3/SSE4.1/POPCNT lowerings in `ss-wasmgen`.
//! Each instruction form is compiled to Wasm, run in Node V8 across random and edge-case inputs,
//! and verified bit-for-bit against the host x86-64 CPU (core::arch).
#![cfg(target_arch = "x86_64")]

use ss_wasmgen::{compile, Config};
use std::arch::x86_64::*;
use std::collections::{HashMap, HashSet};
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

fn have(tool: &str) -> bool {
    Command::new(tool).arg("--version").output().is_ok()
}

fn rng(s: &mut u64) -> u64 {
    *s ^= *s << 13;
    *s ^= *s >> 7;
    *s ^= *s << 17;
    *s
}

fn to_bytes(v: __m128i) -> [u8; 16] {
    unsafe { std::mem::transmute(v) }
}
fn from_bytes(b: [u8; 16]) -> __m128i {
    unsafe { std::mem::transmute(b) }
}
fn to_ps(b: [u8; 16]) -> __m128 {
    unsafe { std::mem::transmute(b) }
}
fn to_pd(b: [u8; 16]) -> __m128d {
    unsafe { std::mem::transmute(b) }
}

#[derive(Clone, Copy)]
enum Cmp {
    Bits,
    F32,
    F64,
}

fn same(c: Cmp, a: &[u8; 16], b: &[u8; 16]) -> bool {
    match c {
        Cmp::Bits => a == b,
        Cmp::F32 => (0..4).all(|l| {
            let x = u32::from_le_bytes(a[4 * l..4 * l + 4].try_into().unwrap());
            let y = u32::from_le_bytes(b[4 * l..4 * l + 4].try_into().unwrap());
            x == y || (f32::from_bits(x).is_nan() && f32::from_bits(y).is_nan())
        }),
        Cmp::F64 => (0..2).all(|l| {
            let x = u64::from_le_bytes(a[8 * l..8 * l + 8].try_into().unwrap());
            let y = u64::from_le_bytes(b[8 * l..8 * l + 8].try_into().unwrap());
            x == y || (f64::from_bits(x).is_nan() && f64::from_bits(y).is_nan())
        }),
    }
}

type EvalFn = Box<dyn Fn(&[u8; 48]) -> [u8; 16]>;

struct Case {
    name: &'static str,
    code: Vec<u8>,
    cmp: Cmp,
    want: EvalFn,
}

/// Wrapper: loads xmm0=[rcx], xmm1=[rcx+16], xmm2=[rcx+32], rax=[rcx+16], executes `body`, stores xmm0 -> [rdx] if xmm_out else rax -> [rdx] (or leaves body to store [rdx]).
fn wrap_xmm(body: &[u8]) -> Vec<u8> {
    let mut c = vec![
        0x0f, 0x10, 0x01, // movups xmm0, [rcx]
        0x0f, 0x10, 0x49, 0x10, // movups xmm1, [rcx+16]
        0x0f, 0x10, 0x51, 0x20, // movups xmm2, [rcx+32]
        0x48, 0x8b, 0x41, 0x10, // mov rax, [rcx+16]
    ];
    c.extend_from_slice(body);
    c.extend_from_slice(&[0x0f, 0x11, 0x02, 0xc3]); // movups [rdx], xmm0; ret
    c
}

fn wrap_rax(body: &[u8]) -> Vec<u8> {
    let mut c = vec![
        0x0f, 0x10, 0x01, // movups xmm0, [rcx]
        0x0f, 0x10, 0x49, 0x10, // movups xmm1, [rcx+16]
        0x48, 0xb8, 0xaa, 0xaa, 0xaa, 0xaa, 0xaa, 0xaa, 0xaa, 0xaa, // movabs rax, 0xaaaaaaaaaaaaaaaa
    ];
    c.extend_from_slice(body);
    c.extend_from_slice(&[0x48, 0x89, 0x02, 0xc3]); // mov [rdx], rax; ret
    c
}

fn wrap_mem(body: &[u8]) -> Vec<u8> {
    let mut c = vec![
        0x0f, 0x10, 0x01, // movups xmm0, [rcx]
        0x0f, 0x10, 0x49, 0x10, // movups xmm1, [rcx+16]
    ];
    c.extend_from_slice(body);
    c.push(0xc3);
    c
}

#[allow(unused_unsafe)]
#[target_feature(enable = "sse3,ssse3,sse4.1,sse4.2,popcnt")]
unsafe fn build_cases() -> Vec<Case> {
    let mut v: Vec<Case> = Vec::new();
    let a = |inp: &[u8; 48]| -> [u8; 16] { inp[0..16].try_into().unwrap() };
    let b = |inp: &[u8; 48]| -> [u8; 16] { inp[16..32].try_into().unwrap() };
    let c = |inp: &[u8; 48]| -> [u8; 16] { inp[32..48].try_into().unwrap() };

    macro_rules! xmm_case {
        ($name:expr, $body:expr, $cmp:expr, |$pa:tt, $pb:tt, $pc:tt| $expr:expr) => {
            v.push(Case {
                name: $name,
                code: wrap_xmm(&$body),
                cmp: $cmp,
                want: Box::new(move |inp| unsafe {
                    let $pa: [u8; 16] = a(inp);
                    let $pb: [u8; 16] = b(inp);
                    let $pc: [u8; 16] = c(inp);
                    $expr
                }),
            });
        };
    }

    // SSE3 FP + Movddup
    xmm_case!("movddup xmm", [0xf2, 0x0f, 0x12, 0xc1], Cmp::Bits, |_, b, _| {
        std::mem::transmute(_mm_movedup_pd(to_pd(b)))
    });
    xmm_case!("movddup m64", [0xf2, 0x0f, 0x12, 0x41, 0x10], Cmp::Bits, |_, b, _| {
        std::mem::transmute(_mm_movedup_pd(to_pd(b)))
    });
    xmm_case!("haddps", [0xf2, 0x0f, 0x7c, 0xc1], Cmp::F32, |a, b, _| {
        std::mem::transmute(_mm_hadd_ps(to_ps(a), to_ps(b)))
    });
    xmm_case!("haddpd", [0x66, 0x0f, 0x7c, 0xc1], Cmp::F64, |a, b, _| {
        std::mem::transmute(_mm_hadd_pd(to_pd(a), to_pd(b)))
    });
    xmm_case!("addsubps", [0xf2, 0x0f, 0xd0, 0xc1], Cmp::F32, |a, b, _| {
        std::mem::transmute(_mm_addsub_ps(to_ps(a), to_ps(b)))
    });
    xmm_case!("addsubpd", [0x66, 0x0f, 0xd0, 0xc1], Cmp::F64, |a, b, _| {
        std::mem::transmute(_mm_addsub_pd(to_pd(a), to_pd(b)))
    });

    // SSSE3 / SSE4.1 packed integer
    xmm_case!("packusdw", [0x66, 0x0f, 0x38, 0x2b, 0xc1], Cmp::Bits, |a, b, _| {
        to_bytes(_mm_packus_epi32(from_bytes(a), from_bytes(b)))
    });
    xmm_case!("pmulld", [0x66, 0x0f, 0x38, 0x40, 0xc1], Cmp::Bits, |a, b, _| to_bytes(
        _mm_mullo_epi32(from_bytes(a), from_bytes(b))
    ));
    xmm_case!("pmuldq", [0x66, 0x0f, 0x38, 0x28, 0xc1], Cmp::Bits, |a, b, _| to_bytes(
        _mm_mul_epi32(from_bytes(a), from_bytes(b))
    ));
    xmm_case!("pminsb", [0x66, 0x0f, 0x38, 0x38, 0xc1], Cmp::Bits, |a, b, _| to_bytes(
        _mm_min_epi8(from_bytes(a), from_bytes(b))
    ));
    xmm_case!("pmaxsb", [0x66, 0x0f, 0x38, 0x3c, 0xc1], Cmp::Bits, |a, b, _| to_bytes(
        _mm_max_epi8(from_bytes(a), from_bytes(b))
    ));
    xmm_case!("pminuw", [0x66, 0x0f, 0x38, 0x3a, 0xc1], Cmp::Bits, |a, b, _| to_bytes(
        _mm_min_epu16(from_bytes(a), from_bytes(b))
    ));
    xmm_case!("pmaxuw", [0x66, 0x0f, 0x38, 0x3e, 0xc1], Cmp::Bits, |a, b, _| to_bytes(
        _mm_max_epu16(from_bytes(a), from_bytes(b))
    ));
    xmm_case!("pminsd", [0x66, 0x0f, 0x38, 0x39, 0xc1], Cmp::Bits, |a, b, _| to_bytes(
        _mm_min_epi32(from_bytes(a), from_bytes(b))
    ));
    xmm_case!("pmaxsd", [0x66, 0x0f, 0x38, 0x3d, 0xc1], Cmp::Bits, |a, b, _| to_bytes(
        _mm_max_epi32(from_bytes(a), from_bytes(b))
    ));
    xmm_case!("pminud", [0x66, 0x0f, 0x38, 0x3b, 0xc1], Cmp::Bits, |a, b, _| to_bytes(
        _mm_min_epu32(from_bytes(a), from_bytes(b))
    ));
    xmm_case!("pmaxud", [0x66, 0x0f, 0x38, 0x3f, 0xc1], Cmp::Bits, |a, b, _| to_bytes(
        _mm_max_epu32(from_bytes(a), from_bytes(b))
    ));
    xmm_case!("phaddw", [0x66, 0x0f, 0x38, 0x01, 0xc1], Cmp::Bits, |a, b, _| to_bytes(
        _mm_hadd_epi16(from_bytes(a), from_bytes(b))
    ));
    xmm_case!("phaddd", [0x66, 0x0f, 0x38, 0x02, 0xc1], Cmp::Bits, |a, b, _| to_bytes(
        _mm_hadd_epi32(from_bytes(a), from_bytes(b))
    ));
    xmm_case!("pmaddubsw", [0x66, 0x0f, 0x38, 0x04, 0xc1], Cmp::Bits, |a, b, _| {
        to_bytes(_mm_maddubs_epi16(from_bytes(a), from_bytes(b)))
    });
    xmm_case!("pmulhrsw", [0x66, 0x0f, 0x38, 0x0b, 0xc1], Cmp::Bits, |a, b, _| {
        to_bytes(_mm_mulhrs_epi16(from_bytes(a), from_bytes(b)))
    });

    // All 12 Pmovzx* / Pmovsx* (reg + mem)
    xmm_case!("pmovzxbw r", [0x66, 0x0f, 0x38, 0x30, 0xc1], Cmp::Bits, |_, b, _| {
        to_bytes(_mm_cvtepu8_epi16(from_bytes(b)))
    });
    xmm_case!(
        "pmovzxbw m",
        [0x66, 0x0f, 0x38, 0x30, 0x41, 0x10],
        Cmp::Bits,
        |_, b, _| to_bytes(_mm_cvtepu8_epi16(from_bytes(b)))
    );
    xmm_case!("pmovzxbd r", [0x66, 0x0f, 0x38, 0x31, 0xc1], Cmp::Bits, |_, b, _| {
        to_bytes(_mm_cvtepu8_epi32(from_bytes(b)))
    });
    xmm_case!(
        "pmovzxbd m",
        [0x66, 0x0f, 0x38, 0x31, 0x41, 0x10],
        Cmp::Bits,
        |_, b, _| to_bytes(_mm_cvtepu8_epi32(from_bytes(b)))
    );
    xmm_case!("pmovzxbq r", [0x66, 0x0f, 0x38, 0x32, 0xc1], Cmp::Bits, |_, b, _| {
        to_bytes(_mm_cvtepu8_epi64(from_bytes(b)))
    });
    xmm_case!(
        "pmovzxbq m",
        [0x66, 0x0f, 0x38, 0x32, 0x41, 0x10],
        Cmp::Bits,
        |_, b, _| to_bytes(_mm_cvtepu8_epi64(from_bytes(b)))
    );
    xmm_case!("pmovzxwd r", [0x66, 0x0f, 0x38, 0x33, 0xc1], Cmp::Bits, |_, b, _| {
        to_bytes(_mm_cvtepu16_epi32(from_bytes(b)))
    });
    xmm_case!(
        "pmovzxwd m",
        [0x66, 0x0f, 0x38, 0x33, 0x41, 0x10],
        Cmp::Bits,
        |_, b, _| to_bytes(_mm_cvtepu16_epi32(from_bytes(b)))
    );
    xmm_case!("pmovzxwq r", [0x66, 0x0f, 0x38, 0x34, 0xc1], Cmp::Bits, |_, b, _| {
        to_bytes(_mm_cvtepu16_epi64(from_bytes(b)))
    });
    xmm_case!(
        "pmovzxwq m",
        [0x66, 0x0f, 0x38, 0x34, 0x41, 0x10],
        Cmp::Bits,
        |_, b, _| to_bytes(_mm_cvtepu16_epi64(from_bytes(b)))
    );
    xmm_case!("pmovzxdq r", [0x66, 0x0f, 0x38, 0x35, 0xc1], Cmp::Bits, |_, b, _| {
        to_bytes(_mm_cvtepu32_epi64(from_bytes(b)))
    });
    xmm_case!(
        "pmovzxdq m",
        [0x66, 0x0f, 0x38, 0x35, 0x41, 0x10],
        Cmp::Bits,
        |_, b, _| to_bytes(_mm_cvtepu32_epi64(from_bytes(b)))
    );
    xmm_case!("pmovsxbw r", [0x66, 0x0f, 0x38, 0x20, 0xc1], Cmp::Bits, |_, b, _| {
        to_bytes(_mm_cvtepi8_epi16(from_bytes(b)))
    });
    xmm_case!(
        "pmovsxbw m",
        [0x66, 0x0f, 0x38, 0x20, 0x41, 0x10],
        Cmp::Bits,
        |_, b, _| to_bytes(_mm_cvtepi8_epi16(from_bytes(b)))
    );
    xmm_case!("pmovsxbd r", [0x66, 0x0f, 0x38, 0x21, 0xc1], Cmp::Bits, |_, b, _| {
        to_bytes(_mm_cvtepi8_epi32(from_bytes(b)))
    });
    xmm_case!(
        "pmovsxbd m",
        [0x66, 0x0f, 0x38, 0x21, 0x41, 0x10],
        Cmp::Bits,
        |_, b, _| to_bytes(_mm_cvtepi8_epi32(from_bytes(b)))
    );
    xmm_case!("pmovsxbq r", [0x66, 0x0f, 0x38, 0x22, 0xc1], Cmp::Bits, |_, b, _| {
        to_bytes(_mm_cvtepi8_epi64(from_bytes(b)))
    });
    xmm_case!(
        "pmovsxbq m",
        [0x66, 0x0f, 0x38, 0x22, 0x41, 0x10],
        Cmp::Bits,
        |_, b, _| to_bytes(_mm_cvtepi8_epi64(from_bytes(b)))
    );
    xmm_case!("pmovsxwd r", [0x66, 0x0f, 0x38, 0x23, 0xc1], Cmp::Bits, |_, b, _| {
        to_bytes(_mm_cvtepi16_epi32(from_bytes(b)))
    });
    xmm_case!(
        "pmovsxwd m",
        [0x66, 0x0f, 0x38, 0x23, 0x41, 0x10],
        Cmp::Bits,
        |_, b, _| to_bytes(_mm_cvtepi16_epi32(from_bytes(b)))
    );
    xmm_case!("pmovsxwq r", [0x66, 0x0f, 0x38, 0x24, 0xc1], Cmp::Bits, |_, b, _| {
        to_bytes(_mm_cvtepi16_epi64(from_bytes(b)))
    });
    xmm_case!(
        "pmovsxwq m",
        [0x66, 0x0f, 0x38, 0x24, 0x41, 0x10],
        Cmp::Bits,
        |_, b, _| to_bytes(_mm_cvtepi16_epi64(from_bytes(b)))
    );
    xmm_case!("pmovsxdq r", [0x66, 0x0f, 0x38, 0x25, 0xc1], Cmp::Bits, |_, b, _| {
        to_bytes(_mm_cvtepi32_epi64(from_bytes(b)))
    });
    xmm_case!(
        "pmovsxdq m",
        [0x66, 0x0f, 0x38, 0x25, 0x41, 0x10],
        Cmp::Bits,
        |_, b, _| to_bytes(_mm_cvtepi32_epi64(from_bytes(b)))
    );

    // Insertps + Blendvps + Blendvpd
    xmm_case!(
        "insertps r 0x95",
        [0x66, 0x0f, 0x3a, 0x21, 0xc1, 0x95],
        Cmp::Bits,
        |a, b, _| std::mem::transmute(_mm_insert_ps::<0x95>(to_ps(a), to_ps(b)))
    );
    xmm_case!(
        "insertps m 0x3a",
        [0x66, 0x0f, 0x3a, 0x21, 0x41, 0x10, 0x3a],
        Cmp::Bits,
        |a, b, _| {
            let m = _mm_load_ss(b.as_ptr() as *const f32);
            std::mem::transmute(_mm_insert_ps::<0x3a>(to_ps(a), m))
        }
    );
    // blendvps xmm1, xmm2, xmm0; movaps xmm0, xmm1
    xmm_case!(
        "blendvps",
        [0x66, 0x0f, 0x38, 0x14, 0xca, 0x0f, 0x28, 0xc1],
        Cmp::Bits,
        |a, b, c| std::mem::transmute(_mm_blendv_ps(to_ps(b), to_ps(c), to_ps(a)))
    );
    xmm_case!(
        "blendvpd",
        [0x66, 0x0f, 0x38, 0x15, 0xca, 0x0f, 0x28, 0xc1],
        Cmp::Bits,
        |a, b, c| std::mem::transmute(_mm_blendv_pd(to_pd(b), to_pd(c), to_pd(a)))
    );

    // Pinsrb / Pinsrw (r64) / Pinsrd / Pinsrq
    xmm_case!(
        "pinsrb r 9",
        [0x66, 0x0f, 0x3a, 0x20, 0xc0, 0x09],
        Cmp::Bits,
        |a, b, _| to_bytes(_mm_insert_epi8::<9>(from_bytes(a), b[0] as i32))
    );
    xmm_case!(
        "pinsrb m 5",
        [0x66, 0x0f, 0x3a, 0x20, 0x41, 0x10, 0x05],
        Cmp::Bits,
        |a, b, _| to_bytes(_mm_insert_epi8::<5>(from_bytes(a), b[0] as i32))
    );
    xmm_case!(
        "pinsrw r64 6",
        [0x66, 0x48, 0x0f, 0xc4, 0xc0, 0x06],
        Cmp::Bits,
        |a, b, _| to_bytes(_mm_insert_epi16::<6>(
            from_bytes(a),
            u16::from_le_bytes([b[0], b[1]]) as i32
        ))
    );
    xmm_case!(
        "pinsrd r 2",
        [0x66, 0x0f, 0x3a, 0x22, 0xc0, 0x02],
        Cmp::Bits,
        |a, b, _| to_bytes(_mm_insert_epi32::<2>(
            from_bytes(a),
            i32::from_le_bytes(b[0..4].try_into().unwrap())
        ))
    );
    xmm_case!(
        "pinsrd m 3",
        [0x66, 0x0f, 0x3a, 0x22, 0x41, 0x10, 0x03],
        Cmp::Bits,
        |a, b, _| to_bytes(_mm_insert_epi32::<3>(
            from_bytes(a),
            i32::from_le_bytes(b[0..4].try_into().unwrap())
        ))
    );
    xmm_case!(
        "pinsrq r 1",
        [0x66, 0x48, 0x0f, 0x3a, 0x22, 0xc0, 0x01],
        Cmp::Bits,
        |a, b, _| to_bytes(_mm_insert_epi64::<1>(
            from_bytes(a),
            i64::from_le_bytes(b[0..8].try_into().unwrap())
        ))
    );
    xmm_case!(
        "pinsrq m 0",
        [0x66, 0x48, 0x0f, 0x3a, 0x22, 0x41, 0x10, 0x00],
        Cmp::Bits,
        |a, b, _| to_bytes(_mm_insert_epi64::<0>(
            from_bytes(a),
            i64::from_le_bytes(b[0..8].try_into().unwrap())
        ))
    );

    // Pextrb / Pextrd / Pextrq (reg32, reg64, mem)
    v.push(Case {
        name: "pextrb r32 13",
        code: wrap_rax(&[0x66, 0x0f, 0x3a, 0x14, 0xc0, 0x0d]),
        cmp: Cmp::Bits,
        want: Box::new(move |inp| {
            let mut o = [0u8; 16];
            o[..8].copy_from_slice(&(inp[13] as u64).to_le_bytes());
            o
        }),
    });
    v.push(Case {
        name: "pextrb r64 7",
        code: wrap_rax(&[0x66, 0x48, 0x0f, 0x3a, 0x14, 0xc0, 0x07]),
        cmp: Cmp::Bits,
        want: Box::new(move |inp| {
            let mut o = [0u8; 16];
            o[..8].copy_from_slice(&(inp[7] as u64).to_le_bytes());
            o
        }),
    });
    v.push(Case {
        name: "pextrd r32 3",
        code: wrap_rax(&[0x66, 0x0f, 0x3a, 0x16, 0xc0, 0x03]),
        cmp: Cmp::Bits,
        want: Box::new(move |inp| {
            let mut o = [0u8; 16];
            let val = u32::from_le_bytes(inp[12..16].try_into().unwrap()) as u64;
            o[..8].copy_from_slice(&val.to_le_bytes());
            o
        }),
    });
    v.push(Case {
        name: "pextrq r64 1",
        code: wrap_rax(&[0x66, 0x48, 0x0f, 0x3a, 0x16, 0xc0, 0x01]),
        cmp: Cmp::Bits,
        want: Box::new(move |inp| {
            let mut o = [0u8; 16];
            o[..8].copy_from_slice(&inp[8..16]);
            o
        }),
    });
    v.push(Case {
        name: "pextrb m8 11",
        code: wrap_mem(&[0x66, 0x0f, 0x3a, 0x14, 0x02, 0x0b]),
        cmp: Cmp::Bits,
        want: Box::new(move |inp| {
            let mut o = [0u8; 16];
            o[0] = inp[11];
            o
        }),
    });
    v.push(Case {
        name: "pextrd m32 2",
        code: wrap_mem(&[0x66, 0x0f, 0x3a, 0x16, 0x02, 0x02]),
        cmp: Cmp::Bits,
        want: Box::new(move |inp| {
            let mut o = [0u8; 16];
            o[0..4].copy_from_slice(&inp[8..12]);
            o
        }),
    });
    v.push(Case {
        name: "pextrq m64 1",
        code: wrap_mem(&[0x66, 0x48, 0x0f, 0x3a, 0x16, 0x02, 0x01]),
        cmp: Cmp::Bits,
        want: Box::new(move |inp| {
            let mut o = [0u8; 16];
            o[0..8].copy_from_slice(&inp[8..16]);
            o
        }),
    });

    // Popcnt (16 / 32 / 64 + ZF)
    // mov r8, [rcx]; popcnt dst, r8; setz r9b; mov [rdx], rax; mov [rdx+8], r9b; ret
    v.push(Case {
        name: "popcnt16 + zf",
        code: vec![
            0x4c, 0x8b, 0x01, // mov r8, [rcx]
            0x48, 0xb8, 0x55, 0x55, 0x55, 0x55, 0x55, 0x55, 0x55, 0x55, // movabs rax, 0x5555...
            0x66, 0xf3, 0x41, 0x0f, 0xb8, 0xc0, // popcnt ax, r8w
            0x41, 0x0f, 0x94, 0xc1, // setz r9b
            0x48, 0x89, 0x02, // mov [rdx], rax
            0x44, 0x88, 0x4a, 0x08, // mov [rdx+8], r9b
            0xc3,
        ],
        cmp: Cmp::Bits,
        want: Box::new(|inp| {
            let w = u16::from_le_bytes(inp[0..2].try_into().unwrap());
            let mut o = [0u8; 16];
            let rax = (0x5555_5555_5555_0000u64) | (w.count_ones() as u64);
            o[0..8].copy_from_slice(&rax.to_le_bytes());
            o[8] = u8::from(w == 0);
            o
        }),
    });
    v.push(Case {
        name: "popcnt32 + zf",
        code: vec![
            0x4c, 0x8b, 0x01, // mov r8, [rcx]
            0x48, 0xb8, 0x55, 0x55, 0x55, 0x55, 0x55, 0x55, 0x55, 0x55, 0xf3, 0x41, 0x0f, 0xb8,
            0xc0, // popcnt eax, r8d
            0x41, 0x0f, 0x94, 0xc1, // setz r9b
            0x48, 0x89, 0x02, 0x44, 0x88, 0x4a, 0x08, 0xc3,
        ],
        cmp: Cmp::Bits,
        want: Box::new(|inp| {
            let w = u32::from_le_bytes(inp[0..4].try_into().unwrap());
            let mut o = [0u8; 16];
            o[0..8].copy_from_slice(&(w.count_ones() as u64).to_le_bytes());
            o[8] = u8::from(w == 0);
            o
        }),
    });
    v.push(Case {
        name: "popcnt64 + zf",
        code: vec![
            0x4c, 0x8b, 0x01, // mov r8, [rcx]
            0xf3, 0x49, 0x0f, 0xb8, 0xc0, // popcnt rax, r8
            0x41, 0x0f, 0x94, 0xc1, // setz r9b
            0x48, 0x89, 0x02, 0x44, 0x88, 0x4a, 0x08, 0xc3,
        ],
        cmp: Cmp::Bits,
        want: Box::new(|inp| {
            let w = u64::from_le_bytes(inp[0..8].try_into().unwrap());
            let mut o = [0u8; 16];
            o[0..8].copy_from_slice(&(w.count_ones() as u64).to_le_bytes());
            o[8] = u8::from(w == 0);
            o
        }),
    });
    v
}

const JS: &str = r#"
const fs = require('fs');
const [wasmF, inF, outF] = process.argv.slice(2);
const mem = new WebAssembly.Memory({ initial: 16 });
const m = new WebAssembly.Module(fs.readFileSync(wasmF));
const inst = new WebAssembly.Instance(m, { env: { mem } });
const u8 = new Uint8Array(mem.buffer);
const inp = fs.readFileSync(inF);
const n = inp.length / 48;
const out = Buffer.alloc(16 * n);
for (let k = 0; k < n; k++) {
  u8.set(inp.subarray(48 * k, 48 * k + 48), 0x10000);
  u8.fill(0, 0x20000, 0x20010);
  inst.exports.f_401000(0x80000n, 0x10000n, 0x20000n, 0n, 0n);
  out.set(u8.subarray(0x20000, 0x20010), 16 * k);
}
fs.writeFileSync(outF, out);
"#;

#[test]
fn m4a_simd_and_popcnt_match_host_cpu() {
    if !have("node") {
        eprintln!("SKIPPED node: not installed");
        return;
    }
    if !(std::is_x86_feature_detected!("sse4.2") && std::is_x86_feature_detected!("popcnt")) {
        eprintln!("SKIPPED host lacks sse4.2/popcnt");
        return;
    }
    let cases = unsafe { build_cases() };
    let mut s = 0x1234_5678_9abc_def1u64;
    // Edge-case vectors (zeros, all-ones, signed/unsigned boundaries, float specials)
    let mut ins: Vec<[u8; 48]> = vec![[0u8; 48], [0xffu8; 48], [0x80u8; 48], [0x7fu8; 48]];
    let f32s: [f32; 8] = [0.0, -0.0, 1.0, -2.5, 1e20, -1e-20, f32::INFINITY, f32::NAN];
    for _ in 0..200 {
        let mut blk = [0u8; 48];
        let mode = rng(&mut s) % 3;
        if mode == 0 {
            for j in 0..12 {
                let v = f32s[(rng(&mut s) % 8) as usize].to_bits();
                blk[4 * j..4 * j + 4].copy_from_slice(&v.to_le_bytes());
            }
        } else if mode == 1 {
            for j in 0..6 {
                let v = (f32s[(rng(&mut s) % 8) as usize] as f64).to_bits();
                blk[8 * j..8 * j + 8].copy_from_slice(&v.to_le_bytes());
            }
        } else {
            for j in 0..6 {
                let v = rng(&mut s);
                blk[8 * j..8 * j + 8].copy_from_slice(&v.to_le_bytes());
            }
        }
        ins.push(blk);
    }
    let dir = std::env::temp_dir().join(format!("ss-wasmgen-m4a-simd-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let mut flat = Vec::with_capacity(ins.len() * 48);
    for b in &ins {
        flat.extend_from_slice(b);
    }
    let inp = dir.join("in.bin");
    std::fs::write(&inp, &flat).unwrap();
    let js = dir.join("run.cjs");
    std::fs::write(&js, JS).unwrap();

    let mut failures = Vec::new();
    for (idx, c) in cases.iter().enumerate() {
        let conf = Config {
            export_funcs: true,
            ..Config::default()
        };
        let comp = match compile(&pe(&c.code), &[0x401000], &[], &conf) {
            Ok(x) => x,
            Err(e) => {
                failures.push(format!("{}: compile failed: {e}", c.name));
                continue;
            }
        };
        if !comp.fidx.contains_key(&0x401000) {
            failures.push(format!("{}: not lowered ({:?})", c.name, comp.report.reasons));
            continue;
        }
        let w = dir.join(format!("c-{idx}.wasm"));
        let outp = dir.join(format!("o-{idx}.bin"));
        std::fs::write(&w, &comp.wasm).unwrap();
        let o = Command::new("node")
            .arg(&js)
            .arg(&w)
            .arg(&inp)
            .arg(&outp)
            .output()
            .unwrap();
        if !o.status.success() {
            failures.push(format!(
                "{}: node failed: {}",
                c.name,
                String::from_utf8_lossy(&o.stderr)
            ));
            continue;
        }
        let got = std::fs::read(&outp).unwrap();
        for (k, blk) in ins.iter().enumerate() {
            let want = (c.want)(blk);
            let g: [u8; 16] = got[16 * k..16 * k + 16].try_into().unwrap();
            if !same(c.cmp, &g, &want) {
                failures.push(format!(
                    "{}: case #{k} mismatch\n  want {:02x?}\n  got  {:02x?}",
                    c.name, want, g
                ));
                break;
            }
        }
    }
    let _ = std::fs::remove_dir_all(&dir);
    assert!(failures.is_empty(), "\n{}", failures.join("\n"));
}

/// Also verify SSE3 FP (`haddps`, `haddpd`, `addsubps`, `addsubpd`) in hybrid TLS mode
/// with non-zero __tls_base on BOTH fast path (PE=1) and slow path (PE=0 -> ss_hyb_mx).
#[test]
fn sse3_fp_hybrid_tls_fast_and_slow_match_host() {
    if !have("node") || !std::is_x86_feature_detected!("sse3") {
        return;
    }
    #[target_feature(enable = "sse3")]
    unsafe fn eval(idx: usize, a: [u8; 16], b: [u8; 16]) -> [u8; 16] {
        match idx {
            0 => std::mem::transmute::<__m128, [u8; 16]>(_mm_hadd_ps(to_ps(a), to_ps(b))),
            1 => std::mem::transmute::<__m128d, [u8; 16]>(_mm_hadd_pd(to_pd(a), to_pd(b))),
            2 => std::mem::transmute::<__m128, [u8; 16]>(_mm_addsub_ps(to_ps(a), to_ps(b))),
            _ => std::mem::transmute::<__m128d, [u8; 16]>(_mm_addsub_pd(to_pd(a), to_pd(b))),
        }
    }
    let specs: &[(&str, [u8; 4], Cmp)] = &[
        ("haddps", [0xf2, 0x0f, 0x7c, 0xc1], Cmp::F32),
        ("haddpd", [0x66, 0x0f, 0x7c, 0xc1], Cmp::F64),
        ("addsubps", [0xf2, 0x0f, 0xd0, 0xc1], Cmp::F32),
        ("addsubpd", [0x66, 0x0f, 0xd0, 0xc1], Cmp::F64),
    ];
    let dir = std::env::temp_dir().join(format!("ss-wasmgen-sse3-hyb-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let js = dir.join("run.cjs");
    std::fs::write(&js, r#"
const fs=require('fs');
const [wasmF, inF, outF, mxcsrHex] = process.argv.slice(2);
const TLSBASE = 0x30000, OFF = 0x40, RB = TLSBASE + OFF, BUF = RB + 0x300;
const mem=new WebAssembly.Memory({initial:16,maximum:32768,shared:true});
const u8=new Uint8Array(mem.buffer), dv=new DataView(mem.buffer);
const m=new WebAssembly.Module(fs.readFileSync(wasmF));
const imports={c:{memory:mem, ss_ctx: new WebAssembly.Global({value:'i32'},0x40), ss_teb: new WebAssembly.Global({value:'i32'},0x1000), ss_dispatch_hook: new WebAssembly.Global({value:'i32'},0x3318), __tls_base:new WebAssembly.Global({value:'i32',mutable:true}, TLSBASE)}};
for (const i of WebAssembly.Module.imports(m)) {
  if (i.kind!=='function') continue;
  imports[i.module]=imports[i.module]||{};
  imports[i.module][i.name]=()=>{ throw new Error('unexpected '+i.module+'.'+i.name); };
}
let slow=0;
imports.c.ss_hyb_mx=(kind)=>{
  slow++;
  const da=BUF, sa=BUF+16, ra=BUF+32;
  if (kind===40) { for(let l=0;l<4;l++) dv.setFloat32(ra+4*l, dv.getFloat32(da+4*l,true)+dv.getFloat32(sa+4*l,true), true); }
  else if (kind===41) { for(let l=0;l<2;l++) dv.setFloat64(ra+8*l, dv.getFloat64(da+8*l,true)+dv.getFloat64(sa+8*l,true), true); }
  else if (kind===66) {
    dv.setFloat32(ra+0, dv.getFloat32(da+0,true)-dv.getFloat32(sa+0,true), true);
    dv.setFloat32(ra+4, dv.getFloat32(da+4,true)+dv.getFloat32(sa+4,true), true);
    dv.setFloat32(ra+8, dv.getFloat32(da+8,true)-dv.getFloat32(sa+8,true), true);
    dv.setFloat32(ra+12, dv.getFloat32(da+12,true)+dv.getFloat32(sa+12,true), true);
  } else if (kind===67) {
    dv.setFloat64(ra+0, dv.getFloat64(da+0,true)-dv.getFloat64(sa+0,true), true);
    dv.setFloat64(ra+8, dv.getFloat64(da+8,true)+dv.getFloat64(sa+8,true), true);
  } else throw new Error('bad kind '+kind);
};
const mx = parseInt(mxcsrHex, 16);
const inst=new WebAssembly.Instance(m,imports);
const inp=fs.readFileSync(inF), n=inp.length/32, out=Buffer.alloc(16*n);
for (let k=0;k<n;k++){
  u8.fill(0, 0x300, 0x340);
  dv.setUint32(RB+0x340, mx, true);
  u8.set(inp.subarray(32*k, 32*k+32), 0x10000);
  dv.setBigUint64(RB+8*4, 0x80000n, true);
  dv.setBigUint64(RB+8*1, 0x10000n, true);
  dv.setBigUint64(RB+8*2, 0x20000n, true);
  inst.exports.f_401000();
  out.set(u8.subarray(0x20000, 0x20010), 16*k);
}
if (mx === 0x1f80 && slow === 0) throw new Error('slow path never hit');
fs.writeFileSync(outF, out);
"#).unwrap();
    let vals: &[[f32; 8]] = &[
        [1.5, -2.25, 3.0, 4.5, -5.0, 6.25, 7.5, -8.0],
        [0.0, -0.0, 1e10, -1e10, 0.125, 0.25, 0.5, 1.0],
        [100.0, 200.0, -300.0, 400.0, 1.0, 2.0, 3.0, 4.0],
    ];
    let mut flat = Vec::new();
    for v in vals {
        for &f in v {
            flat.extend_from_slice(&f.to_le_bytes());
        }
    }
    let inp = dir.join("in.bin");
    std::fs::write(&inp, &flat).unwrap();

    for (idx, &(name, op, cmp)) in specs.iter().enumerate() {
        let mut code = vec![0x0f, 0x10, 0x01, 0x0f, 0x10, 0x49, 0x10];
        code.extend_from_slice(&op);
        code.extend_from_slice(&[0x0f, 0x11, 0x02, 0xc3]);
        let mut ci = HashMap::new();
        ci.insert("dummy".into(), "ss_imp_dummy".into());
        let conf = Config {
            hybrid_r: Some(0x2000),
            hybrid_x: Some(0x2200),
            hybrid_mx: Some((0x3000, 0x3100)),
            c_imports: Some(ci),
            mem_import: Some(("c".into(), "memory".into())),
            teb: true,
            tls_ctx: true,
            hybrid_only: Some(HashSet::from([0x401000u64])),
            ..Config::default()
        };
        let comp = compile(&pe(&code), &[0x401000], &[], &conf).expect(name);
        assert!(comp.fidx.contains_key(&0x401000), "{name} not lowered");
        let w = dir.join(format!("{name}.wasm"));
        std::fs::write(&w, &comp.wasm).unwrap();
        for mx in ["1fa0", "1f80"] {
            let outp = dir.join(format!("{name}-{mx}.bin"));
            let o = Command::new("node")
                .arg(&js)
                .arg(&w)
                .arg(&inp)
                .arg(&outp)
                .arg(mx)
                .output()
                .unwrap();
            assert!(
                o.status.success(),
                "{name} mx={mx}: {}",
                String::from_utf8_lossy(&o.stderr)
            );
            let got = std::fs::read(&outp).unwrap();
            for k in 0..vals.len() {
                let a: [u8; 16] = flat[32 * k..32 * k + 16].try_into().unwrap();
                let b: [u8; 16] = flat[32 * k + 16..32 * k + 32].try_into().unwrap();
                let want = unsafe { eval(idx, a, b) };
                let g: [u8; 16] = got[16 * k..16 * k + 16].try_into().unwrap();
                assert!(same(cmp, &g, &want), "{name} mx={mx} k={k} mismatch");
            }
        }
    }
    let _ = std::fs::remove_dir_all(&dir);
}
