use iced_x86::{Instruction, Mnemonic, OpKind, Register};

use crate::flags::{
    div_i128_i64, div_u128_u64, eval_cc, mask, mul_i64_wide, mul_u64_wide, op_add, op_dec, op_inc, op_logic, op_rcl,
    op_rcr, op_rol, op_ror, op_sar, op_shl, op_shld, op_shr, op_shrd, op_sub, rd_flag, set_undef_all, sext, AF, CF, OF,
    PF, SF, SS_UNDEF, ZF,
};
use crate::{FleCtx, Host, RAX, RBP, RBX, RCX, RDI, RDX, RSI, RSP};

/// Returns (gpr_index 0..16, size_bytes 1|2|4|8, shift_bits 0|8).
pub fn gpr_info(r: Register) -> Option<(usize, u32, u32)> {
    use Register as R;
    Some(match r {
        R::AL => (0, 1, 0),
        R::CL => (1, 1, 0),
        R::DL => (2, 1, 0),
        R::BL => (3, 1, 0),
        R::SPL => (4, 1, 0),
        R::BPL => (5, 1, 0),
        R::SIL => (6, 1, 0),
        R::DIL => (7, 1, 0),
        R::R8L => (8, 1, 0),
        R::R9L => (9, 1, 0),
        R::R10L => (10, 1, 0),
        R::R11L => (11, 1, 0),
        R::R12L => (12, 1, 0),
        R::R13L => (13, 1, 0),
        R::R14L => (14, 1, 0),
        R::R15L => (15, 1, 0),
        R::AH => (0, 1, 8),
        R::CH => (1, 1, 8),
        R::DH => (2, 1, 8),
        R::BH => (3, 1, 8),
        R::AX => (0, 2, 0),
        R::CX => (1, 2, 0),
        R::DX => (2, 2, 0),
        R::BX => (3, 2, 0),
        R::SP => (4, 2, 0),
        R::BP => (5, 2, 0),
        R::SI => (6, 2, 0),
        R::DI => (7, 2, 0),
        R::R8W => (8, 2, 0),
        R::R9W => (9, 2, 0),
        R::R10W => (10, 2, 0),
        R::R11W => (11, 2, 0),
        R::R12W => (12, 2, 0),
        R::R13W => (13, 2, 0),
        R::R14W => (14, 2, 0),
        R::R15W => (15, 2, 0),
        R::EAX => (0, 4, 0),
        R::ECX => (1, 4, 0),
        R::EDX => (2, 4, 0),
        R::EBX => (3, 4, 0),
        R::ESP => (4, 4, 0),
        R::EBP => (5, 4, 0),
        R::ESI => (6, 4, 0),
        R::EDI => (7, 4, 0),
        R::R8D => (8, 4, 0),
        R::R9D => (9, 4, 0),
        R::R10D => (10, 4, 0),
        R::R11D => (11, 4, 0),
        R::R12D => (12, 4, 0),
        R::R13D => (13, 4, 0),
        R::R14D => (14, 4, 0),
        R::R15D => (15, 4, 0),
        R::RAX => (0, 8, 0),
        R::RCX => (1, 8, 0),
        R::RDX => (2, 8, 0),
        R::RBX => (3, 8, 0),
        R::RSP => (4, 8, 0),
        R::RBP => (5, 8, 0),
        R::RSI => (6, 8, 0),
        R::RDI => (7, 8, 0),
        R::R8 => (8, 8, 0),
        R::R9 => (9, 8, 0),
        R::R10 => (10, 8, 0),
        R::R11 => (11, 8, 0),
        R::R12 => (12, 8, 0),
        R::R13 => (13, 8, 0),
        R::R14 => (14, 8, 0),
        R::R15 => (15, 8, 0),
        _ => return None,
    })
}

pub fn xmm_idx(r: Register) -> Option<usize> {
    use Register as R;
    Some(match r {
        R::XMM0 => 0,
        R::XMM1 => 1,
        R::XMM2 => 2,
        R::XMM3 => 3,
        R::XMM4 => 4,
        R::XMM5 => 5,
        R::XMM6 => 6,
        R::XMM7 => 7,
        R::XMM8 => 8,
        R::XMM9 => 9,
        R::XMM10 => 10,
        R::XMM11 => 11,
        R::XMM12 => 12,
        R::XMM13 => 13,
        R::XMM14 => 14,
        R::XMM15 => 15,
        _ => return None,
    })
}

#[inline]
pub fn read_gpr(ctx: &FleCtx, r: Register) -> Option<u64> {
    let (idx, sz, sh) = gpr_info(r)?;
    Some((ctx.r[idx] >> sh) & mask(sz * 8))
}

#[inline]
pub fn write_gpr(ctx: &mut FleCtx, r: Register, val: u64) -> Option<()> {
    let (idx, sz, sh) = gpr_info(r)?;
    match sz {
        8 => ctx.r[idx] = val,
        4 => ctx.r[idx] = (val as u32) as u64,
        2 => ctx.r[idx] = (ctx.r[idx] & !0xffff) | (val & 0xffff),
        1 => {
            let m = 0xffu64 << sh;
            ctx.r[idx] = (ctx.r[idx] & !m) | ((val & 0xff) << sh);
        }
        _ => unreachable!(),
    }
    Some(())
}

pub fn calc_ea(ctx: &FleCtx, insn: &Instruction) -> u64 {
    if insn.is_ip_rel_memory_operand() {
        return insn.ip_rel_memory_address();
    }
    let base = insn.memory_base();
    let idx = insn.memory_index();
    let mut addr = insn.memory_displacement64();
    let mut is32 = false;
    if base != Register::None {
        let (bi, bsz, _) = gpr_info(base).unwrap_or((0, 8, 0));
        if bsz == 4 {
            is32 = true;
        }
        addr = addr.wrapping_add(ctx.r[bi] & mask(bsz * 8));
    }
    if idx != Register::None {
        let (ii, isz, _) = gpr_info(idx).unwrap_or((0, 8, 0));
        if isz == 4 {
            is32 = true;
        }
        let sc = insn.memory_index_scale() as u64;
        addr = addr.wrapping_add((ctx.r[ii] & mask(isz * 8)).wrapping_mul(sc));
    }
    if is32 {
        (addr as u32) as u64
    } else {
        addr
    }
}

pub fn op_size_bytes(insn: &Instruction, op: u32) -> u32 {
    match insn.op_kind(op) {
        OpKind::Register => insn.op_register(op).size() as u32,
        OpKind::Memory => insn.memory_size().size() as u32,
        OpKind::Immediate8 => 1,
        OpKind::Immediate16 | OpKind::Immediate8to16 => 2,
        OpKind::Immediate32 | OpKind::Immediate8to32 => 4,
        OpKind::Immediate64 | OpKind::Immediate8to64 | OpKind::Immediate32to64 => 8,
        _ => 8,
    }
}

pub fn read_mem<H: Host>(ctx: &mut FleCtx, host: &mut H, insn: &Instruction, size: u32) -> u64 {
    let ea = calc_ea(ctx, insn);
    if insn.memory_segment() == Register::GS {
        host.gs_ld8(ctx, ea) & mask(size * 8)
    } else {
        host.read_int(ctx, insn.ip(), ea, size)
    }
}

pub fn write_mem<H: Host>(ctx: &mut FleCtx, host: &mut H, insn: &Instruction, size: u32, val: u64) {
    let ea = calc_ea(ctx, insn);
    if insn.memory_segment() == Register::GS {
        let teb = host.gs_ld8(ctx, 0x30);
        host.write_int(ctx, insn.ip(), teb.wrapping_add(ea), size, val);
    } else {
        host.write_int(ctx, insn.ip(), ea, size, val);
    }
}

pub fn read_op<H: Host>(ctx: &mut FleCtx, host: &mut H, insn: &Instruction, op: u32, size: u32) -> u64 {
    match insn.op_kind(op) {
        OpKind::Register => read_gpr(ctx, insn.op_register(op)).unwrap_or(0) & mask(size * 8),
        OpKind::Memory => read_mem(ctx, host, insn, size),
        _ => insn.immediate(op) & mask(size * 8),
    }
}

pub fn write_op<H: Host>(ctx: &mut FleCtx, host: &mut H, insn: &Instruction, op: u32, size: u32, val: u64) {
    match insn.op_kind(op) {
        OpKind::Register => {
            let _ = write_gpr(ctx, insn.op_register(op), val);
        }
        OpKind::Memory => write_mem(ctx, host, insn, size, val),
        _ => {}
    }
}

pub fn jcc_cc(m: Mnemonic) -> Option<u8> {
    use Mnemonic as M;
    Some(match m {
        M::Jo => 0x0,
        M::Jno => 0x1,
        M::Jb => 0x2,
        M::Jae => 0x3,
        M::Je => 0x4,
        M::Jne => 0x5,
        M::Jbe => 0x6,
        M::Ja => 0x7,
        M::Js => 0x8,
        M::Jns => 0x9,
        M::Jp => 0xa,
        M::Jnp => 0xb,
        M::Jl => 0xc,
        M::Jge => 0xd,
        M::Jle => 0xe,
        M::Jg => 0xf,
        _ => return None,
    })
}

fn setcc_cc(m: Mnemonic) -> Option<u8> {
    use Mnemonic as M;
    Some(match m {
        M::Seto => 0x0,
        M::Setno => 0x1,
        M::Setb => 0x2,
        M::Setae => 0x3,
        M::Sete => 0x4,
        M::Setne => 0x5,
        M::Setbe => 0x6,
        M::Seta => 0x7,
        M::Sets => 0x8,
        M::Setns => 0x9,
        M::Setp => 0xa,
        M::Setnp => 0xb,
        M::Setl => 0xc,
        M::Setge => 0xd,
        M::Setle => 0xe,
        M::Setg => 0xf,
        _ => return None,
    })
}

fn cmov_cc(m: Mnemonic) -> Option<u8> {
    use Mnemonic as M;
    Some(match m {
        M::Cmovo => 0x0,
        M::Cmovno => 0x1,
        M::Cmovb => 0x2,
        M::Cmovae => 0x3,
        M::Cmove => 0x4,
        M::Cmovne => 0x5,
        M::Cmovbe => 0x6,
        M::Cmova => 0x7,
        M::Cmovs => 0x8,
        M::Cmovns => 0x9,
        M::Cmovp => 0xa,
        M::Cmovnp => 0xb,
        M::Cmovl => 0xc,
        M::Cmovge => 0xd,
        M::Cmovle => 0xe,
        M::Cmovg => 0xf,
        _ => return None,
    })
}

fn atomic_rmw<H, F>(ctx: &mut FleCtx, host: &mut H, rip: u64, ea: u64, size: u32, mut f: F)
where
    H: Host,
    F: FnMut(&mut [u8; 6], u64) -> u64,
{
    loop {
        let cur = host.read_int(ctx, rip, ea, size);
        let mut fl = ctx.fl;
        let next = f(&mut fl, cur);
        let old = host.atomic_cas(ctx, rip, ea, size, cur, next);
        if old == cur {
            ctx.fl = fl;
            break;
        }
    }
}

fn is_string_op(insn: &Instruction) -> bool {
    matches!(
        insn.op_kind(0),
        OpKind::MemoryESRDI
            | OpKind::MemoryESEDI
            | OpKind::MemoryESDI
            | OpKind::MemorySegRSI
            | OpKind::MemorySegESI
            | OpKind::MemorySegSI
            | OpKind::MemorySegRDI
            | OpKind::MemorySegEDI
            | OpKind::MemorySegDI
    ) || matches!(
        insn.op_kind(1),
        OpKind::MemoryESRDI | OpKind::MemoryESEDI | OpKind::MemorySegRSI | OpKind::MemorySegESI
    )
}

fn exec_string<H: Host>(ctx: &mut FleCtx, host: &mut H, insn: &Instruction, df: bool) {
    let m = insn.mnemonic();
    let sz: u32 = match m {
        Mnemonic::Movsb | Mnemonic::Stosb | Mnemonic::Scasb | Mnemonic::Cmpsb | Mnemonic::Lodsb => 1,
        Mnemonic::Movsw | Mnemonic::Stosw | Mnemonic::Scasw | Mnemonic::Cmpsw | Mnemonic::Lodsw => 2,
        Mnemonic::Movsd | Mnemonic::Stosd | Mnemonic::Scasd | Mnemonic::Cmpsd | Mnemonic::Lodsd => 4,
        Mnemonic::Movsq | Mnemonic::Stosq | Mnemonic::Scasq | Mnemonic::Cmpsq | Mnemonic::Lodsq => 8,
        _ => return,
    };
    let a32 = matches!(
        insn.op_kind(0),
        OpKind::MemoryESEDI | OpKind::MemorySegESI | OpKind::MemorySegEDI
    ) || matches!(insn.op_kind(1), OpKind::MemoryESEDI | OpKind::MemorySegESI);
    let rep = insn.has_rep_prefix() || insn.has_repe_prefix();
    let repne = insn.has_repne_prefix();
    let has_rep = rep || repne;
    let delta: u64 = if df { 0u64.wrapping_sub(sz as u64) } else { sz as u64 };
    let adv = |r: &mut u64| {
        let n = r.wrapping_add(delta);
        *r = if a32 { (n as u32) as u64 } else { n };
    };
    let get_cnt = |r: &[u64; 16]| if a32 { (r[RCX] as u32) as u64 } else { r[RCX] };
    let dec_cnt = |r: &mut [u64; 16]| {
        let c = get_cnt(r).wrapping_sub(1);
        r[RCX] = if a32 { (c as u32) as u64 } else { c };
    };
    let ptr = |v: u64| if a32 { (v as u32) as u64 } else { v };

    loop {
        if has_rep && get_cnt(&ctx.r) == 0 {
            break;
        }
        match m {
            Mnemonic::Movsb | Mnemonic::Movsw | Mnemonic::Movsd | Mnemonic::Movsq => {
                let v = host.read_int(ctx, insn.ip(), ptr(ctx.r[RSI]), sz);
                host.write_int(ctx, insn.ip(), ptr(ctx.r[RDI]), sz, v);
                adv(&mut ctx.r[RSI]);
                adv(&mut ctx.r[RDI]);
            }
            Mnemonic::Stosb | Mnemonic::Stosw | Mnemonic::Stosd | Mnemonic::Stosq => {
                let v = ctx.r[RAX] & mask(sz * 8);
                host.write_int(ctx, insn.ip(), ptr(ctx.r[RDI]), sz, v);
                adv(&mut ctx.r[RDI]);
            }
            Mnemonic::Lodsb | Mnemonic::Lodsw | Mnemonic::Lodsd | Mnemonic::Lodsq => {
                let v = host.read_int(ctx, insn.ip(), ptr(ctx.r[RSI]), sz);
                match sz {
                    1 => ctx.r[RAX] = (ctx.r[RAX] & !0xff) | (v & 0xff),
                    2 => ctx.r[RAX] = (ctx.r[RAX] & !0xffff) | (v & 0xffff),
                    4 => ctx.r[RAX] = (v as u32) as u64,
                    _ => ctx.r[RAX] = v,
                }
                adv(&mut ctx.r[RSI]);
            }
            Mnemonic::Scasb | Mnemonic::Scasw | Mnemonic::Scasd | Mnemonic::Scasq => {
                let a = ctx.r[RAX] & mask(sz * 8);
                let b = host.read_int(ctx, insn.ip(), ptr(ctx.r[RDI]), sz);
                let _ = op_sub(&mut ctx.fl, sz * 8, a, b, 0);
                adv(&mut ctx.r[RDI]);
                if has_rep {
                    dec_cnt(&mut ctx.r);
                    if (rep && ctx.fl[ZF] == 0) || (repne && ctx.fl[ZF] != 0) {
                        break;
                    }
                    continue;
                }
            }
            Mnemonic::Cmpsb | Mnemonic::Cmpsw | Mnemonic::Cmpsd | Mnemonic::Cmpsq => {
                let a = host.read_int(ctx, insn.ip(), ptr(ctx.r[RSI]), sz);
                let b = host.read_int(ctx, insn.ip(), ptr(ctx.r[RDI]), sz);
                let _ = op_sub(&mut ctx.fl, sz * 8, a, b, 0);
                adv(&mut ctx.r[RSI]);
                adv(&mut ctx.r[RDI]);
                if has_rep {
                    dec_cnt(&mut ctx.r);
                    if (rep && ctx.fl[ZF] == 0) || (repne && ctx.fl[ZF] != 0) {
                        break;
                    }
                    continue;
                }
            }
            _ => unreachable!(),
        }
        if !has_rep {
            break;
        }
        dec_cnt(&mut ctx.r);
    }
}

/// Returns Ok(true) if handled, Ok(false) if not an integer/system instruction (try SSE).
pub fn exec_alu<H: Host>(
    ctx: &mut FleCtx,
    host: &mut H,
    insn: &Instruction,
    rip: u64,
    df: &mut bool,
    tsc: &mut u64,
) -> bool {
    use Mnemonic as M;
    let m = insn.mnemonic();

    // Disambiguate string Movsd/Cmpsd before SSE
    if is_string_op(insn)
        && matches!(
            m,
            M::Movsb
                | M::Movsw
                | M::Movsd
                | M::Movsq
                | M::Stosb
                | M::Stosw
                | M::Stosd
                | M::Stosq
                | M::Scasb
                | M::Scasw
                | M::Scasd
                | M::Scasq
                | M::Cmpsb
                | M::Cmpsw
                | M::Cmpsd
                | M::Cmpsq
                | M::Lodsb
                | M::Lodsw
                | M::Lodsd
                | M::Lodsq
        )
    {
        exec_string(ctx, host, insn, *df);
        return true;
    }

    match m {
        M::Nop
        | M::Fnop
        | M::Pause
        | M::Endbr64
        | M::Endbr32
        | M::Prefetcht0
        | M::Prefetcht1
        | M::Prefetcht2
        | M::Prefetchnta
        | M::Prefetchw
        | M::Clflush
        | M::Clflushopt => {}
        M::Mfence | M::Lfence | M::Sfence => host.fence(),
        M::Clc => ctx.fl[CF] = 0,
        M::Stc => ctx.fl[CF] = 1,
        M::Cmc => {
            let cf = rd_flag(&ctx.fl, CF).unwrap_or_else(|| host.trap(ctx, rip, "undef CF in cmc"));
            ctx.fl[CF] = cf ^ 1;
        }
        M::Cld => *df = false,
        M::Std => *df = true,
        M::Cpuid => host.cpuid(ctx),
        M::Rdtsc | M::Rdtscp => {
            *tsc = tsc.wrapping_add(100);
            ctx.r[RAX] = (*tsc as u32) as u64;
            ctx.r[RDX] = ((*tsc >> 32) as u32) as u64;
            if m == M::Rdtscp {
                ctx.r[RCX] = 0;
            }
        }
        M::Ud2 | M::Int3 | M::Hlt => host.trap(ctx, rip, "guest trap instruction"),

        M::Mov => {
            let sz = op_size_bytes(insn, 0);
            let v = read_op(ctx, host, insn, 1, sz);
            write_op(ctx, host, insn, 0, sz, v);
        }
        M::Movbe => {
            let sz = op_size_bytes(insn, 0);
            let v = read_op(ctx, host, insn, 1, sz);
            let s = match sz {
                2 => (v as u16).swap_bytes() as u64,
                4 => (v as u32).swap_bytes() as u64,
                8 => v.swap_bytes(),
                _ => v,
            };
            write_op(ctx, host, insn, 0, sz, s);
        }
        M::Movzx => {
            let ssz = op_size_bytes(insn, 1);
            let dsz = op_size_bytes(insn, 0);
            let v = read_op(ctx, host, insn, 1, ssz);
            write_op(ctx, host, insn, 0, dsz, v);
        }
        M::Movsx | M::Movsxd => {
            let ssz = op_size_bytes(insn, 1);
            let dsz = op_size_bytes(insn, 0);
            let v = read_op(ctx, host, insn, 1, ssz);
            let sv = sext(ssz * 8, v) as u64;
            write_op(ctx, host, insn, 0, dsz, sv);
        }
        M::Lea => {
            let ea = calc_ea(ctx, insn);
            let dsz = op_size_bytes(insn, 0);
            write_op(ctx, host, insn, 0, dsz, ea);
        }
        M::Xchg => {
            let sz = op_size_bytes(insn, 0);
            if insn.op_kind(0) == OpKind::Memory {
                let ea = calc_ea(ctx, insn);
                let v1 = read_op(ctx, host, insn, 1, sz);
                let old = host.atomic_xchg(ctx, insn.ip(), ea, sz, v1);
                write_op(ctx, host, insn, 1, sz, old);
            } else if insn.op_kind(1) == OpKind::Memory {
                let ea = calc_ea(ctx, insn);
                let v0 = read_op(ctx, host, insn, 0, sz);
                let old = host.atomic_xchg(ctx, insn.ip(), ea, sz, v0);
                write_op(ctx, host, insn, 0, sz, old);
            } else {
                let v0 = read_op(ctx, host, insn, 0, sz);
                let v1 = read_op(ctx, host, insn, 1, sz);
                write_op(ctx, host, insn, 0, sz, v1);
                write_op(ctx, host, insn, 1, sz, v0);
            }
        }
        M::Bswap => {
            let r = insn.op_register(0);
            let sz = r.size() as u32;
            let v = read_gpr(ctx, r).unwrap_or(0);
            let s = match sz {
                8 => v.swap_bytes(),
                4 => (v as u32).swap_bytes() as u64,
                _ => 0,
            };
            let _ = write_gpr(ctx, r, s);
        }
        M::Cbw => {
            let v = (ctx.r[RAX] as i8 as i16 as u16) as u64;
            ctx.r[RAX] = (ctx.r[RAX] & !0xffff) | v;
        }
        M::Cwde => {
            ctx.r[RAX] = (ctx.r[RAX] as i16 as i32 as u32) as u64;
        }
        M::Cdqe => {
            ctx.r[RAX] = (ctx.r[RAX] as i32 as i64) as u64;
        }
        M::Cwd => {
            let s = ((ctx.r[RAX] as i16) >> 15) as u16 as u64;
            ctx.r[RDX] = (ctx.r[RDX] & !0xffff) | s;
        }
        M::Cdq => {
            ctx.r[RDX] = (((ctx.r[RAX] as i32) >> 31) as u32) as u64;
        }
        M::Cqo => {
            ctx.r[RDX] = ((ctx.r[RAX] as i64) >> 63) as u64;
        }
        M::Xlatb => {
            let addr = ctx.r[RBX].wrapping_add(ctx.r[RAX] & 0xff);
            let b = host.read_int(ctx, insn.ip(), addr, 1);
            ctx.r[RAX] = (ctx.r[RAX] & !0xff) | b;
        }

        M::Push => {
            let sz = op_size_bytes(insn, 0);
            let push_sz = if sz == 2 { 2 } else { 8 };
            let val = match insn.op_kind(0) {
                OpKind::Register => read_gpr(ctx, insn.op_register(0)).unwrap_or(0),
                OpKind::Memory => read_mem(ctx, host, insn, push_sz),
                _ => insn.immediate(0),
            };
            ctx.r[RSP] = ctx.r[RSP].wrapping_sub(push_sz as u64);
            host.write_int(ctx, insn.ip(), ctx.r[RSP], push_sz, val);
        }
        M::Pop => {
            let sz = op_size_bytes(insn, 0);
            let pop_sz = if sz == 2 { 2 } else { 8 };
            let val = host.read_int(ctx, insn.ip(), ctx.r[RSP], pop_sz);
            ctx.r[RSP] = ctx.r[RSP].wrapping_add(pop_sz as u64);
            write_op(ctx, host, insn, 0, pop_sz, val);
        }
        M::Leave => {
            ctx.r[RSP] = ctx.r[RBP];
            let bp = host.read_int(ctx, insn.ip(), ctx.r[RSP], 8);
            ctx.r[RSP] = ctx.r[RSP].wrapping_add(8);
            ctx.r[RBP] = bp;
        }
        M::Pushfq => {
            let mut f = 0x202u64; // bit 1 always 1, IF=1
            if ctx.fl[CF] == 1 {
                f |= 1 << 0;
            }
            if ctx.fl[PF] == 1 {
                f |= 1 << 2;
            }
            if ctx.fl[AF] == 1 {
                f |= 1 << 4;
            }
            if ctx.fl[ZF] == 1 {
                f |= 1 << 6;
            }
            if ctx.fl[SF] == 1 {
                f |= 1 << 7;
            }
            if *df {
                f |= 1 << 10;
            }
            if ctx.fl[OF] == 1 {
                f |= 1 << 11;
            }
            ctx.r[RSP] = ctx.r[RSP].wrapping_sub(8);
            host.write_int(ctx, insn.ip(), ctx.r[RSP], 8, f);
        }
        M::Popfq => {
            let f = host.read_int(ctx, insn.ip(), ctx.r[RSP], 8);
            ctx.r[RSP] = ctx.r[RSP].wrapping_add(8);
            ctx.fl[CF] = (f & 1) as u8;
            ctx.fl[PF] = ((f >> 2) & 1) as u8;
            ctx.fl[AF] = ((f >> 4) & 1) as u8;
            ctx.fl[ZF] = ((f >> 6) & 1) as u8;
            ctx.fl[SF] = ((f >> 7) & 1) as u8;
            *df = ((f >> 10) & 1) != 0;
            ctx.fl[OF] = ((f >> 11) & 1) as u8;
        }
        M::Lahf => {
            let mut ah = 0x02u64;
            if ctx.fl[CF] == 1 {
                ah |= 1 << 0;
            }
            if ctx.fl[PF] == 1 {
                ah |= 1 << 2;
            }
            if ctx.fl[AF] == 1 {
                ah |= 1 << 4;
            }
            if ctx.fl[ZF] == 1 {
                ah |= 1 << 6;
            }
            if ctx.fl[SF] == 1 {
                ah |= 1 << 7;
            }
            ctx.r[RAX] = (ctx.r[RAX] & !0xff00) | (ah << 8);
        }
        M::Sahf => {
            let ah = (ctx.r[RAX] >> 8) & 0xff;
            ctx.fl[CF] = (ah & 1) as u8;
            ctx.fl[PF] = ((ah >> 2) & 1) as u8;
            ctx.fl[AF] = ((ah >> 4) & 1) as u8;
            ctx.fl[ZF] = ((ah >> 6) & 1) as u8;
            ctx.fl[SF] = ((ah >> 7) & 1) as u8;
        }

        M::Add | M::Adc | M::Sub | M::Sbb | M::Cmp | M::And | M::Test | M::Or | M::Xor => {
            let sz = op_size_bytes(insn, 0);
            let w = sz * 8;
            let b = read_op(ctx, host, insn, 1, sz);
            let cin = if matches!(m, M::Adc | M::Sbb) {
                rd_flag(&ctx.fl, CF).unwrap_or_else(|| host.trap(ctx, rip, "undef CF in adc/sbb"))
            } else {
                0
            };
            let store = !matches!(m, M::Cmp | M::Test);
            let apply = |fl: &mut [u8; 6], a: u64| match m {
                M::Add => op_add(fl, w, a, b, 0),
                M::Adc => op_add(fl, w, a, b, cin),
                M::Sub | M::Cmp => op_sub(fl, w, a, b, 0),
                M::Sbb => op_sub(fl, w, a, b, cin),
                M::And | M::Test => op_logic(fl, w, a & b),
                M::Or => op_logic(fl, w, a | b),
                M::Xor => op_logic(fl, w, a ^ b),
                _ => unreachable!(),
            };
            if store && insn.has_lock_prefix() && insn.op_kind(0) == OpKind::Memory {
                let ea = calc_ea(ctx, insn);
                atomic_rmw(ctx, host, rip, ea, sz, apply);
            } else {
                let a = read_op(ctx, host, insn, 0, sz);
                let r = apply(&mut ctx.fl, a);
                if store {
                    write_op(ctx, host, insn, 0, sz, r);
                }
            }
        }
        M::Inc | M::Dec | M::Neg | M::Not => {
            let sz = op_size_bytes(insn, 0);
            let w = sz * 8;
            let apply = |fl: &mut [u8; 6], a: u64| match m {
                M::Inc => op_inc(fl, w, a),
                M::Dec => op_dec(fl, w, a),
                M::Neg => op_sub(fl, w, 0, a, 0),
                M::Not => (!a) & mask(w),
                _ => unreachable!(),
            };
            if insn.has_lock_prefix() && insn.op_kind(0) == OpKind::Memory {
                let ea = calc_ea(ctx, insn);
                atomic_rmw(ctx, host, rip, ea, sz, apply);
            } else {
                let a = read_op(ctx, host, insn, 0, sz);
                let r = apply(&mut ctx.fl, a);
                write_op(ctx, host, insn, 0, sz, r);
            }
        }

        M::Shl | M::Sal | M::Shr | M::Sar | M::Rol | M::Ror | M::Rcl | M::Rcr => {
            let sz = op_size_bytes(insn, 0);
            let w = sz * 8;
            let a = read_op(ctx, host, insn, 0, sz);
            let cnt = if insn.op_count() >= 2 {
                read_op(ctx, host, insn, 1, 1)
            } else {
                1
            };
            let r = match m {
                M::Shl | M::Sal => op_shl(&mut ctx.fl, w, a, cnt),
                M::Shr => op_shr(&mut ctx.fl, w, a, cnt),
                M::Sar => op_sar(&mut ctx.fl, w, a, cnt),
                M::Rol => op_rol(&mut ctx.fl, w, a, cnt),
                M::Ror => op_ror(&mut ctx.fl, w, a, cnt),
                M::Rcl => op_rcl(&mut ctx.fl, w, a, cnt).unwrap_or_else(|| host.trap(ctx, rip, "undef CF in rcl")),
                M::Rcr => op_rcr(&mut ctx.fl, w, a, cnt).unwrap_or_else(|| host.trap(ctx, rip, "undef CF in rcr")),
                _ => unreachable!(),
            };
            write_op(ctx, host, insn, 0, sz, r);
        }
        M::Shld | M::Shrd => {
            let sz = op_size_bytes(insn, 0);
            let w = sz * 8;
            let dst = read_op(ctx, host, insn, 0, sz);
            let src = read_op(ctx, host, insn, 1, sz);
            let cnt = read_op(ctx, host, insn, 2, 1);
            let r = if m == M::Shld {
                op_shld(&mut ctx.fl, w, dst, src, cnt)
            } else {
                op_shrd(&mut ctx.fl, w, dst, src, cnt)
            };
            write_op(ctx, host, insn, 0, sz, r);
        }

        M::Mul => {
            let sz = op_size_bytes(insn, 0);
            let b = read_op(ctx, host, insn, 0, sz);
            let ov = match sz {
                1 => {
                    let prod = (ctx.r[RAX] & 0xff) * (b & 0xff);
                    ctx.r[RAX] = (ctx.r[RAX] & !0xffff) | (prod & 0xffff);
                    (prod >> 8) != 0
                }
                2 => {
                    let prod = (ctx.r[RAX] & 0xffff) * (b & 0xffff);
                    ctx.r[RAX] = (ctx.r[RAX] & !0xffff) | (prod & 0xffff);
                    ctx.r[RDX] = (ctx.r[RDX] & !0xffff) | ((prod >> 16) & 0xffff);
                    (prod >> 16) != 0
                }
                4 => {
                    let prod = (ctx.r[RAX] & 0xffff_ffff) * (b & 0xffff_ffff);
                    ctx.r[RAX] = (prod as u32) as u64;
                    ctx.r[RDX] = ((prod >> 32) as u32) as u64;
                    (prod >> 32) != 0
                }
                _ => {
                    let (lo, hi) = mul_u64_wide(ctx.r[RAX], b);
                    ctx.r[RAX] = lo;
                    ctx.r[RDX] = hi;
                    hi != 0
                }
            };
            ctx.fl = [ov as u8, SS_UNDEF, SS_UNDEF, SS_UNDEF, SS_UNDEF, ov as u8];
        }
        M::Imul => {
            let n = insn.op_count();
            if n == 1 {
                let sz = op_size_bytes(insn, 0);
                let b = read_op(ctx, host, insn, 0, sz);
                let ov = match sz {
                    1 => {
                        let prod = (ctx.r[RAX] as i8 as i16) * (b as i8 as i16);
                        ctx.r[RAX] = (ctx.r[RAX] & !0xffff) | (prod as u16 as u64);
                        prod != (prod as i8 as i16)
                    }
                    2 => {
                        let prod = (ctx.r[RAX] as i16 as i32) * (b as i16 as i32);
                        ctx.r[RAX] = (ctx.r[RAX] & !0xffff) | (prod as u16 as u64);
                        ctx.r[RDX] = (ctx.r[RDX] & !0xffff) | (((prod >> 16) as u16) as u64);
                        prod != (prod as i16 as i32)
                    }
                    4 => {
                        let prod = (ctx.r[RAX] as i32 as i64) * (b as i32 as i64);
                        ctx.r[RAX] = (prod as u32) as u64;
                        ctx.r[RDX] = ((prod >> 32) as u32) as u64;
                        prod != (prod as i32 as i64)
                    }
                    _ => {
                        let (lo, hi) = mul_i64_wide(ctx.r[RAX] as i64, b as i64);
                        ctx.r[RAX] = lo;
                        ctx.r[RDX] = hi;
                        hi != (((lo as i64) >> 63) as u64)
                    }
                };
                ctx.fl = [ov as u8, SS_UNDEF, SS_UNDEF, SS_UNDEF, SS_UNDEF, ov as u8];
            } else {
                let sz = op_size_bytes(insn, 0);
                let w = sz * 8;
                let (a, b) = if n == 2 {
                    (read_op(ctx, host, insn, 0, sz), read_op(ctx, host, insn, 1, sz))
                } else {
                    (read_op(ctx, host, insn, 1, sz), read_op(ctx, host, insn, 2, sz))
                };
                let (res, ov) = if sz == 8 {
                    let (lo, hi) = mul_i64_wide(a as i64, b as i64);
                    (lo, hi != (((lo as i64) >> 63) as u64))
                } else {
                    let full = sext(w, a).wrapping_mul(sext(w, b));
                    let trunc = (full as u64) & mask(w);
                    (trunc, full != sext(w, trunc))
                };
                write_op(ctx, host, insn, 0, sz, res);
                ctx.fl = [ov as u8, SS_UNDEF, SS_UNDEF, SS_UNDEF, SS_UNDEF, ov as u8];
            }
        }
        M::Div => {
            let sz = op_size_bytes(insn, 0);
            let d = read_op(ctx, host, insn, 0, sz);
            if d == 0 {
                host.trap(ctx, rip, "div by zero");
            }
            match sz {
                1 => {
                    let num = ctx.r[RAX] & 0xffff;
                    let q = num / d;
                    let r = num % d;
                    if q > 0xff {
                        host.trap(ctx, rip, "div8 overflow");
                    }
                    ctx.r[RAX] = (ctx.r[RAX] & !0xffff) | (q & 0xff) | ((r & 0xff) << 8);
                }
                2 => {
                    let num = ((ctx.r[RDX] & 0xffff) << 16) | (ctx.r[RAX] & 0xffff);
                    let q = num / d;
                    let r = num % d;
                    if q > 0xffff {
                        host.trap(ctx, rip, "div16 overflow");
                    }
                    ctx.r[RAX] = (ctx.r[RAX] & !0xffff) | (q & 0xffff);
                    ctx.r[RDX] = (ctx.r[RDX] & !0xffff) | (r & 0xffff);
                }
                4 => {
                    let num = ((ctx.r[RDX] & 0xffff_ffff) << 32) | (ctx.r[RAX] & 0xffff_ffff);
                    let q = num / d;
                    let r = num % d;
                    if q > 0xffff_ffff {
                        host.trap(ctx, rip, "div32 overflow");
                    }
                    ctx.r[RAX] = (q as u32) as u64;
                    ctx.r[RDX] = (r as u32) as u64;
                }
                _ => {
                    let (q, r) = div_u128_u64(ctx.r[RDX], ctx.r[RAX], d)
                        .unwrap_or_else(|| host.trap(ctx, rip, "div64 overflow"));
                    ctx.r[RAX] = q;
                    ctx.r[RDX] = r;
                }
            }
            set_undef_all(&mut ctx.fl);
        }
        M::Idiv => {
            let sz = op_size_bytes(insn, 0);
            let d = sext(sz * 8, read_op(ctx, host, insn, 0, sz));
            if d == 0 {
                host.trap(ctx, rip, "idiv by zero");
            }
            match sz {
                1 => {
                    let num = ctx.r[RAX] as i16 as i64;
                    let q = num / d;
                    let r = num % d;
                    if !(i8::MIN as i64..=i8::MAX as i64).contains(&q) {
                        host.trap(ctx, rip, "idiv8 overflow");
                    }
                    ctx.r[RAX] = (ctx.r[RAX] & !0xffff) | ((q as u8) as u64) | (((r as u8) as u64) << 8);
                }
                2 => {
                    let num = (((ctx.r[RDX] & 0xffff) << 16) | (ctx.r[RAX] & 0xffff)) as u32 as i32 as i64;
                    let q = num / d;
                    let r = num % d;
                    if !(i16::MIN as i64..=i16::MAX as i64).contains(&q) {
                        host.trap(ctx, rip, "idiv16 overflow");
                    }
                    ctx.r[RAX] = (ctx.r[RAX] & !0xffff) | ((q as u16) as u64);
                    ctx.r[RDX] = (ctx.r[RDX] & !0xffff) | ((r as u16) as u64);
                }
                4 => {
                    let num = (((ctx.r[RDX] & 0xffff_ffff) << 32) | (ctx.r[RAX] & 0xffff_ffff)) as i64;
                    if num == i64::MIN && d == -1 {
                        host.trap(ctx, rip, "idiv32 overflow");
                    }
                    let q = num / d;
                    let r = num % d;
                    if !(i32::MIN as i64..=i32::MAX as i64).contains(&q) {
                        host.trap(ctx, rip, "idiv32 overflow");
                    }
                    ctx.r[RAX] = (q as i32 as u32) as u64;
                    ctx.r[RDX] = (r as i32 as u32) as u64;
                }
                _ => {
                    let (q, r) = div_i128_i64(ctx.r[RDX], ctx.r[RAX], d)
                        .unwrap_or_else(|| host.trap(ctx, rip, "idiv64 overflow"));
                    ctx.r[RAX] = q as u64;
                    ctx.r[RDX] = r as u64;
                }
            }
            set_undef_all(&mut ctx.fl);
        }

        M::Bt | M::Bts | M::Btr | M::Btc => {
            let sz = op_size_bytes(insn, 0);
            let bits = sz * 8;
            let mutate = m != M::Bt;
            if insn.op_kind(0) == OpKind::Memory {
                let base_ea = calc_ea(ctx, insn);
                let (ea, bit_idx) = if insn.op_kind(1) == OpKind::Register {
                    let sbit = sext(bits, read_op(ctx, host, insn, 1, sz));
                    let shift = bits.trailing_zeros();
                    let word_off = (sbit >> shift).wrapping_mul(sz as i64) as u64;
                    (base_ea.wrapping_add(word_off), (sbit & ((bits - 1) as i64)) as u32)
                } else {
                    (base_ea, (insn.immediate(1) as u32) & (bits - 1))
                };
                let bmask = 1u64 << bit_idx;
                let apply = |fl: &mut [u8; 6], cur: u64| {
                    fl[CF] = ((cur >> bit_idx) & 1) as u8;
                    fl[OF] = SS_UNDEF;
                    fl[SF] = SS_UNDEF;
                    fl[AF] = SS_UNDEF;
                    fl[PF] = SS_UNDEF;
                    match m {
                        M::Bts => cur | bmask,
                        M::Btr => cur & !bmask,
                        M::Btc => cur ^ bmask,
                        _ => cur,
                    }
                };
                if mutate && insn.has_lock_prefix() {
                    atomic_rmw(ctx, host, rip, ea, sz, apply);
                } else {
                    let cur = host.read_int(ctx, insn.ip(), ea, sz);
                    let next = apply(&mut ctx.fl, cur);
                    if mutate {
                        host.write_int(ctx, insn.ip(), ea, sz, next);
                    }
                }
            } else {
                let bit_idx = (read_op(ctx, host, insn, 1, sz) as u32) & (bits - 1);
                let cur = read_op(ctx, host, insn, 0, sz);
                let bmask = 1u64 << bit_idx;
                ctx.fl[CF] = ((cur >> bit_idx) & 1) as u8;
                ctx.fl[OF] = SS_UNDEF;
                ctx.fl[SF] = SS_UNDEF;
                ctx.fl[AF] = SS_UNDEF;
                ctx.fl[PF] = SS_UNDEF;
                if mutate {
                    let next = match m {
                        M::Bts => cur | bmask,
                        M::Btr => cur & !bmask,
                        M::Btc => cur ^ bmask,
                        _ => cur,
                    };
                    write_op(ctx, host, insn, 0, sz, next);
                }
            }
        }
        M::Bsf | M::Bsr => {
            let sz = op_size_bytes(insn, 0);
            let w = sz * 8;
            let src = read_op(ctx, host, insn, 1, sz);
            ctx.fl = [SS_UNDEF; 6];
            if src == 0 {
                ctx.fl[ZF] = 1;
            } else {
                ctx.fl[ZF] = 0;
                let idx = if m == M::Bsf {
                    src.trailing_zeros() as u64
                } else {
                    (63 - src.leading_zeros()) as u64
                };
                let _ = w;
                write_op(ctx, host, insn, 0, sz, idx);
            }
        }
        M::Tzcnt | M::Lzcnt => {
            let sz = op_size_bytes(insn, 0);
            let w = sz * 8;
            let src = read_op(ctx, host, insn, 1, sz);
            let res = if src == 0 {
                w as u64
            } else if m == M::Tzcnt {
                src.trailing_zeros() as u64
            } else {
                (src.leading_zeros() - (64 - w)) as u64
            };
            write_op(ctx, host, insn, 0, sz, res);
            ctx.fl = [SS_UNDEF; 6];
            ctx.fl[CF] = (src == 0) as u8;
            ctx.fl[ZF] = (res == 0) as u8;
        }
        M::Popcnt => {
            let sz = op_size_bytes(insn, 0);
            let src = read_op(ctx, host, insn, 1, sz);
            let res = src.count_ones() as u64;
            write_op(ctx, host, insn, 0, sz, res);
            ctx.fl = [0, 0, 0, (src == 0) as u8, 0, 0];
        }
        M::Crc32 => {
            let ssz = op_size_bytes(insn, 1);
            let mut crc = (read_op(ctx, host, insn, 0, 4)) as u32;
            let v = read_op(ctx, host, insn, 1, ssz);
            for k in 0..ssz {
                let byte = ((v >> (k * 8)) & 0xff) as u32;
                crc ^= byte;
                for _ in 0..8 {
                    if (crc & 1) != 0 {
                        crc = (crc >> 1) ^ 0x82f6_3b78;
                    } else {
                        crc >>= 1;
                    }
                }
            }
            let dsz = op_size_bytes(insn, 0);
            write_op(ctx, host, insn, 0, dsz, crc as u64);
        }

        M::Cmpxchg => {
            let sz = op_size_bytes(insn, 0);
            let w = sz * 8;
            let acc = ctx.r[RAX] & mask(w);
            let src = read_op(ctx, host, insn, 1, sz);
            let old = if insn.op_kind(0) == OpKind::Memory {
                let ea = calc_ea(ctx, insn);
                host.atomic_cas(ctx, insn.ip(), ea, sz, acc, src)
            } else {
                let cur = read_op(ctx, host, insn, 0, sz);
                if cur == acc {
                    write_op(ctx, host, insn, 0, sz, src);
                }
                cur
            };
            let _ = op_sub(&mut ctx.fl, w, acc, old, 0);
            if old != acc {
                match sz {
                    1 => ctx.r[RAX] = (ctx.r[RAX] & !0xff) | (old & 0xff),
                    2 => ctx.r[RAX] = (ctx.r[RAX] & !0xffff) | (old & 0xffff),
                    4 => ctx.r[RAX] = (old as u32) as u64,
                    _ => ctx.r[RAX] = old,
                }
            }
        }
        M::Cmpxchg8b => {
            let ea = calc_ea(ctx, insn);
            let exp = ((ctx.r[RDX] & 0xffff_ffff) << 32) | (ctx.r[RAX] & 0xffff_ffff);
            let des = ((ctx.r[RCX] & 0xffff_ffff) << 32) | (ctx.r[RBX] & 0xffff_ffff);
            let old = host.atomic_cas(ctx, insn.ip(), ea, 8, exp, des);
            if old == exp {
                ctx.fl[ZF] = 1;
            } else {
                ctx.fl[ZF] = 0;
                ctx.r[RAX] = (old as u32) as u64;
                ctx.r[RDX] = ((old >> 32) as u32) as u64;
            }
        }
        M::Cmpxchg16b => {
            let ea = calc_ea(ctx, insn);
            if (ea & 15) != 0 {
                host.trap(ctx, rip, "misaligned cmpxchg16b");
            }
            let mut expected = [ctx.r[RAX], ctx.r[RDX]];
            let eq = host.atomic_cmpxchg16b(ctx, insn.ip(), ea, &mut expected, [ctx.r[RBX], ctx.r[RCX]]);
            ctx.fl[ZF] = eq as u8;
            if !eq {
                ctx.r[RAX] = expected[0];
                ctx.r[RDX] = expected[1];
            }
        }
        M::Xgetbv => {
            ctx.r[RAX] = 3; // x87 + SSE enabled (matches CPUID OSXSAVE=0/no-AVX)
            ctx.r[RDX] = 0;
        }
        M::Xadd => {
            let sz = op_size_bytes(insn, 0);
            let w = sz * 8;
            let src = read_op(ctx, host, insn, 1, sz);
            let old = if insn.op_kind(0) == OpKind::Memory {
                let ea = calc_ea(ctx, insn);
                host.atomic_xadd(ctx, insn.ip(), ea, sz, src)
            } else {
                let cur = read_op(ctx, host, insn, 0, sz);
                write_op(ctx, host, insn, 0, sz, cur.wrapping_add(src));
                cur
            };
            let _ = op_add(&mut ctx.fl, w, old, src, 0);
            write_op(ctx, host, insn, 1, sz, old);
        }

        _ => {
            if let Some(cc) = setcc_cc(m) {
                let cond = eval_cc(&ctx.fl, cc).unwrap_or_else(|| host.trap(ctx, rip, "undef flag in setcc"));
                write_op(ctx, host, insn, 0, 1, cond as u64);
                return true;
            }
            if let Some(cc) = cmov_cc(m) {
                let cond = eval_cc(&ctx.fl, cc).unwrap_or_else(|| host.trap(ctx, rip, "undef flag in cmovcc"));
                let dst = insn.op_register(0);
                let sz = dst.size() as u32;
                let src = read_op(ctx, host, insn, 1, sz);
                if cond {
                    let _ = write_gpr(ctx, dst, src);
                } else if sz == 4 {
                    // x86-64: 32-bit CMOVcc zero-extends upper 32 bits even when false
                    let cur = read_gpr(ctx, dst).unwrap_or(0);
                    let _ = write_gpr(ctx, dst, cur);
                }
                return true;
            }
            return false;
        }
    }
    true
}
