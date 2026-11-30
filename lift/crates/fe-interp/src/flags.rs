pub const CF: usize = 0;
pub const PF: usize = 1;
pub const AF: usize = 2;
pub const ZF: usize = 3;
pub const SF: usize = 4;
pub const OF: usize = 5;
pub const FLE_UNDEF: u8 = 0xff;

#[inline]
pub fn mask(w: u32) -> u64 {
    if w >= 64 {
        u64::MAX
    } else {
        (1u64 << w) - 1
    }
}

#[inline]
pub fn sign_bit(w: u32, v: u64) -> u8 {
    ((v >> (w - 1)) & 1) as u8
}

#[inline]
pub fn sext(w: u32, v: u64) -> i64 {
    let shift = 64 - w;
    ((v << shift) as i64) >> shift
}

#[inline]
pub fn parity(b: u8) -> u8 {
    ((b.count_ones() as u8) & 1) ^ 1
}

#[inline]
pub fn set_szp(fl: &mut [u8; 6], w: u32, r: u64) {
    let r = r & mask(w);
    fl[PF] = parity(r as u8);
    fl[ZF] = (r == 0) as u8;
    fl[SF] = sign_bit(w, r);
}

#[inline]
pub fn set_undef_all(fl: &mut [u8; 6]) {
    *fl = [FLE_UNDEF; 6];
}

#[inline]
pub fn rd_flag(fl: &[u8; 6], idx: usize) -> Option<u8> {
    let v = fl[idx];
    if v == FLE_UNDEF {
        None
    } else {
        Some(v & 1)
    }
}

pub fn eval_cc(fl: &[u8; 6], cc: u8) -> Option<bool> {
    Some(match cc & 0xf {
        0x0 => rd_flag(fl, OF)? != 0,
        0x1 => rd_flag(fl, OF)? == 0,
        0x2 => rd_flag(fl, CF)? != 0,
        0x3 => rd_flag(fl, CF)? == 0,
        0x4 => rd_flag(fl, ZF)? != 0,
        0x5 => rd_flag(fl, ZF)? == 0,
        0x6 => (rd_flag(fl, CF)? | rd_flag(fl, ZF)?) != 0,
        0x7 => (rd_flag(fl, CF)? | rd_flag(fl, ZF)?) == 0,
        0x8 => rd_flag(fl, SF)? != 0,
        0x9 => rd_flag(fl, SF)? == 0,
        0xa => rd_flag(fl, PF)? != 0,
        0xb => rd_flag(fl, PF)? == 0,
        0xc => rd_flag(fl, SF)? != rd_flag(fl, OF)?,
        0xd => rd_flag(fl, SF)? == rd_flag(fl, OF)?,
        0xe => rd_flag(fl, ZF)? != 0 || rd_flag(fl, SF)? != rd_flag(fl, OF)?,
        0xf => rd_flag(fl, ZF)? == 0 && rd_flag(fl, SF)? == rd_flag(fl, OF)?,
        _ => unreachable!(),
    })
}

pub fn op_add(fl: &mut [u8; 6], w: u32, a: u64, b: u64, cin: u8) -> u64 {
    let m = mask(w);
    let a = a & m;
    let b = b & m;
    let c = (cin & 1) as u64;
    let (r, cf) = if w < 64 {
        let s = a + b + c;
        (s & m, ((s >> w) & 1) as u8)
    } else {
        let (s0, c0) = a.overflowing_add(b);
        let (s1, c1) = s0.overflowing_add(c);
        (s1, (c0 || c1) as u8)
    };
    fl[CF] = cf;
    fl[AF] = (((a ^ b ^ r) >> 4) & 1) as u8;
    fl[OF] = sign_bit(w, (a ^ r) & (b ^ r));
    set_szp(fl, w, r);
    r
}

pub fn op_sub(fl: &mut [u8; 6], w: u32, a: u64, b: u64, bin: u8) -> u64 {
    let m = mask(w);
    let a = a & m;
    let b = b & m;
    let c = (bin & 1) as u64;
    let r = a.wrapping_sub(b).wrapping_sub(c) & m;
    fl[CF] = (a < b || (c != 0 && a == b)) as u8;
    fl[AF] = (((a ^ b ^ r) >> 4) & 1) as u8;
    fl[OF] = sign_bit(w, (a ^ b) & (a ^ r));
    set_szp(fl, w, r);
    r
}

pub fn op_logic(fl: &mut [u8; 6], w: u32, r: u64) -> u64 {
    let r = r & mask(w);
    fl[CF] = 0;
    fl[OF] = 0;
    fl[AF] = FLE_UNDEF;
    set_szp(fl, w, r);
    r
}

pub fn op_inc(fl: &mut [u8; 6], w: u32, a: u64) -> u64 {
    let cf = fl[CF];
    let r = op_add(fl, w, a, 1, 0);
    fl[CF] = cf;
    r
}

pub fn op_dec(fl: &mut [u8; 6], w: u32, a: u64) -> u64 {
    let cf = fl[CF];
    let r = op_sub(fl, w, a, 1, 0);
    fl[CF] = cf;
    r
}

#[inline]
fn cnt_mask(w: u32, raw: u64) -> u32 {
    (raw as u32) & if w == 64 { 0x3f } else { 0x1f }
}

pub fn op_shl(fl: &mut [u8; 6], w: u32, a: u64, raw_cnt: u64) -> u64 {
    let m = mask(w);
    let a = a & m;
    let c = cnt_mask(w, raw_cnt);
    if c == 0 {
        return a;
    }
    let (r, cf) = if c >= w {
        (0, if c == w { (a & 1) as u8 } else { 0 })
    } else {
        ((a << c) & m, ((a >> (w - c)) & 1) as u8)
    };
    fl[CF] = cf;
    fl[OF] = if c == 1 { sign_bit(w, r) ^ cf } else { FLE_UNDEF };
    fl[AF] = FLE_UNDEF;
    set_szp(fl, w, r);
    r
}

pub fn op_shr(fl: &mut [u8; 6], w: u32, a: u64, raw_cnt: u64) -> u64 {
    let m = mask(w);
    let a = a & m;
    let c = cnt_mask(w, raw_cnt);
    if c == 0 {
        return a;
    }
    let (r, cf) = if c >= w {
        (0, if c == w { sign_bit(w, a) } else { 0 })
    } else {
        (a >> c, ((a >> (c - 1)) & 1) as u8)
    };
    fl[CF] = cf;
    fl[OF] = if c == 1 { sign_bit(w, a) } else { FLE_UNDEF };
    fl[AF] = FLE_UNDEF;
    set_szp(fl, w, r);
    r
}

pub fn op_sar(fl: &mut [u8; 6], w: u32, a: u64, raw_cnt: u64) -> u64 {
    let m = mask(w);
    let a = a & m;
    let c = cnt_mask(w, raw_cnt);
    if c == 0 {
        return a;
    }
    let s = sext(w, a);
    let (r, cf) = if c >= w {
        let neg = (s < 0) as u8;
        (if neg != 0 { m } else { 0 }, neg)
    } else {
        (((s >> c) as u64) & m, (((s as u64) >> (c - 1)) & 1) as u8)
    };
    fl[CF] = cf;
    fl[OF] = if c == 1 { 0 } else { FLE_UNDEF };
    fl[AF] = FLE_UNDEF;
    set_szp(fl, w, r);
    r
}

pub fn op_rol(fl: &mut [u8; 6], w: u32, a: u64, raw_cnt: u64) -> u64 {
    let m = mask(w);
    let a = a & m;
    let c = cnt_mask(w, raw_cnt);
    if c == 0 {
        return a;
    }
    let eff = c & (w - 1);
    let r = if eff == 0 {
        a
    } else {
        ((a << eff) | (a >> (w - eff))) & m
    };
    let cf = (r & 1) as u8;
    fl[CF] = cf;
    fl[OF] = if c == 1 { sign_bit(w, r) ^ cf } else { FLE_UNDEF };
    r
}

pub fn op_ror(fl: &mut [u8; 6], w: u32, a: u64, raw_cnt: u64) -> u64 {
    let m = mask(w);
    let a = a & m;
    let c = cnt_mask(w, raw_cnt);
    if c == 0 {
        return a;
    }
    let eff = c & (w - 1);
    let r = if eff == 0 {
        a
    } else {
        ((a >> eff) | (a << (w - eff))) & m
    };
    let cf = sign_bit(w, r);
    fl[CF] = cf;
    fl[OF] = if c == 1 {
        cf ^ (((r >> (w - 2)) & 1) as u8)
    } else {
        FLE_UNDEF
    };
    r
}

pub fn op_rcl(fl: &mut [u8; 6], w: u32, a: u64, raw_cnt: u64) -> Option<u64> {
    let m = mask(w);
    let a = a & m;
    let c = cnt_mask(w, raw_cnt);
    if c == 0 {
        return Some(a);
    }
    let cf_in = rd_flag(fl, CF)? as u64;
    let eff = match w {
        8 => c % 9,
        16 => c % 17,
        _ => c,
    };
    let (r, cf_out) = if eff == 0 {
        (a, cf_in as u8)
    } else {
        let cf_out = ((a >> (w - eff)) & 1) as u8;
        let hi = if eff == w { 0 } else { (a << eff) & m };
        let mid = cf_in << (eff - 1);
        let lo = if eff == 1 { 0 } else { a >> (w + 1 - eff) };
        (hi | mid | lo, cf_out)
    };
    fl[CF] = cf_out;
    fl[OF] = if c == 1 { sign_bit(w, r) ^ cf_out } else { FLE_UNDEF };
    Some(r)
}

pub fn op_rcr(fl: &mut [u8; 6], w: u32, a: u64, raw_cnt: u64) -> Option<u64> {
    let m = mask(w);
    let a = a & m;
    let c = cnt_mask(w, raw_cnt);
    if c == 0 {
        return Some(a);
    }
    let cf_in = rd_flag(fl, CF)? as u64;
    let eff = match w {
        8 => c % 9,
        16 => c % 17,
        _ => c,
    };
    let (r, cf_out) = if eff == 0 {
        (a, cf_in as u8)
    } else {
        let cf_out = ((a >> (eff - 1)) & 1) as u8;
        let lo = if eff == w { 0 } else { a >> eff };
        let mid = cf_in << (w - eff);
        let hi = if eff == 1 { 0 } else { (a << (w + 1 - eff)) & m };
        (lo | mid | hi, cf_out)
    };
    fl[CF] = cf_out;
    fl[OF] = if c == 1 {
        sign_bit(w, r) ^ (((r >> (w - 2)) & 1) as u8)
    } else {
        FLE_UNDEF
    };
    Some(r)
}

pub fn op_shld(fl: &mut [u8; 6], w: u32, dst: u64, src: u64, raw_cnt: u64) -> u64 {
    let m = mask(w);
    let dst = dst & m;
    let src = src & m;
    let c = cnt_mask(w, raw_cnt);
    if c == 0 {
        return dst;
    }
    let (r, cf) = if c <= w {
        let cf = ((dst >> (w - c)) & 1) as u8;
        let r = if c == w {
            src
        } else {
            ((dst << c) | (src >> (w - c))) & m
        };
        (r, cf)
    } else {
        // w == 16 and 16 < c <= 31: shift src further left
        let s = c - w;
        let cf = ((src >> (w - s)) & 1) as u8;
        ((src << s) & m, cf)
    };
    fl[CF] = cf;
    fl[OF] = if c == 1 {
        sign_bit(w, dst) ^ sign_bit(w, r)
    } else {
        FLE_UNDEF
    };
    fl[AF] = FLE_UNDEF;
    set_szp(fl, w, r);
    r
}

pub fn op_shrd(fl: &mut [u8; 6], w: u32, dst: u64, src: u64, raw_cnt: u64) -> u64 {
    let m = mask(w);
    let dst = dst & m;
    let src = src & m;
    let c = cnt_mask(w, raw_cnt);
    if c == 0 {
        return dst;
    }
    let (r, cf) = if c <= w {
        let cf = ((dst >> (c - 1)) & 1) as u8;
        let r = if c == w {
            src
        } else {
            ((dst >> c) | (src << (w - c))) & m
        };
        (r, cf)
    } else {
        let s = c - w;
        let cf = ((src >> (s - 1)) & 1) as u8;
        (src >> s, cf)
    };
    fl[CF] = cf;
    fl[OF] = if c == 1 {
        sign_bit(w, dst) ^ sign_bit(w, r)
    } else {
        FLE_UNDEF
    };
    fl[AF] = FLE_UNDEF;
    set_szp(fl, w, r);
    r
}

pub fn set_comi(fl: &mut [u8; 6], unord: bool, lt: bool, eq: bool) {
    fl[OF] = 0;
    fl[SF] = 0;
    fl[AF] = 0;
    if unord {
        fl[ZF] = 1;
        fl[PF] = 1;
        fl[CF] = 1;
    } else {
        fl[PF] = 0;
        fl[ZF] = eq as u8;
        fl[CF] = lt as u8;
    }
}

/// Pure-u64 64x64->128 unsigned multiplication (avoids compiler_builtins __multi3 on wasm32).
pub fn mul_u64_wide(a: u64, b: u64) -> (u64, u64) {
    let a0 = a & 0xffff_ffff;
    let a1 = a >> 32;
    let b0 = b & 0xffff_ffff;
    let b1 = b >> 32;
    let p00 = a0 * b0;
    let p01 = a0 * b1;
    let p10 = a1 * b0;
    let p11 = a1 * b1;
    let mid = (p00 >> 32) + (p01 & 0xffff_ffff) + (p10 & 0xffff_ffff);
    let lo = (p00 & 0xffff_ffff) | (mid << 32);
    let hi = p11 + (p01 >> 32) + (p10 >> 32) + (mid >> 32);
    (lo, hi)
}

/// Pure-u64 64x64->128 signed multiplication.
pub fn mul_i64_wide(a: i64, b: i64) -> (u64, u64) {
    let (lo, mut hi) = mul_u64_wide(a as u64, b as u64);
    if a < 0 {
        hi = hi.wrapping_sub(b as u64);
    }
    if b < 0 {
        hi = hi.wrapping_sub(a as u64);
    }
    (lo, hi)
}

/// Pure-u64 128-by-64 unsigned division (hi:lo / d) -> Some((q, r)), None on div0 or overflow.
pub fn div_u128_u64(mut hi: u64, mut lo: u64, d: u64) -> Option<(u64, u64)> {
    if d == 0 || hi >= d {
        return None;
    }
    let mut q = 0u64;
    for _ in 0..64 {
        let top = hi >> 63;
        hi = (hi << 1) | (lo >> 63);
        lo <<= 1;
        q <<= 1;
        if top != 0 || hi >= d {
            hi = hi.wrapping_sub(d);
            q |= 1;
        }
    }
    Some((q, hi))
}

/// Pure-u64 128-by-64 signed division (hi:lo / d) -> Some((q, r)), None on div0 or overflow.
pub fn div_i128_i64(hi: u64, lo: u64, d: i64) -> Option<(i64, i64)> {
    if d == 0 {
        return None;
    }
    let neg_num = (hi as i64) < 0;
    let neg_den = d < 0;
    let (abs_hi, abs_lo) = if neg_num {
        let (nl, borrow) = 0u64.overflowing_sub(lo);
        let nh = 0u64.wrapping_sub(hi).wrapping_sub(borrow as u64);
        (nh, nl)
    } else {
        (hi, lo)
    };
    let abs_d = d.unsigned_abs();
    let (uq, ur) = div_u128_u64(abs_hi, abs_lo, abs_d)?;
    let neg_q = neg_num ^ neg_den;
    let q = if neg_q {
        if uq > (i64::MIN as u64) {
            return None;
        }
        (0u64.wrapping_sub(uq)) as i64
    } else {
        if uq > (i64::MAX as u64) {
            return None;
        }
        uq as i64
    };
    let r = if neg_num {
        (0u64.wrapping_sub(ur)) as i64
    } else {
        ur as i64
    };
    Some((q, r))
}
