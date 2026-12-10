//! Issue #1726: `delphi_handler` on synthetic PEs. No handler gives `None`, one handler is taken as it is, and of two or more exactly one
//! reader (a handler whose table `delphi_landings` reads) is taken. Zero readers give `NoReader` and several give `Ambiguous`: both stop
//! with the RVAs and the reasons. An UNWIND_INFO with UNW_FLAG_EHANDLER and no unwind codes has its handler RVA after the 4-byte header,
//! then the scopes.

use ss_decode::seh::{delphi_handler, delphi_landings, HandlerError};
use ss_pe::Pe;

const IMAGE_BASE: u64 = 0x40_0000;
const LFANEW: usize = 0x80;
const OPT_SIZE: usize = 240;
const XDATA_RVA: u32 = 0x2000;
const XDATA_RAW: usize = 0x400;
const PDATA_RVA: u32 = 0x3000;
const PDATA_RAW: usize = 0x800;
const TEXT_RVA: u32 = 0x5000;
const TEXT_RAW: usize = 0xa00;
const TEXT_SIZE: usize = 0x3000;
const FILE_LEN: usize = TEXT_RAW + TEXT_SIZE;

fn w16(b: &mut [u8], o: usize, v: u16) {
    b[o..o + 2].copy_from_slice(&v.to_le_bytes());
}
fn w32(b: &mut [u8], o: usize, v: u32) {
    b[o..o + 4].copy_from_slice(&v.to_le_bytes());
}
fn w64(b: &mut [u8], o: usize, v: u64) {
    b[o..o + 8].copy_from_slice(&v.to_le_bytes());
}

/// A function of the image: its RUNTIME_FUNCTION [begin, end), its handler (None: no UNW_FLAG_EHANDLER) and its scopes {begin, end, f2, f3}.
struct Func {
    begin: u32,
    end: u32,
    handler: Option<u32>,
    scopes: Vec<[u32; 4]>,
}

/// A function with one try..except scope [begin+0x10, begin+0x20) whose landing is begin+0x50, inside the function: its table reads.
fn reading(begin: u32, handler: u32) -> Func {
    Func {
        begin,
        end: begin + 0x100,
        handler: Some(handler),
        scopes: vec![[begin + 0x10, begin + 0x20, 2, begin + 0x50]],
    }
}

/// A function whose scope runs past the end of the function: its table does not read.
fn out_of_range(begin: u32, handler: u32) -> Func {
    Func {
        begin,
        end: begin + 0x100,
        handler: Some(handler),
        scopes: vec![[begin + 0x10, begin + 0x200, 2, begin + 0x50]],
    }
}

/// A function whose scope has f2 == 1, which is no shape of the reading (the handler of a C or C++ DLL reads so).
fn unreadable(begin: u32, handler: u32) -> Func {
    Func {
        begin,
        end: begin + 0x100,
        handler: Some(handler),
        scopes: vec![[begin + 0x10, begin + 0x20, 1, 0]],
    }
}

/// The image of `funcs`: the function i has its UNWIND_INFO at XDATA_RVA + 0x100 * i, and .pdata has one entry for each, in the order given.
/// The .xdata of 0x400 bytes holds four of them; a fifth would lie on the .pdata.
fn image(funcs: &[Func]) -> Vec<u8> {
    assert!(funcs.len() <= 4, "the .xdata holds four UNWIND_INFOs");
    let mut b = vec![0u8; FILE_LEN];
    w16(&mut b, 0, 0x5a4d);
    w32(&mut b, 0x3c, LFANEW as u32);
    w32(&mut b, LFANEW, 0x4550);
    let f = LFANEW + 4;
    w16(&mut b, f, 0x8664);
    w16(&mut b, f + 2, 3);
    w16(&mut b, f + 16, OPT_SIZE as u16);
    w16(&mut b, f + 18, 0x2022);
    let o = LFANEW + 24;
    w16(&mut b, o, 0x20b);
    w64(&mut b, o + 24, IMAGE_BASE);
    w32(&mut b, o + 32, 0x1000);
    w32(&mut b, o + 36, 0x200);
    w32(&mut b, o + 56, 0x8000);
    w32(&mut b, o + 60, 0x400);
    w16(&mut b, o + 68, 2);
    w32(&mut b, o + 108, 16);
    w32(&mut b, o + 112 + 8 * 3, PDATA_RVA);
    w32(&mut b, o + 116 + 8 * 3, (12 * funcs.len()) as u32);
    let s0 = o + OPT_SIZE;
    b[s0..s0 + 6].copy_from_slice(b".xdata");
    w32(&mut b, s0 + 8, 0x400);
    w32(&mut b, s0 + 12, XDATA_RVA);
    w32(&mut b, s0 + 16, 0x400);
    w32(&mut b, s0 + 20, XDATA_RAW as u32);
    w32(&mut b, s0 + 36, 0x4000_0040);
    let s1 = s0 + 40;
    b[s1..s1 + 6].copy_from_slice(b".pdata");
    w32(&mut b, s1 + 8, 0x200);
    w32(&mut b, s1 + 12, PDATA_RVA);
    w32(&mut b, s1 + 16, 0x200);
    w32(&mut b, s1 + 20, PDATA_RAW as u32);
    w32(&mut b, s1 + 36, 0x4000_0040);
    let s2 = s1 + 40;
    b[s2..s2 + 5].copy_from_slice(b".text");
    w32(&mut b, s2 + 8, TEXT_SIZE as u32);
    w32(&mut b, s2 + 12, TEXT_RVA);
    w32(&mut b, s2 + 16, TEXT_SIZE as u32);
    w32(&mut b, s2 + 20, TEXT_RAW as u32);
    w32(&mut b, s2 + 36, 0x6000_0020);
    for (i, func) in funcs.iter().enumerate() {
        let unwind = XDATA_RVA + 0x100 * i as u32;
        let u = XDATA_RAW + 0x100 * i;
        b[u] = 1 | (u8::from(func.handler.is_some()) << 3);
        b[u + 1] = 4;
        if let Some(handler) = func.handler {
            let tail = u + 4;
            w32(&mut b, tail, handler);
            w32(&mut b, tail + 4, func.scopes.len() as u32);
            for (j, scope) in func.scopes.iter().enumerate() {
                for (k, v) in scope.iter().enumerate() {
                    w32(&mut b, tail + 8 + 16 * j + 4 * k, *v);
                }
            }
        }
        let at = PDATA_RAW + 12 * i;
        w32(&mut b, at, func.begin);
        w32(&mut b, at + 4, func.end);
        w32(&mut b, at + 8, unwind);
    }
    b
}

fn derive(funcs: &[Func]) -> Result<Option<u32>, HandlerError> {
    delphi_handler(&Pe::parse(&image(funcs)).unwrap())
}

/// The message of a derivation that must stop: the derivation must give one.
fn stop_message(funcs: &[Func]) -> String {
    match derive(funcs) {
        Err(error) => error.to_string(),
        other => panic!("want a stop, got {other:?}"),
    }
}

/// (a) A lone handler whose table reads is taken (`delphi_landings`, which the lift makes on it too). A lone handler that has no scope is read as an
/// empty table, and is taken too.
#[test]
fn one_reading_handler_is_taken() {
    assert_eq!(derive(&[reading(0x1000, 0x5000)]), Ok(Some(0x5000)));
    let bare = Func {
        begin: 0x1000,
        end: 0x1100,
        handler: Some(0x5000),
        scopes: Vec::new(),
    };
    assert_eq!(derive(std::slice::from_ref(&bare)), Ok(Some(0x5000)));
}

/// (a') A lone handler is taken whether its table reads or not: the candidates are the handlers named. The lift reads the table when it makes
/// the landings, and `delphi_landings` refuses one that does not read, so the build stops there.
#[test]
fn one_unreadable_handler_is_taken_and_the_lift_refuses_it() {
    for func in [unreadable(0x1000, 0x5000), out_of_range(0x1000, 0x5000)] {
        assert_eq!(derive(std::slice::from_ref(&func)), Ok(Some(0x5000)));
        let pe_img = image(std::slice::from_ref(&func));
        let pe = Pe::parse(&pe_img).unwrap();
        assert!(delphi_landings(&pe, &[0x5000]).is_err());
    }
}

/// (b) No handler named is `None`: the row gets no `--seh-handler`.
#[test]
fn no_handler_is_none() {
    let none = Func {
        begin: 0x1000,
        end: 0x1100,
        handler: None,
        scopes: Vec::new(),
    };
    assert_eq!(derive(&[none]), Ok(None));
    assert_eq!(derive(&[]), Ok(None));
}

/// The check that the lift makes on `--seh-handler`: a handler whose table does not read is refused by `delphi_landings`.
#[test]
fn delphi_landings_refuses_the_unreadable_handler() {
    let img = image(&[unreadable(0x1000, 0x5000)]);
    let pe = Pe::parse(&img).unwrap();
    assert!(delphi_landings(&pe, &[0x5000]).is_err());
}

/// (c) Of two handlers, the one whose table reads is taken, in either order; the one that does not read is no candidate.
#[test]
fn of_two_handlers_the_reading_one_is_taken_in_either_order() {
    assert_eq!(
        derive(&[reading(0x1000, 0x5000), unreadable(0x1200, 0x6000)]),
        Ok(Some(0x5000))
    );
    assert_eq!(
        derive(&[unreadable(0x1200, 0x6000), reading(0x1000, 0x5000)]),
        Ok(Some(0x5000))
    );
}

/// (c') Of three and of four handlers, the one whose table reads is taken.
#[test]
fn of_three_and_four_handlers_the_one_reading_one_is_taken() {
    let three = [
        unreadable(0x1000, 0x5000),
        reading(0x1200, 0x6000),
        unreadable(0x1400, 0x7000),
    ];
    assert_eq!(derive(&three), Ok(Some(0x6000)));
    let four = [
        unreadable(0x1000, 0x5000),
        unreadable(0x1200, 0x6000),
        out_of_range(0x1400, 0x7000),
        reading(0x1600, 0x8000),
    ];
    assert_eq!(derive(&four), Ok(Some(0x8000)));
}

/// (d) Two handlers whose tables both read stop as `Ambiguous`: the choice is not guessed at, and the error holds the RVAs.
#[test]
fn two_handlers_that_both_read_stop() {
    let both = [reading(0x1000, 0x5000), reading(0x1200, 0x6000)];
    assert!(matches!(derive(&both), Err(HandlerError::Ambiguous(_))));
    let err = stop_message(&both);
    assert!(err.contains("2 of the 2 handler RVAs read"), "{err}");
    assert!(err.contains("handlers: 0x5000, 0x6000; read: 0x5000, 0x6000"), "{err}");
}

/// (d') Of two or more handlers, none of which reads, stops as `NoReader` with the RVAs and the reason each one does not read. (The derivation
/// stops; ss-build's caller takes a `NoReader` DLL as not Delphi's and attaches nothing, which keeps the plugin rows of lameenc_x64.dll,
/// reverb_x64.dll, ilsvg_x64.dll, comp_eng_x64.dll and the 3x-osc engine_x64.dll generating.)
#[test]
fn handlers_that_none_reads_stop_as_no_reader() {
    let two = [out_of_range(0x1000, 0x5000), out_of_range(0x1200, 0x6000)];
    assert!(matches!(derive(&two), Err(HandlerError::NoReader(_))));
    let err = stop_message(&two);
    assert!(err.contains("none of the 2 handler RVAs reads"), "{err}");
    assert!(err.contains("handlers: 0x5000, 0x6000"), "{err}");
    assert!(err.contains("0x5000: "), "{err}");
    let three = [
        unreadable(0x1000, 0x5000),
        out_of_range(0x1200, 0x6000),
        unreadable(0x1400, 0x7000),
    ];
    assert!(matches!(derive(&three), Err(HandlerError::NoReader(_))));
}

/// (d'') Of three handlers, two reading stop as `Ambiguous`: at most one is wanted, and the error holds the RVAs and the readers.
#[test]
fn of_three_handlers_two_reading_stop() {
    let two = [
        reading(0x1000, 0x5000),
        unreadable(0x1200, 0x6000),
        reading(0x1400, 0x7000),
    ];
    assert!(matches!(derive(&two), Err(HandlerError::Ambiguous(_))));
    let err = stop_message(&two);
    assert!(err.contains("2 of the 3 handler RVAs read"), "{err}");
    assert!(
        err.contains("handlers: 0x5000, 0x6000, 0x7000; read: 0x5000, 0x7000"),
        "{err}"
    );
}

/// A handler whose table has no scope reads as an empty table, so it counts as read: with a reading handler beside it, two stop.
#[test]
fn a_handler_with_no_scope_reads_as_an_empty_table() {
    let bare = Func {
        begin: 0x1000,
        end: 0x1100,
        handler: Some(0x5000),
        scopes: Vec::new(),
    };
    let err = stop_message(&[bare, reading(0x1200, 0x6000)]);
    assert!(err.contains("2 of the 2 handler RVAs read"), "{err}");
}
