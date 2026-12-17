//! Issue #1726: `delphi_handler` on synthetic PEs. A reader is a handler whose table `delphi_landings` returns `Ok` for (a table with no scope
//! included). One handler is taken as it is (`Only`), reading or not; no handler at all is `NoHandler`; of two or more, exactly one reader is
//! taken (`Reader`), none reading is `NoReader`, and two or more readers stop with an error that holds the RVAs. An UNWIND_INFO with UNW_FLAG_EHANDLER and no
//! unwind codes has its handler RVA after the 4-byte header, then the scopes.

use ss_decode::seh::{delphi_handler, delphi_landings, DelphiHandler};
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
#[derive(Clone)]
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

fn derive(funcs: &[Func]) -> Result<DelphiHandler, String> {
    delphi_handler(&Pe::parse(&image(funcs)).unwrap())
}

/// (a) A lone handler is taken as it is, whether its table reads or not (the lift checks the table: `delphi_landings` gives `Err` for one
/// that does not read, so a lone handler that is no Delphi table stops the lift). A lone handler with no scope is taken too.
#[test]
fn one_handler_is_taken_as_only() {
    assert_eq!(derive(&[reading(0x1000, 0x5000)]), Ok(DelphiHandler::Only(0x5000)));
    let bare = Func {
        begin: 0x1000,
        end: 0x1100,
        handler: Some(0x5000),
        scopes: Vec::new(),
    };
    assert_eq!(derive(std::slice::from_ref(&bare)), Ok(DelphiHandler::Only(0x5000)));
    for func in [unreadable(0x1000, 0x5000), out_of_range(0x1000, 0x5000)] {
        assert_eq!(derive(std::slice::from_ref(&func)), Ok(DelphiHandler::Only(0x5000)));
        let pe_img = image(std::slice::from_ref(&func));
        let pe = Pe::parse(&pe_img).unwrap();
        assert!(delphi_landings(&pe, &[0x5000]).is_err());
    }
}

/// (b) No handler named is `NoHandler`: the row gets no `--seh-handler`.
#[test]
fn no_handler_is_no_handler() {
    let none = Func {
        begin: 0x1000,
        end: 0x1100,
        handler: None,
        scopes: Vec::new(),
    };
    assert_eq!(derive(&[none]), Ok(DelphiHandler::NoHandler));
    assert_eq!(derive(&[]), Ok(DelphiHandler::NoHandler));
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
        Ok(DelphiHandler::Reader(0x5000))
    );
    assert_eq!(
        derive(&[unreadable(0x1200, 0x6000), reading(0x1000, 0x5000)]),
        Ok(DelphiHandler::Reader(0x5000))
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
    assert_eq!(derive(&three), Ok(DelphiHandler::Reader(0x6000)));
    let four = [
        unreadable(0x1000, 0x5000),
        unreadable(0x1200, 0x6000),
        out_of_range(0x1400, 0x7000),
        reading(0x1600, 0x8000),
    ];
    assert_eq!(derive(&four), Ok(DelphiHandler::Reader(0x8000)));
}

/// (d) Two handlers whose tables both read stop: the choice is not guessed at, and the error holds the RVAs and the readers.
#[test]
fn two_handlers_that_both_read_stop() {
    let both = [reading(0x1000, 0x5000), reading(0x1200, 0x6000)];
    let err = derive(&both).unwrap_err();
    assert!(err.contains("2 of the 2 handler RVAs read"), "{err}");
    assert!(err.contains("handlers: 0x5000, 0x6000; read: 0x5000, 0x6000"), "{err}");
}

/// (d') Of two and of three handlers none of which reads is `NoReader`: no Delphi handler is found, and the caller decides (the choice is not
/// guessed at here).
#[test]
fn handlers_that_none_reads_are_no_reader() {
    let two = [out_of_range(0x1000, 0x5000), out_of_range(0x1200, 0x6000)];
    assert_eq!(derive(&two), Ok(DelphiHandler::NoReader));
    let three = [
        unreadable(0x1000, 0x5000),
        out_of_range(0x1200, 0x6000),
        unreadable(0x1400, 0x7000),
    ];
    assert_eq!(derive(&three), Ok(DelphiHandler::NoReader));
}

/// (d'') Of three handlers, two reading stop: at most one is wanted, and the error holds the RVAs and the readers.
#[test]
fn of_three_handlers_two_reading_stop() {
    let two = [
        reading(0x1000, 0x5000),
        unreadable(0x1200, 0x6000),
        reading(0x1400, 0x7000),
    ];
    let err = derive(&two).unwrap_err();
    assert!(err.contains("2 of the 3 handler RVAs read"), "{err}");
    assert!(
        err.contains("handlers: 0x5000, 0x6000, 0x7000; read: 0x5000, 0x7000"),
        "{err}"
    );
}

/// A handler whose table has no scope is a reader like any other: beside a handler that does not read it is the one taken; beside another
/// reader the choice stops (nothing is guessed).
#[test]
fn a_handler_with_no_scope_is_a_reader() {
    let bare = Func {
        begin: 0x1000,
        end: 0x1100,
        handler: Some(0x5000),
        scopes: Vec::new(),
    };
    assert_eq!(
        derive(&[bare.clone(), out_of_range(0x1200, 0x6000)]),
        Ok(DelphiHandler::Reader(0x5000))
    );
    assert_eq!(
        derive(&[out_of_range(0x1200, 0x6000), bare.clone()]),
        Ok(DelphiHandler::Reader(0x5000))
    );
    let both = [bare.clone(), reading(0x1200, 0x6000)];
    let err = derive(&both).unwrap_err();
    assert!(err.contains("2 of the 2 handler RVAs read"), "{err}");
    assert!(err.contains("handlers: 0x5000, 0x6000; read: 0x5000, 0x6000"), "{err}");
}
