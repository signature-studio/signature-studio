//! The catch continuations of the MSVC C++ exception handler (`__CxxFrameHandler3`, x64), read from the image alone.
//!
//! A function with C++ `try` / `catch` names its handler in its UNWIND_INFO. The handler data after that RVA is the image-relative
//! address of a FuncInfo (ehdata.h; on x64 every RVA field below is an image-relative 32-bit address):
//! ```text
//! handler data   u32 RVA of the FuncInfo
//! FuncInfo       u32 magic (0x19930520, 0x19930521 or 0x19930522); i32 maxState; i32 dispUnwindMap; u32 nTryBlocks;
//!                i32 dispTryBlockMap                                        (the first 20 bytes are read)
//! TryBlockMap    nTryBlocks x { i32 tryLow; i32 tryHigh; i32 catchHigh; i32 nCatches; i32 dispHandlerArray }   (20 bytes)
//! HandlerType    nCatches x { u32 adjectives; i32 dispType; i32 dispCatchObj; i32 dispOfHandler }            (16 bytes)
//! ```
//! `dispOfHandler` is the RVA of the catch funclet. A funclet returns in RAX the address where the parent function continues
//! (the continuation, inside the parent); that address is the landing. It is taken from the code and never guessed: before every
//! `ret` of the funclet, the last write of RAX must be `lea rax,[rip+disp32]`, and no direct branch may enter the code between that
//! `lea` and the `ret` (so the `lea` is on every path to the `ret`). Branches are not followed, and an indirect branch in the funclet
//! makes its continuations unknown. A catch that fails one of these checks, or whose continuation lies outside its parent function, is
//! listed in `unresolved` with the reason and gives no landing.
//!
//! Only the reads of `.pdata` and of the UNWIND_INFO header and handler RVA are errors. A handler is a C++ handler when some function
//! of it has a FuncInfo magic at its handler data (`CxxCatches::handlers`); the handler data of any other handler (the scope tables
//! of `seh`, for example) is not read here, and a handler data outside the image is no FuncInfo. A function of a C++ handler whose
//! FuncInfo is unreadable is listed in `unresolved`. EH4 (`__CxxFrameHandler4`) is not read. `seh::landings` takes the continuations
//! of the C++ handlers into its `by_func` and keeps `unresolved` (#3042).

use iced_x86::{
    Decoder, DecoderOptions, FlowControl, Instruction, InstructionInfoFactory, Mnemonic, OpAccess, OpKind, Register,
};
use ss_pe::{Pe, RuntimeFunction};
use std::collections::{BTreeMap, BTreeSet};
use std::ops::Bound::{Excluded, Included};

/// The FuncInfo magic numbers (ehdata.h): FuncInfo, FuncInfo2 and FuncInfo3.
const FUNC_INFO_MAGICS: [u32; 3] = [0x1993_0520, 0x1993_0521, 0x1993_0522];
const MAX_TRY_BLOCKS: usize = 4096;
const MAX_CATCHES: usize = 256;

/// A FuncInfo or a catch that could not be resolved.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Unresolved {
    /// The function whose UNWIND_INFO names the handler (the BeginAddress VA of its RUNTIME_FUNCTION).
    pub func: u64,
    /// The VA of the catch funclet, or `None` when the FuncInfo of the function is not read.
    pub handler: Option<u64>,
    pub reason: String,
}

/// The catch continuations of an image (see the module comment).
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct CxxCatches {
    /// Function start VA (the BeginAddress of the RUNTIME_FUNCTION whose UNWIND_INFO names the handler) → its continuation VAs,
    /// ascending and distinct.
    pub by_func: BTreeMap<u64, Vec<u64>>,
    /// The handler RVAs of the C++ handlers: some function of each has a FuncInfo magic at its handler data.
    pub handlers: BTreeSet<u32>,
    /// The FuncInfos and catches that were not resolved, in `.pdata` order.
    pub unresolved: Vec<Unresolved>,
}

/// The continuations of each catch funclet (by its RVA), read once: the VAs, or the reason there are none.
type Memo = BTreeMap<u32, Result<Vec<u64>, String>>;

/// The catch continuations of every function whose UNWIND_INFO names a C++ FuncInfo handler. Only the reads of `.pdata` and of the
/// UNWIND_INFO are errors; every FuncInfo or catch that cannot be read is listed in `unresolved`.
pub fn catch_landings(pe: &Pe<'_>) -> Result<CxxCatches, String> {
    let rfs = pe.runtime_functions().map_err(|e| format!(".pdata: {e}"))?;
    let mut funcs: BTreeMap<u32, RuntimeFunction> = BTreeMap::new();
    for rf in &rfs {
        funcs.entry(rf.begin_rva).or_insert(*rf);
    }
    // The functions that name a handler, grouped by the handler RVA, with the RVA of their handler data. A chained piece has no
    // handler (the handler is in its primary entry).
    let mut by_handler: BTreeMap<u32, Vec<(RuntimeFunction, u32)>> = BTreeMap::new();
    for rf in &rfs {
        let ui = pe
            .unwind_info(rf.unwind_rva)
            .map_err(|e| format!("unwind info {:#x}: {e}", rf.unwind_rva))?;
        let Some(h) = ui.handler_rva else { continue };
        // header (4) + unwind codes (2 per code, the count padded to even) + handler RVA (4): the handler data follows
        let data = rf
            .unwind_rva
            .checked_add(8 + 2 * ((ui.count_of_codes as u32 + 1) & !1))
            .ok_or_else(|| {
                format!(
                    "unwind info {:#x}: the handler data overflows the RVA space",
                    rf.unwind_rva
                )
            })?;
        by_handler.entry(h).or_default().push((*rf, data));
    }
    let mut out = CxxCatches::default();
    let mut memo = Memo::new();
    for (&h, group) in &by_handler {
        // a handler that no function gives a FuncInfo magic is not a C++ handler: nothing of it is read here
        if !group.iter().any(|&(_, data)| funcinfo_at(pe, data).is_ok()) {
            continue;
        }
        out.handlers.insert(h);
        for &(rf, data) in group {
            match funcinfo_at(pe, data) {
                Ok(fi) => read_function(pe, &funcs, &mut memo, rf, fi, &mut out),
                Err(reason) => out
                    .unresolved
                    .push(unresolved(pe.rva_to_va(rf.begin_rva), None, reason)),
            }
        }
    }
    for v in out.by_func.values_mut() {
        v.sort_unstable();
        v.dedup();
    }
    Ok(out)
}

/// The catches of the function `rf`, whose FuncInfo is at `fi` (its magic is known to be one of `FUNC_INFO_MAGICS`): the continuations go
/// to `out.by_func`, and each failure to `out.unresolved`.
fn read_function(
    pe: &Pe<'_>,
    funcs: &BTreeMap<u32, RuntimeFunction>,
    memo: &mut Memo,
    rf: RuntimeFunction,
    fi: u32,
    out: &mut CxxCatches,
) {
    let (lo, hi) = (pe.rva_to_va(rf.begin_rva), pe.rva_to_va(rf.end_rva));
    let info = match pe.slice_at_rva(fi, 20) {
        Ok(b) => b,
        Err(e) => {
            out.unresolved
                .push(unresolved(lo, None, format!("FuncInfo {fi:#x}: {e}")));
            return;
        }
    };
    let n_try = le32(info, 12) as usize;
    if n_try == 0 {
        return;
    }
    if n_try > MAX_TRY_BLOCKS {
        out.unresolved
            .push(unresolved(lo, None, format!("FuncInfo {fi:#x}: {n_try} try blocks")));
        return;
    }
    let map = match table(pe, le32(info, 16), n_try, 20) {
        Ok(m) => m,
        Err(e) => {
            out.unresolved
                .push(unresolved(lo, None, format!("FuncInfo {fi:#x}: TryBlockMap: {e}")));
            return;
        }
    };
    let mut seen = BTreeSet::new();
    for k in 0..n_try {
        let t = &map[20 * k..20 * k + 20];
        let n_catch = le32(t, 12) as usize;
        if n_catch == 0 {
            continue;
        }
        if n_catch > MAX_CATCHES {
            out.unresolved.push(unresolved(
                lo,
                None,
                format!("FuncInfo {fi:#x}: a try block with {n_catch} catches"),
            ));
            continue;
        }
        let handlers = match table(pe, le32(t, 16), n_catch, 16) {
            Ok(h) => h,
            Err(e) => {
                out.unresolved.push(unresolved(
                    lo,
                    None,
                    format!("FuncInfo {fi:#x}: HandlerType array: {e}"),
                ));
                continue;
            }
        };
        for j in 0..n_catch {
            let funclet = le32(&handlers[16 * j..16 * j + 16], 12);
            if !seen.insert(funclet) {
                continue;
            }
            let handler = Some(pe.rva_to_va(funclet));
            match catch_continuations(pe, funcs, memo, funclet) {
                Err(reason) => out.unresolved.push(unresolved(lo, handler, reason)),
                Ok(conts) => match conts.iter().find(|&&c| !(lo < c && c < hi)) {
                    Some(c) => out.unresolved.push(unresolved(
                        lo,
                        handler,
                        format!("the continuation {c:#x} is not inside the function [{lo:#x}, {hi:#x})"),
                    )),
                    None => out.by_func.entry(lo).or_default().extend(conts),
                },
            }
        }
    }
}

/// The FuncInfo RVA in the handler data at `data`, when that RVA is a FuncInfo (see `funcinfo_magic`). A handler data outside the
/// image is a reason, not an error: a handler whose data is unreadable may still be a handler of another language.
fn funcinfo_at(pe: &Pe<'_>, data: u32) -> Result<u32, String> {
    let fi = pe
        .slice_at_rva(data, 4)
        .map(|b| le32(b, 0))
        .map_err(|e| format!("handler data {data:#x}: {e}"))?;
    funcinfo_magic(pe, fi)?;
    Ok(fi)
}

/// The FuncInfo magic at the image RVA `fi`, or the reason the RVA is not a FuncInfo.
fn funcinfo_magic(pe: &Pe<'_>, fi: u32) -> Result<u32, String> {
    let m = le32(pe.slice_at_rva(fi, 4).map_err(|e| format!("FuncInfo {fi:#x}: {e}"))?, 0);
    if FUNC_INFO_MAGICS.contains(&m) {
        Ok(m)
    } else {
        Err(format!(
            "FuncInfo {fi:#x}: magic {m:#x} is none of 0x19930520..0x19930522"
        ))
    }
}

fn catch_continuations(
    pe: &Pe<'_>,
    funcs: &BTreeMap<u32, RuntimeFunction>,
    memo: &mut Memo,
    funclet: u32,
) -> Result<Vec<u64>, String> {
    memo.entry(funclet)
        .or_insert_with(|| read_funclet(pe, funcs, funclet))
        .clone()
}

/// The continuations of the catch funclet at `funclet` (VAs, ascending and distinct), read from its code as the module comment says.
/// The funclet is the `.pdata` function that starts at its RVA. `Err` is the reason there is no continuation.
fn read_funclet(pe: &Pe<'_>, funcs: &BTreeMap<u32, RuntimeFunction>, funclet: u32) -> Result<Vec<u64>, String> {
    let who = format!("catch funclet {funclet:#x}");
    let f = funcs
        .get(&funclet)
        .ok_or_else(|| format!("{who} is not a .pdata function start"))?;
    if !pe.sections.iter().any(|s| s.is_executable() && s.contains_rva(funclet)) {
        return Err(format!("{who} is not in an executable section"));
    }
    let len = f
        .end_rva
        .checked_sub(f.begin_rva)
        .filter(|&n| n > 0)
        .ok_or_else(|| format!("{who} has an empty .pdata range"))?;
    let bytes = pe
        .slice_at_rva(funclet, len as usize)
        .map_err(|e| format!("{who}: {e}"))?;
    let mut dec = Decoder::with_ip(64, bytes, pe.rva_to_va(funclet), DecoderOptions::NONE);
    let mut code = Vec::new();
    while dec.can_decode() {
        let at = dec.ip();
        let i = dec.decode();
        if i.is_invalid() {
            return Err(format!("{who}: undecodable code at {at:#x}"));
        }
        code.push(i);
    }
    let mut targets = BTreeSet::new();
    for i in &code {
        match i.flow_control() {
            FlowControl::UnconditionalBranch | FlowControl::ConditionalBranch => {
                if !matches!(
                    i.op_kind(0),
                    OpKind::NearBranch16 | OpKind::NearBranch32 | OpKind::NearBranch64
                ) {
                    return Err(format!("{who}: a far branch at {:#x}", i.ip()));
                }
                targets.insert(i.near_branch_target());
            }
            FlowControl::IndirectBranch => {
                return Err(format!(
                    "{who}: an indirect branch at {:#x} (its targets are not followed)",
                    i.ip()
                ));
            }
            _ => {}
        }
    }
    let mut info = InstructionInfoFactory::new();
    let mut conts = Vec::new();
    let mut rets = 0usize;
    for (k, ret) in code.iter().enumerate() {
        if ret.flow_control() != FlowControl::Return {
            continue;
        }
        rets += 1;
        let writer = code[..k].iter().rev().find(|i| is_call(i) || writes_rax(&mut info, i));
        let Some(w) = writer else {
            return Err(format!("{who}: RAX is not written before the ret at {:#x}", ret.ip()));
        };
        if is_call(w) {
            return Err(format!(
                "{who}: RAX is set by the call at {:#x} before the ret at {:#x}",
                w.ip(),
                ret.ip()
            ));
        }
        if !is_rip_lea_rax(w) {
            return Err(format!(
                "{who}: RAX is not set by a rip-relative lea before the ret at {:#x}",
                ret.ip()
            ));
        }
        if let Some(t) = targets.range((Excluded(w.ip()), Included(ret.ip()))).next() {
            return Err(format!(
                "{who}: the branch to {t:#x} enters the code from the lea at {:#x} to the ret at {:#x}",
                w.ip(),
                ret.ip()
            ));
        }
        conts.push(w.ip_rel_memory_address());
    }
    if rets == 0 {
        return Err(format!("{who} has no ret"));
    }
    conts.sort_unstable();
    conts.dedup();
    Ok(conts)
}

/// The `n` entries of `size` bytes of the table at the RVA `rva` (a zero RVA is not a table).
fn table<'a>(pe: &Pe<'a>, rva: u32, n: usize, size: usize) -> Result<&'a [u8], String> {
    if rva == 0 {
        return Err("the table RVA is 0".into());
    }
    pe.slice_at_rva(rva, n * size)
        .map_err(|e| format!("table {rva:#x}: {e}"))
}

fn unresolved(func: u64, handler: Option<u64>, reason: String) -> Unresolved {
    Unresolved { func, handler, reason }
}

/// Whether `i` writes RAX, or a part of it (EAX, AX, AL, AH).
fn writes_rax(info: &mut InstructionInfoFactory, i: &Instruction) -> bool {
    info.info(i).used_registers().iter().any(|u| {
        u.register().full_register() == Register::RAX
            && matches!(
                u.access(),
                OpAccess::Write | OpAccess::CondWrite | OpAccess::ReadWrite | OpAccess::ReadCondWrite
            )
    })
}

fn is_call(i: &Instruction) -> bool {
    matches!(i.flow_control(), FlowControl::Call | FlowControl::IndirectCall)
}

/// `lea rax,[rip+disp32]`.
fn is_rip_lea_rax(i: &Instruction) -> bool {
    i.mnemonic() == Mnemonic::Lea
        && i.op_kind(0) == OpKind::Register
        && i.op0_register() == Register::RAX
        && i.memory_base() == Register::RIP
        && i.memory_index() == Register::None
}

fn le32(b: &[u8], o: usize) -> u32 {
    u32::from_le_bytes([b[o], b[o + 1], b[o + 2], b[o + 3]])
}
