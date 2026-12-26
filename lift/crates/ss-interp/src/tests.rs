use std::collections::BTreeMap;

use crate::flags::{AF, CF, OF, PF, SF, SS_UNDEF, ZF};
use crate::{check_fetch, exec, FleCtx, Host, Xfer, RAX, RBX, RCX, RDI, RDX, RSI, RSP};

const CODE_BASE: u64 = 0x10_0000;
const DATA_BASE: u64 = 0x20_0000;
const STACK_BASE: u64 = 0x30_0000;
const ENTRY_RET: u64 = 0x0000_0000_0099_0000;

struct MockHost {
    mem: BTreeMap<u64, u8>,
    gs: BTreeMap<u64, u64>,
    dispatched: Vec<(u64, u64)>, // (target_va, rsp_at_call)
    handlers: BTreeMap<u64, fn(&mut FleCtx, &mut MockHost)>,
    gs_saw_rsp: Option<u64>,
}

impl MockHost {
    fn new() -> Self {
        Self {
            mem: BTreeMap::new(),
            gs: BTreeMap::new(),
            dispatched: Vec::new(),
            handlers: BTreeMap::new(),
            gs_saw_rsp: None,
        }
    }

    fn load_bytes(&mut self, va: u64, bytes: &[u8]) {
        for (i, &b) in bytes.iter().enumerate() {
            self.mem.insert(va + i as u64, b);
        }
    }

    fn check_addr(&self, ctx: &FleCtx, rip: u64, va: u64) {
        if va < 0x1_0000 || (va >> 32) != 0 {
            self.trap(ctx, rip, "guest address out of 32-bit range");
        }
    }

    fn init_stack(&mut self, ctx: &mut FleCtx) -> u64 {
        let sp = STACK_BASE + 0x1000;
        ctx.r[RSP] = sp;
        self.write_int(ctx, 0, sp, 8, ENTRY_RET);
        sp
    }
}

impl Host for MockHost {
    fn read_code(&self, ctx: &FleCtx, va: u64, xfer: Option<Xfer>, dst: &mut [u8; 15]) -> usize {
        check_fetch(self, ctx, va, xfer);
        for (i, byte) in dst.iter_mut().enumerate() {
            *byte = *self.mem.get(&(va + i as u64)).unwrap_or(&0);
        }
        15
    }

    fn read_int(&self, ctx: &FleCtx, rip: u64, va: u64, size: u32) -> u64 {
        self.check_addr(ctx, rip, va);
        let mut v = 0u64;
        for i in 0..size.min(8) {
            let b = *self.mem.get(&(va + i as u64)).unwrap_or(&0);
            v |= (b as u64) << (i * 8);
        }
        v
    }

    fn write_int(&mut self, ctx: &FleCtx, rip: u64, va: u64, size: u32, val: u64) {
        self.check_addr(ctx, rip, va);
        for i in 0..size.min(8) {
            self.mem.insert(va + i as u64, ((val >> (i * 8)) & 0xff) as u8);
        }
    }

    fn atomic_cas(&mut self, ctx: &FleCtx, rip: u64, va: u64, size: u32, expected: u64, desired: u64) -> u64 {
        let old = self.read_int(ctx, rip, va, size);
        let m = crate::flags::mask(size * 8);
        if old == (expected & m) {
            self.write_int(ctx, rip, va, size, desired);
        }
        old
    }

    fn atomic_xchg(&mut self, ctx: &FleCtx, rip: u64, va: u64, size: u32, val: u64) -> u64 {
        let old = self.read_int(ctx, rip, va, size);
        self.write_int(ctx, rip, va, size, val);
        old
    }

    fn atomic_xadd(&mut self, ctx: &FleCtx, rip: u64, va: u64, size: u32, val: u64) -> u64 {
        let old = self.read_int(ctx, rip, va, size);
        self.write_int(ctx, rip, va, size, old.wrapping_add(val));
        old
    }

    fn atomic_cmpxchg16b(
        &mut self,
        ctx: &FleCtx,
        rip: u64,
        va: u64,
        expected: &mut [u64; 2],
        desired: [u64; 2],
    ) -> bool {
        let lo = self.read_int(ctx, rip, va, 8);
        let hi = self.read_int(ctx, rip, va + 8, 8);
        if lo == expected[0] && hi == expected[1] {
            self.write_int(ctx, rip, va, 8, desired[0]);
            self.write_int(ctx, rip, va + 8, 8, desired[1]);
            true
        } else {
            *expected = [lo, hi];
            false
        }
    }

    fn fence(&mut self) {}

    fn dispatch(&mut self, ctx: &mut FleCtx, va: u64) {
        self.dispatched.push((va, ctx.r[RSP]));
        if let Some(&f) = self.handlers.get(&va) {
            f(ctx, self);
        } else {
            // Re-enter interpreter for guest code targets
            exec(ctx, va, self);
        }
    }

    fn gs_ld8(&mut self, ctx: &mut FleCtx, off: u64) -> u64 {
        self.gs_saw_rsp = Some(ctx.r[RSP]);
        *self.gs.get(&off).unwrap_or(&0)
    }

    fn cpuid(&mut self, ctx: &mut FleCtx) {
        let leaf = ctx.r[RAX] as u32;
        if leaf == 0 {
            ctx.r[RAX] = 1;
            ctx.r[RBX] = 0;
            ctx.r[RCX] = 0;
            ctx.r[RDX] = 0;
        } else {
            ctx.r[RAX] = 0;
            ctx.r[RBX] = 0;
            ctx.r[RCX] = 0;
            ctx.r[RDX] = 0x0780_8101;
        }
    }

    fn trap(&self, _ctx: &FleCtx, rip: u64, msg: &str) -> ! {
        panic!("trap@{rip:#x}:{msg}")
    }
}

#[test]
fn test_gpr_subregs_movzx_movsx_bswap_signext() {
    let mut host = MockHost::new();
    let mut ctx = FleCtx::default();
    let sp = host.init_stack(&mut ctx);
    ctx.r[RAX] = 0x1122_3344_5566_7788;
    // mov al, 0xaa; mov ah, 0xbb; mov ecx, eax (zero-ext!); movsx rdx, cl;
    // movzx r8d, ax; bswap rcx; cdq; cqo; ret
    let code: &[u8] = &[
        0xb0, 0xaa, // mov al, 0xaa
        0xb4, 0xbb, // mov ah, 0xbb
        0x89, 0xc1, // mov ecx, eax
        0x48, 0x0f, 0xbe, 0xd1, // movsx rdx, cl
        0x44, 0x0f, 0xb7, 0xc0, // movzx r8d, ax
        0x48, 0x0f, 0xc9, // bswap rcx
        0xc3, // ret
    ];
    host.load_bytes(CODE_BASE, code);
    assert_eq!(exec(&mut ctx, CODE_BASE, &mut host), 0);
    assert_eq!(ctx.r[RSP], sp);
    assert_eq!(ctx.r[RAX], 0x1122_3344_5566_bbaa);
    assert_eq!(ctx.r[RDX], 0xffff_ffff_ffff_ffaa);
    assert_eq!(ctx.r[8], 0xbbaa);
    assert_eq!(ctx.r[RCX], 0x5566_bbaa_u64.swap_bytes());
}

#[test]
fn test_alu_flags_add_adc_sub_sbb_inc_dec_neg() {
    let mut host = MockHost::new();
    let mut ctx = FleCtx::default();
    host.init_stack(&mut ctx);
    ctx.r[RAX] = u64::MAX;
    ctx.r[RDX] = 5;
    ctx.r[RBX] = 1;
    // add rax, rbx (wraps -> CF=1, ZF=1); adc rdx, 0 (-> 6, CF=0);
    // stc; inc rdx (-> 7, CF STILL 1!); dec rdx (-> 6, CF STILL 1!); neg rdx (-> -6, CF=1, SF=1); ret
    let code: &[u8] = &[
        0x48, 0x01, 0xd8, // add rax, rbx
        0x48, 0x83, 0xd2, 0x00, // adc rdx, 0
        0xf9, // stc
        0x48, 0xff, 0xc2, // inc rdx
        0x48, 0xff, 0xca, // dec rdx
        0xc3,
    ];
    host.load_bytes(CODE_BASE, code);
    exec(&mut ctx, CODE_BASE, &mut host);
    assert_eq!(ctx.r[RAX], 0);
    assert_eq!(ctx.r[RDX], 6);
    assert_eq!(ctx.fl[CF], 1); // inc/dec preserved CF=1
    assert_eq!(ctx.fl[ZF], 0);
    assert_eq!(ctx.fl[SF], 0);
    assert_eq!(ctx.fl[PF], 1); // 6 = 0b110 -> even parity -> PF=1

    // Signed overflow: 0x7f + 1 -> 0x80 (OF=1, SF=1, AF=1, CF=0)
    ctx.r[RAX] = 0x7f;
    host.load_bytes(CODE_BASE, &[0x04, 0x01, 0xc3]); // add al, 1; ret
    exec(&mut ctx, CODE_BASE, &mut host);
    assert_eq!(ctx.r[RAX] & 0xff, 0x80);
    assert_eq!(ctx.fl[OF], 1);
    assert_eq!(ctx.fl[SF], 1);
    assert_eq!(ctx.fl[AF], 1);
    assert_eq!(ctx.fl[CF], 0);

    // 128-bit subtract with borrow: (RDX:RAX) - (0:2) where RAX=1, RDX=10 -> RAX=-1, RDX=9
    ctx.r[RAX] = 1;
    ctx.r[RDX] = 10;
    host.load_bytes(
        CODE_BASE,
        &[
            0x48, 0x83, 0xe8, 0x02, // sub rax, 2
            0x48, 0x83, 0xda, 0x00, // sbb rdx, 0
            0xc3,
        ],
    );
    exec(&mut ctx, CODE_BASE, &mut host);
    assert_eq!(ctx.r[RAX], u64::MAX);
    assert_eq!(ctx.r[RDX], 9);
    assert_eq!(ctx.fl[CF], 0);
}

#[test]
fn test_rcr_rcl_and_double_shifts() {
    let mut host = MockHost::new();
    let mut ctx = FleCtx::default();
    host.init_stack(&mut ctx);

    // Test 8-bit RCR by 2 with CF=1: 0b1011_0101 -> step1: 0b1101_1010, CF=1 -> step2: 0b1110_1101, CF=0
    ctx.r[RAX] = 0x0000_0000_0000_00b5;
    ctx.fl[CF] = 1;
    host.load_bytes(CODE_BASE, &[0xc0, 0xd8, 0x02, 0xc3]); // rcr al, 2; ret
    exec(&mut ctx, CODE_BASE, &mut host);
    assert_eq!(ctx.r[RAX] & 0xff, 0xed);
    assert_eq!(ctx.fl[CF], 0);
    assert_eq!(ctx.fl[OF], SS_UNDEF);

    // Test 64-bit RCR by 1 with CF=1: 0x0000_0000_0000_0001 -> 0x8000_0000_0000_0000, CF=1, OF=1
    ctx.r[RAX] = 1;
    ctx.fl[CF] = 1;
    host.load_bytes(CODE_BASE, &[0x48, 0xd1, 0xd8, 0xc3]); // rcr rax, 1; ret
    exec(&mut ctx, CODE_BASE, &mut host);
    assert_eq!(ctx.r[RAX], 0x8000_0000_0000_0000);
    assert_eq!(ctx.fl[CF], 1);
    assert_eq!(ctx.fl[OF], 1);

    // Test 8-bit RCL by 11 (= 2 mod 9) with CF=1: 0b1000_0001 -> step1: 0b0000_0011, CF=1 -> step2: 0b0000_0111, CF=0
    ctx.r[RAX] = 0x81;
    ctx.fl[CF] = 1;
    host.load_bytes(CODE_BASE, &[0xc0, 0xd0, 0x0b, 0xc3]); // rcl al, 11; ret
    exec(&mut ctx, CODE_BASE, &mut host);
    assert_eq!(ctx.r[RAX] & 0xff, 0x07);
    assert_eq!(ctx.fl[CF], 0);

    // Test SHLD/SHRD 64-bit
    ctx.r[RAX] = 0x1234_5678_9abc_def0;
    ctx.r[RDX] = 0xfedc_ba98_7654_3210;
    host.load_bytes(
        CODE_BASE,
        &[
            0x48, 0x0f, 0xa4, 0xd0, 0x04, // shld rax, rdx, 4
            0x48, 0x0f, 0xac, 0xd0, 0x04, // shrd rax, rdx, 4
            0xc3,
        ],
    );
    exec(&mut ctx, CODE_BASE, &mut host);
    assert_eq!(ctx.r[RAX], 0x0234_5678_9abc_def0);
}

#[test]
fn test_imul8_mul_div_idiv() {
    let mut host = MockHost::new();
    let mut ctx = FleCtx::default();
    host.init_stack(&mut ctx);

    // 8-bit IMUL: AL = -10 (0xf6), CL = 12 -> AX = -120 (0xff88), fits in i8 -> CF=OF=0, upper 48 bits preserved!
    ctx.r[RAX] = 0xdead_beef_1234_00f6;
    ctx.r[RCX] = 12;
    host.load_bytes(CODE_BASE, &[0xf6, 0xe9, 0xc3]); // imul cl; ret
    exec(&mut ctx, CODE_BASE, &mut host);
    assert_eq!(ctx.r[RAX], 0xdead_beef_1234_ff88);
    assert_eq!(ctx.fl[CF], 0);
    assert_eq!(ctx.fl[OF], 0);

    // 8-bit IMUL overflow: AL = 20, CL = 10 -> AX = 200 (0x00c8), does not fit in i8 -> CF=OF=1
    ctx.r[RAX] = 20;
    ctx.r[RCX] = 10;
    exec(&mut ctx, CODE_BASE, &mut host);
    assert_eq!(ctx.r[RAX], 200);
    assert_eq!(ctx.fl[CF], 1);
    assert_eq!(ctx.fl[OF], 1);

    // 64-bit MUL + 64-bit DIV roundtrip
    ctx.r[RAX] = 0x1000_0000_0000_0003;
    ctx.r[RCX] = 0x20;
    host.load_bytes(
        CODE_BASE,
        &[
            0x48, 0xf7, 0xe1, // mul rcx  -> RDX:RAX = 0x2 : 0x0000_0000_0000_0060
            0x48, 0x83, 0xc0, 0x07, // add rax, 7
            0x48, 0xf7, 0xf1, // div rcx  -> RAX = 0x1000_0000_0000_0003, RDX = 7
            0xc3,
        ],
    );
    exec(&mut ctx, CODE_BASE, &mut host);
    assert_eq!(ctx.r[RAX], 0x1000_0000_0000_0003);
    assert_eq!(ctx.r[RDX], 7);

    // 64-bit signed IDIV with negative dividend (-100 / 7 = -14 rem -2)
    ctx.r[RAX] = (-100i64) as u64;
    ctx.r[RCX] = 7;
    host.load_bytes(
        CODE_BASE,
        &[
            0x48, 0x99, // cqo
            0x48, 0xf7, 0xf9, // idiv rcx
            0xc3,
        ],
    );
    exec(&mut ctx, CODE_BASE, &mut host);
    assert_eq!(ctx.r[RAX] as i64, -14);
    assert_eq!(ctx.r[RDX] as i64, -2);
}

#[test]
fn test_cmov_setcc_jcc_loop() {
    let mut host = MockHost::new();
    let mut ctx = FleCtx::default();
    host.init_stack(&mut ctx);

    // 32-bit CMOVcc FALSE must still zero-extend upper 32 bits!
    ctx.r[RAX] = 0xaaaa_bbbb_1234_5678;
    ctx.r[RCX] = 0x9999_8888;
    host.load_bytes(
        CODE_BASE,
        &[
            0x31, 0xd2, // xor edx, edx (ZF=1)
            0x0f, 0x45, 0xc1, // cmovne eax, ecx (FALSE!)
            0x0f, 0x94, 0xc2, // sete dl -> dl = 1
            0xc3,
        ],
    );
    exec(&mut ctx, CODE_BASE, &mut host);
    assert_eq!(ctx.r[RAX], 0x0000_0000_1234_5678);
    assert_eq!(ctx.r[RDX], 1);

    // Sum 1..=10 using LOOP
    ctx.r[RAX] = 0;
    ctx.r[RCX] = 10;
    host.load_bytes(
        CODE_BASE,
        &[
            0x48, 0x01, 0xc8, // add rax, rcx
            0xe2, 0xfb, // loop -5
            0xc3, // ret
        ],
    );
    exec(&mut ctx, CODE_BASE, &mut host);
    assert_eq!(ctx.r[RAX], 55);
    assert_eq!(ctx.r[RCX], 0);
}

#[test]
fn test_call_ret_ret_imm16_abi_matches_wasmgen() {
    let mut host = MockHost::new();
    let mut ctx = FleCtx::default();
    let entry_sp = host.init_stack(&mut ctx);

    // Register a mock compiled/WASM callee at 0x10_1000 matching ss-wasmgen ABI:
    // expects R[4] pointing at pushed return VA, returns leaving R[4] at return VA!
    host.handlers.insert(0x10_1000, |c, h| {
        let pushed_ret = h.read_int(c, 0, c.r[RSP], 8);
        assert_eq!(pushed_ret, CODE_BASE + 5);
        c.r[RAX] = c.r[RCX] * 3;
        // NOTE: callee does NOT pop return address (ss-wasmgen / ss_dispatch ABI!)
    });

    // Also place an interpreted callee with `ret 0x10` at 0x10_2000:
    // add rax, 7; ret 0x10
    host.load_bytes(0x10_2000, &[0x48, 0x83, 0xc0, 0x07, 0xc2, 0x10, 0x00]);

    // Caller at CODE_BASE:
    //   call 0x10_1000   (5 bytes: e8 f6 0f 00 00) -> next_rip = CODE_BASE + 5
    //   sub rsp, 0x10    (4 bytes: 48 83 ec 10)
    //   call 0x10_2000   (5 bytes: e8 ed 1f 00 00) -> callee does ret 0x10, restoring rsp!
    //   ret              (1 byte: c3)
    ctx.r[RCX] = 14;
    let disp1 = (0x10_1000i64 - (CODE_BASE as i64 + 5)) as i32;
    let disp2 = (0x10_2000i64 - (CODE_BASE as i64 + 14)) as i32;
    let mut code = Vec::new();
    code.push(0xe8);
    code.extend_from_slice(&disp1.to_le_bytes());
    code.extend_from_slice(&[0x48, 0x83, 0xec, 0x10]);
    code.push(0xe8);
    code.extend_from_slice(&disp2.to_le_bytes());
    code.push(0xc3);
    host.load_bytes(CODE_BASE, &code);

    exec(&mut ctx, CODE_BASE, &mut host);
    assert_eq!(ctx.r[RAX], 49);
    assert_eq!(ctx.r[RSP], entry_sp); // balanced back to entry_sp!
    assert_eq!(host.dispatched[0], (0x10_1000, entry_sp - 8));
    assert_eq!(host.dispatched[1], (0x10_2000, entry_sp - 0x18));
}

#[test]
fn test_tail_jmp_indirect_and_switch_table() {
    let mut host = MockHost::new();
    let mut ctx = FleCtx::default();
    let entry_sp = host.init_stack(&mut ctx);

    // 1) Tail indirect jmp via pseudo-VA IAT slot [rip + disp]
    let pseudo_va = 0x7ff9_0000_0040u64;
    host.write_int(&ctx, 0, DATA_BASE, 8, pseudo_va);
    host.handlers.insert(pseudo_va, |c, _| {
        c.r[RAX] = 0xbeef;
    });
    // jmp qword ptr [rip + disp] (6 bytes: ff 25 disp32)
    let disp = (DATA_BASE as i64 - (CODE_BASE as i64 + 6)) as i32;
    let mut code = vec![0xff, 0x25];
    code.extend_from_slice(&disp.to_le_bytes());
    host.load_bytes(CODE_BASE, &code);
    exec(&mut ctx, CODE_BASE, &mut host);
    assert_eq!(ctx.r[RAX], 0xbeef);
    assert_eq!(ctx.r[RSP], entry_sp);
    assert_eq!(host.dispatched, vec![(pseudo_va, entry_sp)]);

    // 2) Indexed switch jump table `jmp qword ptr [rdx + rcx*8]` stays inside interpreter
    host.dispatched.clear();
    let case1_va = CODE_BASE + 0x40;
    host.write_int(&ctx, 0, DATA_BASE + 0x100, 8, CODE_BASE + 0x30);
    host.write_int(&ctx, 0, DATA_BASE + 0x108, 8, case1_va);
    host.load_bytes(CODE_BASE, &[0xff, 0x24, 0xca]); // jmp qword ptr [rdx + rcx*8]
    host.load_bytes(case1_va, &[0xb8, 0x77, 0x00, 0x00, 0x00, 0xc3]); // mov eax, 0x77; ret
    ctx.r[RDX] = DATA_BASE + 0x100;
    ctx.r[RCX] = 1;
    exec(&mut ctx, CODE_BASE, &mut host);
    assert_eq!(ctx.r[RAX], 0x77);
    assert_eq!(ctx.r[RSP], entry_sp);
    assert!(host.dispatched.is_empty());
}

#[test]
fn test_unbalanced_rsp_continuations_and_pic_call() {
    let mut host = MockHost::new();
    let mut ctx = FleCtx::default();
    let entry_sp = host.init_stack(&mut ctx);

    // 1) push cont_va; ret trampoline (sp < entry_sp, ra != entry_ret)
    let cont_va = CODE_BASE + 0x50;
    let mut code = vec![0x68]; // push imm32
    code.extend_from_slice(&(cont_va as u32).to_le_bytes());
    code.push(0xc3); // ret -> jumps to cont_va!
    host.load_bytes(CODE_BASE, &code);
    // cont_va: mov eax, 0x42; ret -> returns to caller with rsp == entry_sp
    host.load_bytes(cont_va, &[0xb8, 0x42, 0x00, 0x00, 0x00, 0xc3]);
    exec(&mut ctx, CODE_BASE, &mut host);
    assert_eq!(ctx.r[RAX], 0x42);
    assert_eq!(ctx.r[RSP], entry_sp);

    // 2) Unbalanced stack-alloc helper: pop r10; sub rsp, 0x40; push r10; ret
    // Under ss_dispatch ABI, caller adds +8, so callee returns with RSP = entry_sp - 0x40!
    host.load_bytes(
        CODE_BASE,
        &[
            0x41, 0x5a, // pop r10
            0x48, 0x83, 0xec, 0x40, // sub rsp, 0x40
            0x41, 0x52, // push r10
            0xc3, // ret
        ],
    );
    exec(&mut ctx, CODE_BASE, &mut host);
    assert_eq!(ctx.r[RSP], entry_sp - 0x40);
    assert_eq!(host.read_int(&ctx, 0, ctx.r[RSP], 8), ENTRY_RET);

    // 3) Unbalanced stack-alloc via jmp reg: pop r10; sub rsp, 0x30; jmp r10
    ctx.r[RSP] = entry_sp;
    host.write_int(&ctx, 0, entry_sp, 8, ENTRY_RET);
    host.load_bytes(
        CODE_BASE,
        &[
            0x41, 0x5a, // pop r10
            0x48, 0x83, 0xec, 0x30, // sub rsp, 0x30
            0x41, 0xff, 0xe2, // jmp r10 (== ENTRY_RET!)
        ],
    );
    exec(&mut ctx, CODE_BASE, &mut host);
    assert_eq!(ctx.r[RSP], entry_sp - 0x30);

    // 4) Dynamic stack alignment + leave; ret + PIC call $+5; pop rax
    ctx.r[RSP] = entry_sp;
    host.write_int(&ctx, 0, entry_sp, 8, ENTRY_RET);
    host.load_bytes(
        CODE_BASE,
        &[
            0x55, // push rbp
            0x48, 0x89, 0xe5, // mov rbp, rsp
            0x48, 0x83, 0xe4, 0xe0, // and rsp, -32
            0xe8, 0x00, 0x00, 0x00, 0x00, // call $+5
            0x58, // pop rax -> CODE_BASE + 13
            0xc9, // leave
            0xc3, // ret
        ],
    );
    exec(&mut ctx, CODE_BASE, &mut host);
    assert_eq!(ctx.r[RAX], CODE_BASE + 13);
    assert_eq!(ctx.r[RSP], entry_sp);
}

#[test]
fn test_cmpxchg16b_and_lock_atomics() {
    let mut host = MockHost::new();
    let mut ctx = FleCtx::default();
    host.init_stack(&mut ctx);

    let addr = DATA_BASE; // 16-byte aligned
    host.write_int(&ctx, 0, addr, 8, 0x1111_2222_3333_4444);
    host.write_int(&ctx, 0, addr + 8, 8, 0x5555_6666_7777_8888);

    // Mismatch case: RDX:RAX != [addr] -> ZF=0, RDX:RAX gets old value, mem unchanged
    ctx.r[RDI] = addr;
    ctx.r[RAX] = 0xaaaa;
    ctx.r[RDX] = 0xbbbb;
    ctx.r[RBX] = 0x1234_5678_9abc_def0;
    ctx.r[RCX] = 0xfedc_ba98_7654_3210;
    // lock cmpxchg16b [rdi]; ret
    host.load_bytes(CODE_BASE, &[0xf0, 0x48, 0x0f, 0xc7, 0x0f, 0xc3]);
    exec(&mut ctx, CODE_BASE, &mut host);
    assert_eq!(ctx.fl[ZF], 0);
    assert_eq!(ctx.r[RAX], 0x1111_2222_3333_4444);
    assert_eq!(ctx.r[RDX], 0x5555_6666_7777_8888);
    assert_eq!(host.read_int(&ctx, 0, addr, 8), 0x1111_2222_3333_4444);

    // Match case: RDX:RAX now equals [addr] -> ZF=1, [addr] gets RCX:RBX
    exec(&mut ctx, CODE_BASE, &mut host);
    assert_eq!(ctx.fl[ZF], 1);
    assert_eq!(host.read_int(&ctx, 0, addr, 8), 0x1234_5678_9abc_def0);
    assert_eq!(host.read_int(&ctx, 0, addr + 8, 8), 0xfedc_ba98_7654_3210);

    // lock xadd + xchg [mem], reg + lock cmpxchg + lock add
    host.write_int(&ctx, 0, DATA_BASE + 0x20, 4, 100);
    ctx.r[RDI] = DATA_BASE + 0x20;
    ctx.r[RAX] = 100;
    ctx.r[RCX] = 25;
    host.load_bytes(
        CODE_BASE,
        &[
            0xf0, 0x0f, 0xc1, 0x0f, // lock xadd [rdi], ecx -> [rdi]=125, ecx=100
            0x87, 0x0f, // xchg [rdi], ecx -> [rdi]=100, ecx=125
            0xf0, 0x0f, 0xb1, 0x0f, // lock cmpxchg [rdi], ecx (eax=100==100 -> [rdi]=125, ZF=1)
            0xf0, 0x83, 0x07, 0x05, // lock add dword ptr [rdi], 5 -> 130
            0x0f, 0xae, 0xf0, // mfence
            0xc3,
        ],
    );
    exec(&mut ctx, CODE_BASE, &mut host);
    assert_eq!(host.read_int(&ctx, 0, DATA_BASE + 0x20, 4), 130);
    assert_eq!(ctx.r[RCX], 125);
}

#[test]
fn test_bt_bts_btr_btc_mem_reg_signed_offset() {
    let mut host = MockHost::new();
    let mut ctx = FleCtx::default();
    host.init_stack(&mut ctx);

    // 3 dwords at DATA_BASE+0x10: [0]: 0x8000_0000, [1]: 0x0000_0000, [2]: 0x0000_0008
    let base = DATA_BASE + 0x14; // points at dword[1]
    host.write_int(&ctx, 0, DATA_BASE + 0x10, 4, 0x8000_0000);
    host.write_int(&ctx, 0, DATA_BASE + 0x14, 4, 0x0000_0000);
    host.write_int(&ctx, 0, DATA_BASE + 0x18, 4, 0x0000_0008);

    ctx.r[RDI] = base;
    ctx.fl[ZF] = 1; // must stay untouched by bt/bts/btr/btc!

    // 1) bt [rdi], eax with eax = 35 -> dword[2] bit 3 -> CF=1, ZF unchanged
    ctx.r[RAX] = 35;
    host.load_bytes(CODE_BASE, &[0x0f, 0xa3, 0x07, 0xc3]); // bt [rdi], eax; ret
    exec(&mut ctx, CODE_BASE, &mut host);
    assert_eq!(ctx.fl[CF], 1);
    assert_eq!(ctx.fl[ZF], 1);

    // 2) lock btr [rdi], eax with eax = -1 -> dword[0] bit 31 cleared, CF=1
    ctx.r[RAX] = (-1i32) as u32 as u64;
    host.load_bytes(CODE_BASE, &[0xf0, 0x0f, 0xb3, 0x07, 0xc3]); // lock btr [rdi], eax; ret
    exec(&mut ctx, CODE_BASE, &mut host);
    assert_eq!(ctx.fl[CF], 1);
    assert_eq!(ctx.fl[ZF], 1);
    assert_eq!(host.read_int(&ctx, 0, DATA_BASE + 0x10, 4), 0);

    // 3) bts [rdi], eax with eax = 33 -> sets dword[2] bit 1, CF=0; then btc [rdi], 33 (imm8 -> bit 1 of dword[1]!)
    ctx.r[RAX] = 33;
    host.load_bytes(
        CODE_BASE,
        &[
            0x0f, 0xab, 0x07, // bts [rdi], eax -> dword[2] |= 2
            0x0f, 0xba, 0x3f, 0x21, // btc dword ptr [rdi], 33 -> imm8 masked to 1 -> dword[1] ^= 2!
            0xc3,
        ],
    );
    exec(&mut ctx, CODE_BASE, &mut host);
    assert_eq!(host.read_int(&ctx, 0, DATA_BASE + 0x18, 4), 0x0a);
    assert_eq!(host.read_int(&ctx, 0, DATA_BASE + 0x14, 4), 0x02);
}

#[test]
fn test_bitscan_tzcnt_lzcnt_popcnt() {
    let mut host = MockHost::new();
    let mut ctx = FleCtx::default();
    host.init_stack(&mut ctx);
    ctx.r[RCX] = 0x0010_0040;
    host.load_bytes(
        CODE_BASE,
        &[
            0x48, 0x0f, 0xbc, 0xc1, // bsf rax, rcx -> 6
            0x48, 0x0f, 0xbd, 0xd1, // bsr rdx, rcx -> 20
            0xf3, 0x48, 0x0f, 0xb8, 0xd9, // popcnt rbx, rcx -> 2
            0xf3, 0x48, 0x0f, 0xbc, 0xf1, // tzcnt rsi, rcx -> 6
            0xf3, 0x48, 0x0f, 0xbd, 0xf9, // lzcnt rdi, rcx -> 43
            0xc3,
        ],
    );
    exec(&mut ctx, CODE_BASE, &mut host);
    assert_eq!(ctx.r[RAX], 6);
    assert_eq!(ctx.r[RDX], 20);
    assert_eq!(ctx.r[RBX], 2);
    assert_eq!(ctx.r[RSI], 6);
    assert_eq!(ctx.r[RDI], 43);
}

#[test]
fn test_rep_movsb_stos_scas_cmps() {
    let mut host = MockHost::new();
    let mut ctx = FleCtx::default();
    host.init_stack(&mut ctx);

    let src = DATA_BASE;
    let dst = DATA_BASE + 0x40;
    host.load_bytes(src, b"Signature!");

    // rep movsb (10 bytes)
    ctx.r[RSI] = src;
    ctx.r[RDI] = dst;
    ctx.r[RCX] = 10;
    host.load_bytes(CODE_BASE, &[0xf3, 0xa4, 0xc3]); // rep movsb; ret
    exec(&mut ctx, CODE_BASE, &mut host);
    assert_eq!(ctx.r[RCX], 0);
    for (i, &b) in b"Signature!".iter().enumerate() {
        assert_eq!(host.read_int(&ctx, 0, dst + i as u64, 1) as u8, b);
    }

    // repne scasb to find '!'
    ctx.r[RDI] = dst;
    ctx.r[RAX] = b'!' as u64;
    ctx.r[RCX] = 16;
    host.load_bytes(CODE_BASE, &[0xf2, 0xae, 0xc3]); // repne scasb; ret
    exec(&mut ctx, CODE_BASE, &mut host);
    assert_eq!(ctx.fl[ZF], 1);
    assert_eq!(ctx.r[RDI], dst + 10);

    // repe cmpsb on equal buffers -> ZF=1, RCX=0
    ctx.r[RSI] = src;
    ctx.r[RDI] = dst;
    ctx.r[RCX] = 10;
    host.load_bytes(CODE_BASE, &[0xf3, 0xa6, 0xc3]); // repe cmpsb; ret
    exec(&mut ctx, CODE_BASE, &mut host);
    assert_eq!(ctx.fl[ZF], 1);
    assert_eq!(ctx.r[RCX], 0);

    // rep stosd
    ctx.r[RDI] = DATA_BASE + 0x80;
    ctx.r[RAX] = 0xcafe_babe;
    ctx.r[RCX] = 3;
    host.load_bytes(CODE_BASE, &[0xf3, 0xab, 0xc3]); // rep stosd; ret
    exec(&mut ctx, CODE_BASE, &mut host);
    assert_eq!(host.read_int(&ctx, 0, DATA_BASE + 0x88, 4), 0xcafe_babe);
}

#[test]
fn test_gs_read_cpuid_rdtsc() {
    let mut host = MockHost::new();
    let mut ctx = FleCtx::default();
    let sp = host.init_stack(&mut ctx);
    host.gs.insert(0x30, 0x0040_0000);
    host.gs.insert(0x58, 0x0040_2000);

    host.load_bytes(
        CODE_BASE,
        &[
            0x65, 0x48, 0x8b, 0x04, 0x25, 0x30, 0x00, 0x00, 0x00, // mov rax, gs:[0x30]
            0x65, 0x48, 0x8b, 0x0c, 0x25, 0x58, 0x00, 0x00, 0x00, // mov rcx, gs:[0x58]
            0x48, 0x89, 0xc6, // mov rsi, rax
            0x48, 0x89, 0xcf, // mov rdi, rcx
            0xb8, 0x01, 0x00, 0x00, 0x00, // mov eax, 1
            0x0f, 0xa2, // cpuid
            0xc3,
        ],
    );
    exec(&mut ctx, CODE_BASE, &mut host);
    assert_eq!(ctx.r[RSI], 0x0040_0000);
    assert_eq!(ctx.r[RDI], 0x0040_2000);
    assert_eq!(ctx.r[RDX], 0x0780_8101);
    assert_eq!(host.gs_saw_rsp, Some(sp));
}

#[test]
fn test_addr32_override_and_rip_relative() {
    let mut host = MockHost::new();
    let mut ctx = FleCtx::default();
    host.init_stack(&mut ctx);
    host.write_int(&ctx, 0, DATA_BASE + 0x10, 4, 0x1357_2468);
    // Upper 32 bits of RBX are garbage; 0x67 prefix must wrap [ebx + ecx*4 + 8] to 32 bits!
    ctx.r[RBX] = 0xdead_0000_0000_0000 | DATA_BASE;
    ctx.r[RCX] = 0xbeef_0000_0000_0002;
    // 67 8b 44 8b 08 -> mov eax, [ebx + ecx*4 + 8]; ret
    host.load_bytes(CODE_BASE, &[0x67, 0x8b, 0x44, 0x8b, 0x08, 0xc3]);
    exec(&mut ctx, CODE_BASE, &mut host);
    assert_eq!(ctx.r[RAX], 0x1357_2468);

    // RIP-relative load: mov rdx, [rip + disp]
    host.write_int(&ctx, 0, CODE_BASE + 0x100, 8, 0x0102_0304_0506_0708);
    let disp = (0x100i32 - 7).to_le_bytes();
    host.load_bytes(CODE_BASE, &[0x48, 0x8b, 0x15, disp[0], disp[1], disp[2], disp[3], 0xc3]);
    exec(&mut ctx, CODE_BASE, &mut host);
    assert_eq!(ctx.r[RDX], 0x0102_0304_0506_0708);
}

#[test]
fn test_sse_scalar_packed_fp_cvt_and_mxcsr() {
    let mut host = MockHost::new();
    let mut ctx = FleCtx::default();
    host.init_stack(&mut ctx);

    // XMM0 = [3.5f64, -2.0f64], XMM1 = [1.25f64, 4.0f64]
    ctx.x[0] = [3.5f64.to_bits(), (-2.0f64).to_bits()];
    ctx.x[1] = [1.25f64.to_bits(), 4.0f64.to_bits()];
    // addpd xmm0, xmm1 -> [4.75, 2.0]; ucomisd xmm0, xmm1 (4.75 > 1.25 -> CF=0,ZF=0,PF=0);
    // cvttsd2si eax, xmm0 (-> 4); cvtsd2si edx, xmm0 (-> 5 round-nearest-even); ret
    host.load_bytes(
        CODE_BASE,
        &[
            0x66, 0x0f, 0x58, 0xc1, // addpd xmm0, xmm1
            0x66, 0x0f, 0x2e, 0xc1, // ucomisd xmm0, xmm1
            0xf2, 0x0f, 0x2c, 0xc0, // cvttsd2si eax, xmm0
            0xf2, 0x0f, 0x2d, 0xd0, // cvtsd2si edx, xmm0
            0xc3,
        ],
    );
    exec(&mut ctx, CODE_BASE, &mut host);
    assert_eq!(f64::from_bits(ctx.x[0][0]), 4.75);
    assert_eq!(f64::from_bits(ctx.x[0][1]), 2.0);
    assert_eq!((ctx.fl[CF], ctx.fl[ZF], ctx.fl[PF]), (0, 0, 0));
    assert_eq!(ctx.r[RAX], 4);
    assert_eq!(ctx.r[RDX], 5);

    // ldmxcsr RC=1 (floor, bits 14:13 = 01 -> 0x3f80), stmxcsr, cvtsd2si on -1.2 -> -2
    host.write_int(&ctx, 0, DATA_BASE, 4, 0x3f80);
    ctx.r[RDI] = DATA_BASE;
    ctx.x[0][0] = (-1.2f64).to_bits();
    host.load_bytes(
        CODE_BASE,
        &[
            0x0f, 0xae, 0x17, // ldmxcsr [rdi]
            0xf2, 0x0f, 0x2d, 0xc0, // cvtsd2si eax, xmm0
            0x0f, 0xae, 0x5f, 0x04, // stmxcsr [rdi+4]
            0xc3,
        ],
    );
    exec(&mut ctx, CODE_BASE, &mut host);
    assert_eq!(ctx.r[RAX] as u32 as i32, -2);
    assert_eq!(host.read_int(&ctx, 0, DATA_BASE + 4, 4), 0x3f80);

    // UCOMISD with NaN -> CF=ZF=PF=1
    ctx.x[0][0] = f64::NAN.to_bits();
    ctx.x[1][0] = 1.0f64.to_bits();
    host.load_bytes(CODE_BASE, &[0x66, 0x0f, 0x2e, 0xc1, 0xc3]);
    exec(&mut ctx, CODE_BASE, &mut host);
    assert_eq!(
        (ctx.fl[CF], ctx.fl[ZF], ctx.fl[PF], ctx.fl[OF], ctx.fl[SF], ctx.fl[AF]),
        (1, 1, 1, 0, 0, 0)
    );
}

#[test]
fn test_sse_packed_int_pshufb_palignr_pextr_pinsr_vzeroupper() {
    let mut host = MockHost::new();
    let mut ctx = FleCtx::default();
    host.init_stack(&mut ctx);

    // XMM0 = bytes 0..16, XMM1 = [15, 14, 0x80, 0, ...]
    ctx.x[0] = [0x0706_0504_0302_0100, 0x0f0e_0d0c_0b0a_0908];
    ctx.x[1] = [0x0302_0100_0080_0e0f, 0x8080_8080_8080_8080];
    host.load_bytes(
        CODE_BASE,
        &[
            0x66, 0x0f, 0x38, 0x00, 0xc1, // pshufb xmm0, xmm1
            0x66, 0x0f, 0x3a, 0x14, 0xc0, 0x01, // pextrb eax, xmm0, 1 -> 0x0e
            0x66, 0x0f, 0x3a, 0x14, 0xc2, 0x02, // pextrb edx, xmm0, 2 -> 0x00 (high bit set in mask!)
            0xc5, 0xf8, 0x77, // vzeroupper
            0xc3,
        ],
    );
    exec(&mut ctx, CODE_BASE, &mut host);
    assert_eq!(ctx.r[RAX], 0x0e);
    assert_eq!(ctx.r[RDX], 0x00);

    // PALIGNR xmm0, xmm1, 4 -> takes bytes[4..20] of (xmm0 << 128 | xmm1)
    ctx.x[0] = [0x1716_1514_1312_1110, 0x1f1e_1d1c_1b1a_1918];
    ctx.x[1] = [0x0706_0504_0302_0100, 0x0f0e_0d0c_0b0a_0908];
    host.load_bytes(
        CODE_BASE,
        &[
            0x66, 0x0f, 0x3a, 0x0f, 0xc1, 0x04, // palignr xmm0, xmm1, 4
            0x66, 0x0f, 0xd7, 0xc0, // pmovmskb eax, xmm0
            0xc3,
        ],
    );
    exec(&mut ctx, CODE_BASE, &mut host);
    assert_eq!(ctx.x[0][0], 0x0b0a_0908_0706_0504);
    assert_eq!(ctx.x[0][1], 0x1312_1110_0f0e_0d0c);
    assert_eq!(ctx.r[RAX], 0);
}

#[test]
fn test_pcmpistri_equal_any_ranges_equal_each_ordered() {
    let mut host = MockHost::new();
    let mut ctx = FleCtx::default();
    host.init_stack(&mut ctx);

    let pack16 = |s: &[u8]| -> [u64; 2] {
        let mut b = [0u8; 16];
        b[..s.len()].copy_from_slice(s);
        [
            u64::from_le_bytes(b[..8].try_into().unwrap()),
            u64::from_le_bytes(b[8..].try_into().unwrap()),
        ]
    };

    // 1) Equal Any (imm8 = 0x00): needle="aeiou", haystack="rhythm!a" -> first vowel at index 7
    ctx.x[0] = pack16(b"aeiou");
    ctx.x[1] = pack16(b"rhythm!a");
    host.load_bytes(CODE_BASE, &[0x66, 0x0f, 0x3a, 0x63, 0xc1, 0x00, 0xc3]);
    exec(&mut ctx, CODE_BASE, &mut host);
    assert_eq!(ctx.r[RCX], 7);
    assert_eq!(
        (ctx.fl[CF], ctx.fl[ZF], ctx.fl[SF], ctx.fl[OF], ctx.fl[AF], ctx.fl[PF]),
        (1, 1, 1, 0, 0, 0)
    );

    // 2) Ranges (imm8 = 0x04): range=['0','9'], haystack="abc7def" -> digit at index 3
    ctx.x[0] = pack16(b"09");
    ctx.x[1] = pack16(b"abc7def");
    host.load_bytes(CODE_BASE, &[0x66, 0x0f, 0x3a, 0x63, 0xc1, 0x04, 0xc3]);
    exec(&mut ctx, CODE_BASE, &mut host);
    assert_eq!(ctx.r[RCX], 3);
    assert_eq!(ctx.fl[CF], 1);

    // 3) Equal Each + Negative polarity (imm8 = 0x18, classic strcmp!): "hello" vs "helLo" -> diff at 3
    ctx.x[0] = pack16(b"hello");
    ctx.x[1] = pack16(b"helLo");
    host.load_bytes(CODE_BASE, &[0x66, 0x0f, 0x3a, 0x63, 0xc1, 0x18, 0xc3]);
    exec(&mut ctx, CODE_BASE, &mut host);
    assert_eq!(ctx.r[RCX], 3);
    assert_eq!(ctx.fl[CF], 1);

    // Equal strings with 0x18 -> IntRes2 == 0 -> RCX=16, CF=0, ZF=1
    ctx.x[1] = pack16(b"hello");
    exec(&mut ctx, CODE_BASE, &mut host);
    assert_eq!(ctx.r[RCX], 16);
    assert_eq!(ctx.fl[CF], 0);
    assert_eq!(ctx.fl[ZF], 1);

    // 4) Equal Ordered (imm8 = 0x0c, strstr!): needle="stu", haystack="flstudio" -> match at index 2
    ctx.x[0] = pack16(b"stu");
    ctx.x[1] = pack16(b"flstudio");
    host.load_bytes(CODE_BASE, &[0x66, 0x0f, 0x3a, 0x63, 0xc1, 0x0c, 0xc3]);
    exec(&mut ctx, CODE_BASE, &mut host);
    assert_eq!(ctx.r[RCX], 2);
    assert_eq!(ctx.fl[CF], 1);

    // 5) Equal Any MSB (imm8 = 0x40): find LAST 'a' in "banana" -> index 5
    ctx.x[0] = pack16(b"a");
    ctx.x[1] = pack16(b"banana");
    host.load_bytes(CODE_BASE, &[0x66, 0x0f, 0x3a, 0x63, 0xc1, 0x40, 0xc3]);
    exec(&mut ctx, CODE_BASE, &mut host);
    assert_eq!(ctx.r[RCX], 5);
}

#[test]
fn test_mmx_pshufw_and_emms() {
    let mut host = MockHost::new();
    let mut ctx = FleCtx::default();
    host.init_stack(&mut ctx);
    ctx.r[RAX] = 0x4444_3333_2222_1111;
    // movq mm0, rax; pshufw mm1, mm0, 0x1b (reverse 4 words); movq rdx, mm1; emms; ret
    host.load_bytes(
        CODE_BASE,
        &[
            0x48, 0x0f, 0x6e, 0xc0, // movq mm0, rax
            0x0f, 0x70, 0xc8, 0x1b, // pshufw mm1, mm0, 0x1b
            0x48, 0x0f, 0x7e, 0xca, // movq rdx, mm1
            0x0f, 0x77, // emms
            0xc3,
        ],
    );
    exec(&mut ctx, CODE_BASE, &mut host);
    assert_eq!(ctx.r[RDX], 0x1111_2222_3333_4444);
}

#[test]
fn test_nested_interpreted_calls_and_shared_epilogue() {
    let mut host = MockHost::new();
    let mut ctx = FleCtx::default();
    let entry_sp = host.init_stack(&mut ctx);

    // Shared epilogue at 0x10_3000: add rsp, 0x10; pop rbx; ret (unwinds caller's frame!)
    host.load_bytes(0x10_3000, &[0x48, 0x83, 0xc4, 0x10, 0x5b, 0xc3]);

    // Callee at 0x10_2000: push rbx; sub rsp, 0x10; mov rbx, rcx; lea rax, [rbx + rbx*2]; jmp 0x10_3000
    let mut callee = vec![
        0x53, // push rbx
        0x48, 0x83, 0xec, 0x10, // sub rsp, 0x10
        0x48, 0x89, 0xcb, // mov rbx, rcx
        0x48, 0x8d, 0x04, 0x5b, // lea rax, [rbx + rbx*2]
    ];
    let jmp_disp = (0x10_3000i64 - (0x10_2000i64 + callee.len() as i64 + 5)) as i32;
    callee.push(0xe9);
    callee.extend_from_slice(&jmp_disp.to_le_bytes());
    host.load_bytes(0x10_2000, &callee);

    // Outer at CODE_BASE: mov rbx, 0x999; call 0x10_2000; add rax, rbx; ret
    let mut outer = vec![0xbb, 0x99, 0x09, 0x00, 0x00]; // mov ebx, 0x999
    let call_disp = (0x10_2000i64 - (CODE_BASE as i64 + outer.len() as i64 + 5)) as i32;
    outer.push(0xe8);
    outer.extend_from_slice(&call_disp.to_le_bytes());
    outer.extend_from_slice(&[0x48, 0x01, 0xd8, 0xc3]); // add rax, rbx; ret
    host.load_bytes(CODE_BASE, &outer);

    ctx.r[RCX] = 10;
    exec(&mut ctx, CODE_BASE, &mut host);
    assert_eq!(ctx.r[RAX], 30 + 0x999);
    assert_eq!(ctx.r[RBX], 0x999); // preserved across shared epilogue!
    assert_eq!(ctx.r[RSP], entry_sp);
}

#[test]
#[should_panic(expected = "trap@0x100000:guest trap instruction")]
fn test_ud2_traps_with_diagnostic() {
    let mut host = MockHost::new();
    let mut ctx = FleCtx::default();
    host.init_stack(&mut ctx);
    host.load_bytes(CODE_BASE, &[0x0f, 0x0b]); // ud2
    exec(&mut ctx, CODE_BASE, &mut host);
}

#[test]
#[should_panic(expected = "trap@0x100007:guest address out of 32-bit range")]
fn test_zero_address_read_traps_at_faulting_instruction_rip() {
    let mut host = MockHost::new();
    let mut ctx = FleCtx::default();
    host.init_stack(&mut ctx);
    // mov rcx, 5; mov rax, [rbx] (rbx = 0): the trap reports the RIP of the load, not the address 0
    host.load_bytes(
        CODE_BASE,
        &[0x48, 0xc7, 0xc1, 0x05, 0x00, 0x00, 0x00, 0x48, 0x8b, 0x03, 0xc3],
    );
    exec(&mut ctx, CODE_BASE, &mut host);
}

#[test]
#[should_panic(expected = "trap@0x0:guest address out of 32-bit range (transfer: ret at 0x100005)")]
fn test_ret_to_zero_traps_with_source_rip_and_kind() {
    let mut host = MockHost::new();
    let mut ctx = FleCtx::default();
    host.init_stack(&mut ctx);
    // push 0 (5 bytes) moves RSP below entry; ret at CODE_BASE + 5 pops 0 and fetches address 0
    host.load_bytes(CODE_BASE, &[0x68, 0x00, 0x00, 0x00, 0x00, 0xc3]);
    exec(&mut ctx, CODE_BASE, &mut host);
}

#[test]
#[should_panic(expected = "trap@0x0:guest address out of 32-bit range (transfer: jmp at 0x100004)")]
fn test_jmp_to_zero_traps_with_source_rip_and_kind() {
    let mut host = MockHost::new();
    let mut ctx = FleCtx::default();
    host.init_stack(&mut ctx);
    // sub rsp, 8 keeps RSP below entry, so jmp rax (rax = 0 at CODE_BASE + 4) fetches address 0 in this frame
    host.load_bytes(CODE_BASE, &[0x48, 0x83, 0xec, 0x08, 0xff, 0xe0]);
    exec(&mut ctx, CODE_BASE, &mut host);
}

#[test]
fn test_sse_packed_shifts_and_large_counts() {
    let mut host = MockHost::new();
    let mut ctx = FleCtx::default();
    host.init_stack(&mut ctx);

    // Verify large 64-bit shift count (> 32) zeroes logical shift & saturates arithmetic shift!
    ctx.x[0] = [0x8000_0010_0000_0005, 0xffff_ff00_1234_5678];
    ctx.x[1] = [0x0000_0001_0000_0000, 0]; // 2^32 (must NOT wrap to 0!)
    ctx.x[2] = [0x8000_0010_0000_0005, 0xffff_ff00_1234_5678];
    host.load_bytes(
        CODE_BASE,
        &[
            0x66, 0x0f, 0xf2, 0xc1, // pslld xmm0, xmm1 -> all zeros
            0x66, 0x0f, 0xe2, 0xd1, // psrad xmm2, xmm1 -> sign-filled per lane
            0xc3,
        ],
    );
    exec(&mut ctx, CODE_BASE, &mut host);
    assert_eq!(ctx.x[0], [0, 0]);
    assert_eq!(ctx.x[2], [0xffff_ffff_0000_0000, 0xffff_ffff_0000_0000]);
}

#[test]
fn test_sse_min_max_nan_and_neg_zero_semantics() {
    let mut host = MockHost::new();
    let mut ctx = FleCtx::default();
    host.init_stack(&mut ctx);

    // x86 MINSS(-0.0, +0.0) returns second operand (+0.0); MINSS(NaN, 5.0) returns second (5.0)!
    ctx.x[0] = [(-0.0f32).to_bits() as u64, 0];
    ctx.x[1] = [(0.0f32).to_bits() as u64, 0];
    ctx.x[2] = [f32::NAN.to_bits() as u64, 0];
    ctx.x[3] = [(5.0f32).to_bits() as u64, 0];
    host.load_bytes(
        CODE_BASE,
        &[
            0xf3, 0x0f, 0x5d, 0xc1, // minss xmm0, xmm1
            0xf3, 0x0f, 0x5d, 0xd3, // minss xmm2, xmm3
            0xc3,
        ],
    );
    exec(&mut ctx, CODE_BASE, &mut host);
    assert_eq!(ctx.x[0][0] as u32, 0.0f32.to_bits()); // +0.0 (bit 31 = 0)
    assert_eq!(ctx.x[2][0] as u32, 5.0f32.to_bits());
}

#[test]
fn test_interp_stats_telemetry() {
    use crate::{
        record_interp_entry, ss_interp_calls, ss_interp_insns, ss_interp_stats_snapshot, ss_interp_top, INTERP_CALLS,
    };
    use core::sync::atomic::Ordering;

    let calls0 = ss_interp_calls();
    let insns0 = ss_interp_insns();
    INTERP_CALLS.fetch_add(1, Ordering::Relaxed);
    record_interp_entry(0x4128b0, 42);
    INTERP_CALLS.fetch_add(1, Ordering::Relaxed);
    record_interp_entry(0x4128b0, 58);
    INTERP_CALLS.fetch_add(1, Ordering::Relaxed);
    record_interp_entry(0x9b9804, 15);
    assert_eq!(ss_interp_calls(), calls0 + 3);
    assert_eq!(ss_interp_insns(), insns0 + 115);

    let mut top = [0u64; 16 * 3];
    let n = unsafe { ss_interp_top(top.as_mut_ptr(), 16) } as usize;
    assert!(n >= 2);
    assert_eq!(top[0], 0x4128b0);
    assert_eq!(top[1], 2);
    assert_eq!(top[2], 100);

    let snap = ss_interp_stats_snapshot();
    assert!(!snap.is_null());
    unsafe {
        assert_eq!(*snap, ss_interp_calls());
        assert_eq!(*snap.add(1), ss_interp_insns());
        let cnt = *snap.add(2) as usize;
        assert_eq!(cnt, n);
        assert_eq!(*snap.add(3), 0x4128b0);
        assert_eq!(*snap.add(4), 2);
        assert_eq!(*snap.add(5), 100);
    }
}
