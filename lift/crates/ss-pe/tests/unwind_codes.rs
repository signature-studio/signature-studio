//! Tests of the unwind code decoder (`decode_unwind_codes`, `Pe::unwind_codes`) and of the frame positions that
//! `unwind_frame` finds. Every UNWIND_INFO is assembled by hand as bytes in a synthetic PE. The layout is from
//! "x64 exception handling" (Microsoft Learn): the header is version and flags, prolog size, CountOfCodes, frame
//! register and offset; the code slots follow, padded to an even count. A node is a CodeOffset byte, then
//! UnwindOp | OpInfo << 4.

use ss_pe::{
    decode_unwind_codes, unwind_frame, CallerRsp, Pe, PeError, UnwindCode, UnwindInfo, UnwindOp, UnwoundFrame,
};

const LFANEW: usize = 0x80;
const OPT_SIZE: usize = 240;
const IMAGE_BASE: u64 = 0x40_0000;
const XDATA_RVA: u32 = 0x2000;
const XDATA_RAW: usize = 0x400;
const XDATA_LEN: usize = 0x200;
const FILE_LEN: usize = XDATA_RAW + XDATA_LEN;

fn w16(b: &mut [u8], o: usize, v: u16) {
    b[o..o + 2].copy_from_slice(&v.to_le_bytes());
}
fn w32(b: &mut [u8], o: usize, v: u32) {
    b[o..o + 4].copy_from_slice(&v.to_le_bytes());
}
fn w64(b: &mut [u8], o: usize, v: u64) {
    b[o..o + 8].copy_from_slice(&v.to_le_bytes());
}

/// A PE32+ image whose only section is `.xdata` at RVA 0x2000, with `xdata` at its start.
fn image(xdata: &[u8]) -> Vec<u8> {
    assert!(xdata.len() <= XDATA_LEN);
    let mut b = vec![0u8; FILE_LEN];
    w16(&mut b, 0, 0x5a4d);
    w32(&mut b, 0x3c, LFANEW as u32);
    w32(&mut b, LFANEW, 0x4550);
    let f = LFANEW + 4;
    w16(&mut b, f, 0x8664);
    w16(&mut b, f + 2, 1);
    w16(&mut b, f + 16, OPT_SIZE as u16);
    w16(&mut b, f + 18, 0x2022);
    let o = LFANEW + 24;
    w16(&mut b, o, 0x20b);
    w64(&mut b, o + 24, IMAGE_BASE);
    w32(&mut b, o + 32, 0x1000);
    w32(&mut b, o + 36, 0x200);
    w32(&mut b, o + 56, 0x3000);
    w32(&mut b, o + 60, 0x400);
    w32(&mut b, o + 108, 16);
    let s0 = o + OPT_SIZE;
    b[s0..s0 + 6].copy_from_slice(b".xdata");
    w32(&mut b, s0 + 8, XDATA_LEN as u32);
    w32(&mut b, s0 + 12, XDATA_RVA);
    w32(&mut b, s0 + 16, XDATA_LEN as u32);
    w32(&mut b, s0 + 20, XDATA_RAW as u32);
    w32(&mut b, s0 + 36, 0x4000_0040);
    b[XDATA_RAW..XDATA_RAW + xdata.len()].copy_from_slice(xdata);
    b
}

/// UNWIND_INFO bytes: version 1, `flags`, `prolog` size, the frame register and offset, then `slots` (the nodes as
/// bytes, two per slot, last operation first). An odd count gets a zero padding slot.
fn unwind_info_bytes(flags: u8, prolog: u8, frame_reg: u8, frame_offset: u8, slots: &[u8]) -> Vec<u8> {
    assert_eq!(slots.len() % 2, 0);
    let count = slots.len() / 2;
    let mut v = vec![1 | (flags << 3), prolog, count as u8, frame_reg | (frame_offset << 4)];
    v.extend_from_slice(slots);
    if count % 2 == 1 {
        v.extend_from_slice(&[0, 0]);
    }
    v
}

/// The UNWIND_INFO and decoded codes at RVA 0x2000 of the image built from `xdata`.
fn read(xdata: &[u8]) -> (UnwindInfo, Vec<UnwindCode>) {
    let img = image(xdata);
    let pe = Pe::parse(&img).unwrap();
    (pe.unwind_info(XDATA_RVA).unwrap(), pe.unwind_codes(XDATA_RVA).unwrap())
}

fn frame_at(xdata: &[u8], rip_offset: u32, rsp: u64, frame_value: u64) -> Result<UnwoundFrame, PeError> {
    let (info, codes) = read(xdata);
    unwind_frame(&info, &codes, rip_offset, rsp, frame_value)
}

fn code(code_offset: u8, op: UnwindOp) -> UnwindCode {
    UnwindCode { code_offset, op }
}

#[test]
fn decodes_push_and_allocation_operations() {
    // Last operation first: ALLOC_SMALL (OpInfo 15 = 128 bytes) at 8, ALLOC_LARGE OpInfo 0 (slot 0x0200 = 0x1000)
    // at 6, ALLOC_LARGE OpInfo 1 (0x0008_0010 in two slots) at 4, PUSH r15 at 3, PUSH rbp at 1.
    let xdata = unwind_info_bytes(
        0,
        8,
        0,
        0,
        &[
            8, 0xf2, //
            6, 0x01, 0x00, 0x02, //
            4, 0x11, 0x10, 0x00, 0x08, 0x00, //
            3, 0xf0, //
            1, 0x50, //
        ],
    );
    let (_, codes) = read(&xdata);
    assert_eq!(
        codes,
        vec![
            code(8, UnwindOp::AllocSmall { size: 128 }),
            code(6, UnwindOp::AllocLarge { size: 0x1000 }),
            code(4, UnwindOp::AllocLarge { size: 0x8_0010 }),
            code(3, UnwindOp::PushNonvol { reg: 15 }),
            code(1, UnwindOp::PushNonvol { reg: 5 }),
        ]
    );
}

#[test]
fn decodes_save_operations_with_scaled_and_unscaled_offsets() {
    // SAVE_XMM128_FAR xmm7 at 14 (0x10_0000), SAVE_XMM128 xmm6 at 12 (slot 3 x 16 = 48), SAVE_NONVOL_FAR r12 at 9
    // (0x100), SAVE_NONVOL rbx at 6 (slot 4 x 8 = 32).
    let xdata = unwind_info_bytes(
        0,
        14,
        0,
        0,
        &[
            14, 0x79, 0x00, 0x00, 0x10, 0x00, //
            12, 0x68, 0x03, 0x00, //
            9, 0xc5, 0x00, 0x01, 0x00, 0x00, //
            6, 0x34, 0x04, 0x00, //
        ],
    );
    let (_, codes) = read(&xdata);
    assert_eq!(
        codes,
        vec![
            code(
                14,
                UnwindOp::SaveXmm128Far {
                    reg: 7,
                    offset: 0x10_0000
                }
            ),
            code(12, UnwindOp::SaveXmm128 { reg: 6, offset: 48 }),
            code(9, UnwindOp::SaveNonvolFar { reg: 12, offset: 0x100 }),
            code(6, UnwindOp::SaveNonvol { reg: 3, offset: 32 }),
        ]
    );
}

#[test]
fn decodes_set_fpreg_and_both_machine_frame_forms() {
    let fp = unwind_info_bytes(0, 10, 5, 2, &[10, 0x03]);
    assert_eq!(read(&fp).1, vec![code(10, UnwindOp::SetFpreg)]);
    let plain = unwind_info_bytes(0, 0, 0, 0, &[0, 0x0a]);
    assert_eq!(
        read(&plain).1,
        vec![code(0, UnwindOp::PushMachframe { error_code: false })]
    );
    let with_error = unwind_info_bytes(0, 0, 0, 0, &[0, 0x1a]);
    assert_eq!(
        read(&with_error).1,
        vec![code(0, UnwindOp::PushMachframe { error_code: true })]
    );
}

#[test]
fn odd_count_does_not_decode_the_padding_slot() {
    // CountOfCodes 1: the padding slot after it holds a PUSH r15 that must not be read.
    let xdata = [1, 2, 1, 0, 2, 0x50, 0x01, 0xf0];
    assert_eq!(read(&xdata).1, vec![code(2, UnwindOp::PushNonvol { reg: 5 })]);
}

#[test]
fn operation_running_past_the_count_is_malformed() {
    // CountOfCodes 3: SAVE_NONVOL at slot 2 needs slot 3, which is past the count (the padding slot holds 0x0004).
    let slots = [3, 0x50, 2, 0x02, 1, 0x34, 4, 0x00];
    assert!(matches!(decode_unwind_codes(&slots, 3), Err(PeError::Malformed(_))));
    // ALLOC_LARGE OpInfo 0 as the last slot needs one more slot.
    assert!(matches!(decode_unwind_codes(&[1, 0x01], 1), Err(PeError::Malformed(_))));
}

#[test]
fn array_shorter_than_the_count_is_malformed() {
    assert!(matches!(decode_unwind_codes(&[1, 0x50], 2), Err(PeError::Malformed(_))));
}

#[test]
fn codes_not_in_descending_prolog_offset_order_are_malformed() {
    // A node at offset 3 after one at offset 1 is ascending, and two nodes at offset 3 are not strictly descending.
    assert!(matches!(
        decode_unwind_codes(&[1, 0x50, 3, 0x50], 2),
        Err(PeError::Malformed(_))
    ));
    assert!(matches!(
        decode_unwind_codes(&[3, 0x50, 3, 0x50], 2),
        Err(PeError::Malformed(_))
    ));
}

#[test]
fn unknown_operation_codes_and_opinfo_are_malformed() {
    // 6 and 7 are the version 2 UWOP_EPILOG and UWOP_SPARE_CODE; 11 to 15 are not defined.
    for op in [6u8, 7, 11, 12, 13, 14, 15] {
        assert!(
            matches!(decode_unwind_codes(&[0, op], 1), Err(PeError::Malformed(_))),
            "operation {op}"
        );
    }
    // ALLOC_LARGE OpInfo 2 and PUSH_MACHFRAME OpInfo 2 are not defined forms.
    assert!(matches!(decode_unwind_codes(&[0, 0x21], 1), Err(PeError::Malformed(_))));
    assert!(matches!(decode_unwind_codes(&[0, 0x2a], 1), Err(PeError::Malformed(_))));
}

#[test]
fn prolog_is_undone_only_as_far_as_the_rip_has_run() {
    // push rbx (1), push rsi (2), sub rsp,40 (6), mov [rsp+32],r12 (11); the prolog is 11 bytes long.
    let xdata = unwind_info_bytes(
        0,
        11,
        0,
        0,
        &[
            11, 0xc4, 0x04, 0x00, //
            6, 0x42, //
            2, 0x60, //
            1, 0x30, //
        ],
    );
    let at = |rip: u32, rsp: u64| frame_at(&xdata, rip, rsp, 0).unwrap();
    // Nothing has run: RSP points at the return address, and the caller's RSP is 8 above it.
    let f = at(0, 0x1000);
    assert_eq!(
        f,
        UnwoundFrame {
            return_address_slot: 0x1000,
            caller_rsp: CallerRsp::Value(0x1008),
            saved_gprs: vec![],
            saved_xmm: vec![],
        }
    );
    // After push rbx: its value is at the new RSP.
    let f = at(1, 0xff8);
    assert_eq!(f.return_address_slot, 0x1000);
    assert_eq!(f.saved_gprs, vec![(3, 0xff8)]);
    // After push rsi.
    let f = at(2, 0xff0);
    assert_eq!(f.saved_gprs, vec![(3, 0xff8), (6, 0xff0)]);
    // After sub rsp,40 but before the mov: the entry RSP is still 0x1000.
    let f = at(6, 0xfc8);
    assert_eq!(f.return_address_slot, 0x1000);
    assert_eq!(f.saved_gprs, vec![(3, 0xff8), (6, 0xff0)]);
    // In the body, r12 is at the fixed allocation base (0x1000 - 56) + 32.
    let f = at(0x30, 0xfc8);
    assert_eq!(f.caller_rsp, CallerRsp::Value(0x1008));
    assert_eq!(f.saved_gprs, vec![(3, 0xff8), (6, 0xff0), (12, 0xfe8)]);
}

#[test]
fn frame_pointer_base_is_independent_of_dynamic_allocation() {
    // push rbp (1); sub rsp,64 (5); lea rbp,[rsp+32] (10, SET_FPREG, frame offset 2); movaps [rbp+16],xmm6 (14).
    let xdata = unwind_info_bytes(
        0,
        14,
        5,
        2,
        &[
            14, 0x68, 0x03, 0x00, //
            10, 0x03, //
            5, 0x72, //
            1, 0x50, //
        ],
    );
    // Before the lea, RSP (0x2000 - 8 - 64) is the only anchor.
    let f = frame_at(&xdata, 7, 0x1fb8, 0).unwrap();
    assert_eq!(f.return_address_slot, 0x2000);
    assert_eq!(f.saved_gprs, vec![(5, 0x1ff8)]);
    // After the lea, rbp = 0x1fb8 + 32. The body has allocated more (RSP = 0x1000), and the frame still gives 0x2000.
    let rbp = 0x1fd8;
    let f = frame_at(&xdata, 12, 0x1000, rbp).unwrap();
    assert_eq!(f.return_address_slot, 0x2000);
    assert_eq!(f.caller_rsp, CallerRsp::Value(0x2008));
    assert_eq!(f.saved_gprs, vec![(5, 0x1ff8)]);
    assert!(f.saved_xmm.is_empty());
    // The movaps at 14 has run: it stores to rbp + 16 = 0x1fe8, which is the frame base (0x1fb8) + 48.
    let f = frame_at(&xdata, 15, 0x1000, rbp).unwrap();
    assert_eq!(f.saved_xmm, vec![(6, 0x1fe8)]);
    assert_eq!(f.saved_gprs, vec![(5, 0x1ff8)]);
}

#[test]
fn allocation_after_set_fpreg_in_the_prolog_keeps_the_frame_base() {
    // push rbp (1); sub rsp,64 (5); lea rbp,[rsp+32] (10, SET_FPREG, frame offset 2); sub rsp,32 (14);
    // movaps [rbp+16],xmm6 (18). The frame base is the RSP at the lea (0x1fb8), not the RSP after the second sub.
    let xdata = unwind_info_bytes(
        0,
        18,
        5,
        2,
        &[
            18, 0x68, 0x03, 0x00, //
            14, 0x32, //
            10, 0x03, //
            5, 0x72, //
            1, 0x50, //
        ],
    );
    // Before the lea, RSP (0x2000 - 8 - 64 = 0x1fb8) is the only anchor.
    let f = frame_at(&xdata, 7, 0x1fb8, 0).unwrap();
    assert_eq!(f.return_address_slot, 0x2000);
    assert_eq!(f.saved_gprs, vec![(5, 0x1ff8)]);
    // After the lea, rbp = 0x1fb8 + 32 = 0x1fd8, and the second sub has not run.
    let rbp = 0x1fd8;
    let f = frame_at(&xdata, 12, 0x1fb8, rbp).unwrap();
    assert_eq!(f.return_address_slot, 0x2000);
    assert_eq!(f.caller_rsp, CallerRsp::Value(0x2008));
    assert_eq!(f.saved_gprs, vec![(5, 0x1ff8)]);
    // The second sub has run (RSP = 0x1f98), but the entry RSP still comes from rbp.
    let f = frame_at(&xdata, 15, 0x1f98, rbp).unwrap();
    assert_eq!(f.return_address_slot, 0x2000);
    assert_eq!(f.caller_rsp, CallerRsp::Value(0x2008));
    assert_eq!(f.saved_gprs, vec![(5, 0x1ff8)]);
    assert!(f.saved_xmm.is_empty());
    // The movaps at 18 has run: rbp + 16 = 0x1fe8 = the frame base (0x1fb8) + 48.
    let f = frame_at(&xdata, 18, 0x1f98, rbp).unwrap();
    assert_eq!(f.saved_xmm, vec![(6, 0x1fe8)]);
}

#[test]
fn machine_frame_positions_for_both_forms() {
    let plain = unwind_info_bytes(0, 0, 0, 0, &[0, 0x0a]);
    let f = frame_at(&plain, 0, 0x3000, 0).unwrap();
    assert_eq!(f.return_address_slot, 0x3000);
    assert_eq!(f.caller_rsp, CallerRsp::SlotAddress(0x3018));
    let with_error = unwind_info_bytes(0, 0, 0, 0, &[0, 0x1a]);
    let f = frame_at(&with_error, 0, 0x3000, 0).unwrap();
    assert_eq!(f.return_address_slot, 0x3008);
    assert_eq!(f.caller_rsp, CallerRsp::SlotAddress(0x3020));
}

#[test]
fn set_fpreg_needs_a_frame_register_in_range() {
    let no_frame = unwind_info_bytes(0, 10, 0, 0, &[10, 0x03]);
    assert!(matches!(
        frame_at(&no_frame, 10, 0x1000, 0x1020),
        Err(PeError::Malformed(_))
    ));
    let frame = unwind_info_bytes(0, 10, 5, 2, &[10, 0x03]);
    assert!(matches!(frame_at(&frame, 10, 0x1000, 0x10), Err(PeError::Malformed(_))));
}

#[test]
fn stack_address_overflow_is_malformed() {
    let push_only = unwind_info_bytes(0, 1, 0, 0, &[1, 0x50]);
    assert!(matches!(
        frame_at(&push_only, 1, u64::MAX - 7, 0),
        Err(PeError::Malformed(_))
    ));
}
