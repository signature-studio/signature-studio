//! x87 FPU instruction dispatch for `fe-interp`: delegates directly to the C runtime's
//! software 80-bit extended-precision helpers (`fle_x87.c` / `fle_x87ctl.c`) on wasm32
//! so compiled Wasm code and interpreted cold code share the exact same x87 register stack,
//! control word, status word, and tag word.

use iced_x86::{Instruction, Mnemonic, OpKind, Register};

use crate::alu::calc_ea;
use crate::flags::{eval_cc, AF, CF, OF, PF, SF, ZF};
use crate::{FleCtx, Host, RAX};

const ADD: u32 = 0;
const SUB: u32 = 1;
const SUBR: u32 = 2;
const MUL: u32 = 3;
const DIV: u32 = 4;
const DIVR: u32 = 5;

#[cfg(target_arch = "wasm32")]
extern "C" {
    fn fle_x87_fld_m(a: u64, size: u32);
    fn fle_x87_fild(a: u64, size: u32);
    fn fle_x87_fld_st(i: u32);
    fn fle_x87_fld_const(k: u32);
    fn fle_x87_fst_m(a: u64, size: u32, pop: u32);
    fn fle_x87_fst_st(i: u32, pop: u32);
    fn fle_x87_fist(a: u64, size: u32, pop: u32, trunc: u32);
    fn fle_x87_arith_st(op: u32, dst: u32, src: u32, pop: u32);
    fn fle_x87_arith_m(op: u32, a: u64, size: u32);
    fn fle_x87_arith_i(op: u32, a: u64, size: u32);
    fn fle_x87_com_st(i: u32, pops: u32, unordered: u32);
    fn fle_x87_com_m(a: u64, size: u32, pop: u32);
    fn fle_x87_com_i(a: u64, size: u32, pop: u32);
    fn fle_x87_comi(i: u32, pop: u32, unordered: u32) -> u32;
    fn fle_x87_ftst();
    fn fle_x87_fxam();
    fn fle_x87_fxch(i: u32);
    fn fle_x87_fcmov(i: u32, cond: u32);
    fn fle_x87_fchs();
    fn fle_x87_fabs();
    fn fle_x87_fsqrt();
    fn fle_x87_frndint();
    fn fle_x87_fscale();
    fn fle_x87_f2xm1();
    fn fle_x87_fsincos();
    fn fle_x87_store_cw(a: u64);
    fn fle_x87_load_cw(a: u64);
    fn fle_x87_store_sw(a: u64);
    fn fle_x87_sw() -> u16;
    fn fle_x87_clex();
    fn fle_x87_init();
}

#[cfg(not(target_arch = "wasm32"))]
#[allow(unused_variables)]
mod stub {
    pub unsafe fn fle_x87_fld_m(a: u64, size: u32) {}
    pub unsafe fn fle_x87_fild(a: u64, size: u32) {}
    pub unsafe fn fle_x87_fld_st(i: u32) {}
    pub unsafe fn fle_x87_fld_const(k: u32) {}
    pub unsafe fn fle_x87_fst_m(a: u64, size: u32, pop: u32) {}
    pub unsafe fn fle_x87_fst_st(i: u32, pop: u32) {}
    pub unsafe fn fle_x87_fist(a: u64, size: u32, pop: u32, trunc: u32) {}
    pub unsafe fn fle_x87_arith_st(op: u32, dst: u32, src: u32, pop: u32) {}
    pub unsafe fn fle_x87_arith_m(op: u32, a: u64, size: u32) {}
    pub unsafe fn fle_x87_arith_i(op: u32, a: u64, size: u32) {}
    pub unsafe fn fle_x87_com_st(i: u32, pops: u32, unordered: u32) {}
    pub unsafe fn fle_x87_com_m(a: u64, size: u32, pop: u32) {}
    pub unsafe fn fle_x87_com_i(a: u64, size: u32, pop: u32) {}
    pub unsafe fn fle_x87_comi(i: u32, pop: u32, unordered: u32) -> u32 {
        0
    }
    pub unsafe fn fle_x87_ftst() {}
    pub unsafe fn fle_x87_fxam() {}
    pub unsafe fn fle_x87_fxch(i: u32) {}
    pub unsafe fn fle_x87_fcmov(i: u32, cond: u32) {}
    pub unsafe fn fle_x87_fchs() {}
    pub unsafe fn fle_x87_fabs() {}
    pub unsafe fn fle_x87_fsqrt() {}
    pub unsafe fn fle_x87_frndint() {}
    pub unsafe fn fle_x87_fscale() {}
    pub unsafe fn fle_x87_f2xm1() {}
    pub unsafe fn fle_x87_fsincos() {}
    pub unsafe fn fle_x87_store_cw(a: u64) {}
    pub unsafe fn fle_x87_load_cw(a: u64) {}
    pub unsafe fn fle_x87_store_sw(a: u64) {}
    pub unsafe fn fle_x87_sw() -> u16 {
        0
    }
    pub unsafe fn fle_x87_clex() {}
    pub unsafe fn fle_x87_init() {}
}
#[cfg(not(target_arch = "wasm32"))]
use stub::*;

fn st_idx(insn: &Instruction, op: u32) -> u32 {
    let r = insn.op_register(op);
    if r.is_st() {
        r as u32 - Register::ST0 as u32
    } else {
        0
    }
}

fn sti_op(insn: &Instruction) -> u32 {
    match insn.op_count() {
        0 => 1,
        1 => st_idx(insn, 0),
        _ => st_idx(insn, 1),
    }
}

fn exec_arith(ctx: &mut FleCtx, insn: &Instruction, op: u32, pop: bool, int_mem: bool) {
    unsafe {
        if insn.op_count() > 0 && insn.op_kind(0) == OpKind::Memory {
            let ea = calc_ea(ctx, insn);
            let sz = insn.memory_size().size() as u32;
            if int_mem {
                fle_x87_arith_i(op, ea, sz);
            } else {
                fle_x87_arith_m(op, ea, sz);
            }
        } else if insn.op_count() == 0 {
            fle_x87_arith_st(op, 1, 0, pop as u32);
        } else {
            fle_x87_arith_st(op, st_idx(insn, 0), st_idx(insn, 1), pop as u32);
        }
    }
}

pub fn exec_x87<H: Host>(ctx: &mut FleCtx, _host: &mut H, insn: &Instruction) -> bool {
    use Mnemonic as M;
    let m = insn.mnemonic();
    unsafe {
        match m {
            M::Wait | M::Fnop => {}
            M::Fnclex => fle_x87_clex(),
            M::Fninit => fle_x87_init(),
            M::Fldcw => fle_x87_load_cw(calc_ea(ctx, insn)),
            M::Fnstcw => fle_x87_store_cw(calc_ea(ctx, insn)),
            M::Fnstsw => {
                if insn.op_kind(0) == OpKind::Register {
                    let sw = fle_x87_sw() as u64;
                    ctx.r[RAX] = (ctx.r[RAX] & !0xffff) | (sw & 0xffff);
                } else {
                    fle_x87_store_sw(calc_ea(ctx, insn));
                }
            }
            M::Fld => {
                if insn.op_kind(0) == OpKind::Memory {
                    fle_x87_fld_m(calc_ea(ctx, insn), insn.memory_size().size() as u32);
                } else {
                    fle_x87_fld_st(st_idx(insn, 0));
                }
            }
            M::Fild => fle_x87_fild(calc_ea(ctx, insn), insn.memory_size().size() as u32),
            M::Fst | M::Fstp => {
                let pop = (m == M::Fstp) as u32;
                if insn.op_kind(0) == OpKind::Memory {
                    fle_x87_fst_m(calc_ea(ctx, insn), insn.memory_size().size() as u32, pop);
                } else {
                    fle_x87_fst_st(st_idx(insn, 0), pop);
                }
            }
            M::Fist | M::Fistp | M::Fisttp => {
                let pop = (m != M::Fist) as u32;
                let trunc = (m == M::Fisttp) as u32;
                fle_x87_fist(calc_ea(ctx, insn), insn.memory_size().size() as u32, pop, trunc);
            }
            M::Fadd | M::Faddp | M::Fiadd => exec_arith(ctx, insn, ADD, m == M::Faddp, m == M::Fiadd),
            M::Fsub | M::Fsubp | M::Fisub => exec_arith(ctx, insn, SUB, m == M::Fsubp, m == M::Fisub),
            M::Fsubr | M::Fsubrp | M::Fisubr => exec_arith(ctx, insn, SUBR, m == M::Fsubrp, m == M::Fisubr),
            M::Fmul | M::Fmulp | M::Fimul => exec_arith(ctx, insn, MUL, m == M::Fmulp, m == M::Fimul),
            M::Fdiv | M::Fdivp | M::Fidiv => exec_arith(ctx, insn, DIV, m == M::Fdivp, m == M::Fidiv),
            M::Fdivr | M::Fdivrp | M::Fidivr => exec_arith(ctx, insn, DIVR, m == M::Fdivrp, m == M::Fidivr),
            M::Fcom | M::Fcomp | M::Fcompp | M::Fucom | M::Fucomp | M::Fucompp => {
                let unordered = matches!(m, M::Fucom | M::Fucomp | M::Fucompp) as u32;
                let pops = match m {
                    M::Fcompp | M::Fucompp => 2,
                    M::Fcomp | M::Fucomp => 1,
                    _ => 0,
                };
                if insn.op_count() > 0 && insn.op_kind(0) == OpKind::Memory {
                    fle_x87_com_m(calc_ea(ctx, insn), insn.memory_size().size() as u32, pops);
                } else {
                    fle_x87_com_st(sti_op(insn), pops, unordered);
                }
            }
            M::Ficom | M::Ficomp => {
                fle_x87_com_i(
                    calc_ea(ctx, insn),
                    insn.memory_size().size() as u32,
                    (m == M::Ficomp) as u32,
                );
            }
            M::Fcomi | M::Fcomip | M::Fucomi | M::Fucomip => {
                let pop = matches!(m, M::Fcomip | M::Fucomip) as u32;
                let unordered = matches!(m, M::Fucomi | M::Fucomip) as u32;
                let bits = fle_x87_comi(sti_op(insn), pop, unordered);
                ctx.fl[CF] = (bits & 1) as u8;
                ctx.fl[PF] = ((bits >> 1) & 1) as u8;
                ctx.fl[ZF] = ((bits >> 2) & 1) as u8;
                ctx.fl[OF] = 0;
                ctx.fl[SF] = 0;
                ctx.fl[AF] = 0;
            }
            M::Ftst => fle_x87_ftst(),
            M::Fxam => fle_x87_fxam(),
            M::Fxch => fle_x87_fxch(sti_op(insn)),
            M::Fcmovb | M::Fcmove | M::Fcmovbe | M::Fcmovu | M::Fcmovnb | M::Fcmovne | M::Fcmovnbe | M::Fcmovnu => {
                let cc = match m {
                    M::Fcmovb => 2,
                    M::Fcmovnb => 3,
                    M::Fcmove => 4,
                    M::Fcmovne => 5,
                    M::Fcmovbe => 6,
                    M::Fcmovnbe => 7,
                    M::Fcmovu => 10,
                    _ => 11,
                };
                let cond = eval_cc(&ctx.fl, cc).unwrap_or(false) as u32;
                fle_x87_fcmov(sti_op(insn), cond);
            }
            M::Fchs => fle_x87_fchs(),
            M::Fabs => fle_x87_fabs(),
            M::Fsqrt => fle_x87_fsqrt(),
            M::Frndint => fle_x87_frndint(),
            M::Fscale => fle_x87_fscale(),
            M::F2xm1 => fle_x87_f2xm1(),
            M::Fsincos => fle_x87_fsincos(),
            M::Fld1 | M::Fldl2t | M::Fldl2e | M::Fldpi | M::Fldlg2 | M::Fldln2 | M::Fldz => {
                let k = match m {
                    M::Fld1 => 0,
                    M::Fldl2t => 1,
                    M::Fldl2e => 2,
                    M::Fldpi => 3,
                    M::Fldlg2 => 4,
                    M::Fldln2 => 5,
                    _ => 6,
                };
                fle_x87_fld_const(k);
            }
            _ => return false,
        }
    }
    true
}
