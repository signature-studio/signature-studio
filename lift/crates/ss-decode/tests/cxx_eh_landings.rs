//! `ss_decode::cxx_eh::catch_landings` on synthetic PE images: the layout of `msvc_common` with the FuncInfo, the try-block map and the
//! handler types written into `.rdata`. The funclets are hand-made code; the shapes of real MSVC funclets are not checked here.

mod msvc_common;

use msvc_common::{Img, IB, UNW_PLAIN};
use ss_decode::cxx_eh::{catch_landings, CxxCatches};
use ss_pe::Pe;

const MAGIC: u32 = 0x1993_0522;
/// The `__CxxFrameHandler3` RVA of the UNWIND_INFO. It is never read: only the handler data is.
const HANDLER: u32 = 0x1500;
const PARENT: u32 = 0x1000;
const FUNCLET: u32 = 0x1040;
const FUNCLET2: u32 = 0x1050;
const OTHER: u32 = 0x1100;
const FUNCINFO: u32 = 0x2000;
const TRYMAP: u32 = 0x2040;
const HANDLERS: u32 = 0x2080;
const UNWIND: u32 = 0x2100;
const UNWIND2: u32 = 0x2110;

fn va(rva: u32) -> u64 {
    IB + rva as u64
}

/// `lea rax,[rip+target]` at `at` (RVAs), then `ret`.
fn lea_ret(at: u32, target: u32) -> Vec<u8> {
    let mut v = vec![0x48, 0x8d, 0x05];
    v.extend_from_slice(&target.wrapping_sub(at + 7).to_le_bytes());
    v.push(0xc3);
    v
}

fn words(ws: &[u32]) -> Vec<u8> {
    ws.iter().flat_map(|w| w.to_le_bytes()).collect()
}

/// The FuncInfo at `FUNCINFO` (one try block at `TRYMAP`), the try block (`catches` handlers at `HANDLERS`, each one's `dispOfHandler`
/// is a funclet).
fn cxx_tables(magic: u32, catches: &[u32]) -> Vec<(u32, Vec<u8>)> {
    let funcinfo = words(&[magic, 1, 0, 1, TRYMAP, 0, 0, 0, 0, 0]);
    let trymap = words(&[1, 1, 2, catches.len() as u32, HANDLERS]);
    let mut handlers = Vec::new();
    for &f in catches {
        handlers.extend(words(&[0, 0, 0, f]));
    }
    vec![(FUNCINFO, funcinfo), (TRYMAP, trymap), (HANDLERS, handlers)]
}

/// An UNWIND_INFO at `UNWIND`-like RVAs (version 1, UNW_FLAG_EHANDLER, no codes): the handler RVA, then the handler data `data`.
fn unwind_with_handler(data: u32) -> Vec<u8> {
    let mut v = vec![0x09, 0, 0, 0];
    v.extend(words(&[HANDLER, data]));
    v
}

fn image(pdata: &[(u32, u32, u32)], text: Vec<(u32, Vec<u8>)>, rdata: Vec<(u32, Vec<u8>)>) -> Vec<u8> {
    Img {
        text,
        rdata,
        pdata: pdata.to_vec(),
        entry: PARENT,
        ..Default::default()
    }
    .build()
}

fn read(img: &[u8]) -> Result<CxxCatches, String> {
    catch_landings(&Pe::parse(img).unwrap())
}

/// One parent at `PARENT` (0x20 nops; its UNWIND_INFO at `UNWIND` names the FuncInfo with the tables of `catches`) and the funclets
/// `code`, each a .pdata function of its own length.
fn one_parent(magic: u32, catches: &[u32], code: &[(u32, Vec<u8>)]) -> Vec<u8> {
    let mut pdata = vec![(PARENT, PARENT + 0x20, UNWIND)];
    pdata.extend(code.iter().map(|(at, b)| (*at, *at + b.len() as u32, UNW_PLAIN)));
    let mut text = vec![(PARENT, vec![0x90; 0x20])];
    text.extend(code.iter().cloned());
    let mut rdata = cxx_tables(magic, catches);
    rdata.push((UNWIND, unwind_with_handler(FUNCINFO)));
    image(&pdata, text, rdata)
}

#[test]
fn a_catch_continuation_inside_the_parent_is_found() {
    let img = one_parent(MAGIC, &[FUNCLET], &[(FUNCLET, lea_ret(FUNCLET, PARENT + 8))]);
    let l = read(&img).unwrap();
    assert_eq!(l.by_func[&va(PARENT)], vec![va(PARENT + 8)]);
    assert!(l.unresolved.is_empty(), "{:?}", l.unresolved);
}

#[test]
fn two_catches_with_different_continuations_are_both_found() {
    let img = one_parent(
        MAGIC,
        &[FUNCLET, FUNCLET2],
        &[
            (FUNCLET, lea_ret(FUNCLET, PARENT + 0x10)),
            (FUNCLET2, lea_ret(FUNCLET2, PARENT + 8)),
        ],
    );
    let l = read(&img).unwrap();
    assert_eq!(l.by_func[&va(PARENT)], vec![va(PARENT + 8), va(PARENT + 0x10)]);
    assert!(l.unresolved.is_empty(), "{:?}", l.unresolved);
}

#[test]
fn every_known_magic_is_read() {
    for magic in [0x1993_0520, 0x1993_0521, 0x1993_0522] {
        let img = one_parent(magic, &[FUNCLET], &[(FUNCLET, lea_ret(FUNCLET, PARENT + 8))]);
        let l = read(&img).unwrap();
        assert_eq!(l.by_func[&va(PARENT)], vec![va(PARENT + 8)], "magic {magic:#x}");
    }
}

#[test]
fn a_continuation_outside_the_parent_is_unresolved_not_an_error() {
    let img = one_parent(MAGIC, &[FUNCLET], &[(FUNCLET, lea_ret(FUNCLET, OTHER))]);
    let l = read(&img).unwrap();
    assert!(l.by_func.is_empty());
    assert_eq!(l.unresolved.len(), 1, "{:?}", l.unresolved);
    assert_eq!(l.unresolved[0].func, va(PARENT));
    assert_eq!(l.unresolved[0].handler, Some(va(FUNCLET)));
}

#[test]
fn a_mov_of_an_immediate_into_rax_is_unresolved_not_an_error() {
    let code = vec![0x48, 0xc7, 0xc0, 0x08, 0, 0, 0, 0xc3];
    let img = one_parent(MAGIC, &[FUNCLET], &[(FUNCLET, code)]);
    let l = read(&img).unwrap();
    assert!(l.by_func.is_empty());
    assert_eq!(l.unresolved.len(), 1, "{:?}", l.unresolved);
    assert!(
        l.unresolved[0].reason.contains("rip-relative lea"),
        "{}",
        l.unresolved[0].reason
    );
}

#[test]
fn a_funclet_without_a_ret_is_unresolved_not_an_error() {
    let img = one_parent(MAGIC, &[FUNCLET], &[(FUNCLET, vec![0x90, 0x90])]);
    let l = read(&img).unwrap();
    assert!(l.by_func.is_empty());
    assert_eq!(l.unresolved.len(), 1, "{:?}", l.unresolved);
    assert!(l.unresolved[0].reason.contains("no ret"), "{}", l.unresolved[0].reason);
}

/// `test ecx,ecx; je ret; lea rax,[X]; ret`: the branch enters the code between the `lea` and the `ret`, so the `lea` is not on every path.
#[test]
fn a_branch_into_the_span_from_the_lea_to_the_ret_is_unresolved() {
    let mut code = vec![0x85, 0xc9, 0x74, 0x07];
    code.extend(&lea_ret(FUNCLET + 4, PARENT + 8)[..7]);
    code.push(0xc3);
    let img = one_parent(MAGIC, &[FUNCLET], &[(FUNCLET, code)]);
    let l = read(&img).unwrap();
    assert!(l.by_func.is_empty());
    assert_eq!(l.unresolved.len(), 1, "{:?}", l.unresolved);
    assert!(l.unresolved[0].reason.contains("enters"), "{}", l.unresolved[0].reason);
}

#[test]
fn a_funclet_that_is_not_a_pdata_function_is_unresolved() {
    let img = image(
        &[(PARENT, PARENT + 0x20, UNWIND)],
        vec![(PARENT, vec![0x90; 0x20]), (FUNCLET, lea_ret(FUNCLET, PARENT + 8))],
        {
            let mut r = cxx_tables(MAGIC, &[FUNCLET]);
            r.push((UNWIND, unwind_with_handler(FUNCINFO)));
            r
        },
    );
    let l = read(&img).unwrap();
    assert!(l.by_func.is_empty());
    assert_eq!(l.unresolved.len(), 1, "{:?}", l.unresolved);
    assert!(l.unresolved[0].reason.contains(".pdata"), "{}", l.unresolved[0].reason);
}

#[test]
fn an_unknown_magic_is_not_a_cxx_handler_and_is_not_an_error() {
    let img = one_parent(0x1993_0523, &[FUNCLET], &[(FUNCLET, lea_ret(FUNCLET, PARENT + 8))]);
    let l = read(&img).unwrap();
    assert!(l.by_func.is_empty());
    assert!(l.unresolved.is_empty(), "{:?}", l.unresolved);
}

#[test]
fn a_funcinfo_rva_outside_the_image_is_not_an_error() {
    let img = image(
        &[(PARENT, PARENT + 0x20, UNWIND)],
        vec![(PARENT, vec![0x90; 0x20])],
        vec![(UNWIND, unwind_with_handler(0x7000_0000))],
    );
    let l = read(&img).unwrap();
    assert!(l.by_func.is_empty());
    assert!(l.unresolved.is_empty(), "{:?}", l.unresolved);
}

/// Two functions under the same handler: the first has a FuncInfo, the second's handler data points outside the image. The second is
/// unresolved (its FuncInfo is not read); the first keeps its landing.
#[test]
fn a_bad_funcinfo_under_a_cxx_handler_is_unresolved_and_the_others_keep_theirs() {
    const PARENT2: u32 = 0x1020;
    let img = image(
        &[
            (PARENT, PARENT + 0x20, UNWIND),
            (PARENT2, PARENT2 + 0x10, UNWIND2),
            (FUNCLET, FUNCLET + 8, UNW_PLAIN),
        ],
        vec![
            (PARENT, vec![0x90; 0x20]),
            (PARENT2, vec![0x90; 0x10]),
            (FUNCLET, lea_ret(FUNCLET, PARENT + 8)),
        ],
        {
            let mut r = cxx_tables(MAGIC, &[FUNCLET]);
            r.push((UNWIND, unwind_with_handler(FUNCINFO)));
            r.push((UNWIND2, unwind_with_handler(0x7000_0000)));
            r
        },
    );
    let l = read(&img).unwrap();
    assert_eq!(l.by_func[&va(PARENT)], vec![va(PARENT + 8)]);
    assert_eq!(l.by_func.len(), 1);
    assert_eq!(l.unresolved.len(), 1, "{:?}", l.unresolved);
    assert_eq!(l.unresolved[0].func, va(PARENT2));
    assert_eq!(l.unresolved[0].handler, None);
}

/// A function whose FuncInfo has no try block (destructors only): its `dispTryBlockMap` is 0, which is not a table and not an error.
#[test]
fn a_funcinfo_without_try_blocks_is_not_an_error() {
    let img = image(
        &[(PARENT, PARENT + 0x20, UNWIND)],
        vec![(PARENT, vec![0x90; 0x20])],
        vec![
            (FUNCINFO, words(&[MAGIC, 1, 0, 0, 0, 0, 0, 0, 0, 0])),
            (UNWIND, unwind_with_handler(FUNCINFO)),
        ],
    );
    let l = read(&img).unwrap();
    assert!(l.by_func.is_empty());
    assert!(l.unresolved.is_empty(), "{:?}", l.unresolved);
}

#[test]
fn an_unreadable_unwind_info_is_an_error() {
    let img = image(
        &[(PARENT, PARENT + 0x20, 0x9000)],
        vec![(PARENT, vec![0x90; 0x20])],
        vec![],
    );
    assert!(read(&img).is_err());
}
