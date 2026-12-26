mod alu;
mod flags;
mod sse;
mod x87;

#[cfg(test)]
mod tests;

use core::cell::UnsafeCell;
use core::mem::{offset_of, size_of};
use core::sync::atomic::{AtomicU16, AtomicU32, AtomicU64, AtomicU8, Ordering};
use iced_x86::{Decoder, DecoderOptions, Mnemonic, OpKind, Register};

use crate::alu::{jcc_cc, read_gpr, read_mem, read_op};
use crate::flags::{eval_cc, rd_flag, SS_UNDEF, ZF};

pub const RAX: usize = 0;
pub const RCX: usize = 1;
pub const RDX: usize = 2;
pub const RBX: usize = 3;
pub const RSP: usize = 4;
pub const RBP: usize = 5;
pub const RSI: usize = 6;
pub const RDI: usize = 7;

/// Exact 1280-byte `ss_ctx` layout shared with `lift/runtime/ss_lowregs.h` and `ss-wasmgen`.
#[repr(C, align(64))]
#[derive(Clone, Copy)]
pub struct FleCtx {
    pub r: [u64; 16],           // +0x000 (128 B)
    _pad0: [u8; 0x80],          // +0x080 (128 B)
    pub fl: [u8; 6],            // +0x100 (6 B): [cf, pf, af, zf, sf, of]
    _pad1: [u8; 0xfa],          // +0x106 (250 B)
    pub x: [[u64; 2]; 16],      // +0x200 (256 B)
    pub hyb_buf: [[u64; 2]; 4], // +0x300 (64 B)
    pub mxcsr: u32,             // +0x340 (4 B)
    _pad2: u32,                 // +0x344 (4 B)
    pub progress_count: u64,    // +0x348 (8 B)
    pub progress_limit: u64,    // +0x350 (8 B)
    pub landing_top: u32,       // +0x358 (4 B)
    _pad3: u32,                 // +0x35c (4 B)
    pub teb_cur: u32,           // +0x360 (4 B)
    pub tls_cur: u32,           // +0x364 (4 B)
    pub cur_tid: u32,           // +0x368 (4 B)
    _pad4: [u8; 0x94],          // +0x36c (148 B)
    pub yh: [[u64; 2]; 16],     // +0x400 (256 B): bits 255:128 of YMM0..15
}

impl Default for FleCtx {
    fn default() -> Self {
        Self {
            r: [0; 16],
            _pad0: [0; 0x80],
            fl: [SS_UNDEF; 6],
            _pad1: [0; 0xfa],
            x: [[0; 2]; 16],
            hyb_buf: [[0; 2]; 4],
            mxcsr: 0x1F80,
            _pad2: 0,
            progress_count: 0,
            progress_limit: u64::MAX,
            landing_top: 0,
            _pad3: 0,
            teb_cur: 0,
            tls_cur: 0,
            cur_tid: 0,
            _pad4: [0; 0x94],
            yh: [[0; 2]; 16],
        }
    }
}

const _: () = {
    assert!(size_of::<FleCtx>() == 0x500);
    assert!(offset_of!(FleCtx, yh) == 0x400);
    assert!(offset_of!(FleCtx, r) == 0x000);
    assert!(offset_of!(FleCtx, fl) == 0x100);
    assert!(offset_of!(FleCtx, x) == 0x200);
    assert!(offset_of!(FleCtx, hyb_buf) == 0x300);
    assert!(offset_of!(FleCtx, mxcsr) == 0x340);
    assert!(offset_of!(FleCtx, progress_count) == 0x348);
    assert!(offset_of!(FleCtx, progress_limit) == 0x350);
    assert!(offset_of!(FleCtx, landing_top) == 0x358);
    assert!(offset_of!(FleCtx, teb_cur) == 0x360);
    assert!(offset_of!(FleCtx, tls_cur) == 0x364);
    assert!(offset_of!(FleCtx, cur_tid) == 0x368);
};

/// Environment abstraction: identity-mapped linear memory + C runtime callbacks on wasm32,
/// mockable memory + callbacks in native unit tests.
///
/// The memory methods take `ctx` and the RIP of the instruction making the access. Both are only read when the
/// access traps: `rip` is the position reported, and `ctx` supplies RSP for the return address candidates.
pub trait Host {
    /// `xfer` は直前の転送命令（ret・jmp）。範囲外の `va` への転送なら、その転送元を trap メッセージに載せる。
    fn read_code(&self, ctx: &FleCtx, va: u64, xfer: Option<Xfer>, dst: &mut [u8; 15]) -> usize;
    fn read_int(&self, ctx: &FleCtx, rip: u64, va: u64, size: u32) -> u64;
    fn write_int(&mut self, ctx: &FleCtx, rip: u64, va: u64, size: u32, val: u64);
    fn atomic_cas(&mut self, ctx: &FleCtx, rip: u64, va: u64, size: u32, expected: u64, desired: u64) -> u64;
    fn atomic_xchg(&mut self, ctx: &FleCtx, rip: u64, va: u64, size: u32, val: u64) -> u64;
    fn atomic_xadd(&mut self, ctx: &FleCtx, rip: u64, va: u64, size: u32, val: u64) -> u64;
    /// `expected` and `desired` are `[low, high]` halves of the 16-byte operand: RAX:RDX and RBX:RCX.
    /// On failure `expected` receives the value found in memory.
    fn atomic_cmpxchg16b(
        &mut self,
        ctx: &FleCtx,
        rip: u64,
        va: u64,
        expected: &mut [u64; 2],
        desired: [u64; 2],
    ) -> bool;
    fn fence(&mut self);
    fn dispatch(&mut self, ctx: &mut FleCtx, va: u64);
    fn gs_ld8(&mut self, ctx: &mut FleCtx, off: u64) -> u64;
    fn cpuid(&mut self, ctx: &mut FleCtx);
    fn trap(&self, ctx: &FleCtx, rip: u64, msg: &str) -> !;
}

/// 次の fetch 先 `to` を書き換えた転送命令（ret・jmp）の RIP と種別。
#[derive(Clone, Copy)]
pub struct Xfer {
    pub to: u64,
    pub from: u64,
    pub kind: &'static str,
}

/// Core x86-64 interpreter loop.
///
/// Matches `ss-wasmgen` / `ss_dispatch` `R[4]` (RSP) convention:
/// - On entry, `ctx.r[RSP]` points at the 8-byte return address slot pushed by the caller.
/// - On normal `ret`, `ctx.r[RSP]` is left pointing at the return address slot (caller adds `+ 8`).
/// - On `ret imm16`, `ctx.r[RSP]` is incremented by `imm16` (caller adds `+ 8`).
/// - On `call target`, the interpreter pushes `next_rip`, invokes `host.dispatch(ctx, target)`,
///   and adds `8` to `ctx.r[RSP]` upon return.
/// - Unbalanced-RSP continuations (`push cont; ret`, `pop r; sub rsp, N; jmp r`, `pop r; sub rsp, N; push r; ret`,
///   shared epilogues, dynamic `alloca`/`and rsp, -32`) are handled seamlessly.
pub fn exec<H: Host>(ctx: &mut FleCtx, entry_va: u64, host: &mut H) -> i32 {
    let mut steps = 0u64;
    exec_counted(ctx, entry_va, host, &mut steps)
}

fn exec_counted<H: Host>(ctx: &mut FleCtx, entry_va: u64, host: &mut H, steps: &mut u64) -> i32 {
    let entry_sp = ctx.r[RSP];
    let entry_ret = host.read_int(ctx, entry_va, entry_sp, 8);
    let mut rip = entry_va;
    let mut df = false;
    let mut tsc = 0u64;
    let mut mm = [0u64; 8];
    let mut buf = [0u8; 15];
    let mut xfer: Option<Xfer> = None;

    loop {
        *steps = steps.wrapping_add(1);
        let n = host.read_code(ctx, rip, xfer, &mut buf);
        let mut dec = Decoder::with_ip(64, &buf[..n], rip, DecoderOptions::NONE);
        let insn = dec.decode();
        if insn.is_invalid() {
            host.trap(ctx, rip, "invalid instruction");
        }
        let next_rip = rip.wrapping_add(insn.len() as u64);
        let m = insn.mnemonic();

        match m {
            Mnemonic::Ret => {
                let imm = if insn.op_count() == 1 && insn.op_kind(0) == OpKind::Immediate16 {
                    insn.immediate16() as u64
                } else {
                    0
                };
                let sp = ctx.r[RSP];
                let ra = host.read_int(ctx, rip, sp, 8);
                if sp < entry_sp && ra != entry_ret {
                    ctx.r[RSP] = sp.wrapping_add(8).wrapping_add(imm);
                    if (ra >> 32) != 0 {
                        host.dispatch(ctx, ra);
                        return 0;
                    }
                    xfer = Some(Xfer {
                        to: ra,
                        from: rip,
                        kind: "ret",
                    });
                    rip = ra;
                    continue;
                }
                ctx.r[RSP] = sp.wrapping_add(imm);
                return 0;
            }
            Mnemonic::Call => {
                let target = match insn.op_kind(0) {
                    OpKind::NearBranch64 | OpKind::NearBranch32 | OpKind::NearBranch16 => insn.near_branch_target(),
                    OpKind::Register => {
                        read_gpr(ctx, insn.op_register(0)).unwrap_or_else(|| host.trap(ctx, rip, "bad call reg"))
                    }
                    OpKind::Memory => read_mem(ctx, host, &insn, 8),
                    _ => host.trap(ctx, rip, "bad call operand"),
                };
                ctx.r[RSP] = ctx.r[RSP].wrapping_sub(8);
                host.write_int(ctx, rip, ctx.r[RSP], 8, next_rip);
                if target == next_rip {
                    rip = next_rip;
                } else {
                    host.dispatch(ctx, target);
                    ctx.r[RSP] = ctx.r[RSP].wrapping_add(8);
                    rip = next_rip;
                }
            }
            Mnemonic::Jmp => {
                if matches!(
                    insn.op_kind(0),
                    OpKind::NearBranch64 | OpKind::NearBranch32 | OpKind::NearBranch16
                ) {
                    let to = insn.near_branch_target();
                    xfer = Some(Xfer {
                        to,
                        from: rip,
                        kind: "jmp",
                    });
                    rip = to;
                } else {
                    let target = read_op(ctx, host, &insn, 0, 8);
                    if target == entry_ret {
                        ctx.r[RSP] = ctx.r[RSP].wrapping_sub(8);
                        return 0;
                    }
                    if (target >> 32) != 0 || (ctx.landing_top != 0 && ctx.r[RSP] > entry_sp) {
                        host.dispatch(ctx, target);
                        return 0;
                    }
                    if (insn.op_kind(0) == OpKind::Memory && insn.memory_index() != Register::None)
                        || (insn.op_kind(0) == OpKind::Register && ctx.r[RSP] < entry_sp)
                    {
                        xfer = Some(Xfer {
                            to: target,
                            from: rip,
                            kind: "jmp",
                        });
                        rip = target;
                    } else {
                        host.dispatch(ctx, target);
                        return 0;
                    }
                }
            }
            Mnemonic::Loop | Mnemonic::Loope | Mnemonic::Loopne => {
                ctx.r[RCX] = ctx.r[RCX].wrapping_sub(1);
                let take = ctx.r[RCX] != 0
                    && match m {
                        Mnemonic::Loop => true,
                        Mnemonic::Loope => rd_flag(&ctx.fl, ZF).unwrap_or_else(|| host.trap(ctx, rip, "undef ZF")) != 0,
                        Mnemonic::Loopne => {
                            rd_flag(&ctx.fl, ZF).unwrap_or_else(|| host.trap(ctx, rip, "undef ZF")) == 0
                        }
                        _ => unreachable!(),
                    };
                rip = if take { insn.near_branch_target() } else { next_rip };
            }
            Mnemonic::Jrcxz | Mnemonic::Jecxz => {
                let zero = if m == Mnemonic::Jecxz {
                    (ctx.r[RCX] as u32) == 0
                } else {
                    ctx.r[RCX] == 0
                };
                rip = if zero { insn.near_branch_target() } else { next_rip };
            }
            _ => {
                if let Some(cc) = jcc_cc(m) {
                    let cond = eval_cc(&ctx.fl, cc).unwrap_or_else(|| host.trap(ctx, rip, "undef flag in jcc"));
                    rip = if cond { insn.near_branch_target() } else { next_rip };
                } else if alu::exec_alu(ctx, host, &insn, rip, &mut df, &mut tsc)
                    || sse::exec_sse(ctx, &mut mm, host, &insn)
                    || x87::exec_x87(ctx, host, &insn)
                {
                    rip = next_rip;
                } else {
                    host.trap(ctx, rip, "unimplemented instruction");
                }
            }
        }
    }
}

/// 命令 fetch の範囲検査。範囲外なら、`xfer` が `va` への転送命令のときだけ転送元を載せて trap する。
#[inline]
fn check_fetch<H: Host + ?Sized>(host: &H, ctx: &FleCtx, va: u64, xfer: Option<Xfer>) {
    if va >= 0x1_0000 && (va >> 32) == 0 {
        return;
    }
    use core::fmt::Write;
    let mut msg = TrapMsg { buf: [0; 96], len: 0 };
    let text = match xfer {
        Some(x) if x.to == va => {
            let _ = write!(
                msg,
                "guest address out of 32-bit range (transfer: {} at {:#x})",
                x.kind, x.from
            );
            msg.as_str()
        }
        _ => "guest address out of 32-bit range",
    };
    host.trap(ctx, va, text)
}

/// trap メッセージの固定長バッファ。wasm 側は alloc を持たないため、ヒープを使わずに整形する。
struct TrapMsg {
    buf: [u8; 96],
    len: usize,
}

impl TrapMsg {
    fn as_str(&self) -> &str {
        core::str::from_utf8(&self.buf[..self.len]).unwrap_or("")
    }
}

impl core::fmt::Write for TrapMsg {
    fn write_str(&mut self, s: &str) -> core::fmt::Result {
        let end = self.len + s.len();
        self.buf
            .get_mut(self.len..end)
            .ok_or(core::fmt::Error)?
            .copy_from_slice(s.as_bytes());
        self.len = end;
        Ok(())
    }
}

// ---- Wasm32 lock-free static BSS bump allocator (one-time iced-x86 table init; zero memory.grow / zero C malloc clash) ----

#[cfg(target_arch = "wasm32")]
mod wasm_alloc {
    use core::alloc::{GlobalAlloc, Layout};
    use core::cell::UnsafeCell;
    use core::sync::atomic::{AtomicUsize, Ordering};

    const ARENA_SIZE: usize = 512 * 1024;

    #[repr(align(16))]
    struct Arena(UnsafeCell<[u8; ARENA_SIZE]>);
    unsafe impl Sync for Arena {}

    static ARENA: Arena = Arena(UnsafeCell::new([0; ARENA_SIZE]));
    static NEXT: AtomicUsize = AtomicUsize::new(0);

    struct BumpAlloc;

    unsafe impl GlobalAlloc for BumpAlloc {
        unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
            let align = layout.align().max(1);
            let size = layout.size();
            let mut cur = NEXT.load(Ordering::Relaxed);
            loop {
                let aligned = (cur + align - 1) & !(align - 1);
                let end = match aligned.checked_add(size) {
                    Some(e) if e <= ARENA_SIZE => e,
                    _ => return core::ptr::null_mut(),
                };
                match NEXT.compare_exchange_weak(cur, end, Ordering::AcqRel, Ordering::Relaxed) {
                    Ok(_) => return (ARENA.0.get() as *mut u8).add(aligned),
                    Err(v) => cur = v,
                }
            }
        }

        unsafe fn dealloc(&self, _ptr: *mut u8, _layout: Layout) {}
    }

    #[global_allocator]
    static ALLOC: BumpAlloc = BumpAlloc;
}

// ---- Linear-memory Wasm32 runtime host & C ABI export ----

static RMW_LOCK: AtomicU32 = AtomicU32::new(0);

#[inline]
fn rmw_lock() {
    while RMW_LOCK.swap(1, Ordering::Acquire) != 0 {
        while RMW_LOCK.load(Ordering::Relaxed) != 0 {
            core::hint::spin_loop();
        }
    }
}

#[inline]
fn rmw_unlock() {
    RMW_LOCK.store(0, Ordering::Release);
}

#[cfg(target_arch = "wasm32")]
extern "C" {
    fn ss_hyb_dispatch(va: u64);
    fn ss_hyb_gs_ld8(off: u64) -> u64;
    fn ss_cpuid();
    fn ss_interp_trap(rip: u64, msg: *const u8, len: u32, rsp: u64) -> !;
}

struct LinearHost {
    ctx_ptr: *mut FleCtx,
}

impl LinearHost {
    #[inline]
    fn check_addr(&self, ctx: &FleCtx, rip: u64, va: u64) -> usize {
        if va < 0x1_0000 || (va >> 32) != 0 {
            self.trap(ctx, rip, "guest address out of 32-bit range");
        }
        va as usize
    }

    #[inline]
    unsafe fn sync_out(&self, ctx: &FleCtx) {
        (*self.ctx_ptr).r = ctx.r;
        (*self.ctx_ptr).fl = ctx.fl;
        (*self.ctx_ptr).x = ctx.x;
        (*self.ctx_ptr).yh = ctx.yh;
        (*self.ctx_ptr).mxcsr = ctx.mxcsr;
    }

    #[cfg(target_arch = "wasm32")]
    #[inline]
    unsafe fn sync_in(&self, ctx: &mut FleCtx) {
        ctx.r = (*self.ctx_ptr).r;
        ctx.fl = (*self.ctx_ptr).fl;
        ctx.x = (*self.ctx_ptr).x;
        ctx.yh = (*self.ctx_ptr).yh;
        ctx.mxcsr = (*self.ctx_ptr).mxcsr;
        ctx.landing_top = (*self.ctx_ptr).landing_top;
    }
}

impl Host for LinearHost {
    #[inline]
    fn read_code(&self, ctx: &FleCtx, va: u64, xfer: Option<Xfer>, dst: &mut [u8; 15]) -> usize {
        check_fetch(self, ctx, va, xfer);
        let p = va as usize as *const u8;
        unsafe { core::ptr::copy_nonoverlapping(p, dst.as_mut_ptr(), 15) };
        15
    }

    #[inline]
    fn read_int(&self, ctx: &FleCtx, rip: u64, va: u64, size: u32) -> u64 {
        let p = self.check_addr(ctx, rip, va);
        unsafe {
            match size {
                1 => core::ptr::read_unaligned(p as *const u8) as u64,
                2 => core::ptr::read_unaligned(p as *const u16) as u64,
                4 => core::ptr::read_unaligned(p as *const u32) as u64,
                _ => core::ptr::read_unaligned(p as *const u64),
            }
        }
    }

    #[inline]
    fn write_int(&mut self, ctx: &FleCtx, rip: u64, va: u64, size: u32, val: u64) {
        let p = self.check_addr(ctx, rip, va);
        unsafe {
            match size {
                1 => core::ptr::write_unaligned(p as *mut u8, val as u8),
                2 => core::ptr::write_unaligned(p as *mut u16, val as u16),
                4 => core::ptr::write_unaligned(p as *mut u32, val as u32),
                _ => core::ptr::write_unaligned(p as *mut u64, val),
            }
        }
    }

    fn atomic_cas(&mut self, ctx: &FleCtx, rip: u64, va: u64, size: u32, expected: u64, desired: u64) -> u64 {
        let p = self.check_addr(ctx, rip, va);
        if (p & ((size as usize) - 1)) == 0 {
            unsafe {
                match size {
                    1 => match (*(p as *const AtomicU8)).compare_exchange(
                        expected as u8,
                        desired as u8,
                        Ordering::SeqCst,
                        Ordering::SeqCst,
                    ) {
                        Ok(v) | Err(v) => v as u64,
                    },
                    2 => match (*(p as *const AtomicU16)).compare_exchange(
                        expected as u16,
                        desired as u16,
                        Ordering::SeqCst,
                        Ordering::SeqCst,
                    ) {
                        Ok(v) | Err(v) => v as u64,
                    },
                    4 => match (*(p as *const AtomicU32)).compare_exchange(
                        expected as u32,
                        desired as u32,
                        Ordering::SeqCst,
                        Ordering::SeqCst,
                    ) {
                        Ok(v) | Err(v) => v as u64,
                    },
                    _ => match (*(p as *const AtomicU64)).compare_exchange(
                        expected,
                        desired,
                        Ordering::SeqCst,
                        Ordering::SeqCst,
                    ) {
                        Ok(v) | Err(v) => v,
                    },
                }
            }
        } else {
            rmw_lock();
            let old = self.read_int(ctx, rip, va, size);
            let m = flags::mask(size * 8);
            if old == (expected & m) {
                self.write_int(ctx, rip, va, size, desired);
            }
            rmw_unlock();
            old
        }
    }

    fn atomic_xchg(&mut self, ctx: &FleCtx, rip: u64, va: u64, size: u32, val: u64) -> u64 {
        let p = self.check_addr(ctx, rip, va);
        if (p & ((size as usize) - 1)) == 0 {
            unsafe {
                match size {
                    1 => (*(p as *const AtomicU8)).swap(val as u8, Ordering::SeqCst) as u64,
                    2 => (*(p as *const AtomicU16)).swap(val as u16, Ordering::SeqCst) as u64,
                    4 => (*(p as *const AtomicU32)).swap(val as u32, Ordering::SeqCst) as u64,
                    _ => (*(p as *const AtomicU64)).swap(val, Ordering::SeqCst),
                }
            }
        } else {
            rmw_lock();
            let old = self.read_int(ctx, rip, va, size);
            self.write_int(ctx, rip, va, size, val);
            rmw_unlock();
            old
        }
    }

    fn atomic_xadd(&mut self, ctx: &FleCtx, rip: u64, va: u64, size: u32, val: u64) -> u64 {
        let p = self.check_addr(ctx, rip, va);
        if (p & ((size as usize) - 1)) == 0 {
            unsafe {
                match size {
                    1 => (*(p as *const AtomicU8)).fetch_add(val as u8, Ordering::SeqCst) as u64,
                    2 => (*(p as *const AtomicU16)).fetch_add(val as u16, Ordering::SeqCst) as u64,
                    4 => (*(p as *const AtomicU32)).fetch_add(val as u32, Ordering::SeqCst) as u64,
                    _ => (*(p as *const AtomicU64)).fetch_add(val, Ordering::SeqCst),
                }
            }
        } else {
            rmw_lock();
            let old = self.read_int(ctx, rip, va, size);
            self.write_int(ctx, rip, va, size, old.wrapping_add(val));
            rmw_unlock();
            old
        }
    }

    fn atomic_cmpxchg16b(
        &mut self,
        ctx: &FleCtx,
        rip: u64,
        va: u64,
        expected: &mut [u64; 2],
        desired: [u64; 2],
    ) -> bool {
        let _ = self.check_addr(ctx, rip, va);
        let _ = self.check_addr(ctx, rip, va.wrapping_add(8));
        rmw_lock();
        let lo = self.read_int(ctx, rip, va, 8);
        let hi = self.read_int(ctx, rip, va.wrapping_add(8), 8);
        let eq = lo == expected[0] && hi == expected[1];
        if eq {
            self.write_int(ctx, rip, va, 8, desired[0]);
            self.write_int(ctx, rip, va.wrapping_add(8), 8, desired[1]);
        }
        rmw_unlock();
        if !eq {
            *expected = [lo, hi];
        }
        eq
    }

    #[inline]
    fn fence(&mut self) {
        core::sync::atomic::fence(Ordering::SeqCst);
    }

    fn dispatch(&mut self, ctx: &mut FleCtx, va: u64) {
        #[cfg(target_arch = "wasm32")]
        unsafe {
            self.sync_out(ctx);
            ss_hyb_dispatch(va);
            self.sync_in(ctx);
        }
        #[cfg(not(target_arch = "wasm32"))]
        {
            self.trap(ctx, va, "ss_hyb_dispatch unavailable on native");
        }
    }

    fn gs_ld8(&mut self, ctx: &mut FleCtx, off: u64) -> u64 {
        #[cfg(target_arch = "wasm32")]
        unsafe {
            self.sync_out(ctx);
            let v = ss_hyb_gs_ld8(off);
            self.sync_in(ctx);
            v
        }
        #[cfg(not(target_arch = "wasm32"))]
        {
            self.trap(ctx, off, "ss_hyb_gs_ld8 unavailable on native")
        }
    }

    fn cpuid(&mut self, ctx: &mut FleCtx) {
        #[cfg(target_arch = "wasm32")]
        unsafe {
            self.sync_out(ctx);
            ss_cpuid();
            self.sync_in(ctx);
        }
        #[cfg(not(target_arch = "wasm32"))]
        {
            self.trap(ctx, 0, "ss_cpuid unavailable on native");
        }
    }

    fn trap(&self, ctx: &FleCtx, rip: u64, msg: &str) -> ! {
        #[cfg(target_arch = "wasm32")]
        unsafe {
            ss_interp_trap(rip, msg.as_ptr(), msg.len() as u32, ctx.r[RSP])
        }
        #[cfg(not(target_arch = "wasm32"))]
        {
            let _ = ctx;
            panic!("ss-interp trap at {rip:#x}: {msg}")
        }
    }
}

const TOP_SLOTS: usize = 16;

struct TopSlot {
    va: AtomicU64,
    calls: AtomicU64,
    insns: AtomicU64,
}

impl TopSlot {
    const fn new() -> Self {
        Self {
            va: AtomicU64::new(0),
            calls: AtomicU64::new(0),
            insns: AtomicU64::new(0),
        }
    }
}

static INTERP_CALLS: AtomicU64 = AtomicU64::new(0);
static INTERP_INSNS: AtomicU64 = AtomicU64::new(0);
static INTERP_TOP: [TopSlot; TOP_SLOTS] = [const { TopSlot::new() }; TOP_SLOTS];

#[repr(C, align(8))]
struct SnapshotBuf(UnsafeCell<[u64; 3 + TOP_SLOTS * 3]>);
unsafe impl Sync for SnapshotBuf {}

static INTERP_SNAPSHOT: SnapshotBuf = SnapshotBuf(UnsafeCell::new([0; 3 + TOP_SLOTS * 3]));

#[inline]
fn record_interp_entry(entry_va: u64, delta_insns: u64) {
    INTERP_INSNS.fetch_add(delta_insns, Ordering::Relaxed);
    let idx = (((entry_va >> 4).wrapping_mul(0x9E37_79B9_7F4A_7C15)) >> 60) as usize;
    let slot = &INTERP_TOP[idx];
    let cur = slot.va.load(Ordering::Relaxed);
    if cur == entry_va {
        slot.calls.fetch_add(1, Ordering::Relaxed);
        slot.insns.fetch_add(delta_insns, Ordering::Relaxed);
    } else if cur == 0 || slot.insns.load(Ordering::Relaxed) < delta_insns {
        slot.va.store(entry_va, Ordering::Relaxed);
        slot.calls.store(1, Ordering::Relaxed);
        slot.insns.store(delta_insns, Ordering::Relaxed);
    }
}

fn collect_top_sorted() -> ([(u64, u64, u64); TOP_SLOTS], usize) {
    let mut rows = [(0u64, 0u64, 0u64); TOP_SLOTS];
    let mut n = 0usize;
    for slot in &INTERP_TOP {
        let va = slot.va.load(Ordering::Relaxed);
        if va != 0 {
            let calls = slot.calls.load(Ordering::Relaxed);
            let insns = slot.insns.load(Ordering::Relaxed);
            rows[n] = (va, calls, insns);
            n += 1;
        }
    }
    rows[..n].sort_unstable_by(|a, b| b.2.cmp(&a.2).then_with(|| b.1.cmp(&a.1)));
    (rows, n)
}

#[no_mangle]
pub extern "C" fn ss_interp_calls() -> u64 {
    INTERP_CALLS.load(Ordering::Relaxed)
}

#[no_mangle]
pub extern "C" fn ss_interp_insns() -> u64 {
    INTERP_INSNS.load(Ordering::Relaxed)
}

/// Writes up to `max_entries` non-zero `[va, calls, insns]` triples sorted descending by `insns` into `buf`.
///
/// # Safety
/// `buf` must point to at least `max_entries * 3` writable `u64` elements when `max_entries > 0`.
#[no_mangle]
pub unsafe extern "C" fn ss_interp_top(buf: *mut u64, max_entries: u32) -> u32 {
    if buf.is_null() || max_entries == 0 {
        return 0;
    }
    let (rows, n) = collect_top_sorted();
    let count = n.min(max_entries as usize);
    for (i, &(va, calls, insns)) in rows[..count].iter().enumerate() {
        unsafe {
            *buf.add(i * 3) = va;
            *buf.add(i * 3 + 1) = calls;
            *buf.add(i * 3 + 2) = insns;
        }
    }
    count as u32
}

/// Populates a static 8-byte-aligned `u64[51]` buffer (`[total_calls, total_insns, top_count, va0, calls0, insns0, ...]`)
/// and returns its pointer (zero `malloc` for JS callers).
#[no_mangle]
pub extern "C" fn ss_interp_stats_snapshot() -> *const u64 {
    let (rows, n) = collect_top_sorted();
    let dst = INTERP_SNAPSHOT.0.get() as *mut u64;
    unsafe {
        *dst = INTERP_CALLS.load(Ordering::Relaxed);
        *dst.add(1) = INTERP_INSNS.load(Ordering::Relaxed);
        *dst.add(2) = n as u64;
        for (i, &(va, calls, insns)) in rows[..n].iter().enumerate() {
            *dst.add(3 + i * 3) = va;
            *dst.add(3 + i * 3 + 1) = calls;
            *dst.add(3 + i * 3 + 2) = insns;
        }
    }
    dst as *const u64
}

#[no_mangle]
pub extern "C" fn ss_interp_exec(ctx: *mut u8, entry_va: u64) -> i32 {
    INTERP_CALLS.fetch_add(1, Ordering::Relaxed);
    let ctx_ptr = ctx as *mut FleCtx;
    let mut local = unsafe { core::ptr::read(ctx_ptr) };
    let mut host = LinearHost { ctx_ptr };
    let mut steps = 0u64;
    let rc = exec_counted(&mut local, entry_va, &mut host, &mut steps);
    record_interp_entry(entry_va, steps);
    unsafe { host.sync_out(&local) };
    rc
}
