use iced_x86::{Instruction, Mnemonic, OpKind, Register};

use crate::alu::{calc_ea, op_size_bytes, read_op, write_gpr, write_op, xmm_idx};
use crate::flags::{set_comi, AF, CF, OF, PF, SF, ZF};
use crate::{FleCtx, Host, RAX, RCX, RDX};

#[inline]
fn to_bytes(x: [u64; 2]) -> [u8; 16] {
    let mut b = [0u8; 16];
    b[..8].copy_from_slice(&x[0].to_le_bytes());
    b[8..].copy_from_slice(&x[1].to_le_bytes());
    b
}

#[inline]
fn from_bytes(b: [u8; 16]) -> [u64; 2] {
    [
        u64::from_le_bytes([b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]]),
        u64::from_le_bytes([b[8], b[9], b[10], b[11], b[12], b[13], b[14], b[15]]),
    ]
}

#[inline]
fn to_u16s(x: [u64; 2]) -> [u16; 8] {
    let b = to_bytes(x);
    let mut out = [0u16; 8];
    for i in 0..8 {
        out[i] = u16::from_le_bytes([b[2 * i], b[2 * i + 1]]);
    }
    out
}

#[inline]
fn from_u16s(w: [u16; 8]) -> [u64; 2] {
    let mut b = [0u8; 16];
    for i in 0..8 {
        b[2 * i..2 * i + 2].copy_from_slice(&w[i].to_le_bytes());
    }
    from_bytes(b)
}

#[inline]
fn to_u32s(x: [u64; 2]) -> [u32; 4] {
    [x[0] as u32, (x[0] >> 32) as u32, x[1] as u32, (x[1] >> 32) as u32]
}

#[inline]
fn from_u32s(d: [u32; 4]) -> [u64; 2] {
    [
        (d[0] as u64) | ((d[1] as u64) << 32),
        (d[2] as u64) | ((d[3] as u64) << 32),
    ]
}

#[inline]
fn to_f32s(x: [u64; 2]) -> [f32; 4] {
    let d = to_u32s(x);
    [
        f32::from_bits(d[0]),
        f32::from_bits(d[1]),
        f32::from_bits(d[2]),
        f32::from_bits(d[3]),
    ]
}

#[inline]
fn from_f32s(f: [f32; 4]) -> [u64; 2] {
    from_u32s([f[0].to_bits(), f[1].to_bits(), f[2].to_bits(), f[3].to_bits()])
}

#[inline]
fn to_f64s(x: [u64; 2]) -> [f64; 2] {
    [f64::from_bits(x[0]), f64::from_bits(x[1])]
}

#[inline]
fn from_f64s(f: [f64; 2]) -> [u64; 2] {
    [f[0].to_bits(), f[1].to_bits()]
}

fn read_xmm_op<H: Host>(ctx: &FleCtx, host: &H, insn: &Instruction, op: u32) -> [u64; 2] {
    match insn.op_kind(op) {
        OpKind::Register => {
            let i = xmm_idx(insn.op_register(op)).unwrap_or(0);
            ctx.x[i]
        }
        OpKind::Memory => {
            let ea = calc_ea(ctx, insn);
            let sz = insn.memory_size().size();
            match sz {
                16 => [
                    host.read_int(ctx, insn.ip(), ea, 8),
                    host.read_int(ctx, insn.ip(), ea.wrapping_add(8), 8),
                ],
                8 => [host.read_int(ctx, insn.ip(), ea, 8), 0],
                4 => [host.read_int(ctx, insn.ip(), ea, 4), 0],
                2 => [host.read_int(ctx, insn.ip(), ea, 2), 0],
                1 => [host.read_int(ctx, insn.ip(), ea, 1), 0],
                _ => [
                    host.read_int(ctx, insn.ip(), ea, 8),
                    host.read_int(ctx, insn.ip(), ea.wrapping_add(8), 8),
                ],
            }
        }
        _ => [0, 0],
    }
}

#[inline]
fn sse_f32_bin(a: f32, b: f32, f: impl FnOnce(f32, f32) -> f32) -> f32 {
    if a.is_nan() {
        f32::from_bits(a.to_bits() | 0x0040_0000)
    } else if b.is_nan() {
        f32::from_bits(b.to_bits() | 0x0040_0000)
    } else {
        f(a, b)
    }
}

#[inline]
fn sse_f64_bin(a: f64, b: f64, f: impl FnOnce(f64, f64) -> f64) -> f64 {
    if a.is_nan() {
        f64::from_bits(a.to_bits() | 0x0008_0000_0000_0000)
    } else if b.is_nan() {
        f64::from_bits(b.to_bits() | 0x0008_0000_0000_0000)
    } else {
        f(a, b)
    }
}

#[inline]
fn cmp_f32(a: f32, b: f32, pred: u8) -> u32 {
    let ok = match pred & 7 {
        0 => a == b,
        1 => a < b,
        2 => a <= b,
        3 => a.is_nan() || b.is_nan(),
        4 => a != b,
        5 => a.partial_cmp(&b) != Some(core::cmp::Ordering::Less),
        6 => matches!(a.partial_cmp(&b), Some(core::cmp::Ordering::Greater) | None),
        7 => !a.is_nan() && !b.is_nan(),
        _ => false,
    };
    if ok {
        u32::MAX
    } else {
        0
    }
}

#[inline]
fn cmp_f64(a: f64, b: f64, pred: u8) -> u64 {
    let ok = match pred & 7 {
        0 => a == b,
        1 => a < b,
        2 => a <= b,
        3 => a.is_nan() || b.is_nan(),
        4 => a != b,
        5 => a.partial_cmp(&b) != Some(core::cmp::Ordering::Less),
        6 => matches!(a.partial_cmp(&b), Some(core::cmp::Ordering::Greater) | None),
        7 => !a.is_nan() && !b.is_nan(),
        _ => false,
    };
    if ok {
        u64::MAX
    } else {
        0
    }
}

#[inline]
fn round_f32(v: f32, mode: u32) -> f32 {
    match mode & 3 {
        0 => v.round_ties_even(),
        1 => v.floor(),
        2 => v.ceil(),
        _ => v.trunc(),
    }
}

#[inline]
fn round_f64(v: f64, mode: u32) -> f64 {
    match mode & 3 {
        0 => v.round_ties_even(),
        1 => v.floor(),
        2 => v.ceil(),
        _ => v.trunc(),
    }
}

#[inline]
fn f64_to_i32_sse(v: f64) -> i32 {
    if !(-2147483648.0..2147483648.0).contains(&v) {
        i32::MIN
    } else {
        v as i32
    }
}

#[inline]
fn f64_to_i64_sse(v: f64) -> i64 {
    if !(-9223372036854775808.0..9223372036854775808.0).contains(&v) {
        i64::MIN
    } else {
        v as i64
    }
}

#[inline]
fn f32_to_i32_sse(v: f32) -> i32 {
    if !(-2147483648.0..2147483648.0).contains(&v) {
        i32::MIN
    } else {
        v as i32
    }
}

#[inline]
fn f32_to_i64_sse(v: f32) -> i64 {
    if !(-9223372036854775808.0..9223372036854775808.0).contains(&v) {
        i64::MIN
    } else {
        v as i64
    }
}

#[inline]
fn sat_i8(v: i32) -> u8 {
    v.clamp(i8::MIN as i32, i8::MAX as i32) as i8 as u8
}

#[inline]
fn sat_u8(v: i32) -> u8 {
    v.clamp(0, u8::MAX as i32) as u8
}

#[inline]
fn sat_i16(v: i32) -> u16 {
    v.clamp(i16::MIN as i32, i16::MAX as i32) as i16 as u16
}

#[inline]
fn sat_u16(v: i32) -> u16 {
    v.clamp(0, u16::MAX as i32) as u16
}

fn shift_count<H: Host>(ctx: &FleCtx, host: &H, insn: &Instruction) -> u64 {
    match insn.op_kind(1) {
        OpKind::Immediate8 => insn.immediate8() as u64,
        OpKind::Register | OpKind::Memory => read_xmm_op(ctx, host, insn, 1)[0],
        _ => 0,
    }
}

/// SSE4.2 PCMPISTRI / PCMPISTRM / PCMPESTRI / PCMPESTRM.
fn exec_pcmpstr(ctx: &mut FleCtx, a_raw: [u64; 2], b_raw: [u64; 2], imm8: u8, explicit: bool, mask_out: bool) {
    let is_word = (imm8 & 1) != 0;
    let is_signed = (imm8 & 2) != 0;
    let agg = (imm8 >> 2) & 3;
    let pol = (imm8 >> 4) & 3;
    let out_sel = (imm8 & 0x40) != 0;
    let n: usize = if is_word { 8 } else { 16 };

    let mut a = [0i32; 16];
    let mut b = [0i32; 16];
    if is_word {
        let aw = to_u16s(a_raw);
        let bw = to_u16s(b_raw);
        for i in 0..8 {
            a[i] = if is_signed { aw[i] as i16 as i32 } else { aw[i] as i32 };
            b[i] = if is_signed { bw[i] as i16 as i32 } else { bw[i] as i32 };
        }
    } else {
        let ab = to_bytes(a_raw);
        let bb = to_bytes(b_raw);
        for i in 0..16 {
            a[i] = if is_signed { ab[i] as i8 as i32 } else { ab[i] as i32 };
            b[i] = if is_signed { bb[i] as i8 as i32 } else { bb[i] as i32 };
        }
    }

    let (len_a, len_b) = if explicit {
        let la = (ctx.r[RAX] as i32).unsigned_abs().min(n as u32) as usize;
        let lb = (ctx.r[RDX] as i32).unsigned_abs().min(n as u32) as usize;
        (la, lb)
    } else {
        let la = (0..n).position(|i| a[i] == 0).unwrap_or(n);
        let lb = (0..n).position(|j| b[j] == 0).unwrap_or(n);
        (la, lb)
    };

    let mut cmp = [[false; 16]; 16];
    for i in 0..n {
        let va = i < len_a;
        for j in 0..n {
            let vb = j < len_b;
            cmp[i][j] = match (va, vb) {
                (true, true) => match agg {
                    1 => {
                        if (i & 1) == 0 {
                            b[j] >= a[i]
                        } else {
                            b[j] <= a[i]
                        }
                    }
                    _ => a[i] == b[j],
                },
                (false, true) => agg == 3,
                (true, false) => false,
                (false, false) => agg == 2 || agg == 3,
            };
        }
    }

    let mut res1: u16 = 0;
    match agg {
        0 => {
            for j in 0..n {
                if cmp[..n].iter().any(|row| row[j]) {
                    res1 |= 1u16 << j;
                }
            }
        }
        1 => {
            for j in 0..n {
                if cmp[..n - (n & 1)]
                    .as_chunks::<2>()
                    .0
                    .iter()
                    .any(|pair| pair[0][j] && pair[1][j])
                {
                    res1 |= 1u16 << j;
                }
            }
        }
        2 => {
            for (j, row) in cmp.iter().enumerate().take(n) {
                if row[j] {
                    res1 |= 1u16 << j;
                }
            }
        }
        _ => {
            for j in 0..n {
                if (0..n - j).all(|k| cmp[k][j + k]) {
                    res1 |= 1u16 << j;
                }
            }
        }
    }

    let mask_n: u16 = if n == 16 { 0xffff } else { 0x00ff };
    let res2: u16 = match pol {
        1 => (!res1) & mask_n,
        3 => {
            let valid_b: u16 = if len_b >= 16 {
                0xffff
            } else {
                ((1u32 << len_b) - 1) as u16
            };
            res1 ^ valid_b
        }
        _ => res1,
    };

    if mask_out {
        if !out_sel {
            ctx.x[0] = [res2 as u64, 0];
        } else if is_word {
            let mut w = [0u16; 8];
            for (j, slot) in w.iter_mut().enumerate() {
                if (res2 & (1 << j)) != 0 {
                    *slot = 0xffff;
                }
            }
            ctx.x[0] = from_u16s(w);
        } else {
            let mut bs = [0u8; 16];
            for (j, slot) in bs.iter_mut().enumerate() {
                if (res2 & (1 << j)) != 0 {
                    *slot = 0xff;
                }
            }
            ctx.x[0] = from_bytes(bs);
        }
    } else {
        let idx = if res2 == 0 {
            n as u64
        } else if !out_sel {
            res2.trailing_zeros() as u64
        } else {
            (15 - res2.leading_zeros()) as u64
        };
        ctx.r[RCX] = idx;
    }

    ctx.fl[CF] = (res2 != 0) as u8;
    ctx.fl[ZF] = (len_b < n) as u8;
    ctx.fl[SF] = (len_a < n) as u8;
    ctx.fl[OF] = (res2 & 1) as u8;
    ctx.fl[AF] = 0;
    ctx.fl[PF] = 0;
}

fn mm_idx(r: Register) -> Option<usize> {
    use Register as R;
    Some(match r {
        R::MM0 => 0,
        R::MM1 => 1,
        R::MM2 => 2,
        R::MM3 => 3,
        R::MM4 => 4,
        R::MM5 => 5,
        R::MM6 => 6,
        R::MM7 => 7,
        _ => return None,
    })
}

fn read_mm_op<H: Host>(ctx: &FleCtx, mm: &[u64; 8], host: &H, insn: &Instruction, op: u32) -> u64 {
    match insn.op_kind(op) {
        OpKind::Register => mm[mm_idx(insn.op_register(op)).unwrap_or(0)],
        OpKind::Memory => host.read_int(ctx, insn.ip(), calc_ea(ctx, insn), 8),
        _ => insn.immediate(op),
    }
}

fn exec_mmx<H: Host>(ctx: &mut FleCtx, mm: &mut [u64; 8], host: &mut H, insn: &Instruction) -> bool {
    use Mnemonic as M;
    let m = insn.mnemonic();
    let w4 = |v: u64| [v as u16, (v >> 16) as u16, (v >> 32) as u16, (v >> 48) as u16];
    let pk4 = |w: [u16; 4]| (w[0] as u64) | ((w[1] as u64) << 16) | ((w[2] as u64) << 32) | ((w[3] as u64) << 48);
    match m {
        M::Movd => {
            if let Some(d) = mm_idx(insn.op_register(0)) {
                mm[d] = read_op(ctx, host, insn, 1, 4) & 0xffff_ffff;
            } else {
                let s = mm[mm_idx(insn.op_register(1)).unwrap_or(0)];
                write_op(ctx, host, insn, 0, 4, s & 0xffff_ffff);
            }
            true
        }
        M::Movq => {
            if insn.op_kind(0) == OpKind::Register && mm_idx(insn.op_register(0)).is_some() {
                let d = mm_idx(insn.op_register(0)).unwrap();
                mm[d] = if insn.op_kind(1) == OpKind::Register && mm_idx(insn.op_register(1)).is_some() {
                    mm[mm_idx(insn.op_register(1)).unwrap()]
                } else {
                    read_op(ctx, host, insn, 1, 8)
                };
            } else {
                let s = mm[mm_idx(insn.op_register(1)).unwrap_or(0)];
                write_op(ctx, host, insn, 0, 8, s);
            }
            true
        }
        M::Pxor | M::Por | M::Pand | M::Pandn => {
            let d = mm_idx(insn.op_register(0)).unwrap_or(0);
            let s = read_mm_op(ctx, mm, host, insn, 1);
            mm[d] = match m {
                M::Pxor => mm[d] ^ s,
                M::Por => mm[d] | s,
                M::Pand => mm[d] & s,
                _ => (!mm[d]) & s,
            };
            true
        }
        M::Paddw | M::Psubw | M::Psubsw | M::Paddsw | M::Pmulhw | M::Pmulhuw | M::Pmullw => {
            let d = mm_idx(insn.op_register(0)).unwrap_or(0);
            let a = w4(mm[d]);
            let b = w4(read_mm_op(ctx, mm, host, insn, 1));
            let mut o = [0u16; 4];
            for i in 0..4 {
                o[i] = match m {
                    M::Paddw => a[i].wrapping_add(b[i]),
                    M::Psubw => a[i].wrapping_sub(b[i]),
                    M::Paddsw => sat_i16(a[i] as i16 as i32 + b[i] as i16 as i32),
                    M::Psubsw => sat_i16(a[i] as i16 as i32 - b[i] as i16 as i32),
                    M::Pmullw => a[i].wrapping_mul(b[i]),
                    M::Pmulhw => (((a[i] as i16 as i32) * (b[i] as i16 as i32)) >> 16) as u16,
                    M::Pmulhuw => (((a[i] as u32) * (b[i] as u32)) >> 16) as u16,
                    _ => unreachable!(),
                };
            }
            mm[d] = pk4(o);
            true
        }
        M::Packuswb => {
            let d = mm_idx(insn.op_register(0)).unwrap_or(0);
            let a = w4(mm[d]);
            let b = w4(read_mm_op(ctx, mm, host, insn, 1));
            let mut bs = [0u8; 8];
            for i in 0..4 {
                bs[i] = sat_u8(a[i] as i16 as i32);
                bs[4 + i] = sat_u8(b[i] as i16 as i32);
            }
            mm[d] = u64::from_le_bytes(bs);
            true
        }
        M::Punpcklbw => {
            let d = mm_idx(insn.op_register(0)).unwrap_or(0);
            let a = mm[d].to_le_bytes();
            let b = read_mm_op(ctx, mm, host, insn, 1).to_le_bytes();
            mm[d] = u64::from_le_bytes([a[0], b[0], a[1], b[1], a[2], b[2], a[3], b[3]]);
            true
        }
        M::Pshufw => {
            let d = mm_idx(insn.op_register(0)).unwrap_or(0);
            let s = w4(read_mm_op(ctx, mm, host, insn, 1));
            let imm = insn.immediate8() as usize;
            mm[d] = pk4([s[imm & 3], s[(imm >> 2) & 3], s[(imm >> 4) & 3], s[(imm >> 6) & 3]]);
            true
        }
        M::Psllw | M::Psrlw | M::Psraw => {
            let d = mm_idx(insn.op_register(0)).unwrap_or(0);
            let c = read_mm_op(ctx, mm, host, insn, 1);
            let mut a = w4(mm[d]);
            for v in &mut a {
                *v = match m {
                    M::Psllw => {
                        if c >= 16 {
                            0
                        } else {
                            *v << (c as u32)
                        }
                    }
                    M::Psrlw => {
                        if c >= 16 {
                            0
                        } else {
                            *v >> (c as u32)
                        }
                    }
                    _ => ((*v as i16) >> (c.min(15) as u32)) as u16,
                };
            }
            mm[d] = pk4(a);
            true
        }
        _ => false,
    }
}

/// Returns true if instruction was handled as SSE/SSE2/SSSE3/SSE4/MMX/MXCSR/VZEROUPPER.
pub fn exec_sse<H: Host>(ctx: &mut FleCtx, mm: &mut [u64; 8], host: &mut H, insn: &Instruction) -> bool {
    use Mnemonic as M;
    let m = insn.mnemonic();
    if m == M::Emms {
        *mm = [0; 8];
        return true;
    }
    if (0..insn.op_count()).any(|k| insn.op_kind(k) == OpKind::Register && mm_idx(insn.op_register(k)).is_some()) {
        return exec_mmx(ctx, mm, host, insn);
    }
    let rc = (ctx.mxcsr >> 13) & 3;

    match m {
        M::Vzeroupper => {
            ctx.yh = [[0; 2]; 16];
            true
        }
        M::Vzeroall => {
            ctx.x = [[0; 2]; 16];
            ctx.yh = [[0; 2]; 16];
            true
        }
        M::Ldmxcsr => {
            let ea = calc_ea(ctx, insn);
            ctx.mxcsr = host.read_int(ctx, insn.ip(), ea, 4) as u32;
            true
        }
        M::Stmxcsr => {
            let ea = calc_ea(ctx, insn);
            host.write_int(ctx, insn.ip(), ea, 4, ctx.mxcsr as u64);
            true
        }

        // ---- 128-bit moves ----
        M::Movaps
        | M::Movapd
        | M::Movups
        | M::Movupd
        | M::Movdqa
        | M::Movdqu
        | M::Movntps
        | M::Movntpd
        | M::Movntdq
        | M::Movntdqa
        | M::Lddqu => {
            if insn.op_kind(0) == OpKind::Memory {
                let s = ctx.x[xmm_idx(insn.op_register(1)).unwrap_or(0)];
                let ea = calc_ea(ctx, insn);
                host.write_int(ctx, insn.ip(), ea, 8, s[0]);
                host.write_int(ctx, insn.ip(), ea.wrapping_add(8), 8, s[1]);
            } else {
                let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
                ctx.x[d] = read_xmm_op(ctx, host, insn, 1);
            }
            true
        }
        M::Movss => {
            if insn.op_kind(0) == OpKind::Memory {
                let s = ctx.x[xmm_idx(insn.op_register(1)).unwrap_or(0)];
                host.write_int(ctx, insn.ip(), calc_ea(ctx, insn), 4, s[0] & 0xffff_ffff);
            } else {
                let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
                if insn.op_kind(1) == OpKind::Memory {
                    ctx.x[d] = [host.read_int(ctx, insn.ip(), calc_ea(ctx, insn), 4), 0];
                } else {
                    let s = ctx.x[xmm_idx(insn.op_register(1)).unwrap_or(0)];
                    ctx.x[d][0] = (ctx.x[d][0] & !0xffff_ffff) | (s[0] & 0xffff_ffff);
                }
            }
            true
        }
        M::Movsd => {
            if insn.op_kind(0) == OpKind::Memory {
                let s = ctx.x[xmm_idx(insn.op_register(1)).unwrap_or(0)];
                host.write_int(ctx, insn.ip(), calc_ea(ctx, insn), 8, s[0]);
            } else {
                let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
                if insn.op_kind(1) == OpKind::Memory {
                    ctx.x[d] = [host.read_int(ctx, insn.ip(), calc_ea(ctx, insn), 8), 0];
                } else {
                    let s = ctx.x[xmm_idx(insn.op_register(1)).unwrap_or(0)];
                    ctx.x[d][0] = s[0];
                }
            }
            true
        }
        M::Movd => {
            if let Some(d) = xmm_idx(insn.op_register(0)) {
                let v = read_op(ctx, host, insn, 1, 4) & 0xffff_ffff;
                ctx.x[d] = [v, 0];
            } else {
                let s = ctx.x[xmm_idx(insn.op_register(1)).unwrap_or(0)];
                write_op(ctx, host, insn, 0, 4, s[0] & 0xffff_ffff);
            }
            true
        }
        M::Movq => {
            if insn.op_kind(0) == OpKind::Register && xmm_idx(insn.op_register(0)).is_some() {
                let d = xmm_idx(insn.op_register(0)).unwrap();
                let v = if insn.op_kind(1) == OpKind::Register && xmm_idx(insn.op_register(1)).is_some() {
                    ctx.x[xmm_idx(insn.op_register(1)).unwrap()][0]
                } else {
                    read_op(ctx, host, insn, 1, 8)
                };
                ctx.x[d] = [v, 0];
            } else {
                let s = ctx.x[xmm_idx(insn.op_register(1)).unwrap_or(0)];
                write_op(ctx, host, insn, 0, 8, s[0]);
            }
            true
        }
        M::Movlps | M::Movlpd => {
            if insn.op_kind(0) == OpKind::Memory {
                let s = ctx.x[xmm_idx(insn.op_register(1)).unwrap_or(0)];
                host.write_int(ctx, insn.ip(), calc_ea(ctx, insn), 8, s[0]);
            } else {
                let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
                ctx.x[d][0] = host.read_int(ctx, insn.ip(), calc_ea(ctx, insn), 8);
            }
            true
        }
        M::Movhps | M::Movhpd => {
            if insn.op_kind(0) == OpKind::Memory {
                let s = ctx.x[xmm_idx(insn.op_register(1)).unwrap_or(0)];
                host.write_int(ctx, insn.ip(), calc_ea(ctx, insn), 8, s[1]);
            } else {
                let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
                ctx.x[d][1] = host.read_int(ctx, insn.ip(), calc_ea(ctx, insn), 8);
            }
            true
        }
        M::Movlhps => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let s = ctx.x[xmm_idx(insn.op_register(1)).unwrap_or(0)];
            ctx.x[d][1] = s[0];
            true
        }
        M::Movhlps => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let s = ctx.x[xmm_idx(insn.op_register(1)).unwrap_or(0)];
            ctx.x[d][0] = s[1];
            true
        }
        M::Movddup => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let s = read_xmm_op(ctx, host, insn, 1);
            ctx.x[d] = [s[0], s[0]];
            true
        }
        M::Movsldup => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let s = to_u32s(read_xmm_op(ctx, host, insn, 1));
            ctx.x[d] = from_u32s([s[0], s[0], s[2], s[2]]);
            true
        }
        M::Movshdup => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let s = to_u32s(read_xmm_op(ctx, host, insn, 1));
            ctx.x[d] = from_u32s([s[1], s[1], s[3], s[3]]);
            true
        }
        M::Movmskps => {
            let s = to_u32s(ctx.x[xmm_idx(insn.op_register(1)).unwrap_or(0)]);
            let mut bits = 0u64;
            for (i, &lane) in s.iter().enumerate() {
                bits |= ((lane >> 31) as u64) << i;
            }
            let _ = write_gpr(ctx, insn.op_register(0), bits);
            true
        }
        M::Movmskpd => {
            let s = ctx.x[xmm_idx(insn.op_register(1)).unwrap_or(0)];
            let bits = (s[0] >> 63) | ((s[1] >> 63) << 1);
            let _ = write_gpr(ctx, insn.op_register(0), bits);
            true
        }
        M::Pmovmskb => {
            let s = to_bytes(ctx.x[xmm_idx(insn.op_register(1)).unwrap_or(0)]);
            let mut bits = 0u64;
            for (i, &byte) in s.iter().enumerate() {
                bits |= ((byte >> 7) as u64) << i;
            }
            let _ = write_gpr(ctx, insn.op_register(0), bits);
            true
        }

        // ---- Bitwise ----
        M::Xorps | M::Xorpd | M::Pxor => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let s = read_xmm_op(ctx, host, insn, 1);
            ctx.x[d] = [ctx.x[d][0] ^ s[0], ctx.x[d][1] ^ s[1]];
            true
        }
        M::Andps | M::Andpd | M::Pand => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let s = read_xmm_op(ctx, host, insn, 1);
            ctx.x[d] = [ctx.x[d][0] & s[0], ctx.x[d][1] & s[1]];
            true
        }
        M::Andnps | M::Andnpd | M::Pandn => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let s = read_xmm_op(ctx, host, insn, 1);
            ctx.x[d] = [(!ctx.x[d][0]) & s[0], (!ctx.x[d][1]) & s[1]];
            true
        }
        M::Orps | M::Orpd | M::Por => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let s = read_xmm_op(ctx, host, insn, 1);
            ctx.x[d] = [ctx.x[d][0] | s[0], ctx.x[d][1] | s[1]];
            true
        }
        M::Ptest => {
            let a = ctx.x[xmm_idx(insn.op_register(0)).unwrap_or(0)];
            let b = read_xmm_op(ctx, host, insn, 1);
            ctx.fl[ZF] = ((a[0] & b[0]) == 0 && (a[1] & b[1]) == 0) as u8;
            ctx.fl[CF] = (((!a[0]) & b[0]) == 0 && ((!a[1]) & b[1]) == 0) as u8;
            ctx.fl[OF] = 0;
            ctx.fl[SF] = 0;
            ctx.fl[AF] = 0;
            ctx.fl[PF] = 0;
            true
        }

        // ---- Scalar / Packed FP arithmetic ----
        M::Addss | M::Subss | M::Mulss | M::Divss | M::Minss | M::Maxss | M::Sqrtss | M::Rcpss | M::Rsqrtss => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let mut df = to_f32s(ctx.x[d]);
            let sf = to_f32s(read_xmm_op(ctx, host, insn, 1));
            df[0] = match m {
                M::Addss => sse_f32_bin(df[0], sf[0], |a, b| a + b),
                M::Subss => sse_f32_bin(df[0], sf[0], |a, b| a - b),
                M::Mulss => sse_f32_bin(df[0], sf[0], |a, b| a * b),
                M::Divss => sse_f32_bin(df[0], sf[0], |a, b| a / b),
                M::Minss => {
                    if df[0] < sf[0] {
                        df[0]
                    } else {
                        sf[0]
                    }
                }
                M::Maxss => {
                    if df[0] > sf[0] {
                        df[0]
                    } else {
                        sf[0]
                    }
                }
                M::Sqrtss => sf[0].sqrt(),
                M::Rcpss => 1.0f32 / sf[0],
                M::Rsqrtss => 1.0f32 / sf[0].sqrt(),
                _ => unreachable!(),
            };
            ctx.x[d] = from_f32s(df);
            true
        }
        M::Addsd | M::Subsd | M::Mulsd | M::Divsd | M::Minsd | M::Maxsd | M::Sqrtsd => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let mut df = to_f64s(ctx.x[d]);
            let sf = to_f64s(read_xmm_op(ctx, host, insn, 1));
            df[0] = match m {
                M::Addsd => sse_f64_bin(df[0], sf[0], |a, b| a + b),
                M::Subsd => sse_f64_bin(df[0], sf[0], |a, b| a - b),
                M::Mulsd => sse_f64_bin(df[0], sf[0], |a, b| a * b),
                M::Divsd => sse_f64_bin(df[0], sf[0], |a, b| a / b),
                M::Minsd => {
                    if df[0] < sf[0] {
                        df[0]
                    } else {
                        sf[0]
                    }
                }
                M::Maxsd => {
                    if df[0] > sf[0] {
                        df[0]
                    } else {
                        sf[0]
                    }
                }
                M::Sqrtsd => sf[0].sqrt(),
                _ => unreachable!(),
            };
            ctx.x[d] = from_f64s(df);
            true
        }
        M::Addps | M::Subps | M::Mulps | M::Divps | M::Minps | M::Maxps | M::Sqrtps | M::Rcpps | M::Rsqrtps => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let df = to_f32s(ctx.x[d]);
            let sf = to_f32s(read_xmm_op(ctx, host, insn, 1));
            let mut out = [0.0f32; 4];
            for i in 0..4 {
                out[i] = match m {
                    M::Addps => sse_f32_bin(df[i], sf[i], |a, b| a + b),
                    M::Subps => sse_f32_bin(df[i], sf[i], |a, b| a - b),
                    M::Mulps => sse_f32_bin(df[i], sf[i], |a, b| a * b),
                    M::Divps => sse_f32_bin(df[i], sf[i], |a, b| a / b),
                    M::Minps => {
                        if df[i] < sf[i] {
                            df[i]
                        } else {
                            sf[i]
                        }
                    }
                    M::Maxps => {
                        if df[i] > sf[i] {
                            df[i]
                        } else {
                            sf[i]
                        }
                    }
                    M::Sqrtps => sf[i].sqrt(),
                    M::Rcpps => 1.0f32 / sf[i],
                    M::Rsqrtps => 1.0f32 / sf[i].sqrt(),
                    _ => unreachable!(),
                };
            }
            ctx.x[d] = from_f32s(out);
            true
        }
        M::Addpd | M::Subpd | M::Mulpd | M::Divpd | M::Minpd | M::Maxpd | M::Sqrtpd => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let df = to_f64s(ctx.x[d]);
            let sf = to_f64s(read_xmm_op(ctx, host, insn, 1));
            let mut out = [0.0f64; 2];
            for i in 0..2 {
                out[i] = match m {
                    M::Addpd => sse_f64_bin(df[i], sf[i], |a, b| a + b),
                    M::Subpd => sse_f64_bin(df[i], sf[i], |a, b| a - b),
                    M::Mulpd => sse_f64_bin(df[i], sf[i], |a, b| a * b),
                    M::Divpd => sse_f64_bin(df[i], sf[i], |a, b| a / b),
                    M::Minpd => {
                        if df[i] < sf[i] {
                            df[i]
                        } else {
                            sf[i]
                        }
                    }
                    M::Maxpd => {
                        if df[i] > sf[i] {
                            df[i]
                        } else {
                            sf[i]
                        }
                    }
                    M::Sqrtpd => sf[i].sqrt(),
                    _ => unreachable!(),
                };
            }
            ctx.x[d] = from_f64s(out);
            true
        }
        M::Haddps | M::Hsubps => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let a = to_f32s(ctx.x[d]);
            let b = to_f32s(read_xmm_op(ctx, host, insn, 1));
            let op = |x: f32, y: f32| if m == M::Haddps { x + y } else { x - y };
            ctx.x[d] = from_f32s([op(a[0], a[1]), op(a[2], a[3]), op(b[0], b[1]), op(b[2], b[3])]);
            true
        }
        M::Haddpd | M::Hsubpd => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let a = to_f64s(ctx.x[d]);
            let b = to_f64s(read_xmm_op(ctx, host, insn, 1));
            let op = |x: f64, y: f64| if m == M::Haddpd { x + y } else { x - y };
            ctx.x[d] = from_f64s([op(a[0], a[1]), op(b[0], b[1])]);
            true
        }
        M::Addsubps => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let a = to_f32s(ctx.x[d]);
            let b = to_f32s(read_xmm_op(ctx, host, insn, 1));
            ctx.x[d] = from_f32s([a[0] - b[0], a[1] + b[1], a[2] - b[2], a[3] + b[3]]);
            true
        }
        M::Addsubpd => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let a = to_f64s(ctx.x[d]);
            let b = to_f64s(read_xmm_op(ctx, host, insn, 1));
            ctx.x[d] = from_f64s([a[0] - b[0], a[1] + b[1]]);
            true
        }
        M::Cmpss => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let mut du = to_u32s(ctx.x[d]);
            let s = to_f32s(read_xmm_op(ctx, host, insn, 1));
            du[0] = cmp_f32(f32::from_bits(du[0]), s[0], insn.immediate8());
            ctx.x[d] = from_u32s(du);
            true
        }
        M::Cmpsd => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let s = to_f64s(read_xmm_op(ctx, host, insn, 1));
            ctx.x[d][0] = cmp_f64(f64::from_bits(ctx.x[d][0]), s[0], insn.immediate8());
            true
        }
        M::Cmpps => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let a = to_f32s(ctx.x[d]);
            let b = to_f32s(read_xmm_op(ctx, host, insn, 1));
            let p = insn.immediate8();
            ctx.x[d] = from_u32s([
                cmp_f32(a[0], b[0], p),
                cmp_f32(a[1], b[1], p),
                cmp_f32(a[2], b[2], p),
                cmp_f32(a[3], b[3], p),
            ]);
            true
        }
        M::Cmppd => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let a = to_f64s(ctx.x[d]);
            let b = to_f64s(read_xmm_op(ctx, host, insn, 1));
            let p = insn.immediate8();
            ctx.x[d] = [cmp_f64(a[0], b[0], p), cmp_f64(a[1], b[1], p)];
            true
        }
        M::Ucomiss | M::Comiss => {
            let a = f32::from_bits(ctx.x[xmm_idx(insn.op_register(0)).unwrap_or(0)][0] as u32);
            let b = f32::from_bits(read_xmm_op(ctx, host, insn, 1)[0] as u32);
            set_comi(&mut ctx.fl, a.is_nan() || b.is_nan(), a < b, a == b);
            true
        }
        M::Ucomisd | M::Comisd => {
            let a = f64::from_bits(ctx.x[xmm_idx(insn.op_register(0)).unwrap_or(0)][0]);
            let b = f64::from_bits(read_xmm_op(ctx, host, insn, 1)[0]);
            set_comi(&mut ctx.fl, a.is_nan() || b.is_nan(), a < b, a == b);
            true
        }
        M::Roundss | M::Roundps => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let imm = insn.immediate8();
            let mode = if (imm & 4) != 0 { rc } else { (imm & 3) as u32 };
            let s = to_f32s(read_xmm_op(ctx, host, insn, 1));
            if m == M::Roundss {
                let mut df = to_f32s(ctx.x[d]);
                df[0] = round_f32(s[0], mode);
                ctx.x[d] = from_f32s(df);
            } else {
                ctx.x[d] = from_f32s([
                    round_f32(s[0], mode),
                    round_f32(s[1], mode),
                    round_f32(s[2], mode),
                    round_f32(s[3], mode),
                ]);
            }
            true
        }
        M::Roundsd | M::Roundpd => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let imm = insn.immediate8();
            let mode = if (imm & 4) != 0 { rc } else { (imm & 3) as u32 };
            let s = to_f64s(read_xmm_op(ctx, host, insn, 1));
            if m == M::Roundsd {
                ctx.x[d][0] = round_f64(s[0], mode).to_bits();
            } else {
                ctx.x[d] = from_f64s([round_f64(s[0], mode), round_f64(s[1], mode)]);
            }
            true
        }

        // ---- Conversions ----
        M::Cvtss2sd => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let s = f32::from_bits(read_xmm_op(ctx, host, insn, 1)[0] as u32);
            ctx.x[d][0] = (s as f64).to_bits();
            true
        }
        M::Cvtsd2ss => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let s = f64::from_bits(read_xmm_op(ctx, host, insn, 1)[0]);
            let mut df = to_u32s(ctx.x[d]);
            df[0] = (s as f32).to_bits();
            ctx.x[d] = from_u32s(df);
            true
        }
        M::Cvtps2pd => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let s = to_f32s(read_xmm_op(ctx, host, insn, 1));
            ctx.x[d] = from_f64s([s[0] as f64, s[1] as f64]);
            true
        }
        M::Cvtpd2ps => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let s = to_f64s(read_xmm_op(ctx, host, insn, 1));
            ctx.x[d] = from_f32s([s[0] as f32, s[1] as f32, 0.0, 0.0]);
            true
        }
        M::Cvtsi2ss => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let ssz = op_size_bytes(insn, 1);
            let v = read_op(ctx, host, insn, 1, ssz);
            let f = if ssz == 8 { (v as i64) as f32 } else { (v as i32) as f32 };
            let mut df = to_u32s(ctx.x[d]);
            df[0] = f.to_bits();
            ctx.x[d] = from_u32s(df);
            true
        }
        M::Cvtsi2sd => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let ssz = op_size_bytes(insn, 1);
            let v = read_op(ctx, host, insn, 1, ssz);
            let f = if ssz == 8 { (v as i64) as f64 } else { (v as i32) as f64 };
            ctx.x[d][0] = f.to_bits();
            true
        }
        M::Cvttss2si | M::Cvtss2si => {
            let dsz = op_size_bytes(insn, 0);
            let s = f32::from_bits(read_xmm_op(ctx, host, insn, 1)[0] as u32);
            let v = if m == M::Cvttss2si { s.trunc() } else { round_f32(s, rc) };
            let out = if dsz == 8 {
                f32_to_i64_sse(v) as u64
            } else {
                f32_to_i32_sse(v) as u32 as u64
            };
            let _ = write_gpr(ctx, insn.op_register(0), out);
            true
        }
        M::Cvttsd2si | M::Cvtsd2si => {
            let dsz = op_size_bytes(insn, 0);
            let s = f64::from_bits(read_xmm_op(ctx, host, insn, 1)[0]);
            let v = if m == M::Cvttsd2si { s.trunc() } else { round_f64(s, rc) };
            let out = if dsz == 8 {
                f64_to_i64_sse(v) as u64
            } else {
                f64_to_i32_sse(v) as u32 as u64
            };
            let _ = write_gpr(ctx, insn.op_register(0), out);
            true
        }
        M::Cvtdq2ps => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let s = to_u32s(read_xmm_op(ctx, host, insn, 1));
            ctx.x[d] = from_f32s([
                s[0] as i32 as f32,
                s[1] as i32 as f32,
                s[2] as i32 as f32,
                s[3] as i32 as f32,
            ]);
            true
        }
        M::Cvtdq2pd => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let s = to_u32s(read_xmm_op(ctx, host, insn, 1));
            ctx.x[d] = from_f64s([s[0] as i32 as f64, s[1] as i32 as f64]);
            true
        }
        M::Cvttps2dq | M::Cvtps2dq => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let s = to_f32s(read_xmm_op(ctx, host, insn, 1));
            let cvt = |x: f32| {
                let v = if m == M::Cvttps2dq { x.trunc() } else { round_f32(x, rc) };
                f32_to_i32_sse(v) as u32
            };
            ctx.x[d] = from_u32s([cvt(s[0]), cvt(s[1]), cvt(s[2]), cvt(s[3])]);
            true
        }
        M::Cvttpd2dq | M::Cvtpd2dq => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let s = to_f64s(read_xmm_op(ctx, host, insn, 1));
            let cvt = |x: f64| {
                let v = if m == M::Cvttpd2dq { x.trunc() } else { round_f64(x, rc) };
                f64_to_i32_sse(v) as u32
            };
            ctx.x[d] = from_u32s([cvt(s[0]), cvt(s[1]), 0, 0]);
            true
        }

        // ---- Packed integer arithmetic ----
        M::Paddb
        | M::Psubb
        | M::Paddsb
        | M::Psubsb
        | M::Paddusb
        | M::Psubusb
        | M::Pcmpeqb
        | M::Pcmpgtb
        | M::Pminub
        | M::Pmaxub
        | M::Pminsb
        | M::Pmaxsb
        | M::Pavgb
        | M::Pabsb => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let a = to_bytes(ctx.x[d]);
            let b = to_bytes(read_xmm_op(ctx, host, insn, 1));
            let mut out = [0u8; 16];
            for i in 0..16 {
                out[i] = match m {
                    M::Paddb => a[i].wrapping_add(b[i]),
                    M::Psubb => a[i].wrapping_sub(b[i]),
                    M::Paddsb => sat_i8(a[i] as i8 as i32 + b[i] as i8 as i32),
                    M::Psubsb => sat_i8(a[i] as i8 as i32 - b[i] as i8 as i32),
                    M::Paddusb => a[i].saturating_add(b[i]),
                    M::Psubusb => a[i].saturating_sub(b[i]),
                    M::Pcmpeqb => {
                        if a[i] == b[i] {
                            0xff
                        } else {
                            0
                        }
                    }
                    M::Pcmpgtb => {
                        if (a[i] as i8) > (b[i] as i8) {
                            0xff
                        } else {
                            0
                        }
                    }
                    M::Pminub => a[i].min(b[i]),
                    M::Pmaxub => a[i].max(b[i]),
                    M::Pminsb => (a[i] as i8).min(b[i] as i8) as u8,
                    M::Pmaxsb => (a[i] as i8).max(b[i] as i8) as u8,
                    M::Pavgb => (((a[i] as u16) + (b[i] as u16) + 1) >> 1) as u8,
                    M::Pabsb => (b[i] as i8).unsigned_abs(),
                    _ => unreachable!(),
                };
            }
            ctx.x[d] = from_bytes(out);
            true
        }
        M::Paddw
        | M::Psubw
        | M::Paddsw
        | M::Psubsw
        | M::Paddusw
        | M::Psubusw
        | M::Pmullw
        | M::Pmulhw
        | M::Pmulhuw
        | M::Pcmpeqw
        | M::Pcmpgtw
        | M::Pminsw
        | M::Pmaxsw
        | M::Pminuw
        | M::Pmaxuw
        | M::Pavgw
        | M::Pabsw
        | M::Pmulhrsw => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let a = to_u16s(ctx.x[d]);
            let b = to_u16s(read_xmm_op(ctx, host, insn, 1));
            let mut out = [0u16; 8];
            for i in 0..8 {
                out[i] = match m {
                    M::Paddw => a[i].wrapping_add(b[i]),
                    M::Psubw => a[i].wrapping_sub(b[i]),
                    M::Paddsw => sat_i16(a[i] as i16 as i32 + b[i] as i16 as i32),
                    M::Psubsw => sat_i16(a[i] as i16 as i32 - b[i] as i16 as i32),
                    M::Paddusw => a[i].saturating_add(b[i]),
                    M::Psubusw => a[i].saturating_sub(b[i]),
                    M::Pmullw => a[i].wrapping_mul(b[i]),
                    M::Pmulhw => (((a[i] as i16 as i32) * (b[i] as i16 as i32)) >> 16) as u16,
                    M::Pmulhuw => (((a[i] as u32) * (b[i] as u32)) >> 16) as u16,
                    M::Pmulhrsw => (((((a[i] as i16 as i32) * (b[i] as i16 as i32)) >> 14) + 1) >> 1) as u16,
                    M::Pcmpeqw => {
                        if a[i] == b[i] {
                            0xffff
                        } else {
                            0
                        }
                    }
                    M::Pcmpgtw => {
                        if (a[i] as i16) > (b[i] as i16) {
                            0xffff
                        } else {
                            0
                        }
                    }
                    M::Pminsw => (a[i] as i16).min(b[i] as i16) as u16,
                    M::Pmaxsw => (a[i] as i16).max(b[i] as i16) as u16,
                    M::Pminuw => a[i].min(b[i]),
                    M::Pmaxuw => a[i].max(b[i]),
                    M::Pavgw => (((a[i] as u32) + (b[i] as u32) + 1) >> 1) as u16,
                    M::Pabsw => (b[i] as i16).unsigned_abs(),
                    _ => unreachable!(),
                };
            }
            ctx.x[d] = from_u16s(out);
            true
        }
        M::Paddd
        | M::Psubd
        | M::Pmulld
        | M::Pcmpeqd
        | M::Pcmpgtd
        | M::Pminsd
        | M::Pmaxsd
        | M::Pminud
        | M::Pmaxud
        | M::Pabsd => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let a = to_u32s(ctx.x[d]);
            let b = to_u32s(read_xmm_op(ctx, host, insn, 1));
            let mut out = [0u32; 4];
            for i in 0..4 {
                out[i] = match m {
                    M::Paddd => a[i].wrapping_add(b[i]),
                    M::Psubd => a[i].wrapping_sub(b[i]),
                    M::Pmulld => a[i].wrapping_mul(b[i]),
                    M::Pcmpeqd => {
                        if a[i] == b[i] {
                            u32::MAX
                        } else {
                            0
                        }
                    }
                    M::Pcmpgtd => {
                        if (a[i] as i32) > (b[i] as i32) {
                            u32::MAX
                        } else {
                            0
                        }
                    }
                    M::Pminsd => (a[i] as i32).min(b[i] as i32) as u32,
                    M::Pmaxsd => (a[i] as i32).max(b[i] as i32) as u32,
                    M::Pminud => a[i].min(b[i]),
                    M::Pmaxud => a[i].max(b[i]),
                    M::Pabsd => (b[i] as i32).unsigned_abs(),
                    _ => unreachable!(),
                };
            }
            ctx.x[d] = from_u32s(out);
            true
        }
        M::Paddq | M::Psubq | M::Pcmpeqq | M::Pcmpgtq => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let a = ctx.x[d];
            let b = read_xmm_op(ctx, host, insn, 1);
            let mut out = [0u64; 2];
            for i in 0..2 {
                out[i] = match m {
                    M::Paddq => a[i].wrapping_add(b[i]),
                    M::Psubq => a[i].wrapping_sub(b[i]),
                    M::Pcmpeqq => {
                        if a[i] == b[i] {
                            u64::MAX
                        } else {
                            0
                        }
                    }
                    M::Pcmpgtq => {
                        if (a[i] as i64) > (b[i] as i64) {
                            u64::MAX
                        } else {
                            0
                        }
                    }
                    _ => unreachable!(),
                };
            }
            ctx.x[d] = out;
            true
        }
        M::Pmuludq => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let a = to_u32s(ctx.x[d]);
            let b = to_u32s(read_xmm_op(ctx, host, insn, 1));
            ctx.x[d] = [(a[0] as u64) * (b[0] as u64), (a[2] as u64) * (b[2] as u64)];
            true
        }
        M::Pmuldq => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let a = to_u32s(ctx.x[d]);
            let b = to_u32s(read_xmm_op(ctx, host, insn, 1));
            ctx.x[d] = [
                ((a[0] as i32 as i64) * (b[0] as i32 as i64)) as u64,
                ((a[2] as i32 as i64) * (b[2] as i32 as i64)) as u64,
            ];
            true
        }
        M::Pmaddwd => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let a = to_u16s(ctx.x[d]);
            let b = to_u16s(read_xmm_op(ctx, host, insn, 1));
            let mut out = [0u32; 4];
            for i in 0..4 {
                let p0 = (a[2 * i] as i16 as i32).wrapping_mul(b[2 * i] as i16 as i32);
                let p1 = (a[2 * i + 1] as i16 as i32).wrapping_mul(b[2 * i + 1] as i16 as i32);
                out[i] = p0.wrapping_add(p1) as u32;
            }
            ctx.x[d] = from_u32s(out);
            true
        }
        M::Psadbw => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let a = to_bytes(ctx.x[d]);
            let b = to_bytes(read_xmm_op(ctx, host, insn, 1));
            let s0: u64 = (0..8).map(|i| a[i].abs_diff(b[i]) as u64).sum();
            let s1: u64 = (8..16).map(|i| a[i].abs_diff(b[i]) as u64).sum();
            ctx.x[d] = [s0, s1];
            true
        }

        // ---- Packed shifts ----
        M::Psllw | M::Psrlw | M::Psraw => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let c = shift_count(ctx, host, insn);
            let mut w = to_u16s(ctx.x[d]);
            for v in &mut w {
                *v = match m {
                    M::Psllw => {
                        if c >= 16 {
                            0
                        } else {
                            *v << (c as u32)
                        }
                    }
                    M::Psrlw => {
                        if c >= 16 {
                            0
                        } else {
                            *v >> (c as u32)
                        }
                    }
                    M::Psraw => ((*v as i16) >> (c.min(15) as u32)) as u16,
                    _ => unreachable!(),
                };
            }
            ctx.x[d] = from_u16s(w);
            true
        }
        M::Pslld | M::Psrld | M::Psrad => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let c = shift_count(ctx, host, insn);
            let mut u = to_u32s(ctx.x[d]);
            for v in &mut u {
                *v = match m {
                    M::Pslld => {
                        if c >= 32 {
                            0
                        } else {
                            *v << (c as u32)
                        }
                    }
                    M::Psrld => {
                        if c >= 32 {
                            0
                        } else {
                            *v >> (c as u32)
                        }
                    }
                    M::Psrad => ((*v as i32) >> (c.min(31) as u32)) as u32,
                    _ => unreachable!(),
                };
            }
            ctx.x[d] = from_u32s(u);
            true
        }
        M::Psllq | M::Psrlq => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let c = shift_count(ctx, host, insn);
            for v in &mut ctx.x[d] {
                *v = if c >= 64 {
                    0
                } else if m == M::Psllq {
                    *v << (c as u32)
                } else {
                    *v >> (c as u32)
                };
            }
            true
        }
        M::Pslldq | M::Psrldq => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let c = insn.immediate8() as usize;
            let src = to_bytes(ctx.x[d]);
            let mut out = [0u8; 16];
            if c < 16 {
                if m == M::Pslldq {
                    out[c..16].copy_from_slice(&src[..16 - c]);
                } else {
                    out[..16 - c].copy_from_slice(&src[c..16]);
                }
            }
            ctx.x[d] = from_bytes(out);
            true
        }

        // ---- Shuffles / Unpacks / Packs / Blends ----
        M::Pshufd => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let s = to_u32s(read_xmm_op(ctx, host, insn, 1));
            let imm = insn.immediate8() as usize;
            ctx.x[d] = from_u32s([s[imm & 3], s[(imm >> 2) & 3], s[(imm >> 4) & 3], s[(imm >> 6) & 3]]);
            true
        }
        M::Pshuflw => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let s = to_u16s(read_xmm_op(ctx, host, insn, 1));
            let imm = insn.immediate8() as usize;
            let out = [
                s[imm & 3],
                s[(imm >> 2) & 3],
                s[(imm >> 4) & 3],
                s[(imm >> 6) & 3],
                s[4],
                s[5],
                s[6],
                s[7],
            ];
            ctx.x[d] = from_u16s(out);
            true
        }
        M::Pshufhw => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let s = to_u16s(read_xmm_op(ctx, host, insn, 1));
            let imm = insn.immediate8() as usize;
            let out = [
                s[0],
                s[1],
                s[2],
                s[3],
                s[4 + (imm & 3)],
                s[4 + ((imm >> 2) & 3)],
                s[4 + ((imm >> 4) & 3)],
                s[4 + ((imm >> 6) & 3)],
            ];
            ctx.x[d] = from_u16s(out);
            true
        }
        M::Pshufb => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let a = to_bytes(ctx.x[d]);
            let b = to_bytes(read_xmm_op(ctx, host, insn, 1));
            let mut out = [0u8; 16];
            for i in 0..16 {
                out[i] = if (b[i] & 0x80) != 0 {
                    0
                } else {
                    a[(b[i] & 0x0f) as usize]
                };
            }
            ctx.x[d] = from_bytes(out);
            true
        }
        M::Shufps => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let a = to_u32s(ctx.x[d]);
            let b = to_u32s(read_xmm_op(ctx, host, insn, 1));
            let imm = insn.immediate8() as usize;
            ctx.x[d] = from_u32s([a[imm & 3], a[(imm >> 2) & 3], b[(imm >> 4) & 3], b[(imm >> 6) & 3]]);
            true
        }
        M::Shufpd => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let a = ctx.x[d];
            let b = read_xmm_op(ctx, host, insn, 1);
            let imm = insn.immediate8() as usize;
            ctx.x[d] = [a[imm & 1], b[(imm >> 1) & 1]];
            true
        }
        M::Unpcklps | M::Punpckldq => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let a = to_u32s(ctx.x[d]);
            let b = to_u32s(read_xmm_op(ctx, host, insn, 1));
            ctx.x[d] = from_u32s([a[0], b[0], a[1], b[1]]);
            true
        }
        M::Unpckhps | M::Punpckhdq => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let a = to_u32s(ctx.x[d]);
            let b = to_u32s(read_xmm_op(ctx, host, insn, 1));
            ctx.x[d] = from_u32s([a[2], b[2], a[3], b[3]]);
            true
        }
        M::Unpcklpd | M::Punpcklqdq => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let b = read_xmm_op(ctx, host, insn, 1);
            ctx.x[d] = [ctx.x[d][0], b[0]];
            true
        }
        M::Unpckhpd | M::Punpckhqdq => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let b = read_xmm_op(ctx, host, insn, 1);
            ctx.x[d] = [ctx.x[d][1], b[1]];
            true
        }
        M::Punpcklbw | M::Punpckhbw => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let a = to_bytes(ctx.x[d]);
            let b = to_bytes(read_xmm_op(ctx, host, insn, 1));
            let base = if m == M::Punpckhbw { 8 } else { 0 };
            let mut out = [0u8; 16];
            for i in 0..8 {
                out[2 * i] = a[base + i];
                out[2 * i + 1] = b[base + i];
            }
            ctx.x[d] = from_bytes(out);
            true
        }
        M::Punpcklwd | M::Punpckhwd => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let a = to_u16s(ctx.x[d]);
            let b = to_u16s(read_xmm_op(ctx, host, insn, 1));
            let base = if m == M::Punpckhwd { 4 } else { 0 };
            let mut out = [0u16; 8];
            for i in 0..4 {
                out[2 * i] = a[base + i];
                out[2 * i + 1] = b[base + i];
            }
            ctx.x[d] = from_u16s(out);
            true
        }
        M::Packsswb | M::Packuswb => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let a = to_u16s(ctx.x[d]);
            let b = to_u16s(read_xmm_op(ctx, host, insn, 1));
            let sat = |x: u16| {
                if m == M::Packsswb {
                    sat_i8(x as i16 as i32)
                } else {
                    sat_u8(x as i16 as i32)
                }
            };
            let mut out = [0u8; 16];
            for i in 0..8 {
                out[i] = sat(a[i]);
                out[8 + i] = sat(b[i]);
            }
            ctx.x[d] = from_bytes(out);
            true
        }
        M::Packssdw | M::Packusdw => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let a = to_u32s(ctx.x[d]);
            let b = to_u32s(read_xmm_op(ctx, host, insn, 1));
            let sat = |x: u32| {
                if m == M::Packssdw {
                    sat_i16(x as i32)
                } else {
                    sat_u16(x as i32)
                }
            };
            let mut out = [0u16; 8];
            for i in 0..4 {
                out[i] = sat(a[i]);
                out[4 + i] = sat(b[i]);
            }
            ctx.x[d] = from_u16s(out);
            true
        }
        M::Palignr => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let dst_b = to_bytes(ctx.x[d]);
            let src_b = to_bytes(read_xmm_op(ctx, host, insn, 1));
            let mut buf = [0u8; 32];
            buf[..16].copy_from_slice(&src_b);
            buf[16..].copy_from_slice(&dst_b);
            let sh = insn.immediate8() as usize;
            let mut out = [0u8; 16];
            for i in 0..16 {
                if sh + i < 32 {
                    out[i] = buf[sh + i];
                }
            }
            ctx.x[d] = from_bytes(out);
            true
        }

        // ---- SSE4.1 sign/zero extend, extract/insert, blend ----
        M::Pmovsxbw | M::Pmovzxbw => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let b = to_bytes(read_xmm_op(ctx, host, insn, 1));
            let mut out = [0u16; 8];
            for i in 0..8 {
                out[i] = if m == M::Pmovsxbw {
                    b[i] as i8 as i16 as u16
                } else {
                    b[i] as u16
                };
            }
            ctx.x[d] = from_u16s(out);
            true
        }
        M::Pmovsxbd | M::Pmovzxbd => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let b = to_bytes(read_xmm_op(ctx, host, insn, 1));
            let mut out = [0u32; 4];
            for i in 0..4 {
                out[i] = if m == M::Pmovsxbd {
                    b[i] as i8 as i32 as u32
                } else {
                    b[i] as u32
                };
            }
            ctx.x[d] = from_u32s(out);
            true
        }
        M::Pmovsxbq | M::Pmovzxbq => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let b = to_bytes(read_xmm_op(ctx, host, insn, 1));
            ctx.x[d] = if m == M::Pmovsxbq {
                [b[0] as i8 as i64 as u64, b[1] as i8 as i64 as u64]
            } else {
                [b[0] as u64, b[1] as u64]
            };
            true
        }
        M::Pmovsxwd | M::Pmovzxwd => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let w = to_u16s(read_xmm_op(ctx, host, insn, 1));
            let mut out = [0u32; 4];
            for i in 0..4 {
                out[i] = if m == M::Pmovsxwd {
                    w[i] as i16 as i32 as u32
                } else {
                    w[i] as u32
                };
            }
            ctx.x[d] = from_u32s(out);
            true
        }
        M::Pmovsxwq | M::Pmovzxwq => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let w = to_u16s(read_xmm_op(ctx, host, insn, 1));
            ctx.x[d] = if m == M::Pmovsxwq {
                [w[0] as i16 as i64 as u64, w[1] as i16 as i64 as u64]
            } else {
                [w[0] as u64, w[1] as u64]
            };
            true
        }
        M::Pmovsxdq | M::Pmovzxdq => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let u = to_u32s(read_xmm_op(ctx, host, insn, 1));
            ctx.x[d] = if m == M::Pmovsxdq {
                [u[0] as i32 as i64 as u64, u[1] as i32 as i64 as u64]
            } else {
                [u[0] as u64, u[1] as u64]
            };
            true
        }
        M::Pextrb => {
            let s = to_bytes(ctx.x[xmm_idx(insn.op_register(1)).unwrap_or(0)]);
            let v = s[(insn.immediate8() & 15) as usize] as u64;
            let sz = if insn.op_kind(0) == OpKind::Memory {
                1
            } else {
                op_size_bytes(insn, 0)
            };
            write_op(ctx, host, insn, 0, sz, v);
            true
        }
        M::Pextrw => {
            let s = to_u16s(ctx.x[xmm_idx(insn.op_register(1)).unwrap_or(0)]);
            let v = s[(insn.immediate8() & 7) as usize] as u64;
            let sz = if insn.op_kind(0) == OpKind::Memory {
                2
            } else {
                op_size_bytes(insn, 0)
            };
            write_op(ctx, host, insn, 0, sz, v);
            true
        }
        M::Pextrd | M::Extractps => {
            let s = to_u32s(ctx.x[xmm_idx(insn.op_register(1)).unwrap_or(0)]);
            let v = s[(insn.immediate8() & 3) as usize] as u64;
            let sz = if insn.op_kind(0) == OpKind::Memory {
                4
            } else {
                op_size_bytes(insn, 0)
            };
            write_op(ctx, host, insn, 0, sz, v);
            true
        }
        M::Pextrq => {
            let s = ctx.x[xmm_idx(insn.op_register(1)).unwrap_or(0)];
            let v = s[(insn.immediate8() & 1) as usize];
            write_op(ctx, host, insn, 0, 8, v);
            true
        }
        M::Pinsrb => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let v = read_op(ctx, host, insn, 1, 1) as u8;
            let mut b = to_bytes(ctx.x[d]);
            b[(insn.immediate8() & 15) as usize] = v;
            ctx.x[d] = from_bytes(b);
            true
        }
        M::Pinsrw => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let v = read_op(ctx, host, insn, 1, 2) as u16;
            let mut w = to_u16s(ctx.x[d]);
            w[(insn.immediate8() & 7) as usize] = v;
            ctx.x[d] = from_u16s(w);
            true
        }
        M::Pinsrd => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let v = read_op(ctx, host, insn, 1, 4) as u32;
            let mut u = to_u32s(ctx.x[d]);
            u[(insn.immediate8() & 3) as usize] = v;
            ctx.x[d] = from_u32s(u);
            true
        }
        M::Pinsrq => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let v = read_op(ctx, host, insn, 1, 8);
            ctx.x[d][(insn.immediate8() & 1) as usize] = v;
            true
        }
        M::Blendps => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let mut a = to_u32s(ctx.x[d]);
            let b = to_u32s(read_xmm_op(ctx, host, insn, 1));
            let imm = insn.immediate8();
            for i in 0..4 {
                if (imm & (1 << i)) != 0 {
                    a[i] = b[i];
                }
            }
            ctx.x[d] = from_u32s(a);
            true
        }
        M::Blendpd => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let b = read_xmm_op(ctx, host, insn, 1);
            let imm = insn.immediate8();
            if (imm & 1) != 0 {
                ctx.x[d][0] = b[0];
            }
            if (imm & 2) != 0 {
                ctx.x[d][1] = b[1];
            }
            true
        }
        M::Blendvps => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let mut a = to_u32s(ctx.x[d]);
            let b = to_u32s(read_xmm_op(ctx, host, insn, 1));
            let m0 = to_u32s(ctx.x[0]);
            for i in 0..4 {
                if (m0[i] & 0x8000_0000) != 0 {
                    a[i] = b[i];
                }
            }
            ctx.x[d] = from_u32s(a);
            true
        }
        M::Blendvpd => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let b = read_xmm_op(ctx, host, insn, 1);
            let m0 = ctx.x[0];
            if (m0[0] >> 63) != 0 {
                ctx.x[d][0] = b[0];
            }
            if (m0[1] >> 63) != 0 {
                ctx.x[d][1] = b[1];
            }
            true
        }
        M::Pblendvb => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let mut a = to_bytes(ctx.x[d]);
            let b = to_bytes(read_xmm_op(ctx, host, insn, 1));
            let m0 = to_bytes(ctx.x[0]);
            for i in 0..16 {
                if (m0[i] & 0x80) != 0 {
                    a[i] = b[i];
                }
            }
            ctx.x[d] = from_bytes(a);
            true
        }
        M::Pblendw => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let mut a = to_u16s(ctx.x[d]);
            let b = to_u16s(read_xmm_op(ctx, host, insn, 1));
            let imm = insn.immediate8();
            for i in 0..8 {
                if (imm & (1 << i)) != 0 {
                    a[i] = b[i];
                }
            }
            ctx.x[d] = from_u16s(a);
            true
        }
        M::Insertps => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let imm = insn.immediate8();
            let s = read_xmm_op(ctx, host, insn, 1);
            let val = if insn.op_kind(1) == OpKind::Memory {
                s[0] as u32
            } else {
                to_u32s(s)[((imm >> 6) & 3) as usize]
            };
            let mut out = to_u32s(ctx.x[d]);
            out[((imm >> 4) & 3) as usize] = val;
            for (i, slot) in out.iter_mut().enumerate() {
                if (imm & (1 << i)) != 0 {
                    *slot = 0;
                }
            }
            ctx.x[d] = from_u32s(out);
            true
        }

        // ---- SSE4.2 string compare ----
        M::Pcmpistri | M::Pcmpistrm | M::Pcmpestri | M::Pcmpestrm => {
            let a = ctx.x[xmm_idx(insn.op_register(0)).unwrap_or(0)];
            let b = read_xmm_op(ctx, host, insn, 1);
            let imm8 = insn.immediate8();
            let explicit = matches!(m, M::Pcmpestri | M::Pcmpestrm);
            let mask_out = matches!(m, M::Pcmpistrm | M::Pcmpestrm);
            exec_pcmpstr(ctx, a, b, imm8, explicit, mask_out);
            true
        }

        // ---- SSSE3 horizontal integer add/sub, SSE3 addsubpd, MMX->XMM cvtpi2ps, FXSAVE/FXRSTOR ----
        M::Phaddw | M::Phsubw | M::Phaddsw | M::Phsubsw => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let a = to_u16s(ctx.x[d]);
            let b = to_u16s(read_xmm_op(ctx, host, insn, 1));
            let op = |x: u16, y: u16| -> u16 {
                let (xi, yi) = (x as i16, y as i16);
                match m {
                    M::Phaddw => xi.wrapping_add(yi) as u16,
                    M::Phsubw => xi.wrapping_sub(yi) as u16,
                    M::Phaddsw => xi.saturating_add(yi) as u16,
                    _ => xi.saturating_sub(yi) as u16,
                }
            };
            let mut out = [0u16; 8];
            for i in 0..4 {
                out[i] = op(a[2 * i], a[2 * i + 1]);
                out[i + 4] = op(b[2 * i], b[2 * i + 1]);
            }
            ctx.x[d] = from_u16s(out);
            true
        }
        M::Phaddd | M::Phsubd => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let a = to_u32s(ctx.x[d]);
            let b = to_u32s(read_xmm_op(ctx, host, insn, 1));
            let op = |x: u32, y: u32| {
                if m == M::Phaddd {
                    x.wrapping_add(y)
                } else {
                    x.wrapping_sub(y)
                }
            };
            ctx.x[d] = from_u32s([op(a[0], a[1]), op(a[2], a[3]), op(b[0], b[1]), op(b[2], b[3])]);
            true
        }
        M::Cvtpi2ps => {
            let d = xmm_idx(insn.op_register(0)).unwrap_or(0);
            let s64 = if insn.op_kind(1) == OpKind::Memory {
                host.read_int(ctx, insn.ip(), calc_ea(ctx, insn), 8)
            } else {
                mm[mm_idx(insn.op_register(1)).unwrap_or(0)]
            };
            let lo = (s64 as i32 as f32).to_bits() as u64;
            let hi = (((s64 >> 32) as i32) as f32).to_bits() as u64;
            ctx.x[d][0] = lo | (hi << 32);
            true
        }
        M::Fxsave | M::Fxsave64 => {
            let ea = calc_ea(ctx, insn);
            for off in (0..512u64).step_by(8) {
                host.write_int(ctx, insn.ip(), ea.wrapping_add(off), 8, 0);
            }
            host.write_int(ctx, insn.ip(), ea, 2, 0x037f);
            host.write_int(ctx, insn.ip(), ea.wrapping_add(24), 4, ctx.mxcsr as u64);
            host.write_int(ctx, insn.ip(), ea.wrapping_add(28), 4, 0xffff);
            for (i, xmm) in ctx.x.iter().enumerate() {
                let off = 160 + (i as u64) * 16;
                host.write_int(ctx, insn.ip(), ea.wrapping_add(off), 8, xmm[0]);
                host.write_int(ctx, insn.ip(), ea.wrapping_add(off + 8), 8, xmm[1]);
            }
            true
        }
        M::Fxrstor | M::Fxrstor64 => {
            let ea = calc_ea(ctx, insn);
            ctx.mxcsr = (host.read_int(ctx, insn.ip(), ea.wrapping_add(24), 4) as u32) & 0xffff;
            for i in 0..ctx.x.len() {
                let off = 160 + (i as u64) * 16;
                let lo = host.read_int(ctx, insn.ip(), ea.wrapping_add(off), 8);
                let hi = host.read_int(ctx, insn.ip(), ea.wrapping_add(off + 8), 8);
                ctx.x[i] = [lo, hi];
            }
            true
        }

        _ => false,
    }
}
